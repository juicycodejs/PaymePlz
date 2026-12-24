import type { Deposit } from "./deposits.ts";

/** The page that opens Razorpay Checkout for one deposit. */
export function payPage(deposit: Deposit, keyId: string): string {
  // Every value here is a number, or an id we or Razorpay generated. None of it is text
  // from a user.
  const digits = deposit.amountPaise.toString().padStart(3, "0");
  const rupees = `${digits.slice(0, -2)}.${digits.slice(-2)}`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width">
    <title>Add money to PaymePlz</title>
    <link rel="icon" href="/favicon.svg">
    <link rel="stylesheet" href="/style.css">
  </head>
  <body class="pay">
    <header class="cover">
      <h1 class="brand">PaymePlz</h1>
      <div>
        <p class="balance-label">Adding to your wallet</p>
        <p class="balance">₹${rupees}</p>
      </div>
    </header>
    <main class="page">
      ${deposit.paymentId ? "<h2>This is already paid</h2>" : payButton(deposit, keyId)}
      <p><a href="/">Back to your ledger</a></p>
    </main>
  </body>
</html>`;
}

function payButton(deposit: Deposit, keyId: string): string {
  return `<h2>Pay with Razorpay</h2>
      <p>This is test mode, so no real money moves. For UPI, use <b>success@razorpay</b>.</p>
      <button id="pay" data-key="${keyId}" data-order="${deposit.orderId}"
        data-deposit="${deposit.id}">Open Razorpay</button>
      <p id="status" role="status"></p>
      <script src="https://checkout.razorpay.com/v1/checkout.js" defer></script>
      <script src="/pay.js" type="module"></script>`;
}
