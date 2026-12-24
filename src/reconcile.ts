// Compares our ledger with Razorpay's records. Webhooks can be lost and programs can
// stop halfway, so the two will sometimes disagree.
//
// Unfinished work is completed here. Anything that should be impossible is only
// reported, because guessing with money makes a problem worse.
import type pg from "pg";
import { createPool, withTransaction } from "./db.ts";
import { applyPayment, finishRefund, recordFee, refundDeposit } from "./deposits.ts";
import { findBalanceDrift, getAccount, systemAccount } from "./ledger.ts";
import { migrate } from "./migrate.ts";
import type { PayoutStatus } from "./outgoing.ts";
import { Razorpay, razorpayConfig, type RazorpayPayment } from "./razorpay.ts";
import { type SendPayout, simulatedPayout, withdraw } from "./withdrawals.ts";

export interface Report {
  checked: { payments: number; refunds: number };
  /** The money held at Razorpay, according to each side. Null if it was not compared. */
  total: { ledgerPaise: bigint; razorpayPaise: bigint } | null;
  /** Work that had been left unfinished, and is now done. */
  fixed: string[];
  /** Disagreements a person has to look into. */
  problems: { kind: string; id: string; detail: string }[];
}

export async function reconcile(
  pool: pg.Pool,
  razorpay: Razorpay,
  options: { since: Date; sendPayout?: SendPayout },
): Promise<Report> {
  const { since, sendPayout = simulatedPayout } = options;
  const report: Report = { checked: { payments: 0, refunds: 0 }, total: null, fixed: [], problems: [] };
  const balanceAtStart = await razorpay.getBalance();

  // Read our side first. Whatever we have already recorded must then be at Razorpay.
  // The other way round, a payment arriving in between would look like a mistake.
  const paidDeposits = await loadPaidDeposits(pool, since);
  const ourRefunds = await loadRefunds(pool, since);

  const now = new Date();
  const payments = await razorpay.listPayments(since, now);
  await checkTheirPayments(pool, payments, report);
  await checkOurDeposits(pool, razorpay, paidDeposits, payments, report);

  await checkOurRefunds(pool, razorpay, ourRefunds, report);
  await checkTheirRefunds(pool, razorpay, { since, now }, report);

  await finishWithdrawals(pool, sendPayout, report);
  await checkTotal(pool, razorpay, balanceAtStart, report);
  for (const { id, storedPaise, actualPaise } of await findBalanceDrift(pool)) {
    const detail = `Balance is stored as ${storedPaise} paise, but its entries add up to ${actualPaise}`;
    report.problems.push({ kind: "balance_drift", id, detail });
  }
  return report;
}

export const DEFAULT_DAYS = 7;

