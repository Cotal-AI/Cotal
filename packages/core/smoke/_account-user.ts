/** A user of an account with permissions no shipped profile has, for a suite's own trusted client. */
import { encodeUser, fmtCreds, type User } from "@nats-io/jwt";
import { createUser, fromPublic, fromSeed } from "@nats-io/nkeys";

/** Credentials of a new user called `name` of `account`, signed by its signing key. */
export async function accountUserCreds(account: { pub: string; signingSeed?: string }, name: string, permissions: Partial<User>): Promise<string> {
  const user = createUser();
  const jwt = await encodeUser(name, user, fromPublic(account.pub), permissions, { signer: fromSeed(new TextEncoder().encode(account.signingSeed!)) });
  return new TextDecoder().decode(fmtCreds(jwt, user));
}
