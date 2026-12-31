import { DEFAULT_SERVER, isIssuedCaller, issuedSpawnerStanding, withIssuerSession, type EpCaller } from "@cotal-ai/core";
import type { RunHostingContext } from "./run-hosting.js";

type IssuerContext = Pick<RunHostingContext, "auth" | "space" | "servers">;

/** Whether `caller` is the caller that started the run `starter` names.
 *
 *  An issued caller, or a signed in user's, is the same caller with the same owner, actor and lifecycle uid. The operator of a
 *  static mesh mints a new instrument for every command, so its uid is never the starter's, and an instrument is compared by
 *  owner and actor alone. Which of the two a caller is comes from the evidence this host resolves for it, never from a field the
 *  caller sends. An evidence read that fails or returns nothing counts as not an instrument, so the uid is compared.
 *
 *  The consequence is accepted: an instrument with the starter's owner and actor passes, whatever kind the starter was. On static
 *  auth the actor is computed by the client (staticOperatorActor), and minting an instrument takes the mesh operator's static
 *  credential, which already holds full authority over the mesh. This comparison prevents mistakes. It is not a boundary between
 *  that operator and its own runs, and nobody should read it as one. */
export async function startedBy(ctx: IssuerContext, starter: EpCaller, caller: EpCaller): Promise<boolean> {
  if (caller.owner !== starter.owner || caller.actor !== starter.actor) return false;
  if (caller.uid === starter.uid) return true;
  return await isInstrument(ctx, caller);
}

async function isInstrument(ctx: IssuerContext, caller: EpCaller): Promise<boolean> {
  const auth = ctx.auth;
  if (auth === undefined || !isIssuedCaller(caller)) return false;
  try {
    const ref = { space: ctx.space, owner: caller.owner, actor: caller.actor, uid: caller.uid, generation: caller.generation };
    const { evidence } = await withIssuerSession({ servers: ctx.servers ?? DEFAULT_SERVER, space: ctx.space, auth, tls: false }, (s) =>
      s.store.resolve(ref, s.sourceIsLive));
    return issuedSpawnerStanding(evidence) === "instrument";
  } catch {
    return false;
  }
}
