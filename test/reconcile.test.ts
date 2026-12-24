import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import type pg from "pg";
import { refundDeposit, startDeposit } from "../src/deposits.ts";
import { type SystemAccount, systemAccount } from "../src/ledger.ts";
import { reconcile } from "../src/reconcile.ts";
import { handleEvent } from "../src/webhooks.ts";
import { withdraw } from "../src/withdrawals.ts";
import { paymentCaptured, refundEvent, startFakeRazorpay } from "./fake-razorpay.ts";
import * as helpers from "./helpers.ts";
import { createTestDatabase } from "./helpers.ts";

let pool: pg.Pool;
let razorpay: Awaited<ReturnType<typeof startFakeRazorpay>>;

// Each test plants its own mistake, so each starts with clean books.
beforeEach(async () => {
  pool = await createTestDatabase("paymeplz_test_reconcile");
  razorpay = await startFakeRazorpay();
});
afterEach(async () => {
  await razorpay.close();
  await pool.end();
});

const run = () => reconcile(pool, razorpay.client, { since: new Date(Date.now() - 60_000) });
const kinds = async () => (await run()).problems.map((problem) => problem.kind);
const balance = (id: string) => helpers.balance(pool, id);
const system = async (code: SystemAccount) => balance(await systemAccount(pool, code));
const webhook = (event: object) => handleEvent(pool, randomUUID(), event);

async function newDeposit() {
  const wallet = await helpers.wallet(pool);
  const { id } = await startDeposit(pool, razorpay.client, {
    walletId: wallet.id,
    amountPaise: 500_00n,
  });
  return { id, wallet: wallet.id, order: razorpay.orders.at(-1)! };
}

async function paidDeposit() {
  const deposit = await newDeposit();
  const payment = razorpay.pay(deposit.order);
  const event = paymentCaptured(deposit.order, payment.id, payment.fee);
  assert.equal(await webhook(event), "applied");
  return { ...deposit, payment };
}

/** Running it a second time must find nothing left to do. */
async function assertSettled() {
  const { fixed, problems, total } = await run();
  assert.deepEqual({ fixed, problems }, { fixed: [], problems: [] });
  assert.ok(total);
  assert.equal(total.ledgerPaise, total.razorpayPaise);
}

test("books that agree are left alone", async () => {
  await newDeposit(); // Never paid.
  const failed = await newDeposit();
  razorpay.pay(failed.order, { status: "failed" });
  const refunded = await paidDeposit();
  const { id } = await refundDeposit(pool, razorpay.client, refunded.id);
  razorpay.refunds.get(id)!.status = "processed";
  await webhook(refundEvent("processed", id));
  refunded.payment.status = "refunded";
  refunded.payment.amount_refunded = 500_00;
  await assertSettled();
});

test("a payment whose webhook was lost is credited once", async () => {
  const { wallet, order } = await newDeposit();
  const payment = razorpay.pay(order);

  assert.equal((await run()).fixed.length, 1);
  assert.equal(await balance(wallet), 500_00n);
  await assertSettled();

  // The webhook turns up after all.
  assert.match(await webhook(paymentCaptured(order, payment.id)), /already credited/);
  assert.equal(await balance(wallet), 500_00n);
});

test("reconciling while the webhook arrives credits the payment once", async () => {
  const { wallet, order } = await newDeposit();
  const payment = razorpay.pay(order);
  await Promise.all([run(), webhook(paymentCaptured(order, payment.id)), run()]);
  assert.equal(await balance(wallet), 500_00n);
});

test("more payments than fit on one page are all found", async () => {
  const deposits = [];
  for (let i = 0; i < 205; i++) deposits.push(await newDeposit());
  for (const { order } of deposits) razorpay.pay(order);
  const { checked, fixed } = await run();
  assert.equal(checked.payments, 205);
  assert.equal(fixed.length, 205);
});

test("payments that cannot be credited are reported", async () => {
  const waiting = await newDeposit();
  razorpay.pay(waiting.order, { status: "authorized" });
  razorpay.pay({ id: "order_unknown", amount: 100 });
  const wrongAmount = await newDeposit();
  razorpay.pay(wrongAmount.order, { amount: 1 });
  const refunded = await newDeposit();
  razorpay.pay(refunded.order, { status: "refunded", amount_refunded: 500_00 });
  const paidTwice = await paidDeposit();
  razorpay.pay(paidTwice.order);

  assert.deepEqual((await kinds()).sort(), [
    "not_captured", "not_credited", "not_credited", "refunded_elsewhere", "total_differs",
    "unknown_payment",
  ]);
  for (const { wallet } of [waiting, wrongAmount, refunded]) assert.equal(await balance(wallet), 0n);
  assert.equal(await balance(paidTwice.wallet), 500_00n);
});

test("a credit with no payment behind it is reported", async () => {
  const { order } = await newDeposit();
  await webhook(paymentCaptured(order, "pay_invented"));
  assert.deepEqual(await kinds(), ["payment_missing", "total_differs"]);
});

test("a credit for the wrong amount is reported", async () => {
  const { payment } = await paidDeposit();
  payment.amount = 400_00;
  assert.deepEqual(await kinds(), ["payment_differs", "total_differs"]);
});

test("refunds whose webhooks were lost are finished", async () => {
  const [good, bad] = [await paidDeposit(), await paidDeposit()];
  const done = await refundDeposit(pool, razorpay.client, good.id);
  const failed = await refundDeposit(pool, razorpay.client, bad.id);
  razorpay.refunds.get(done.id)!.status = "processed";
  razorpay.refunds.get(failed.id)!.status = "failed";

  assert.equal((await run()).fixed.length, 2);
  assert.equal(await balance(good.wallet), 0n);
  assert.equal(await balance(bad.wallet), 500_00n);
  assert.equal(await system("outgoing"), 0n);
  await assertSettled();
});

