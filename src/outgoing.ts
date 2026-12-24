// Money leaving the system moves in two steps, because the outside world is slow
// and can fail:
//
//   hold:    wallet -> outgoing     at once, so the user cannot spend it again
//   settle:  outgoing -> gateway    when the money has really left
//   release: outgoing -> wallet     if it could not be sent
import type pg from "pg";
import { postWithin, reverseWithin, systemAccount } from "./ledger.ts";

export type PayoutStatus = "pending" | "processed" | "failed";

export async function hold(
  client: pg.PoolClient,
  from: { walletId: string; amountPaise: bigint },
  description: string,
): Promise<string> {
  const outgoing = await systemAccount(client, "outgoing");
  return postWithin(client, description, [
    { accountId: from.walletId, direction: "debit", amountPaise: from.amountPaise },
    { accountId: outgoing, direction: "credit", amountPaise: from.amountPaise },
  ]);
}

export async function settle(
  client: pg.PoolClient,
  amountPaise: bigint,
  description: string,
): Promise<string> {
  const outgoing = await systemAccount(client, "outgoing");
  const gateway = await systemAccount(client, "gateway");
  return postWithin(client, description, [
    { accountId: outgoing, direction: "debit", amountPaise },
    { accountId: gateway, direction: "credit", amountPaise },
  ]);
}

export function release(client: pg.PoolClient, holdId: string, reason: string): Promise<string> {
  return reverseWithin(client, holdId, reason);
}
