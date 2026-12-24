# PaymePlz

A wallet backed by a double-entry ledger. The goal is to never lose or duplicate
a rupee, even when requests race, repeat or crash.

This is a learning project. It must only be used with test money.

## Status

- [x] **1. Ledger core:** accounts, balanced transactions, transfers, reversals
- [ ] **2. Safe transfers:** HTTP API, idempotency keys, large concurrency test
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

The tests create and rebuild their own database, `paymeplz_test`. To use another
Postgres server, set `DATABASE_URL`.

## How it works

```mermaid
erDiagram
    accounts ||--o{ entries : has
    transactions ||--|{ entries : "is made of"
    transactions |o--o| transactions : reverses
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

## Known limitations

- A retried transfer moves money twice. Idempotency keys come in milestone 2.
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
| `src/db.ts` | Connection pool and transaction helper |
| `src/migrate.ts` | Applies new migrations |
| `src/demo.ts` | The example above, runnable |
| `test/ledger.test.ts` | Tests, including races and direct SQL attacks |
