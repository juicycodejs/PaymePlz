import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import {
  type Deposit, DepositNotFoundError, getDeposit, refundDeposit, startDeposit,
} from "./deposits.ts";
import { IdempotencyKeyReusedError, transferOnce } from "./idempotency.ts";
import {
  type Account, AccountNotFoundError, createAccount, getWallet,
  InsufficientFundsError, LedgerError,
} from "./ledger.ts";
import { payPage } from "./pay-page.ts";
import { GatewayRejectedError, GatewayUnavailableError, type Razorpay } from "./razorpay.ts";
import { type SendPayout, simulatedPayout, withdraw } from "./withdrawals.ts";

const uuid = { type: "string", format: "uuid" };
// Money travels as a string of digits. JSON numbers lose precision above 2^53.
const amount = { type: "string", pattern: "^[1-9][0-9]{0,17}$" };
// Razorpay takes amounts as JSON numbers, from ₹1 up. This stays well inside 2^53.
const gatewayAmount = { type: "string", pattern: "^[1-9][0-9]{2,11}$" };
const upiId = { type: "string", pattern: "^[a-zA-Z0-9._-]{2,100}@[a-zA-Z0-9]{2,60}$" };
const text = { type: "string", minLength: 1, maxLength: 200 };
const idempotencyKey = {
  type: "object",
  required: ["idempotency-key"],
  properties: { "idempotency-key": { type: "string", minLength: 1, maxLength: 255 } },
};

interface ApiOptions {
  /** Without it, the deposit routes do not exist. */
  razorpay?: Razorpay | null;
  sendPayout?: SendPayout;
  logger?: boolean;
}

export function buildApi(pool: pg.Pool, options: ApiOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    // Refuse bad input. By default Fastify would convert wrong types and drop
    // unknown fields, which is too forgiving when the input is money.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });

  app.post<{ Body: { name: string } }>(
    "/wallets",
    { schema: { body: object({ name: text }) } },
    async (request, reply) => {
      const wallet = await createAccount(pool, { name: request.body.name, type: "liability" });
      return reply.code(201).send(present(wallet));
    },
  );

  app.get<{ Params: { id: string } }>(
    "/wallets/:id",
    { schema: { params: object({ id: uuid }) } },
    async (request) => present(await getWallet(pool, request.params.id)),
  );

  app.post<{
    Body: { from: string; to: string; amountPaise: string; description: string };
    Headers: { "idempotency-key": string };
  }>(
    "/transfers",
    {
      schema: {
        headers: idempotencyKey,
        body: object({ from: uuid, to: uuid, amountPaise: amount, description: text }),
      },
    },
    async (request, reply) => {
      const { transactionId, replayed } = await transferOnce(
        pool,
        request.headers["idempotency-key"],
        { ...request.body, amountPaise: BigInt(request.body.amountPaise) },
      );
      // A replay gets the same status and body as the original. Only this header differs.
      if (replayed) reply.header("Idempotent-Replayed", "true");
      return reply.code(201).send({ transactionId });
    },
  );

  app.post<{
    Body: { walletId: string; amountPaise: string; upiId: string };
    Headers: { "idempotency-key": string };
  }>(
    "/withdrawals",
    {
      schema: {
        headers: idempotencyKey,
        body: object({ walletId: uuid, amountPaise: gatewayAmount, upiId }),
      },
    },
    async (request, reply) => {
      const { id, status } = await withdraw(
        pool,
        options.sendPayout ?? simulatedPayout,
        request.headers["idempotency-key"],
        { ...request.body, amountPaise: BigInt(request.body.amountPaise) },
      );
      return reply.code(202).send({ id, status });
    },
  );

  if (options.razorpay) addDepositRoutes(app, pool, options.razorpay);

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const [status, code] = classify(error);
    if (status >= 500) request.log.error(error);
    if (status === 500) {
      return reply.code(500).send({ code, message: "Something went wrong" });
    }
    return reply.code(status).send({ code, message: error.message });
  });

  return app;
}

function addDepositRoutes(app: FastifyInstance, pool: pg.Pool, razorpay: Razorpay): void {
  const byId = { schema: { params: object({ id: uuid }) } };

  app.post<{ Body: { walletId: string; amountPaise: string } }>(
    "/deposits",
    { schema: { body: object({ walletId: uuid, amountPaise: gatewayAmount }) } },
    async (request, reply) => {
      const { walletId, amountPaise } = request.body;
      const deposit = await startDeposit(pool, razorpay, {
        walletId,
        amountPaise: BigInt(amountPaise),
      });
      return reply.code(201).send(presentDeposit(deposit));
    },
  );

  app.get<{ Params: { id: string } }>("/deposits/:id", byId, async (request) =>
    presentDeposit(await getDeposit(pool, request.params.id)),
  );

  app.get<{ Params: { id: string } }>("/deposits/:id/pay", byId, async (request, reply) => {
    const deposit = await getDeposit(pool, request.params.id);
    return reply.type("text/html; charset=utf-8").send(payPage(deposit, razorpay.config.keyId));
  });

  app.post<{ Params: { id: string } }>("/deposits/:id/refund", byId, async (request, reply) => {
    const refund = await refundDeposit(pool, razorpay, request.params.id);
    if (refund.status === "failed") request.log.warn({ refund }, "refund refused");
    // 202: accepted, but not finished until Razorpay confirms it.
    return reply.code(202).send(refund);
  });
}

function classify(error: Error & { statusCode?: number }): [status: number, code: string] {
  if (error instanceof InsufficientFundsError) return [422, "insufficient_funds"];
  if (error instanceof IdempotencyKeyReusedError) return [422, "idempotency_key_reused"];
  if (error instanceof AccountNotFoundError) return [404, "account_not_found"];
  if (error instanceof DepositNotFoundError) return [404, "deposit_not_found"];
  if (error instanceof GatewayUnavailableError) return [502, "gateway_unavailable"];
  if (error instanceof GatewayRejectedError) return [502, "gateway_rejected"];
  if (error instanceof LedgerError) return [400, "invalid_request"];
  // Fastify's own errors, such as failed validation or malformed JSON.
  if (error.statusCode && error.statusCode < 500) return [error.statusCode, "invalid_request"];
  return [500, "internal_error"];
}

function present({ id, name, balancePaise }: Account) {
  return { id, name, balancePaise: balancePaise.toString() };
}

function presentDeposit({ id, walletId, amountPaise, orderId, paymentId }: Deposit) {
  const status = paymentId ? "paid" : "waiting_for_payment";
  return { id, walletId, amountPaise: amountPaise.toString(), orderId, status };
}

/** A JSON schema where every field is required and no others are allowed. */
function object(properties: Record<string, unknown>) {
  return {
    type: "object",
    required: Object.keys(properties),
    additionalProperties: false,
    properties,
  };
}
