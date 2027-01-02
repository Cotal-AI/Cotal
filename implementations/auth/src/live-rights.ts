import { randomBytes } from "node:crypto";
import { canonicalJson, EpEnvelopeError } from "@cotal-ai/core";
import { findActorUnified, loadActorLedger, withCurrentGrantLock, type ManagedGrantTransaction } from "./ledger.js";
import { isMediatedChannelProfile } from "./live-channel-admission.js";
import { inheritedRestrictions, narrowedStandingGrant } from "./live-native-restriction.js";
import {
  assertLiveRightsTarget, grantCovers, liveRightKey, normalizeLiveRights, readLiveRightsLedger,
  validLiveId, validLiveRevision, validLiveRightsReason, writeLiveRightsLedger,
  type LiveCapability, type LiveChannelRight, type LiveRight, type LiveRightsAsk, type LiveRightsLedger, type LiveRightsTarget,
} from "./live-rights-records.js";
import {
  holdsLiveRight, liveDenied, liveGrantRights, livePolicyCurrent, livePolicyPermits, liveReviewer, liveReviewerDenied, liveUnavailable, readLiveTarget, withinBaseCeiling, withinLiveCeiling,
  type LiveRightsAuthority, type LiveRightsPerson, type LiveRightsPolicy,
} from "./live-rights-policy.js";

const ASK_TTL_MS = 15 * 60_000;
const GRANT_TTL_MS = 8 * 60 * 60_000;
const MAX_PENDING = 8;
const MAX_RECORDS = 2_048;

type Edit =
  | { kind: "add"; rights: LiveRight[]; expiresAt: number }
  | { kind: "restrict"; rights: LiveRight[]; expiresAt?: never }
  | { kind: "narrow"; grantId: string; rights: LiveRight[] }
  | { kind: "remove"; grantId: string }
  | { kind: "decide"; askId: string; decision: "approve"; rights: LiveRight[]; expiresAt: number }
  | { kind: "decide"; askId: string; decision: "deny" };

export type LiveRightsEdit = Edit & { operationId: string; expectedRevision: number };
export type LiveRightsEditResult = { revision: number; grantId?: string };
export type LiveRightsAskStatus = { id: string; state: "pending" | "approved" | "denied" | "expired"; revision: number; expiresAt: number };
export type LiveChannelDecision = { decision: "allowed" | "denied"; revision?: number; cutRevision?: number; expiredGrants?: number } | { decision: "unavailable" };

type Snapshot = {
  state: LiveRightsLedger;
  row: ReturnType<typeof readLiveTarget>;
  read: ManagedGrantTransaction["read"];
  policy: LiveRightsPolicy;
  now: number;
};

const bad = (message: string) => new EpEnvelopeError("bad-request", message, undefined, "not-executed");
const conflict = (message: string) => new EpEnvelopeError("conflict", message, undefined, "not-executed");
const full = (message: string) => new EpEnvelopeError("resource-exhausted", message, undefined, "not-executed");
const unsupported = () => new EpEnvelopeError("failed-precondition", "This lifecycle has no verified channel mediation.", undefined, "not-executed");
const randomId = () => randomBytes(16).toString("hex");

async function observePolicy(authority: LiveRightsAuthority, target: LiveRightsTarget): Promise<LiveRightsPolicy> {
  try { assertLiveRightsTarget(target); } catch { throw bad("The live rights target is malformed."); }
  if (target.space !== authority.space) throw liveDenied("The target is outside this space.");
  let policy: LiveRightsPolicy | "ended";
  try { policy = await authority.observe(target); }
  catch { throw liveUnavailable(); }
  if (policy === "ended") throw liveDenied("The target lifecycle has ended or is not current.");
  if (!policy || typeof policy.pluginChannelsEnabled !== "boolean") throw liveUnavailable();
  return policy;
}

