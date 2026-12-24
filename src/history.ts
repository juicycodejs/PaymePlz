import type pg from "pg";
import type { PayoutStatus } from "./outgoing.ts";

export interface HistoryItem {
  /** Also the cursor for reading older items. */
  id: bigint;
  at: Date;
  kind: "deposit" | "refund" | "withdrawal" | "transfer" | "returned" | "other";
  description: string;
  /** More than zero when money came in, less than zero when it went out. */
  amountPaise: bigint;
  /** What the wallet held just after this item. */
  balancePaise: bigint;
  /** The other person in a transfer. */
  person: string | null;
  upiId: string | null;
  /** For money on its way out. */
  status: PayoutStatus | null;
  /** Set on a deposit that can still be refunded. */
  refundableDepositId: string | null;
}

const PAGE_SIZE = 20;

/** A wallet's entries, newest first. Pass the last id of one page to get the next. */
export async function readHistory(
  pool: pg.Pool,
  walletId: string,
  before: string | null = null,
): Promise<{ items: HistoryItem[]; next: bigint | null }> {
  const { rows } = await pool.query<HistoryItem>(
    `WITH own AS (
       SELECT id, transaction_id, signed,
              (sum(signed) OVER (ORDER BY id))::bigint AS balance
       FROM (
         -- A wallet is a liability, so a credit is money coming in.
         SELECT id, transaction_id,
                CASE direction WHEN 'credit' THEN amount_paise ELSE -amount_paise END AS signed
         FROM entries WHERE account_id = $1
       ) entries_with_sign
     )
     SELECT own.id, t.created_at AS at, t.description,
            own.signed AS "amountPaise", own.balance AS "balancePaise",
            CASE
              WHEN t.reverses_id IS NOT NULL THEN 'returned'
              WHEN d.id IS NOT NULL THEN 'deposit'
              WHEN r.id IS NOT NULL THEN 'refund'
              WHEN w.id IS NOT NULL THEN 'withdrawal'
              WHEN other.name IS NOT NULL THEN 'transfer'
              ELSE 'other'
            END AS kind,
            other.name AS person,
            w.upi_id AS "upiId",
            coalesce(r.status, w.status) AS status,
            CASE WHEN d.id IS NOT NULL AND NOT EXISTS (
              SELECT FROM refunds WHERE deposit_id = d.id AND status <> 'failed'
            ) THEN d.id END AS "refundableDepositId"
     FROM own
     JOIN transactions t ON t.id = own.transaction_id
     LEFT JOIN deposits d ON d.transaction_id = t.id
     LEFT JOIN refunds r ON r.hold_transaction_id = t.id
     LEFT JOIN withdrawals w ON w.hold_transaction_id = t.id
     LEFT JOIN LATERAL (
       SELECT users.name
       FROM entries e
       JOIN accounts a ON a.id = e.account_id
       JOIN users ON users.id = a.owner_id
       WHERE e.transaction_id = t.id AND e.account_id <> $1
       LIMIT 1
     ) other ON true
     WHERE $2::bigint IS NULL OR own.id < $2
     ORDER BY own.id DESC
     LIMIT $3`,
    [walletId, before, PAGE_SIZE + 1],
  );
  const items = rows.slice(0, PAGE_SIZE);
  return { items, next: rows.length > PAGE_SIZE ? items.at(-1)!.id : null };
}
