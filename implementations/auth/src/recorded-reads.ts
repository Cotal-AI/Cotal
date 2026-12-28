import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Kvm } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  aclBucket, assertAuthorityStreamShape, assertLifecycleToken, assertValidChannel, canonicalJson, classifyChannel, epAuthBucket, isAccountNkey, isUserNkey,
  lifecycleSubjectKey, observeBrokerConnectionIdentity, patternInAllow, presenceBucket, readPluginChannelSpaceState, recordsBucket,
} from "@cotal-ai/core";
import { chatConnectChecks, projectChatAcl } from "./chat-session-authority.js";
import { CHAT_PARENT_ACTOR } from "./chat-parent-pin.js";
import { chatSessionAliasPresent, readChatSessionRow } from "./chat-session-row.js";
import { registryLinkReader } from "./agent-link-reader.js";
import { authorizeNativeCredential, openConnectReader } from "./connect-reader.js";
import { assertGrantRowAsRead, assertWithinSpawnerGrant, findActorUnified, readCurrentActorGrant, type ActorKind, type ActorRow } from "./ledger.js";
import { observeGate, openLifecycleRegistry, readLifecycleHeadForOperation, readUidReservation, registryStores } from "./lifecycle-registry.js";
import { aclStreamStamp, readRecordedPage, readStoredAcl, type RecordedCandidate } from "./recorded-reads-source.js";

export interface CheckRecordedReadsOptions {
  /** The trusted local provider state directory for this account and space. */
  dir: string;
  space: string;
  nc: NatsConnection;
  accountPublicKey: string;
  userPublicKey: string;
  lifecycleUid?: string;
  after?: string;
  limit: number;
}

type ReadKind = ActorKind | "chat-session" | "manager" | "unknown";
type Decision = { status: "covered" | "retired" | "unknown"; reason: string }
  | { status: "not-covered"; reason: string; outsideGrant: string[] };
export type RecordedReadResult = {
  account: string; owner: string; actor: string; lifecycleUid: string; kind: ReadKind;
} & Decision;

export interface RecordedReadsPage {
  status: "observed" | "unknown";
  rows: RecordedReadResult[];
  /** Resume after this key when present. A cursor is a position, not a snapshot across pages. */
  after?: string;
  reason?: string;
}

export type ReadChatRightsOptions = Pick<CheckRecordedReadsOptions, "dir" | "space" | "nc" | "accountPublicKey" | "userPublicKey"> & {
  owner: string;
  actor: string;
  lifecycleUid: string;
  /** The live broker ACL already read for this exact lifecycle, in broker order. */
  observedRead: readonly string[];
};

type RightPresence = "yes" | "no" | "unknown";
export interface ChatRightsObservation {
  capability: RightPresence;
  readableChannel: RightPresence;
  covered: RightPresence;
}

const unknown = (reason: string): Decision => ({ status: "unknown", reason });
const retired: Decision = { status: "retired", reason: "retirement-recorded" };
const unreadable = { status: "unknown", reason: "authority-unreadable" } as const;

function readList(value: unknown, enabled: boolean): string[] {
  if (!Array.isArray(value) || !value.every(entry => typeof entry === "string" && assertValidChannel(entry)))
    throw new Error("invalid channel list");
  if (enabled) value.forEach(classifyChannel);
  return value;
}

function compareLists(recorded: string[], enabled: boolean, grants: string[][]): Decision {
  const outsideGrant = recorded.filter(entry => grants.some(grant => !patternInAllow(grant, entry, enabled)));
  return outsideGrant.length ? { status: "not-covered", reason: "recorded-read-exceeds-current-grant", outsideGrant }
    : { status: "covered", reason: "current-grant-covers-recorded-reads" };
}

async function openObservation(options: CheckRecordedReadsOptions) {
  const { dir, nc, space } = options;
  const [registry, reader, presence] = await Promise.all([
    openLifecycleRegistry(nc, space), openConnectReader(nc, space), new Kvm(nc).open(presenceBucket(space)),
  ]);
  const { jsm } = registryStores(registry);
  const chat = chatConnectChecks({ dir, space, registry, now: Date.now });
  return { registry, reader, jsm, chat, presence, links: registryLinkReader(registry), options };
}

type Observation = Awaited<ReturnType<typeof openObservation>>;
type LifecycleObservation = Pick<Observation, "registry" | "reader" | "chat">;
type Evidence = unknown[];

