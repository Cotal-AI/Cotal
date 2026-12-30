import {
  DISPLAY_LABEL_READ_FAILED_DETAIL, DISPLAY_LABEL_SEAL_OWED_DETAIL, EpEnvelopeError, TAGS_CAPABILITY,
  actorLedgerSource, assertCredentialIdTail, channelInAllow, channelRoute, credRowKey,
  epAuthBucket, isIssuedCaller, issuedPermitsPattern, issuedPermitsSubject,
  readPluginChannelSpaceState, type EpServeContext, type HeldIssuerSession, type IssuedCaller, type IssuedSourceRef,
} from "@cotal-ai/core";
import type { JetStreamManager } from "@nats-io/jetstream";
import { DISPLAY_LABELS_OFF_OWED } from "@cotal-ai/workspace";
import { authorizeNativeCredential, type ConnectReader } from "./connect-reader.js";
import {
  assertGrantRowAsRead, assertWithinRunDelegation, findActorUnified, ledgerActorSourceIsLive, SpawnerGrantRefusal, withManagedGrantTransaction, type ActorRow,
} from "./ledger.js";
import { observeGate, type LifecycleRegistry } from "./lifecycle-registry.js";
import { isMediatedChannelProfile } from "./live-channel-admission.js";
import type { LiveChannelReads } from "./live-rights.js";
import { recordedStart } from "./local-start-record.js";
import { captureGrantOccurrence, readGenerationRoot } from "./managed-parent-admission.js";
import { assertManagedParentContinuity, isIndependentDelegationRoot } from "./managed-parent-edge.js";
import type { DisplayLabelAccess } from "./display-labels.js";
import type { ServiceLiveRights } from "./service-live-rights.js";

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
  /** Present on a host that serves live rights. */
  liveRights?: Pick<ServiceLiveRights, "observeChannelReads">;
}

export const labelPermissionDenied = "You are not authorized to use display labels on that channel.";
/** The refusal of a Manager's agent whose own live row holds `tags` and has no recorded start. */
const labelStartUnrecorded = "This agent can't use channel tags: there is no record of who started it. A signed-in person, or an agent with such a record, must start it through a Manager.";

/** The one sentence a permission refusal carries. Only the caller's own missing start record is named. */
export const labelRefusalText = (error: EpEnvelopeError) => error.message === labelStartUnrecorded ? labelStartUnrecorded : labelPermissionDenied;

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
  const rootIsLive = async (credid: string) => {
    if ((await observeGate(deps.registry, uid))?.row.state !== "open") return false;
    await authorizeNativeCredential(deps.reader(), { owner, actor, uid, credid }, Date.now, true);
    return true;
  };
  const { evidence } = await deps.issuer.run((session) => session.store.resolve({ space, ...caller }, async (source) => {
    if (sameSource(source, actorSource)) {
      sawActor = true;
      return ledgerActorSourceIsLive(dir)(source);
    }
    if (source.bucket !== epAuthBucket(space) || source.space !== space || !source.key.startsWith(`cred.${uid}.`)) return false;
    const credid = assertCredentialIdTail(source.key.split(".")[2], "display label root credential");
    if (source.key !== credRowKey(uid, credid) || sawRoot || !await rootIsLive(credid)) return false;
    sawRoot = true;
    return true;
  }));
  if (sawActor && !sawRoot) {
    // A sign-in with its own issued caller names no root in its evidence. The callout recorded it beside the generation.
    const recorded = readGenerationRoot(dir, space, caller);
    sawRoot = recorded !== undefined && await rootIsLive(recorded);
  }
  if (sawActor && sawRoot) return evidence.permissions;
}

/** An agent whose channel access is checked live has no channel in its sign-in, so its reads follow the live decision. */
async function observeLiveReads(deps: DisplayLabelAuthorityDeps, { owner, actor, uid }: IssuedCaller): Promise<LiveChannelReads | undefined> {
  const target = { space: deps.space, owner, actor, lifecycleUid: uid };
  if (!isMediatedChannelProfile(deps.dir, target)) return undefined;
  if (!deps.liveRights) throw new Error("display labels: this host serves no live rights for an agent whose channels are checked live");
  return deps.liveRights.observeChannelReads(target);
}

