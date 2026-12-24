import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import serveStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import {
  createSession, EmailTakenError, endSession, findSessionUser, findWalletByEmail,
  InvalidLoginError, logIn, SESSION_DAYS, signUp, type User,
} from "./auth.ts";
import { type BooksLine, readBooks } from "./books.ts";
import {
  type Deposit, DepositNotFoundError, getDeposit, refundDeposit, startDeposit,
} from "./deposits.ts";
import { readHistory } from "./history.ts";
import { IdempotencyKeyReusedError, transferOnce } from "./idempotency.ts";
import {
  AccountNotFoundError, getWallet, InsufficientFundsError, LedgerError,
} from "./ledger.ts";
import { payPage } from "./pay-page.ts";
import { GatewayRejectedError, GatewayUnavailableError, type Razorpay } from "./razorpay.ts";
import { reconcileAndRecord } from "./reconcile.ts";
import { type SendPayout, simulatedPayout, withdraw } from "./withdrawals.ts";

declare module "fastify" {
  interface FastifyRequest {
    /** The logged-in user. Set on every route except signing up, logging in and out. */
    user: User;
  }
}

const uuid = { type: "string", format: "uuid" };
// Money travels as a string of digits. JSON numbers lose precision above 2^53.
const amount = { type: "string", pattern: "^[1-9][0-9]{0,17}$" };
// Razorpay takes amounts as JSON numbers, from ₹1 up. This stays well inside 2^53.
const gatewayAmount = { type: "string", pattern: "^[1-9][0-9]{2,11}$" };
const upiId = { type: "string", pattern: "^[a-zA-Z0-9._-]{2,100}@[a-zA-Z0-9]{2,60}$" };
const text = { type: "string", minLength: 1, maxLength: 200 };
const email = { type: "string", format: "email", maxLength: 254 };
const newPassword = { type: "string", minLength: 10, maxLength: 200 };
const idempotencyKey = {
  type: "object",
  required: ["idempotency-key"],
  properties: { "idempotency-key": { type: "string", minLength: 1, maxLength: 255 } },
};

interface ApiOptions {
  /** Without it, the deposit routes do not exist. */
  razorpay?: Razorpay | null;
  sendPayout?: SendPayout;
  /** Attempts to log in or sign up allowed per minute from one address. */
  loginLimit?: number;
  /** Send the login cookie over HTTPS only. Turn this on when deployed. */
  secureCookies?: boolean;
  logger?: boolean;
}

class NotLoggedInError extends Error {
  override name = "NotLoggedInError";
}

class NotAdminError extends Error {
  override name = "NotAdminError";
}

export async function buildApi(pool: pg.Pool, options: ApiOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    // Refuse bad input. By default Fastify would convert wrong types and drop
    // unknown fields, which is too forgiving when the input is money.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    // Someone opening a page gets the login form. A program gets an error it can read.
    if (error instanceof NotLoggedInError && request.headers.accept?.includes("text/html")) {
      return reply.redirect("/");
    }
    const [status, code] = classify(error);
    if (status >= 500) request.log.error(error);
    if (status === 500) {
      return reply.code(500).send({ code, message: "Something went wrong" });
    }
    return reply.code(status).send({ code, message: error.message });
  });

  await app.register(cookie);
  await app.register(rateLimit, { global: false });

  app.addHook("onRequest", async (request, reply) => {
    // Stops another site from showing ours in a hidden frame to steal clicks.
    reply.header("Content-Security-Policy", "frame-ancestors 'none'");
    reply.header("X-Content-Type-Options", "nosniff");

    // Browsers attach our cookie to requests that other sites make, too. They also
    // say which site a request came from, so refuse changes that are not from ours.
    const { origin, host } = request.headers;
    if (request.method !== "GET" && origin && origin.replace(/^https?:\/\//, "") !== host) {
      return reply.code(403).send({ code: "wrong_origin", message: "Request from another site" });
    }
  });

  await app.register(serveStatic, {
    root: fileURLToPath(new URL("../public", import.meta.url)),
    setHeaders: (reply) => {
      reply.header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'");
    },
  });

  addLoginRoutes(app, pool, options);

  // Every route added in here needs a login. A new route is protected by default.
  await app.register(async (members) => {
    members.decorateRequest("user");
    members.addHook("onRequest", async (request, reply) => {
      // Balances must not stay in the browser's cache after logging out.
      reply.header("Cache-Control", "no-store");
      const token = request.cookies.session;
      const user = token && (await findSessionUser(pool, token));
      if (!user) throw new NotLoggedInError("Log in first");
      request.user = user;
    });
    addWalletRoutes(members, pool, options);
    if (options.razorpay) addDepositRoutes(members, pool, options.razorpay);

    await members.register(async (admins) => {
      admins.addHook("onRequest", async ({ user }) => {
        if (!user.isAdmin) throw new NotAdminError("Only an admin can do this");
      });
      addAdminRoutes(admins, pool, options);
    });
  });

  return app;
}