async function readLifecycleProof(ctx: Pick<LifecycleObservation, "registry">, row: RecordedCandidate, evidence: Evidence) {
  const { owner, actor, lifecycleUid } = row;
  const [reservation, head, gate] = await Promise.all([
    readUidReservation(ctx.registry, lifecycleUid), readLifecycleHeadForOperation(ctx.registry, owner, actor), observeGate(ctx.registry, lifecycleUid),
  ]);
  evidence.push(reservation, head, gate);
  const bound = reservation?.owner === owner && reservation.actor === actor;
  const current = head?.mapping.lifecycleUid === lifecycleUid ? head.mapping : undefined;
  const terminal = gate?.row.state === "retired" && gate.row.op.kind === "retirement" &&
    (current?.state === "retired" || (head !== undefined && current === undefined));
  return { bound, head, gate, current, terminal };
}

async function currentLifecycle(ctx: Pick<LifecycleObservation, "registry" | "reader">, row: RecordedCandidate, evidence: Evidence): Promise<Decision | undefined> {
  const { owner, actor, lifecycleUid } = row;
  const { bound, head, gate, current, terminal } = await readLifecycleProof(ctx, row, evidence);
  if (!bound) return unknown("lifecycle-not-bound");
  if (terminal) return retired;
  if (!head || current?.state !== "active" || gate?.row.state !== "open" || !current.currentCredentialId)
    return unknown("lifecycle-not-current");
  const credid = current.currentCredentialId;
  const credential = await authorizeNativeCredential(ctx.reader, { owner, actor, uid: lifecycleUid, credid }, Date.now, true);
  evidence.push(credential);
  if (head.revision !== credential.headRevision) return unknown("lifecycle-head-changed");
}

async function confirmChatRetirement(ctx: Pick<LifecycleObservation, "registry" | "chat">, identity: RecordedCandidate,
  row: { holderHash: string; expiresAt: number }, evidence: Evidence): Promise<Decision> {
  const { owner, actor, lifecycleUid } = identity;
  const [{ bound, terminal, head, gate }, holder] = await Promise.all([
    readLifecycleProof(ctx, identity, evidence), ctx.chat.store.readHolder(owner, row.holderHash),
  ]);
  evidence.push(holder);
  if (!bound) return unknown("lifecycle-not-bound");
  // An admission that never installed a head can still be permanently fenced by its activation gate.
  const neverActivated = head === undefined && gate?.row.state === "retired" &&
    gate.row.op.kind === "activation" && gate.row.generation === 0;
  if ((terminal || neverActivated) && holder?.value.state === "retired" && holder.value.actor === actor &&
      holder.value.lifecycleUid === lifecycleUid && holder.value.expiresAt === row.expiresAt) return retired;
  return unknown("chat-retirement-unverified");
}

async function observeChatRights(ctx: LifecycleObservation & { dir: string; space: string }, target: RecordedCandidate, observedRead: readonly string[]) {
  const { dir, space, registry, chat } = ctx;
  const { owner, actor, lifecycleUid } = target;
  findActorUnified(dir, owner, actor); // Refuse an alias also present in an actor-grant row space.
  const rec = readChatSessionRow(dir, owner, actor);
  if (!rec || rec.row.lifecycleUid !== lifecycleUid || rec.row.state === "pending") return;
  const { jsm } = registryStores(registry);
  const [acl, route] = await Promise.all([readStoredAcl(jsm, space, target.key), readPluginChannelSpaceState(jsm, space)]);
  const enabled = route.state.enabled;
  const live = acl && !acl.marker ? readList(acl.value.allowSubscribe, enabled) : [];
  if (!isDeepStrictEqual(observedRead, live)) return;
  const evidence: Evidence = [rec];
  evidence.push(acl, route);
  if (rec.row.state === "retired") {
    const retirement = await confirmChatRetirement(ctx, target, rec.row, evidence);
    const result: ChatRightsObservation = { capability: "no", readableChannel: "no", covered: live.length ? "no" : "yes" };
    if (retirement.status === "retired") return { result, evidence, expiresAt: undefined };
    return;
  }
  if (rec.form !== "row" || rec.row.expiresAt <= Date.now() || await currentLifecycle(ctx, target, evidence)) return;
  if (!acl || acl.marker) return;
  const session = await chat.observeReads(owner, actor, lifecycleUid, true);
  if (session.enabled !== enabled || !isDeepStrictEqual(rec.row, session.row)) return;
  const grant = projectChatAcl(session.row);
  const issued = readList(acl.value.issuedAllowSubscribe, enabled);
  if (!isDeepStrictEqual(issued, grant.allowSubscribe) || !isDeepStrictEqual(issued, session.index.value.ceiling.read)) return;
  evidence.push(session);
  const result: ChatRightsObservation = {
    capability: grant.scope.length ? "yes" : "no",
    readableChannel: issued.length ? "yes" : "no",
    covered: "no",
  };
  // The admission ceiling never grows. An entry outside it is wider regardless of the parent.
  if (live.every(entry => patternInAllow(issued, entry, enabled))) {
    const parent = await observeChatParent(ctx.reader, session, enabled, evidence);
    if (!parent.verified) return;
    // A parent row that changed ends the chat at its next exchange. Until then the chat is covered only
    // while everything it was ever issued is still inside the parent's current read grant.
    if (live.every(entry => patternInAllow(parent.read, entry, enabled)))
      result.covered = !session.pinProblem || issued.every(entry => patternInAllow(parent.read, entry, enabled)) ? "yes" : "unknown";
  }
  return { result, evidence, expiresAt: rec.row.expiresAt };
}

