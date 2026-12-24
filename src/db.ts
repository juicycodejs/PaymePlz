import pg from "pg";

// Postgres bigint does not fit in a JavaScript number, so the driver returns a
// string by default. Money must stay exact: parse it as BigInt instead.
pg.types.setTypeParser(pg.types.builtins.INT8, BigInt);

export const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/paymeplz";

export function createPool(connectionString = DATABASE_URL): pg.Pool {
  return new pg.Pool({ connectionString });
}

/** Runs `work` in one database transaction: all of it is saved, or none of it. */
export async function withTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // If even ROLLBACK fails, the connection is unusable: drop it from the pool.
    await client.query("ROLLBACK").catch(() => (broken = true));
    throw error;
  } finally {
    client.release(broken);
  }
}
