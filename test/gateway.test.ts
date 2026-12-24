import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { buildApi } from "../src/api.ts";
import { findBalanceDrift, type SystemAccount, systemAccount, transfer } from "../src/ledger.ts";
import { razorpayConfig } from "../src/razorpay.ts";
import { buildWebhookServer } from "../src/webhooks.ts";
import { type SendPayout, simulatedPayout } from "../src/withdrawals.ts";
import { paymentCaptured, refundEvent, sign, startFakeRazorpay } from "./fake-razorpay.ts";
import * as helpers from "./helpers.ts";
import { createTestDatabase, owners } from "./helpers.ts";

let pool: pg.Pool;
let razorpay: Awaited<ReturnType<typeof startFakeRazorpay>>;
let api: FastifyInstance;
let webhooks: FastifyInstance;
let sendPayout: SendPayout = simulatedPayout;

before(async () => {
  pool = await createTestDatabase("paymeplz_test_gateway");
  razorpay = await startFakeRazorpay();
  api = await buildApi(pool, { razorpay: razorpay.client, sendPayout: (p) => sendPayout(p) });
  webhooks = buildWebhookServer(pool, razorpay.client);
});
after(async () => {
  await Promise.all([api?.close(), webhooks?.close(), razorpay?.close()]);
  await pool?.end();
});

// After every test, whatever it did, the books must be right.
afterEach(async () => {
  assert.deepEqual(await findBalanceDrift(pool), []);
  sendPayout = simulatedPayout;
  razorpay.beforeReply = async () => {};
});

const balance = (id: string) => helpers.balance(pool, id);
const system = async (code: SystemAccount) => balance(await systemAccount(pool, code));

/** Calls the API as the owner of a wallet. */
async function call(
  walletId: string,
  url: string,
  payload?: object,
  extra: Record<string, string> = {},
) {
  const method = payload ? "POST" : "GET";
  const headers = { Cookie: owners.get(walletId)!.cookie, ...extra };
  const response = await api.inject({ method, url, headers, ...(payload && { payload }) });
  return { status: response.statusCode, body: response.json() };
}

/** Delivers a webhook the way Razorpay does: as signed raw bytes. */
async function deliver(
  event: object | string,
  { id = randomUUID() as string, signature = "" } = {},
) {
  const payload = typeof event === "string" ? event : JSON.stringify(event);
  const response = await webhooks.inject({
    method: "POST",
    url: "/webhooks/razorpay",
    headers: {
      "Content-Type": "application/json",
      "X-Razorpay-Signature": signature || sign(payload),
      "X-Razorpay-Event-Id": id,
    },
    payload,
  });
  return { status: response.statusCode, outcome: response.json().outcome as string };
}

async function startDeposit(amountPaise = "50000") {
  const wallet = await helpers.wallet(pool);
  const { status, body } = await call(wallet.id, "/deposits", { amountPaise });
  assert.equal(status, 201);
  return { id: body.id, wallet: wallet.id, order: razorpay.orders.at(-1)! };
}

async function paidDeposit() {
  const deposit = await startDeposit();
  assert.equal((await deliver(paymentCaptured(deposit.order))).outcome, "applied");
  return deposit;
}

const refund = ({ id, wallet }: { id: string; wallet: string }) =>
  call(wallet, `/deposits/${id}/refund`, {});

test("live keys and half-finished settings are refused", () => {
  const env = { RAZORPAY_KEY_SECRET: "s", RAZORPAY_WEBHOOK_SECRET: "w" };
  assert.throws(() => razorpayConfig({ ...env, RAZORPAY_KEY_ID: "rzp_live_x" }), /test keys/);
  assert.throws(() => razorpayConfig(env), /all three/);
  assert.equal(razorpayConfig({}), null);
  assert.equal(razorpayConfig({ ...env, RAZORPAY_KEY_ID: "rzp_test_x" })?.keyId, "rzp_test_x");
});