/** Observe whether one chat holds a capability and can read a channel. Posting is not reported.
 *  Active chat projection currently grants no capabilities. Expiry without settled retirement
 *  is unknown. A retired result reads back stock's barrier, which verified live eviction before
 *  committing retirement (or fenced an admission that never activated). This read does not
 *  independently inventory current connections and is not a fence for later operations.
 *  `dir` must be the embedding's trusted provider state directory for the named space/account;
 *  `nc` is its existing tenant reader connection, and the public user pin names that reader.
 *  For an active chat `readableChannel` uses its broker-issued list: narrowing delivery
 *  does not cut direct broker reads. `covered` compares the exact observed delivery list
 *  against the issued ceiling and today's stock read grant. It speaks about channels only:
 *  whether a chat also gets another owner's tool details is decided at sign-in and is not
 *  reported here. */
export async function readChatRights(options: ReadChatRightsOptions): Promise<ChatRightsObservation> {
  const { dir, space, nc, accountPublicKey, userPublicKey, owner, actor, lifecycleUid } = options;
  const unverified = { capability: "unknown", readableChannel: "unknown", covered: "unknown" } as const;
  const identity = () => observeBrokerConnectionIdentity(nc, { account: accountPublicKey, user: userPublicKey });
  try {
    if (!Array.isArray(options.observedRead) || options.observedRead.length > 1024) return unverified;
    const observedRead = [...readList(options.observedRead, false)];
    const start = await identity();
    if (start.state !== "matched") return unverified;
    const target = { owner, actor, lifecycleUid, key: lifecycleSubjectKey(owner, actor, lifecycleUid) };
    const [registry, reader] = await Promise.all([openLifecycleRegistry(nc, space), openConnectReader(nc, space)]);
    const { jsm } = registryStores(registry);
    const chat = chatConnectChecks({ dir, space, registry, now: Date.now });
    const context = { dir, space, registry, reader, chat };
    const stores = () => Promise.all([aclBucket(space), recordsBucket(space), epAuthBucket(space)].map(async bucket => {
      const info = await jsm.streams.info(`KV_${bucket}`);
      const { created, config } = info;
      if (bucket === aclBucket(space)) aclStreamStamp(bucket, info);
      else assertAuthorityStreamShape(config, bucket);
      return { created, config };
    }));
    const before = await stores();
    const first = await observeChatRights(context, target, observedRead);
    if (!first) return unverified;
    const second = await observeChatRights(context, target, observedRead);
    const after = await stores();
    const end = await identity();
    if (!second || end.state !== "matched" || end.serverId !== start.serverId ||
        !isDeepStrictEqual(before, after) || !isDeepStrictEqual(first, second) ||
        (second.expiresAt !== undefined && second.expiresAt <= Date.now())) return unverified;
    return second.result;
  } catch { return unverified; }
}

