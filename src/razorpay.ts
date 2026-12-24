import { createHmac, timingSafeEqual } from "node:crypto";

export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  /** Replaced by the tests with a fake Razorpay. */
  baseUrl?: string;
}

/** Razorpay understood the request and refused it, so it did nothing. */
export class GatewayRejectedError extends Error {
  override name = "GatewayRejectedError";
}

/**
 * No clear answer: a timeout, a lost connection or a server error. The request MAY
 * have worked, so the only safe reaction is to repeat it with the same key.
 */
export class GatewayUnavailableError extends Error {
  override name = "GatewayUnavailableError";
}

export interface RazorpayPayment {
  id: string;
  order_id: string | null;
  amount: number;
  amount_refunded: number;
  /** What Razorpay kept, including tax. Empty until the payment is captured. */
  fee: number | null;
  currency: string;
  status: "created" | "authorized" | "captured" | "refunded" | "failed";
}

export interface RazorpayRefund {
  id: string;
  payment_id: string;
  amount: number;
  receipt: string | null;
  status: "pending" | "processed" | "failed";
}

/** Reads the settings, or returns null if Razorpay has not been set up. */
export function razorpayConfig(env: NodeJS.ProcessEnv): RazorpayConfig | null {
  const keyId = env.RAZORPAY_KEY_ID;
  const keySecret = env.RAZORPAY_KEY_SECRET;
  const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET;
  if (!keyId && !keySecret && !webhookSecret) return null;
  if (!keyId || !keySecret || !webhookSecret) {
    throw new Error("Set all three RAZORPAY_ variables, or none of them. See .env.example.");
  }
  // This project must never touch real money.
  if (!keyId.startsWith("rzp_test_")) {
    throw new Error("Only Razorpay test keys are allowed. They start with rzp_test_.");
  }
  return { keyId, keySecret, webhookSecret };
}

/**
 * The few Razorpay calls we need. The official SDK is not used because it drops the
 * X-Refund-Idempotency header, and without that a retried refund could pay twice.
 */
export class Razorpay {
  readonly config: RazorpayConfig;

  constructor(config: RazorpayConfig) {
    this.config = config;
  }

  async createOrder(order: { amountPaise: bigint; receipt: string }): Promise<{ id: string }> {
    return this.#call("POST", "/v1/orders", {
      amount: Number(order.amountPaise),
      currency: "INR",
      receipt: order.receipt,
    });
  }

  async refund(refund: { id: string; paymentId: string; amountPaise: bigint }): Promise<void> {
    await this.#call(
      "POST",
      `/v1/payments/${encodeURIComponent(refund.paymentId)}/refund`,
      { amount: Number(refund.amountPaise), receipt: refund.id },
      { "X-Refund-Idempotency": refund.id },
    );
  }

  /** Every payment attempt in a period, including those that failed. */
  listPayments(from: Date, to: Date): Promise<RazorpayPayment[]> {
    return this.#list("/v1/payments", from, to);
  }

  listRefunds(from: Date, to: Date): Promise<RazorpayRefund[]> {
    return this.#list("/v1/refunds", from, to);
  }

  /** The money Razorpay holds for us now, after its fees. */
  async getBalance(): Promise<bigint> {
    const { balance } = await this.#call("GET", "/v1/balance");
    return BigInt(balance);
  }

  /** One payment, or null if Razorpay has no such payment. */
  async getPayment(id: string): Promise<RazorpayPayment | null> {
    try {
      return await this.#call("GET", `/v1/payments/${encodeURIComponent(id)}`);
    } catch (error) {
      // Razorpay answers 400, not 404, for an id that does not exist.
      if (error instanceof GatewayRejectedError) return null;
      throw error;
    }
  }

  /** Finds the refund we asked for, by the id we sent as its receipt. */
  async findRefund(refund: { id: string; paymentId: string }): Promise<RazorpayRefund | null> {
    const path = `/v1/payments/${encodeURIComponent(refund.paymentId)}/refunds?count=100`;
    const { items } = await this.#call("GET", path);
    return items.find((item: RazorpayRefund) => item.receipt === refund.id) ?? null;
  }

  /** Checks that Razorpay sent this exact body. `body` must be the raw bytes. */
  isSignatureValid(body: Buffer, signature: string): boolean {
    const expected = createHmac("sha256", this.config.webhookSecret).update(body).digest();
    const actual = Buffer.from(signature, "hex");
    // A plain === would leak, through timing, how much of a forged signature is right.
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  async #list(path: string, from: Date, to: Date): Promise<any[]> {
    const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
    const pageSize = 100; // The most that Razorpay returns at once.
    const all = [];
    // `to` stays fixed, so new items cannot shift the pages while we read them.
    for (;;) {
      const query = `from=${seconds(from)}&to=${seconds(to)}&count=${pageSize}&skip=${all.length}`;
      const { items } = await this.#call("GET", `${path}?${query}`);
      all.push(...items);
      if (items.length < pageSize) return all;
    }
  }

  async #call(
    method: "GET" | "POST",
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ): Promise<any> {
    const { keyId, keySecret, baseUrl = "https://api.razorpay.com" } = this.config;
    const credentials = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    try {
      const response = await fetch(baseUrl + path, {
        method,
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/json",
          ...headers,
        },
        ...(body && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
      const result: any = await response.json();
      if (response.ok) return result;
      const reason = `Razorpay answered ${response.status}: ${result?.error?.description}`;
      // Only 400 is a definite no. For example, 409 means an earlier copy of this
      // request is still running, and 401 means our keys are wrong.
      if (response.status === 400) throw new GatewayRejectedError(reason);
      throw new GatewayUnavailableError(reason);
    } catch (error) {
      if (error instanceof GatewayRejectedError || error instanceof GatewayUnavailableError) {
        throw error;
      }
      throw new GatewayUnavailableError("Could not reach Razorpay", { cause: error });
    }
  }
}