test("a deposit is credited by the webhook, not before", async () => {
  const gatewayBefore = await system("gateway");
  const deposit = await startDeposit();
  assert.equal(deposit.order.amount, 50000);
  assert.equal(deposit.order.receipt, deposit.id);
  assert.equal(await balance(deposit.wallet), 0n);
  assert.equal((await call(deposit.wallet, `/deposits/${deposit.id}`)).body.status, "waiting_for_payment");

  assert.equal((await deliver(paymentCaptured(deposit.order))).outcome, "applied");
  assert.equal(await balance(deposit.wallet), 500_00n);
  assert.equal(await system("gateway"), gatewayBefore + 500_00n);
  assert.equal((await call(deposit.wallet, `/deposits/${deposit.id}`)).body.status, "paid");
});

test("the user gets the full amount and we pay Razorpay's fee", async () => {
  const [gateway, fees] = [await system("gateway"), await system("fees")];
  const { wallet, order } = await startDeposit();
  await deliver(paymentCaptured(order, "pay_with_fee", 11_80));
  assert.equal(await balance(wallet), 500_00n);
  assert.equal(await system("gateway"), gateway + 488_20n);
  assert.equal(await system("fees"), fees + 11_80n);
});

test("many deposits with fees at once do not deadlock", async () => {
  const deposits = [];
  for (let i = 0; i < 40; i++) deposits.push(await startDeposit());
  const results = await Promise.all(
    deposits.map(({ order }) => deliver(paymentCaptured(order, undefined, 11_80))),
  );
  assert.ok(results.every((r) => r.outcome === "applied"));
});

test("the same webhook sent 10 times at once credits the user once", async () => {
  const { wallet, order } = await startDeposit();
  const event = paymentCaptured(order);
  const id = randomUUID();
  const results = await Promise.all(Array.from({ length: 10 }, () => deliver(event, { id })));

  assert.ok(results.every((r) => r.status === 200));
  assert.equal(results.filter((r) => r.outcome === "applied").length, 1);
  assert.equal(await balance(wallet), 500_00n);
});

test("two different events about one payment credit the user once", async () => {
  const { wallet, order } = await startDeposit();
  const event = paymentCaptured(order);
  const results = await Promise.all([deliver(event), deliver(event)]);
  assert.deepEqual(results.map((r) => r.outcome).sort(), ["applied", "ignored: already credited"]);
  assert.equal(await balance(wallet), 500_00n);
});

test("forged and altered webhooks are refused", async () => {
  const { wallet, order } = await startDeposit();
  const body = JSON.stringify(paymentCaptured(order));
  const forged = [
    sign(body, "wrong-secret"),
    sign(body.replace("50000", "60000")), // A real signature, for a different body.
    sign(body).slice(0, -2),
    "nonsense",
  ];
  for (const signature of forged) {
    assert.equal((await deliver(body, { signature })).status, 400, signature);
  }
  assert.equal(await balance(wallet), 0n);
});

test("the signature is checked against the raw bytes", async () => {
  const { wallet, order } = await startDeposit();
  // Same data with unusual spacing. Re-writing the JSON would break the signature.
  const spaced = JSON.stringify(paymentCaptured(order), null, 3);
  assert.equal((await deliver(spaced)).outcome, "applied");
  assert.equal(await balance(wallet), 500_00n);
});

test("payments that do not match an order are recorded but not credited", async () => {
  const { wallet, order } = await startDeposit();
  const wrongAmount = paymentCaptured({ ...order, amount: 1 });
  assert.match((await deliver(wrongAmount)).outcome, /amount does not match/);
  assert.match((await deliver(paymentCaptured({ id: "order_x", amount: 1 }))).outcome, /unknown/);
  assert.equal(await balance(wallet), 0n);

  await deliver(paymentCaptured(order));
  assert.match((await deliver(paymentCaptured(order))).outcome, /already paid by another/);
  assert.equal(await balance(wallet), 500_00n);

  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM webhook_events WHERE outcome LIKE 'ignored: amount%'",
  );
  assert.equal(rows[0].n, 1);
});