async function decideActor(ctx: Observation, local: ActorRow & { kind: ActorKind }, lifecycleUid: string,
  recorded: string[], live: string[], enabled: boolean, evidence: Evidence): Promise<Decision> {
  const { dir } = ctx.options;
  const { owner, actor, agentUid } = local;
  const parents: ActorRow[] = [];
  const links = { async linkedAgent(run: Parameters<typeof ctx.links.linkedAgent>[0]) {
    const link = await ctx.links.linkedAgent(run);
    evidence.push(link);
    return link;
  } };
  const grant = await readCurrentActorGrant(dir, links, { actor, lifecycleUid, agentUid }, owner, enabled, parent => parents.push(parent));
  // Stock managed-agent exchange still checks delegation; interactive grants have audit links only.
  if (!enabled && grant.kind === "managed-agent") assertWithinSpawnerGrant(dir, grant, "exchange", false, parent => parents.push(parent));
  for (const row of [grant, ...parents]) {
    assertGrantRowAsRead(row);
    if (enabled) [...row.allowSubscribe, ...row.allowPublish].forEach(classifyChannel);
  }
  evidence.push(grant, parents);
  if (local.kind !== grant.kind) return unknown("identity-mode-changed");
  return compareLists(recorded, enabled, [live, grant.allowSubscribe]);
}

async function observeChatParent(reader: Observation["reader"], session: Awaited<ReturnType<Observation["chat"]["observeReads"]>>,
  enabled: boolean, evidence: Evidence) {
  const { parent, head, pinProblem } = session;
  const credid = head?.mapping.currentCredentialId;
  if ((pinProblem && !pinProblem.sameParent) || !parent || !head || !credid)
    return { verified: false, reason: "chat-parent-unverified" } as const;
  assertGrantRowAsRead(parent);
  if (enabled) [...parent.allowSubscribe, ...parent.allowPublish].forEach(classifyChannel);
  const uid = session.row.parentPin.lifecycleUid;
  const credential = await authorizeNativeCredential(reader, { owner: session.row.owner, actor: CHAT_PARENT_ACTOR, uid, credid }, Date.now, true);
  evidence.push(credential);
  if (head.revision !== credential.headRevision) return { verified: false, reason: "chat-parent-head-changed" } as const;
  return { verified: true, read: parent.allowSubscribe } as const;
}

async function decideChat(ctx: Observation, identity: RecordedCandidate, recorded: string[], live: string[], enabled: boolean, evidence: Evidence): Promise<Decision> {
  const { owner, actor, lifecycleUid } = identity;
  const session = await ctx.chat.observeReads(owner, actor, lifecycleUid, true);
  evidence.push(session);
  if (session.enabled !== enabled) return unknown("channel-mode-changed");
  if ((session.pinProblem && !session.pinProblem.sameParent) || !session.parent || !session.head?.mapping.currentCredentialId)
    return unknown("chat-parent-unverified");
  if (JSON.stringify(recorded) !== JSON.stringify(session.index.value.ceiling.read))
    return unknown("recorded-reads-conflict-with-chat-issuance");
  const parent = await observeChatParent(ctx.reader, session, enabled, evidence);
  if (!parent.verified) return unknown(parent.reason);
  if (session.pinProblem && recorded.every(entry => patternInAllow(parent.read, entry, enabled)))
    return unknown("chat-parent-pin-changed");
  return compareLists(recorded, enabled, [live, parent.read]);
}

async function decide(ctx: Observation, identity: RecordedCandidate, evidence: Evidence): Promise<{ kind: ReadKind; decision: Decision }> {
  const { dir, space } = ctx.options;
  const { owner, actor, lifecycleUid, key } = identity;
  if (identity.conflictingMode) return { kind: "unknown", decision: unknown("identity-mode-unverified") };
  if (identity.manager) return { kind: "manager", decision: unknown("manager-first-read-record-unverified") };
  const isChat = chatSessionAliasPresent(dir, owner, actor);
  let kind: ReadKind = isChat ? "chat-session" : "unknown";
  const finish = (decision: Decision) => ({ kind, decision });
  try {
    const local = findActorUnified(dir, owner, actor);
    if (!isChat && local?.lifecycleUid === lifecycleUid) kind = local.kind;
    if (isChat) {
      const rec = readChatSessionRow(dir, owner, actor);
      evidence.push(rec);
      if (rec?.row.lifecycleUid !== lifecycleUid) return finish(unknown("chat-lifecycle-not-current"));
      if (rec.row.state === "retired") return finish(await confirmChatRetirement(ctx, identity, rec.row, evidence));
      if (rec.row.expiresAt <= Date.now()) return finish(unknown("chat-session-expired"));
    }
    const lifecycle = await currentLifecycle(ctx, identity, evidence);
    if (lifecycle) return finish(isChat && lifecycle.status === "retired" ? unknown("chat-retirement-unverified") : lifecycle);
    const [acl, route] = await Promise.all([readStoredAcl(ctx.jsm, space, key), readPluginChannelSpaceState(ctx.jsm, space)]);
    evidence.push(acl, route);
    if (!acl || acl.marker) return finish(unknown("recorded-reads-missing"));
    if (acl.value?.issuedAllowSubscribe === undefined) return finish(unknown("issued-read-list-missing"));
    const enabled = route.state.enabled;
    const recorded = readList(acl.value.issuedAllowSubscribe, enabled);
    const live = readList(acl.value.allowSubscribe, enabled);
    if (live.some(entry => !patternInAllow(recorded, entry, enabled)))
      return finish(unknown("live-reads-conflict-with-issued-list"));
    if (isChat) return finish(await decideChat(ctx, identity, recorded, live, enabled, evidence));
    if (!local || local.lifecycleUid !== lifecycleUid) return finish(unknown("actor-grant-not-current"));
    return finish(await decideActor(ctx, local, lifecycleUid, recorded, live, enabled, evidence));
  } catch { return finish(unreadable); }
}

