import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { connect } from "@nats-io/transport-node";
import { DiscardPolicy, RetentionPolicy, StorageType, jetstream, jetstreamManager, type JetStreamClient, type JetStreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { encodeUser } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { credsFromJwt, newIdentity, standaloneConnectOpts } from "@cotal-ai/core";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { continueOriginalChannelTagEntry, enterChannelTagWrite, type EntryAuthority, type EntryResult, type Requester } from "../src/channel-tag-entry.js";
import type { ChannelTagDecisionEvidence } from "../src/channel-tag-gates.js";
import type { PinnedChannelTagSpace } from "../src/channel-tag-policy.js";
import { openChannelTagEntryStore, type AbandonedAppend, type ChannelTagAppendResult, type RegistrationHead, type RegistrationSnapshot } from "../src/channel-tag-store.js";
import { tagAppendHeaders } from "../src/tag-store-broker.js";
import { transitionHeader } from "../src/channel-tag-log-records.js";
import { RequestFixtureAuthority } from "./_channel-tag-log-proof.js";

export const person = { kind: "person", id: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa" } as const;
export const agent = { kind: "agent", lifecycle: "a".repeat(26) } as const;
export const memberKey = JSON.stringify(person.id);
export const agentLink = { member: person.id, id: `ag_${"a".repeat(26)}`, link: "link-1" };
export const operationId = "00000000-03e8-7000-8000-000000000001";
export const revision = "900719925474093";
export const previousRevision = String(BigInt(revision) - 1n);
export const nextRevision = String(BigInt(revision) + 1n);
const existing = { v: 1, object: { kind: "channel", id: "build" }, tag: "team:ops", writerOwner: person.id, addedBy: person, addedAt: 850 };
export const policy = {
  v: 1, revision,
  assignments: [{ object: existing.object, tag: existing.tag, owner: person.id, record: JSON.stringify(existing, null, 2) }],
  rules: [{ id: "01", record: JSON.stringify({ v: 1, incarnation: "rule-01", action: "read", side: "subject",
    reach: "all-eligible", target: "build", tags: ["team:eng"], except: [], trustedOwners: [person.id] }) }],
  directGrants: [], baselineGrants: [], membershipGrants: [], managementGrants: [], modes: ['{"v":1,"userAuthenticated":true,"hiding":false}'],
  schedules: [],
};
export const silent = { kind: "silent" } as const;
const errors = {
  A: ["failed-precondition", "policy change did not commit"],
  C: ["conflict", "policy operation ID bound to different input"],
  F: ["not-found", "policy target not found"],
  K: ["failed-precondition", "write class unsupported for this caller; nothing stored"],
  Q: ["resource-exhausted", "channel tag assignment limit reached; nothing stored"],
  R: ["permission-denied", "a rule you cannot see uses this tag; ask a space owner; nothing stored"],
  S: ["conflict", "policy write precondition changed; nothing stored"],
  D: ["permission-denied", "operation result not available"],
  P: ["permission-denied", "write not authorized; nothing stored"],
  T: ["expired", "policy operation ID expired"],
  U: ["unavailable", "operation result not available"],
  V: ["unavailable", "policy operation service unavailable"],
  Zs: ["failed-precondition", "signed credential does not fit; nothing stored"],
  Zt: ["failed-precondition", "credential transport does not fit; nothing stored"],
};
const clauses: Partial<Record<keyof typeof errors | "W", string>> = { D: "15.2", P: "15.2", K: "15.2", S: "15.2", R: "15.2", Q: "15.1", Zs: "15.4", Zt: "15.4", W: "15.5" };
export const refusedDetail = (clause: string) => ({ kind: "ai.cotal.access.refused", clause });
const literalClauses: Record<string, string> = { D: "15.2", P: "15.2", K: "15.2", S: "15.2", R: "15.2", Q: "15.1", Zs: "15.4", Zt: "15.4", W: "15.5" };
export function assertRefusedClause(application: unknown, reason: string) {
  const want = literalClauses[reason];
  if (want === undefined) return;
  const error = (application as { reply?: { error?: { details?: unknown[] } } }).reply?.error;
  if (error === undefined) return;
  assert.deepEqual(error.details?.[0], { kind: "ai.cotal.access.refused", clause: want }, `refusal ${reason} names subsection ${want}`);
}

export function reply(id: string, reason: keyof typeof errors | "W", windowEnd?: number) {
  const [code, message] = reason === "W"
    ? ["failed-precondition", `reissue budget, rate or share check failed; nothing stored; member write budget window ends at ${windowEnd}`]
    : errors[reason];
  const clause = clauses[reason];
  return { kind: "reply", reply: { v: 1, id, ok: false, error: { code, message, outcome: "not-executed",
    ...(clause === undefined ? {} : { details: [refusedDetail(clause)] }) } } };
}

// STAND-IN: the fixture is the sole time, policy, admission and owner-order authority.
function orderedFixtureAuthority() {
  let tail = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const task = tail.then(run);
    tail = task.then(() => undefined, () => undefined);
    return task;
  };
}

export async function openConnection(broker: Pick<HostedAuthFixture, "servers">, account: Pick<HostedAuthAccount, "accountPublicKey"> & {
  auth: { account: Pick<HostedAuthAccount["auth"]["account"], "signingSeed"> };
}) {
  const identity = newIdentity();
  const jwt = await encodeUser("tag-decision-fixture", fromPublic(identity.id), fromPublic(account.accountPublicKey), {}, {
    signer: fromSeed(new TextEncoder().encode(account.auth.account.signingSeed)),
  });
  const creds = credsFromJwt(jwt, identity);
  return { nc: await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false }), user: identity.id };
}

