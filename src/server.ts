import { buildApi } from "./api.ts";
import { createPool } from "./db.ts";
import { migrate } from "./migrate.ts";
import { Razorpay, razorpayConfig } from "./razorpay.ts";
import { buildWebhookServer } from "./webhooks.ts";

const config = razorpayConfig(process.env);
const razorpay = config && new Razorpay(config);
const pool = createPool();
const app = await buildApi(pool, {
  razorpay,
  secureCookies: process.env.NODE_ENV === "production",
  logger: true,
});
const servers = [app];
// Without a listener, losing an idle database connection would crash the process.
pool.on("error", (error) => app.log.error(error));

await migrate(pool);

// Finish the requests already running before exiting.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await Promise.all(servers.map((server) => server.close()));
    await pool.end();
  });
}

// Local only, until the app is deployed behind HTTPS.
await app.listen({ host: "127.0.0.1", port: Number(process.env.PORT ?? 3000) });

if (razorpay) {
  // The only port to open to the internet, through a tunnel. See the README.
  const webhooks = buildWebhookServer(pool, razorpay, { logger: true });
  servers.push(webhooks);
  await webhooks.listen({ host: "127.0.0.1", port: Number(process.env.WEBHOOK_PORT ?? 3001) });
} else {
  app.log.warn("Razorpay is not set up, so deposits are switched off. See .env.example.");
}
