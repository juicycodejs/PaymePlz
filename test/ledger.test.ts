import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type pg from "pg";
import { createPool, DATABASE_URL, withTransaction } from "../src/db.ts";
import {
  createAccount, findBalanceDrift, getAccount, InsufficientFundsError, LedgerError,
  postTransaction, reverseTransaction, transfer,
} from "../src/ledger.ts";
import { migrate } from "../src/migrate.ts";

// Tests get their own database, rebuilt on every run, so they never touch dev data.
const TEST_DB = "paymeplz_test";
let pool: pg.Pool;

before(async () => {
  const admin = createPool();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();

  const url = new URL(DATABASE_URL);
  url.pathname = TEST_DB;
  pool = createPool(url.href);
  await migrate(pool);
});

after(() => pool?.end());

const balance = async (id: string) => (await getAccount(pool, id)).balancePaise;

/** A wallet holding `paise`, funded the way a real deposit would be. */
async function wallet(paise = 0n) {
  const { id } = await createAccount(pool, { name: "Wallet", type: "liability" });
  if (paise === 0n) return { id, deposit: "", gateway: "" };
  const { id: gateway } = await createAccount(pool, { name: "Gateway", type: "asset" });
  const deposit = await postTransaction(pool, {
    description: "Deposit",
    entries: [
      { accountId: gateway, direction: "debit", amountPaise: paise },
      { accountId: id, direction: "credit", amountPaise: paise },
    ],
  });
  return { id, deposit, gateway };
}

test("a deposit raises both the gateway asset and the wallet", async () => {
  const w = await wallet(500_00n);
  assert.equal(await balance(w.id), 500_00n);
  assert.equal(await balance(w.gateway), 500_00n);
});

test("a transfer moves the exact amount", async () => {
  const [a, b] = [await wallet(100_00n), await wallet()];
  await transfer(pool, { from: a.id, to: b.id, amountPaise: 30_01n, description: "Tea" });
  assert.equal(await balance(a.id), 69_99n);
  assert.equal(await balance(b.id), 30_01n);
});

test("amounts beyond Number.MAX_SAFE_INTEGER stay exact", async () => {
  const w = await wallet(9_007_199_254_740_993n);
  assert.equal(await balance(w.id), 9_007_199_254_740_993n);
});

test("an overdraft is refused and nothing is saved", async () => {
  const [a, b] = [await wallet(10_00n), await wallet()];
  await assert.rejects(
    transfer(pool, { from: a.id, to: b.id, amountPaise: 10_01n, description: "Too much" }),
    InsufficientFundsError,
  );
  assert.equal(await balance(a.id), 10_00n);
  assert.equal(await balance(b.id), 0n);
});

test("invalid transfers are refused", async () => {
  const [a, b] = [await wallet(10_00n), await wallet()];
  const attempt = (from: string, to: string, amountPaise: bigint) =>
    assert.rejects(transfer(pool, { from, to, amountPaise, description: "Bad" }), LedgerError);

  await attempt(a.id, b.id, 0n);
  await attempt(a.id, b.id, -5n);
  await attempt(a.id, a.id, 5n);
  await attempt(a.id, "00000000-0000-0000-0000-000000000000", 5n);
  await attempt(a.gateway, b.id, 5n);
});

test("the database itself refuses an unbalanced transaction", async () => {
  const [a, b] = [await wallet(10_00n), await wallet()];
  // Raw SQL, skipping ledger.ts, to prove the rule does not depend on it.
  const insert = (debit: number, credit: number) =>
    withTransaction(pool, async (client) => {
      const { rows } = await client.query(
        "INSERT INTO transactions (description) VALUES ('raw') RETURNING id",
      );
      await client.query(
        `INSERT INTO entries (transaction_id, account_id, direction, amount_paise)
         VALUES ($1, $2, 'debit', $4), ($1, $3, 'credit', $5)`,
        [rows[0].id, a.id, b.id, debit, credit],
      );
    });

  await assert.rejects(insert(100, 99), /is unbalanced/);
  assert.equal(await balance(a.id), 10_00n);
  await insert(100, 100); // The same SQL works once it balances.
  assert.equal(await balance(a.id), 9_00n);
});

test("the database refuses a transaction with no entries", async () => {
  await assert.rejects(
    pool.query("INSERT INTO transactions (description) VALUES ('empty')"),
    /is unbalanced/,
  );
});

test("the database refuses an overdraft", async () => {
  const a = await wallet(10_00n);
  await assert.rejects(
    pool.query("UPDATE accounts SET balance_paise = -1 WHERE id = $1", [a.id]),
    /no_overdraft/,
  );
});

test("history cannot be edited, deleted or added to", async () => {
  const [a, b] = [await wallet(10_00n), await wallet(10_00n)];
  for (const sql of [
    "UPDATE entries SET amount_paise = 1",
    "DELETE FROM entries",
    "TRUNCATE entries",
    "UPDATE transactions SET description = 'x'",
    "DELETE FROM transactions",
    "TRUNCATE transactions CASCADE",
  ]) {
    await assert.rejects(pool.query(sql), /append-only/, sql);
  }
  await assert.rejects(
    pool.query(
      `INSERT INTO entries (transaction_id, account_id, direction, amount_paise)
       VALUES ($1, $2, 'debit', 5), ($1, $3, 'credit', 5)`,
      [a.deposit, b.id, b.gateway],
    ),
    /already committed/,
  );
});

test("a reversal restores balances, and works only once", async () => {
  const [a, b] = [await wallet(50_00n), await wallet()];
  const id = await transfer(pool, {
    from: a.id, to: b.id, amountPaise: 20_00n, description: "Mistake",
  });
  // Both at once: exactly one may win.
  const results = await Promise.allSettled([
    reverseTransaction(pool, id, "Undo"),
    reverseTransaction(pool, id, "Undo again"),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await assert.rejects(reverseTransaction(pool, id, "Undo later"), LedgerError);
  assert.equal(await balance(a.id), 50_00n);
  assert.equal(await balance(b.id), 0n);
});

test("parallel transfers cannot spend the same money twice", async () => {
  const [a, b] = [await wallet(10_00n), await wallet()];
  const results = await Promise.allSettled(
    Array.from({ length: 50 }, () =>
      transfer(pool, { from: a.id, to: b.id, amountPaise: 1_00n, description: "Race" }),
    ),
  );
  const failures = results.filter((r) => r.status === "rejected");
  assert.equal(failures.length, 40);
  assert.ok(failures.every((f) => f.reason instanceof InsufficientFundsError));
  assert.equal(await balance(a.id), 0n);
  assert.equal(await balance(b.id), 10_00n);
});

test("opposite transfers do not deadlock", async () => {
  const [a, b] = [await wallet(100_00n), await wallet(100_00n)];
  await Promise.all(
    Array.from({ length: 50 }, (_, i) => {
      const [from, to] = i % 2 ? [a.id, b.id] : [b.id, a.id];
      return transfer(pool, { from, to, amountPaise: 1_00n, description: "Swap" });
    }),
  );
  assert.equal(await balance(a.id), 100_00n);
  assert.equal(await balance(b.id), 100_00n);
});

test("drift detection finds a tampered balance, and nothing else", async () => {
  assert.deepEqual(await findBalanceDrift(pool), []);
  const a = await wallet(10_00n);
  await pool.query("UPDATE accounts SET balance_paise = 9999 WHERE id = $1", [a.id]);
  assert.deepEqual(await findBalanceDrift(pool), [
    { id: a.id, storedPaise: 9999n, actualPaise: 10_00n },
  ]);
});