/** Reconciles the last few days and keeps the report. */
export async function reconcileAndRecord(
  pool: pg.Pool,
  razorpay: Razorpay,
  options: { days?: number; sendPayout?: SendPayout } = {},
): Promise<Report> {
  const { days = DEFAULT_DAYS, sendPayout } = options;
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const report = await reconcile(pool, razorpay, { since, sendPayout });
  // JSON has no BigInt, so amounts are kept as strings of digits.
  const json = JSON.stringify(report, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  await pool.query("INSERT INTO reconciliation_runs (report) VALUES ($1)", [json]);
  return report;
}

/** Is every payment that Razorpay received also in our ledger? */
async function checkTheirPayments(
  pool: pg.Pool,
  payments: RazorpayPayment[],
  report: Report,
): Promise<void> {
  report.checked.payments = payments.length;
  const { rows } = await pool.query<{ orderId: string; paymentId: string | null }>(
    `SELECT order_id AS "orderId", payment_id AS "paymentId" FROM deposits
     WHERE order_id = ANY($1::text[])`,
    [payments.map((payment) => payment.order_id)],
  );
  const deposits = new Map(rows.map((deposit) => [deposit.orderId, deposit]));

  for (const payment of payments) {
    const problem = (kind: string, detail: string) =>
      report.problems.push({ kind, id: payment.id, detail });
    const deposit = deposits.get(payment.order_id ?? "");

    if (payment.status === "authorized" && deposit && !deposit.paymentId) {
      problem("not_captured", "Paid but not captured. Is automatic capture on in Razorpay?");
      continue;
    }
    if (!isReceived(payment) || deposit?.paymentId === payment.id) continue;

    if (!deposit) {
      problem("unknown_payment", `${payment.amount} paise received for an order we do not have`);
    } else if (payment.amount_refunded > 0 && !deposit.paymentId) {
      problem("refunded_elsewhere", "Never credited here, and already refunded at Razorpay");
    } else {
      // The same function the webhook uses, so a late webhook cannot credit it again.
      const outcome = await withTransaction(pool, (client) =>
        applyPayment(client, {
          id: payment.id,
          orderId: payment.order_id!,
          amountPaise: BigInt(payment.amount),
          currency: payment.currency,
          feePaise: payment.fee === null ? null : BigInt(payment.fee),
        }),
      );
      if (outcome === "applied") {
        report.fixed.push(`Credited payment ${payment.id}, whose webhook never arrived`);
      } else if (outcome !== "ignored: already credited") {
        problem("not_credited", outcome);
      }
    }
  }
}

interface PaidDeposit {
  id: string;
  paymentId: string;
  orderId: string;
  amountPaise: bigint;
  feePaise: bigint | null;
}

/** Did Razorpay really receive every payment we credited, and do we know its fee? */
async function checkOurDeposits(
  pool: pg.Pool,
  razorpay: Razorpay,
  deposits: PaidDeposit[],
  payments: RazorpayPayment[],
  report: Report,
): Promise<void> {
  const listed = new Map(payments.map((payment) => [payment.id, payment]));
  for (const { id, paymentId, orderId, amountPaise, feePaise } of deposits) {
    const payment = listed.get(paymentId) ?? (await razorpay.getPayment(paymentId));
    const problem = (kind: string, detail: string) => report.problems.push({ kind, id, detail });

    if (!payment || !isReceived(payment)) {
      problem("payment_missing", `We credited ${paymentId}, but Razorpay did not receive it`);
    } else if (BigInt(payment.amount) !== amountPaise || payment.order_id !== orderId) {
      problem(
        "payment_differs",
        `We credited ${amountPaise} paise for ${paymentId}; Razorpay received ${payment.amount}`,
      );
    } else if (feePaise === null && payment.fee !== null) {
      const fee = BigInt(payment.fee);
      if (await withTransaction(pool, (client) => recordFee(client, id, fee))) {
        report.fixed.push(`Recorded the ${rupees(fee)} fee for payment ${paymentId}`);
      }
    }
  }
}

interface OurRefund {
  id: string;
  depositId: string;
  paymentId: string;
  status: PayoutStatus;
}

/** Finishes refunds that were cut off, and checks that finished ones really happened. */
async function checkOurRefunds(
  pool: pg.Pool,
  razorpay: Razorpay,
  refunds: OurRefund[],
  report: Report,
): Promise<void> {
  for (const refund of refunds) {
    const { id } = refund;
    const theirs = await razorpay.findRefund(refund);

    if (refund.status !== "pending") {
      const happened = theirs !== null && theirs.status !== "failed";
      if (happened !== (refund.status === "processed")) {
        const detail = `Refund is ${refund.status} here, but ${theirs?.status ?? "missing"} at Razorpay`;
        report.problems.push({ kind: "refund_differs", id, detail });
      }
    } else if (theirs?.status === "processed" || theirs?.status === "failed") {
      const { status } = theirs;
      const outcome = await withTransaction(pool, (client) => finishRefund(client, id, status));
      if (outcome === "applied") report.fixed.push(`Marked refund ${id} as ${status}`);
    } else if (!theirs) {
      try {
        const { status, reason } = await refundDeposit(pool, razorpay, refund.depositId);
        const because = reason ? ` (${reason})` : "";
        report.fixed.push(`Sent refund ${id} again; it is now ${status}${because}`);
      } catch (error) {
        const detail = `Could not send it again: ${(error as Error).message}`;
        report.problems.push({ kind: "refund_stuck", id, detail });
      }
    }
  }
}

/** Finds refunds made outside this app, such as by hand in the Razorpay Dashboard. */
async function checkTheirRefunds(
  pool: pg.Pool,
  razorpay: Razorpay,
  period: { since: Date; now: Date },
  report: Report,
): Promise<void> {
  const refunds = await razorpay.listRefunds(period.since, period.now);
  report.checked.refunds = refunds.length;
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM refunds WHERE id::text = ANY($1::text[])",
    [refunds.map((refund) => refund.receipt)],
  );
  const known = new Set(rows.map((row) => row.id));
  for (const { id, receipt, status, amount, payment_id } of refunds) {
    if (status === "failed" || known.has(receipt ?? "")) continue;
    const detail = `${amount} paise of ${payment_id} refunded outside PaymePlz`;
    report.problems.push({ kind: "unknown_refund", id, detail });
  }
}

