import {
  AUTH_ENDPOINT, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_PERMISSION_DENIED, EpEnvelopeError, TAGS_CAPABILITY,
  actorLedgerSource, assertCredentialIdTail, channelInAllow, channelRoute, credRowKey,
  epAuthBucket, epRequestGrantRows, isIssuedCaller, issuedPermitsPattern, issuedPermitsSubject, patternInAllow,
  readPluginChannelSpaceState, type EpServeContext, type HeldIssuerSession, type IssuedCaller, type IssuedSourceRef,
} from "@cotal-ai/core";
import type { JetStreamManager } from "@nats-io/jetstream";
import { authorizeNativeCredential, type ConnectReader } from "./connect-reader.js";
import { assertWithinRunDelegation, ledgerActorSourceIsLive, withManagedGrantTransaction } from "./ledger.js";
import { observeGate, type LifecycleRegistry } from "./lifecycle-registry.js";
import { captureGrantOccurrence } from "./managed-parent-admission.js";
import { assertManagedParentContinuity, isIndependentDelegationRoot } from "./managed-parent-edge.js";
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

export const labelPermissionDenied = DISPLAY_LABEL_PERMISSION_DENIED;

const sameSource = (a: IssuedSourceRef, b: IssuedSourceRef) => a.space === b.space && a.bucket === b.bucket && a.key === b.key;

export function labelRequestCaller(ctx: EpServeContext): IssuedCaller {
  const { caller, route, target } = ctx.subject;
  if (!ctx.request.replyExpected || route !== "one" || target !== null)
    throw new EpEnvelopeError("bad-request", "Display labels require a reply on the untargeted class rail.", undefined, "not-executed");
  if (!isIssuedCaller(caller))
    throw new EpEnvelopeError("permission-denied", labelPermissionDenied, undefined, "not-executed");
  return caller;
}

export async function readDisplayLabelAuthority(deps: DisplayLabelAuthorityDeps, caller: IssuedCaller, request?: { subject?: string; channel: string }): Promise<DisplayLabelAccess> {
  const { space, dir } = deps;
  const { owner, actor, uid } = caller;
  const denied = { mode: "user", authenticated: true, tags: false, read: null } as const;
  deps.refuse();
  const { state: { enabled } } = await readPluginChannelSpaceState(deps.records, space);
  const actorSource = actorLedgerSource(space, owner, actor, uid);
  let sawActor = false, sawRoot = false;
  const { evidence } = await deps.issuer.run((session) => session.store.resolve({ space, ...caller }, async (source) => {
    if (sameSource(source, actorSource)) {
      sawActor = true;
      try { return ledgerActorSourceIsLive(dir)(source); }
      catch { return false; }
    }
    if (source.bucket !== epAuthBucket(space) || source.space !== space || !source.key.startsWith(`cred.${uid}.`)) return false;
    const credid = assertCredentialIdTail(source.key.split(".")[2], "display label root credential");
    if (source.key !== credRowKey(uid, credid) || sawRoot || (await observeGate(deps.registry, uid))?.row.state !== "open") return false;
    await authorizeNativeCredential(deps.reader(), { owner, actor, uid, credid }, Date.now, true);
    sawRoot = true;
    return true;
  }));
  if (!sawActor || !sawRoot) return denied;
  if (request) {
    if (!request.subject || !issuedPermitsSubject(evidence.permissions.publish, request.subject)) return denied;
  } else if (!Object.values(DISPLAY_LABEL_COMMANDS).every(command =>
    epRequestGrantRows(space, { endpoint: AUTH_ENDPOINT, command }, caller).every(pattern =>
      issuedPermitsPattern(evidence.permissions.publish, pattern)))) return denied;
  const canRead = (name: string) => issuedPermitsPattern(evidence.permissions.subscribe,
    channelRoute(space, "*", "*", name, "legacy").subject);
  const eligible = currentDisplayLabelGrant(dir, space, caller, enabled, canRead, request?.channel);
  deps.refuse();
  if (!eligible) return denied;
  const read = request ? { lifecycleUid: uid, current: eligible.allowSubscribe, issued: [request.channel], pluginChannelsEnabled: enabled } : null;
  return { mode: "user", authenticated: true, tags: true, read, principalKind: eligible.kind === "interactive" ? "person" : "agent" };
}

function currentDisplayLabelGrant(dir: string, space: string, caller: IssuedCaller, enabled: boolean,
  canRead: (channel: string) => boolean, channel?: string) {
  try {
    return withManagedGrantTransaction(dir, ({ read }) => {
      const row = read(caller.owner, caller.actor);
      if (row?.lifecycleUid !== caller.uid || !row.scope.includes(TAGS_CAPABILITY)) return undefined;
      const covers = channel === undefined ? patternInAllow : channelInAllow;
      let channels = (channel === undefined ? row.allowSubscribe : [channel])
        .filter(name => covers(row.allowSubscribe, name, enabled) && canRead(name));
      if (!channels.length) return undefined;
      const occurrence = captureGrantOccurrence(dir, caller);
      if (!occurrence) return undefined;
      if (isIndependentDelegationRoot(row)) return row;
      const edge = row.originalDelegation;
      if (row.kind !== "managed-agent" || !edge || occurrence.grantOccurrence !== edge.grantOccurrence) return undefined;
      const live = assertManagedParentContinuity(read, space, edge, enabled, (...args) => {
        assertWithinRunDelegation(...args);
        const [, , parent, ceiling] = args;
        // Label rights must be explicit even when the general delegation policy exempts admins.
        if (!parent.scope.includes(TAGS_CAPABILITY) || !ceiling.scope.includes(TAGS_CAPABILITY)) channels = [];
        else channels = channels.filter(name => covers(parent.allowSubscribe, name, enabled) && covers(ceiling.allowSubscribe, name, enabled));
      }, dir);
      return live && channels.length > 0 ? row : undefined;
    });
  } catch { return undefined; }
}
