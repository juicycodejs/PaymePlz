-- Remembers which transfer each idempotency key produced, so that a retried
-- request returns the first result instead of moving the money again.
CREATE TABLE idempotency_keys (
  key            text PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 255),
  -- Fingerprint of the request, to catch a key reused for a different transfer.
  request_hash   text NOT NULL,
  -- Empty only inside the database transaction that is making the transfer.
  transaction_id uuid UNIQUE REFERENCES transactions (id),
  created_at     timestamptz NOT NULL DEFAULT now()
);
