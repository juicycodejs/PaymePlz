-- The ledger core. The rules that protect money live here, in the database,
-- so a bug in the application cannot break them.

CREATE TYPE account_type AS ENUM ('asset', 'liability', 'equity', 'revenue', 'expense');
CREATE TYPE entry_direction AS ENUM ('debit', 'credit');

-- A user's wallet is a LIABILITY: it is money we owe them.
-- Money we hold at the payment gateway is an ASSET.
CREATE TABLE accounts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  type           account_type NOT NULL,
  allow_negative boolean NOT NULL DEFAULT false,
  -- A running total of this account's entries, kept up to date by a trigger.
  balance_paise  bigint NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT no_overdraft CHECK (allow_negative OR balance_paise >= 0)
);

CREATE TABLE transactions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  description text NOT NULL,
  -- Set when this transaction undoes an earlier one. UNIQUE: only one undo each.
  reverses_id uuid UNIQUE REFERENCES transactions (id),
  -- The database transaction that created this row; see reject_late_entry().
  created_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE entries (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id uuid NOT NULL REFERENCES transactions (id),
  account_id     uuid NOT NULL REFERENCES accounts (id),
  direction      entry_direction NOT NULL,
  amount_paise   bigint NOT NULL CHECK (amount_paise > 0),
  UNIQUE (transaction_id, account_id)
);

CREATE INDEX entries_account_id_idx ON entries (account_id, id);

-- Rule 1: debits equal credits.
-- The check is DEFERRED to COMMIT, because a transaction is always unbalanced
-- for a moment, after its first entry and before its last.
CREATE FUNCTION assert_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  tx_id   uuid;
  debits  numeric;
  credits numeric;
BEGIN
  IF TG_TABLE_NAME = 'transactions' THEN
    tx_id := NEW.id;
  ELSE
    tx_id := NEW.transaction_id;
  END IF;

  SELECT coalesce(sum(amount_paise) FILTER (WHERE direction = 'debit'), 0),
         coalesce(sum(amount_paise) FILTER (WHERE direction = 'credit'), 0)
    INTO debits, credits
    FROM entries WHERE transaction_id = tx_id;

  IF debits = 0 OR debits <> credits THEN
    RAISE EXCEPTION 'transaction % is unbalanced: debits %, credits %', tx_id, debits, credits
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER transaction_is_balanced
  AFTER INSERT ON transactions DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_balanced();

CREATE CONSTRAINT TRIGGER entry_is_balanced
  AFTER INSERT ON entries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_balanced();

-- Rule 2: history is append-only. Mistakes are fixed by a reversing transaction.
CREATE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER transactions_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON transactions
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();

CREATE TRIGGER entries_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON entries
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();

-- Rule 2, continued: without this, someone could add a balanced pair of entries
-- to an old transaction and change what it meant.
CREATE FUNCTION reject_late_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM transactions
    WHERE id = NEW.transaction_id AND created_xid = pg_current_xact_id()
  ) THEN
    RAISE EXCEPTION 'transaction % does not exist or is already committed', NEW.transaction_id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER entry_not_late
  BEFORE INSERT ON entries
  FOR EACH ROW EXECUTE FUNCTION reject_late_entry();

-- Rule 3: the stored balance moves with every entry.
-- Assets and expenses grow with debits; every other type grows with credits.
CREATE FUNCTION apply_entry_to_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE accounts
  SET balance_paise = balance_paise + CASE
    WHEN (NEW.direction = 'debit') = (type IN ('asset', 'expense')) THEN NEW.amount_paise
    ELSE -NEW.amount_paise
  END
  WHERE id = NEW.account_id;
  RETURN NULL;
END $$;

CREATE TRIGGER entry_updates_balance
  AFTER INSERT ON entries
  FOR EACH ROW EXECUTE FUNCTION apply_entry_to_balance();
