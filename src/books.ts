import type pg from "pg";

export interface BooksLine {
  name: string;
  amountPaise: bigint;
}

/**
 * The whole ledger as two lists: where the money is, and whose it is. Every
 * transaction is balanced, so the two must always add up to the same total.
 */
export async function readBooks(
  pool: pg.Pool,
): Promise<{ held: BooksLine[]; owed: BooksLine[]; users: number }> {
  const { rows } = await pool.query<BooksLine & { side: "held" | "owed" }>(
    `SELECT side, name, sum(balance_paise)::bigint AS "amountPaise"
     FROM (
       SELECT balance_paise,
              CASE WHEN type IN ('asset', 'expense') THEN 'held' ELSE 'owed' END AS side,
              CASE
                WHEN code IS NOT NULL OR type <> 'liability' THEN name
                WHEN owner_id IS NOT NULL THEN 'User wallets'
                ELSE 'Wallets without an owner'
              END AS name
       FROM accounts
     ) lines
     GROUP BY side, name
     ORDER BY abs(sum(balance_paise)) DESC, name`,
  );
  const users = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM users");
  const side = (wanted: "held" | "owed") =>
    rows
      .filter((row) => row.side === wanted && row.amountPaise !== 0n)
      .map(({ name, amountPaise }) => ({ name, amountPaise }));
  return { held: side("held"), owed: side("owed"), users: users.rows[0]!.n };
}