test("a refund that never reached Razorpay is sent again", async () => {
  const deposit = await paidDeposit();
  razorpay.nextRefund = "lose-reply";
  await assert.rejects(refundDeposit(pool, razorpay.client, deposit.id));
  razorpay.refunds.clear(); // As if the request had been lost on the way there.

  const { fixed, problems } = await run();
  assert.match(fixed[0]!, /Sent refund .* again/);
  assert.deepEqual(problems, []);
  assert.equal(razorpay.refunds.size, 1);
  assert.equal(await balance(deposit.wallet), 0n);
});

test("a repeat refused because the first refund worked does not return the money", async () => {
  const deposit = await paidDeposit();
  razorpay.nextRefund = "lose-reply";
  await assert.rejects(refundDeposit(pool, razorpay.client, deposit.id));
  razorpay.nextRefund = "reject";
  assert.equal((await refundDeposit(pool, razorpay.client, deposit.id)).status, "pending");
  assert.equal(await balance(deposit.wallet), 0n);
});

test("refunds that do not match are reported", async () => {
  const [a, b] = [await paidDeposit(), await paidDeposit()];
  // We say it was completed, but Razorpay has no trace of it.
  const { id } = await refundDeposit(pool, razorpay.client, a.id);
  await webhook(refundEvent("processed", id));
  razorpay.refunds.clear();
  // Someone made a refund by hand in the Dashboard.
  razorpay.refunds.set("by-hand", {
    id: "rfnd_by_hand", payment_id: b.payment.id, amount: 100, receipt: null, status: "processed",
  });
  assert.deepEqual((await kinds()).sort(), ["refund_differs", "total_differs", "unknown_refund"]);
});

test("a withdrawal that was cut off is finished once", async () => {
  const { wallet } = await paidDeposit();
  const request = { walletId: wallet, amountPaise: 200_00n, upiId: "asha@upi" };
  const crash = async () => Promise.reject(new Error("connection lost"));
  await assert.rejects(withdraw(pool, crash, "key-1", request));

  const stuck = await reconcile(pool, razorpay.client, { since: new Date(0), sendPayout: crash });
  assert.deepEqual(stuck.problems.map((p) => p.kind), ["withdrawal_stuck"]);

  assert.match((await run()).fixed[0]!, /Finished withdrawal/);
  assert.equal(await balance(wallet), 300_00n);
  await assertSettled();
});

test("a changed balance is reported", async () => {
  const { wallet } = await paidDeposit();
  await pool.query("UPDATE accounts SET balance_paise = 999999 WHERE id = $1", [wallet]);
  assert.deepEqual(await kinds(), ["balance_drift"]);
});

test("a fee that was not known at first is recorded once", async () => {
  const { wallet, order } = await newDeposit();
  const payment = razorpay.pay(order);
  await webhook(paymentCaptured(order, payment.id, null));
  assert.equal(await system("gateway"), 500_00n);

  const reports = await Promise.all([run(), run(), run()]);
  assert.equal(reports.flatMap((report) => report.fixed).length, 1);
  assert.equal(await system("gateway"), 488_20n);
  assert.equal(await system("fees"), 11_80n);
  assert.equal(await balance(wallet), 500_00n);
  await assertSettled();
});

test("a charge nobody told us about is reported", async () => {
  await paidDeposit();
  await assertSettled();
  razorpay.unexplainedPaise = -100;
  const { problems } = await run();
  assert.equal(problems[0]?.kind, "total_differs");
  assert.equal(problems[0]?.detail, "Razorpay holds ₹487.20, but the ledger says ₹488.20");
});

test("totals are not compared while a refund is on its way", async () => {
  const deposit = await paidDeposit();
  await paidDeposit();
  const { id } = await refundDeposit(pool, razorpay.client, deposit.id);
  const { total, problems } = await run();
  assert.equal(total, null);
  assert.deepEqual(problems, []);

  razorpay.refunds.get(id)!.status = "processed";
  assert.equal((await run()).fixed.length, 1);
  await assertSettled();
});

test("totals are not compared if the balance moves during the check", async () => {
  const { wallet } = await paidDeposit();
  const request = { walletId: wallet, amountPaise: 1_00n, upiId: "asha@upi" };
  await assert.rejects(withdraw(pool, async () => Promise.reject(new Error("x")), "key", request));
  // Finishing the withdrawal gives us a moment in the middle of the run.
  const sendPayout = async () => {
    razorpay.unexplainedPaise = 100_00;
    return "processed" as const;
  };
  const report = await reconcile(pool, razorpay.client, { since: new Date(0), sendPayout });
  assert.equal(report.total, null);
  assert.deepEqual(report.problems, []);
});

test("simulated withdrawals do not change the total", async () => {
  const { wallet } = await paidDeposit();
  const send = async () => "processed" as const;
  await withdraw(pool, send, "key", { walletId: wallet, amountPaise: 1_00n, upiId: "asha@upi" });
  await assertSettled();
});

test("the ledger can follow Razorpay below zero", async () => {
  const { id: depositId } = await paidDeposit();
  const { id } = await refundDeposit(pool, razorpay.client, depositId);
  razorpay.refunds.get(id)!.status = "processed";
  assert.equal(await webhook(refundEvent("processed", id)), "applied");
  assert.equal(await system("gateway"), -11_80n); // The fee is not given back.
  await assertSettled();
});
