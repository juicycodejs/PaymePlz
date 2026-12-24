import { createPool } from "./db.ts";
import {
  createAccount, findBalanceDrift, getAccount, InsufficientFundsError,
  postTransaction, reverseTransaction, transfer,
} from "./ledger.ts";
import { migrate } from "./migrate.ts";

const pool = createPool();
try {
  await migrate(pool);
  const gateway = await createAccount(pool, { name: "Gateway", type: "asset" });
  const asha = await createAccount(pool, { name: "Asha", type: "liability" });
  const ravi = await createAccount(pool, { name: "Ravi", type: "liability" });

  const show = async (step: string) => {
    const balances = [];
    for (const { id } of [gateway, asha, ravi]) {
      const { name, balancePaise: p } = await getAccount(pool, id);
      balances.push(`${name} ₹${p / 100n}.${String(p % 100n).padStart(2, "0")}`);
    }
    console.log(`${step.padEnd(30)} ${balances.join(" | ")}`);
  };

  await postTransaction(pool, {
    description: "Asha adds money",
    entries: [
      { accountId: gateway.id, direction: "debit", amountPaise: 500_00n },
      { accountId: asha.id, direction: "credit", amountPaise: 500_00n },
    ],
  });
  await show("Asha adds ₹500");

  const lunch = await transfer(pool, {
    from: asha.id, to: ravi.id, amountPaise: 120_50n, description: "Lunch",
  });
  await show("Asha sends Ravi ₹120.50");

  try {
    await transfer(pool, {
      from: ravi.id, to: asha.id, amountPaise: 1000_00n, description: "Too much",
    });
  } catch (error) {
    if (!(error instanceof InsufficientFundsError)) throw error;
    await show("Ravi tries ₹1000: refused");
  }

  await reverseTransaction(pool, lunch, "Lunch was cancelled");
  await show("Lunch is reversed");

  const drift = await findBalanceDrift(pool);
  console.log(drift.length ? `Balances that do not add up: ${drift.length}` : "The books balance.");
} finally {
  await pool.end();
}
