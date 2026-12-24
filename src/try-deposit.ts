// Creates a wallet and starts a ₹500 test deposit on the running server, then prints
// the page to pay it on. Run `npm start` first, in another terminal.
const api = `http://localhost:${process.env.PORT ?? 3000}`;

async function post(path: string, body: object): Promise<{ id: string }> {
  const response = await fetch(api + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new Error(`Nothing is running at ${api}. Run "npm start" in another terminal.`);
  });
  if (response.status === 404 && path === "/deposits") {
    throw new Error("Razorpay is not set up. Fill in .env, then restart the server.");
  }
  const result = await response.json();
  if (!response.ok) throw new Error(`${path} failed: ${result.message}`);
  return result;
}

try {
  const wallet = await post("/wallets", { name: "Asha" });
  const deposit = await post("/deposits", { walletId: wallet.id, amountPaise: "50000" });
  console.log(`Pay here:       ${api}/deposits/${deposit.id}/pay`);
  console.log(`Wallet balance: ${api}/wallets/${wallet.id}`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
