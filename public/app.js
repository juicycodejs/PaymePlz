const $ = (id) => document.getElementById(id);

async function request(method, path, body) {
  const response = await fetch(path, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const result = response.status === 204 ? null : await response.json();
  if (!response.ok) throw Object.assign(new Error(result.message), { code: result.code });
  return result;
}

/** Turns "120.5" into "12050" without ever using a decimal number. */
function toPaise(rupees) {
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(rupees.trim());
  if (!match) throw new Error("Enter an amount such as 500 or 120.50");
  return BigInt(match[1] + (match[2] ?? "").padEnd(2, "0")).toString();
}

function toRupees(paise) {
  const digits = paise.padStart(3, "0");
  const whole = BigInt(digits.slice(0, -2)).toLocaleString("en-IN");
  return `₹${whole}.${digits.slice(-2)}`;
}

async function show() {
  const me = await request("GET", "/me").catch((error) => {
    if (error.code === "not_logged_in") return null;
    throw error;
  });
  $("welcome").hidden = me !== null;
  $("home").hidden = me === null;
  if (!me) return;
  $("name").textContent = me.name;
  $("balance").textContent = toRupees(me.balancePaise);
  $("deposit").hidden = !me.canDeposit;
}

/** Runs an action, blocks a second click meanwhile, and shows what went wrong. */
async function run(button, action) {
  $("message").textContent = "";
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    $("message").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function onSubmit(id, action) {
  $(id).addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target;
    run(form.querySelector("button"), () => action(Object.fromEntries(new FormData(form)), form));
  });
}

onSubmit("login", async (fields, form) => {
  await request("POST", "/login", fields);
  form.reset();
  await show();
});
onSubmit("signup", async (fields, form) => {
  await request("POST", "/signup", fields);
  form.reset();
  await show();
});
onSubmit("deposit", async ({ amount }) => {
  const deposit = await request("POST", "/deposits", { amountPaise: toPaise(amount) });
  location.href = `/deposits/${deposit.id}/pay`;
});
$("logout").addEventListener("click", (event) =>
  run(event.target, async () => {
    await request("POST", "/logout");
    await show();
  }),
);

show().catch((error) => ($("message").textContent = error.message));