export type FixtureHead = RegistrationHead & { policyVersion: number; policy: unknown; incarnation: string };
async function seedFixtureHead(manager: JetStreamManager, js: JetStreamClient, space: string, stream: string, subject: string, incarnation: string,
  connection: Parameters<NonNullable<typeof policyModule>["provisionChannelTagPolicyStore"]>[0], seed?: Seed,
) {
  const head: FixtureHead = { v: 1, policyVersion: 1, incarnation, space, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: seed?.capacity ?? 8,
    members: { [memberKey]: "interval-1" }, agents: { [agent.lifecycle]: agentLink }, registrations: {}, fence: 0, policy: { ...policy, ...seed?.policy },
  };
  if (policyModule) return { created: await policyModule.provisionChannelTagPolicyStore(connection, head, limitsFor(seed), auditLimitFor(seed)) };
  const info = await manager.streams.add({ name: stream, subjects: [subject], storage: StorageType.File,
    retention: RetentionPolicy.Limits, discard: DiscardPolicy.New, max_msgs_per_subject: 16,
    max_msg_size: seed?.maxHeadBytes ?? 512 * 1024, deny_delete: true, deny_purge: true,
    metadata: { cotal_tag_incarnation: incarnation },
  });
  await js.publish(subject, JSON.stringify(head), { msgID: `${incarnation}:${randomUUID()}`, expect: { streamName: stream, lastSubjectSequence: 0 } });
  return info;
}

// Only the red run uses E1 as the baseline. Its observed cut and snapshot, not an import error, are compared.
const pinnedModulePath = "../src/channel-tag-policy.js";
const decisionModulePath = "../src/channel-tag-decision.js";
export const [policyModule, decisionModule] = process.env.COTAL_TAG_G1_E1_BASELINE === "1" ? [undefined, undefined] :
  await Promise.all([import(pinnedModulePath) as Promise<typeof import("../src/channel-tag-policy.js")>,
    import(decisionModulePath) as Promise<typeof import("../src/channel-tag-decision.js")>]);

type Visibility = ReturnType<EntryAuthority["project"]>;
type Base = ReturnType<ChannelTagDecisionEvidence["baseSupport"]>;
type PolicySeed = Partial<{ revision: string | null; assignments: unknown; rules: unknown; directGrants: string[];
  schedules: string[]; liveChannel: "never-used" | "deleted" }>;
const defaultBase: Base = { userAuthenticated: true, hidingOff: true, ordinaryChannel: true, ownerKeys: true, ruleSemantics: true,
  atomicDecisionAudit: true, recovery: true, boundReply: true, prohibited: "none" };
// STAND-IN: per-cut policy, historical identity, delegation and C10 authority facts.
export const defaultEvidence: ChannelTagDecisionEvidence = {
  formTags: () => ({ persona: true, global: true, generation: "form-1" }),
  firstFormGeneration: () => null,
  projectTarget: () => ({ visibility: "visible", ceiling: "cap-2" }),
  effectiveTags: () => true,
  assignmentInventory: () => true,
  historicalOwner: () => true,
  retirement: () => false,
  ruleInventory: () => true,
  delegationFacts: () => ({ recordedSideAuthority: true, entireReachAuthority: true, eligibleFutureReachAuthority: true }),
  readRule: () => true,
  decisionVisibility: () => "visible",
  reportScope: () => ({ registration: true, decision: true, current: true }),
  baseSupport: () => defaultBase,
};
type Seed = { policy?: PolicySeed; capacity?: number; maxHeadBytes?: number; maxRetainedMessages?: number; maxRetainedBytes?: number;
  evidence?: Partial<ChannelTagDecisionEvidence>; base?: Partial<Base>; privateSave?: true; duplicateWindow?: number; maxAuditBytes?: number };