/** Repeats withdrawals that were cut off. The same key means they still pay once. */
async function finishWithdrawals(
  pool: pg.Pool,
  sendPayout: SendPayout,
  report: Report,
): Promise<void> {
  const { rows } = await pool.query<{
    id: string;
    key: string;
    walletId: string;
    amountPaise: bigint;
    upiId: string;
  }>(
    `SELECT id, idempotency_key AS key, wallet_id AS "walletId",
            amount_paise AS "amountPaise", upi_id AS "upiId"
     FROM withdrawals WHERE status = 'pending'`,
  );
  for (const { id, key, ...withdrawal } of rows) {
    try {
      const { status } = await withdraw(pool, sendPayout, key, withdrawal);
      report.fixed.push(`Finished withdrawal ${id}; it is now ${status}`);
    } catch (error) {
      const detail = `Could not finish it: ${(error as Error).message}`;
      report.problems.push({ kind: "withdrawal_stuck", id, detail });
    }
  }
}

/**
 * Compares the whole balance. This catches what checking one item at a time cannot,
 * such as a charge we do not know about.
 */
async function checkTotal(
  pool: pg.Pool,
  razorpay: Razorpay,
  balanceAtStart: bigint,
  report: Report,
): Promise<void> {
  // While money is moving, the two sides differ for a good reason. Do not raise a
  // false alarm: the next run will compare them.
  const { rowCount } = await pool.query("SELECT FROM refunds WHERE status = 'pending'");
  const razorpayPaise = await razorpay.getBalance();
  if (rowCount !== 0 || razorpayPaise !== balanceAtStart) return;

  const gateway = await getAccount(pool, await systemAccount(pool, "gateway"));
  report.total = { ledgerPaise: gateway.balancePaise, razorpayPaise };
  if (razorpayPaise !== gateway.balancePaise) {
    const detail = `Razorpay holds ${rupees(razorpayPaise)}, but the ledger says ${rupees(gateway.balancePaise)}`;
    report.problems.push({ kind: "total_differs", id: gateway.id, detail });
  }
}

function rupees(paise: bigint): string {
  const size = paise < 0n ? -paise : paise;
  return `${paise < 0n ? "-" : ""}₹${size / 100n}.${String(size % 100n).padStart(2, "0")}`;
}

/** "refunded" counts too: the money did arrive before it went back. */
function isReceived(payment: RazorpayPayment): boolean {
  return payment.status === "captured" || payment.status === "refunded";
}

async function loadPaidDeposits(pool: pg.Pool, since: Date): Promise<PaidDeposit[]> {
  const { rows } = await pool.query<PaidDeposit>(
    `SELECT id, payment_id AS "paymentId", order_id AS "orderId",
            amount_paise AS "amountPaise", fee_paise AS "feePaise"
     FROM deposits
     WHERE payment_id IS NOT NULL AND (created_at >= $1 OR fee_paise IS NULL)`,
    [since],
  );
  return rows;
}

async function loadRefunds(pool: pg.Pool, since: Date): Promise<OurRefund[]> {
  // A pending refund is always checked, however old it is.
  const { rows } = await pool.query<OurRefund>(
    `SELECT r.id, r.deposit_id AS "depositId", d.payment_id AS "paymentId", r.status
     FROM refunds r JOIN deposits d ON d.id = r.deposit_id
     WHERE r.created_at >= $1 OR r.status = 'pending'`,
    [since],
  );
  return rows;
}

if (import.meta.main) {
  const days = Number(process.argv[2] ?? DEFAULT_DAYS);
  const config = razorpayConfig(process.env);
  if (!config || !(days > 0)) {
    console.error(config ? "Usage: npm run reconcile -- DAYS" : "Fill in .env first. See the README.");
    process.exit(1);
  }
  const pool = createPool();
  try {
    await migrate(pool);
    const report = await reconcileAndRecord(pool, new Razorpay(config), { days });
    const { checked, total, fixed, problems } = report;

    console.log(`Checked ${checked.payments} payments and ${checked.refunds} refunds at Razorpay.`);
    for (const line of fixed) console.log(`  FIXED    ${line}`);
    for (const { kind, id, detail } of problems) console.log(`  PROBLEM  ${kind} ${id}: ${detail}`);
    if (total) {
      const { ledgerPaise, razorpayPaise } = total;
      console.log(`Held at Razorpay: ${rupees(razorpayPaise)}. In the ledger: ${rupees(ledgerPaise)}.`);
    } else {
      console.log("Money is still moving, so the totals were not compared. Run this again later.");
    }
    if (problems.length === 0) console.log("No problems found.");
    // A non-zero exit code lets a scheduler raise the alarm.
    else process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
