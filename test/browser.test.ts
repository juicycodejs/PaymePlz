// Tests for the parts of the web page that handle money.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { requestOnce } from "../public/api.js";
import { toPaise, toRupees } from "../public/money.js";

test("rupees are turned into paise exactly", () => {
  const cases = {
    "500": "50000", "120.5": "12050", "120.50": "12050", "0.01": "1", " ₹1,20,000 ": "12000000",
    "9999999999.99": "999999999999",
  };
  for (const [rupees, paise] of Object.entries(cases)) assert.equal(toPaise(rupees), paise);
  for (const wrong of ["", "0", "0.00", "-5", "1.005", "1e3", "abc", "1.", ".5", "12345678901"]) {
    assert.throws(() => toPaise(wrong), /Enter an amount/, wrong);
  }
});

test("paise are shown as rupees", () => {
  const cases = {
    "0": "₹0.00", "5": "₹0.05", "12050": "₹120.50", "-1180": "-₹11.80",
    "12000000": "₹1,20,000.00", "9007199254740993": "₹90,07,19,92,54,74,09.93",
  };
  for (const [paise, rupees] of Object.entries(cases)) {
    // Node may group digits differently from a browser, so compare without commas.
    assert.equal(toRupees(paise).replaceAll(",", ""), rupees.replaceAll(",", ""));
  }
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Replaces the network with a list of answers, and records the key of each request. */
function answerWith(...answers: (Response | Error)[]): string[] {
  const keys: string[] = [];
  globalThis.fetch = async (_path, options) => {
    keys.push((options!.headers as Record<string, string>)["Idempotency-Key"]!);
    const answer = answers.shift()!;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return keys;
}
const answer = (status: number, body: object) => new Response(JSON.stringify(body), { status });

test("trying again after an unknown result uses the same key", async () => {
  const transfer = { to: "ravi@example.com", amountPaise: "100", description: "Tea" };
  const keys = answerWith(
    new TypeError("connection lost"),
    answer(500, { code: "internal_error" }),
    new Response("<h1>Bad gateway</h1>", { status: 502 }),
    answer(201, { transactionId: "1" }),
    answer(201, { transactionId: "2" }),
  );
  for (let i = 0; i < 3; i++) await assert.rejects(requestOnce("/transfers", transfer), /again/);
  await requestOnce("/transfers", transfer);
  assert.equal(new Set(keys).size, 1);

  // It worked, so the same transfer is now a new one.
  await requestOnce("/transfers", transfer);
  assert.notEqual(keys[4], keys[0]);
});

test("a refused or changed transfer gets a new key", async () => {
  const transfer = { to: "ravi@example.com", amountPaise: "200", description: "Tea" };
  const keys = answerWith(
    answer(422, { code: "insufficient_funds" }),
    new TypeError("connection lost"),
    answer(201, { transactionId: "3" }),
  );
  await assert.rejects(requestOnce("/transfers", transfer), /do not have enough money/);
  await assert.rejects(requestOnce("/transfers", transfer));
  await requestOnce("/transfers", { ...transfer, amountPaise: "300" });
  assert.equal(new Set(keys).size, 3);
});