test("a refund holds the money first and completes on the webhook", async () => {
  const deposit = await paidDeposit();
  const [gateway, outgoing] = [await system("gateway"), await system("outgoing")];

  const { status, body } = await refund(deposit);
  assert.equal(status, 202);
  assert.equal(body.status, "pending");
  assert.equal(await balance(deposit.wallet), 0n);
  assert.equal(await system("outgoing"), outgoing + 500_00n);
  assert.equal(await system("gateway"), gateway);

  assert.equal((await deliver(refundEvent("processed", body.id))).outcome, "applied");
  assert.match((await deliver(refundEvent("processed", body.id))).outcome, /already processed/);
  assert.match((await deliver(refundEvent("failed", body.id))).outcome, /already processed/);
  assert.equal(await system("outgoing"), outgoing);
  assert.equal(await system("gateway"), gateway - 500_00n);

  assert.deepEqual((await refund(deposit)).body, { id: body.id, status: "processed" });
});

test("10 refund requests at once make one refund", async () => {
  const deposit = await paidDeposit();
  const made = razorpay.refunds.size;
  const results = await Promise.all(Array.from({ length: 10 }, () => refund(deposit)));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal(razorpay.refunds.size, made + 1);
  assert.equal(await balance(deposit.wallet), 0n);
});

test("a refund whose reply was lost can be repeated safely", async () => {
  const deposit = await paidDeposit();
  const made = razorpay.refunds.size;
  razorpay.nextRefund = "lose-reply";

  const lost = await refund(deposit);
  assert.equal(lost.status, 502);
  assert.equal(await balance(deposit.wallet), 0n, "the money stays held");

  assert.equal((await refund(deposit)).body.status, "pending");
  assert.equal(razorpay.refunds.size, made + 1);
});

test("a refund webhook may arrive before the refund reply", async () => {
  const deposit = await paidDeposit();
  let outcome = "";
  razorpay.beforeReply = async (receipt) => {
    outcome = (await deliver(refundEvent("processed", receipt))).outcome;
  };
  assert.equal((await refund(deposit)).status, 202);
  assert.equal(outcome, "applied");
  assert.equal((await refund(deposit)).body.status, "processed");
});

test("a rejected or failed refund returns the money and can be tried again", async () => {
  const deposit = await paidDeposit();
  razorpay.nextRefund = "reject";
  const refused = await refund(deposit);
  assert.equal(refused.body.status, "failed");
  assert.match(refused.body.reason, /Not enough balance/);
  assert.equal(await balance(deposit.wallet), 500_00n);

  const second = await refund(deposit);
  assert.equal((await deliver(refundEvent("failed", second.body.id))).outcome, "applied");
  assert.equal(await balance(deposit.wallet), 500_00n);

  assert.equal((await refund(deposit)).body.status, "pending");
  assert.equal(await balance(deposit.wallet), 0n);
});

test("refunds that cannot be made are refused", async () => {
  const unpaid = await startDeposit();
  assert.equal((await refund(unpaid)).status, 400);
  assert.equal((await refund({ ...unpaid, id: randomUUID() })).status, 404);

  const spent = await paidDeposit();
  await withdraw({ walletId: spent.wallet, amountPaise: "100", upiId: "asha@upi" });
  const made = razorpay.refunds.size;
  assert.equal((await refund(spent)).body.code, "insufficient_funds");
  assert.equal(razorpay.refunds.size, made);
  assert.match((await deliver(refundEvent("processed", null))).outcome, /unknown refund/);
});

const withdraw = (
  { walletId, ...payload }: { walletId: string; amountPaise: string; upiId: string },
  key: string = randomUUID(),
) => call(walletId, "/withdrawals", payload, { "Idempotency-Key": key });

test("a withdrawal pays out once, however often it is sent", async () => {
  const { wallet } = await paidDeposit();
  const [gateway, payouts] = [await system("gateway"), await system("payouts")];
  const request = { walletId: wallet, amountPaise: "20000", upiId: "asha@upi" };
  const key = randomUUID();

  const results = await Promise.all(Array.from({ length: 10 }, () => withdraw(request, key)));
  assert.ok(results.every((r) => r.status === 202 && r.body.status === "processed"));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal(await balance(wallet), 300_00n);
  assert.equal(await system("payouts"), payouts - 200_00n);
  assert.equal(await system("gateway"), gateway, "simulated money never leaves Razorpay");

  const reused = await withdraw({ ...request, amountPaise: "30000" }, key);
  assert.equal(reused.body.code, "idempotency_key_reused");
});

