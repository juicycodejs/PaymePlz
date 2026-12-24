import type pg from "pg";
import { withTransaction } from "./db.ts";
import { IdempotencyKeyReusedError } from "./idempotency.ts";
import { getWallet } from "./ledger.ts";
import { hold, type PayoutStatus, release, settle } from "./outgoing.ts";

/**
 * Sends money to a UPI id. Calling it again with the same id must not pay twice.
 * It throws if the result is unknown, and the withdrawal then stays pending.
 */
export type SendPayout = (payout: {
  id: string;
  amountPaise: bigint;
  upiId: string;
}) => Promise<"processed" | "failed">;

/**
 * Pretends to pay. Real payouts need RazorpayX, a separate product, so this keeps
 * the project free. "failure@razorpay" always fails, so you can try that path.
 */
export const simulatedPayout: SendPayout = async ({ upiId }) =>
  upiId === "failure@razorpay" ? "failed" : "processed";

interface Withdrawal {
  id: string;
  walletId: string;
  amountPaise: bigint;
  upiId: string;
  status: PayoutStatus;
  holdId: string;
}

const COLUMNS = `id, wallet_id AS "walletId", amount_paise AS "amountPaise",
  upi_id AS "upiId", status, hold_transaction_id AS "holdId"`;

/** Pays out from a wallet, at most once per key. A retry finishes a cut-off attempt. */
export async function withdraw(
  pool: pg.Pool,
  send: SendPayout,
  key: string,
  w: { walletId: string; amountPaise: bigint; upiId: string },
): Promise<{ id: string; status: PayoutStatus }> {
  await getWallet(pool, w.walletId);

  const withdrawal = await withTransaction(pool, async (client) => {
    // As in transferOnce: a second copy of the request waits here for the first.
    const claimed = await client.query<Withdrawal>(
      `INSERT INTO withdrawals (idempotency_key, wallet_id, amount_paise, upi_id)
       VALUES ($1, $2, $3, $4) ON CONFLICT (idempotency_key) DO NOTHING RETURNING ${COLUMNS}`,
      [key, w.walletId, w.amountPaise, w.upiId],
    );
    const created = claimed.rows[0];
    if (created) {
      const holdId = await hold(client, w, "Withdrawal");
      await client.query("UPDATE withdrawals SET hold_transaction_id = $2 WHERE id = $1", [
        created.id,
        holdId,
      ]);
      return { ...created, holdId };
    }

    const { rows } = await client.query<Withdrawal>(
      `SELECT ${COLUMNS} FROM withdrawals WHERE idempotency_key = $1`,
      [key],
    );
    const first = rows[0]!;
    const same =
      first.walletId === w.walletId.toLowerCase() &&
      first.amountPaise === w.amountPaise &&
      first.upiId === w.upiId;
    if (!same) {
      throw new IdempotencyKeyReusedError("This key was already used for a different withdrawal");
    }
    return first;
  });
  if (withdrawal.status !== "pending") return withdrawal;

  const result = await send(withdrawal);

  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ status: PayoutStatus }>(
      "SELECT status FROM withdrawals WHERE id = $1 FOR UPDATE",
      [withdrawal.id],
    );
    // Another copy of this request may have finished first.
    if (rows[0]!.status !== "pending") return { id: withdrawal.id, status: rows[0]!.status };

    if (result === "processed") {
      await settle(client, "payouts", withdrawal.amountPaise, "Withdrawal completed");
    } else {
      await release(client, withdrawal.holdId, "Withdrawal failed");
    }
    await client.query("UPDATE withdrawals SET status = $2 WHERE id = $1", [
      withdrawal.id,
      result,
    ]);
    return { id: withdrawal.id, status: result };
  });
}
