// Lets a user see the whole ledger: npm run make-admin -- someone@example.com
// Only someone who can reach the database can do this. The web app has no way to.
import { createPool } from "./db.ts";
import { migrate } from "./migrate.ts";

const email = process.argv[2]?.toLowerCase();
const pool = createPool();
try {
  await migrate(pool);
  const { rowCount } = await pool.query("UPDATE users SET is_admin = true WHERE email = $1", [
    email ?? "",
  ]);
  if (rowCount === 1) {
    console.log(`${email} is now an admin.`);
  } else {
    console.error(
      email
        ? `Nobody has an account with ${email}. Sign up first.`
        : "Usage: npm run make-admin -- EMAIL",
    );
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
