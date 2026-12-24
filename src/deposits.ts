import { randomUUID } from "node:crypto";
import type pg from "pg";
import { withTransaction } from "./db.ts";
import { type Entry, getWallet, LedgerError, postWithin, systemAccount } from "./ledger.ts";
import { hold, type PayoutStatus, release, settle } from "./outgoing.ts";
import { GatewayRejectedError, type Razorpay } from "./razorpay.ts";

export interface Deposit {
  id: string;
  walletId: string;
  amountPaise: bigint;
  orderId: string;
  paymentId: string | null;
}

export class DepositNotFoundError extends LedgerError {
  override name = "DepositNotFoundError";
}

const DEPOSIT_COLUMNS = `id, wallet_id AS "walletId", amount_paise AS "amountPaise",
  order_id AS "orderId", payment_id AS "paymentId"`;

/**
 * Creates a Razorpay order for the user to pay. No money moves yet: the wallet is
 * credited by the payment.captured webhook, never because a browser says so.
 */
export async function startDeposit(
  pool: pg.Pool,
  razorpay: Razorpay,
  d: { walletId: string; amountPaise: bigint },
): Promise<Deposit> {
  await getWallet(pool, d.walletId);
  // A crash after this call leaves an order nobody can see or pay, which is harmless.
  const id = randomUUID();
  const order = await razorpay.createOrder({ amountPaise: d.amountPaise, receipt: id });
  const { rows } = await pool.query<Deposit>(
    `INSERT INTO deposits (id, wallet_id, amount_paise, order_id) VALUES ($1, $2, $3, $4)
     RETURNING ${DEPOSIT_COLUMNS}`,
    [id, d.walletId, d.amountPaise, order.id],
  );
  return rows[0]!;
}

export async function getDeposit(pool: pg.Pool, id: string): Promise<Deposit> {
  const { rows } = await pool.query<Deposit>(
    `SELECT ${DEPOSIT_COLUMNS} FROM deposits WHERE id = $1`,
    [id],
  );
  if (!rows[0]) throw new DepositNotFoundError(`Deposit ${id} does not exist`);
  return rows[0];
}

/**
 * Sends a whole deposit back to where it came from. Asking again returns the same
 * refund, and finishes the job if the last attempt was cut off.
 */
export async function refundDeposit(
  pool: pg.Pool,
  razorpay: Razorpay,
  depositId: string,
): Promise<{ id: string; status: PayoutStatus; reason?: string }> {
  const { deposit, refund } = await withTransaction(pool, async (client) => {
    // Lock the deposit, so two requests cannot both start a refund.
    const { rows } = await client.query<Deposit>(
      `SELECT ${DEPOSIT_COLUMNS} FROM deposits WHERE id = $1 FOR UPDATE`,
      [depositId],
    );
    const deposit = rows[0];
    if (!deposit) throw new DepositNotFoundError(`Deposit ${depositId} does not exist`);
    if (!deposit.paymentId) throw new LedgerError("This deposit has not been paid");

    const existing = await client.query<{ id: string; status: PayoutStatus }>(
      "SELECT id, status FROM refunds WHERE deposit_id = $1 AND status <> 'failed'",
      [depositId],
    );
    if (existing.rows[0]) return { deposit, refund: existing.rows[0] };

    const holdId = await hold(client, deposit, "Refund");
    const created = await client.query<{ id: string; status: PayoutStatus }>(
      `INSERT INTO refunds (deposit_id, hold_transaction_id) VALUES ($1, $2)
       RETURNING id, status`,
      [depositId, holdId],
    );
    return { deposit, refund: created.rows[0]! };
  });
  if (refund.status !== "pending") return refund;

  // The money is already out of the wallet, so it cannot be spent while we wait.
  // The refund's id is its idempotency key: however often this runs, Razorpay
  // refunds once. The refund.processed webhook then completes it.
  try {
    await razorpay.refund({
      id: refund.id,
      paymentId: deposit.paymentId!,
      amountPaise: deposit.amountPaise,
    });
    return refund;
  } catch (error) {
    if (!(error instanceof GatewayRejectedError)) throw error;
    // A repeat can be refused because an earlier attempt worked. Look before giving
    // the money back, or the user would have it twice.
    if (await razorpay.findRefund({ id: refund.id, paymentId: deposit.paymentId! })) return refund;
    await withTransaction(pool, (client) => finishRefund(client, refund.id, "failed"));
    return { id: refund.id, status: "failed", reason: error.message };
  }
}