test("many different withdrawals from one wallet at once do not deadlock", async () => {
  const { wallet } = await paidDeposit();
  const request = { walletId: wallet, amountPaise: "1000", upiId: "asha@upi" };
  const results = await Promise.all(Array.from({ length: 60 }, () => withdraw(request)));
  assert.equal(results.filter((r) => r.status === 202).length, 50);
  assert.equal(results.filter((r) => r.body.code === "insufficient_funds").length, 10);
  assert.equal(await balance(wallet), 0n);
});

test("a failed withdrawal returns the money", async () => {
  const { wallet } = await paidDeposit();
  const request = { walletId: wallet, amountPaise: "20000", upiId: "failure@razorpay" };
  assert.equal((await withdraw(request)).body.status, "failed");
  assert.equal(await balance(wallet), 500_00n);
});

test("a withdrawal cut off halfway keeps the money held until it is retried", async () => {
  const { wallet } = await paidDeposit();
  const request = { walletId: wallet, amountPaise: "20000", upiId: "asha@upi" };
  const key = randomUUID();
  const ids: string[] = [];
  sendPayout = async ({ id }) => {
    ids.push(id);
    throw new Error("connection lost");
  };
  assert.equal((await withdraw(request, key)).status, 500);
  assert.equal(await balance(wallet), 300_00n);

  sendPayout = async ({ id }) => {
    ids.push(id);
    return "processed";
  };
  assert.equal((await withdraw(request, key)).body.status, "processed");
  assert.equal(await balance(wallet), 300_00n);
  assert.equal(ids[0], ids[1], "the provider sees the same payout id both times");
});

test("bad deposits and withdrawals are refused", async () => {
  const { wallet } = await paidDeposit();
  const upi = "asha@upi";

  assert.equal((await call(wallet, "/deposits", { amountPaise: "99" })).status, 400);
  assert.equal((await withdraw({ walletId: wallet, amountPaise: "100", upiId: "x" })).status, 400);
  const tooMuch = await withdraw({ walletId: wallet, amountPaise: "50001", upiId: upi });
  assert.equal(tooMuch.body.code, "insufficient_funds");
});

test("the system's own accounts cannot be used as wallets", async () => {
  const { wallet } = await paidDeposit();
  for (const code of ["gateway", "outgoing", "fees", "payouts"] as const) {
    const to = await systemAccount(pool, code);
    const t = { from: wallet, to, amountPaise: 1_00n, description: "x" };
    await assert.rejects(transfer(pool, t), /is not a wallet/);
  }
});

test("a deposit can only be seen, paid or refunded by its owner", async () => {
  const deposit = await paidDeposit();
  const { id: stranger } = await helpers.wallet(pool);
  const made = razorpay.refunds.size;
  assert.equal((await call(stranger, `/deposits/${deposit.id}`)).status, 404);
  assert.equal((await call(stranger, `/deposits/${deposit.id}/pay`)).status, 404);
  assert.equal((await refund({ id: deposit.id, wallet: stranger })).status, 404);
  assert.equal(razorpay.refunds.size, made);
  assert.equal(await balance(deposit.wallet), 500_00n);
});

test("the payment page shows the amount and only the public key", async () => {
  const deposit = await startDeposit("12050");
  const { cookie } = owners.get(deposit.wallet)!;
  const page = await api.inject({ url: `/deposits/${deposit.id}/pay`, headers: { cookie } });
  assert.match(page.body, /₹120\.50/);
  assert.match(page.body, /rzp_test_key/);
  assert.doesNotMatch(page.body, /key-secret|webhook-secret/);

  await deliver(paymentCaptured(deposit.order));
  const paid = await api.inject({ url: `/deposits/${deposit.id}/pay`, headers: { cookie } });
  assert.match(paid.body, /already paid/);
  assert.doesNotMatch(paid.body, /checkout\.razorpay\.com/);
});
