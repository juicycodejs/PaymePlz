import { request, requestOnce } from "./api.js";
import { toPaise, toRupees } from "./money.js";

const $ = (id) => document.getElementById(id);

/** Builds an element. Text is added as text, so a name can never become HTML. */
function el(tag, props = {}, ...children) {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children.filter((child) => child != null));
  return element;
}

const count = (number, thing) => `${number} ${thing}${number === 1 ? "" : "s"}`;

const formatDate = (value) =>
  new Intl.DateTimeFormat("en-IN", {
    day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
  }).format(new Date(value));

/** Runs an action, blocks a second click meanwhile, and shows what went wrong. */
async function run(button, notice, action) {
  notice.textContent = "";
  button.disabled = true;
  try {
    notice.textContent = (await action()) ?? "";
  } catch (error) {
    // Loading the page again also clears everything it was showing.
    if (error.code === "not_logged_in") return location.reload();
    notice.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function onSubmit(id, notice, action) {
  $(id).addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target;
    const fields = Object.fromEntries(new FormData(form));
    run(form.querySelector("button:not([type=button])"), notice, async () => {
      const message = await action(fields);
      form.reset();
      return message;
    });
  });
}

// Views

async function start() {
  try {
    await reload();
    showView("ledger");
  } catch (error) {
    document.body.dataset.view = "welcome";
    if (error.code !== "not_logged_in") $("entrance-notice").textContent = error.message;
  }
}

/** Shows the latest balance and entries. */
async function reload() {
  const [me, page] = await Promise.all([request("GET", "/me"), request("GET", "/me/history")]);
  $("balance").textContent = toRupees(me.balancePaise);
  $("email").textContent = me.email;
  $("views").hidden = !me.isAdmin;
  document.querySelector("[data-action=add]").hidden = !me.canDeposit;
  $("entries").replaceChildren();
  addEntries(page);
}

function showView(view) {
  document.body.dataset.view = view;
  for (const button of $("views").children) {
    button.setAttribute("aria-current", button.dataset.view === view);
  }
}

// The ledger

let next = null;

function addEntries(page) {
  $("entries").append(...page.items.map(entryRow));
  next = page.next;
  $("older").hidden = next === null;
  $("ledger").hidden = $("entries").children.length === 0;
  $("empty").hidden = !$("ledger").hidden;
}

const STATUS = {
  refund: { pending: "On its way", processed: "Refunded by Razorpay", failed: "Refused by Razorpay" },
  withdrawal: { pending: "On its way", processed: "Paid", failed: "Could not be paid" },
};

function describe(item) {
  const received = !item.amountPaise.startsWith("-");
  switch (item.kind) {
    case "transfer":
      return [`${received ? "From" : "To"} ${item.person}`, item.description];
    case "deposit":
      return ["Money added", "Through Razorpay"];
    case "refund":
      return ["Refund of money added", STATUS.refund[item.status]];
    case "withdrawal":
      return [`Withdrawal to ${item.upiId}`, STATUS.withdrawal[item.status]];
    case "returned":
      return ["Money returned", item.description];
    default:
      return [item.description, null];
  }
}

function entryRow(item) {
  const received = !item.amountPaise.startsWith("-");
  const amount = toRupees(item.amountPaise.replace("-", ""));
  const [what, about] = describe(item);
  return el("tr", {},
    el("td", {}, el("time", { dateTime: item.at }, formatDate(item.at))),
    el("td", {},
      el("div", { className: "what" }, what),
      about && el("div", { className: "about" }, about),
      item.refundableDepositId && refundButton(item.refundableDepositId, amount),
    ),
    el("td", { className: "number" }, received ? amount : ""),
    el("td", { className: "number" }, received ? "" : amount),
    el("td", { className: "number" }, toRupees(item.balancePaise)),
  );
}

/** Asks for a second click, because a refund cannot be undone. */
function refundButton(depositId, amount) {
  const button = el("button", { type: "button", className: "link refund" }, "Refund");
  let sure = false;
  button.addEventListener("click", () => {
    if (!sure) {
      sure = true;
      button.textContent = `Refund ${amount}? Click again to confirm`;
      return;
    }
    run(button, $("ledger-notice"), async () => {
      const refund = await request("POST", `/deposits/${depositId}/refund`, {});
      await reload();
      $("ledger-notice").scrollIntoView({ block: "nearest" });
      return refund.status === "failed"
        ? "Razorpay refused the refund, so the money is back in your wallet."
        : `Refund of ${amount} started.`;
    });
  });
  button.addEventListener("blur", () => {
    sure = false;
    button.textContent = "Refund";
  });
  return button;
}

// The books