/** Call it while the grant lock is held. */
function snapshotOf(dir: string, target: LiveRightsTarget, policy: LiveRightsPolicy, read: Snapshot["read"]): Snapshot {
  if (!livePolicyCurrent(policy, target)) throw liveDenied("The target lifecycle has ended or is not current.");
  const now = Date.now();
  const row = readLiveTarget(dir, read, target, now);
  return { state: readLiveRightsLedger(dir, target, row.occurrence), row, read, policy, now };
}

async function atLiveSnapshot<T>(authority: LiveRightsAuthority, target: LiveRightsTarget, run: (snapshot: Snapshot) => T): Promise<T> {
  const policy = await observePolicy(authority, target);
  try {
    return await withCurrentGrantLock(authority.dir, () =>
      run(snapshotOf(authority.dir, target, policy, (owner, actor) => findActorUnified(authority.dir, owner, actor))));
  } catch (error) {
    if (error instanceof EpEnvelopeError && ["bad-request", "permission-denied", "conflict", "resource-exhausted", "unavailable", "failed-precondition"].includes(error.code)) throw error;
    throw liveUnavailable();
  }
}

function askStatus(ask: LiveRightsAsk, now: number): LiveRightsAskStatus {
  const state = ask.decision ? (ask.decision.approved.length ? "approved" : "denied") : ask.expiresAt <= now ? "expired" : "pending";
  return { id: ask.id, state, revision: ask.decision?.revision ?? ask.revision, expiresAt: ask.expiresAt };
}

function nextRevision(state: LiveRightsLedger): number {
  const revision = state.revision + 1;
  if (!validLiveRevision(revision)) throw full("The live rights revision cannot advance.");
  return revision;
}

/** The authenticated connection supplies every target field. The request names only the right. */
export function askLiveRights(authority: LiveRightsAuthority, caller: LiveRightsTarget, rights: readonly LiveRight[], reason?: string): Promise<LiveRightsAskStatus> {
  const requested = normalizeLiveRights(rights);
  if (reason !== undefined && !validLiveRightsReason(reason)) throw bad("A live rights ask needs a short plain-text reason.");
  return atLiveSnapshot(authority, caller, ({ state, now, policy }) => {
    if (requested.some(right => right.kind === "channel") && policy.mediatedChannels !== true) throw unsupported();
    const pending = state.asks.filter(ask => askStatus(ask, now).state === "pending");
    const same = pending.find(ask => sameRights(ask.requested, requested));
    if (same) return askStatus(same, now);
    if (pending.length >= MAX_PENDING) throw full("This lifecycle has too many pending live rights asks.");
    if (state.asks.length >= MAX_RECORDS) throw full("This lifecycle's live rights ask history is full.");
    const id = randomId();
    if (state.asks.some(record => record.id === id)) throw liveUnavailable();
    const ask: LiveRightsAsk = { id, requested, askedAt: now, expiresAt: now + ASK_TTL_MS, revision: nextRevision(state), ...(reason === undefined ? {} : { reason }) };
    state.asks.push(ask);
    state.revision = ask.revision;
    writeLiveRightsLedger(authority.dir, state);
    return askStatus(ask, now);
  });
}

/** A caller can look up only an ask belonging to its authenticated lifecycle. */
export function readLiveRightsAsk(authority: LiveRightsAuthority, caller: LiveRightsTarget, askId: string): Promise<LiveRightsAskStatus> {
  if (!validLiveId(askId)) throw bad("The live rights ask ID is invalid.");
  return atLiveSnapshot(authority, caller, ({ state, now }) => {
    const ask = state.asks.find(record => record.id === askId);
    if (!ask) throw liveDenied("There is no live rights ask for this lifecycle at that ID.");
    return askStatus(ask, now);
  });
}

