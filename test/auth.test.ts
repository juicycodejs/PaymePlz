import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { buildApi } from "../src/api.ts";
import { signUp } from "../src/auth.ts";
import { startFakeRazorpay } from "./fake-razorpay.ts";
import { createTestDatabase, owners, wallet } from "./helpers.ts";

let pool: pg.Pool;
let razorpay: Awaited<ReturnType<typeof startFakeRazorpay>>;
let app: FastifyInstance;

before(async () => {
  pool = await createTestDatabase("paymeplz_test_auth");
  razorpay = await startFakeRazorpay();
  app = await buildApi(pool, { razorpay: razorpay.client, loginLimit: 1000 });
});
after(async () => {
  await Promise.all([app?.close(), razorpay?.close()]);
  await pool?.end();
});

const post = (url: string, payload: object, headers: Record<string, string> = {}, server = app) =>
  server.inject({ method: "POST", url, payload, headers });
const me = (cookie: string) => app.inject({ url: "/me", headers: { cookie } });
type Response = Awaited<ReturnType<typeof post>>;
const cookieFrom = (response: Response) => `session=${response.cookies[0]!.value}`;

const password = "correct horse battery";
let count = 0;
const newUser = () => ({ name: "Asha", email: `user${++count}@example.com`, password });

test("signing up creates an empty wallet and logs in", async () => {
  const user = newUser();
  const response = await post("/signup", user);
  assert.equal(response.statusCode, 201);
  assert.deepEqual((await me(cookieFrom(response))).json(), {
    name: "Asha", email: user.email, balancePaise: "0", canDeposit: true,
    isAdmin: false,
  });
});

test("the login cookie is out of reach of scripts and other sites", async () => {
  const [cookie] = (await post("/signup", newUser())).cookies;
  assert.equal(cookie!.httpOnly, true);
  assert.equal(cookie!.sameSite, "Lax");
  assert.equal(cookie!.secure, undefined);

  const deployed = await buildApi(pool, { secureCookies: true });
  const [secure] = (await post("/signup", newUser(), {}, deployed)).cookies;
  assert.equal(secure!.secure, true);
  await deployed.close();
});

test("logging in needs the right email and password", async () => {
  const user = newUser();
  await post("/signup", user);
  const email = user.email.toUpperCase();
  assert.equal((await post("/login", { email, password })).statusCode, 200);

  const wrongPassword = await post("/login", { email, password: "wrong password" });
  const wrongEmail = await post("/login", { email: "nobody@example.com", password });
  assert.equal(wrongPassword.statusCode, 401);
  // The same answer, so nobody can find out which emails have accounts.
  assert.deepEqual(wrongPassword.json(), wrongEmail.json());
  assert.equal(wrongPassword.cookies.length, 0);
});

test("an email can have one account, whatever its capitals", async () => {
  const user = newUser();
  const attempts = await Promise.all([
    post("/signup", user),
    post("/signup", { ...user, email: user.email.toUpperCase() }),
  ]);
  assert.deepEqual(attempts.map((r) => r.statusCode).sort(), [201, 409]);
});

test("weak passwords and bad emails are refused", async () => {
  assert.equal((await post("/signup", { ...newUser(), password: "short" })).statusCode, 400);
  assert.equal((await post("/signup", { ...newUser(), email: "asha" })).statusCode, 400);
});

test("neither passwords nor session tokens are stored", async () => {
  const cookie = cookieFrom(await post("/signup", newUser()));
  const { rows } = await pool.query(
    "SELECT (SELECT json_agg(users)::text FROM users) || (SELECT json_agg(sessions)::text FROM sessions) AS dump",
  );
  assert.ok(!rows[0].dump.includes(password));
  assert.ok(!rows[0].dump.includes(cookie.replace("session=", "")));

  const [a, b] = [await signUp(pool, newUser()), await signUp(pool, newUser())];
  const hashes = await pool.query(
    "SELECT count(DISTINCT password_hash)::int AS n FROM users WHERE id IN ($1, $2)",
    [a.id, b.id],
  );
  assert.equal(hashes.rows[0].n, 2, "the same password gives different hashes");
});

