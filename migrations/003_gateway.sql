-- Money entering and leaving through the payment gateway.

-- Accounts the system itself owns are found by code. User wallets have none.
ALTER TABLE accounts ADD COLUMN code text UNIQUE;

INSERT INTO accounts (code, name, type) VALUES
  ('gateway', 'Money held at Razorpay', 'asset'),
  -- Money that has left a wallet but has not yet left the gateway. We still owe it.
  ('outgoing', 'Money on its way out', 'liability');

-- One row per Razorpay order. It is paid once payment_id is set.
CREATE TABLE deposits (
  id             uuid PRIMARY KEY,
  wallet_id      uuid NOT NULL REFERENCES accounts (id),
  amount_paise   bigint NOT NULL CHECK (amount_paise > 0),
  order_id       text NOT NULL UNIQUE,
  payment_id     text UNIQUE,
  transaction_id uuid UNIQUE REFERENCES transactions (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT paid_means_credited CHECK ((payment_id IS NULL) = (transaction_id IS NULL))
);

CREATE TYPE payout_status AS ENUM ('pending', 'processed', 'failed');

CREATE TABLE refunds (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_id          uuid NOT NULL REFERENCES deposits (id),
  status              payout_status NOT NULL DEFAULT 'pending',
  -- The transaction that took the money out of the wallet; reversed on failure.
  hold_transaction_id uuid NOT NULL UNIQUE REFERENCES transactions (id),
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- A deposit can be refunded once. A failed attempt does not count.
CREATE UNIQUE INDEX one_refund_per_deposit ON refunds (deposit_id) WHERE status <> 'failed';

CREATE TABLE withdrawals (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key     text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 255),
  wallet_id           uuid NOT NULL REFERENCES accounts (id),
  amount_paise        bigint NOT NULL CHECK (amount_paise > 0),
  upi_id              text NOT NULL,
  status              payout_status NOT NULL DEFAULT 'pending',
  -- Empty only inside the database transaction that is taking the money.
  hold_transaction_id uuid UNIQUE REFERENCES transactions (id),
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Every webhook we accepted, and what we did about it. The primary key is what
-- stops a repeated delivery from being applied twice.
CREATE TABLE webhook_events (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  outcome     text NOT NULL DEFAULT 'received',
  received_at timestamptz NOT NULL DEFAULT now()
);