function addLoginRoutes(app: FastifyInstance, pool: pg.Pool, options: ApiOptions): void {
  // Slows down guessing passwords.
  const config = { rateLimit: { max: options.loginLimit ?? 10, timeWindow: "1 minute" } };
  const cookieOptions = {
    path: "/",
    httpOnly: true, // Scripts on the page cannot read it.
    sameSite: "lax",
    secure: options.secureCookies ?? false,
  } as const;

  const startSession = async (reply: FastifyReply, user: User) => {
    const token = await createSession(pool, user.id);
    reply.setCookie("session", token, { ...cookieOptions, maxAge: SESSION_DAYS * 24 * 60 * 60 });
  };

  app.post<{ Body: { name: string; email: string; password: string } }>(
    "/signup",
    { config, schema: { body: object({ name: text, email, password: newPassword }) } },
    async (request, reply) => {
      const user = await signUp(pool, request.body);
      await startSession(reply, user);
      return reply.code(201).send({ name: user.name, email: user.email });
    },
  );

  app.post<{ Body: { email: string; password: string } }>(
    "/login",
    { config, schema: { body: object({ email, password: { type: "string", maxLength: 200 } }) } },
    async (request, reply) => {
      const user = await logIn(pool, request.body.email, request.body.password);
      await startSession(reply, user);
      return { name: user.name, email: user.email };
    },
  );

  app.post("/logout", async (request, reply) => {
    if (request.cookies.session) await endSession(pool, request.cookies.session);
    return reply.clearCookie("session", cookieOptions).code(204).send();
  });
}

// No request below says whose money to move. It always comes from the wallet of the
// logged-in user, so there is no "from" field that someone could change.

function addWalletRoutes(app: FastifyInstance, pool: pg.Pool, options: ApiOptions): void {
  app.get("/me", async ({ user }) => {
    const { balancePaise } = await getWallet(pool, user.walletId);
    return {
      name: user.name,
      email: user.email,
      balancePaise: balancePaise.toString(),
      canDeposit: Boolean(options.razorpay),
      isAdmin: user.isAdmin,
    };
  });

  app.get<{ Querystring: { before?: string } }>(
    "/me/history",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { before: { type: "string", pattern: "^[0-9]{1,18}$" } },
        },
      },
    },
    async ({ user, query }) => {
      const { items, next } = await readHistory(pool, user.walletId, query.before);
      return {
        items: items.map((item) => ({
          ...item,
          id: item.id.toString(),
          amountPaise: item.amountPaise.toString(),
          balancePaise: item.balancePaise.toString(),
        })),
        next: next?.toString() ?? null,
      };
    },
  );

  app.post<{
    Body: { to: string; amountPaise: string; description: string };
    Headers: { "idempotency-key": string };
  }>(
    "/transfers",
    {
      schema: {
        headers: idempotencyKey,
        body: object({ to: email, amountPaise: amount, description: text }),
      },
    },
    async (request, reply) => {
      const { to, amountPaise, description } = request.body;
      const recipient = await findWalletByEmail(pool, to);
      if (recipient === request.user.walletId) {
        throw new LedgerError("You cannot send money to yourself.");
      }
      const { transactionId, replayed } = await transferOnce(
        pool,
        request.headers["idempotency-key"],
        {
          from: request.user.walletId,
          to: recipient,
          amountPaise: BigInt(amountPaise),
          description,
        },
      );
      // A replay gets the same status and body as the original. Only this header differs.
      if (replayed) reply.header("Idempotent-Replayed", "true");
      return reply.code(201).send({ transactionId });
    },
  );

  app.post<{
    Body: { amountPaise: string; upiId: string };
    Headers: { "idempotency-key": string };
  }>(
    "/withdrawals",
    {
      schema: { headers: idempotencyKey, body: object({ amountPaise: gatewayAmount, upiId }) },
    },
    async (request, reply) => {
      const { id, status } = await withdraw(
        pool,
        options.sendPayout ?? simulatedPayout,
        request.headers["idempotency-key"],
        {
          walletId: request.user.walletId,
          amountPaise: BigInt(request.body.amountPaise),
          upiId: request.body.upiId,
        },
      );
      return reply.code(202).send({ id, status });
    },
  );
}