async function inspect(ctx: Observation, candidate: RecordedCandidate) {
  const { owner, actor, lifecycleUid } = candidate;
  const evidence: Evidence = [];
  const result = await decide(ctx, candidate, evidence).catch(() => ({ kind: "unknown" as const, decision: unreadable }));
  const row: RecordedReadResult = { account: ctx.options.accountPublicKey, owner, actor, lifecycleUid, kind: result.kind, ...result.decision };
  const fingerprint = createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify({ row, evidence })))).digest("hex");
  return { row, fingerprint };
}

/** Local, read-only comparison. An observed page is not a liveness or authorization fence. */
export async function checkRecordedReads(options: CheckRecordedReadsOptions): Promise<RecordedReadsPage> {
  const { nc, space, accountPublicKey, userPublicKey, limit, after, lifecycleUid } = options;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("limit must be an integer from 1 through 100");
  if (after !== undefined && (!/^[A-Za-z0-9_.-]+$/.test(after) || after.length > 256)) throw new TypeError("invalid recorded-read cursor");
  if (lifecycleUid !== undefined) assertLifecycleToken(lifecycleUid);
  const pageUnknown = (reason: string, rows: RecordedReadResult[] = []): RecordedReadsPage => ({ status: "unknown", reason, rows });
  const identity = () => observeBrokerConnectionIdentity(nc, { account: accountPublicKey, user: userPublicKey });
  try {
    if (!isAccountNkey(accountPublicKey) || !isUserNkey(userPublicKey)) return pageUnknown("account-unverified");
    const start = await identity();
    if (start.state !== "matched") return pageUnknown("account-unverified");
    const ctx = await openObservation(options);
    const stores = async () => Promise.all([recordsBucket(space), epAuthBucket(space)].map(async bucket => {
      const { created, config } = await ctx.jsm.streams.info(`KV_${bucket}`);
      return { created, config };
    }));
    const initialStores = await stores();
    const first = await readRecordedPage(ctx.jsm, ctx.presence, options);
    const initial = await Promise.all(first.rows.map(row => inspect(ctx, row)));
    const second = await readRecordedPage(ctx.jsm, ctx.presence, options);
    const final = await Promise.all(second.rows.map(row => inspect(ctx, row)));
    const bucket = aclBucket(space);
    const [aclInfo, finalStores] = await Promise.all([ctx.jsm.streams.info(`KV_${bucket}`), stores()]);
    const end = await identity();
    if (end.state !== "matched" || end.serverId !== start.serverId) return pageUnknown("account-unverified");
    if (first.stamp !== second.stamp || second.stamp !== aclStreamStamp(bucket, aclInfo) || first.more !== second.more ||
        JSON.stringify(initialStores) !== JSON.stringify(finalStores) ||
        JSON.stringify(initial.map(r => r.fingerprint)) !== JSON.stringify(final.map(r => r.fingerprint))) {
      return pageUnknown("page-changed", initial.map(({ row: { owner, actor, lifecycleUid, kind, account } }) =>
        ({ owner, actor, lifecycleUid, kind, account, status: "unknown", reason: "page-changed" })));
    }
    return { status: "observed", rows: final.map(entry => entry.row), ...(second.more && second.rows.length ? { after: second.rows.at(-1)!.key } : {}) };
  } catch { return pageUnknown("page-unreadable"); }
}
