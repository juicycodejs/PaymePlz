import { createHash } from "node:crypto";
import type pg from "pg";
import { withTransaction } from "./db.ts";
import { LedgerError, transferWithin, type Transfer } from "./ledger.ts";

/** The key was already used for a transfer with different details. */
export class IdempotencyKeyReusedError extends LedgerError {
  override name = "IdempotencyKeyReusedError";
}

/**
 * Makes a transfer at most once per key and sender. Sending the same request again returns
 * the original transaction, with `replayed` set.
 *
 * The key and the money are saved in ONE database transaction. A crash at any
 * point leaves both or neither, so there is never a key without its transfer.
 */
export function transferOnce(
  pool: pg.Pool,
  key: string,
  t: Transfer,
): Promise<{ transactionId: string; replayed: boolean }> {
  const requestHash = hash(t);

  return withTransaction(pool, async (client) => {
    // If another request holding this key is still running, this INSERT waits for
    // it. If that one commits, we insert nothing. If it fails, we take the key.
    const claimed = await client.query(
      `INSERT INTO idempotency_keys (wallet_id, key, request_hash) VALUES ($1, $2, $3)
       ON CONFLICT (wallet_id, key) DO NOTHING`,
      [t.from, key, requestHash],
    );

    if (claimed.rowCount === 0) {
      const { rows } = await client.query<{ requestHash: string; transactionId: string }>(
        `SELECT request_hash AS "requestHash", transaction_id AS "transactionId"
         FROM idempotency_keys WHERE wallet_id = $1 AND key = $2`,
        [t.from, key],
      );
      const first = rows[0]!;
      if (first.requestHash !== requestHash) {
        throw new IdempotencyKeyReusedError("This key was already used for a different transfer");
      }
      return { transactionId: first.transactionId, replayed: true };
    }

    const transactionId = await transferWithin(client, t);
    await client.query(
      "UPDATE idempotency_keys SET transaction_id = $3 WHERE wallet_id = $1 AND key = $2",
      [t.from, key, transactionId],
    );
    return { transactionId, replayed: false };
  });
}

function hash(t: Transfer): string {
  // UUIDs mean the same in either case, so a retry may differ in case only.
  const fields = [
    t.from.toLowerCase(), t.to.toLowerCase(), t.amountPaise.toString(), t.description,
  ];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}
