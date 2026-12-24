import { createHmac, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Razorpay } from "../src/razorpay.ts";

const SECRET = "test-webhook-secret";

/**
 * A small stand-in for Razorpay, over real HTTP. It follows the documented rules we
 * depend on: basic auth, refund idempotency keys, and signed webhooks.
 */
export async function startFakeRazorpay() {
  const orders: { id: string; amount: number; receipt: string }[] = [];
  const refunds = new Map<string, { id: string; receipt: string }>();
  const fake = {
    orders,
    /** One entry per refund really made, by idempotency key. */
    refunds,
    /**
     * What the next refund call does. "lose-reply" makes the refund but answers 500,
     * like a connection that drops at the worst moment.
     */
    nextRefund: "ok" as "ok" | "lose-reply" | "reject",
    /** Runs after a refund is made but before we get the reply. */
    beforeReply: async (_receipt: string) => {},
    client: undefined as unknown as Razorpay,
    close: () => app.close(),
  };

  const app = Fastify();
  app.addHook("onRequest", async (request, reply) => {
    const expected = `Basic ${Buffer.from("rzp_test_key:key-secret").toString("base64")}`;
    if (request.headers.authorization !== expected) return reply.code(401).send({});
  });
  app.post<{ Body: { amount: number; receipt: string } }>("/v1/orders", async (request) => {
    const order = { id: `order_${randomUUID()}`, ...request.body };
    orders.push(order);
    return order;
  });
  app.post<{ Body: { receipt: string } }>("/v1/payments/:id/refund", async (request, reply) => {
    const behavior = fake.nextRefund;
    fake.nextRefund = "ok";
    if (behavior === "reject") {
      return reply.code(400).send({ error: { description: "Not enough balance" } });
    }
    const key = request.headers["x-refund-idempotency"] as string;
    const refund = refunds.get(key) ?? { id: `rfnd_${randomUUID()}`, ...request.body };
    refunds.set(key, refund);
    await fake.beforeReply(refund.receipt);
    return behavior === "lose-reply" ? reply.code(500).send({}) : refund;
  });

  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  fake.client = new Razorpay({
    keyId: "rzp_test_key",
    keySecret: "key-secret",
    webhookSecret: SECRET,
    baseUrl,
  });
  return fake;
}

export const sign = (body: string, secret = SECRET) =>
  createHmac("sha256", secret).update(body).digest("hex");

export const paymentCaptured = (
  order: { id: string; amount: number },
  paymentId = `pay_${randomUUID()}`,
) => ({
  event: "payment.captured",
  payload: {
    payment: {
      entity: { id: paymentId, order_id: order.id, amount: order.amount, currency: "INR" },
    },
  },
});

export const refundEvent = (type: "processed" | "failed", receipt: string | null) => ({
  event: `refund.${type}`,
  payload: { refund: { entity: { id: "rfnd_1", receipt } } },
});