function normalizeEdit(edit: LiveRightsEdit): Edit {
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) throw bad("A live rights edit must be an object.");
  if (!validLiveId(edit.operationId) || !validLiveRevision(edit.expectedRevision)) throw bad("A live rights edit requires an operation ID and expected revision.");
  const keys = ["kind", "operationId", "expectedRevision"];
  const closed = (...fields: string[]) => Object.keys(edit).length === keys.length + fields.length && [...keys, ...fields].every(field => Object.hasOwn(edit, field));
  if (edit.kind === "add" && closed("rights", "expiresAt")) return { kind: edit.kind, rights: normalizeLiveRights(edit.rights), expiresAt: edit.expiresAt };
  if (edit.kind === "restrict" && closed("rights")) return { kind: edit.kind, rights: normalizeLiveRights(edit.rights) };
  if (edit.kind === "narrow" && closed("grantId", "rights") && validLiveId(edit.grantId)) return { kind: edit.kind, rights: normalizeLiveRights(edit.rights), grantId: edit.grantId };
  if (edit.kind === "remove" && closed("grantId") && validLiveId(edit.grantId)) return { kind: edit.kind, grantId: edit.grantId };
  if (edit.kind === "decide" && validLiveId(edit.askId)) {
    if (edit.decision === "deny" && closed("askId", "decision")) return { kind: edit.kind, decision: edit.decision, askId: edit.askId };
    if (edit.decision === "approve" && closed("askId", "decision", "rights", "expiresAt"))
      return { kind: edit.kind, decision: edit.decision, askId: edit.askId, rights: normalizeLiveRights(edit.rights), expiresAt: edit.expiresAt };
  }
  throw bad("The live rights edit is unsupported or lacks its grant or ask ID.");
}

function clipExpiry(requested: number, snapshot: Snapshot): number {
  if (!validLiveRevision(requested) || requested <= snapshot.now || requested > snapshot.now + GRANT_TTL_MS)
    throw bad("The live right must expire in the next eight hours.");
  return Math.min(requested, snapshot.row.expiresAt ?? requested);
}

const subsetOf = (rights: LiveRight[], original: LiveRight[]) => rights.every(right => grantCovers({ rights: original }, right));

const sameRights = (left: LiveRight[], right: LiveRight[]) => canonicalJson(left) === canonicalJson(right);

function appendGrant(state: LiveRightsLedger, person: LiveRightsPerson, snapshot: Snapshot, rights: LiveRight[], expiry?: { expiresAt: number; askId?: string }): string {
  if (state.grants.length >= MAX_RECORDS) throw full("This lifecycle's live rights grant history is full.");
  const id = randomId();
  if (state.grants.some(record => record.id === id)) throw liveUnavailable();
  const row = { id, approver: person.owner, approverActor: person.actor, approverLifecycleUid: person.lifecycleUid,
    rights, revision: nextRevision(state), grantedAt: snapshot.now };
  state.grants.push(expiry ? { ...row, effect: "grant", ...expiry, expiresAt: clipExpiry(expiry.expiresAt, snapshot) } : { ...row, effect: "restriction" });
  return id;
}

function assertChannelCutEnforceable(dir: string, snapshot: Snapshot, target: LiveRightsTarget, rights: LiveRight[]): void {
  const channels = rights.filter(right => right.kind === "channel");
  if (!channels.length) return;
  const message = "A native channel login would keep that right on its open connection. Change its standing grant and renew the login instead.";
  const refuse = () => { throw new EpEnvelopeError("failed-precondition", message, undefined, "not-executed"); };
  if (snapshot.policy.mediatedChannels !== true) refuse();
  for (const helper of loadActorLedger(dir)) {
    if (helper.kind !== "managed-agent" || !helper.lifecycleUid || helper.lifecycleUid === target.lifecycleUid ||
        !channels.some(right => holdsLiveRight(helper, right, snapshot.policy.pluginChannelsEnabled))) continue;
    const seen = new Set<string>();
    let parent = helper.parent;
    while (parent && !seen.has(parent)) {
      if (parent === `${target.owner}.${target.actor}` &&
          !isMediatedChannelProfile(dir, { space: target.space, owner: helper.owner, actor: helper.actor, lifecycleUid: helper.lifecycleUid })) refuse();
      seen.add(parent);
      const [owner, actor] = parent.split(".");
      parent = owner && actor ? snapshot.read(owner, actor)?.parent : undefined;
    }
  }
}