function addDepositRoutes(app: FastifyInstance, pool: pg.Pool, razorpay: Razorpay): void {
  const byId = { schema: { params: object({ id: uuid }) } };

  /** Someone else's deposit is "not found", which does not reveal that it exists. */
  const getOwnDeposit = async (user: User, id: string): Promise<Deposit> => {
    const deposit = await getDeposit(pool, id);
    if (deposit.walletId !== user.walletId) {
      throw new DepositNotFoundError(`Deposit ${id} does not exist`);
    }
    return deposit;
  };

  app.post<{ Body: { amountPaise: string } }>(
    "/deposits",
    { schema: { body: object({ amountPaise: gatewayAmount }) } },
    async (request, reply) => {
      const deposit = await startDeposit(pool, razorpay, {
        walletId: request.user.walletId,
        amountPaise: BigInt(request.body.amountPaise),
      });
      return reply.code(201).send(presentDeposit(deposit));
    },
  );

  app.get<{ Params: { id: string } }>("/deposits/:id", byId, async (request) =>
    presentDeposit(await getOwnDeposit(request.user, request.params.id)),
  );

  app.get<{ Params: { id: string } }>("/deposits/:id/pay", byId, async (request, reply) => {
    const deposit = await getOwnDeposit(request.user, request.params.id);
    return reply.type("text/html; charset=utf-8").send(payPage(deposit, razorpay.config.keyId));
  });

  app.post<{ Params: { id: string } }>("/deposits/:id/refund", byId, async (request, reply) => {
    const { id } = await getOwnDeposit(request.user, request.params.id);
    const refund = await refundDeposit(pool, razorpay, id);
    if (refund.status === "failed") request.log.warn({ refund }, "refund refused");
    // 202: accepted, but not finished until Razorpay confirms it.
    return reply.code(202).send(refund);
  });
}

function addAdminRoutes(app: FastifyInstance, pool: pg.Pool, options: ApiOptions): void {
  const { razorpay, sendPayout } = options;
  const readAll = async () => {
    const { held, owed, users } = await readBooks(pool);
    const { rows } = await pool.query<{ report: object; at: Date }>(
      `SELECT report, finished_at AS at FROM reconciliation_runs ORDER BY id DESC LIMIT 1`,
    );
    const present = ({ name, amountPaise }: BooksLine) => ({
      name,
      amountPaise: amountPaise.toString(),
    });
    return {
      held: held.map(present),
      owed: owed.map(present),
      users,
      canCheck: Boolean(razorpay),
      lastCheck: rows[0] ? { ...rows[0].report, at: rows[0].at } : null,
    };
  };

  app.get("/admin/books", readAll);

  if (razorpay) {
    app.post("/admin/check", async () => {
      await reconcileAndRecord(pool, razorpay, { sendPayout });
      return readAll();
    });
  }
}

function classify(error: Error & { statusCode?: number }): [status: number, code: string] {
  if (error instanceof NotLoggedInError) return [401, "not_logged_in"];
  if (error instanceof NotAdminError) return [403, "not_admin"];
  if (error instanceof InvalidLoginError) return [401, "invalid_login"];
  if (error instanceof EmailTakenError) return [409, "email_taken"];
  if (error instanceof InsufficientFundsError) return [422, "insufficient_funds"];
  if (error instanceof IdempotencyKeyReusedError) return [422, "idempotency_key_reused"];
  if (error instanceof AccountNotFoundError) return [404, "account_not_found"];
  if (error instanceof DepositNotFoundError) return [404, "deposit_not_found"];
  if (error instanceof GatewayUnavailableError) return [502, "gateway_unavailable"];
  if (error instanceof GatewayRejectedError) return [502, "gateway_rejected"];
  if (error instanceof LedgerError) return [400, "invalid_request"];
  if (error.statusCode === 429) return [429, "too_many_attempts"];
  // Fastify's own errors, such as failed validation or malformed JSON.
  if (error.statusCode && error.statusCode < 500) return [error.statusCode, "invalid_request"];
  return [500, "internal_error"];
}

function presentDeposit({ id, amountPaise, orderId, paymentId }: Deposit) {
  const status = paymentId ? "paid" : "waiting_for_payment";
  return { id, amountPaise: amountPaise.toString(), orderId, status };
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
