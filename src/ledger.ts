import type pg from "pg";
import { withTransaction } from "./db.ts";

export type AccountType = "asset" | "liability" | "equity" | "revenue" | "expense";
export type Direction = "debit" | "credit";

export interface Account {
  id: string;
  name: string;
  type: AccountType;
  allowNegative: boolean;
  balancePaise: bigint;
  /** Set on accounts the system owns, such as the gateway's. Wallets have none. */
  code: string | null;
}

export interface Entry {
  accountId: string;
  direction: Direction;
  amountPaise: bigint;
}

/** The request itself is wrong, such as a negative amount or an unknown account. */
export class LedgerError extends Error {
  override name = "LedgerError";
}

export class AccountNotFoundError extends LedgerError {
  override name = "AccountNotFoundError";
}

/** The request is fine, but the account cannot cover it. */
export class InsufficientFundsError extends LedgerError {
  override name = "InsufficientFundsError";
}

const ACCOUNT_COLUMNS = `id, name, type, allow_negative AS "allowNegative",
  balance_paise AS "balancePaise", code`;

export async function createAccount(
  pool: pg.Pool,
  account: { name: string; type: AccountType; allowNegative?: boolean },
): Promise<Account> {
  const { rows } = await pool.query<Account>(
    `INSERT INTO accounts (name, type, allow_negative) VALUES ($1, $2, $3)
     RETURNING ${ACCOUNT_COLUMNS}`,
    [account.name, account.type, account.allowNegative ?? false],
  );
  return rows[0]!;
}

export async function getAccount(pool: pg.Pool, id: string): Promise<Account> {
  const { rows } = await pool.query<Account>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = $1`,
    [id],
  );
  if (!rows[0]) throw new AccountNotFoundError(`Account ${id} does not exist`);
  return rows[0];
}

/** Reads a user's wallet. The system's own accounts are reported as not found. */
export async function getWallet(pool: pg.Pool, id: string): Promise<Account> {
  const account = await getAccount(pool, id);
  if (!isWallet(account)) throw new AccountNotFoundError(`Account ${id} does not exist`);
  return account;
}

export type SystemAccount = "gateway" | "outgoing" | "fees" | "payouts";

/** Finds an account the system owns, such as "gateway". */
export async function systemAccount(
  db: pg.Pool | pg.PoolClient,
  code: SystemAccount,
): Promise<string> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM accounts WHERE code = $1", [code]);
  if (!rows[0]) throw new Error(`System account "${code}" is missing. Run the migrations.`);
  return rows[0].id;
}

/** Records one balanced movement of money and returns its transaction id. */
export function postTransaction(
  pool: pg.Pool,
  transaction: { description: string; entries: Entry[] },
): Promise<string> {
  return withTransaction(pool, (client) =>
    postWithin(client, transaction.description, transaction.entries),
  );
}

export interface Transfer {
  from: string;
  to: string;
  amountPaise: bigint;
  description: string;
}

/** Moves money from one user's wallet to another's. */
export function transfer(pool: pg.Pool, t: Transfer): Promise<string> {
  return withTransaction(pool, (client) => transferWithin(client, t));
}

/** The same, as one step of a database transaction the caller has already begun. */
export async function transferWithin(client: pg.PoolClient, t: Transfer): Promise<string> {
  const { rows } = await client.query<Account>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ANY($1::uuid[])`,
    [[t.from, t.to]],
  );
  const other = rows.find((account) => !isWallet(account));
  if (other) throw new LedgerError(`Account ${other.id} is not a wallet`);

  // Wallets are liabilities: a debit lowers what we owe, a credit raises it.
  return postWithin(client, t.description, [
    { accountId: t.from, direction: "debit", amountPaise: t.amountPaise },
    { accountId: t.to, direction: "credit", amountPaise: t.amountPaise },
  ]);
}

/** Undoes a transaction by posting its mirror image. The original stays as it was. */
export function reverseTransaction(
  pool: pg.Pool,
  transactionId: string,
  reason: string,
): Promise<string> {
  return withTransaction(pool, (client) => reverseWithin(client, transactionId, reason));
}

