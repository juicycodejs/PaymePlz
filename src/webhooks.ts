import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { withTransaction } from "./db.ts";
import { applyPayment, finishRefund } from "./deposits.ts";
import type { Razorpay } from "./razorpay.ts";

/**
 * Receives webhooks from Razorpay. It is a separate server because Razorpay must
 * reach it from the internet, while the main API must not be exposed.
 */
export function buildWebhookServer(
  pool: pg.Pool,
  razorpay: Razorpay,
  options: { logger?: boolean } = {},
): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });

  // Keep the body as raw bytes. The signature covers exactly what was sent, and
  // parsing then re-writing JSON can change spacing or key order.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) =>
    done(null, body),
  );

  app.post("/webhooks/razorpay", async (request, reply) => {
    const signature = request.headers["x-razorpay-signature"];
    const eventId = request.headers["x-razorpay-event-id"];
    const body = request.body;
    if (
      !Buffer.isBuffer(body) ||
      typeof signature !== "string" ||
      !razorpay.isSignatureValid(body, signature)
    ) {
      return reply.code(400).send({ code: "invalid_signature" });
    }
    if (typeof eventId !== "string" || eventId === "") {
      return reply.code(400).send({ code: "missing_event_id" });
    }

    const event = JSON.parse(body.toString("utf8"));
    const outcome = await handleEvent(pool, eventId, event);
    request.log.info({ eventId, type: event.event, outcome }, "webhook");
    // Any 2xx tells Razorpay to stop resending. If handling threw, Fastify answers
    // 500 and Razorpay tries again later.
    return { outcome };
  });

  return app;
}

/** Applies an event once. The event id and its effect are saved together or not at all. */
export function handleEvent(pool: pg.Pool, eventId: string, event: any): Promise<string> {
  return withTransaction(pool, async (client) => {
    const claimed = await client.query(
      "INSERT INTO webhook_events (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
      [eventId, String(event.event)],
    );
    if (claimed.rowCount === 0) return "ignored: duplicate event";

    const outcome = await apply(client, event);
    await client.query("UPDATE webhook_events SET outcome = $2 WHERE id = $1", [eventId, outcome]);
    return outcome;
  });
}

// Events can arrive in any order, so each case checks our own records to decide
// what to do. It never assumes that an earlier event has already been seen.
async function apply(client: pg.PoolClient, event: any): Promise<string> {
  switch (event.event) {
    case "payment.captured": {
      const payment = event.payload.payment.entity;
      return applyPayment(client, {
        id: payment.id,
        orderId: payment.order_id,
        amountPaise: BigInt(payment.amount),
        currency: payment.currency,
        feePaise: payment.fee == null ? null : BigInt(payment.fee),
      });
    }
    case "refund.processed":
    case "refund.failed": {
      // We sent our refund id as the receipt. A refund made by hand in the
      // Razorpay Dashboard has some other receipt, or none.
      const { receipt } = event.payload.refund.entity;
      if (!/^[0-9a-f-]{36}$/.test(receipt ?? "")) return "ignored: unknown refund";
      const status = event.event === "refund.processed" ? "processed" : "failed";
      return finishRefund(client, receipt, status);
    }
    default:
      return "ignored: event type not used";
  }
}
