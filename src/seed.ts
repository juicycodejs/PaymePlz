// Creates two wallets with ₹500 each, so you can try transfers without a Razorpay
// account. The money comes from a separate account, not the real gateway's.
import { createPool } from "./db.ts";
import { createAccount, postTransaction } from "./ledger.ts";
import { migrate } from "./migrate.ts";

const pool = createPool();
try {
  await migrate(pool);
  const cash = await createAccount(pool, { name: "Test cash", type: "asset" });
  for (const name of ["Asha", "Ravi"]) {
    const { id } = await createAccount(pool, { name, type: "liability" });
    await postTransaction(pool, {
      description: "Test deposit",
      entries: [
        { accountId: cash.id, direction: "debit", amountPaise: 500_00n },
        { accountId: id, direction: "credit", amountPaise: 500_00n },
      ],
    });
    console.log(`${name} ${id}`);
  }
} finally {
  await pool.end();
}
