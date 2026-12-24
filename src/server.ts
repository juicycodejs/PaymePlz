import { buildApi } from "./api.ts";
import { createPool } from "./db.ts";
import { migrate } from "./migrate.ts";

const pool = createPool();
const app = buildApi(pool, { logger: true });
// Without a listener, losing an idle database connection would crash the process.
pool.on("error", (error) => app.log.error(error));

await migrate(pool);

// Finish the requests already running before exiting.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
  });
}

// Local only: there is no login yet, so anyone who can connect can move money.
await app.listen({ host: "127.0.0.1", port: Number(process.env.PORT ?? 3000) });
