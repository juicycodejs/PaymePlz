const button = document.getElementById("pay");
const status = document.getElementById("status");
const { key, order, deposit } = button.dataset;

// Checkout saying "success" only means we should start watching. The wallet is
// credited when Razorpay itself confirms the payment to our server.
async function waitForConfirmation() {
  button.hidden = true;
  status.textContent = "Payment made. Waiting for Razorpay to confirm it…";
  for (let i = 0; i < 30; i++) {
    const response = await fetch(`/deposits/${deposit}`);
    if (response.ok && (await response.json()).status === "paid") {
      status.textContent = "Done. The money is in your wallet.";
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  status.textContent =
    "Razorpay has not confirmed this yet. It will be in your ledger as soon as it does.";
}

button.addEventListener("click", () => {
  if (!window.Razorpay) {
    status.textContent = "Razorpay did not load. Check your connection, then reload this page.";
    return;
  }
  new window.Razorpay({
    key, order_id: order, name: "PaymePlz", theme: { color: "#a3142e" },
    handler: waitForConfirmation,
  }).open();
});