export async function reverseWithin(
  client: pg.PoolClient,
  transactionId: string,
  reason: string,
): Promise<string> {
  const { rows } = await client.query<Entry>(
    `SELECT account_id AS "accountId", amount_paise AS "amountPaise",
            CASE direction WHEN 'debit' THEN 'credit' ELSE 'debit' END AS direction
     FROM entries WHERE transaction_id = $1`,
    [transactionId],
  );
  if (rows.length === 0) throw new LedgerError(`Transaction ${transactionId} does not exist`);
  try {
    return await postWithin(client, reason, rows, transactionId);
  } catch (error) {
    if ((error as pg.DatabaseError).constraint === "transactions_reverses_id_key") {
      throw new LedgerError(`Transaction ${transactionId} is already reversed`);
    }
    throw error;
  }
}

/**
 * Recalculates every balance from the entries and returns the accounts whose
 * stored balance disagrees. An empty list means the books are right.
 */
export async function findBalanceDrift(
  pool: pg.Pool,
): Promise<{ id: string; storedPaise: bigint; actualPaise: bigint }[]> {
  const { rows } = await pool.query(
    `SELECT id, balance_paise AS "storedPaise", actual AS "actualPaise"
     FROM (
       SELECT a.id, a.balance_paise, coalesce(sum(
         CASE WHEN (e.direction = 'debit') = (a.type IN ('asset', 'expense'))
              THEN e.amount_paise ELSE -e.amount_paise END), 0)::bigint AS actual
       FROM accounts a LEFT JOIN entries e ON e.account_id = a.id
       GROUP BY a.id
     ) totals
     WHERE balance_paise <> actual`,
  );
  return rows;
}

export async function postWithin(
  client: pg.PoolClient,
  description: string,
  entries: Entry[],
  reversesId: string | null = null,
): Promise<string> {
  validate(entries);
  const ids = entries.map((entry) => entry.accountId);

  // Lock the accounts first, so no other transfer can spend the same balance
  // between our check and our write. Always lock in id order: if A->B and B->A
  // locked in different orders, each could wait for the other forever.
  //
  // NO KEY UPDATE, not the stronger UPDATE. Inserting a row that refers to a wallet,
  // such as an idempotency key, locks the wallet's key. Two transfers that both held
  // that and both asked for UPDATE would deadlock.
  const { rows: accounts } = await client.query<Account>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts
     WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE`,
    [ids],
  );
  const byId = new Map(accounts.map((account) => [account.id, account]));

  for (const entry of entries) {
    const account = byId.get(entry.accountId);
    if (!account) throw new AccountNotFoundError(`Account ${entry.accountId} does not exist`);
    // The no_overdraft constraint also stops this. Checking here gives callers
    // an error they can show to a user.
    if (!account.allowNegative && account.balancePaise + balanceChange(account, entry) < 0n) {
      throw new InsufficientFundsError(`Account ${account.id} has insufficient funds`);
    }
  }

  const { rows } = await client.query<{ id: string }>(
    "INSERT INTO transactions (description, reverses_id) VALUES ($1, $2) RETURNING id",
    [description, reversesId],
  );
  const transactionId = rows[0]!.id;
  await client.query(
    `INSERT INTO entries (transaction_id, account_id, direction, amount_paise)
     SELECT $1, * FROM unnest($2::uuid[], $3::entry_direction[], $4::bigint[])`,
    [transactionId, ids, entries.map((e) => e.direction), entries.map((e) => e.amountPaise)],
  );
  return transactionId;
}

function isWallet(account: Account): boolean {
  return account.type === "liability" && account.code === null;
}

function balanceChange(account: Account, entry: Entry): bigint {
  const growsWithDebits = account.type === "asset" || account.type === "expense";
  return (entry.direction === "debit") === growsWithDebits
    ? entry.amountPaise
    : -entry.amountPaise;
}

function validate(entries: Entry[]): void {
  let sum = 0n;
  for (const { direction, amountPaise } of entries) {
    if (amountPaise <= 0n) throw new LedgerError("Amounts must be greater than zero");
    sum += direction === "debit" ? amountPaise : -amountPaise;
  }
  if (entries.length < 2) throw new LedgerError("A transaction needs at least two entries");
  if (sum !== 0n) throw new LedgerError("Debits and credits must be equal");
  if (new Set(entries.map((e) => e.accountId)).size !== entries.length) {
    throw new LedgerError("An account can appear only once in a transaction");
  }
}
