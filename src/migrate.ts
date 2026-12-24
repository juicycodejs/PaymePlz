import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";
import { createPool, withTransaction } from "./db.ts";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

/** Applies each migration that has not run yet, in filename order. */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  await pool.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)");
  const { rows } = await pool.query<{ name: string }>("SELECT name FROM schema_migrations");
  const done = new Set(rows.map((row) => row.name));

  const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort();
  const pending = files.filter((f) => !done.has(f));
  for (const name of pending) {
    const sql = await readFile(new URL(name, MIGRATIONS), "utf8");
    await withTransaction(pool, async (client) => {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
    });
  }
  return pending;
}

if (import.meta.main) {
  const pool = createPool();
  try {
    const applied = await migrate(pool);
    console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Already up to date");
  } finally {
    await pool.end();
  }
}