function applyEdit(dir: string, snapshot: Snapshot, target: LiveRightsTarget, person: LiveRightsPerson,
  reviewer: ReturnType<typeof liveReviewer>, edit: Edit): string | undefined {
  const { state, row, policy, read, now } = snapshot;
  const requireGive = (rights: readonly LiveRight[]) => {
    if (!rights.every(reviewer.mayGive)) throw liveReviewerDenied();
  };
  const checkRoute = (rights: LiveRight[]) => {
    if (rights.some(right => right.kind === "channel") && policy.mediatedChannels !== true) throw unsupported();
  };
  const checkAddition = (rights: LiveRight[]) => {
    checkRoute(rights);
    requireGive(rights);
    if (row.managed?.parent !== undefined && !row.managed.originalDelegation)
      throw liveDenied("The target has no immutable parent edge for a live grant.");
    if (rights.some(right => !withinLiveCeiling(dir, read, target, row, policy, right, now)))
      throw liveDenied("The live right exceeds the target's current delegation or policy ceiling.");
  };
  if (edit.kind === "add") {
    checkAddition(edit.rights);
    return appendGrant(state, person, snapshot, edit.rights, { expiresAt: edit.expiresAt });
  }
  if (edit.kind === "restrict") {
    if (!edit.rights.every(reviewer.mayTake)) throw liveReviewerDenied();
    assertChannelCutEnforceable(dir, snapshot, target, edit.rights);
    if (edit.rights.some(right => !holdsLiveRight(row.base, right, policy.pluginChannelsEnabled)))
      throw liveDenied("A base restriction may only withhold rights the target's base grant holds.");
    return appendGrant(state, person, snapshot, edit.rights);
  }
  if (edit.kind === "decide") {
    const ask = state.asks.find(record => record.id === edit.askId);
    if (!ask || ask.decision || ask.expiresAt <= now) throw conflict("The ask is no longer pending at this lifecycle.");
    if (now < ask.askedAt) throw liveUnavailable();
    const approved = edit.decision === "approve" ? edit.rights : [];
    if (!subsetOf(approved, ask.requested)) throw liveDenied("Approval may only narrow the requested right.");
    if (edit.decision === "approve") checkAddition(approved);
    else if (!ask.requested.every(reviewer.mayTake)) throw liveReviewerDenied();
    const grantId = edit.decision === "approve" ? appendGrant(state, person, snapshot, approved, { expiresAt: edit.expiresAt, askId: ask.id }) : undefined;
    ask.decision = { approver: person.owner, at: now, revision: nextRevision(state), approved };
    return grantId;
  }
  const grant = state.grants.find(record => record.id === edit.grantId);
  // A governing delegate without the right receives the same refusal for an unknown grant ID.
  if (!grant || grant.rights.length === 0 || (grant.effect === "grant" && grant.expiresAt <= now)) {
    if (!reviewer.mayTakeAll) throw liveReviewerDenied();
    throw conflict("The live grant is no longer in force.");
  }
  if (!grant.rights.every(reviewer.mayTake)) throw liveReviewerDenied();
  if (grant.effect === "restriction") requireGive(grant.rights);
  const remaining = edit.kind === "remove" ? [] : edit.rights;
  if (!subsetOf(remaining, grant.rights)) throw liveDenied("Narrowing cannot add a right to a live grant.");
  if (sameRights(remaining, grant.rights)) throw conflict("The live grant already has these rights.");
  if (grant.effect === "restriction" && grant.rights.some(right => !subsetOf([right], remaining) && !withinBaseCeiling(dir, read, target, row, policy, right, now)))
    throw liveDenied("Restoration exceeds the target's current delegation or policy ceiling.");
  grant.rights = remaining;
  grant.revision = nextRevision(state);
  return grant.id;
}

