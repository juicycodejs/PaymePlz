import { createHmac, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Razorpay, type RazorpayPayment, type RazorpayRefund } from "../src/razorpay.ts";

const SECRET = "test-webhook-secret";

/**
 * A small stand-in for Razorpay, over real HTTP. It follows the documented rules we
 * depend on: basic auth, refund idempotency keys, and signed webhooks.
 */
export async function startFakeRazorpay() {
  const orders: { id: string; amount: number; receipt: string }[] = [];
  const refunds = new Map<string, RazorpayRefund>();
  const payments: RazorpayPayment[] = [];
  const fake = {
    orders,
    /** Money added to or taken from the balance for a reason nobody told us. */
    unexplainedPaise: 0,
    /** Payments that reconciliation can find. Tests add them with `pay`. */
    payments,
    pay(order: { id: string; amount: number }, changes: Partial<RazorpayPayment> = {}) {
      const payment: RazorpayPayment = {
        id: `pay_${randomUUID()}`,
        order_id: order.id,
        amount: order.amount,
        amount_refunded: 0,
        fee: 11_80,
        currency: "INR",
        status: "captured",
        ...changes,
      };
      payments.push(payment);
      return payment;
    },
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
  app.post<{
    Params: { id: string };
    Body: { amount: number; receipt: string };
  }>("/v1/payments/:id/refund", async (request, reply) => {
    const behavior = fake.nextRefund;
    fake.nextRefund = "ok";
    if (behavior === "reject") {
      return reply.code(400).send({ error: { description: "Not enough balance" } });
    }
    const key = request.headers["x-refund-idempotency"] as string;
    const refund: RazorpayRefund = refunds.get(key) ?? {
      id: `rfnd_${randomUUID()}`,
      payment_id: request.params.id,
      status: "pending",
      ...request.body,
    };
    refunds.set(key, refund);
    await fake.beforeReply(refund.receipt!);
    return behavior === "lose-reply" ? reply.code(500).send({}) : refund;
  });

  type Page = { Querystring: { count: string; skip?: string } };
  const page = (items: unknown[], { count, skip = "0" }: Page["Querystring"]) => ({
    items: items.slice(Number(skip), Number(skip) + Math.min(Number(count), 100)),
  });
  app.get<Page>("/v1/payments", async (request) => page(payments, request.query));
  app.get<Page>("/v1/refunds", async (request) => page([...refunds.values()], request.query));
  app.get("/v1/balance", async () => {
    const received = payments.filter(({ status }) => status === "captured" || status === "refunded");
    const sent = [...refunds.values()].filter(({ status }) => status !== "failed");
    const net = received.reduce((sum, { amount, fee }) => sum + amount - (fee ?? 0), 0);
    const balance = sent.reduce((sum, { amount }) => sum - amount, net + fake.unexplainedPaise);
    return { balance };
  });
  app.get<{ Params: { id: string } }>("/v1/payments/:id", async (request, reply) => {
    const payment = payments.find(({ id }) => id === request.params.id);
    return payment ?? reply.code(400).send({ error: { description: "The id does not exist" } });
  });
  app.get<Page & { Params: { id: string } }>("/v1/payments/:id/refunds", async (request) => {
    const own = [...refunds.values()].filter((r) => r.payment_id === request.params.id);
    return page(own, request.query);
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
  fee: number | null = null,
) => ({
  event: "payment.captured",
  payload: {
    payment: {
      entity: { id: paymentId, order_id: order.id, amount: order.amount, currency: "INR", fee },
    },
  },
});

export const refundEvent = (type: "processed" | "failed", receipt: string | null) => ({
  event: `refund.${type}`,
  payload: { refund: { entity: { id: "rfnd_1", receipt } } },
});
