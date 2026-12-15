import {
  AUTH_ENDPOINT, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY, DISPLAY_LABEL_READ_FAILED_DETAIL, DISPLAY_LABEL_SEAL_OWED_DETAIL, EpEnvelopeError, TAGS_CAPABILITY,
  actorLedgerSource, assertCredentialIdTail, channelInAllow, channelRoute, credRowKey,
  epAuthBucket, epRequestGrantRows, isIssuedCaller, issuedPermitsPattern, issuedPermitsSubject, patternInAllow,
  readPluginChannelSpaceState, type EpServeContext, type HeldIssuerSession, type IssuedCaller, type IssuedSourceRef,
} from "@cotal-ai/core";
import type { JetStreamManager } from "@nats-io/jetstream";
import { DISPLAY_LABELS_OFF_OWED } from "@cotal-ai/workspace";
import { authorizeNativeCredential, type ConnectReader } from "./connect-reader.js";
import {
  assertGrantRowAsRead, assertWithinRunDelegation, findActorUnified, ledgerActorSourceIsLive, SpawnerGrantRefusal, withManagedGrantTransaction,
} from "./ledger.js";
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

/** `admitsStartedAgent` is set by the edit handler alone, as a constant in its code: only then can a started agent hold the grant for the channel. */
export async function readDisplayLabelAuthority(deps: DisplayLabelAuthorityDeps, caller: IssuedCaller, request?: { subject?: string; channel: string },
  admitsStartedAgent = false): Promise<DisplayLabelAccess> {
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
  const eligible = currentDisplayLabelGrant(space, dir, caller, enabled, canRead, request?.channel, admitsStartedAgent);
  deps.refuse();
  if (!eligible) return denied;
  const read = request && canRead(request.channel) && channelInAllow(eligible.allowSubscribe, request.channel, enabled) ? { lifecycleUid: uid, current: eligible.allowSubscribe, issued: [request.channel], pluginChannelsEnabled: enabled } : null;
  return { authenticated: true, tags: true, read, principalKind: eligible.kind === "interactive" ? "person" : "agent" };
}

/** A grant that is read and lacks the right is absent. A record that cannot be read throws. */
function currentDisplayLabelGrant(space: string, dir: string, caller: IssuedCaller, enabled: boolean,
  canRead: (channel: string) => boolean, channel: string | undefined, admitsStartedAgent: boolean) {
  const row = findActorUnified(dir, caller.owner, caller.actor);
  if (row?.lifecycleUid !== caller.uid) return undefined;
  if (admitsStartedAgent && channel !== undefined && row.kind === "managed-agent") assertGrantRowAsRead(row);
  if (!row.scope.includes(TAGS_CAPABILITY)) return undefined;
  if (!captureGrantOccurrence(dir, caller)) return undefined;
  if (channel === undefined && !row.allowSubscribe.some(name => patternInAllow(row.allowSubscribe, name, enabled) && canRead(name))) return undefined;
  if (isIndependentDelegationRoot(row)) return row;
  return !admitsStartedAgent || channel === undefined ? undefined : startedAgentGrant(space, dir, caller, enabled, channel);
}

const holdsTagsOn = (grant: { scope: readonly string[]; allowSubscribe: readonly string[] }, channel: string, enabled: boolean) =>
  grant.scope.includes(TAGS_CAPABILITY) && channelInAllow(grant.allowSubscribe, channel, enabled);

/** A started agent edits one channel's labels while every start in its chain is an issued spawn and each parent's current row and recorded ceiling hold tags and the channel, up to an independent root of the caller's own owner. */
function startedAgentGrant(space: string, dir: string, caller: IssuedCaller, enabled: boolean, channel: string) {
  const refusal = () => new EpEnvelopeError("permission-denied", labelPermissionDenied, undefined, "not-executed");
  return withManagedGrantTransaction(dir, tx => {
    const read: typeof tx.read = (owner, actor) => {
      const found = tx.read(owner, actor);
      if (found) assertGrantRowAsRead(found);
      if (found?.originalDelegation && found.originalDelegation.occurrence.kind !== "issued-spawn") throw refusal();
      return found;
    };
    const row = read(caller.owner, caller.actor);
    const edge = row?.originalDelegation;
    if (row?.kind !== "managed-agent" || !edge || row.lifecycleUid !== caller.uid || !holdsTagsOn(row, channel, enabled) ||
      captureGrantOccurrence(dir, caller)?.grantOccurrence !== edge.grantOccurrence) return undefined;
    assertManagedParentContinuity(read, space, edge, enabled, (grantOccurrence, starter, parent, child, pluginChannelsEnabled) => {
      if (starter.owner !== caller.owner) throw refusal();
      try { assertWithinRunDelegation(grantOccurrence, starter, parent, child, pluginChannelsEnabled); }
      catch (error) { throw error instanceof SpawnerGrantRefusal ? refusal() : error; }
      if (!holdsTagsOn(parent, channel, enabled) || !holdsTagsOn(child, channel, enabled)) throw refusal();
    }, dir);
    return row;
  });
}