function decideAtSnapshot(dir: string, target: LiveRightsTarget, { state, row, read, policy, now }: Snapshot, right: LiveRight): boolean {
  if (state.grants.some(grant => grant.effect === "restriction" && grantCovers(grant, right))) return false;
  if (holdsLiveRight(row.base, right, policy.pluginChannelsEnabled) &&
      withinBaseCeiling(dir, read, target, row, policy, right, now)) return true;
  return state.grants.some(grant => grant.effect === "grant" && grantCovers(grant, right) &&
    grantCovers({ rights: liveGrantRights(dir, read, target, row, policy, grant, now) }, right));
}

function captureChannelCut(authority: LiveRightsAuthority, target: LiveRightsTarget, snapshot: Snapshot, edit: Edit): () => void {
  const { state } = snapshot;
  if (edit.kind === "add" || (edit.kind === "decide" && edit.decision === "approve")) {
    if (snapshot.policy.mediatedChannels !== true) return () => {};
    const restored = edit.rights.filter(right => right.kind === "channel" &&
      state.grants.some(grant => grant.effect === "grant" && grant.expiresAt > snapshot.now && grantCovers(grant, right)) &&
      !decideAtSnapshot(authority.dir, target, snapshot, right));
    return () => {
      for (const right of restored) (state.cutRevisions ??= {})[liveRightKey(right)] = state.revision;
    };
  }
  const relevant = edit.kind === "restrict" ? edit.rights : edit.kind === "narrow" || edit.kind === "remove"
    ? state.grants.find(grant => grant.id === edit.grantId && grant.effect === "grant")?.rights ?? [] : [];
  const channels = relevant.filter(right => right.kind === "channel");
  return () => {
    for (const right of channels) if (edit.kind === "restrict" || !decideAtSnapshot(authority.dir, target, snapshot, right))
      (state.cutRevisions ??= {})[liveRightKey(right)] = state.revision;
  };
}

/** The embedding host and the stock service call this writer with a verified person. */
export function editLiveRights(authority: LiveRightsAuthority, target: LiveRightsTarget, person: LiveRightsPerson, input: LiveRightsEdit): Promise<LiveRightsEditResult> {
  const edit = normalizeEdit(input);
  const request = canonicalJson({ edit, revision: input.expectedRevision, actor: person.actor, uid: person.lifecycleUid });
  return atLiveSnapshot(authority, target, snapshot => {
    const { state, read, policy, now } = snapshot;
    const reviewer = liveReviewer(read, target, person, policy);
    const prior = state.receipts.find(receipt => receipt.id === input.operationId);
    if (prior) {
      const previous = JSON.parse(prior.request) as { edit?: { kind?: string; expiresAt?: number } };
      if (edit.kind === "restrict" && previous.edit?.kind === "restrict") delete previous.edit.expiresAt;
      if (prior.approver !== person.owner || canonicalJson(previous) !== request) throw conflict("The operation ID has another recorded decision.");
      return { revision: prior.revision, ...(prior.grantId === undefined ? {} : { grantId: prior.grantId }) };
    }
    if (input.expectedRevision !== state.revision) throw conflict("The live rights revision changed; read it again before editing.");
    // Reserve room to close existing rows even after the history stops accepting new grants.
    if (state.receipts.length >= MAX_RECORDS && (edit.kind === "add" || edit.kind === "restrict" || (edit.kind === "decide" && edit.decision === "approve")))
      throw full("This lifecycle's live rights edit history is full.");
    const recordCut = captureChannelCut(authority, target, snapshot, edit);
    const grantId = applyEdit(authority.dir, snapshot, target, person, reviewer, edit);
    const revision = nextRevision(state);
    state.revision = revision;
    recordCut();
    state.receipts.push({ id: input.operationId, request, approver: person.owner, revision, at: now, ...(grantId === undefined ? {} : { grantId }) });
    writeLiveRightsLedger(authority.dir, state);
    return { revision, ...(grantId === undefined ? {} : { grantId }) };
  });
}