/** `channels` are the names the caller asks about. A live decision covers only these. */
export async function readDisplayLabelGrant(deps: DisplayLabelAuthorityDeps, caller: IssuedCaller, subject: string | undefined, channels: readonly string[]) {
  const { space, dir } = deps;
  deps.refuse();
  const { state: { enabled } } = await readPluginChannelSpaceState(deps.records, space);
  const permissions = await resolveDisplayLabelCaller(deps, caller);
  if (!permissions || !subject || !issuedPermitsSubject(permissions.publish, subject)) return undefined;
  const liveReads = await observeLiveReads(deps, caller);
  const eligible = currentDisplayLabelGrant(space, dir, caller, enabled, liveReads && { reads: liveReads, channels });
  deps.refuse();
  return eligible && { ...eligible, pluginChannelsEnabled: enabled, liveReads, canRead: (name: string) =>
    (liveReads !== undefined || issuedPermitsPattern(permissions.subscribe, channelRoute(space, "*", "*", name, "legacy").subject)) && eligible.canRead(name) };
}

export async function readDisplayLabelAuthority(deps: DisplayLabelAuthorityDeps, caller: IssuedCaller,
  request: { subject?: string; channel: string }): Promise<DisplayLabelAccess> {
  const grant = await readDisplayLabelGrant(deps, caller, request.subject, [request.channel]);
  if (!grant) return { authenticated: true, tags: false, read: null };
  const { channel } = request;
  const read = grant.canRead(channel) ? { lifecycleUid: caller.uid, current: grant.allowSubscribe, issued: [channel],
    pluginChannelsEnabled: grant.pluginChannelsEnabled } : null;
  return { authenticated: true, tags: true, read, principalKind: grant.principalKind };
}

type LiveReadCheck = { reads: LiveChannelReads; channels: readonly string[] };

/** A grant that is read and lacks the right is absent. A record that cannot be read throws. */
export function currentDisplayLabelGrant(space: string, dir: string, caller: IssuedCaller, enabled: boolean, live?: LiveReadCheck) {
  const row = findActorUnified(dir, caller.owner, caller.actor);
  if (row?.lifecycleUid !== caller.uid) return undefined;
  if (row.kind === "managed-agent") return startedAgentGrant(space, dir, caller, enabled, live);
  if (!row.scope.includes(TAGS_CAPABILITY)) return undefined;
  if (!captureGrantOccurrence(dir, caller) || !isIndependentDelegationRoot(row)) return undefined;
  const { allowSubscribe } = row;
  return { principalKind: "person" as const, allowSubscribe, canRead: (name: string) => channelInAllow(allowSubscribe, name, enabled) };
}

/** Prove the recorded same-owner start chain and its tags once, then check names against the grants and ceilings it read. */
function startedAgentGrant(space: string, dir: string, caller: IssuedCaller, enabled: boolean, live: LiveReadCheck | undefined) {
  const refusal = () => new EpEnvelopeError("permission-denied", labelPermissionDenied, undefined, "not-executed");
  return withManagedGrantTransaction(dir, tx => {
    const read: typeof tx.read = (owner, actor) => {
      const found = tx.read(owner, actor);
      if (found) assertGrantRowAsRead(found);
      return found;
    };
    const startOf = (link: ActorRow) => recordedStart(dir, space, link);
    const row = read(caller.owner, caller.actor);
    if (row?.kind !== "managed-agent" || row.lifecycleUid !== caller.uid || !row.scope.includes(TAGS_CAPABILITY)) return undefined;
    const edge = startOf(row);
    if (!edge && row.custody?.kind !== "foreground")
      throw new EpEnvelopeError("permission-denied", labelStartUnrecorded, undefined, "not-executed");
    if (!edge || captureGrantOccurrence(dir, caller)?.grantOccurrence !== edge.grantOccurrence) return undefined;
    const readGrants: (readonly string[])[] = [row.allowSubscribe];
    assertManagedParentContinuity(read, space, edge, enabled, (grantOccurrence, starter, parent, child, pluginChannelsEnabled) => {
      if (starter.owner !== caller.owner) throw refusal();
      try { assertWithinRunDelegation(grantOccurrence, starter, parent, child, pluginChannelsEnabled); }
      catch (error) { throw error instanceof SpawnerGrantRefusal ? refusal() : error; }
      if (!parent.scope.includes(TAGS_CAPABILITY) || !child.scope.includes(TAGS_CAPABILITY)) throw refusal();
      readGrants.push(parent.allowSubscribe, child.allowSubscribe);
    }, dir, false, startOf);
    if (live) {
      const readable = live.reads(tx.read, live.channels);
      return { principalKind: "agent" as const, allowSubscribe: readable, canRead: (name: string) => readable.includes(name) };
    }
    return { principalKind: "agent" as const, allowSubscribe: row.allowSubscribe,
      canRead: (name: string) => readGrants.every(allow => channelInAllow(allow, name, enabled)) };
  });
}
