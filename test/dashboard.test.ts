import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { buildApi } from "../src/api.ts";
import { handleEvent } from "../src/webhooks.ts";
import { paymentCaptured, startFakeRazorpay } from "./fake-razorpay.ts";
import { createTestDatabase, owners, wallet } from "./helpers.ts";

let pool: pg.Pool;
let razorpay: Awaited<ReturnType<typeof startFakeRazorpay>>;
let app: FastifyInstance;

before(async () => {
  pool = await createTestDatabase("paymeplz_test_dashboard");
  razorpay = await startFakeRazorpay();
  app = await buildApi(pool, { razorpay: razorpay.client });
});
after(async () => {
  await Promise.all([app?.close(), razorpay?.close()]);
  await pool?.end();
});

/** Calls the API as the owner of a wallet. */
async function call(walletId: string, url: string, payload?: object) {
  const response = await app.inject({
    method: payload ? "POST" : "GET",
    url,
    headers: { cookie: owners.get(walletId)!.cookie, "Idempotency-Key": randomUUID() },
    ...(payload && { payload }),
  });
  return { status: response.statusCode, body: response.json() };
}

async function rename(walletId: string, name: string) {
  await pool.query(
    "UPDATE users SET name = $2 WHERE id = (SELECT owner_id FROM accounts WHERE id = $1)",
    [walletId, name],
  );
}

async function deposit(walletId: string) {
  const { body } = await call(walletId, "/deposits", { amountPaise: "50000" });
  const order = razorpay.orders.at(-1)!;
  const payment = razorpay.pay(order);
  await handleEvent(pool, randomUUID(), paymentCaptured(order, payment.id, payment.fee));
  return body.id as string;
}

const history = async (walletId: string) => (await call(walletId, "/me/history")).body.items;

test("history shows every kind of movement with a running balance", async () => {
  const [{ id: asha }, { id: ravi }] = [await wallet(pool), await wallet(pool)];
  await rename(asha, "Asha");
  await rename(ravi, "Ravi");
  const first = await deposit(asha);
  const second = await deposit(asha);
  const lunch = { to: owners.get(ravi)!.email, amountPaise: "12050", description: "Lunch" };
  await call(asha, "/transfers", lunch);
  await call(asha, "/withdrawals", { amountPaise: "10000", upiId: "asha@upi" });
  await call(asha, "/withdrawals", { amountPaise: "10000", upiId: "failure@razorpay" });
  await call(asha, `/deposits/${first}/refund`, {});

  const items = await history(asha);
  const summary = items.map((i: any) => [i.kind, i.amountPaise, i.balancePaise, i.status]);
  assert.deepEqual(summary, [
    ["refund", "-50000", "27950", "pending"],
    ["returned", "10000", "77950", null],
    ["withdrawal", "-10000", "67950", "failed"],
    ["withdrawal", "-10000", "77950", "processed"],
    ["transfer", "-12050", "87950", null],
    ["deposit", "50000", "100000", null],
    ["deposit", "50000", "50000", null],
  ]);
  assert.equal(items[4].person, "Ravi");
  assert.equal(items[4].description, "Lunch");
  assert.equal(items[3].upiId, "asha@upi");
  assert.equal(items[5].refundableDepositId, second);
  assert.equal(items[6].refundableDepositId, null, "already being refunded");

  const [received] = await history(ravi);
  assert.equal(received.person, "Asha");
  assert.equal(received.amountPaise, "12050");
});

test("history is read in pages without gaps or repeats", async () => {
  const [{ id: a }, { id: b }] = [await wallet(pool, 45_00n), await wallet(pool)];
  for (let i = 0; i < 45; i++) {
    const to = owners.get(b)!.email;
    await call(a, "/transfers", { to, amountPaise: "100", description: `Number ${i}` });
  }
  const seen: string[] = [];
  let next: string | null = null;
  let pages = 0;
  do {
    const { body } = await call(b, `/me/history${next ? `?before=${next}` : ""}`);
    seen.push(...body.items.map((item: any) => item.description));
    next = body.next;
    pages++;
  } while (next);
  assert.equal(pages, 3);
  assert.deepEqual(seen, Array.from({ length: 45 }, (_, i) => `Number ${44 - i}`));
});

test("history shows only your own entries, and no other balance", async () => {
  const { id } = await wallet(pool);
  assert.deepEqual(await history(id), []);
  assert.equal((await call(id, "/me/history?before=x")).status, 400);
  assert.equal((await call(id, "/me/history?wallet=y")).status, 400);
});

test("only an admin can see or check the books", async () => {
  const { id } = await wallet(pool);
  assert.equal((await call(id, "/admin/books")).body.code, "not_admin");
  assert.equal((await call(id, "/admin/check", {})).status, 403);
  await makeAdmin(id);
  assert.equal((await call(id, "/admin/books")).status, 200);
  assert.equal((await call(id, "/me")).body.isAdmin, true);
});

test("both sides of the books add up to the same total", async () => {
  const { id } = await wallet(pool, 12_34n);
  await makeAdmin(id);
  const { body } = await call(id, "/admin/books");
  const total = (lines: any[]) => lines.reduce((sum, line) => sum + BigInt(line.amountPaise), 0n);
  assert.ok(total(body.held) > 0n);
  assert.equal(total(body.held), total(body.owed));
});

test("an admin can check against Razorpay, and the result is kept", async () => {
  const { id } = await wallet(pool);
  await makeAdmin(id);
  await call(id, "/deposits", { amountPaise: "50000" });
  razorpay.pay(razorpay.orders.at(-1)!); // Its webhook never arrives.
  razorpay.unexplainedPaise = -1;

  const { body } = await call(id, "/admin/check", {});
  assert.equal(body.lastCheck.fixed.length, 1);
  assert.ok(!Number.isNaN(Date.parse(body.lastCheck.at)));
  assert.equal((await call(id, "/me")).body.balancePaise, "50000");
  assert.deepEqual((await call(id, "/admin/books")).body, body);
});

const makeAdmin = (walletId: string) =>
  pool.query(
    "UPDATE users SET is_admin = true WHERE id = (SELECT owner_id FROM accounts WHERE id = $1)",
    [walletId],
  );
