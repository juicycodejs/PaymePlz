-- Admins can see the whole ledger and check it against Razorpay.
ALTER TABLE users ADD COLUMN is_admin boolean NOT NULL DEFAULT false;

-- The result of every reconciliation, so that the last one can be shown and older
-- ones can be looked up.
CREATE TABLE reconciliation_runs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report      jsonb NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now()
);
