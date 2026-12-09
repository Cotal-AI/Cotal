import {
  AUTH_ENDPOINT, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY, DISPLAY_LABEL_READ_FAILED_DETAIL, DISPLAY_LABEL_SEAL_OWED_DETAIL, EpEnvelopeError, TAGS_CAPABILITY,
  actorLedgerSource, assertCredentialIdTail, channelInAllow, channelRoute, credRowKey,
  epAuthBucket, epRequestGrantRows, isIssuedCaller, issuedPermitsPattern, issuedPermitsSubject, patternInAllow,
  readPluginChannelSpaceState, type EpServeContext, type HeldIssuerSession, type IssuedCaller, type IssuedSourceRef,
} from "@cotal-ai/core";
import type { JetStreamManager } from "@nats-io/jetstream";
import { DISPLAY_LABELS_OFF_OWED } from "@cotal-ai/workspace";
import { authorizeNativeCredential, type ConnectReader } from "./connect-reader.js";
import { findActorUnified, ledgerActorSourceIsLive } from "./ledger.js";
import { observeGate, type LifecycleRegistry } from "./lifecycle-registry.js";
import { captureGrantOccurrence } from "./managed-parent-admission.js";
import { isIndependentDelegationRoot } from "./managed-parent-edge.js";
import type { DisplayLabelAccess } from "./display-labels.js";

export interface DisplayLabelAuthorityDeps {
  space: string;
  dir: string;
  issuer: HeldIssuerSession;
  reader(): ConnectReader;
  registry: LifecycleRegistry;
  records: JetStreamManager;
  refuse(): void;
  /** Whether the journal marks this space's store as owing its label seal; throws when the journal cannot be read. */
  sealOwed(): boolean;
}

export const labelPermissionDenied = "You are not authorized to use display labels on that channel.";

/** Run after a caller is authorized and before any label read or write: while the journal marks the seal as owed, the label
 *  stream is not the proved sealed one, so the request is refused by name. A mark that cannot be read refuses as a broken store does. */
export function assertLabelsOn(deps: Pick<DisplayLabelAuthorityDeps, "sealOwed">): void {
  let owed: boolean;
  try { owed = deps.sealOwed(); }
  catch { throw new EpEnvelopeError("unavailable", "The display label state could not be read.", [{ kind: DISPLAY_LABEL_READ_FAILED_DETAIL }], "not-executed"); }
  if (owed) throw new EpEnvelopeError("failed-precondition", DISPLAY_LABELS_OFF_OWED, [{ kind: DISPLAY_LABEL_SEAL_OWED_DETAIL }], "not-executed");
}

const sameSource = (a: IssuedSourceRef, b: IssuedSourceRef) => a.space === b.space && a.bucket === b.bucket && a.key === b.key;

export function labelRequestCaller(ctx: EpServeContext, message = labelPermissionDenied): IssuedCaller {
  const { caller, route, target } = ctx.subject;
  if (!ctx.request.replyExpected || route !== "one" || target !== null)
    throw new EpEnvelopeError("bad-request", "Display labels require a reply on the untargeted class rail.", undefined, "not-executed");
  if (!isIssuedCaller(caller))
    throw new EpEnvelopeError("permission-denied", message, undefined, "not-executed");
  return caller;
}

export async function resolveDisplayLabelCaller(deps: DisplayLabelAuthorityDeps, caller: IssuedCaller) {
  const { space, dir } = deps;
  const { owner, actor, uid } = caller;
  deps.refuse();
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
  if (sawActor && sawRoot) return evidence.permissions;
}

export async function readDisplayLabelAuthority(deps: DisplayLabelAuthorityDeps, caller: IssuedCaller, request?: { subject?: string; channel: string }): Promise<DisplayLabelAccess> {
  const { space, dir } = deps;
  const { uid } = caller;
  const denied = { authenticated: true, tags: false, read: null } as const;
  deps.refuse();
  const { state: { enabled } } = await readPluginChannelSpaceState(deps.records, space);
  const permissions = await resolveDisplayLabelCaller(deps, caller);
  if (!permissions) return denied;
  if (request) {
    if (!request.subject || !issuedPermitsSubject(permissions.publish, request.subject)) return denied;
  } else if (![...Object.values(DISPLAY_LABEL_COMMANDS), DISPLAY_LABEL_LIST_MANY].every(command =>
    epRequestGrantRows(space, { endpoint: AUTH_ENDPOINT, command }, caller).every(pattern =>
      issuedPermitsPattern(permissions.publish, pattern)))) return denied;
  const canRead = (name: string) => issuedPermitsPattern(permissions.subscribe,
    channelRoute(space, "*", "*", name, "legacy").subject);
  const eligible = currentDisplayLabelGrant(dir, caller, enabled, canRead, request?.channel);
  deps.refuse();
  if (!eligible) return denied;
  const read = request && canRead(request.channel) && channelInAllow(eligible.allowSubscribe, request.channel, enabled) ? { lifecycleUid: uid, current: eligible.allowSubscribe, issued: [request.channel], pluginChannelsEnabled: enabled } : null;
  return { authenticated: true, tags: true, read, principalKind: "person" };
}

/** A grant that is read and lacks the right is absent. A record that cannot be read throws. */
function currentDisplayLabelGrant(dir: string, caller: IssuedCaller, enabled: boolean,
  canRead: (channel: string) => boolean, channel?: string) {
  const row = findActorUnified(dir, caller.owner, caller.actor);
  if (row?.lifecycleUid !== caller.uid || !row.scope.includes(TAGS_CAPABILITY)) return undefined;
  if (!captureGrantOccurrence(dir, caller)) return undefined;
  if (channel === undefined && !row.allowSubscribe.some(name => patternInAllow(row.allowSubscribe, name, enabled) && canRead(name))) return undefined;
  return isIndependentDelegationRoot(row) ? row : undefined;
}
