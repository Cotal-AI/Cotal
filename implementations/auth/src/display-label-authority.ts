import {
  EpEnvelopeError, TAGS_CAPABILITY, actorLedgerSource, assertCredentialIdTail, channelInAllow,
  channelRoute, credRowKey, epAuthBucket, isIssuedCaller, issuedPermitsPattern, issuedPermitsSubject,
  readPluginChannelSpaceState, type EpServeContext, type HeldIssuerSession, type IssuedCaller, type IssuedSourceRef,
} from "@cotal-ai/core";
import type { JetStreamManager } from "@nats-io/jetstream";
import { authorizeNativeCredential, type ConnectReader } from "./connect-reader.js";
import { assertWithinSpawnerGrant, findActorUnified, ledgerActorSourceIsLive, SpawnerGrantRefusal } from "./ledger.js";
import { observeGate, type LifecycleRegistry } from "./lifecycle-registry.js";
import type { DisplayLabelAccess } from "./display-labels.js";

export interface DisplayLabelAuthorityDeps {
  space: string;
  dir: string;
  issuer: HeldIssuerSession;
  reader(): ConnectReader;
  registry: LifecycleRegistry;
  records: JetStreamManager;
  refuse(): void;
}

export const labelPermissionDenied = "You are not authorized to use display labels on that channel. Check the tags and channel read grants, then sign in again or restart your managed agent.";

const sameSource = (a: IssuedSourceRef, b: IssuedSourceRef) => a.space === b.space && a.bucket === b.bucket && a.key === b.key;

export function labelRequestCaller(ctx: EpServeContext): IssuedCaller {
  const { caller, route, target } = ctx.subject;
  if (!ctx.request.replyExpected || route !== "one" || target !== null)
    throw new EpEnvelopeError("bad-request", "Display labels require a reply on the untargeted class rail.", undefined, "not-executed");
  if (!isIssuedCaller(caller))
    throw new EpEnvelopeError("permission-denied", labelPermissionDenied, undefined, "not-executed");
  return caller;
}

export async function readDisplayLabelAuthority(deps: DisplayLabelAuthorityDeps, ctx: EpServeContext, caller: IssuedCaller, channel: string): Promise<DisplayLabelAccess> {
  const { space, dir } = deps;
  const { owner, actor, uid } = caller;
  const denied = { mode: "user", authenticated: true, tags: false, read: null } as const;
  deps.refuse();
  await readPluginChannelSpaceState(deps.records, space);
  const actorSource = actorLedgerSource(space, owner, actor, uid);
  let sawActor = false, sawRoot = false;
  const { evidence } = await deps.issuer.run((session) => session.store.resolve({ space, ...caller }, async (source) => {
    if (sameSource(source, actorSource)) {
      sawActor = true;
      return ledgerActorSourceIsLive(dir)(source);
    }
    if (source.bucket !== epAuthBucket(space) || source.space !== space || !source.key.startsWith(`cred.${uid}.`)) return false;
    const credid = assertCredentialIdTail(source.key.split(".")[2], "display label root credential");
    if (source.key !== credRowKey(uid, credid) || sawRoot || (await observeGate(deps.registry, uid))?.row.state !== "open") return false;
    await authorizeNativeCredential(deps.reader(), { owner, actor, uid, credid }, Date.now, true);
    sawRoot = true;
    return true;
  }));
  if (!sawActor || !sawRoot || !ctx.requestSubject || !issuedPermitsSubject(evidence.permissions.publish, ctx.requestSubject)) return denied;
  const current = findActorUnified(dir, owner, actor);
  if (current?.lifecycleUid !== uid || !current.scope.includes(TAGS_CAPABILITY)) return denied;
  // A conversation grant needs its approval's delegation binding even if its row has no parent.
  if (/^pa_[a-z2-7]{26}$/.test(actor)) return denied;
  if (current.kind === "managed-agent") {
    try { assertWithinSpawnerGrant(dir, current, "exchange"); }
    catch (error) { if (error instanceof SpawnerGrantRefusal) return denied; throw error; }
    // Managed grants name their spawner by alias only. The ledger walk checks the current
    // envelope, but cannot distinguish the original spawner from a successor with that alias.
    if (current.parent !== undefined) return denied;
  }
  const route = channelRoute(space, "*", "*", channel, "legacy").subject;
  const issuedRead = issuedPermitsPattern(evidence.permissions.subscribe, route);
  const read = issuedRead && channelInAllow(current.allowSubscribe, channel)
    ? { lifecycleUid: uid, current: current.allowSubscribe, issued: [channel], pluginChannelsEnabled: false } : null;
  deps.refuse();
  return { mode: "user", authenticated: true, tags: true, read, principalKind: current.kind === "interactive" ? "person" : "agent" };
}
