-- Razorpay keeps a fee from every payment, so we hold less than users paid in.

INSERT INTO accounts (code, name, type, allow_negative) VALUES
  ('fees', 'Razorpay fees we have paid', 'expense', false),
  -- Withdrawals are simulated, so they must not touch the balance at Razorpay. This
  -- account stands in for the separate one that would pay them. Nobody fills it, so
  -- it goes below zero.
  ('payouts', 'Simulated payout account', 'asset', true);

-- This account mirrors a balance that Razorpay controls. If it goes below zero there,
-- refusing to write that down would only make our books wrong.
UPDATE accounts SET allow_negative = true WHERE code = 'gateway';

-- Includes tax. Empty until Razorpay has told us the fee.
ALTER TABLE deposits
  ADD COLUMN fee_paise bigint CHECK (fee_paise >= 0),
  ADD CONSTRAINT only_paid_deposits_have_fees CHECK (fee_paise IS NULL OR payment_id IS NOT NULL);
