// Creates two users with ₹500 each, so you can try transfers without a Razorpay
// account. The money comes from a separate account, not the real gateway's.
// For development only: anyone can read these passwords.
import { EmailTakenError, signUp } from "./auth.ts";
import { createPool } from "./db.ts";
import { createAccount, postTransaction } from "./ledger.ts";
import { migrate } from "./migrate.ts";

const password = "test-password";
const pool = createPool();
try {
  await migrate(pool);
  const cash = await createAccount(pool, { name: "Test cash", type: "asset" });
  for (const name of ["Asha", "Ravi"]) {
    const email = `${name.toLowerCase()}@example.com`;
    try {
      const { walletId } = await signUp(pool, { name, email, password });
      await postTransaction(pool, {
        description: "Test deposit",
        entries: [
          { accountId: cash.id, direction: "debit", amountPaise: 500_00n },
          { accountId: walletId, direction: "credit", amountPaise: 500_00n },
        ],
      });
      console.log(`Created ${email} with ₹500. Password: ${password}`);
    } catch (error) {
      if (!(error instanceof EmailTakenError)) throw error;
      console.log(`${email} already exists. Password: ${password}`);
    }
  }
} finally {
  await pool.end();
}
