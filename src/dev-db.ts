// Runs a small copy of Postgres for this project, so you do not need Docker. Leave it
// running in its own terminal and press Ctrl+C to stop it. The data is kept.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";

// Kept out of the project folder. A sync tool such as OneDrive could damage a database
// by copying its files while they change.
const home = process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share");
const databaseDir = join(home, "paymeplz", "postgres-16");
const PORT = 5432;

const log: string[] = [];
const postgres = new EmbeddedPostgres({
  databaseDir,
  port: PORT,
  // The same login as docker-compose.yml. Postgres only accepts local connections.
  user: "postgres",
  password: "postgres",
  authMethod: "scram-sha-256",
  // Without this, Windows would choose an encoding that cannot store ₹.
  initdbFlags: ["--encoding=UTF8", "--locale=C"],
  onLog: (message) => log.push(message),
  onError: (error) => log.push(String(error)),
});

let started = false;
try {
  if (!existsSync(join(databaseDir, "PG_VERSION"))) {
    console.log("Setting up the database for the first time...");
    await postgres.initialise();
  }
  await postgres.start();
  started = true;

  const client = postgres.getPgClient();
  await client.connect();
  const { rowCount } = await client.query("SELECT FROM pg_database WHERE datname = 'paymeplz'");
  await client.end();
  if (rowCount === 0) await postgres.createDatabase("paymeplz");

  console.log(`Database is running on port ${PORT}. Press Ctrl+C to stop it.`);
  console.log(`Its files are in ${databaseDir}`);
} catch (error) {
  console.error(log.join("\n"));
  console.error(error ?? `Postgres did not start. Is something else using port ${PORT}?`);
  process.exitCode = 1;
  if (started) await postgres.stop();
}
