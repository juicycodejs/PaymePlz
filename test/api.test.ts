import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { buildApi } from "../src/api.ts";
import { findBalanceDrift } from "../src/ledger.ts";
import * as helpers from "./helpers.ts";
import { createTestDatabase } from "./helpers.ts";

let pool: pg.Pool;
let app: FastifyInstance;
let url: string;

before(async () => {
  pool = await createTestDatabase("paymeplz_test_api");
  app = buildApi(pool);
  // A real server on a free port, so the tests use real network requests.
  url = await app.listen({ host: "127.0.0.1", port: 0 });
});
after(async () => {
  await app?.close();
  await pool?.end();
});

const balance = (id: string) => helpers.balance(pool, id);
const wallet = (paise?: bigint) => helpers.wallet(pool, paise);

async function send(body: Record<string, unknown>, key: string | null = randomUUID()) {
  const response = await fetchWithRetry(`${url}/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key && { "Idempotency-Key": key }) },
    body: JSON.stringify({ description: "Test", ...body }),
  });
  return {
    status: response.status,
    replayed: response.headers.get("Idempotent-Replayed") === "true",
    body: (await response.json()) as { transactionId?: string; code?: string },
  };
}

/**
 * Windows refuses connections when about 200 are already waiting to be accepted. A
 * refused request never reached the server, so try again, as a real client would.
 */
async function fetchWithRetry(address: string, options: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(address, options);
    } catch (error) {
      const { code } = (error as { cause?: { code?: string } }).cause ?? {};
      if (code !== "ECONNREFUSED" || attempt === 20) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

async function countTransactions(description: string): Promise<number> {
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM transactions WHERE description = $1",
    [description],
  );
  return rows[0].n;
}

test("a wallet can be created and read", async () => {
  const created = await fetch(`${url}/wallets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Asha" }),
  });
  assert.equal(created.status, 201);
  const wallet = (await created.json()) as { id: string };
  const read = await fetch(`${url}/wallets/${wallet.id}`);
  assert.deepEqual(await read.json(), { id: wallet.id, name: "Asha", balancePaise: "0" });
});

test("internal accounts are not visible as wallets", async () => {
  const { gateway } = await wallet(1_00n);
  assert.equal((await fetch(`${url}/wallets/${gateway}`)).status, 404);
});

test("a retried transfer moves the money once", async () => {
  const [a, b] = [await wallet(100_00n), await wallet()];
  const request = { from: a.id, to: b.id, amountPaise: "3000" };
  const key = randomUUID();

  const first = await send(request, key);
  const retry = await send(request, key);

  assert.equal(first.status, 201);
  assert.equal(first.replayed, false);
  assert.equal(retry.status, 201);
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.body, first.body);
  assert.equal(await balance(a.id), 70_00n);
});

test("the same request sent 50 times at once moves the money once", async () => {
  const [a, b] = [await wallet(100_00n), await wallet()];
  const request = { from: a.id, to: b.id, amountPaise: "100" };
  const key = randomUUID();

  const results = await Promise.all(Array.from({ length: 50 }, () => send(request, key)));

  assert.ok(results.every((r) => r.status === 201));
  assert.equal(new Set(results.map((r) => r.body.transactionId)).size, 1);
  assert.equal(results.filter((r) => !r.replayed).length, 1);
  assert.equal(await balance(b.id), 1_00n);
});

test("two keys mean two transfers", async () => {
  const [a, b] = [await wallet(100_00n), await wallet()];
  const request = { from: a.id, to: b.id, amountPaise: "100" };
  await send(request);
  await send(request);
  assert.equal(await balance(b.id), 2_00n);
});

test("a key cannot be reused for a different transfer", async () => {
  const [a, b] = [await wallet(100_00n), await wallet()];
  const key = randomUUID();
  await send({ from: a.id, to: b.id, amountPaise: "100" }, key);
  const reused = await send({ from: a.id, to: b.id, amountPaise: "200" }, key);
  assert.equal(reused.status, 422);
  assert.equal(reused.body.code, "idempotency_key_reused");
  assert.equal(await balance(b.id), 1_00n);
});

test("a failed transfer does not use up its key", async () => {
  const [a, b, c] = [await wallet(), await wallet(), await wallet(5_00n)];
  const request = { from: a.id, to: b.id, amountPaise: "500" };
  const key = randomUUID();

  const refused = await send(request, key);
  assert.equal(refused.status, 422);
  assert.equal(refused.body.code, "insufficient_funds");

  await send({ from: c.id, to: a.id, amountPaise: "500" }); // Now there is enough.
  assert.equal((await send(request, key)).status, 201);
  assert.equal(await balance(b.id), 5_00n);
});

test("bad requests are refused", async () => {
  const [a, b] = [await wallet(100_00n), await wallet()];
  const good = { from: a.id, to: b.id, amountPaise: "100" };

  assert.equal((await send(good, null)).status, 400, "no idempotency key");
  for (const amountPaise of [100, "0", "-5", "1.5", "1e3", "", null]) {
    assert.equal((await send({ ...good, amountPaise })).status, 400, `amount ${amountPaise}`);
  }
  assert.equal((await send({ ...good, from: "me" })).status, 400, "not a UUID");
  assert.equal((await send({ ...good, currency: "USD" })).status, 400, "unknown field");
  assert.equal((await send({ ...good, to: a.id })).status, 400, "to self");
  assert.equal((await send({ ...good, from: a.gateway })).status, 400, "not a wallet");
  assert.equal((await send({ ...good, to: randomUUID() })).status, 404, "unknown wallet");
  assert.equal(await balance(a.id), 100_00n);
});

test("1,000 parallel transfers cannot overdraw a wallet", async () => {
  const [a, b] = [await wallet(600_00n), await wallet()];
  const results = await Promise.all(
    Array.from({ length: 1000 }, () => send({ from: a.id, to: b.id, amountPaise: "100" })),
  );
  assert.equal(results.filter((r) => r.status === 201).length, 600);
  assert.equal(results.filter((r) => r.body.code === "insufficient_funds").length, 400);
  assert.equal(await balance(a.id), 0n);
  assert.equal(await balance(b.id), 600_00n);
});

test("1,000 parallel transfers, each sent twice, all happen exactly once", async () => {
  const description = "Sent twice";
  const wallets = await Promise.all(Array.from({ length: 10 }, () => wallet(1_000_00n)));
  const transfers = Array.from({ length: 1000 }, (_, i) => ({
    key: randomUUID(),
    from: wallets[i % 10]!.id,
    // Steps of 1 to 9, so a transfer never goes to its own sender.
    to: wallets[(i + 1 + (i % 9)) % 10]!.id,
    amountPaise: String(1 + (i % 100)),
  }));
  const run = () =>
    Promise.all(transfers.map(({ key, ...t }) => send({ ...t, description }, key)));

  const [first, second] = await Promise.all([run(), run()]);

  assert.ok([...first, ...second].every((r) => r.status === 201));
  first.forEach((r, i) => assert.equal(r.body.transactionId, second[i]!.body.transactionId));
  assert.equal(await countTransactions(description), 1000);

  const expected = new Map(wallets.map((w) => [w.id, 1_000_00n]));
  for (const { from, to, amountPaise } of transfers) {
    expected.set(from, expected.get(from)! - BigInt(amountPaise));
    expected.set(to, expected.get(to)! + BigInt(amountPaise));
  }
  for (const [id, paise] of expected) assert.equal(await balance(id), paise);
  assert.deepEqual(await findBalanceDrift(pool), []);
});
