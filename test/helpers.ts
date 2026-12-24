import type pg from "pg";
import { createPool, DATABASE_URL } from "../src/db.ts";
import { createAccount, getAccount, postTransaction } from "../src/ledger.ts";
import { migrate } from "../src/migrate.ts";

/**
 * Builds an empty database for one test file, replacing the last run's. Files run
 * in parallel, so each needs its own name. Your development data is never touched.
 */
export async function createTestDatabase(name: string): Promise<pg.Pool> {
  const admin = createPool();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(DATABASE_URL);
  url.pathname = name;
  const pool = createPool(url.href);
  await migrate(pool);
  return pool;
}

export const balance = async (pool: pg.Pool, id: string) =>
  (await getAccount(pool, id)).balancePaise;

/** A wallet holding `paise`, funded the way a real deposit would be. */
export async function wallet(pool: pg.Pool, paise = 0n) {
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