type EditOf<Kind extends Edit["kind"]> = Omit<Extract<LiveRightsEdit, { kind: Kind }>, "kind">;

export function grantLiveRights(authority: LiveRightsAuthority, target: LiveRightsTarget, person: LiveRightsPerson, input: EditOf<"add">): Promise<LiveRightsEditResult> {
  return editLiveRights(authority, target, person, { ...input, kind: "add" });
}

export function narrowLiveRights(authority: LiveRightsAuthority, target: LiveRightsTarget, person: LiveRightsPerson, input: EditOf<"narrow">): Promise<LiveRightsEditResult> {
  return editLiveRights(authority, target, person, { ...input, kind: "narrow" });
}

export function revokeLiveRights(authority: LiveRightsAuthority, target: LiveRightsTarget, person: LiveRightsPerson, input: EditOf<"remove">): Promise<LiveRightsEditResult> {
  return editLiveRights(authority, target, person, { ...input, kind: "remove" });
}

type DecisionInput = Omit<Extract<LiveRightsEdit, { decision: "approve" }>, "kind"> | Omit<Extract<LiveRightsEdit, { decision: "deny" }>, "kind">;

export function decideLiveRights(authority: LiveRightsAuthority, target: LiveRightsTarget, person: LiveRightsPerson, input: DecisionInput): Promise<LiveRightsEditResult> {
  return editLiveRights(authority, target, person, { ...input, kind: "decide" });
}

/** A fresh per-call check on a trusted lifecycle route. */
async function decideLiveRight(authority: LiveRightsAuthority, target: LiveRightsTarget, right: LiveRight): Promise<LiveChannelDecision> {
  try {
    return await atLiveSnapshot(authority, target, snapshot => {
      if (right.kind === "channel" && snapshot.policy.mediatedChannels !== true) throw unsupported();
      const { state } = snapshot;
      const cutRevision = right.kind === "channel" ? state.cutRevisions?.[liveRightKey(right)] : undefined;
      // Grant revision does not order expiries: an earlier grant can expire after a later cut.
      const expiredGrants = right.kind === "channel" ? state.grants.filter(grant =>
        grant.effect === "grant" && grant.expiresAt <= snapshot.now && grantCovers(grant, right)).length : 0;
      return { decision: decideAtSnapshot(authority.dir, target, snapshot, right) ? "allowed" : "denied", revision: state.revision,
        ...(cutRevision === undefined ? {} : { cutRevision }), ...(expiredGrants ? { expiredGrants } : {}) };
    });
  } catch (error) {
    return { decision: error instanceof EpEnvelopeError && (error.code === "permission-denied" || error.code === "bad-request") ? "denied" : "unavailable" };
  }
}

/** Read both file and channel at one revision under the same ledger lock. */
export async function readLiveArtifactAccess(authority: LiveRightsAuthority, target: LiveRightsTarget, capability: "artifacts-read" | "artifacts",
  channel?: { name: string; action: LiveChannelRight["action"] }): Promise<LiveChannelDecision> {
  try {
    const file = normalizeLiveRights([{ kind: "capability", capability }])[0]!;
    const channelRight = channel && normalizeLiveRights([{ kind: "channel", channel: channel.name, action: channel.action }])[0]!;
    return await atLiveSnapshot(authority, target, snapshot => {
      if (channelRight && snapshot.policy.mediatedChannels !== true) throw unsupported();
      const allows = (right: LiveRight) => decideAtSnapshot(authority.dir, target, snapshot, right);
      return { decision: allows(file) && (!channelRight || allows(channelRight)) ? "allowed" : "denied", revision: snapshot.state.revision };
    });
  } catch (error) {
    return { decision: error instanceof EpEnvelopeError && (error.code === "permission-denied" || error.code === "bad-request") ? "denied" : "unavailable" };
  }
}

