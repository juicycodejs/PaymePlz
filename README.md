# PaymePlz

A wallet backed by a double-entry ledger. The goal is to never lose or duplicate
a rupee, even when requests race, repeat or crash.

![A wallet's ledger, with money in, money out and a running balance](docs/ledger.png)

This is a learning project. It only works in Razorpay's test mode, which is free and
never moves real money. The server refuses to start with a live key.

## Status

- [x] **1. Ledger core:** accounts, balanced transactions, transfers, reversals
- [x] **2. Safe transfers:** HTTP API, idempotency keys, 1,000-request concurrency tests
- [x] **3. Gateway integration:** deposits, refunds, signed webhooks, simulated withdrawals
- [x] **4. Reconciliation:** compare the ledger with the gateway's records
- [ ] **5. Proof:** fees, login and dashboard are done; load and crash tests and a live
  demo are next

## Run it

You need Node.js 22.18 or later.

```bash
npm install
```

Start the database, and leave it running in its own terminal:

```bash
npm run db
```

This runs a copy of Postgres that `npm install` downloaded. If you prefer Docker, run
`docker compose up -d --wait` instead. Then, in another terminal:

```bash
npm run demo
```

```bash
npm test
```

The tests create and rebuild their own databases, named `paymeplz_test_*`. To use
another Postgres server, set `DATABASE_URL`.

### Try it

Create two users with ₹500 each. This prints their emails and password:

```bash
npm run seed
```

Start the server, then open <http://localhost:3000> and log in:

```bash
npm start
```

If port 3000 is taken, set `PORT` and `WEBHOOK_PORT` to other numbers.

To see the whole ledger, make a user an admin and reload the page. Its **The books**
view shows both sides of every account, and can check them against Razorpay:

```bash
npm run make-admin -- asha@example.com
```

![The books: where the money went, whose money it is, and what Razorpay says](docs/books.png)

To see a retry being handled, log in from a terminal and send ₹120.50:

```bash
curl -c cookies.txt localhost:3000/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"asha@example.com","password":"test-password"}'
```

```bash
curl -i -b cookies.txt localhost:3000/transfers \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: lunch-1' \
  -d '{"to":"ravi@example.com","amountPaise":"12050","description":"Lunch"}'
```

Send the second command again. The response has the same transaction id and an
`Idempotent-Replayed: true` header, and the money has moved only once.

### Try a deposit with Razorpay

1. Sign up at [razorpay.com](https://razorpay.com) and switch the Dashboard to
   **Test Mode**. You do not need to complete KYC.
2. Generate test API keys under Account & Settings → API Keys.
3. Copy `.env.example` to `.env` and fill in the three values.
4. Run `npm start`. The API is on port 3000, and webhooks are on port 3001.
5. Razorpay must be able to reach port 3001, and it does not accept localhost
   addresses. Open a tunnel to **port 3001 only**, never 3000. Razorpay blocks many
   tunnel services and suggests [zrok](https://zrok.io). With zrok set up, run
   `zrok2 share public 3001`.
6. In the Dashboard, add a webhook with the address
   `https://YOUR-TUNNEL/webhooks/razorpay`, your webhook secret, and the events
   `payment.captured`, `refund.processed` and `refund.failed`.
7. Open <http://localhost:3000>, log in, and choose **Add**. Pay by UPI as
   `success@razorpay`.

Payments must be captured automatically for the webhook to be sent. If a deposit
stays unpaid, check the payment capture setting in the Dashboard.

### Without a tunnel

You can skip steps 5 and 6. Pay as above, then ask Razorpay what was paid. An admin can
do this with **Check against Razorpay** in the books, and so can this command:

```bash
npm run reconcile
```

It credits every payment whose webhook never arrived.

## Reconciliation

`npm run reconcile` compares the last 7 days with Razorpay's records. Use
`npm run reconcile -- 30` for 30 days. Every result is kept in `reconciliation_runs`. It exits with code 1 if it finds a problem, so
a scheduler can run it and raise an alarm.

It finishes work that was cut off, which is safe to do more than once:

- credits payments whose webhook was lost
- completes refunds whose webhook was lost, and sends again any that never arrived
- finishes withdrawals that stopped halfway
- records Razorpay's fee, if it was not known when the payment was credited

Then it compares the total held at Razorpay with the ledger. It skips this while a
refund is on its way or the balance is changing, because the two differ for a good
reason then.

It only reports what should be impossible:

| Problem | Meaning |
|---|---|
| `unknown_payment` | Razorpay received money for an order we do not have |
| `not_captured` | The user paid, but the payment was never captured |
| `not_credited` | The amount is wrong, or the order was paid twice |
| `refunded_elsewhere` | A payment we never credited was already refunded |
| `payment_missing` | We credited a payment that Razorpay did not receive |
| `payment_differs` | We credited a different amount |
| `refund_differs`, `unknown_refund` | The two sides disagree about a refund |
| `refund_stuck`, `withdrawal_stuck` | It could not be finished; try again later |
| `total_differs` | The balance at Razorpay is not what the ledger says |
| `balance_drift` | A stored balance does not match its entries |

## API

Log in first. Every route except the first three needs the login cookie, and works only
on the logged-in user's own wallet.

| Request | Purpose |
|---|---|
| `POST /signup` | Create a user and their wallet: `{"name", "email", "password"}` |
| `POST /login` | Log in: `{"email", "password"}` |
| `POST /logout` | End the session |
| `GET /me` | Your name and balance |
| `GET /me/history` | Your entries, newest first, 20 at a time. Add `?before=` and the last id for the next page |
| `POST /transfers` | Send money: `{"to", "amountPaise", "description"}`, where `to` is an email. Needs an `Idempotency-Key` header |
| `POST /deposits` | Start a deposit: `{"amountPaise"}` |
| `GET /deposits/:id` | See whether a deposit is paid |
| `GET /deposits/:id/pay` | A page to pay it in the browser |
| `POST /deposits/:id/refund` | Send a whole deposit back |
| `POST /withdrawals` | Pay out: `{"amountPaise", "upiId"}`. Needs an `Idempotency-Key` header |
| `GET /admin/books` | The whole ledger and the last check. Admins only |
| `POST /admin/check` | Check against Razorpay now. Admins only |

The deposit routes exist only when Razorpay is set up. Deposits and withdrawals start
at ₹1. Withdrawals are simulated: every UPI id succeeds except `failure@razorpay`.

Amounts are strings of digits, in paise. Errors look like
`{"code": "insufficient_funds", "message": "..."}`.

| Status | Code | Should the client retry? |
|---|---|---|
| 400 | `invalid_request` | No, fix the request |
| 401 | `not_logged_in`, `invalid_login` | After logging in |
| 403 | `wrong_origin` | No, the request came from another site |
| 403 | `not_admin` | No |
| 404 | `account_not_found`, `deposit_not_found` | No |
| 409 | `email_taken` | No, log in instead |
| 422 | `insufficient_funds` | Yes, with the same key, once there is money |
| 422 | `idempotency_key_reused` | No, use a new key for a new transfer |
| 429 | `too_many_attempts` | Yes, after a minute |
| 500 | `internal_error` | Yes, with the same key |
| 502 | `gateway_unavailable` | Yes, with the same key |
| 502 | `gateway_rejected` | No, Razorpay refused it |

## How it works

```mermaid
erDiagram
    accounts ||--o{ entries : has
    transactions ||--|{ entries : "is made of"
    transactions |o--o| transactions : reverses
    idempotency_keys |o--|| transactions : "remembers"
    users ||--|| accounts : owns
    users ||--o{ sessions : "logs in with"
    accounts ||--o{ deposits : "are paid into"
    deposits ||--o{ refunds : "sent back by"
    accounts ||--o{ withdrawals : "are paid out by"
```

A transaction is a set of entries whose debits equal its credits. When Asha adds
₹500 and then sends Ravi ₹120.50:

| Transaction | Debit | Credit |
|---|---|---|
| Asha adds money | Gateway ₹488.20, Fees ₹11.80 | Asha ₹500.00 |
| Lunch | Asha ₹120.50 | Ravi ₹120.50 |

A wallet is a **liability**, because it is money we owe the user. That is why a
debit lowers it. Money held at the gateway is an **asset**, so a debit raises it.
Razorpay's fee is an **expense**: Asha gets the full ₹500, and we pay the ₹11.80.

## Design decisions

**Money is an integer number of paise.** It is `bigint` in Postgres and `BigInt`
in TypeScript. Floating point cannot store 0.1 exactly.

**The database enforces the rules, not only the code.** Triggers and constraints
refuse unbalanced transactions, overdrafts, and changes to history. A bug in the
application, or a script that skips it, still cannot break them.

**Balance is checked at commit.** A transaction is always unbalanced between its
first and last entry, so the check is a deferred constraint trigger.

**History is append-only.** A mistake is fixed by posting the opposite
transaction. Each transaction can be reversed once.

**Balances are stored as well as derived.** Adding up every entry on each read
gets slower as history grows. A trigger updates the stored balance in the same
database transaction as the entry, and `findBalanceDrift` checks it against the
entries.

**Accounts are locked before they are checked, always in id order.** The lock
stops two transfers spending the same balance. The fixed order stops A→B and B→A
from deadlocking.

**The lock is `FOR NO KEY UPDATE`, not `FOR UPDATE`.** Inserting a row that refers to a
wallet locks the wallet's key. Two withdrawals from one wallet could each hold that lock
and wait for the other to release it. The test with 60 withdrawals at once found this.

**Requests never say whose money to move.** The wallet comes from the login session, so
there is no "from" field to forge. Someone else's deposit is reported as not found.

**Routes are protected by default.** They are added inside a group that checks the login.
A test reads the list of all routes and fails if a new one is public by accident.

**The web app cannot make anyone an admin.** That takes access to the database, so a bug
in the app cannot do it.

**Passwords and session tokens are only stored as hashes.** Passwords use scrypt, which
is slow on purpose. Session tokens are random, so a fast hash is enough.

**A transfer happens at most once per idempotency key.** The client creates the
key and sends it again with every retry. The key and the money are saved in one
database transaction, so a crash leaves both or neither. If two copies arrive
together, the primary key makes the second wait for the first, then it returns the
first one's result.

**The web page keeps a key until it knows the result.** If the connection drops halfway
through a transfer and the user presses the button again, the same key goes out. A refused
transfer gets a new key next time.

**A failed transfer does not use up its key.** Nothing was saved, so the same
request can be retried later.

**Only a signed webhook credits a wallet.** A browser can claim that a payment
worked, so its word is not used. The signature is checked against the raw bytes,
because parsing and re-writing JSON can change them.

**A repeated webhook does nothing.** The event id is saved in the same database
transaction as its effect. The deposit also remembers its payment, so two different
events about one payment still credit it once. Every event is kept with its outcome.

**Money leaves in two steps.** Razorpay is slow and can fail, and no database
transaction can include it. So the money is first held, then sent:

| Step | Debit | Credit |
|---|---|---|
| Hold | Wallet | Outgoing |
| Settle, once it has left | Outgoing | Gateway (refunds) or Payouts (withdrawals) |
| Release, if it failed | Outgoing | Wallet |

**No reply is not a failure.** If Razorpay times out, the refund may have happened.
Giving the money back could pay the user twice, so it stays held. Repeating the
request uses the same key, so Razorpay refunds once.

**Reconciliation finishes, but does not guess.** Unfinished work goes through the same
functions as webhooks and retries, so it cannot be applied twice. A real disagreement
is only reported, because an automatic correction could hide theft or a bug.

**Totals are compared, not only items.** Every payment can match while the balance does
not. That happened here: before fees were recorded, each payment agreed, but Razorpay
held ₹23.60 less than the ledger said.

**The gateway account may go below zero, and wallets may not.** Wallets are ours to
control. The gateway account only mirrors Razorpay, so refusing to record what has
already happened there would just make the ledger wrong.

**Our records are read before Razorpay's.** Anything we have recorded must then be on
their side. In the other order, a payment arriving in between would look like an error.

**The Razorpay SDK is not used.** It drops the `X-Refund-Idempotency` header that
the rule above depends on. Two small `fetch` calls replace it.

## Known limitations

- Withdrawals are simulated. Real payouts need RazorpayX, a separate product.
- Reconciliation runs when you start it. A deployment would run it on a schedule.
- Money that Razorpay pays into a bank account (a settlement) is not recorded. The
  totals would differ after one. Only test keys are allowed, so no bank is involved.
- A refund can be refused with only "invalid request sent" if the balance at Razorpay
  is too low. Fees make this easy to meet: a ₹500 payment leaves ₹488.20.
- Only whole deposits can be refunded. Refunds made in the Razorpay Dashboard are
  reported by reconciliation, but the ledger does not follow them.
- Emails are not verified, so someone could sign up with an address that is not theirs.
  There is no way to reset a password either. Both need a service that sends email.
- Sending money to an email shows whether it has an account.
- Attempts to log in are limited for each network address, not for each account.
- Idempotency keys never expire.
- Transfers that share an account run one at a time. A very busy account, such
  as the gateway's, will become the bottleneck.
- Only INR is supported.
- A database superuser can disable the triggers. A real deployment would run the
  application as a restricted role.

## Code map

| File | Purpose |
|---|---|
| `migrations/001_ledger.sql` | Tables, constraints and triggers |
| `src/ledger.ts` | Post, transfer, reverse, check for drift |
| `migrations/002_idempotency.sql` | The table of used keys |
| `src/idempotency.ts` | Makes a transfer at most once per key |
| `migrations/005_users.sql` | Users, sessions and wallet owners |
| `src/auth.ts` | Signing up, logging in and sessions |
| `public/` | The web page. `money.js` and `api.js` are the parts that handle money |
| `migrations/006_dashboard.sql` | Admins, and the results of reconciliation |
| `src/history.ts` | A wallet's entries with a running balance |
| `src/books.ts` | Both sides of the whole ledger |
| `src/make-admin.ts` | Makes a user an admin |
| `migrations/003_gateway.sql` | Deposits, refunds, withdrawals and webhook events |
| `src/razorpay.ts` | Settings, API calls and signature check |
| `src/webhooks.ts` | Receives webhooks and applies each one once |
| `src/deposits.ts` | Deposits and refunds |
| `src/withdrawals.ts` | Withdrawals, and the simulated payout |
| `src/outgoing.ts` | Hold, settle and release |
| `src/reconcile.ts` | Compares the ledger with Razorpay |
| `src/pay-page.ts` | The browser payment page |
| `src/api.ts` | Routes, input validation and error responses |
| `src/server.ts` | Starts and stops the API |
| `src/seed.ts` | Creates users to try the app with |
| `src/dev-db.ts` | Runs a local Postgres without Docker |
| `src/db.ts` | Connection pool and transaction helper |
| `migrations/004_fees.sql` | Fees, and an account for simulated payouts |
| `src/migrate.ts` | Applies new migrations |
| `src/demo.ts` | The example above, runnable |
| `test/ledger.test.ts` | Ledger tests, including races and direct SQL attacks |
| `test/dashboard.test.ts` | History, the books, and who may see them |
| `test/browser.test.ts` | The web page's amounts and idempotency keys |
| `test/auth.test.ts` | Login tests, including what one user can do to another |
| `test/api.test.ts` | API tests, including retries and 1,000 parallel requests |
| `test/gateway.test.ts` | Gateway tests: duplicate, forged and late webhooks, lost replies |
| `test/reconcile.test.ts` | Plants each kind of mismatch and checks it is found |
| `test/fake-razorpay.ts` | A stand-in for Razorpay that can be told to fail |

The typeface is [Anek Latin](https://github.com/EkType/Anek) by Ek Type, under the
[SIL Open Font License](public/fonts/OFL.txt).
