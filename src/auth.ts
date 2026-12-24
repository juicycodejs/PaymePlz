import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { withTransaction } from "./db.ts";
import { AccountNotFoundError } from "./ledger.ts";

export interface User {
  id: string;
  email: string;
  name: string;
  walletId: string;
  isAdmin: boolean;
}

export class EmailTakenError extends Error {
  override name = "EmailTakenError";
}

export class InvalidLoginError extends Error {
  override name = "InvalidLoginError";
}

export const SESSION_DAYS = 7;

const USER_COLUMNS = `users.id, users.email, users.name, accounts.id AS "walletId",
  users.is_admin AS "isAdmin"`;

/** Creates a user and their wallet together, so there is never one without the other. */
export async function signUp(
  pool: pg.Pool,
  input: { email: string; name: string; password: string },
): Promise<User> {
  const passwordHash = await hashPassword(input.password);
  return withTransaction(pool, async (client) => {
    const { rows: users } = await client.query<{ id: string; email: string; name: string }>(
      `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO NOTHING RETURNING id, email, name`,
      [input.email.toLowerCase(), input.name, passwordHash],
    );
    const user = users[0];
    if (!user) throw new EmailTakenError("This email already has an account");
    const { rows: wallets } = await client.query<{ id: string }>(
      "INSERT INTO accounts (name, type, owner_id) VALUES ($1, 'liability', $2) RETURNING id",
      [user.name, user.id],
    );
    return { ...user, walletId: wallets[0]!.id, isAdmin: false };
  });
}

export async function logIn(pool: pg.Pool, email: string, password: string): Promise<User> {
  const { rows } = await pool.query<User & { passwordHash: string }>(
    `SELECT ${USER_COLUMNS}, users.password_hash AS "passwordHash"
     FROM users JOIN accounts ON accounts.owner_id = users.id WHERE users.email = $1`,
    [email.toLowerCase()],
  );
  // For an unknown email, check against a dummy hash anyway. Answering faster would
  // tell a stranger which emails have accounts.
  const { passwordHash, ...user } = rows[0] ?? { passwordHash: await dummyHash };
  const correct = await isPasswordCorrect(password, passwordHash);
  if (!correct || !("id" in user)) throw new InvalidLoginError("Wrong email or password");
  return user as User;
}

/** Starts a session and returns its token, which only the user's browser will hold. */
export async function createSession(pool: pg.Pool, userId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await pool.query("DELETE FROM sessions WHERE expires_at < now()");
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + make_interval(days => $3))`,
    [hashToken(token), userId, SESSION_DAYS],
  );
  return token;
}

export async function findSessionUser(pool: pg.Pool, token: string): Promise<User | null> {
  const { rows } = await pool.query<User>(
    `SELECT ${USER_COLUMNS}
     FROM sessions
     JOIN users ON users.id = sessions.user_id
     JOIN accounts ON accounts.owner_id = users.id
     WHERE sessions.token_hash = $1 AND sessions.expires_at > now()`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

export async function endSession(pool: pg.Pool, token: string): Promise<void> {
  await pool.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
}

export async function findWalletByEmail(pool: pg.Pool, email: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT accounts.id FROM accounts JOIN users ON users.id = accounts.owner_id
     WHERE users.email = $1`,
    [email.toLowerCase()],
  );
  if (!rows[0]) throw new AccountNotFoundError(`Nobody has an account with ${email}`);
  return rows[0].id;
}

// scrypt is slow on purpose, so that a stolen table of hashes is expensive to guess
// from. These settings are one of OWASP's recommended sets, using 16 MB for each hash.
const COST = { N: 2 ** 14, r: 8, p: 5 };

/** The salt makes two users with the same password have different hashes. */
async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  return `${salt.toString("base64")}:${hash.toString("base64")}`;
}

async function isPasswordCorrect(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(":").map((part) => Buffer.from(part, "base64"));
  return timingSafeEqual(await derive(password, salt!), hash!);
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  // The same password can be typed as different bytes on different keyboards.
  const normalized = password.normalize("NFKC");
  return new Promise((resolve, reject) => {
    scrypt(normalized, salt, 32, COST, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

const dummyHash = hashPassword(randomBytes(16).toString("hex"));

// A fast hash is enough here. Unlike a password, a random token cannot be guessed.
function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
