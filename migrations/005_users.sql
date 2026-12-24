CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE CHECK (email = lower(email)),
  name          text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- We keep only a hash of each session token. Someone who reads this table cannot use
-- it to log in.
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id),
  expires_at timestamptz NOT NULL
);

-- Each user has one wallet. Wallets made before there were users have no owner, so
-- nobody can log in to them. The system's own accounts must never have one.
ALTER TABLE accounts
  ADD COLUMN owner_id uuid UNIQUE REFERENCES users (id),
  ADD CONSTRAINT only_wallets_have_owners
    CHECK (owner_id IS NULL OR (type = 'liability' AND code IS NULL));

-- Idempotency keys now belong to a wallet. Before, one user could block another by
-- using the same key first.
ALTER TABLE idempotency_keys ADD COLUMN wallet_id uuid REFERENCES accounts (id);
UPDATE idempotency_keys SET wallet_id = entries.account_id
  FROM entries
  WHERE entries.transaction_id = idempotency_keys.transaction_id AND entries.direction = 'debit';
ALTER TABLE idempotency_keys
  ALTER COLUMN wallet_id SET NOT NULL,
  DROP CONSTRAINT idempotency_keys_pkey,
  ADD PRIMARY KEY (wallet_id, key);

ALTER TABLE withdrawals
  DROP CONSTRAINT withdrawals_idempotency_key_key,
  ADD UNIQUE (wallet_id, idempotency_key);
