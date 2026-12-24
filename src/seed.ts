// Creates two wallets with ₹500 each, so there is money to try the API with.
// Real deposits arrive with the payment gateway in milestone 3.
import { createPool } from "./db.ts";
import { createAccount, postTransaction } from "./ledger.ts";
import { migrate } from "./migrate.ts";

const pool = createPool();
try {
  await migrate(pool);
  const gateway = await createAccount(pool, { name: "Gateway", type: "asset" });
  for (const name of ["Asha", "Ravi"]) {
    const { id } = await createAccount(pool, { name, type: "liability" });
    await postTransaction(pool, {
      description: "Test deposit",
      entries: [
        { accountId: gateway.id, direction: "debit", amountPaise: 500_00n },
        { accountId: id, direction: "credit", amountPaise: 500_00n },
      ],
    });
    console.log(`${name} ${id}`);
  }
} finally {
  await pool.end();
}