test("logging out ends the session on the server too", async () => {
  const cookie = cookieFrom(await post("/signup", newUser()));
  assert.equal((await post("/logout", {}, { cookie })).statusCode, 204);
  assert.equal((await me(cookie)).statusCode, 401);
});

test("an expired session no longer works", async () => {
  const cookie = cookieFrom(await post("/signup", newUser()));
  assert.equal((await me(cookie)).statusCode, 200);
  await pool.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
  assert.equal((await me(cookie)).statusCode, 401);
});

test("every route needs a login, except the public ones", async () => {
  // Fastify prints the routes as a tree, where each level is indented 4 characters.
  const routes: string[] = [];
  const parents: string[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
    const [, indent, part, methods] = /^(.*?── )(\S+)(?: \((.+)\))?$/.exec(line) ?? [];
    if (!indent) continue;
    const depth = indent.length / 4 - 1;
    parents.splice(depth, Infinity, part!);
    for (const method of methods?.split(", ") ?? []) routes.push(`${method} ${parents.join("")}`);
  }
  for (const known of ["GET /me", "POST /transfers", "POST /deposits/:id/refund", "POST /admin/check"]) {
    assert.ok(routes.includes(known), `${known} is in ${routes}`);
  }
  const open = [];
  for (const route of routes) {
    const [method, path] = route.split(" ") as ["GET" | "POST" | "HEAD", string];
    const response = await app.inject({ method, url: path.replace(/:id/, "x") });
    if (response.statusCode !== 401) open.push(route);
  }
  assert.deepEqual(open.sort(), [
    "GET *", "HEAD *", "POST /login", "POST /logout", "POST /signup",
  ]);
});

test("nobody can choose whose money to send", async () => {
  const [victim, thief] = [await wallet(pool, 100_00n), await wallet(pool)];
  const { email, cookie } = owners.get(thief.id)!;
  const transfer = { to: email, amountPaise: "10000", description: "x" };
  const headers = { cookie, "Idempotency-Key": "k" };
  assert.equal((await post("/transfers", transfer, headers)).statusCode, 400);
  const withFrom = await post("/transfers", { ...transfer, from: victim.id }, headers);
  assert.equal(withFrom.statusCode, 400);
  const withdrawal = { walletId: victim.id, amountPaise: "10000", upiId: "thief@upi" };
  assert.equal((await post("/withdrawals", withdrawal, headers)).statusCode, 400);
});

test("changes requested by another site are refused", async () => {
  const cookie = cookieFrom(await post("/signup", newUser()));
  for (const origin of ["https://evil.example", "null", "http://localhost:3000"]) {
    const response = await post("/logout", {}, { cookie, origin, host: "localhost:3100" });
    assert.equal(response.statusCode, 403, origin);
  }
  assert.equal((await me(cookie)).statusCode, 200);
  const own = { cookie, origin: "http://localhost:3100", host: "localhost:3100" };
  assert.equal((await post("/logout", {}, own)).statusCode, 204);
});

test("guessing passwords is slowed down", async () => {
  const limited = await buildApi(pool, { loginLimit: 3 });
  const guess = () => post("/login", { email: "a@example.com", password: "guess" }, {}, limited);
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await guess()).statusCode);
  assert.deepEqual(codes, [401, 401, 401, 429]);
  await limited.close();
});

test("someone who is not logged in is sent to the login page, not shown an error", async () => {
  const headers = { accept: "text/html,application/xhtml+xml" };
  const response = await app.inject({ url: "/deposits/x/pay", headers });
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, "/");
});

test("balances are not kept in the browser's cache", async () => {
  const cookie = cookieFrom(await post("/signup", newUser()));
  assert.equal((await me(cookie)).headers["cache-control"], "no-store");
});

test("the web page is served with a strict content policy", async () => {
  const page = await app.inject({ url: "/" });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers["content-security-policy"] as string, /default-src 'self'/);
});
