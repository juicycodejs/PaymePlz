# PaymePlz

A wallet backed by a double-entry ledger. The goal is to never lose or duplicate
a rupee, even when requests race, repeat or crash.

This is a learning project. It must only be used with test money.

## Status

- [x] **1. Ledger core:** accounts, balanced transactions, transfers, reversals
- [x] **2. Safe transfers:** HTTP API, idempotency keys, 1,000-request concurrency tests
- [ ] **3. Gateway integration:** deposits, withdrawals, refunds, signed webhooks
- [ ] **4. Reconciliation:** compare the ledger with the gateway's records
- [ ] **5. Proof:** dashboard, load and crash tests, live demo

## Run it

You need Node.js 22.18 or later, and Docker.

```bash
npm install
```

```bash
docker compose up -d --wait
```

```bash
npm run demo
```

```bash
npm test
```

The tests create and rebuild their own databases, named `paymeplz_test_*`. To use
another Postgres server, set `DATABASE_URL`.

### Try the API

Create two wallets with ₹500 each. This prints their ids:

```bash
npm run seed
```

Start the server:

```bash
npm start
```

In another terminal, put in the two ids and send ₹120.50:

```bash
curl -i localhost:3000/transfers \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: lunch-1' \
  -d '{"from":"ASHA_ID","to":"RAVI_ID","amountPaise":"12050","description":"Lunch"}'
```

Send exactly the same command again. The response has the same transaction id and
an `Idempotent-Replayed: true` header, and the money has moved only once.

## API

| Request | Purpose |
|---|---|
| `POST /wallets` | Create a wallet: `{"name"}` |
| `GET /wallets/:id` | Read a wallet's balance |
| `POST /transfers` | Move money: `{"from", "to", "amountPaise", "description"}`. Needs an `Idempotency-Key` header |

Amounts are strings of digits, in paise. Errors look like
`{"code": "insufficient_funds", "message": "..."}`.

| Status | Code | Should the client retry? |
|---|---|---|
| 400 | `invalid_request` | No, fix the request |
| 404 | `account_not_found` | No |
| 422 | `insufficient_funds` | Yes, with the same key, once there is money |
| 422 | `idempotency_key_reused` | No, use a new key for a new transfer |
| 500 | `internal_error` | Yes, with the same key |

## How it works

```mermaid
erDiagram
    accounts ||--o{ entries : has
    transactions ||--|{ entries : "is made of"
    transactions |o--o| transactions : reverses
    idempotency_keys |o--|| transactions : "remembers"
```

A transaction is a set of entries whose debits equal its credits. When Asha adds
₹500 and then sends Ravi ₹120.50:

| Transaction | Debit | Credit |
|---|---|---|
| Asha adds money | Gateway ₹500.00 | Asha ₹500.00 |
| Lunch | Asha ₹120.50 | Ravi ₹120.50 |

A wallet is a **liability**, because it is money we owe the user. That is why a
debit lowers it. Money held at the gateway is an **asset**, so a debit raises it.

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

**A transfer happens at most once per idempotency key.** The client creates the
key and sends it again with every retry. The key and the money are saved in one
database transaction, so a crash leaves both or neither. If two copies arrive
together, the primary key makes the second wait for the first, then it returns the
first one's result.

**A failed transfer does not use up its key.** Nothing was saved, so the same
request can be retried later.

## Known limitations

- There is no login, so anyone who can reach the API can move money. The server
  only listens on `127.0.0.1` for this reason. Login must come before deployment.
- Idempotency keys are shared by all clients and never expire. Use random UUIDs.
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
| `src/api.ts` | Routes, input validation and error responses |
| `src/server.ts` | Starts and stops the API |
| `src/seed.ts` | Creates wallets to try the API with |
| `src/db.ts` | Connection pool and transaction helper |
| `src/migrate.ts` | Applies new migrations |
| `src/demo.ts` | The example above, runnable |
| `test/ledger.test.ts` | Ledger tests, including races and direct SQL attacks |
| `test/api.test.ts` | API tests, including retries and 1,000 parallel requests |