export const auditLimitFor = (seed?: Seed) => seed?.maxAuditBytes ?? 48 * 1024 * 1024;
export async function fixtureAudit(manager: JetStreamManager, account: string, space: string, incarnation: string) {
  // Worked out here and not with the product's own functions, so that a cell can compare against it.
  const info = await manager.streams.info(`KV_cotal_tag_audit_${space}`), [seconds, fraction = ""] = info.created.slice(0, -1).split(".");
  const created = `${seconds}.${fraction.padEnd(9, "0")}Z`;
  return { created, last: 0, digest: createHash("sha256").update(JSON.stringify([account, space, incarnation, created])).digest("hex") };
}
export function limitsFor(seed?: Seed) {
  return { maxMessages: seed?.maxRetainedMessages ?? 64, maxBytes: seed?.maxRetainedBytes ?? 48 * 1024 * 1024,
    maxMessageSize: seed?.maxHeadBytes ?? 512 * 1024, duplicateWindow: seed?.duplicateWindow };
}

export function oneEndRetainedBytes(space: string, previous: number, maxHeadBytes: number): number {
  return previous + maxHeadBytes + Buffer.byteLength(`$KV.cotal_tag_operations_${space}.entry.v1`) + 34;
}

export async function fixture(broker: HostedAuthFixture, account: HostedAuthAccount, seed?: Seed) {
  const writer = await openConnection(broker, account);
  const inspector = await openConnection(broker, account);
  const manager = await jetstreamManager(inspector.nc);
  const bucket = `cotal_tag_operations_${account.space}`;
  const stream = `KV_${bucket}`, subject = `$KV.${bucket}.entry.v1`;
  const auditStream = `KV_cotal_tag_audit_${account.space}`;
  const incarnation = randomUUID();
  const js = jetstream(inspector.nc);
  const kv = await new Kvm(writer.nc).open(bucket);
  const placementAuthority = new RequestFixtureAuthority(limitsFor(seed));
  const proofs = { authority: placementAuthority, witness: placementAuthority.witness };
  const placement = { account: account.accountPublicKey, space: account.space, incarnation, proofs };
  const { created } = await seedFixtureHead(manager, js, account.space, stream, subject, incarnation, { ...placement, ...writer }, seed);
  const ordered = orderedFixtureAuthority();
  const owner = "fixture-owner";
  let minimum = 1, history = true, safe: Requester | null = null, releases = 0, selectionOwner: string | null = owner;
  const projections: string[] = [], relinquished: string[] = [];
  const abandoned: AbandonedAppend[] = [];
  let visibility: Visibility = "visible", beforeRelease: (() => void | Promise<void>) | undefined;
  let terminalSends = 0, dropAck: boolean | undefined;
  const evidence = {
    ...defaultEvidence, baseSupport: () => ({ ...defaultBase, ...seed?.base }), ...seed?.evidence,
  };
  const gate6 = evidence.gate6;
  // STAND-IN: the independent source of the prerequisite generations that native acceptance compares.
  if (gate6) placementAuthority.generations = () => gate6.generations(undefined as never);
  // STAND-IN: non-rollback witness belongs to this fixture and is shared by separately opened connections.
  const historyProved = ({ revision }: RegistrationSnapshot) => history && revision >= minimum;
  const openOptions = { ...placement, created, historyProved,
    withExclusiveSelection: <T>(run: (currentOwner: () => string | null) => Promise<T>) => ordered(() => run(() => selectionOwner)),
    decisionEvidence: evidence, privateSave: seed?.privateSave,
  };
  const pinnedStore = await policyModule?.openChannelTagPolicyStore({ ...openOptions, ...writer });
  const authority: EntryAuthority = {
    store: pinnedStore ?? openChannelTagEntryStore({ manager, kv, bucket, space: account.space, created, historyProved }),
    owner, registrationCeiling: () => "cap-1",
    project: (channel, ceiling, cut) => { projections.push(`${cut}:${channel}:${ceiling}`); return visibility; },
    relinquish: (ticket) => { relinquished.push(ticket.attempt); abandoned.push(ticket); placementAuthority.forgetOwner(owner); },
    atHandoff: async (requester, release) => {
      releases++;
      const before = beforeRelease;
      beforeRelease = undefined;
      await before?.();
      return release(safe === requester);
    },
  };
  const read = async () => {
    const message = await manager.streams.getMessage(stream, { last_by_subj: subject });
    assert(message && !message.header?.get("KV-Operation"), "inspect the real ordered head");
    const body = message.json<FixtureHead | { head: FixtureHead }>();
    return { position: message.seq, head: "head" in body ? body.head : body };
  };
  const editHere = async (edit: (head: FixtureHead, position: number) => FixtureHead) => {
    const { head, position } = await read();
    const next = edit(head, position), encoded = JSON.stringify(next), id = `${incarnation}:${randomUUID()}`;
    const previous = await manager.streams.getMessage(stream, { seq: position });
    const headers = tagAppendHeaders(stream, id, position, previous?.header?.get("Nats-Msg-Id"));
    headers.set(transitionHeader, `external:${placementAuthority.read()!.epoch}`);
    placementAuthority.witness.noteExternal(id, position + 1, encoded);
    minimum = (await js.publish(subject, encoded, { headers, retries: 1 })).seq;
    placementAuthority.setTime(next.now);
    if (pinnedStore && next.policyVersion === 1) {
      await pinnedStore.read().catch((cause: unknown) => {
        if (!(cause instanceof Error) || !cause.message.includes("rolled back")) throw cause;
      });
    }
  };
  const editFixtureHead = (edit: Parameters<typeof editHere>[0]) => ordered(() => editHere(edit));
  const editPolicyHere = (patch: PolicySeed) => editHere((head) => ({ ...head, policy: { ...head.policy as typeof policy, ...patch } }));
  const append = authority.store.append;
  authority.store.append = async (snapshot, head): Promise<ChannelTagAppendResult> => {
    const hasNewTerminal = Object.entries(head.registrations).some(([key, row]) => "terminal" in row && !("terminal" in (snapshot.head.registrations[key] ?? {})));
    if (hasNewTerminal) terminalSends++;
    const result = await append(snapshot, head);
    if (!hasNewTerminal || dropAck === undefined) return result;
    assert.equal(result, "landed");
    history = dropAck;
    dropAck = undefined;
    return "unknown";
  };
  safe = person;
  const call = (requester: Requester, form: "submit" | "observe", transportId = "first-transport", id = operationId,
    expectedRevision = revision, channel = "build", tag = "team:eng") => ordered(() => enterChannelTagWrite(authority, {
    requester, transportId, raw: new TextEncoder().encode(JSON.stringify({ form, operationId: id, channel, tag, expectedRevision })),
  }));
  const register = async (requester: Requester = person, expectedRevision = revision, tag = "team:eng", id = operationId) => {
    safe = requester;
    const result = await call(requester, "submit", undefined, id, expectedRevision, "build", tag);
    assert.equal(result.kind, "registered");
    const saved = await read();
    if (id === operationId) assert.equal(Object.keys(saved.head.registrations).length, 1);
    assert.equal(saved.head.registrations[result.key]?.attempt, result.attempt);
    if (!seed) assert.deepEqual(saved.head.policy, policy);
    return result;
  };
  const close = async () => {
    try { await Promise.all([stream, auditStream].map(name => manager.streams.delete(name).catch((cause: unknown) => {
      if (!(cause instanceof Error) || !/stream not found/i.test(cause.message)) throw cause;
    }))); }
    finally { await Promise.all([writer.nc.close(), inspector.nc.close()]); }
  };
  return { authority, pinnedStore, openOptions, writer, inspector, placementAuthority, manager, js, stream, auditStream, subject, read, register, editFixtureHead, call, ordered, close,
    projections, relinquished, releases: () => releases, withholdHistory: () => { history = false; }, routeTo: (requester: Requester | null) => { safe = requester; },
    loseOwner: () => { selectionOwner = null; placementAuthority.forgetOwner(owner); }, abandoned, editPolicyHere, editHere,
    editPolicy: (patch: PolicySeed) => ordered(() => editPolicyHere(patch)),
    beforeHandoff: (callback: NonNullable<typeof beforeRelease>) => { beforeRelease = callback; },
    setVisibility: (next: Visibility) => { visibility = next; },
    loseTerminalAck: (readable: boolean) => { dropAck = readable; }, restoreHistory: () => { history = true; }, terminalSends: () => terminalSends,
  };
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;
export type Creator = Extract<EntryResult, { kind: "registered" }>;

export async function pin(fixture: Fixture): Promise<PinnedChannelTagSpace | undefined> {
  if (fixture.pinnedStore && policyModule) return policyModule.pinChannelTagSpace(fixture.pinnedStore);
  return undefined;
}

export async function decide(fixture: Fixture, original: Creator, basis: Awaited<ReturnType<typeof pin>>) {
  if (!decisionModule || !basis) {
    const application = await fixture.ordered(() => continueOriginalChannelTagEntry(fixture.authority, original));
    return { kind: "entry-only", application };
  }
  return decisionModule.decideChannelTagWrite(original, basis);
}
