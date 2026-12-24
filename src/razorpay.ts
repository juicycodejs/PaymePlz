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
 * The two Razorpay calls we need. The official SDK is not used because it drops the
 * X-Refund-Idempotency header, and without that a retried refund could pay twice.
 */
export class Razorpay {
  readonly config: RazorpayConfig;

  constructor(config: RazorpayConfig) {
    this.config = config;
  }

  async createOrder(order: { amountPaise: bigint; receipt: string }): Promise<{ id: string }> {
    return this.#post("/v1/orders", {
      amount: Number(order.amountPaise),
      currency: "INR",
      receipt: order.receipt,
    });
  }

  async refund(refund: { id: string; paymentId: string; amountPaise: bigint }): Promise<void> {
    await this.#post(
      `/v1/payments/${encodeURIComponent(refund.paymentId)}/refund`,
      { amount: Number(refund.amountPaise), receipt: refund.id },
      { "X-Refund-Idempotency": refund.id },
    );
  }

  /** Checks that Razorpay sent this exact body. `body` must be the raw bytes. */
  isSignatureValid(body: Buffer, signature: string): boolean {
    const expected = createHmac("sha256", this.config.webhookSecret).update(body).digest();
    const actual = Buffer.from(signature, "hex");
    // A plain === would leak, through timing, how much of a forged signature is right.
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  async #post(path: string, body: object, headers: Record<string, string> = {}): Promise<any> {
    const { keyId, keySecret, baseUrl = "https://api.razorpay.com" } = this.config;
    const credentials = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    try {
      const response = await fetch(baseUrl + path, {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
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
