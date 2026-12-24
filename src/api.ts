import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { IdempotencyKeyReusedError, transferOnce } from "./idempotency.ts";
import {
  type Account, AccountNotFoundError, createAccount, getAccount,
  InsufficientFundsError, LedgerError,
} from "./ledger.ts";

const uuid = { type: "string", format: "uuid" };
// Money travels as a string of digits. JSON numbers lose precision above 2^53.
const amount = { type: "string", pattern: "^[1-9][0-9]{0,17}$" };
const text = { type: "string", minLength: 1, maxLength: 200 };

export function buildApi(pool: pg.Pool, options: { logger?: boolean } = {}): FastifyInstance {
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
    async (request) => {
      const account = await getAccount(pool, request.params.id);
      // Internal accounts, such as the gateway's, are not visible here.
      if (account.type !== "liability") {
        throw new AccountNotFoundError(`Account ${account.id} does not exist`);
      }
      return present(account);
    },
  );

  app.post<{
    Body: { from: string; to: string; amountPaise: string; description: string };
    Headers: { "idempotency-key": string };
  }>(
    "/transfers",
    {
      schema: {
        headers: {
          type: "object",
          required: ["idempotency-key"],
          properties: { "idempotency-key": { type: "string", minLength: 1, maxLength: 255 } },
        },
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

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const [status, code] = classify(error);
    if (status === 500) {
      request.log.error(error);
      return reply.code(500).send({ code, message: "Something went wrong" });
    }
    return reply.code(status).send({ code, message: error.message });
  });

  return app;
}

function classify(error: Error & { statusCode?: number }): [status: number, code: string] {
  if (error instanceof InsufficientFundsError) return [422, "insufficient_funds"];
  if (error instanceof IdempotencyKeyReusedError) return [422, "idempotency_key_reused"];
  if (error instanceof AccountNotFoundError) return [404, "account_not_found"];
  if (error instanceof LedgerError) return [400, "invalid_request"];
  // Fastify's own errors, such as failed validation or malformed JSON.
  if (error.statusCode && error.statusCode < 500) return [error.statusCode, "invalid_request"];
  return [500, "internal_error"];
}

function present({ id, name, balancePaise }: Account) {
  return { id, name, balancePaise: balancePaise.toString() };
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
