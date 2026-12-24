// Money is always a string of paise, such as "12050". It never becomes a decimal
// number, because those cannot hold every amount exactly.

/** Turns "120.5" into "12050". */
export function toPaise(rupees) {
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(rupees.trim().replace(/^₹|,/g, ""));
  if (!match) throw new Error("Enter an amount such as 500 or 120.50.");
  const paise = BigInt(match[1] + (match[2] ?? "").padEnd(2, "0"));
  if (paise === 0n) throw new Error("Enter an amount above zero.");
  return paise.toString();
}

/** Turns "-1205000" into "-₹12,050.00". */
export function toRupees(paise) {
  const digits = paise.replace("-", "").padStart(3, "0");
  const whole = BigInt(digits.slice(0, -2)).toLocaleString("en-IN");
  return `${paise.startsWith("-") ? "-" : ""}₹${whole}.${digits.slice(-2)}`;
}