export function readLiveChannel(authority: LiveRightsAuthority, target: LiveRightsTarget, action: LiveChannelRight["action"], channel: string): Promise<LiveChannelDecision> {
  try { return decideLiveRight(authority, target, normalizeLiveRights([{ kind: "channel", action, channel }])[0]!); }
  catch { return Promise.resolve({ decision: "denied" }); }
}

/** Which of `channels` the lifecycle may read at this moment, by the ledger that `read` reads under the grant lock its caller holds. */
export type LiveChannelReads = (read: ManagedGrantTransaction["read"], channels: readonly string[]) => string[];

/** Observe the channel policy once, for a check that has to decide in the same turn as its caller's own ledger check. */
export async function observeLiveChannelReads(authority: LiveRightsAuthority, target: LiveRightsTarget): Promise<LiveChannelReads> {
  const policy = await observePolicy(authority, target);
  if (policy.mediatedChannels !== true) throw unsupported();
  return (read, channels) => {
    const snapshot = snapshotOf(authority.dir, target, policy, read);
    return channels.filter(channel => {
      let right: LiveRight;
      try { right = normalizeLiveRights([{ kind: "channel", action: "read", channel }])[0]!; } catch { return false; }
      return decideAtSnapshot(authority.dir, target, snapshot, right);
    });
  };
}

/** Use only for an already attributed request with broker and handler authorization intact. */
export function readLiveCapability(authority: LiveRightsAuthority, target: LiveRightsTarget, capability: LiveCapability): Promise<LiveChannelDecision> {
  try { return decideLiveRight(authority, target, normalizeLiveRights([{ kind: "capability", capability }])[0]!); }
  catch { return Promise.resolve({ decision: "denied" }); }
}

export interface LiveRightsView {
  revision: number;
  scope: string[];
  allowSubscribe: string[];
  allowPublish: string[];
  grants: { id: string; rights: LiveRight[]; expiresAt: number }[];
  restrictions: { id: string; rights: LiveRight[] }[];
  mediatedChannels: boolean;
}

function currentRestrictions(state: LiveRightsLedger): LiveRightsView["restrictions"] {
  return state.grants.filter(grant => grant.effect === "restriction" && grant.rights.length > 0)
    .map(({ id, rights }) => ({ id, rights }));
}

type ChannelLists = Pick<LiveRightsView, "allowSubscribe" | "allowPublish">;

function liveView(dir: string, target: LiveRightsTarget, { state, row, read, policy, now }: Snapshot, channels: ChannelLists = row.base): LiveRightsView {
  const restrictions = currentRestrictions(state);
  const restricted = restrictions.flatMap(({ rights }) => rights);
  const isRestricted = (right: LiveRight) => grantCovers({ rights: restricted }, right);
  const grants = state.grants.filter(grant => grant.effect === "grant").flatMap(grant => {
    const rights = liveGrantRights(dir, read, target, row, policy, grant, now)
      .filter(right => (right.kind !== "channel" || policy.mediatedChannels === true) && !isRestricted(right));
    return rights.length ? [{ id: grant.id, rights, expiresAt: grant.expiresAt }] : [];
  });
  const effective = grants.flatMap(grant => grant.rights);
  const lists = (action: LiveChannelRight["action"]) => effective.flatMap(right => right.kind === "channel" && right.action === action ? [right.channel] : []);
  const shown = (action: LiveChannelRight["action"], base: string[]) => base.filter(channel => {
    if (channel.split(".").some(part => part === "*" || part === ">")) return true;
    const right: LiveRight = { kind: "channel", action, channel };
    return !isRestricted(right) && (policy.mediatedChannels === true ? withinBaseCeiling(dir, read, target, row, policy, right, now) :
      livePolicyPermits(policy, target, row.startChain, right, "recipient"));
  });
  const scope = row.base.scope.filter(capability => !isRestricted({ kind: "capability", capability: capability as LiveCapability }));
  scope.push(...effective.flatMap(right => right.kind === "capability" ? [right.capability] : []));
  return { revision: state.revision, scope: [...new Set(scope)], grants, restrictions, mediatedChannels: policy.mediatedChannels === true,
    allowSubscribe: [...new Set([...shown("read", channels.allowSubscribe), ...lists("read")])],
    allowPublish: [...new Set([...shown("post", channels.allowPublish), ...lists("post")])] };
}

