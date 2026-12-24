import type { Deposit } from "./deposits.ts";

/** A minimal page that opens Razorpay Checkout, for trying deposits in a browser. */
export function payPage(deposit: Deposit, keyId: string): string {
  // Every value here is an id we or Razorpay generated, never text from a user.
  const checkout = JSON.stringify({ key: keyId, order_id: deposit.orderId, name: "PaymePlz" });
  const rupees = (Number(deposit.amountPaise) / 100).toFixed(2);
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Add money to PaymePlz</title>
<body style="font: 18px system-ui; max-width: 28rem; margin: 4rem auto; padding: 0 1rem">
<h1>Add ₹${rupees}</h1>
<p>Test mode: no real money moves.</p>
<button id="pay" style="font: inherit; padding: .6rem 1.4rem">Pay with Razorpay</button>
<p id="status" role="status"></p>
<p><a href="/">Back to your wallet</a></p>
<script src="https://checkout.razorpay.com/v1/checkout.js"></script>
<script>
  const status = document.getElementById("status");

  // Checkout saying "success" only means we should start watching. The wallet is
  // credited when Razorpay's webhook reaches our server.
  async function waitForWebhook() {
    status.textContent = "Payment made. Waiting for Razorpay to confirm it…";
    for (let i = 0; i < 60; i++) {
      const deposit = await (await fetch("/deposits/${deposit.id}")).json();
      if (deposit.status === "paid") {
        status.textContent = "Done. The money is in your wallet.";
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    status.textContent = "No webhook yet. Run npm run reconcile to credit it.";
  }

  document.getElementById("pay").onclick = () =>
    new Razorpay({ ...${checkout}, handler: waitForWebhook }).open();
</script>
</body>
</html>`;
}