/**
 * Credits the wallet for a captured payment. The user gets the full amount, and we
 * pay Razorpay's fee. Returns what was done, for the record.
 */
export async function applyPayment(
  client: pg.PoolClient,
  payment: {
    id: string;
    orderId: string;
    amountPaise: bigint;
    currency: string;
    feePaise: bigint | null;
  },
): Promise<string> {
  const { rows } = await client.query<Deposit>(
    `SELECT ${DEPOSIT_COLUMNS} FROM deposits WHERE order_id = $1 FOR UPDATE`,
    [payment.orderId],
  );
  const deposit = rows[0];
  if (!deposit) return "ignored: unknown order";
  if (deposit.paymentId === payment.id) return "ignored: already credited";
  if (deposit.paymentId) return "ignored: order already paid by another payment";
  if (payment.amountPaise !== deposit.amountPaise || payment.currency !== "INR") {
    return "ignored: amount does not match the order";
  }

  // One transaction with three entries, not two transactions. A second one would lock
  // accounts after the first had, breaking the id order that prevents deadlocks.
  const fee = payment.feePaise ?? 0n;
  const entries: Entry[] = [
    {
      accountId: await systemAccount(client, "gateway"),
      direction: "debit",
      amountPaise: deposit.amountPaise - fee,
    },
    { accountId: await systemAccount(client, "fees"), direction: "debit", amountPaise: fee },
    { accountId: deposit.walletId, direction: "credit", amountPaise: deposit.amountPaise },
  ];
  const transactionId = await postWithin(
    client,
    "Deposit",
    entries.filter((entry) => entry.amountPaise !== 0n),
  );
  await client.query(
    "UPDATE deposits SET payment_id = $2, transaction_id = $3, fee_paise = $4 WHERE id = $1",
    [deposit.id, payment.id, transactionId, payment.feePaise],
  );
  return "applied";
}

/** Records a fee that was not known when the deposit was credited, at most once. */
export async function recordFee(
  client: pg.PoolClient,
  depositId: string,
  feePaise: bigint,
): Promise<boolean> {
  const { rows } = await client.query<{ feePaise: bigint | null }>(
    `SELECT fee_paise AS "feePaise" FROM deposits WHERE id = $1 FOR UPDATE`,
    [depositId],
  );
  if (rows[0]!.feePaise !== null) return false;
  if (feePaise > 0n) {
    await postWithin(client, "Razorpay fee", [
      { accountId: await systemAccount(client, "fees"), direction: "debit", amountPaise: feePaise },
      {
        accountId: await systemAccount(client, "gateway"),
        direction: "credit",
        amountPaise: feePaise,
      },
    ]);
  }
  await client.query("UPDATE deposits SET fee_paise = $2 WHERE id = $1", [depositId, feePaise]);
  return true;
}

/** Completes a pending refund, or gives the money back to the wallet. */
export async function finishRefund(
  client: pg.PoolClient,
  refundId: string,
  status: "processed" | "failed",
): Promise<string> {
  const { rows } = await client.query<{
    status: PayoutStatus;
    holdId: string;
    amountPaise: bigint;
  }>(
    `SELECT r.status, r.hold_transaction_id AS "holdId", d.amount_paise AS "amountPaise"
     FROM refunds r JOIN deposits d ON d.id = r.deposit_id
     WHERE r.id = $1 FOR UPDATE OF r`,
    [refundId],
  );
  const refund = rows[0];
  if (!refund) return "ignored: unknown refund";
  if (refund.status !== "pending") return `ignored: refund already ${refund.status}`;

  if (status === "processed") await settle(client, "gateway", refund.amountPaise, "Refund completed");
  else await release(client, refund.holdId, "Refund failed");
  await client.query("UPDATE refunds SET status = $2 WHERE id = $1", [refundId, status]);
  return "applied";
}