function bookLines(side, lines) {
  const row = ({ name, amountPaise }) =>
    el("tr", {},
      el("th", { scope: "row" }, name),
      el("td", { className: "number" }, toRupees(amountPaise)),
    );
  const total = lines.reduce((sum, line) => sum + BigInt(line.amountPaise), 0n).toString();
  $(side).replaceChildren(...lines.map(row));
  $(`${side}-total`).replaceChildren(row({ name: "Total", amountPaise: total }));
  return total;
}

function showBooks(books) {
  const held = bookLines("held", books.held);
  const owed = bookLines("owed", books.owed);
  $("books-summary").textContent = held === owed
    ? `The money of ${count(books.users, "user")}. Every entry is written on both sides, so the totals match.`
    : `The two totals should be the same, but they are not. Something is badly wrong.`;
  $("check").hidden = !books.canCheck;
  $("check-result").replaceChildren(...describeCheck(books.lastCheck));
}

function describeCheck(check) {
  if (!check) return ["Not checked yet."];
  const { total, checked, fixed, problems } = check;
  const list = (title, className, items) =>
    items.length > 0 &&
    el("div", { className }, el("h4", {}, title), el("ul", {}, ...items.map((i) => el("li", {}, i))));

  let verdict = "Money was still moving, so the totals were not compared. Check again soon.";
  if (total) {
    const [theirs, ours] = [toRupees(total.razorpayPaise), toRupees(total.ledgerPaise)];
    verdict = theirs === ours
      ? `Razorpay holds ${theirs}, exactly what the ledger says.`
      : `Razorpay holds ${theirs}, but the ledger says ${ours}.`;
  }
  return [
    el("p", { className: problems.length ? "verdict bad" : "verdict" }, verdict),
    el("p", { className: "about" },
      `Checked ${count(checked.payments, "payment")} and ${count(checked.refunds, "refund")} on ${formatDate(check.at)}.`),
    list("Finished in this check", "fixed", fixed),
    list("Needs someone to look", "problems", problems.map((problem) => problem.detail)),
  ].filter(Boolean);
}

// What the buttons do

for (const button of document.querySelectorAll("[data-show]")) {
  button.addEventListener("click", () => {
    for (const id of ["login", "signup"]) $(id).hidden = id !== button.dataset.show;
    $("entrance-notice").textContent = "";
    $(button.dataset.show).querySelector("input").focus();
  });
}
for (const button of document.querySelectorAll("[data-action]")) {
  button.addEventListener("click", () => {
    for (const other of document.querySelectorAll("[data-action]")) {
      other.setAttribute("aria-pressed", other === button);
      $(other.dataset.action).hidden = other !== button;
    }
    $("notice").textContent = "";
  });
}
for (const button of $("views").children) {
  button.addEventListener("click", () =>
    run(button, $("books-notice"), async () => {
      if (button.dataset.view === "books") showBooks(await request("GET", "/admin/books"));
      showView(button.dataset.view);
    }),
  );
}

onSubmit("login", $("entrance-notice"), async (fields) => {
  await request("POST", "/login", fields);
  await start();
});
onSubmit("signup", $("entrance-notice"), async (fields) => {
  await request("POST", "/signup", fields);
  await start();
});
onSubmit("send", $("notice"), async ({ to, amount, description }) => {
  const amountPaise = toPaise(amount);
  await requestOnce("/transfers", { to, amountPaise, description });
  await reload();
  return `Sent ${toRupees(amountPaise)} to ${to}.`;
});
onSubmit("add", $("notice"), async ({ amount }) => {
  const { id } = await request("POST", "/deposits", { amountPaise: atLeastOneRupee(amount) });
  location.href = `/deposits/${id}/pay`;
});
onSubmit("withdraw", $("notice"), async ({ amount, upiId }) => {
  const amountPaise = atLeastOneRupee(amount);
  const { status } = await requestOnce("/withdrawals", { amountPaise, upiId });
  await reload();
  return status === "failed"
    ? "The withdrawal could not be paid, so the money is back in your wallet."
    : `Withdrew ${toRupees(amountPaise)} to ${upiId}.`;
});

function atLeastOneRupee(amount) {
  const paise = toPaise(amount);
  if (BigInt(paise) < 100n) throw new Error("The smallest amount is ₹1.");
  return paise;
}

$("older").addEventListener("click", (event) =>
  run(event.target, $("ledger-notice"), async () => {
    addEntries(await request("GET", `/me/history?before=${next}`));
  }),
);
$("check").addEventListener("click", (event) =>
  run(event.target, $("books-notice"), async () => {
    showBooks(await request("POST", "/admin/check", {}));
    await reload();
  }),
);
$("logout").addEventListener("click", (event) =>
  run(event.target, $("notice"), async () => {
    await request("POST", "/logout");
    location.reload();
  }),
);

start();