/** Narrow a fresh native grant snapshot without projecting any live increment into issued authority. */
export function readLiveRightsRestrictions(authority: LiveRightsAuthority, target: LiveRightsTarget): Promise<{
  revision: number; restrictions: LiveRightsView["restrictions"];
}> {
  return atLiveSnapshot(authority, target, ({ state }) => ({ revision: state.revision, restrictions: currentRestrictions(state) }));
}

function ownStandingChannels(dir: string, target: LiveRightsTarget, { row, read, policy }: Snapshot): ChannelLists {
  if (!row.managed) return row.base;
  try {
    // A channel family containing a cut cannot be handed on as a whole.
    return narrowedStandingGrant(row.managed, inheritedRestrictions(dir, target.space, row.managed, read), policy.pluginChannelsEnabled);
  } catch {
    // Keep own request status readable when the starter chain cannot establish channel authority.
    return { allowSubscribe: [], allowPublish: [] };
  }
}

/** Safe projection for the authenticated lifecycle, including only that lifecycle's ask states. */
export function readLiveRights(authority: LiveRightsAuthority, target: LiveRightsTarget): Promise<LiveRightsView & { ownAsks: LiveRightsAskStatus[] }> {
  return atLiveSnapshot(authority, target, snapshot => ({ ...liveView(authority.dir, target, snapshot, ownStandingChannels(authority.dir, target, snapshot)),
    ownAsks: snapshot.state.asks.map(ask => askStatus(ask, snapshot.now)) }));
}

export function reviewLiveRights(authority: LiveRightsAuthority, target: LiveRightsTarget, person: LiveRightsPerson): Promise<LiveRightsView & {
  pending: (LiveRightsAskStatus & { requested: LiveRight[]; approvable: LiveRight[]; reason?: string })[];
}> {
  return atLiveSnapshot(authority, target, snapshot => {
    const { state, policy, read, now } = snapshot;
    const { mayGive, mayTake } = liveReviewer(read, target, person, policy);
    const pending = state.asks.flatMap(ask => {
      const status = askStatus(ask, now);
      if (status.state !== "pending") return [];
      const requested = ask.requested.filter(mayTake);
      if (!requested.length) return [];
      const approvable = ask.requested.filter(mayGive);
      return [{ ...status, requested, approvable, ...(requested.length === ask.requested.length && ask.reason !== undefined ? { reason: ask.reason } : {}) }];
    });
    const view = liveView(authority.dir, target, snapshot);
    const rows = <T extends { rights: LiveRight[] }>(items: T[]) => items.flatMap(item => {
      const rights = item.rights.filter(mayTake);
      return rights.length ? [{ ...item, rights }] : [];
    });
    // Review includes unexpired additions that can still be removed, even if they are ineffective now.
    const additions = state.grants.flatMap(grant => grant.effect === "grant" && grant.expiresAt > now && grant.rights.length > 0
      ? [{ id: grant.id, rights: grant.rights, expiresAt: grant.expiresAt }] : []);
    return { ...view, pending, grants: rows(additions), restrictions: rows(view.restrictions),
      allowSubscribe: view.allowSubscribe.filter(channel => mayTake({ kind: "channel", action: "read", channel })),
      allowPublish: view.allowPublish.filter(channel => mayTake({ kind: "channel", action: "post", channel })),
      scope: view.scope.filter(capability => mayTake({ kind: "capability", capability: capability as LiveCapability })) };
  });
}
