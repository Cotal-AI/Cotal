import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tagRecordFits } from "../src/tag-store-head.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { fixture, limitsFor, openConnection, person, policyModule, reply, revision, type Fixture } from "./_channel-tag-decision-fixture.js";
import { appendRequestLog, checkpointRequestLog, logTime, openRequestLog, provisionRequestLog, readRequestLog } from "../src/channel-tag-log-broker.js";
import { tagAppendHeaders } from "../src/tag-store-broker.js";
import { encodeCheckpoint, encodeLogEvent, promisedSlots, rawTagPolicy, transitionHeader } from "../src/channel-tag-log-records.js";
import {
  changeKey, commitCut as productCommitCut, commitCutDocuments, commitMembershipEnd, commitMembershipEndDocuments, commitStart, dropAttempt, endKey, extendEndDocuments,
  clearOwner, installIntent, installIntentDocuments, intentKey, policyHeadDocuments, policyOf, policyTransition, receiptKey, reservationKey, reserveChange, setForbidMarker, setOwner, setStartedMark, settle, settleDocuments,
  type Built,
} from "../src/channel-tag-policy-head.js";
import { cutStanding } from "../src/cut-standing.js";
import type { AccessRule } from "../src/access-evaluator.js";
import { issuanceFenceRead } from "../src/cut-fence-reads.js";
import {
  openRecord, policyDocumentName, readPolicyChangeDocument, type PolicyEntity,
  policyDocumentLocator, encodePolicyChangeDocument,
} from "../src/policy-change-document.js";
import { brokerRecords, completeRun, emptyRecords, policyChangeFixture, sweepOrdinary, type TestRequest } from "./_policy-change-fixture.js";
import { encodePolicyRecord, readPolicyRecord, type PolicyRecords } from "../src/policy-records.js";
import { openPolicyStores, provisionPolicyStores } from "../src/policy-store-broker.js";
import { readPolicy, writePolicyHead, type PolicyHeadStore, type PolicyWriteBuild, type PolicyWriteResult } from "../src/policy-head-write.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { decide, pin } from "./_channel-tag-decision-fixture.js";
import { recoverChannelTagEntries, type RegistrationHead } from "../src/channel-tag-store.js";
import { retained } from "./_channel-tag-saved-request.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { advanceRun, startRun } from "../src/policy-lifecycle-run.js";
import { channelTagTerminalGrowth, tagPolicyRevision } from "../src/channel-tag-terminal.js";
import { widestPolicyHead } from "../src/policy-head-room.js";
import { RequestFixtureAuthority } from "./_channel-tag-log-proof.js";
import { changedReply } from "./_channel-tag-log-checkpoint-cells.js";
import { publishPreparedTerminal } from "../src/channel-tag-log-write.js";
import { proposeTagSave, tagSaveHead } from "../src/channel-tag-save-records.js";
import { enterChannelTagWrite } from "../src/channel-tag-entry.js";

const hex = (n: number, width = 32): string => n.toString(16).padStart(width, "0");
const lifecycle = (n: number): string => `lc${n}`.padEnd(26, "x");
const target = { kind: "agent", id: `ag_${"a".repeat(26)}` } as const;
const caller: PolicyEntity = person;
const now = 1_700_000_000_000;

export type Opened = Awaited<ReturnType<typeof openWorld>>;

async function openWorld(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const tagged = await fixture(broker, account);
  return openPolicyTestWorld(tagged, account);
}

export async function openPolicyTestWorld(tagged: Awaited<ReturnType<typeof fixture>>, account: HostedAuthAccount) {
  const placement = { account: account.accountPublicKey, space: account.space, incarnation: tagged.openOptions.incarnation };
  const created = await provisionPolicyStores({ ...placement, ...tagged.writer });
  const log = await openRequestLog({ ...tagged.openOptions, ...tagged.writer });
  const policy = await openPolicyStores({ ...placement, ...tagged.writer, created });
  const observer = { log: await openRequestLog({ ...tagged.openOptions, ...tagged.inspector }),
    policy: await openPolicyStores({ ...placement, ...tagged.inspector, created }) };
  return { tagged, store: { log, policy }, observer, change: policyChangeFixture(account.space, tagged.openOptions.incarnation) };
}

type CellBuild = PolicyWriteBuild<PolicyRecords | undefined>;
const next = async (store: PolicyHeadStore, reads: (head: RegistrationHead) => readonly string[], build: CellBuild, readRecords = false) => {
  const answer = readRecords ? await writePolicyHead(store, { reads, observe: head => brokerRecords(store, head), build })
    : await writePolicyHead(store, { reads, build });
  assert.equal(answer.status, "landed");
  if (answer.status !== "landed") throw new Error("policy head did not land");
  return answer.head;
};
type WriteNext = typeof next;

const reserveRequest = (world: Pick<Opened, "store" | "change">, head: RegistrationHead, request: TestRequest, records?: PolicyRecords) => {
  const at = logTime(world.store.log);
  return reserveChange(head, world.change.reservationOf(request, head, at), at, request.change.kind === "cut" ? records ?? emptyRecords() : undefined);
};

const commitCut = (head: RegistrationHead, docs: Parameters<typeof productCommitCut>[1], input: Parameters<typeof productCommitCut>[2], records = emptyRecords()) =>
  productCommitCut(head, docs, input, records);
const admit = (world: Opened, who: string, interval = "interval-1") =>
  world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [JSON.stringify(who)]: interval } }));

export function retainedForms(world: Opened, head: Parameters<PolicyWriteBuild>[0]) {
  const currentTime = head.now; assert(currentTime !== null);
  const largest = Number.MAX_SAFE_INTEGER, x = (length: number) => "x".repeat(length);
  const id = `${world.store.log.placement.incarnation}:${x(36)}`, widest = { ...widestPolicyHead(head), fence: largest, horizon: largest,
    floor: currentTime, lastTime: currentTime, ...(head.audit ? { audit: { ...head.audit, last: largest } } : {}) };
  const pending = Object.values(head.registrations).filter(row => row.terminal === undefined && row.stop === undefined).length;
  const revision = tagPolicyRevision(rawTagPolicy(widest));
  const growth = 128 + pending * (channelTagTerminalGrowth + (revision?.length ?? 0));
  const marker = { kind: "prepare-save", epoch: largest, ref: x(36), terminalId: x(36), digest: x(64) } as const;
  const nextHeader = tagAppendHeaders(world.store.log.stream, id, largest, id);
  nextHeader.set(transitionHeader, encodeLogEvent(marker));
  const native = { ...marker, position: largest, id };
  const rows = Object.entries(head.registrations).map(([key, row]) => ({ attempt: row.attempt, key, epoch: largest,
    slots: row.terminal ? 0 : promisedSlots, marker: native, recovery: { ...native, kind: "recovery" as const }, cleanup: true as const }));
  const before = { position: largest, id, digest: x(64), revision, floor: widest.floor };
  const checkpoint = encodeCheckpoint({ v: 1, before, rows, head: widest });
  const checkpointHeader = tagAppendHeaders(world.store.log.stream, id, largest, id);
  checkpointHeader.set(transitionHeader, encodeLogEvent({ kind: "checkpoint", epoch: largest }));
  checkpointHeader.set("Nats-Rollup", "sub");
  return { next: { body: Buffer.byteLength(JSON.stringify(widest)) + growth, header: Buffer.byteLength(nextHeader.toString()) },
    checkpoint: { body: Buffer.byteLength(checkpoint) + growth, header: Buffer.byteLength(checkpointHeader.toString()) } };
}

function cutRule(id: string) {
  return { v: 1 as const, id, who: target, action: "read" as const, which: { kind: "channel" as const, id: "work.pay" }, effect: "may-not" as const,
    author: { kind: "person" as const, id: person.id }, authorOwner: person.id, reach: "owner" as const, spaceOwnerTags: false, createdAt: now };
}

async function installPlan(world: Pick<Opened, "store" | "observer" | "change">, kind: TestRequest["change"]["kind"], changeId: string, attempt: string, receipt: string,
  change: TestRequest["change"], altered: readonly PolicyEntity[], unresolved: readonly PolicyEntity[] = []) {
  const snapshot = await readPolicy(world.observer);
  assert.equal(snapshot.status, "read");
  if (snapshot.status !== "read") throw new Error("policy head unavailable");
  const request = { changeId, attempt, kind, receiptKey: receipt, base: policyOf(snapshot.head).revision, change, altered, reach: kind === "cut" ? [target] : kind === "start" ? altered : [caller], unresolved };
  await next(world.store, () => [], (head, _docs, records) => reserveRequest(world, head, request, records), kind === "cut");
  const locator = world.change.planFor(request), name = policyDocumentName(changeId, locator), bytes = world.change.documents[name];
  if (bytes === undefined) throw new Error("fixture did not build its plan");
  const plan = { locator, name, bytes };
  assert.equal(await world.store.policy.putDocument(plan.name, plan.bytes), "stored");
  await next(world.store, () => installIntentDocuments({ changeId, plan: plan.locator }),
    (head, documents) => installIntent(head, documents, { changeId, attempt, plan: plan.locator, change }));
  return plan;
}

export async function preparePolicyCut(world: Opened, n: number, options: { rule?: AccessRule; caller?: PolicyEntity;
  obligations?: Parameters<typeof productCommitCut>[2]["obligations"]; requestId?: string; skipPlan?: boolean; token?: string;
  edit?: (built: Built, head: RegistrationHead) => Built; reads?: (head: RegistrationHead, names: string[]) => readonly string[]; inputDigest?: string } = {}) {
  const changeId = hex(n), attempt = `archive-cut-${n}`, requestId = `archive-cut-${n}`;
  const writer = options.caller ?? caller, request = options.requestId ?? requestId;
  const rule = options.rule ?? cutRule(changeId), receipt = receiptKey(writer, request), obligations = options.obligations ?? [];
  const altered = [...new Map(obligations.map(item => [JSON.stringify(item.principal), item.principal])).values()];
  if (!options.skipPlan) await installPlan(world, "cut", changeId, attempt, receipt, { kind: "cut", rule }, altered);
  const receiptTarget = "id" in rule.who && typeof rule.who.id === "string" ? rule.who.id : target.id;
  return async (store: PolicyHeadStore) => writePolicyHead(store, { reads: head => { const names = commitCutDocuments(head, changeId); return options.reads?.(head, names) ?? names; },
    observe: head => brokerRecords(world.observer, head), build: (head, documents, records) => {
      const built = commitCut(head, documents, { attempt, changeId, rule,
        audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer, at: now + n, before: null, after: rule },
        receipt: { v: 1, caller: writer, requestId: request, inputDigest: options.inputDigest ?? hex(n, 64), target: receiptTarget, ruleId: changeId,
          revision: String(BigInt(policyOf(head).revision) + 1n), changed: altered.length > 0, affected: altered.length, at: now + n + 1 },
        altered, obligations, decisions: [], token: options.token ?? hex(2_000 + n) }, records);
      return options.edit?.(built, head) ?? built;
    },
  });
}

const edgeMark = hex(2199);

export async function completeEmptyStart(world: Pick<Opened, "store" | "observer" | "change">, changeId: string) {
  const attempt = "start-empty";
  await installPlan(world, "start", changeId, attempt, endKey(changeId), { kind: "start" }, []);
  return next(world.store, head => commitMembershipEndDocuments(head, changeId), (head, documents) => commitStart(head, documents,
    { changeId, attempt, at: now, token: changeId, keys: [] }, new Map(), { lifecycles: new Map(), agents: new Map() }));
}

async function cutToSettle(world: Opened, write: WriteNext = next): Promise<void> {
  const changeId = hex(1), rule = cutRule(changeId), attempt = "cut-attempt", receipt = receiptKey(caller, "cut-request");
  const subject = { kind: "agent" as const, record: { agentUid: target.id, owner: person.id }, chain: { v: 1 as const, agentUid: target.id, startChain: [] } };
  const observed = async (answer: string, why?: string) => {
    const read = await readPolicy(world.observer); assert(read.status === "read");
    const fence = issuanceFenceRead(read, read.documents, subject);
    assert.deepEqual([fence.answer, fence.answer === "fenced" ? fence.why : undefined], [answer, why]);
    return read;
  };
  const snapshot = await readPolicy(world.observer); assert(snapshot.status === "read");
  const request = { changeId, attempt, kind: "cut" as const, receiptKey: receipt, base: policyOf(snapshot.head).revision,
    change: { kind: "cut" as const, rule }, altered: [target], reach: [target], unresolved: [] };
  await write(world.store, () => [], (head, _docs, records) => reserveRequest(world, head, request, records), true);
  await observed("clear");
  const locator = world.change.planFor(request), name = policyDocumentName(changeId, locator), bytes = world.change.documents[name]; assert(bytes);
  assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
  await write(world.store, () => [name], (head, documents) => installIntent(head, documents, { changeId, attempt, plan: locator, change: request.change }));
  await observed("fenced", "reached");
  const commit: CellBuild = (head, documents, records) => commitCut(head, documents, {
    attempt, changeId, rule, audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: rule },
    receipt: { v: 1, caller, requestId: "cut-request", inputDigest: hex(1, 64), target: target.id, ruleId: changeId,
      revision: String(BigInt(policyOf(head).revision) + 1n), changed: true, affected: 1, at: now + 2 }, altered: [target],
    obligations: [{ principal: target, lifecycle: lifecycle(1), superseded: [], replace: false, readSteps: false }], decisions: [], token: hex(201),
  }, records);
  const committed = await write(world.store, head => commitCutDocuments(head, changeId), commit, true);
  const read = await observed("fenced", "reached");
  const entry = committed.cut?.changes[`policychange.${changeId}`]; assert(entry);
  const document = readPolicyChangeDocument(read.documents, entry.document, { space: committed.space, incarnation: read.position.incarnation,
    changeId, kind: "cut", revision: entry.revision });
  assert.equal(document.status, "read"); if (document.status !== "read") return;
  const record = openRecord([document.document], lifecycle(1)); assert(record && !("status" in record));
  const run = completeRun(record);
  assert.deepEqual(cutStanding(committed, read.documents, {}, changeId, await brokerRecords(world.observer, committed)), { status: "read", affected: 1, reissued: 0, targetMissed: false,
    waiting: ["eviction"], inForce: false });
  const settled = await write(world.store, settleDocuments, (head, documents) => settle(head, documents, { token: hex(202), runs: [run] }));
  const settledRead = await observed("clear");
  assert.deepEqual(cutStanding(settled, settledRead.documents, { [run.lifecycle]: run }, changeId, await brokerRecords(world.observer, settled)), { status: "read", affected: 1, reissued: 0,
    targetMissed: false, waiting: [], inForce: true });
}

async function endToSwept(world: Opened, write: WriteNext = next): Promise<void> {
  const changeId = hex(2), attempt = "end-attempt";
  const subject = { kind: "person" as const, person: person.id }, fence = async () => {
    const read = await readPolicy(world.observer); assert(read.status === "read"); return issuanceFenceRead(read, read.documents, subject);
  };
  const snapshot = await readPolicy(world.observer); assert(snapshot.status === "read");
  const request = { changeId, attempt, kind: "end-membership" as const, receiptKey: endKey(changeId), base: policyOf(snapshot.head).revision,
    change: { kind: "end-membership" as const, person: person.id }, altered: [caller], reach: [caller], unresolved: [] };
  await write(world.store, () => [], head => reserveRequest(world, head, request)); assert.equal((await fence()).answer, "clear");
  const locator = world.change.planFor(request), name = policyDocumentName(changeId, locator), bytes = world.change.documents[name]; assert(bytes);
  assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
  await write(world.store, () => [name], (head, documents) => installIntent(head, documents, { changeId, attempt, plan: locator, change: request.change }));
  const intended = await fence();
  assert.deepEqual([intended.answer, intended.answer === "fenced" ? intended.why : undefined], ["fenced", "reached"]);
  const committed = await write(world.store, head => commitMembershipEndDocuments(head, changeId), (head, documents) => commitMembershipEnd(head, documents,
    { attempt, changeId, altered: [caller], obligations: [{ principal: caller, lifecycle: lifecycle(2), superseded: [], replace: false, readSteps: true }],
      decisions: [], unresolved: [], token: hex(203), at: now + 3 }));
  const committedFence = await fence();
  assert.deepEqual([committedFence.answer, committedFence.answer === "fenced" ? committedFence.why : undefined], ["fenced", "reached"]);
  const read = await readPolicy(world.observer); assert(read.status === "read");
  const entry = committed.cut?.changes[`policychange.${changeId}`]; assert(entry);
  const document = readPolicyChangeDocument(read.documents, entry.document, { space: committed.space, incarnation: read.position.incarnation,
    changeId, kind: "end-membership", revision: entry.revision }); assert(document.status === "read");
  const record = openRecord([document.document], lifecycle(2)); assert(record && !("status" in record));
  const run = completeRun(record);
  await write(world.store, settleDocuments, (head, documents) => settle(head, documents, { token: hex(207), runs: [run] }));
  assert.equal((await fence()).answer, "clear");
  const swept = await write(world.store, extendEndDocuments, (head, documents) => sweepOrdinary(head, documents, { changeId, token: hex(204) }));
  assert.equal((await fence()).answer, "clear");
  assert.equal(swept.members[JSON.stringify(person.id)], null);
}

async function fullCutAndEnd(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try { await cutToSettle(world); await endToSwept(world); }
  finally { await world.tagged.close(); }
}

async function documentsBeforeHead(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    const changeId = hex(3), attempt = "stopped-before-head", rule = cutRule(changeId);
    const initial = await readPolicy(world.observer); assert(initial.status === "read");
    const change = { kind: "cut" as const, rule }, request = { changeId, attempt, kind: "cut" as const, receiptKey: receiptKey(caller, "stopped-request"),
      base: policyOf(initial.head).revision, change, altered: [], reach: [target], unresolved: [] };
    await next(world.store, () => [], head => reserveRequest(world, head, request));
    const plan = world.change.planFor(request), planName = policyDocumentName(changeId, plan), planBytes = world.change.documents[planName]; assert(planBytes);
    assert.equal(await world.store.policy.putDocument(planName, planBytes), "stored");
    const unnamed = await readPolicy(world.observer); assert(unnamed.status === "read");
    assert.equal(issuanceFenceRead(unnamed, { ...unnamed.documents, [planName]: planBytes }, { kind: "agent", record: { agentUid: target.id, owner: person.id },
      chain: { v: 1, agentUid: target.id, startChain: [] } }).answer, "clear", "a stored plan no head names fences nobody");
    await next(world.store, () => [planName], (head, documents) => installIntent(head, documents, { changeId, attempt, plan, change }));
    const before = await readPolicy(world.observer); assert(before.status === "read");
    const beforeFence = issuanceFenceRead(before, before.documents, { kind: "agent", record: { agentUid: target.id, owner: person.id },
      chain: { v: 1, agentUid: target.id, startChain: [] } });
    assert.equal(beforeFence.answer, "fenced");
    const built = commitCut(before.head, before.documents, { attempt, changeId, rule,
      audit: { v: 1, seq: 1, op: "write", writer: caller, at: now + 1, before: null, after: rule },
      receipt: { v: 1, caller, requestId: "stopped-request", inputDigest: hex(3, 64), target: target.id, ruleId: changeId,
        revision: String(BigInt(policyOf(before.head).revision) + 1n), changed: false, affected: 0, at: now + 2 },
      altered: [], obligations: [], decisions: [], token: hex(205) });
    assert.equal(built.status, "next"); if (built.status !== "next") return;
    world.tagged.placementAuthority.beforeAccept = async cut => { if (cut.kind === "end") world.tagged.placementAuthority.setTime(1001); };
    let refused;
    try { refused = await writePolicyHead(world.store, { reads: head => commitCutDocuments(head, changeId), build: (head, documents) => commitCut(head, documents,
      { attempt, changeId, rule, audit: { v: 1, seq: 1, op: "write", writer: caller, at: now + 1, before: null, after: rule },
        receipt: { v: 1, caller, requestId: "stopped-request", inputDigest: hex(3, 64), target: target.id, ruleId: changeId,
          revision: String(BigInt(policyOf(head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(205) }) }); }
    finally { world.tagged.placementAuthority.beforeAccept = undefined; }
    world.tagged.placementAuthority.setTime(1000);
    assert.equal(refused.status, "unavailable");
    const stopped = await readPolicy(world.observer); assert(stopped.status === "read");
    assert.equal(stopped.position.sequence, before.position.sequence);
    const stoppedFence = issuanceFenceRead(stopped, stopped.documents, { kind: "agent", record: { agentUid: target.id, owner: person.id },
      chain: { v: 1, agentUid: target.id, startChain: [] } });
    assert.deepEqual(stoppedFence, beforeFence, "the failed append leaves the intent fence unchanged");
    const builtName = Object.keys(built.documents)[0]; assert(builtName);
    const stored = await world.observer.policy.readDocuments([builtName]);
    assert(stored.status === "read" && stored.documents[builtName], "the second connection reads the document stored before refusal");
    assert.deepEqual(issuanceFenceRead(stopped, { ...stopped.documents, ...stored.documents }, { kind: "agent", record: { agentUid: target.id, owner: person.id },
      chain: { v: 1, agentUid: target.id, startChain: [] } }), beforeFence, "a stored change document that no head names changes nothing");
    const landed = await writePolicyHead(world.store, { reads: head => commitCutDocuments(head, changeId), build: (head, documents) => commitCut(head, documents,
      { attempt, changeId, rule, audit: { v: 1, seq: 1, op: "write", writer: caller, at: now + 1, before: null, after: rule },
        receipt: { v: 1, caller, requestId: "stopped-request", inputDigest: hex(3, 64), target: target.id, ruleId: changeId,
          revision: String(BigInt(policyOf(head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(205) }) });
    assert.equal(landed.status, "landed");
    const control = await readPolicy(world.observer); assert(control.status === "read");
    assert(landed.status === "landed");
    assert.deepEqual([control.head, control.position], [landed.head, landed.position], "the second connection reads the landed head and exact position");
    const landedDocument = landed.head.cut?.changes[`policychange.${changeId}`]?.document; assert(landedDocument);
    const landedName = policyDocumentName(changeId, landedDocument);
    assert(control.documents[landedName], "the second connection reads the landed change document");
    assert.equal(issuanceFenceRead(control, control.documents, { kind: "agent", record: { agentUid: target.id, owner: person.id },
      chain: { v: 1, agentUid: target.id, startChain: [] } }).answer, "clear", "the landed empty cut leaves no fence");
  } finally { await world.tagged.close(); }
}

async function concurrentWriters(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    const start = await readPolicy(world.observer); assert(start.status === "read");
    const request = (n: number) => ({ v: 1 as const, changeId: hex(300 + n), attempt: `concurrent-${n}`, kind: "cut" as const,
      receiptKey: receiptKey(caller, `concurrent-${n}`), base: policyOf(start.head).revision, deadline: logTime(world.store.log) + n });
    const history = await readRequestLog(world.observer.log), startSequence = history.snapshot?.revision; assert(startSequence);
    const originalAccept = world.tagged.placementAuthority.beforeAccept;
    let releaseFirst: (() => void) | undefined, arrived: (() => void) | undefined, firstHeld = false;
    const held = new Promise<void>(resolve => { releaseFirst = resolve; }), firstAtAppend = new Promise<void>(resolve => { arrived = resolve; });
    const firstHeads: Parameters<PolicyWriteBuild>[0][] = [], secondHeads: Parameters<PolicyWriteBuild>[0][] = [];
    world.tagged.placementAuthority.beforeAccept = async cut => {
      if (cut.kind === "end" && !firstHeld) { firstHeld = true; arrived?.(); await held; }
      await originalAccept?.(cut);
    };
    const first = writePolicyHead(world.store, { reads: () => [], build: head => { firstHeads.push(head); return reserveChange(head, { ...request(1), base: policyOf(head).revision }, logTime(world.store.log), emptyRecords()); } });
    let two;
    try {
      await Promise.race([firstAtAppend, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("first writer did not reach append")), 2_000))]);
      two = await writePolicyHead(world.store, { reads: () => [], build: head => { secondHeads.push(head); return reserveChange(head, { ...request(2), base: policyOf(head).revision }, logTime(world.store.log), emptyRecords()); } });
    } finally { releaseFirst?.(); world.tagged.placementAuthority.beforeAccept = originalAccept; }
    const one = await first;
    assert.deepEqual([one.status, two.status].sort(), ["landed", "landed"]);
    assert.deepEqual([firstHeads[0], secondHeads[0]], [start.head, start.head], "both writers first build from the same head");
    assert.equal(firstHeads.length, 2, "the first writer builds again after its collision");
    assert(two.status === "landed");
    assert.deepEqual(firstHeads[1], two.head, "the first writer's second build sees what the second writer landed");
    const after = await readPolicy(world.observer); assert(after.status === "read");
    assert.deepEqual(Object.values(after.head.cut?.reservations ?? {}).filter(row => row.attempt.startsWith("concurrent-")).map(row => row.attempt).sort(),
      ["concurrent-1", "concurrent-2"], "both stale-position writers land once");
    assert.equal(after.position.sequence, startSequence + 2, "the two changes add exactly two log entries");
    const base = policyOf(after.head).revision;
    await next(world.store, () => [], head => setOwner(head, `u_${"d".repeat(26)}`));
    let builds = 0;
    const beforeRestart = after.position.sequence;
    const restarted = await writePolicyHead(world.store, { reads: () => [], build: head => { builds++; return reserveChange(head, { ...request(3), base }, logTime(world.store.log)); } });
    assert.deepEqual([restarted.status, builds], ["restart", 1], "the builder owns revision restart and writes nothing");
    const afterRestart = await readPolicy(world.observer); assert(afterRestart.status === "read"); assert.equal(afterRestart.position.sequence, beforeRestart + 1, "only the owner move was appended");

    const overtakenBefore = await readPolicy(world.observer); assert(overtakenBefore.status === "read");
    const authority = world.tagged.placementAuthority, original = authority.beforeAccept;
    let inner = false, overtakenBuilds = 0, ownerNumber = 0;
    authority.beforeAccept = async cut => {
      if (cut.kind !== "end" || inner) return original?.(cut);
      inner = true;
      try {
        const owner = `u_${String.fromCharCode(115 + ownerNumber).repeat(26)}`; ownerNumber++;
        assert.equal((await writePolicyHead(world.observer, { reads: () => [], build: head => setOwner(head, owner) })).status, "landed");
      } finally { inner = false; }
      return original?.(cut);
    };
    let overtaken;
    try { overtaken = await writePolicyHead(world.store, { reads: () => [], build: head => { overtakenBuilds++; return reserveChange(head, { ...request(99),
      attempt: "always-overtaken", base: policyOf(head).revision }, logTime(world.store.log), emptyRecords()); } }); }
    finally { authority.beforeAccept = original; }
    assert.deepEqual([overtaken.status, overtakenBuilds], ["moved", 8]);
    const overtakenAfter = await readPolicy(world.observer); assert(overtakenAfter.status === "read");
    assert.equal(overtakenAfter.position.sequence, overtakenBefore.position.sequence + 8);
    assert.equal(Object.values(overtakenAfter.head.cut?.reservations ?? {}).some(row => row.attempt === "always-overtaken"), false);
    const control = await writePolicyHead(world.store, { reads: () => [], build: head => reserveChange(head, { ...request(99),
      attempt: "always-overtaken", base: policyOf(head).revision }, logTime(world.store.log), emptyRecords()) });
    assert.equal(control.status, "landed", "the same write lands without repeated overtakes");
  } finally { await world.tagged.close(); }
}

async function lostAcknowledgements(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    const before = await readPolicy(world.observer); assert(before.status === "read");
    const nc = world.tagged.writer.nc, request = nc.request;
    let lost = false;
    nc.request = async function(subject, data, options) {
      const reply = await request.call(this, subject, data, options);
      if (!lost && subject === world.tagged.subject && options?.headers?.get("Cotal-Tag-Transition")?.startsWith("policy:")) {
        lost = true;
        const other = await writePolicyHead(world.observer, { reads: () => [], build: head => setOwner(head, `u_${"f".repeat(26)}`) });
        assert.equal(other.status, "landed", "another valid entry lands before the lost writer reads back");
        throw new Error("withheld policy acknowledgement");
      }
      return reply;
    };
    let answer;
    try { answer = await writePolicyHead(world.store, { reads: () => [], build: head => setOwner(head, `u_${"e".repeat(26)}`) }); }
    finally { nc.request = request; }
    assert.equal(lost, true, "one real acknowledgement was withheld");
    assert.equal(answer.status, "landed"); assert(answer.status === "landed");
    assert.equal(answer.position.sequence, before.position.sequence + 1, "lost acknowledgement returns the written position N");
    const after = await readPolicy(world.observer); assert(after.status === "read");
    assert.equal(after.position.sequence, answer.position.sequence + 1, "the independent read sees N+1");
    assert.notDeepEqual(after.head, answer.head, "the answer still carries our head at N");
    const storedAtN = await world.observer.log.manager.streams.getMessage(world.observer.log.stream, { seq: answer.position.sequence });
    assert(storedAtN); assert.deepEqual(JSON.parse(new TextDecoder().decode(storedAtN.data)), answer.head,
      "the second connection reads the answer's exact head from the log at N");

    const witness = world.tagged.placementAuthority.witness, begin = witness.begin.bind(witness);
    let heldPoint: Parameters<typeof witness.begin>[1] | undefined, builds = 0, releaseRead: (() => void) | undefined, atRead: (() => void) | undefined;
    const readHeld = new Promise<void>(resolve => { releaseRead = resolve; }), reading = new Promise<void>(resolve => { atRead = resolve; });
    witness.begin = (previous, point) => { if (heldPoint === undefined) { heldPoint = point; return false; } return begin(previous, point); };
    nc.request = async function(subject, data, options) {
      if (heldPoint !== undefined && subject === `$JS.API.STREAM.INFO.${world.store.log.stream}`) { atRead?.(); await readHeld; }
      return request.call(this, subject, data, options);
    };
    let retried;
    try {
      const pending = writePolicyHead(world.store, { reads: () => [], build: head => { builds++; return setOwner(head, `u_${"q".repeat(26)}`); } });
      await Promise.race([reading, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("unknown append did not begin its read")), 2_000))]);
      assert.equal((await writePolicyHead(world.observer, { reads: () => [], build: head => setOwner(head, `u_${"r".repeat(26)}`) })).status, "landed");
      witness.begin = begin; releaseRead?.();
      retried = await pending;
    } finally { witness.begin = begin; releaseRead?.(); nc.request = request; }
    assert.deepEqual([retried.status, builds], ["landed", 2], "an excluded position with another entry causes a fresh build");
    assert(retried.status === "landed");
    assert.equal(retried.position.sequence, after.position.sequence + 2, "the rebuilt write lands after the other writer at N+1");
    const retriedRead = await readPolicy(world.observer); assert(retriedRead.status === "read");
    assert.equal(retriedRead.position.sequence, retried.position.sequence, "the second connection reads the rebuilt write at the same position");

    witness.begin = () => false;
    let empty;
    try { empty = await writePolicyHead(world.store, { reads: () => [], build: head => setOwner(head, `u_${"g".repeat(26)}`) }); }
    finally { witness.begin = begin; }
    assert.equal(empty.status, "unknown", "when the position remains empty the append is unknown");

    const run = { v: 1 as const, lifecycle: lifecycle(40), ids: [`${hex(40)}.${hex(41)}.1`], readSteps: false, step: "revoke" as const, ackAt: null, missed: [] };
    const runNc = world.tagged.writer.nc, runRequest = runNc.request;
    let mode: "own" | "none" | "later" = "own", activeLifecycle = run.lifecycle;
    runNc.request = async function(subject, data, options) {
      const runSubject = `$KV.cotal_policy_runs_${account.space}.${activeLifecycle}`;
      if (subject !== runSubject) return runRequest.call(this, subject, data, options);
      if (mode === "none") throw new Error("run was not dispatched");
      await runRequest.call(this, subject, data, options);
      if (mode === "later") {
        const observed = await world.observer.policy.readRun(run.lifecycle); assert(observed.status === "read");
        assert.equal(await world.observer.policy.putRun({ ...run, step: "evict", ackAt: now }, observed.position), "stored");
      }
      throw new Error("withheld run acknowledgement");
    };
    try {
      assert.equal(await world.store.policy.putRun(run, 0), "stored", "lost run acknowledgement reads its own bytes");
      mode = "none"; activeLifecycle = lifecycle(41);
      assert.equal(await world.store.policy.putRun({ ...run, lifecycle: activeLifecycle }, 0), "unknown", "an empty run position is unknown");
      assert.deepEqual(await world.observer.policy.readRun(activeLifecycle), { status: "none" }, "the second connection confirms no run arrived");
      mode = "later"; activeLifecycle = run.lifecycle;
      const observed = await world.observer.policy.readRun(run.lifecycle); assert(observed.status === "read");
      assert.equal(await world.store.policy.putRun(run, observed.position), "unknown", "a later run value is unknown");
    } finally { runNc.request = runRequest; }
  } finally { await world.tagged.close(); }
}

async function documentImmutability(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    const bytes = new TextEncoder().encode("document"), locator = { token: hex(500), sha256: "" };
    const digest = policyDocumentLocator(locator.token, bytes);
    const name = policyDocumentName(hex(500), digest);
    assert.deepEqual([await world.store.policy.putDocument(name, bytes), await world.store.policy.putDocument(name, bytes)], ["stored", "stored"]);
    const info = await world.store.log.manager.streams.info(`KV_cotal_policy_documents_${account.space}`);
    assert.equal(info.state.messages, 1, "a repeated document has one retained message");
    await assert.rejects(() => world.store.log.manager.jetstream().publish(`$KV.cotal_policy_documents_${account.space}.${name}`,
      new TextEncoder().encode("other bytes"), { retries: 1 }), /maximum messages per subject|maximum messages/i,
    "the broker itself refuses other bytes under the write-once subject");
    const read = await world.observer.policy.readDocuments([name]); assert(read.status === "read");
    assert.deepEqual(read.documents[name], bytes, "the second connection still reads the first bytes");
  } finally { await world.tagged.close(); }
}

async function retainedRoomLimit(): Promise<void> {
  const refused = await startHostedAuthFixture("policy-room-nine", 1), refusedAccount = refused.accounts[0];
  if (refusedAccount === undefined) throw new Error("room fixture has no account");
  const crowded = await fixture(refused, refusedAccount, { maxRetainedMessages: 9 });
  try {
    const before = await crowded.read(), result = await crowded.call(person, "submit", "nine-places");
    assert.deepEqual(result, reply("nine-places", "V"), "nine places refuse the fresh registration");
    assert.deepEqual(await crowded.read(), before, "the refused registration appends nothing");
  } finally { await crowded.close(); await refused.close(); }

  const fill = async (label: string, maximum: number, firstBuild: boolean) => {
    const own = await startHostedAuthFixture(`policy-room-${label}`, 1), ownAccount = own.accounts[0];
    if (ownAccount === undefined) throw new Error("room fixture has no account");
    const tagged = await fixture(own, ownAccount, { maxRetainedMessages: maximum }), world = await openPolicyTestWorld(tagged, ownAccount);
    try {
      await tagged.register(person, revision);
      const before = await readPolicy(world.observer); assert(before.status === "read");
      if (!firstBuild) {
        let atCheckpoint = false;
        tagged.placementAuthority.beforeAccept = async cut => { atCheckpoint = cut.kind === "checkpoint"; };
        try {
          const refused = await writePolicyHead(world.store, { reads: () => [], build: head => setOwner(head, `u_${"k".repeat(26)}`),
            admitted: () => !atCheckpoint });
          assert.equal(refused.status, "unavailable");
          assert(atCheckpoint, "admission was refused at the checkpoint");
          assert.deepEqual(await readPolicy(world.observer), before, "a refused admission appends no checkpoint");
        } finally { tagged.placementAuthority.beforeAccept = undefined; }
      }
      let builds = 0;
      const first = await writePolicyHead(world.store, { reads: () => [], build: head => { builds++; return setOwner(head, `u_${"k".repeat(26)}`); } });
      assert.deepEqual([first.status, builds], ["landed", firstBuild ? 1 : 2]);
      assert(first.status === "landed");
      const afterFirst = await readPolicy(world.observer); assert(afterFirst.status === "read");
      assert.deepEqual([afterFirst.head, afterFirst.position], [first.head, first.position]);
      if (!firstBuild) {
        assert.equal(first.position.sequence, before.position.sequence + 2, "at ten places the checkpoint and policy entry raise the position by two");
        assert.equal((await world.store.log.manager.streams.info(world.store.log.stream)).state.messages, 2,
          "at ten places the broker retains one checkpoint and one policy entry");
      }
      if (firstBuild) {
        builds = 0;
        const second = await writePolicyHead(world.store, { reads: () => [], build: head => { builds++; return setOwner(head, `u_${"l".repeat(26)}`); } });
        assert.deepEqual([second.status, builds], ["landed", 2]);
        assert(second.status === "landed");
        assert.equal(second.position.sequence, first.position.sequence + 2, "the checkpoint and policy entry raise the position by two");
        assert.equal((await world.store.log.manager.streams.info(world.store.log.stream)).state.messages, 2,
          "the broker retains one checkpoint and one policy entry");
      }
      tagged.loseOwner();
      assert.equal(await recoverChannelTagEntries(tagged.authority.store, tagged.abandoned[0] ?? { owner: tagged.authority.owner }), "owed");
      const recovered = await tagged.read(), row = Object.values(recovered.head.registrations)[0];
      assert(row?.terminal?.kind === "stop", "the promised recovery marker and stop still fit after the policy entry");
    } finally { await tagged.close(); await own.close(); }
  };
  await fill("eleven", 11, true);
  await fill("ten", 10, false);

  const measuredFixture = await startHostedAuthFixture("policy-size-probe", 1), measuredAccount = measuredFixture.accounts[0];
  if (measuredAccount === undefined) throw new Error("size fixture has no account");
  const measuredTagged = await fixture(measuredFixture, measuredAccount), calibrate = await openPolicyTestWorld(measuredTagged, measuredAccount);
  let exact = 0;
  try {
    const read = await readPolicy(calibrate.observer); assert(read.status === "read");
    const clock = logTime(calibrate.store.log);
    const built = reserveChange(read.head, { v: 1, changeId: hex(1800), attempt: "sized", kind: "cut",
      receiptKey: receiptKey(caller, "sized"), base: policyOf(read.head).revision, deadline: clock }, clock, emptyRecords());
    assert(built.status === "next");
    const measured = retainedForms(calibrate, built.head), payload = calibrate.tagged.writer.nc.info?.max_payload; assert(payload);
    let low = 0, high = payload;
    while (low < high) {
      const middle = Math.floor((low + high) / 2), envelope = { subject: calibrate.store.log.subject, maxMessageSize: middle, maxPayload: payload };
      if (tagRecordFits(envelope, measured.next.body, measured.next.header) && tagRecordFits(envelope, measured.checkpoint.body, measured.checkpoint.header)) high = middle;
      else low = middle + 1;
    }
    exact = low;
  } finally { await calibrate.tagged.close(); await measuredFixture.close(); }
  const sized = async (label: "limit" | "below", maximum: number, expected: "landed" | "full") => {
    const own = await startHostedAuthFixture(`policy-size-${label}`, 1), ownAccount = own.accounts[0];
    if (ownAccount === undefined) throw new Error("size fixture has no account");
      const tagged = await fixture(own, ownAccount, { maxHeadBytes: maximum }), world = await openPolicyTestWorld(tagged, ownAccount);
    try {
      const before = await readPolicy(world.observer); assert(before.status === "read");
      const document = encodePolicyChangeDocument({ v: 1, space: before.head.space, incarnation: before.position.incarnation,
        changeId: hex(1800), kind: "end-membership", base: "1", revision: "2", at: now, affected: 0,
        obligations: [], decisions: [], decisionsServed: true, unresolved: [], keys: [{ person: `u_${"s".repeat(26)}`, open: false, swept: true }] }, hex(1800));
      const beforeDocuments = (await world.store.log.manager.streams.info(`KV_cotal_policy_documents_${ownAccount.space}`)).state.messages;
      const result = await writePolicyHead(world.store, { reads: () => [], build: head => {
        const clock = logTime(world.store.log);
        const built = reserveChange(head, { v: 1, changeId: hex(1800), attempt: "sized", kind: "cut",
          receiptKey: receiptKey(caller, "sized"), base: policyOf(head).revision, deadline: clock }, clock, emptyRecords());
        return built.status === "next" ? { ...built, documents: { [document.name]: document.bytes } } : built;
      } });
      assert.equal(result.status, expected);
      const after = await readPolicy(world.observer); assert(after.status === "read");
      const documentInfo = await world.store.log.manager.streams.info(`KV_cotal_policy_documents_${ownAccount.space}`);
      if (expected === "landed") assert.equal(documentInfo.state.messages, beforeDocuments + 1, "the exact limit stores the reservation document");
      else {
        assert.deepEqual([after.head, after.position], [before.head, before.position], "one byte less leaves the head unchanged");
        assert.equal(documentInfo.state.messages, beforeDocuments, "one byte less stores no entry and no document");
      }
    } finally { await tagged.close(); await own.close(); }
  };
  await sized("limit", exact, "landed");
  await sized("below", exact - 1, "full");
}

async function runStoreProgress(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    const record = { lifecycle: lifecycle(110), principal: target, ids: [`${hex(110)}.${hex(111)}.1`], target: "2", enforced: "1", superseded: [], replace: false, readSteps: true };
    let run = startRun(undefined, record), position = 0;
    assert.equal(await world.store.policy.putRun(run, position), "stored");
    const started = await world.observer.policy.readRun(run.lifecycle); assert(started.status === "read"); position = started.position;
    for (const step of ["evict", "consumer", "purge", "complete"] as const) {
      const read = await world.observer.policy.readRun(run.lifecycle); assert(read.status === "read"); position = read.position;
      const advanced = advanceRun(run, read.run, record, { step, ackAt: now, missed: [] }); assert(advanced.status === "next"); run = advanced.run;
      assert.equal(await world.store.policy.putRun(run, position), "stored");
    }
    const stale = startRun(undefined, record);
    assert.equal(await world.observer.policy.putRun(stale, 0), "moved", "a second worker at the old position moves");
    const stored = await world.observer.policy.readRun(run.lifecycle); assert(stored.status === "read"); assert.deepEqual(stored.run, run);
    assert.equal(advanceRun(run, stale, record, { step: "complete", ackAt: now, missed: [] }).status, "restart", "advanceRun refuses a stale read");

    const foreign = { ...run, lifecycle: lifecycle(111) }, bytes = new TextEncoder().encode(JSON.stringify(foreign));
    await world.store.log.manager.jetstream().publish(`$KV.cotal_policy_runs_${account.space}.${run.lifecycle}`, bytes, { expect: { lastSubjectSequence: stored.position } });
    assert.deepEqual(await world.observer.policy.readRun(run.lifecycle), { status: "unreadable" });
    assert.equal(await world.store.policy.putRun(foreign, 0), "stored");
    const own = await world.observer.policy.readRun(foreign.lifecycle); assert(own.status === "read"); assert.deepEqual(own.run, foreign);
    await world.store.log.manager.jetstream().publish(`$KV.cotal_policy_runs_${account.space}.${lifecycle(112)}`, new TextEncoder().encode("not json"));
    assert.deepEqual(await world.observer.policy.readRun(lifecycle(112)), { status: "unreadable" });
  } finally { await world.tagged.close(); }
}

async function largeEndAndDocumentLimit(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    const changeId = hex(1200), attempt = "large-end", snapshot = await readPolicy(world.observer); assert(snapshot.status === "read");
    const obligations = Array.from({ length: 100 }, (_, index) => ({ principal: target, lifecycle: lifecycle(1200 + index), superseded: [], replace: false, readSteps: true }));
    const request = { changeId, attempt, kind: "end-membership" as const, receiptKey: endKey(changeId), base: policyOf(snapshot.head).revision,
      change: { kind: "end-membership" as const, person: person.id }, altered: [target], reach: [caller], unresolved: [] };
    await next(world.store, () => [], head => reserveRequest(world, head, request));
    const plan = world.change.planFor(request), name = policyDocumentName(changeId, plan), bytes = world.change.documents[name]; assert(bytes);
    assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
    await next(world.store, () => [name], (head, docs) => installIntent(head, docs, { changeId, attempt, plan, change: request.change }));
    await next(world.store, head => commitMembershipEndDocuments(head, changeId), (head, docs) => commitMembershipEnd(head, docs,
      { attempt, changeId, altered: [target], obligations, decisions: [], unresolved: [], token: hex(1201), at: now + 1200 }));
    let head = await readPolicy(world.observer); assert(head.status === "read");
    const largeEntry = head.head.cut?.changes[`policychange.${changeId}`]; assert(largeEntry);
    const largeDocument = readPolicyChangeDocument(head.documents, largeEntry.document, { space: head.head.space, incarnation: head.position.incarnation,
      changeId, kind: largeEntry.kind, revision: largeEntry.revision }); assert(largeDocument.status === "read");
    const runs = obligations.map(item => { const record = openRecord([largeDocument.document], item.lifecycle); assert(record && !("status" in record)); return completeRun(record); });
    await next(world.store, settleDocuments, (current, docs) => settle(current, docs, { token: hex(1202), runs }));
    await next(world.store, extendEndDocuments, (current, docs) => sweepOrdinary(current, docs, { changeId, token: hex(1203) }));
    head = await readPolicy(world.observer); assert(head.status === "read");
    const largest = Math.max(...Object.values(head.documents).map(document => document.byteLength));
    console.log(`POLICY-STORE-SIZE entries=${head.position.sequence} head=${Buffer.byteLength(JSON.stringify(head.head))} document=${largest}`);

    const subject = `$KV.cotal_policy_documents_${account.space}.${hex(1204)}.${hex(1204)}.`;
    let low = 0, high = world.store.policy.maxDocumentSize;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (tagRecordFits({ subject: `${subject}${"0".repeat(64)}`, maxMessageSize: world.store.policy.maxDocumentSize,
        maxPayload: world.store.policy.maxDocumentSize }, middle, 0)) low = middle; else high = middle - 1;
    }
    const fitting = new Uint8Array(low), fittingLocator = policyDocumentLocator(hex(1204), fitting), fittingName = policyDocumentName(hex(1204), fittingLocator);
    assert.equal(await world.store.policy.putDocument(fittingName, fitting), "stored");
    const read = await world.observer.policy.readDocuments([fittingName]); assert(read.status === "read"); assert.equal(read.documents[fittingName]?.byteLength, low);
    const large = new Uint8Array(low + 1), largeName = policyDocumentName(hex(1205), policyDocumentLocator(hex(1205), large));
    assert.equal(await world.store.policy.putDocument(largeName, large), "too-large");
    const absent = await world.observer.policy.readDocuments([largeName]); assert(absent.status === "read"); assert.equal(absent.documents[largeName], undefined);

    const cutId = hex(1206), cutAttempt = "large-cut", rule = cutRule(cutId);
    await installPlan(world, "cut", cutId, cutAttempt, receiptKey(caller, cutAttempt), { kind: "cut", rule }, [target]);
    const cutWith = (count: number): PolicyWriteBuild => (current, docs) => commitCut(current, docs, { attempt: cutAttempt, changeId: cutId, rule,
      audit: { v: 1, seq: (current.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: rule },
      receipt: { v: 1, caller, requestId: cutAttempt, inputDigest: hex(1206, 64), target: target.id, ruleId: cutId,
        revision: String(BigInt(policyOf(current).revision) + 1n), changed: true, affected: 1, at: now + 2 }, altered: [target],
      obligations: Array.from({ length: count }, (_, index) => ({ principal: target, lifecycle: lifecycle(10_000 + index), superseded: [], replace: false, readSteps: true })), decisions: [], token: hex(1207) });
    const before = await readPolicy(world.observer); assert(before.status === "read");
    const sizeWith = (count: number): number => {
      const built = cutWith(count)(before.head, before.documents, undefined); assert(built.status === "next");
      const change = built.head.cut?.changes[changeKey(cutId)]; assert(change);
      const bytes = built.documents[policyDocumentName(cutId, change.document)]; assert(bytes);
      return bytes.byteLength;
    };
    let most = 1, tooMany = 10_000; assert(sizeWith(tooMany) > low);
    while (tooMany - most > 1) { const middle = Math.floor((most + tooMany) / 2); if (sizeWith(middle) <= low) most = middle; else tooMany = middle; }
    console.log(`POLICY-STORE-LIMIT lifecycles=${most} document=${sizeWith(most)} limit=${low}`);
    const documentCount = async () => (await world.store.log.manager.streams.info(`KV_cotal_policy_documents_${account.space}`)).state.messages, held = await documentCount();
    const refused = await writePolicyHead(world.store, { reads: current => commitCutDocuments(current, cutId), build: cutWith(tooMany) });
    const unchanged = await readPolicy(world.observer); assert(unchanged.status === "read");
    assert.deepEqual([refused.status, unchanged.head, unchanged.position, await documentCount()], ["unproved", before.head, before.position, held], "a cut whose document is too large stores no entry and no document");
    const landed = await writePolicyHead(world.store, { reads: current => commitCutDocuments(current, cutId), build: cutWith(most) });
    assert.deepEqual([landed.status, await documentCount()], ["landed", held + 2], "the same cut with one lifecycle less commits both documents");
  } finally { await world.tagged.close(); }
}

async function finishedEndRetention(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    const cutId = hex(1299), cutAttempt = "retained-cut", cutReceipt = receiptKey(caller, "retained-cut"), rule = cutRule(cutId);
    await installPlan(world, "cut", cutId, cutAttempt, cutReceipt, { kind: "cut", rule }, []);
    await next(world.store, head => commitCutDocuments(head, cutId), (head, documents) => commitCut(head, documents, { attempt: cutAttempt, changeId: cutId, rule,
      audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: rule },
      receipt: { v: 1, caller, requestId: "retained-cut", inputDigest: hex(1299, 64), target: target.id, ruleId: cutId,
        revision: String(BigInt(policyOf(head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(1298) }));
    const cutKey = `policychange.${cutId}`;
    const ids = Array.from({ length: 10 }, (_, index) => hex(1300 + index));
    for (const [index, changeId] of ids.entries()) {
      const attempt = `retained-end-${index}`, personId = `u_${String.fromCharCode(97 + index).repeat(26)}`;
      await admit(world, personId);
      const snapshot = await readPolicy(world.observer); assert(snapshot.status === "read");
      const request = { changeId, attempt, kind: "end-membership" as const, receiptKey: endKey(changeId), base: policyOf(snapshot.head).revision,
        change: { kind: "end-membership" as const, person: personId }, altered: [], reach: [], unresolved: [] };
      await next(world.store, () => [], head => reserveRequest(world, head, request));
      const plan = world.change.planFor(request), name = policyDocumentName(changeId, plan), bytes = world.change.documents[name]; assert(bytes);
      assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
      await next(world.store, () => [name], (head, docs) => installIntent(head, docs, { changeId, attempt, plan, change: request.change }));
      await next(world.store, head => commitMembershipEndDocuments(head, changeId), (head, docs) => commitMembershipEnd(head, docs,
        { attempt, changeId, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(1400 + index), at: now + index + 1 }));
    }
    for (const changeId of ids.slice(1, 7)) await next(world.store, extendEndDocuments, (head, docs) => sweepOrdinary(head, docs,
      { changeId, token: hex(1500 + ids.indexOf(changeId)) }));
    const eighthBefore = await readPolicy(world.observer); assert(eighthBefore.status === "read");
    const eighthBuilt = sweepOrdinary(eighthBefore.head, eighthBefore.documents, { changeId: ids[7]!, token: hex(1607) }); assert(eighthBuilt.status === "next");
    assert.equal(policyTransition(eighthBefore.head, eighthBuilt.head), "end", "finishing end 8 without dropping end 1 is accepted");
    const endOneKey = `policychange.${ids[0]}`, eighthCut = eighthBuilt.head.cut; assert(eighthCut);
    const { [endOneKey]: _removed, ...withoutEndOne } = eighthCut.changes;
    assert.equal(policyTransition(eighthBefore.head, { ...eighthBuilt.head, cut: { ...eighthCut, changes: withoutEndOne } }), undefined,
      "seven newer finished ends do not allow end 1 to leave");
    await next(world.store, extendEndDocuments, () => eighthBuilt);
    const control = await readPolicy(world.observer); assert(control.status === "read");
    assert.deepEqual(Object.keys(control.head.cut?.changes ?? {}).sort(), [cutKey, ...ids.map(id => `policychange.${id}`)].sort(),
      "the cut and all ten ends remain after end 8 finishes");
    await next(world.store, extendEndDocuments, (head, docs) => sweepOrdinary(head, docs, { changeId: ids[8]!, token: hex(1608) }));
    const finishAndCheck = async (changeId: string) => {
      const before = await readPolicy(world.observer); assert(before.status === "read");
      const built = sweepOrdinary(before.head, before.documents, { changeId, token: hex(1600 + ids.indexOf(changeId)) }); assert(built.status === "next");
      assert.equal(policyTransition(before.head, built.head), "end");
      if (changeId === ids[0]) {
        const cut = built.head.cut; assert(cut);
        const { [cutKey]: _cut, ...withoutCut } = cut.changes;
        assert.equal(policyTransition(before.head, { ...built.head, cut: { ...cut, changes: withoutCut } }), undefined,
          "a finished cut stays even behind eight newer finished ends");
      }
      await next(world.store, extendEndDocuments, () => built);
      const after = await readPolicy(world.observer); assert(after.status === "read"); assert.deepEqual(after.head, built.head);
      assert.deepEqual(Object.keys(after.head.cut?.changes ?? {}).sort(), Object.keys(before.head.cut?.changes ?? {}).sort(), "an extend removes no entries");
    };
    await finishAndCheck(ids[9]!);
    await finishAndCheck(ids[0]!);
    await next(world.store, settleDocuments, (head, docs) => settle(head, docs, { token: hex(1610), runs: [] }));
    const final = await readPolicy(world.observer); assert(final.status === "read");
    assert.deepEqual(Object.keys(final.head.cut?.changes ?? {}).sort(), [cutKey, ...ids.slice(2).map(id => `policychange.${id}`)].sort(),
      "the cut and ends 3 through 10 remain exactly");
  } finally { await world.tagged.close(); }
}

async function openFlagIsProved(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    /** Offers the head with the opposite `open` of one entry, then the builder's own head as the control. */
    const refuseThenLand = async (label: string, changeId: string, says: boolean, reads: (head: Parameters<PolicyWriteBuild>[0]) => readonly string[], build: CellBuild) => {
      const key = `policychange.${changeId}`, before = await readPolicy(world.observer); assert(before.status === "read");
      const answer = await writePolicyHead(world.store, { reads, build: (head, documents) => {
        const built = build(head, documents, undefined); if (built.status !== "next") return built;
        const cut = built.head.cut, entry = cut?.changes[key]; assert(cut && entry);
        assert.equal(entry.open, !says, `${label}: the builder says the opposite`);
        const altered = { ...built.head, cut: { ...cut, changes: { ...cut.changes, [key]: { ...entry, open: says } } } };
        assert.equal(policyTransition(head, altered), "end", `${label}: the head alone does not show it`);
        return { ...built, head: altered };
      } });
      assert.deepEqual(answer, { status: "unproved" }, label);
      const after = await readPolicy(world.observer); assert(after.status === "read");
      assert.equal(after.position.sequence, before.position.sequence, `${label}: nothing is appended`);
      const landed = await next(world.store, reads, build);
      assert.equal(landed.cut?.changes[key]?.open, !says, `${label}: control, the builder's own head lands`);
    };
    const cutId = hex(1701), endId = hex(1702), rule = cutRule(cutId), work = (n: number) => ({ principal: target, lifecycle: lifecycle(n), superseded: [], replace: false, readSteps: false });
    await installPlan(world, "cut", cutId, "open-cut", receiptKey(caller, "open-cut"), { kind: "cut", rule }, [target]);
    await refuseThenLand("a new cut with work left does not say closed", cutId, false, head => commitCutDocuments(head, cutId), (head, documents) => commitCut(head, documents, { attempt: "open-cut", changeId: cutId, rule,
      audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: rule },
      receipt: { v: 1, caller, requestId: "open-cut", inputDigest: hex(1701, 64), target: target.id, ruleId: cutId, revision: String(BigInt(policyOf(head).revision) + 1n), changed: true, affected: 1, at: now + 2 },
      altered: [target], obligations: [work(1701), work(1702)], decisions: [], token: hex(1711) }));
    await installPlan(world, "end-membership", endId, "open-end", endKey(endId), { kind: "end-membership", person: person.id }, []);
    await refuseThenLand("a new end that is not swept does not say closed", endId, false, head => commitMembershipEndDocuments(head, endId), (head, documents) => commitMembershipEnd(head, documents,
      { attempt: "open-end", changeId: endId, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(1712), at: now + 3 }));
    const read = await readPolicy(world.observer); assert(read.status === "read");
    const entry = read.head.cut?.changes[`policychange.${cutId}`]; assert(entry);
    const document = readPolicyChangeDocument(read.documents, entry.document, { space: read.head.space, incarnation: read.position.incarnation, changeId: cutId, kind: "cut", revision: entry.revision });
    assert(document.status === "read");
    const runs = [1701, 1702].map(n => { const record = openRecord([document.document], lifecycle(n)); assert(record && !("status" in record)); return completeRun(record); });
    await refuseThenLand("a settle that leaves work does not say closed", cutId, false, settleDocuments, (head, documents) => settle(head, documents, { token: hex(1713), runs: runs.slice(0, 1) }));
    await refuseThenLand("a settle that finishes a cut does not say open", cutId, true, settleDocuments, (head, documents) => settle(head, documents, { token: hex(1714), runs: runs.slice(1) }));
    await refuseThenLand("a swept mark that finishes an end does not say open", endId, true, extendEndDocuments, (head, documents) => sweepOrdinary(head, documents, { changeId: endId, token: hex(1715) }));
  } finally { await world.tagged.close(); }
}

async function repeatedPolicyCheckpoints(): Promise<void> {
  const run = async (maximum: 12 | 64) => {
    const own = await startHostedAuthFixture(`policy-progress-${maximum}`, 1);
    let tagged: Fixture | undefined;
    try {
      const ownAccount = own.accounts[0];
      if (ownAccount === undefined) throw new Error("progress fixture has no account");
      tagged = await fixture(own, ownAccount, { maxRetainedMessages: maximum });
      const world = await openPolicyTestWorld(tagged, ownAccount), checkpoints = new Set<number>(), answers: string[] = [];
      let last = 0;
      const write: WriteNext = async (store, reads, build, observe = false) => {
        const answer = observe ? await writePolicyHead(store, { reads, observe: head => brokerRecords(world.observer, head), build })
          : await writePolicyHead(store, { reads, build });
        assert.equal(answer.status, "landed");
        if (answer.status !== "landed") throw new Error("policy head did not land");
        answers.push(answer.status);
        assert(answer.position.sequence > last, "policy positions only rise"); last = answer.position.sequence;
        const observed = await readPolicy(world.observer); assert(observed.status === "read");
        assert.deepEqual([observed.head, observed.position], [answer.head, answer.position], "the second connection reads the answered head whole");
        assert.deepEqual(Object.keys(observed.documents).sort(), policyHeadDocuments(answer.head).sort(), "the second connection reads every named document and no other one");
        const info = await store.log.manager.streams.info(store.log.stream);
        assert(info.state.messages <= maximum, "the retained log stays within its place limit");
        const first = await store.log.manager.streams.getMessage(store.log.stream, { seq: info.state.first_seq });
        if (first?.header?.get(transitionHeader)?.startsWith("checkpoint:")) checkpoints.add(info.state.first_seq);
        return answer.head;
      };
      await cutToSettle(world, write);
      await endToSwept(world, write);
      for (let index = 0; index < 20; index++) await write(world.store, () => [], head => {
        const owner = `u_${"p".repeat(26)}`;
        return index % 2 === 0 ? setOwner(head, owner) : clearOwner(head, owner);
      });
      const final = await readPolicy(world.observer); assert(final.status === "read");
      const state = final.head.cut; assert(state);
      const records = await brokerRecords(world.observer, final.head);
      return { answers, revision: policyOf(final.head).revision, keys: {
        members: Object.keys(final.head.members).sort(), agents: Object.keys(final.head.agents).sort(), registrations: Object.keys(final.head.registrations).sort(),
        owners: Object.keys(final.head.owners ?? {}).sort(), rules: [...records.rules.keys()].sort(), receipts: [...records.receipts.keys()].sort(),
        reservations: Object.keys(state.reservations).sort(), intents: Object.keys(state.intents).sort(), changes: Object.keys(state.changes).sort(),
      }, checkpoints: checkpoints.size };
    } finally { await tagged?.close(); await own.close(); }
  };
  const compact = await run(12), control = await run(64);
  assert(compact.checkpoints > 1, "more than one checkpoint is written");
  assert.equal(control.checkpoints, 0, "the roomy control writes no checkpoint");
  assert.deepEqual([compact.answers, compact.revision, compact.keys], [control.answers, control.revision, control.keys],
    "compact and roomy runs have the same answers, revision and table keys");
}

async function unknownAfterCompaction(): Promise<void> {
  const run = async (label: string, landed: boolean, others: number, expected: "landed" | "unknown") => {
    const own = await startHostedAuthFixture(`policy-unknown-${label}`, 1);
    let tagged: Fixture | undefined;
    try {
      const ownAccount = own.accounts[0];
      if (ownAccount === undefined) throw new Error("unknown fixture has no account");
      tagged = await fixture(own, ownAccount);
      const world = await openPolicyTestWorld(tagged, ownAccount), nc = tagged.writer.nc, request = nc.request;
      const witness = tagged.placementAuthority.witness, begin = witness.begin.bind(witness);
      let injected = false, unsentReady = false, builds = 0;
      const otherWrites = async () => {
        for (let index = 0; index < others; index++) {
          const answer = await writePolicyHead(world.observer, { reads: () => [], build: head => setOwner(head, `u_${String.fromCharCode(109 + index).repeat(26)}`) });
          assert.equal(answer.status, "landed");
        }
        const history = await readRequestLog(world.observer.log), head = history.snapshot?.head; assert(head);
        assert.equal(await checkpointRequestLog(world.observer.log, history, { ...head, fence: head.fence + 1 },
          { kind: "control", epoch: world.observer.log.epoch }), "moved");
      };
      if (!landed) witness.begin = (previous, point) => {
        if (!injected) { unsentReady = true; return false; }
        return begin(previous, point);
      };
      nc.request = async function(subject, data, options) {
        if (injected || subject !== (landed ? tagged?.subject : `$JS.API.STREAM.INFO.${world.store.log.stream}`) || !landed && !unsentReady) {
          return request.call(this, subject, data, options);
        }
        if (landed) {
          await request.call(this, subject, data, options);
          injected = true; await otherWrites();
          throw new Error("withheld policy acknowledgement");
        }
        injected = true; await otherWrites();
        return request.call(this, subject, data, options);
      };
      let answer: PolicyWriteResult;
      try { answer = await writePolicyHead(world.store, { reads: () => [], build: head => { builds++; return setOwner(head, `u_${"z".repeat(26)}`); } }); }
      finally { nc.request = request; witness.begin = begin; }
      assert.equal(injected, true, "the independent writes and checkpoint were injected before classification");
      assert.equal(answer.status, expected);
      const after = await readPolicy(world.observer); assert(after.status === "read");
      const carriesOurs = Object.hasOwn(after.head.owners ?? {}, JSON.stringify(`u_${"z".repeat(26)}`));
      assert.equal(carriesOurs, landed || others === 1, "the retained head says whether our original or rebuilt policy change landed");
      if (!landed && others === 1) assert.deepEqual([answer.status, builds], ["landed", 2], "the other entry at our position makes shipped code rebuild and land");
      if (landed && others === 0) assert.equal(answer.status, "landed", "the point before the checkpoint still classifies our entry");
      if (landed && others === 1) assert.deepEqual([answer.status, builds], ["unknown", 1], "an entry between ours and the checkpoint makes our compacted acknowledgement unknown");
      if (!landed && others === 2) assert.deepEqual([answer.status, builds], ["unknown", 1], "two other entries before the checkpoint leave the unsent write unknown");
      return answer.status;
    } finally { await tagged?.close(); await own.close(); }
  };
  assert.deepEqual([
    await run("landed-next-checkpoint", true, 0, "landed"),
    await run("landed-other-checkpoint", true, 1, "unknown"),
    await run("unsent-other-checkpoint", false, 1, "landed"),
    await run("unsent-two-checkpoint", false, 2, "unknown"),
  ], ["landed", "unknown", "landed", "unknown"]);
}

async function policyBesideOpenMarker(): Promise<void> {
  const run = async (label: string, maximum: number, refuse: boolean) => {
    const own = await startHostedAuthFixture(`policy-marker-${label}`, 1);
    let tagged: Fixture | undefined;
    try {
      const ownAccount = own.accounts[0];
      if (ownAccount === undefined) throw new Error("marker fixture has no account");
      ({ f: tagged } = await effectFixture(own, ownAccount, neutralSave, { maxRetainedMessages: maximum }));
      const world = await openPolicyTestWorld(tagged, ownAccount);
      const owned = await writePolicyHead(world.store, { reads: () => [], build: head => setOwner(head, `u_${"p".repeat(26)}`) });
      assert.equal(owned.status, "landed"); assert(owned.status === "landed");
      const original = await tagged.register(person, policyOf(owned.head).revision), basis = await pin(tagged), nc = tagged.writer.nc, request = nc.request;
      nc.request = function(subject, data, options) {
        if (subject === tagged?.subject && options?.headers?.get(transitionHeader)?.startsWith("save:")) throw new Error("save withheld");
        return request.call(this, subject, data, options);
      };
      try { assert.equal((await decide(tagged, original, basis)).kind, "unresolved"); }
      finally { nc.request = request; }
      const marker = await tagged.read(), witness = tagged.placementAuthority.witness;
      witness.certifyDrained(marker.position + 1, world.store.log.epoch);
      const before = await readPolicy(world.observer); assert(before.status === "read");
      const beforeLog = await world.store.log.manager.streams.info(world.store.log.stream);
      const changeId = hex(1900), document = encodePolicyChangeDocument({ v: 1, space: before.head.space, incarnation: before.position.incarnation,
        changeId, kind: "end-membership", base: "1", revision: "2", at: now, affected: 0, obligations: [], decisions: [], decisionsServed: true,
        unresolved: [], keys: [{ person: `u_${"s".repeat(26)}`, open: false, swept: true }] }, hex(1900));
      const build = (head: Parameters<PolicyWriteBuild>[0]) => {
        const built = setOwner(head, `u_${"s".repeat(26)}`);
        return built.status === "next" ? { ...built, documents: { [document.name]: document.bytes } } : built;
      };
      if (refuse) tagged.placementAuthority.beforeAccept = async cut => {
        if (cut.kind === "checkpoint") witness.restore({ ...witness.snapshot(), drained: [] });
      };
      let result: PolicyWriteResult;
      try { result = await writePolicyHead(world.store, { reads: () => [], build }); }
      finally { tagged.placementAuthority.beforeAccept = undefined; }
      const after = await readPolicy(world.observer); assert(after.status === "read");
      const documentRead = await world.observer.policy.readDocuments([document.name]); assert(documentRead.status === "read");
      if (refuse) {
        assert.equal(result.status, "unavailable");
        assert.deepEqual([after.head, after.position], [before.head, before.position], "the refused checkpoint leaves the head unchanged");
        assert.equal((await world.store.log.manager.streams.info(world.store.log.stream)).state.last_seq, beforeLog.state.last_seq, "the refused checkpoint appends no log entry");
        assert(documentRead.documents[document.name], "the second stream may hold the document that no head names");
        witness.certifyDrained(before.position.sequence + 1, world.store.log.epoch);
        result = await writePolicyHead(world.store, { reads: () => [], build });
        assert.equal(result.status, "landed");
        assert(result.status === "landed");
        assert.equal(result.position.sequence, before.position.sequence + 2, "with the exclusion the checkpoint and policy entry land");
        const history = await readRequestLog(world.observer.log);
        assert.equal(history.rows.get(original.attempt)?.slots, 3, "the checkpoint keeps the save's three promised entries");
      } else {
        assert.equal(result.status, "landed");
        assert(result.status === "landed");
        assert.equal(result.position.sequence, before.position.sequence + 1, "the roomy log takes the policy entry directly after the marker");
      }
      return result.status;
    } finally { await tagged?.close(); await own.close(); }
  };
  assert.deepEqual([await run("compact", 11, true), await run("roomy", 12, false)], ["landed", "landed"]);
}

async function selectiveDocumentFaults(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    const changeId = hex(600), attempt = "missing-plan", rule = cutRule(changeId);
    const snapshot = await readPolicy(world.observer); assert(snapshot.status === "read");
    const request = { changeId, attempt, kind: "cut" as const, receiptKey: receiptKey(caller, "missing-plan"), base: policyOf(snapshot.head).revision,
      change: { kind: "cut" as const, rule }, altered: [], reach: [target], unresolved: [] };
    await next(world.store, () => [], (head, _docs, records) => reserveRequest(world, head, request, records), true);
    const plan = world.change.planFor(request), name = policyDocumentName(changeId, plan);
    const missing = await writePolicyHead(world.store, { reads: () => [name], build: (head, documents) => installIntent(head, documents,
      { changeId, attempt, plan, change: request.change }) });
    assert.deepEqual(missing, { status: "unreadable", changeId }, "a missing required plan returns the builder's unreadable answer");
    const after = await readPolicy(world.observer); assert(after.status === "read");
    assert.equal(after.position.sequence, snapshot.position.sequence + 1, "only the reservation was appended");
    const planBytes = world.change.documents[name]; assert(planBytes);
    const unprovedIntent = await writePolicyHead(world.store, { reads: () => [], build: (head, documents) => installIntent(head,
      { ...documents, [name]: planBytes }, { changeId, attempt, plan, change: request.change }) });
    assert.equal(unprovedIntent.status, "unproved", "the driver refuses a new intent whose plan was never stored even when the builder receives its bytes");

    const openId = hex(610), openAttempt = "other-open", openSnapshot = await readPolicy(world.observer); assert(openSnapshot.status === "read");
    const openRule = cutRule(openId), openRequest = { changeId: openId, attempt: openAttempt, kind: "cut" as const,
      receiptKey: receiptKey(caller, "other-open"), base: policyOf(openSnapshot.head).revision, change: { kind: "cut" as const, rule: openRule },
      altered: [target], reach: [target], unresolved: [] };
    await next(world.store, () => [], head => reserveRequest(world, head, openRequest));
    const openPlan = world.change.planFor(openRequest), openPlanName = policyDocumentName(openId, openPlan), openPlanBytes = world.change.documents[openPlanName]; assert(openPlanBytes);
    assert.equal(await world.store.policy.putDocument(openPlanName, openPlanBytes), "stored");
    await next(world.store, () => [openPlanName], (head, documents) => installIntent(head, documents,
      { changeId: openId, attempt: openAttempt, plan: openPlan, change: openRequest.change }));
    await next(world.store, head => commitCutDocuments(head, openId), (head, documents) => commitCut(head, documents, { attempt: openAttempt, changeId: openId,
      rule: openRule, audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: openRule },
      receipt: { v: 1, caller, requestId: "other-open", inputDigest: hex(610, 64), target: target.id, ruleId: openId,
        revision: String(BigInt(policyOf(head).revision) + 1n), changed: true, affected: 1, at: now + 2 }, altered: [target],
      obligations: [{ principal: target, lifecycle: lifecycle(61), superseded: [], replace: false, readSteps: false }], decisions: [], token: hex(610) }));
    const openHead = await readPolicy(world.observer); assert(openHead.status === "read");
    const openEntry = openHead.head.cut?.changes[`policychange.${openId}`]; assert(openEntry);
    const openName = policyDocumentName(openId, openEntry.document), openBytes = openHead.documents[openName]; assert(openBytes);
    const openDocument = readPolicyChangeDocument(openHead.documents, openEntry.document, { space: openHead.head.space,
      incarnation: openHead.position.incarnation, changeId: openId, kind: "cut", revision: openEntry.revision }); assert(openDocument.status === "read");
    const openPolicyRecord = openRecord([openDocument.document], lifecycle(61)); assert(openPolicyRecord && !("status" in openPolicyRecord));
    const run = completeRun(openPolicyRecord);
    const nc = world.tagged.writer.nc, requestRead = nc.request;
    const breakRead = async (mode: "missing" | "broken", selected: string, runCase: () => Promise<PolicyWriteResult>) => {
      let matched = 0;
      nc.request = function(subject, data, options) {
        if (subject === `$JS.API.STREAM.MSG.GET.KV_cotal_policy_documents_${account.space}` && data instanceof Uint8Array
          && Buffer.from(data).toString().includes(selected)) { matched++; return mode === "missing"
            ? requestRead.call(this, subject, new TextEncoder().encode(JSON.stringify({ last_by_subj: `$KV.cotal_policy_documents_${account.space}.absent` })), options)
            : Promise.reject(new Error("fixture broke the leader document read")); }
        return requestRead.call(this, subject, data, options);
      };
      try { return { answer: await runCase(), matched }; } finally { nc.request = requestRead; }
    };
    const beforeSettle = openHead.position.sequence;
    const missingSettle = await breakRead("missing", openName, () => writePolicyHead(world.store, { reads: settleDocuments,
      build: (head, documents) => settle(head, documents, { token: hex(611), runs: [run] }) }));
    assert.deepEqual(missingSettle, { answer: { status: "unreadable", changeId: openId }, matched: 1 });
    let builds = 0;
    const brokenSettle = await breakRead("broken", openName, () => writePolicyHead(world.store, { reads: settleDocuments,
      build: (head, documents) => { builds++; return settle(head, documents, { token: hex(612), runs: [run] }); } }));
    assert.deepEqual([brokenSettle.answer.status, brokenSettle.matched, builds], ["unavailable", 1, 0]);
    const afterSettle = await readPolicy(world.observer); assert(afterSettle.status === "read"); assert.equal(afterSettle.position.sequence, beforeSettle);
    const healthyPolicy = await readPolicy(world.store); assert(healthyPolicy.status === "read", "control: the writer reads the policy with no fault");
    let policyMatches = 0;
    nc.request = function(subject, data, options) {
      if (subject === `$JS.API.STREAM.MSG.GET.KV_cotal_policy_documents_${account.space}` && data instanceof Uint8Array
        && Buffer.from(data).toString().includes(openName)) { policyMatches++; return Promise.reject(new Error("fixture broke the policy read")); }
      return requestRead.call(this, subject, data, options);
    };
    try { assert.deepEqual(await readPolicy(world.store), { status: "unavailable" }); }
    finally { nc.request = requestRead; }
    assert.equal(policyMatches, 1, "the writer policy read matched the selected open change once");

    const endBeside = async (n: number, mode: "missing" | "broken") => {
      const endChangeId = hex(n), endAttempt = `end-beside-${mode}`, at = await readPolicy(world.observer); assert(at.status === "read");
      const endedPerson = mode === "missing" ? `u_${"m".repeat(26)}` : `u_${"n".repeat(26)}`;
      await admit(world, endedPerson);
      const endRequest = { changeId: endChangeId, attempt: endAttempt, kind: "end-membership" as const, receiptKey: endKey(endChangeId),
        base: policyOf(at.head).revision, change: { kind: "end-membership" as const, person: endedPerson },
        altered: [], reach: [], unresolved: [] };
      await next(world.store, () => [], head => reserveRequest(world, head, endRequest));
      const endPlan = world.change.planFor(endRequest), endPlanName = policyDocumentName(endChangeId, endPlan), endPlanBytes = world.change.documents[endPlanName]; assert(endPlanBytes);
      assert.equal(await world.store.policy.putDocument(endPlanName, endPlanBytes), "stored");
      await next(world.store, () => [endPlanName], (head, documents) => installIntent(head, documents,
        { changeId: endChangeId, attempt: endAttempt, plan: endPlan, change: endRequest.change }));
      const landed = await breakRead(mode, openName, () => writePolicyHead(world.store, { reads: head => commitMembershipEndDocuments(head, endChangeId),
        build: (head, documents) => commitMembershipEnd(head, documents, { attempt: endAttempt, changeId: endChangeId, altered: [], obligations: [], decisions: [],
          unresolved: [], token: hex(n), at: now + n }) }));
      assert.deepEqual([landed.answer.status, landed.matched], ["landed", 0], `an end does not read another change whose document is ${mode}`);
    };
    await endBeside(620, "missing");
    await endBeside(621, "broken");

    const endId = hex(601), endAttempt = "missing-inputs", endSnapshot = await readPolicy(world.observer); assert(endSnapshot.status === "read");
    const inputBytes = new TextEncoder().encode("comparison inputs"), inputs = policyDocumentLocator(hex(601), inputBytes);
    assert.equal(await world.store.policy.putDocument(policyDocumentName(endId, inputs), inputBytes), "stored");
    const endRequest = { changeId: endId, attempt: endAttempt, kind: "end-membership" as const, receiptKey: endKey(endId), base: policyOf(endSnapshot.head).revision,
      change: { kind: "end-membership" as const, person: person.id }, altered: [caller], reach: [caller], unresolved: [target] };
    await next(world.store, () => [], head => reserveRequest(world, head, endRequest));
    const endPlan = world.change.planFor(endRequest), endPlanName = policyDocumentName(endId, endPlan), endPlanBytes = world.change.documents[endPlanName]; assert(endPlanBytes);
    assert.equal(await world.store.policy.putDocument(endPlanName, endPlanBytes), "stored");
    await next(world.store, () => [endPlanName], (head, documents) => installIntent(head, documents,
      { changeId: endId, attempt: endAttempt, plan: endPlan, change: endRequest.change }));
    await next(world.store, head => commitMembershipEndDocuments(head, endId), (head, documents) => commitMembershipEnd(head, documents,
      { attempt: endAttempt, changeId: endId, altered: [caller], obligations: [], decisions: [caller], unresolved: [target], inputs, token: hex(601), at: now + 601 }));
    const committed = await readPolicy(world.observer); assert(committed.status === "read");
    const entry = committed.head.cut?.changes[`policychange.${endId}`]; assert(entry);
    const inputsName = policyDocumentName(endId, inputs);
    let inputFaults = 0;
    nc.request = function(subject, data, options) {
      if (subject === `$JS.API.STREAM.MSG.GET.KV_cotal_policy_documents_${account.space}` && data instanceof Uint8Array
        && Buffer.from(data).toString().includes(inputsName)) { inputFaults++; return Promise.reject(new Error("fixture broke the inputs read")); }
      return requestRead.call(this, subject, data, options);
    };
    try {
      assert.deepEqual(await world.store.policy.readDocuments([inputsName]), { status: "unavailable" }, "the selected inputs read fails while the hook is installed");
      const settled = await writePolicyHead(world.store, { reads: settleDocuments, build: (head, documents) => settle(head, documents,
        { token: hex(602), runs: [], servedRevision: entry.revision }) });
      assert.equal(settled.status, "landed", "a settle does not read or re-prove an existing end's inputs");
      const sweptResult = await writePolicyHead(world.store, { reads: extendEndDocuments, build: (head, documents) => sweepOrdinary(head,
        documents, { changeId: endId, token: hex(603) }) });
      assert.equal(sweptResult.status, "landed", "work on an existing end does not read or re-prove its inputs");
      assert.equal(inputFaults, 1, "only the control read asked for the inputs document");
    } finally { nc.request = requestRead; }

    const missingId = hex(604), missingAttempt = "never-stored-inputs", missingSnapshot = await readPolicy(world.observer); assert(missingSnapshot.status === "read");
    const missingInputs = policyDocumentLocator(hex(604), new TextEncoder().encode("never stored"));
    const missingRequest = { changeId: missingId, attempt: missingAttempt, kind: "end-membership" as const, receiptKey: endKey(missingId),
      base: policyOf(missingSnapshot.head).revision, change: { kind: "end-membership" as const, person: `u_${"z".repeat(26)}` }, altered: [], reach: [], unresolved: [target] };
    await admit(world, missingRequest.change.person);
    await next(world.store, () => [], head => reserveRequest(world, head, missingRequest));
    const missingPlan = world.change.planFor(missingRequest), missingPlanName = policyDocumentName(missingId, missingPlan), missingPlanBytes = world.change.documents[missingPlanName]; assert(missingPlanBytes);
    assert.equal(await world.store.policy.putDocument(missingPlanName, missingPlanBytes), "stored");
    await next(world.store, () => [missingPlanName], (head, documents) => installIntent(head, documents,
      { changeId: missingId, attempt: missingAttempt, plan: missingPlan, change: missingRequest.change }));
    const beforeMissing = await readPolicy(world.observer); assert(beforeMissing.status === "read");
    const unproved = await writePolicyHead(world.store, { reads: head => commitMembershipEndDocuments(head, missingId), build: (head, documents) => commitMembershipEnd(head, documents,
      { attempt: missingAttempt, changeId: missingId, altered: [], obligations: [], decisions: [], unresolved: [target], inputs: missingInputs, token: hex(604), at: now + 604 }) });
    assert.equal(unproved.status, "unproved", "a new end whose inputs were never stored is not appended");
    const afterMissing = await readPolicy(world.observer); assert(afterMissing.status === "read");
    assert.equal(afterMissing.position.sequence, beforeMissing.position.sequence);
  } finally { await world.tagged.close(); }
}

async function transitionsRefuseDamage(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    const accept = async (label: string, reads: (head: Parameters<PolicyWriteBuild>[0]) => readonly string[], build: CellBuild) => {
      const before = await readPolicy(world.observer); assert(before.status === "read");
      const after = await next(world.store, reads, build);
      assert.ok(policyTransition(before.head, after), label);
      return after;
    };
    const marksBase = await readPolicy(world.observer); assert(marksBase.status === "read");
    await accept("f: started", () => [], head => setStartedMark(head, edgeMark));
    await completeEmptyStart(world, edgeMark);
    await accept("f: forbid after completed start", () => [], setForbidMarker);
    await accept("g: owner added", () => [], head => setOwner(head, person.id));
    await accept("g: owner removed", () => [], head => clearOwner(head, person.id));
    assert.deepEqual(setForbidMarker(marksBase.head), { status: "no-commit" }, "f: forbid cannot precede completion");
    const otherMember = `u_${"b".repeat(26)}`;
    const cutId = hex(70), cutAttempt = "transition-cut", rule = cutRule(cutId), cutReceipt = receiptKey(caller, "transition-cut");
    const beforeCut = await readPolicy(world.observer); assert(beforeCut.status === "read");
    const cutRequest = { changeId: cutId, attempt: cutAttempt, kind: "cut" as const, receiptKey: cutReceipt, base: policyOf(beforeCut.head).revision,
      change: { kind: "cut" as const, rule }, altered: [], reach: [target], unresolved: [] };
    await accept("a: reservation", () => [], head => reserveRequest(world, head, cutRequest));
    const cutPlan = world.change.planFor(cutRequest), cutPlanName = policyDocumentName(cutId, cutPlan), cutPlanBytes = world.change.documents[cutPlanName]; assert(cutPlanBytes);
    assert.equal(await world.store.policy.putDocument(cutPlanName, cutPlanBytes), "stored");
    await accept("b: intent", () => [cutPlanName], (head, documents) => installIntent(head, documents, { changeId: cutId, attempt: cutAttempt, plan: cutPlan, change: cutRequest.change }));
    await accept("c: cut", head => commitCutDocuments(head, cutId), (head, documents) => commitCut(head, documents, { attempt: cutAttempt, changeId: cutId, rule,
      audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: rule },
      receipt: { v: 1, caller, requestId: "transition-cut", inputDigest: hex(70, 64), target: target.id, ruleId: cutId,
        revision: String(BigInt(policyOf(head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(270) }));
    const end = async (n: number) => {
      const changeId = hex(n), attempt = `transition-end-${n}`, snapshot = await readPolicy(world.observer); assert(snapshot.status === "read");
      const request = { changeId, attempt, kind: "end-membership" as const, receiptKey: endKey(changeId), base: policyOf(snapshot.head).revision,
        change: { kind: "end-membership" as const, person: person.id }, altered: [], reach: [caller], unresolved: [] };
      await accept(`a: end reservation ${n}`, () => [], head => reserveRequest(world, head, request));
      const plan = world.change.planFor(request), name = policyDocumentName(changeId, plan), bytes = world.change.documents[name]; assert(bytes);
      assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
      await accept(`b: end intent ${n}`, () => [name], (head, documents) => installIntent(head, documents, { changeId, attempt, plan, change: request.change }));
      return accept(`d: end commit ${n}`, head => commitMembershipEndDocuments(head, changeId), (head, documents) => commitMembershipEnd(head, documents,
        { attempt, changeId, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(200 + n), at: now + n }));
    };
    await end(71);
    await admit(world, person.id, "interval-2");
    const twoEnds = await end(72);
    assert.equal(twoEnds.cut?.changes[`policychange.${hex(71)}`]?.later, true, "the second end marks the earlier open end later");
    await accept("e: work closes an end", extendEndDocuments, (head, documents) => sweepOrdinary(head, documents, { changeId: hex(72), token: hex(372) }));

    const extraEndId = hex(77), extraAttempt = "other-member-damage", extraSnapshot = await readPolicy(world.observer); assert(extraSnapshot.status === "read");
    const extraRequest = { changeId: extraEndId, attempt: extraAttempt, kind: "end-membership" as const, receiptKey: endKey(extraEndId),
      base: policyOf(extraSnapshot.head).revision, change: { kind: "end-membership" as const, person: person.id }, altered: [], reach: [caller], unresolved: [] };
    await admit(world, person.id, "interval-3");
    await next(world.store, () => [], head => reserveRequest(world, head, extraRequest));
    const extraPlan = world.change.planFor(extraRequest), extraName = policyDocumentName(extraEndId, extraPlan), extraBytes = world.change.documents[extraName]; assert(extraBytes);
    assert.equal(await world.store.policy.putDocument(extraName, extraBytes), "stored");
    await next(world.store, () => [extraName], (head, documents) => installIntent(head, documents,
      { changeId: extraEndId, attempt: extraAttempt, plan: extraPlan, change: extraRequest.change }));
    const beforeExtra = await readPolicy(world.observer); assert(beforeExtra.status === "read");
    const extraControl = commitMembershipEnd(beforeExtra.head, beforeExtra.documents, { attempt: extraAttempt, changeId: extraEndId, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(377), at: now + 77 });
    assert.equal(extraControl.status, "next"); assert(extraControl.status === "next");
    assert.equal(policyTransition(beforeExtra.head, extraControl.head), "end", "the end commit control is accepted");
    await assert.rejects(() => writePolicyHead(world.store, { reads: head => commitMembershipEndDocuments(head, extraEndId), build: () => ({ ...extraControl,
      head: { ...extraControl.head, members: { ...extraControl.head.members, [JSON.stringify(otherMember)]: null } } }) }), /ChannelTagTransitionUnproved/,
    "an end commit that also nulls another member is refused");
    const afterExtra = await readPolicy(world.observer); assert(afterExtra.status === "read"); assert.equal(afterExtra.position.sequence, beforeExtra.position.sequence);
    await next(world.store, head => commitMembershipEndDocuments(head, extraEndId), () => extraControl);

    const reject = async (label: string, build: PolicyWriteBuild, edit: (head: Parameters<PolicyWriteBuild>[0]) => Parameters<PolicyWriteBuild>[0]) => {
      const before = await readPolicy(world.observer); assert(before.status === "read");
      const control = build(before.head, before.documents, undefined); assert.equal(control.status, "next", `${label}: builder control is accepted`);
      if (control.status !== "next") return;
      assert.ok(policyTransition(before.head, control.head), `${label}: transition control is accepted`);
      await assert.rejects(() => writePolicyHead(world.store, { reads: () => [], build: () => ({ ...control, head: edit(control.head) }) }), /ChannelTagTransitionUnproved/, label);
      const after = await readPolicy(world.observer); assert(after.status === "read");
      assert.equal(after.position.sequence, before.position.sequence, `${label}: no entry was appended`);
    };
    const without = <T>(rows: Record<string, T>, key: string) => Object.fromEntries(Object.entries(rows).filter(([name]) => name !== key));
    const editCut = (head: Parameters<PolicyWriteBuild>[0], edit: (cut: NonNullable<Parameters<PolicyWriteBuild>[0]["cut"]>) => NonNullable<Parameters<PolicyWriteBuild>[0]["cut"]>) => {
      if (head.cut === undefined) throw new Error("head has no cut state");
      return { ...head, cut: edit(head.cut) };
    };
    const recordsBase = await readPolicy(world.observer); assert(recordsBase.status === "read");
    const records = await brokerRecords(world.observer, recordsBase.head);
    const reservationBuild = (head: RegistrationHead) => reserveChange(head, { v: 1, changeId: hex(799), attempt: "damage-control", kind: "cut",
      receiptKey: receiptKey(caller, "damage-control"), base: policyOf(head).revision, deadline: logTime(world.store.log) + 799 }, logTime(world.store.log), records);
    const workBuild = (head: Parameters<PolicyWriteBuild>[0], documents: Parameters<PolicyWriteBuild>[1]) => sweepOrdinary(head, documents,
      { changeId: extraEndId, token: hex(799) });
    await reject("a cut entry leaves during work", workBuild, head => editCut(head, cut => ({ ...cut, changes: without(cut.changes, `policychange.${cutId}`) })));
    await reject("an end leaves without eight newer finished ends", workBuild, head => editCut(head, cut => ({ ...cut, changes: without(cut.changes, `policychange.${hex(71)}`) })));
    await reject("an end closes without another document", workBuild, head => editCut(head, cut => {
      const key = `policychange.${hex(71)}`, entry = cut.changes[key]; if (entry === undefined) throw new Error("end 71 is absent");
      return { ...cut, changes: { ...cut.changes, [key]: { ...entry, open: false } } };
    }));
    const tokenHead = await readPolicy(world.observer); assert(tokenHead.status === "read");
    const tokenKey = `policychange.${hex(71)}`, tokenEntry = tokenHead.head.cut?.changes[tokenKey]; assert(tokenEntry);
    const oldName = policyDocumentName(hex(71), tokenEntry.document), tokenBytes = tokenHead.documents[oldName]; assert(tokenBytes);
    const newLocator = { ...tokenEntry.document, token: hex(1799) }, newName = policyDocumentName(hex(71), newLocator);
    assert.equal(await world.store.policy.putDocument(newName, tokenBytes), "stored");
    const tokenControl = editCut(tokenHead.head, cut => ({ ...cut, changes: { ...cut.changes, [tokenKey]: { ...tokenEntry, document: newLocator } } }));
    assert.equal(policyTransition(tokenHead.head, tokenControl), "end", "the same open bytes under another token are accepted");
    await reject("an end closes with the same document bytes under another token", workBuild, head => editCut(head, cut => {
      const entry = cut.changes[tokenKey]; if (entry === undefined) throw new Error("end 71 is absent");
      return { ...cut, changes: { ...cut.changes, [tokenKey]: { ...entry, open: false, document: newLocator } } };
    }));
    await reject("the record tip leaves", reservationBuild, head => editCut(head, ({ records: _records, ...cut }) => cut));
    await reject("the record count rises in a reservation", reservationBuild, head => editCut(head, cut => ({ ...cut, records: { ...cut.records!, n: cut.records!.n + 1 } })));
    await reject("the revision rises by two", head => setOwner(head, `u_${"h".repeat(26)}`), head => ({ ...head, policy: { ...policyOf(head), revision: String(BigInt(policyOf(head).revision) + 1n) } }));
    await reject("another member ends", reservationBuild, head => ({ ...head, members: { ...head.members, [JSON.stringify(`u_${"b".repeat(26)}`)]: null } }));
    await reject("a changed registration", reservationBuild, head => ({ ...head, registrations: { ...head.registrations, foreign: { v: 1, operationId: "00000000-03e8-7000-8000-000000000099",
      writer: null, input: null, ceiling: "cap", selectedAt: 1000, attempt: "00000000-0000-4000-8000-000000000099", owner: "owner", fence: head.fence } } }));
    await reject("changed now", reservationBuild, head => ({ ...head, now: (head.now ?? 0) + 1 }));
    await reject("malformed owners", head => setOwner(head, `u_${"i".repeat(26)}`), head => ({ ...head, owners: { bad: true } }));
    const current = await readPolicy(world.observer); assert(current.status === "read");
    const endEntryKey = `policychange.${hex(71)}`, endEntry = current.head.cut?.changes[endEntryKey]; assert(endEntry);
    await reject("an entry changes kind", reservationBuild, head => editCut(head, cut => ({ ...cut, changes: { ...cut.changes,
      [endEntryKey]: { kind: "cut", revision: endEntry.revision, document: endEntry.document, open: endEntry.open } } })));
    await reject("an entry changes revision", reservationBuild, head => editCut(head, cut => ({ ...cut, changes: { ...cut.changes,
      [endEntryKey]: { ...endEntry, revision: String(BigInt(endEntry.revision) + 1n) } } })));
    await reject("an entry changes person", reservationBuild, head => editCut(head, cut => ({ ...cut, changes: { ...cut.changes,
      [endEntryKey]: { ...endEntry, person: `u_${"b".repeat(26)}` } } })));
    await reject("later goes away", reservationBuild, head => editCut(head, cut => ({ ...cut, changes: { ...cut.changes,
      [endEntryKey]: (() => { const { later: _later, ...rest } = endEntry; return rest; })() } })));
    const setup = await readPolicy(world.observer); assert(setup.status === "read");
    const badId = hex(73), badAttempt = "transition-bad", badRule = cutRule(badId), badReceipt = receiptKey(caller, "transition-bad");
    const badRequest = { changeId: badId, attempt: badAttempt, kind: "cut" as const, receiptKey: badReceipt, base: policyOf(setup.head).revision,
      change: { kind: "cut" as const, rule: badRule }, altered: [], reach: [target], unresolved: [] };
    const clock = logTime(world.store.log), reservation = world.change.reservationOf(badRequest, setup.head, clock), reserved = reserveChange(setup.head, reservation, clock, records); assert(reserved.status === "next");
    const badReservationKey = reservationKey(badId);
    await assert.rejects(() => writePolicyHead(world.store, { reads: () => [], build: () => ({ ...reserved,
      head: editCut(reserved.head, cut => ({ ...cut, reservations: { ...cut.reservations,
        [badReservationKey]: { ...reservation, base: String(BigInt(reservation.base) + 1n) } } })) }) }), /ChannelTagTransitionUnproved/,
    "a reservation at another base is refused");
    await next(world.store, () => [], (head, _docs, observed) => reserveChange(head, reservation, logTime(world.store.log), observed), true);
    const plan = world.change.planFor(badRequest), planName = policyDocumentName(badId, plan), planBytes = world.change.documents[planName]; assert(planBytes);
    assert.equal(await world.store.policy.putDocument(planName, planBytes), "stored");
    const reservedRead = await readPolicy(world.observer); assert(reservedRead.status === "read");
    const intent = installIntent(reservedRead.head, { [planName]: planBytes }, { changeId: badId, attempt: badAttempt, plan, change: badRequest.change }); assert(intent.status === "next");
    const intentKeyName = intentKey(badId);
    const installedIntent = intent.head.cut?.intents[intentKeyName]; assert(installedIntent?.kind === "cut");
    const { rule: _cutDigest, ...endFields } = installedIntent;
    await assert.rejects(() => writePolicyHead(world.store, { reads: () => [planName], build: () => ({ ...intent,
      head: editCut(intent.head, cut => ({ ...cut, intents: { ...cut.intents, [intentKeyName]: { ...installedIntent, receiptKey: receiptKey(caller, "other-request") } } })) }) }),
    /ChannelTagTransitionUnproved/, "an intent whose receipt differs from its reservation is refused");
    await assert.rejects(() => writePolicyHead(world.store, { reads: () => [planName], build: () => ({ ...intent,
      head: editCut(intent.head, cut => ({ ...cut, intents: { ...cut.intents, [intentKeyName]: { ...installedIntent,
        base: String(BigInt(policyOf(reservedRead.head).revision) + 1n) } } })) }) }), /ChannelTagTransitionUnproved/,
    "a new intent whose base is not the head revision is refused");
    await assert.rejects(() => writePolicyHead(world.store, { reads: () => [planName], build: () => ({ ...intent,
      head: editCut(intent.head, cut => ({ ...cut, intents: { ...cut.intents, [intentKeyName]: { ...endFields,
        kind: "end-membership", person: person.id, interval: "interval-3", receiptKey: endKey(badId) } } })) }) }), /ChannelTagTransitionUnproved/,
    "a new intent whose kind differs from its reservation is refused");
    await next(world.store, () => [planName], (head, documents) => installIntent(head, documents, { changeId: badId, attempt: badAttempt, plan, change: badRequest.change }));
    const intendedRead = await readPolicy(world.observer); assert(intendedRead.status === "read");
    const validCommit = commitCut(intendedRead.head, intendedRead.documents, { attempt: badAttempt, changeId: badId, rule: badRule,
      audit: { v: 1, seq: (intendedRead.head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: badRule },
      receipt: { v: 1, caller, requestId: "transition-bad", inputDigest: hex(73, 64), target: target.id, ruleId: badId,
        revision: String(BigInt(policyOf(intendedRead.head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(273) }, records);
    assert(validCommit.status === "next");
    const oldIntent = intendedRead.head.cut?.intents[intentKeyName]; assert(oldIntent);
    await assert.rejects(() => writePolicyHead(world.store, { reads: head => commitCutDocuments(head, badId), build: () => ({ ...validCommit,
      head: editCut(validCommit.head, cut => ({ ...cut, intents: { ...cut.intents, [intentKeyName]: oldIntent } })) }) }), /ChannelTagTransitionUnproved/,
    "a commit whose intent stays is refused");
    const otherRule = { ...badRule, which: { kind: "channel" as const, id: "work.other" } };
    const tip = validCommit.head.cut?.records; assert(tip);
    const oldNameForRecord = policyDocumentName(tip.changeId, tip.document);
    const committedRule = readPolicyRecord(validCommit.head, tip, validCommit.documents[oldNameForRecord]!).cut; assert(committedRule);
    const badRecord = encodePolicyRecord(intendedRead.head, badId, tip.document.token, { cut: { ...committedRule, audit: { ...committedRule.audit, after: otherRule } } });
    assert.deepEqual(await writePolicyHead(world.store, { reads: head => commitCutDocuments(head, badId), build: () => ({ ...validCommit,
      documents: { ...without(validCommit.documents, oldNameForRecord), [badRecord.name]: badRecord.bytes },
      head: editCut(validCommit.head, cut => ({ ...cut, records: badRecord.tip })) }) }), { status: "unproved" }, "a cut whose rule differs from its intent is refused");
    const endIntent = { ...endFields, kind: "end-membership" as const, person: person.id, interval: "interval-3", receiptKey: endKey(badId) };
    const endBefore = editCut(intendedRead.head, cut => ({ ...cut, intents: { ...cut.intents, [intentKeyName]: endIntent } }));
    assert.equal(policyTransition(intendedRead.head, validCommit.head), "end", "the cut commit control is accepted");
    assert.equal(policyTransition(endBefore, validCommit.head), undefined, "the same cut commit whose before-head intent is an end is refused");

    const movedId = hex(75), movedAttempt = "moved-reservation", movedRule = cutRule(movedId), movedReceipt = receiptKey(caller, "moved-reservation");
    const movedStart = await readPolicy(world.observer); assert(movedStart.status === "read");
    const oldRequest = { changeId: movedId, attempt: movedAttempt, kind: "cut" as const, receiptKey: movedReceipt, base: policyOf(movedStart.head).revision,
      change: { kind: "cut" as const, rule: movedRule }, altered: [], reach: [target], unresolved: [] };
    await next(world.store, () => [], (head, _docs, observed) => reserveRequest(world, head, oldRequest, observed), true);
    const oldPlan = world.change.planFor(oldRequest), oldPlanName = policyDocumentName(movedId, oldPlan), oldPlanBytes = world.change.documents[oldPlanName]; assert(oldPlanBytes);
    assert.equal(await world.store.policy.putDocument(oldPlanName, oldPlanBytes), "stored");
    await next(world.store, () => [], head => setOwner(head, `u_${"c".repeat(26)}`));
    const stale = await writePolicyHead(world.store, { reads: () => [oldPlanName], build: (head, documents) => installIntent(head, documents,
      { changeId: movedId, attempt: movedAttempt, plan: oldPlan, change: oldRequest.change }) });
    assert.deepEqual(stale, { status: "unreadable", changeId: movedId }, "the builder refuses the old-revision plan without a thrown transition error");
    const movedHead = await readPolicy(world.observer); assert(movedHead.status === "read");
    const freshRequest = { ...oldRequest, base: policyOf(movedHead.head).revision }, freshPlan = world.change.planFor(freshRequest);
    const freshName = policyDocumentName(movedId, freshPlan), freshBytes = world.change.documents[freshName]; assert(freshBytes);
    assert.equal(await world.store.policy.putDocument(freshName, freshBytes), "stored");
    await next(world.store, () => [freshName], (head, documents) => installIntent(head, documents,
      { changeId: movedId, attempt: movedAttempt, plan: freshPlan, change: freshRequest.change }));
    await next(world.store, head => commitCutDocuments(head, movedId), (head, documents, observed) => commitCut(head, documents, { attempt: movedAttempt,
      changeId: movedId, rule: movedRule, audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: movedRule },
      receipt: { v: 1, caller, requestId: "moved-reservation", inputDigest: hex(75, 64), target: target.id, ruleId: movedId,
        revision: String(BigInt(policyOf(head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(275) }, observed), true);

    const installedId = hex(76), installedAttempt = "moved-intent", installedRule = cutRule(installedId), installedReceipt = receiptKey(caller, "moved-intent");
    const installedStart = await readPolicy(world.observer); assert(installedStart.status === "read");
    const installedRequest = { changeId: installedId, attempt: installedAttempt, kind: "cut" as const, receiptKey: installedReceipt,
      base: policyOf(installedStart.head).revision, change: { kind: "cut" as const, rule: installedRule }, altered: [], reach: [target], unresolved: [] };
    await next(world.store, () => [], (head, _docs, observed) => reserveRequest(world, head, installedRequest, observed), true);
    const installedPlan = world.change.planFor(installedRequest), installedName = policyDocumentName(installedId, installedPlan), installedBytes = world.change.documents[installedName]; assert(installedBytes);
    assert.equal(await world.store.policy.putDocument(installedName, installedBytes), "stored");
    await next(world.store, () => [installedName], (head, documents) => installIntent(head, documents,
      { changeId: installedId, attempt: installedAttempt, plan: installedPlan, change: installedRequest.change }));
    await next(world.store, () => [], head => setOwner(head, `u_${"j".repeat(26)}`));
    const beforeRestart = await readPolicy(world.observer); assert(beforeRestart.status === "read");
    const restarted = await writePolicyHead(world.store, { reads: head => commitCutDocuments(head, installedId), build: (head, documents) => commitCut(head, documents,
      { attempt: installedAttempt, changeId: installedId, rule: installedRule,
        audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: installedRule },
        receipt: { v: 1, caller, requestId: "moved-intent", inputDigest: hex(76, 64), target: target.id, ruleId: installedId,
          revision: String(BigInt(policyOf(head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(276) }) });
    assert.equal(restarted.status, "restart");
    const afterRestart = await readPolicy(world.observer); assert(afterRestart.status === "read");
    assert.equal(afterRestart.position.sequence, beforeRestart.position.sequence, "the stale intent commit appends nothing");
    const installedFence = issuanceFenceRead(afterRestart, afterRestart.documents, { kind: "agent", record: { agentUid: target.id, owner: person.id },
      chain: { v: 1, agentUid: target.id, startChain: [] } });
    assert.equal(installedFence.answer, "fenced");
    assert(installedFence.answer === "fenced");
    assert.equal(installedFence.why, "reached");
    assert(installedFence.intents.includes(intentKey(installedId)), "the moved-intent row's own intent fences the target");
    const freshInstalledRequest = { ...installedRequest, base: policyOf(afterRestart.head).revision }, freshInstalledPlan = world.change.planFor(freshInstalledRequest);
    const freshInstalledName = policyDocumentName(installedId, freshInstalledPlan), freshInstalledBytes = world.change.documents[freshInstalledName]; assert(freshInstalledBytes);
    assert.equal(await world.store.policy.putDocument(freshInstalledName, freshInstalledBytes), "stored");
    await next(world.store, () => [freshInstalledName], (head, documents) => installIntent(head, documents,
      { changeId: installedId, attempt: installedAttempt, plan: freshInstalledPlan, change: freshInstalledRequest.change }));
    await next(world.store, head => commitCutDocuments(head, installedId), (head, documents, observed) => commitCut(head, documents, { attempt: installedAttempt,
      changeId: installedId, rule: installedRule, audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: installedRule },
      receipt: { v: 1, caller, requestId: "moved-intent", inputDigest: hex(76, 64), target: target.id, ruleId: installedId,
        revision: String(BigInt(policyOf(head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(277) }, observed), true);
    await retainInvalidTransition(world);
  } finally { await world.tagged.close(); }
}

async function retainInvalidTransition(world: Opened): Promise<void> {
  const before = await readRequestLog(world.store.log), snapshot = before.snapshot; assert(snapshot);
  const invalid = { ...snapshot.head, now: (snapshot.head.now ?? 0) + 1 }, nonce = randomUUID(), id = `${world.store.log.placement.incarnation}:${nonce}`;
  const previous = before.points.at(-1), headers = tagAppendHeaders(world.store.log.stream, id, previous?.seq ?? 0, previous?.id);
  headers.set(transitionHeader, encodeLogEvent({ kind: "policy", epoch: world.store.log.epoch }));
  await world.store.log.manager.jetstream().publish(world.store.log.subject, JSON.stringify(invalid), { headers, retries: 1 });
  await assert.rejects(() => readRequestLog(world.observer.log), /invalid retained history transition/, "a refused transition published past the writer poisons the retained log");
  assert.deepEqual(await readPolicy(world.observer), { status: "unavailable" }, "the policy reader reports the poisoned log unavailable");
}

async function saveMarkerInterleaving(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const control = async (hook: "save" | "abort") => {
    const { f } = await effectFixture(broker, account, neutralSave);
    const world = await openPolicyTestWorld(f, account);
    try {
      const original = await f.register(person, "7");
      const basis = await f.read();
      if (hook === "abort") f.loseOwner();
      const request = f.writer.nc.request;
      let lost = false;
      if (hook === "save") f.writer.nc.request = async function (subject, data, options) {
        const reply = await request.call(this, subject, data, options);
        if (!lost && subject === f.subject && options?.headers?.get(transitionHeader)?.startsWith("save:")) {
          lost = true;
          throw new Error("withheld save acknowledgement");
        }
        return reply;
      };
      try {
        const result = await decide(f, original, await pin(f));
        if (hook === "abort") assert.equal(result.kind, "unresolved");
      } finally { f.writer.nc.request = request; }
      assert.equal(lost, hook === "save");
      if (hook === "abort") assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0] ?? { owner: f.authority.owner }), "owed");
      if (hook === "save") {
        const changeId = hex(78);
        await next(world.store, () => [], head => reserveChange(head, { v: 1, changeId, attempt: "after-save", kind: "end-membership",
          receiptKey: endKey(changeId), person: person.id, interval: "interval-1", base: policyOf(head).revision, deadline: 1001 }, logTime(world.store.log)));
      }
      const messages = await retained(f, basis.position + 1);
      const events = messages.map(message => message.header?.get("Cotal-Tag-Transition")?.split(":", 1)[0]);
      assert.deepEqual(events, hook === "save" ? ["prepare-save", "save", "end"] : ["recovery", "terminal"], `${hook} control: exact marker/result order`);
      assert.equal(messages.length, hook === "save" ? 3 : 2, `${hook} control: exact entry count`);
      return messages.length;
    } finally {
      await Promise.all([
        world.store.log.manager.streams.delete(`KV_cotal_policy_documents_${account.space}`).catch(() => false),
        world.store.log.manager.streams.delete(`KV_cotal_policy_runs_${account.space}`).catch(() => false),
      ]);
      await f.close();
    }
  };
  const interrupted = async (hook: "save" | "abort") => {
    const { f } = await effectFixture(broker, account, neutralSave, hook === "save" ? { maxRetainedMessages: 12 } : undefined);
    const world = await openPolicyTestWorld(f, account);
    try {
      const original = await f.register(person, "7"), before = await f.read(), assignments = JSON.stringify((before.head.policy as { assignments: unknown }).assignments);
      const changeId = hook === "save" ? hex(80) : hex(81), attempt = `end-between-${hook}`;
      await installPlan(world, "end-membership", changeId, attempt, endKey(changeId), { kind: "end-membership", person: person.id }, []);
      const landEnd = async () => {
        const nc = f.writer.nc, originalRequest = nc.request;
        let lost = false;
        if (hook === "save") nc.request = async function (subject, data, options) {
          const reply = await originalRequest.call(this, subject, data, options);
          if (!lost && subject === f.subject && options?.headers?.get(transitionHeader)?.startsWith("end:")) {
            lost = true;
            throw new Error("withheld end acknowledgement");
          }
          return reply;
        };
        try { await next(world.store, head => commitMembershipEndDocuments(head, changeId), (head, documents) => commitMembershipEnd(head, documents,
          { attempt, changeId, altered: [], obligations: [], decisions: [], unresolved: [], token: hook === "save" ? hex(280) : hex(281), at: now + 4 })); }
        finally { nc.request = originalRequest; }
        assert.equal(lost, hook === "save");
      };
      let landed = false;
      f.placementAuthority.beforeAccept = async cut => {
        if (cut.kind !== hook || landed) return;
        landed = true;
        await landEnd();
      };
      if (hook === "abort") f.loseOwner();
      const basis = await pin(f);
      const result = await decide(f, original, basis);
      assert.equal(result.kind, "unresolved");
      const abandoned = f.abandoned[0] ?? { owner: f.authority.owner };
      if (hook === "abort") await recoverChannelTagEntries(f.authority.store, abandoned);
      assert.equal(landed, true, `the end lands after the ${hook} marker`);
      f.placementAuthority.beforeAccept = undefined;
      const recovery = await recoverChannelTagEntries(f.authority.store, abandoned);
      assert.equal(recovery, "owed", `${hook}: recovery remains owed when its promised next entry was taken`);
      const after = await f.read(), row = after.head.registrations[original.key]; assert(row);
      assert.equal(JSON.stringify((after.head.policy as { assignments: unknown }).assignments), assignments, `${hook}: the tag assignments did not change`);
      assert.equal(after.head.members[JSON.stringify(person.id)], null, `${hook}: the membership end is retained`);
      const messages = await retained(f, before.position + 1), events = messages.map(message => message.header?.get("Cotal-Tag-Transition")?.split(":", 1)[0]);
      assert.deepEqual(events, hook === "save" ? ["end", "end", "prepare-save", "end", "recovery", "terminal"] : ["end", "end", "recovery", "end"],
        `${hook}: exact reservation, intent, marker, end and recovery entries`);
      assert.equal(messages.length, hook === "save" ? 6 : 4, `${hook}: exact entry count`);
      const marker = messages[2], end = messages[3]; assert(marker && end);
      const endHead: unknown = JSON.parse(new TextDecoder().decode(end.data));
      assert(endHead !== null && typeof endHead === "object" && !Array.isArray(endHead));
      const cut = "cut" in endHead && endHead.cut !== null && typeof endHead.cut === "object" && !Array.isArray(endHead.cut) ? endHead.cut : undefined;
      const changes = cut !== undefined && "changes" in cut && cut.changes !== null && typeof cut.changes === "object" && !Array.isArray(cut.changes) ? cut.changes : {};
      assert(Object.hasOwn(changes, `policychange.${changeId}`), `${hook}: the policy entry after the marker is the membership end`);
      assert.equal(end.seq, marker.seq + 1, `${hook}: the membership end is immediately after the marker`);
      if (hook === "save") assert.equal(row.terminal?.kind, "stop", "save: recovery stores the abort terminal after the displaced save");
      else assert.equal(row.terminal, undefined, "abort: the displaced recovery terminal leaves the registration without a result");
      const read = await readRequestLog(world.observer.log), held = read.rows.get(original.attempt);
      assert.equal(held?.slots, hook === "save" ? 1 : 3, `${hook}: exact promised entries remain held`);
      if (hook === "save") assert.equal(held.marker?.kind, "prepare-save", "save: its own marker stays recorded without its result");
      else assert.equal(held.recovery?.kind, "recovery", "abort: the recovery marker stays recorded without its result");
      assert.equal(read.snapshot?.revision, after.position, `${hook}: the second connection sees the exact retained suffix`);
      return messages.length;
    } finally {
      f.placementAuthority.beforeAccept = undefined;
      await Promise.all([
        world.store.log.manager.streams.delete(`KV_cotal_policy_documents_${account.space}`).catch(() => false),
        world.store.log.manager.streams.delete(`KV_cotal_policy_runs_${account.space}`).catch(() => false),
      ]);
      await f.close();
    }
  };
  for (const hook of ["save", "abort"] as const) {
    assert.deepEqual([await control(hook), await interrupted(hook)], [hook === "save" ? 3 : 2, hook === "save" ? 6 : 4], `${hook}: control and interrupted logs have exact counts`);
  }
}

async function policyStoreRestartCell(): Promise<void> {
  const broker = await startHostedAuthFixture("policy-store-restart", 1), account = broker.accounts[0];
  if (account === undefined) throw new Error("restart fixture has no account");
  const world = await openWorld(broker, account), opened: Awaited<ReturnType<typeof openConnection>>[] = [];
  try {
    const changeId = hex(900), attempt = "restart-cut", rule = cutRule(changeId), receipt = receiptKey(caller, "restart-cut");
    await installPlan(world, "cut", changeId, attempt, receipt, { kind: "cut", rule }, [target]);
    await next(world.store, head => commitCutDocuments(head, changeId), (head, docs) => commitCut(head, docs, { attempt, changeId, rule,
      audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: rule },
      receipt: { v: 1, caller, requestId: "restart-cut", inputDigest: hex(900, 64), target: target.id, ruleId: changeId,
        revision: String(BigInt(policyOf(head).revision) + 1n), changed: true, affected: 1, at: now + 2 }, altered: [target],
      obligations: [{ principal: target, lifecycle: lifecycle(1), superseded: [], replace: false, readSteps: false }], decisions: [], token: hex(901) }));
    const endId = hex(902), endAttempt = "restart-end";
    await installPlan(world, "end-membership", endId, endAttempt, endKey(endId), { kind: "end-membership", person: person.id }, []);
    await next(world.store, head => commitMembershipEndDocuments(head, endId), (head, docs) => commitMembershipEnd(head, docs,
      { changeId: endId, attempt: endAttempt, altered: [], obligations: [], unresolved: [], decisions: [], token: hex(903), at: now }));
    const before = await readPolicy(world.observer); assert(before.status === "read");
    const documents = { ...before.documents }, entry = before.head.cut?.changes[`policychange.${changeId}`]; assert(entry);
    const document = readPolicyChangeDocument(documents, entry.document, { space: before.head.space, incarnation: before.position.incarnation,
      changeId, kind: "cut", revision: entry.revision }); assert(document.status === "read");
    const record = openRecord([document.document], lifecycle(1));
    assert(record !== undefined && !("status" in record), "the restart cut has a readable open record before startRun");
    const run = startRun(undefined, record);
    assert.equal(await world.store.policy.putRun(run, 0), "stored");
    const pins = world.store.policy.created, logCreated = world.store.log.created, fence = issuanceFenceRead(before, documents,
      { kind: "agent", record: { agentUid: target.id, owner: person.id }, chain: { v: 1, agentUid: target.id, startChain: [] } });
    const standing = cutStanding(before.head, documents, {}, changeId, await brokerRecords(world.observer, before.head));
    await Promise.all([world.tagged.writer.nc.close(), world.tagged.inspector.nc.close()]);
    await broker.stopBroker(); await broker.restartBroker();
    const writer = await openConnection(broker, account), observer = await openConnection(broker, account); opened.push(writer, observer);
    const base = { account: account.accountPublicKey, space: account.space, incarnation: world.tagged.openOptions.incarnation };
    const log = await openRequestLog({ ...world.tagged.openOptions, ...writer, created: logCreated });
    const policy = await openPolicyStores({ ...base, ...writer, created: pins });
    const readStore = { log: await openRequestLog({ ...world.tagged.openOptions, ...observer, created: logCreated }),
      policy: await openPolicyStores({ ...base, ...observer, created: pins }) };
    const after = await readPolicy(readStore); assert(after.status === "read");
    assert.deepEqual([after.head, after.position, after.documents, await readStore.policy.readRun(run.lifecycle)],
      [before.head, before.position, documents, { status: "read", run, position: 1 }], "restart preserves head, position, documents and run");
    assert.equal(after.head.members[JSON.stringify(person.id)], null, "the membership end is recovered from the stored log");
    assert.deepEqual([issuanceFenceRead(after, after.documents, { kind: "agent", record: { agentUid: target.id, owner: person.id },
      chain: { v: 1, agentUid: target.id, startChain: [] } }), cutStanding(after.head, after.documents, {}, changeId, await brokerRecords(readStore, after.head))], [fence, standing]);
    const complete = completeRun(record);
    const landed = await writePolicyHead({ log, policy }, { reads: settleDocuments, build: (head, docs) => settle(head, docs, { token: hex(900), runs: [complete] }) });
    assert.equal(landed.status, "landed"); assert(landed.status === "landed"); assert.equal(landed.position.sequence, before.position.sequence + 1);
    await assert.rejects(() => openPolicyStores({ ...base, ...observer, created: { ...pins, documents: new Date(0).toISOString() } }), /Replaced/,
      "another creation pin is refused after restart");
  } finally {
    await Promise.allSettled([world.tagged.writer.nc.close(), world.tagged.inspector.nc.close()]);
    await Promise.allSettled(opened.map(connection => connection.nc.close()));
    await broker.close();
  }
}

async function attemptIntervals(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account), changeId = hex(2100), attempt = "before-readmission";
  const change = { kind: "end-membership" as const, person: person.id, interval: "old-interval-".repeat(128) };
  try {
    await admit(world, person.id, change.interval);
    await next(world.store, () => [], head => setStartedMark(head, edgeMark));
    const snapshot = await readPolicy(world.observer); assert(snapshot.status === "read");
    const request = { changeId, attempt, receiptKey: endKey(changeId), base: policyOf(snapshot.head).revision, change, altered: [], reach: [], unresolved: [] };
    const reserved = await next(world.store, () => [], head => reserveRequest(world, head, request));
    const firstPlan = world.change.planFor(request), firstName = policyDocumentName(changeId, firstPlan), firstBytes = world.change.documents[firstName]; assert(firstBytes);
    assert.equal(await world.store.policy.putDocument(firstName, firstBytes), "stored");
    const install = (head: Parameters<PolicyWriteBuild>[0], documents: Parameters<PolicyWriteBuild>[1], plan = firstPlan) =>
      installIntent(head, documents, { changeId, attempt, plan, change });
    await next(world.store, () => [firstName], (head, documents) => install(head, documents));
    const commit = (head: Parameters<PolicyWriteBuild>[0], documents: Parameters<PolicyWriteBuild>[1]) => commitMembershipEnd(head, documents,
      { changeId, attempt, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(2110), at: now });
    const control = await readPolicy(world.observer); assert(control.status === "read");
    const controlCommit = commit(control.head, control.documents); assert(controlCommit.status === "next");
    assert.equal(policyTransition(control.head, controlCommit.head), "end");
    const freshPlan = world.change.planFor(request), freshName = policyDocumentName(changeId, freshPlan), freshBytes = world.change.documents[freshName]; assert(freshBytes);
    const replacement = install(control.head, { ...control.documents, [freshName]: freshBytes }, freshPlan); assert(replacement.status === "next");
    await admit(world, person.id, "i2");
    const moved = await readPolicy(world.observer); assert(moved.status === "read");
    const reservationOnly = { ...reserved, members: moved.head.members }, staleInitial = { ...snapshot.head, members: moved.head.members };
    for (const result of [reserveRequest(world, staleInitial, request), install(reservationOnly, control.documents),
      install(moved.head, { [freshName]: freshBytes }, freshPlan), commit(moved.head, moved.documents)]) assert.deepEqual(result, { status: "no-commit" });
    for (const [before, after] of [[staleInitial, reserved], [reservationOnly, control.head], [moved.head, replacement.head]] as const) {
      assert.equal(policyTransition(before, { ...after, members: moved.head.members }), undefined);
    }
    const log = await readRequestLog(world.observer.log);
    await assert.rejects(() => appendRequestLog(world.store.log, log, controlCommit.head, { kind: "end", epoch: world.store.log.epoch }), /ChannelTagTransitionUnproved/);
    assert.deepEqual(await readPolicy(world.observer), moved, "refused attempts store nothing and the new interval remains");
    const size = (head: Parameters<PolicyWriteBuild>[0]) => Buffer.byteLength(JSON.stringify(head));
    assert.ok(size(moved.head) <= size(widestPolicyHead(moved.head)), "the projection bounds the head after readmission");
    await admit(world, person.id, change.interval);
    const done = await next(world.store, head => commitMembershipEndDocuments(head, changeId), commit);
    assert.equal(done.members[JSON.stringify(person.id)], null, "control: the unchanged interval can commit");
    const secondId = hex(2111), secondAttempt = "short-readmission", newId = hex(2112), newAttempt = "new-interval";
    await admit(world, person.id, change.interval);
    await installPlan(world, "end-membership", secondId, secondAttempt, endKey(secondId), change, []);
    await admit(world, person.id, "i3");
    const stale = await readPolicy(world.observer); assert(stale.status === "read");
    let projected = size(widestPolicyHead(stale.head));
    const staleSize = projected;
    const step: WriteNext = async (store, reads, build) => {
      const after = await next(store, reads, build);
      const observed = await readPolicy(world.observer); assert(observed.status === "read");
      assert.deepEqual(observed.head, after);
      const nextSize = size(widestPolicyHead(after));
      assert.ok(size(after) <= nextSize && nextSize <= projected);
      projected = nextSize;
      return after;
    };
    const dropped = await step(world.store, () => [], head => dropAttempt(head, { changeId: secondId, attempt: secondAttempt }));
    assert.equal(staleSize - projected, Buffer.byteLength(JSON.stringify(change.interval)) - Buffer.byteLength(JSON.stringify("i3")),
      "dropping the stale intent releases the difference between the two encoded intervals");
    const fresh = { changeId: newId, attempt: newAttempt, receiptKey: endKey(newId), base: policyOf(dropped).revision,
      change: { ...change, interval: "i3" }, altered: [], reach: [], unresolved: [] };
    await step(world.store, () => [], head => reserveRequest(world, head, fresh));
    const plan = world.change.planFor(fresh), name = policyDocumentName(newId, plan), bytes = world.change.documents[name]; assert(bytes);
    assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
    await step(world.store, () => [name], (head, docs) => installIntent(head, docs, { changeId: newId, attempt: newAttempt, plan, change: fresh.change }));
    await step(world.store, head => commitMembershipEndDocuments(head, newId), (head, docs) => commitMembershipEnd(head, docs,
      { changeId: newId, attempt: newAttempt, altered: [], obligations: [], unresolved: [], decisions: [], token: hex(2113), at: now }));
    const closed = await step(world.store, extendEndDocuments, (head, docs) => sweepOrdinary(head, docs, { changeId: newId, token: hex(2114) }));
    assert.equal(closed.cut?.changes[`policychange.${newId}`]?.open, false);
  } finally { await world.tagged.close(); }
}

async function attemptRecovery(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account), changeId = hex(2120), nextId = hex(2121), attempt = "first-worker", nextAttempt = "second-worker";
  const change = { kind: "end-membership" as const, person: person.id, interval: "interval-1" };
  try {
    const read = await readPolicy(world.observer); assert(read.status === "read");
    const start = logTime(world.store.log), deadline = start + 3_600_000;
    const request = { changeId, attempt, receiptKey: endKey(changeId), base: policyOf(read.head).revision, change, altered: [], reach: [], unresolved: [] };
    const reservation = { ...world.change.reservationOf(request), deadline };
    const write = (build: PolicyWriteBuild) => writePolicyHead(world.store, { reads: () => [], build });
    const oversize = (head: Parameters<PolicyWriteBuild>[0]) => reserveChange(head, { ...reservation, deadline: deadline + 1 }, start);
    assert.deepEqual(await write(oversize), { status: "no-commit" });
    assert.deepEqual(await readPolicy(world.observer), read);
    await next(world.store, () => [], head => reserveChange(head, reservation, start));
    const reserved = await readPolicy(world.observer); assert(reserved.status === "read");
    assert.deepEqual(await write(oversize), { status: "no-commit" });
    const rival = { ...request, changeId: nextId, attempt: nextAttempt, receiptKey: endKey(nextId) };
    assert.deepEqual(await write(head => reserveRequest(world, head, rival)), { status: "attempted", changeId });
    assert.deepEqual(await readPolicy(world.observer), reserved);
    const plan = world.change.planFor(request), name = policyDocumentName(changeId, plan), bytes = world.change.documents[name]; assert(bytes);
    assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
    const install = (head: Parameters<PolicyWriteBuild>[0], documents: Parameters<PolicyWriteBuild>[1]) => installIntent(head, documents, { changeId, attempt, plan, change });
    const intended = install(reserved.head, { [name]: bytes }); assert(intended.status === "next");
    const state = intended.head.cut, key = intentKey(changeId), row = state?.intents[key]; assert(state && row);
    const wrongDeadline = { ...intended.head, cut: { ...state, intents: { ...state.intents, [key]: { ...row, deadline: deadline - 1 } } } };
    const log = await readRequestLog(world.observer.log);
    await assert.rejects(() => appendRequestLog(world.store.log, log, wrongDeadline, { kind: "end", epoch: world.store.log.epoch }), /ChannelTagTransitionUnproved/);
    assert.deepEqual(await readPolicy(world.observer), reserved);
    await next(world.store, () => [name], install);
    const open = await readPolicy(world.observer); assert(open.status === "read");
    assert.deepEqual(await write(head => dropAttempt(head, { changeId, attempt: nextAttempt })), { status: "no-commit" });
    world.tagged.placementAuthority.setTime(deadline);
    const recover = (head: Parameters<PolicyWriteBuild>[0]) => dropAttempt(head, { changeId, now: logTime(world.store.log) });
    assert.deepEqual(await write(recover), { status: "no-commit" });
    assert.deepEqual(await readPolicy(world.observer), open);
    assert.equal(dropAttempt(open.head, { changeId, attempt }).status, "next", "control: the owner can drop before the deadline");
    world.tagged.placementAuthority.setTime(deadline + 1);
    await next(world.store, () => [], recover);
    assert.deepEqual(await writePolicyHead(world.store, { reads: () => [name], build: install }), { status: "no-commit" });
    await installPlan(world, "end-membership", nextId, nextAttempt, endKey(nextId), change, []);
    const done = await next(world.store, head => commitMembershipEndDocuments(head, nextId), (head, documents) => commitMembershipEnd(head, documents,
      { changeId: nextId, attempt: nextAttempt, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(2125), at: now }));
    assert.equal(done.members[JSON.stringify(person.id)], null);
    const final = await readPolicy(world.observer); assert(final.status === "read");
    assert.deepEqual(await write(head => reserveRequest(world, head, request)), { status: "no-commit" });
    assert.deepEqual(await write(head => commitMembershipEnd(head, {}, { changeId, attempt, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(2126), at: now })), { status: "no-commit" });
    assert.deepEqual(await readPolicy(world.observer), final);
    const orphan = await world.observer.policy.readDocuments([name]); assert(orphan.status === "read" && orphan.documents[name]);
    await admit(world, person.id, "interval-retry");
    const retried = { ...request, change: { ...change, interval: "interval-retry" }, base: policyOf(final.head).revision };
    await next(world.store, () => [], head => reserveRequest(world, head, retried));
    await next(world.store, () => [], head => dropAttempt(head, { changeId, attempt }));
    await next(world.store, () => [], head => reserveRequest(world, head, retried));
    const commit = (head: Parameters<PolicyWriteBuild>[0], docs: Parameters<PolicyWriteBuild>[1]) => commitMembershipEnd(head, docs,
      { changeId, attempt, altered: [], obligations: [], unresolved: [], decisions: [], token: hex(2127), at: now });
    assert.deepEqual(await write(commit), { status: "no-commit" }, "a new reservation grants no authority to commit the old plan");
    assert.deepEqual(await write(head => reserveRequest(world, head, { ...retried, changeId: hex(2128), receiptKey: endKey(hex(2128)), attempt: nextAttempt })),
      { status: "attempted", changeId });
    const freshPlan = world.change.planFor(retried), freshName = policyDocumentName(changeId, freshPlan), freshBytes = world.change.documents[freshName]; assert(freshBytes);
    assert.equal(await world.store.policy.putDocument(freshName, freshBytes), "stored");
    await next(world.store, () => [freshName], (head, docs) => installIntent(head, docs, { changeId, attempt, plan: freshPlan, change: retried.change }));
    assert.equal((await next(world.store, head => commitMembershipEndDocuments(head, changeId), commit)).members[JSON.stringify(person.id)], null);
  } finally { await world.tagged.close(); }
}

async function markedHeadEdge(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const memberSet = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, n) => {
    const suffix = n.toString(16).replace(/[0-9a-f]/g, digit => "abcdefghijklmnop"[Number.parseInt(digit, 16)]!);
    return [JSON.stringify(`u_${suffix.padStart(26, "z")}`), `interval-${String(n).padStart(3, "0")}`];
  }));
  const storedSize = (head: Parameters<PolicyWriteBuild>[0]) => Buffer.byteLength(JSON.stringify(head));
  const projectedSize = (head: Parameters<PolicyWriteBuild>[0]) => storedSize(widestPolicyHead(head));
  const changedOwner = `u_${"q".repeat(26)}`;
  const prepare = async (count: number, openSaves: number, maxHeadBytes?: number) => {
    const members = memberSet(count);
    assert.equal(Object.keys(members).length, count);
    const tagged = await fixture(broker, account, maxHeadBytes === undefined ? undefined : { maxHeadBytes });
    const world = await openPolicyTestWorld(tagged, account);
    await tagged.editFixtureHead(head => ({ ...head, members: { ...members, ...(openSaves > 0 ? head.members : {}) } }));
    if (count === 100) await retainedEndsAtEdge(world);
    if (openSaves > 0) {
      let before = await readPolicy(world.observer); assert(before.status === "read");
      const current = policyOf(before.head).revision;
      for (let n = 0; n < openSaves; n++) {
        const id = `00000000-03e8-7000-8000-${hex(n + 50, 12)}`;
        const result = await tagged.call(person, "submit", undefined, id, current, "build", "team:eng");
        assert(result.kind === "registered");
        const after = await readPolicy(world.observer); assert(after.status === "read");
        assert.equal(after.head.registrations[result.key]?.attempt, result.attempt);
        assert.deepEqual(policyOf(after.head), policyOf(before.head));
        before = after;
      }
      await tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [JSON.stringify(person.id)]: null } }));
    }
    return world;
  };
  const dispose = async (world: Opened) => {
    for (const kind of ["documents", "runs"]) await world.store.log.manager.streams.delete(`KV_cotal_policy_${kind}_${account.space}`);
    await world.tagged.close();
  };
  for (const count of [1, 100]) for (const openSaves of [0, 3]) {
    const measured = await prepare(count, openSaves);
    let markBytes: number, edgeBytes: number;
    try {
      const read = await readPolicy(measured.observer); assert(read.status === "read");
      const mark = setStartedMark(read.head, edgeMark); assert(mark.status === "next");
      const owner = setOwner(mark.head, changedOwner); assert(owner.status === "next");
      const bytes = (head: Parameters<PolicyWriteBuild>[0]) => {
        const forms = retainedForms(measured, head);
        const plain = forms.next.body + forms.next.header, checkpoint = forms.checkpoint.body + forms.checkpoint.header;
        assert(checkpoint > plain, "the checkpoint wrapper outweighs the longer plain header");
        return checkpoint;
      };
      markBytes = bytes(mark.head); edgeBytes = bytes(owner.head);
      assert(edgeBytes > markBytes);
    } finally { await dispose(measured); }
    for (const limit of [markBytes - 1, edgeBytes - 1, edgeBytes]) {
      const world = await prepare(count, openSaves, limit);
      try {
        const before = await readPolicy(world.observer); assert(before.status === "read");
        const write = (build: PolicyWriteBuild) => writePolicyHead(world.store, { reads: () => [], build });
        const mark = await write(head => setStartedMark(head, edgeMark));
        assert.equal(mark.status, limit < markBytes ? "full" : "landed");
        if (limit < markBytes) { assert.deepEqual(await readPolicy(world.observer), before); continue; }
        const marked = await readPolicy(world.observer); assert(marked.status === "read");
        const documentCount = async () => (await world.observer.log.manager.streams.info(`KV_cotal_policy_documents_${account.space}`)).state.messages;
        const held = await documentCount();
        const document = encodePolicyChangeDocument({ v: 1, space: marked.head.space, incarnation: marked.position.incarnation,
          changeId: hex(2220), kind: "end-membership", base: "1", revision: "2", at: now, affected: 0, obligations: [], decisions: [],
          decisionsServed: true, unresolved: [], keys: [{ person: changedOwner, open: false, swept: true }] }, hex(2220));
        const add = await write(head => {
          const built = setOwner(head, changedOwner);
          return built.status === "next" ? { ...built, documents: { [document.name]: document.bytes } } : built;
        });
        assert.equal(add.status, limit < edgeBytes ? "full" : "landed");
        if (limit < edgeBytes) assert.deepEqual(await readPolicy(world.observer), marked);
        assert.equal(await documentCount(), held + (limit < edgeBytes ? 0 : 1));
        const ownerBoundary = await readPolicy(world.observer); assert(ownerBoundary.status === "read");
        assert.deepEqual(await write(head => setOwner(head, `u_${"r".repeat(26)}`)), { status: "full" });
        assert.deepEqual(await readPolicy(world.observer), ownerBoundary, "another owner cannot consume membership-end room");
        await completeEmptyStart(world, edgeMark);
        assert.equal((await write(setForbidMarker)).status, "landed", "the projected forbid marker fits without taking membership-end room");
        for (let n = count === 100 ? 2201 : 2200; n < 2209; n++) {
          const cut = await preparePolicyCut(world, n);
          assert.equal((await cut(world.store)).status, "landed", "the cut reserve covers ninth and later rules at the edge");
        }
        await endAllAtEdge(world, count, storedSize, projectedSize);
      } finally { await dispose(world); }
    }
  }
}

async function retainedEndsAtEdge(world: Opened) {
  const people = Array.from({ length: 10 }, (_, n) => `u_${String.fromCharCode(98 + n).repeat(26)}`);
  await world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members,
    ...Object.fromEntries(people.map(person => [JSON.stringify(person), "interval-retained"])) } }));
  const ends = [];
  for (const [n, person] of people.entries()) {
    const changeId = hex(3000 + n), attempt = `retained-${n}`;
    const change = { kind: "end-membership" as const, person, interval: "interval-retained" };
    await installPlan(world, "end-membership", changeId, attempt, endKey(changeId), change, [], [target]);
    const bytes = Buffer.from(`compared-${n}`), inputs = policyDocumentLocator(hex(3100 + n), bytes);
    assert.equal(await world.store.policy.putDocument(policyDocumentName(changeId, inputs), bytes), "stored");
    await next(world.store, head => commitMembershipEndDocuments(head, changeId), (head, docs) => commitMembershipEnd(head, docs,
      { changeId, attempt, altered: [], decisions: [], obligations: [], unresolved: [target], token: hex(3200 + n), at: now, inputs }));
    ends.push(changeId);
  }
  const cut = await preparePolicyCut(world, 2200);
  assert.equal((await cut(world.store)).status, "landed");
  for (const [n, changeId] of ends.entries()) await next(world.store, extendEndDocuments, (head, docs) => sweepOrdinary(head, docs,
    { changeId, token: hex(3300 + n), results: [{ principal: target, kind: "unchanged" }] }));
  const observed = await readPolicy(world.observer); assert(observed.status === "read");
  const state = observed.head.cut; assert(state);
  const entry = state.changes[`policychange.${hex(2200)}`]; assert(entry);
  const cutDoc = readPolicyChangeDocument(observed.documents, entry.document, { changeId: hex(2200), kind: "cut", revision: entry.revision,
    space: observed.head.space, incarnation: observed.position.incarnation });
  assert(cutDoc.status === "read" && cutDoc.document.kind === "cut");
  assert.deepEqual(cutDoc.document.waits.unresolved.map(({ endId }) => endId).sort(), ends.slice().sort());
  assert.equal(Object.values(state.changes).filter(row => row.kind === "end-membership" && !row.open).length, 10);
}

export async function endAllAtEdge(world: Opened, count: number, storedSize: (head: Parameters<PolicyWriteBuild>[0]) => number,
  projectedSize: (head: Parameters<PolicyWriteBuild>[0]) => number) {
  const read = await readPolicy(world.observer); assert(read.status === "read");
  let bound = projectedSize(read.head);
  const step = async (reads: Parameters<WriteNext>[1], build: CellBuild) => {
    const landed = await next(world.store, reads, build);
    const seen = await readPolicy(world.observer); assert(seen.status === "read");
    assert.deepEqual(seen.head, landed);
    const after = projectedSize(seen.head);
    assert.ok(storedSize(seen.head) <= after && after <= bound, "every end step stays inside its room");
    bound = after;
    return seen.head;
  };
  const requests = Object.entries(read.head.members).flatMap(([key, interval], n): TestRequest[] => {
    if (typeof interval !== "string") return [];
    const changeId = hex(2300 + n);
    return [{ changeId, attempt: `edge-${n}`, receiptKey: endKey(changeId), base: policyOf(read.head).revision,
      change: { kind: "end-membership", person: JSON.parse(key) as string, interval }, altered: [], reach: [], unresolved: [] }];
  });
  for (const request of requests) await step(() => [], head => reserveRequest(world, head, request));
  const reserved = await readPolicy(world.observer); assert(reserved.status === "read");
  assert.equal(Object.keys(reserved.head.cut?.reservations ?? {}).length, count);
  const install = async (request: TestRequest) => {
    const plan = world.change.planFor(request), name = policyDocumentName(request.changeId, plan), bytes = world.change.documents[name]; assert(bytes);
    assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
    return step(() => [name], (head, documents) => installIntent(head, documents, { changeId: request.changeId, attempt: request.attempt, plan, change: request.change }));
  };
  for (const request of requests) await install(request);
  const intended = await readPolicy(world.observer); assert(intended.status === "read");
  assert.equal(Object.values(intended.head.cut?.intents ?? {}).filter(row => row.kind === "end-membership").length, count);
  let base = policyOf(intended.head).revision;
  for (const [n, request] of requests.entries()) {
    if (request.base !== base) await install({ ...request, base });
    const { changeId, attempt } = request;
    const ended = await step(head => commitMembershipEndDocuments(head, changeId), (head, documents) => commitMembershipEnd(head, documents,
      { changeId, attempt, altered: [], decisions: [], obligations: [], unresolved: [], token: hex(2500 + n), at: now }));
    base = policyOf(ended).revision;
    await step(extendEndDocuments, (head, docs) => sweepOrdinary(head, docs, { changeId, token: hex(2700 + n) }));
    const pruned = await writePolicyHead(world.store, { reads: settleDocuments, build: (head, docs) => settle(head, docs, { token: hex(2800 + n), runs: [] }) });
    assert(pruned.status === "unchanged" || pruned.status === "landed");
    if (pruned.status === "landed") {
      const observed = await readPolicy(world.observer); assert(observed.status === "read");
      assert.deepEqual(observed.head, pruned.head);
      const size = projectedSize(pruned.head);
      assert(storedSize(observed.head) <= size && size <= bound, "pruning stays inside the reserved room");
      bound = size;
    }
  }
  assert.deepEqual(await writePolicyHead(world.store, { reads: settleDocuments, build: (head, documents) => settle(head, documents, { token: hex(2900), runs: [] }) }),
    { status: "unchanged" }, "closing in revision order has already pruned every end that may leave");
  const done = await readPolicy(world.observer); assert(done.status === "read");
  assert.equal(Object.values(done.head.members).filter(interval => interval === null).length,
    Object.values(read.head.members).filter(interval => interval === null).length + count);
  assert.equal(Object.values(done.head.cut?.changes ?? {}).filter(row => row.kind === "end-membership" && !row.open).length, Math.min(8, count));
}

async function firstRevision(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const writer = await openConnection(broker, account), observer = await openConnection(broker, account), limits = limitsFor();
  const authority = new RequestFixtureAuthority(limits), incarnation = randomUUID();
  const placement = { account: account.accountPublicKey, space: account.space, incarnation, proofs: { authority, witness: authority.witness } };
  const base = { v: 1 as const, space: account.space, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: 8,
    members: {}, agents: {}, registrations: {}, fence: 0, incarnation, policyVersion: 1 };
  const withRevision = (length: number) => ({ ...base, policy: { v: 1, revision: "9".repeat(length), assignments: [] } });
  try {
    await assert.rejects(() => provisionRequestLog({ ...placement, ...writer }, withRevision(16), limits, limits.maxBytes), /invalid first-use genesis/);
    assert.equal(authority.witness.snapshot().claimed, undefined, "the refused revision did not claim first use");
    const created = await provisionRequestLog({ ...placement, ...writer }, withRevision(15), limits, limits.maxBytes);
    const bound = await openRequestLog({ ...placement, ...observer, created }), observed = await readRequestLog(bound);
    assert.deepEqual([observed.retained, observed.snapshot?.revision, tagPolicyRevision(rawTagPolicy(observed.snapshot!.head))], [1, 1, "9".repeat(15)]);
  } finally { await Promise.all([writer.nc.close(), observer.nc.close()]); }
}

async function logKinds(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  for (const kind of ["policy", "end"] as const) {
    const world = await openWorld(broker, account);
    try {
      const read = await readRequestLog(world.observer.log), head = read.snapshot?.head; assert(head);
      const changeId = hex(2201), clock = logTime(world.store.log);
      const built = kind === "policy" ? setOwner(head, person.id) : reserveChange(head, { v: 1, changeId, attempt: "log-kind", kind: "end-membership",
        receiptKey: endKey(changeId), person: person.id, interval: "interval-1", base: policyOf(head).revision, deadline: clock + 1 }, clock);
      assert(built.status === "next");
      const wrong = { kind: kind === "policy" ? "end" as const : "policy" as const, epoch: world.store.log.epoch };
      await assert.rejects(() => appendRequestLog(world.store.log, read, built.head, wrong), /ChannelTagTransitionUnproved/);
      assert.deepEqual((await readRequestLog(world.observer.log)).points, read.points);
      assert.equal(await appendRequestLog(world.store.log, read, built.head, { kind, epoch: world.store.log.epoch }), "landed");
      const accepted = await readRequestLog(world.observer.log);
      assert.equal(accepted.retained, read.retained + 1);
      const next = kind === "policy" ? setStartedMark(built.head, edgeMark) : dropAttempt(built.head, { changeId, attempt: "log-kind" }); assert(next.status === "next");
      const previous = accepted.points.at(-1); assert(previous);
      const headers = tagAppendHeaders(world.store.log.stream, `${world.store.log.placement.incarnation}:${randomUUID()}`, previous.seq, previous.id);
      headers.set(transitionHeader, encodeLogEvent(wrong));
      // Inject invalid stored bytes in this disposable broker to exercise the reader independently of the append validator.
      await world.store.log.manager.jetstream().publish(world.store.log.subject, JSON.stringify(next.head), { headers, retries: 1 });
      await assert.rejects(() => readRequestLog(world.observer.log), /invalid retained history transition/);
    } finally {
      for (const name of ["documents", "runs"]) await world.store.log.manager.streams.delete(`KV_cotal_policy_${name}_${account.space}`);
      await world.tagged.close();
    }
  }
}

async function markerNeedsCheckpoint(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 10 });
  try {
    const registration = await f.register(person, "7");
    const writer = await openRequestLog({ ...f.openOptions, ...f.writer }), observer = await openRequestLog({ ...f.openOptions, ...f.inspector });
    let history = await readRequestLog(observer);
    const control = history.snapshot?.head; assert(control);
    assert.equal(await appendRequestLog(writer, history, { ...control, horizon: control.horizon + 1, floor: 901 }, { kind: "control", epoch: writer.epoch }), "landed");
    await f.editFixtureHead(head => ({ ...head }));
    history = await readRequestLog(observer);
    const before = history.snapshot; assert(before);
    assert.equal(history.retained, 4);
    const save = async (basis: typeof history) => {
      const { head, revision } = basis.snapshot!, row = head.registrations[registration.key]!;
      const proposal = proposeTagSave(head, row, 1000, undefined); assert(proposal);
      const terminal = { ...proposal, kind: "stored" as const, phase: "projected" as const, at: 1000, predecessor: revision,
        revision: policyOf(head).revision, ceiling: "cap-2", work: { gains: [], losses: [], controls: [], native: [], charges: { member: null, outside: null } } };
      const next = tagSaveHead(head, registration.key, terminal); assert(next);
      return publishPreparedTerminal(writer, basis, next, registration.key, next.registrations[registration.key]!, false, () => true, f.placementAuthority.generations?.());
    };
    assert.equal(await save(history), "unavailable", "the full marker attempt refuses the save");
    const compacted = await readRequestLog(observer);
    assert.deepEqual([compacted.snapshot?.revision, compacted.retained, compacted.rows.get(registration.attempt)?.marker], [before.revision + 1, 1, undefined]);
    assert.deepEqual(compacted.snapshot?.head, before.head, "checkpoint changed no save fields");
    assert.equal(await save(compacted), "landed", "the next publish from the fresh position lands");
    const after = await readRequestLog(observer);
    assert.deepEqual([after.snapshot?.revision, after.rows.get(registration.attempt)?.marker?.kind,
      after.snapshot?.head.registrations[registration.key]?.terminal?.kind], [before.revision + 3, "prepare-save", "stored"]);
  } finally { await f.close(); }
}

async function retrySaveAfterRecovery(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 11 });
  try {
    const registration = await f.register(person, "7");
    const writer = await openRequestLog({ ...f.openOptions, ...f.writer }), observer = await openRequestLog({ ...f.openOptions, ...f.inspector });
    for (let n = 0; n < 2; n++) {
      const history = await readRequestLog(observer), head = history.snapshot?.head; assert(head);
      assert.equal(await appendRequestLog(writer, history, { ...head, horizon: head.horizon + 1, floor: 901 }, { kind: "control", epoch: writer.epoch }), "landed");
    }
    await f.editFixtureHead(head => ({ ...head }));
    const before = await readRequestLog(observer); assert(before.snapshot);
    const refused = await decide(f, registration, await pin(f));
    assert.equal(refused.kind, "unresolved");
    const compacted = await readRequestLog(observer); assert(compacted.snapshot);
    assert.deepEqual([compacted.snapshot.revision, compacted.retained, compacted.snapshot.head, compacted.rows.get(registration.attempt)?.marker],
      [before.snapshot.revision + 1, 1, before.snapshot.head, undefined]);
    const ticket = f.abandoned.at(-1); assert(ticket && ticket.attempt === registration.attempt);
    assert.equal(await recoverChannelTagEntries(f.authority.store, ticket), "owed");
    const stopped = await readRequestLog(observer); assert(stopped.snapshot);
    assert.deepEqual([stopped.snapshot.revision, stopped.rows.get(registration.attempt)?.recovery?.kind,
      stopped.snapshot.head.registrations[registration.key]?.terminal?.kind], [compacted.snapshot.revision + 2, "recovery", "stop"]);
    assert(policyModule);
    const owner = "fixture-successor";
    const store = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.writer, withExclusiveSelection: run => run(() => owner) });
    const successor = { ...f, authority: { ...f.authority, owner, store } };
    const retry = await enterChannelTagWrite(successor.authority, { requester: person, transportId: "retry", raw: Buffer.from(JSON.stringify({
      form: "submit", operationId: "00000000-03e8-7000-8000-000000000022", channel: "build", tag: "team:eng", expectedRevision: "7",
    })) });
    assert(retry.kind === "registered");
    assert.equal((await decide(successor, retry, await policyModule.pinChannelTagSpace(store))).kind, "stored");
    const after = await readRequestLog(observer); assert(after.snapshot);
    assert.deepEqual([after.snapshot.revision, after.snapshot.head.registrations[retry.key]?.terminal?.kind], [stopped.snapshot.revision + 4, "stored"]);
  } finally { await f.close(); }
}

async function endAfterMissedRemoval(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const f = await fixture(broker, account, { maxRetainedMessages: 6 }), world = await openPolicyTestWorld(f, account);
  try {
    await next(world.store, () => [], head => setOwner(head, person.id));
    const observed = await readRequestLog(world.observer.log), prior = await f.manager.streams.info(f.stream);
    assert.equal(observed.retained, 2);
    const nc = f.writer.nc, original = nc.request, infoSubject = `$JS.API.STREAM.INFO.${f.stream}`;
    const getSubject = `$JS.API.STREAM.MSG.GET.${f.stream}`;
    const first = await original.call(nc, getSubject, Buffer.from(JSON.stringify({ seq: prior.state.first_seq })));
    const second = await original.call(nc, getSubject, Buffer.from(JSON.stringify({ seq: prior.state.last_seq })));
    let checkpointed = false, missedReads = 0;
    nc.request = async function (subject, data, options) {
      if (checkpointed && subject === getSubject && data instanceof Uint8Array) {
        const { seq } = JSON.parse(Buffer.from(data).toString()) as { seq?: number };
        if (seq === prior.state.first_seq) return first;
        if (seq === prior.state.last_seq) return second;
      }
      const reply = await original.call(this, subject, data, options);
      if (subject === f.subject && options?.headers?.get(transitionHeader)?.startsWith("checkpoint:")) checkpointed = true;
      if (checkpointed && subject === infoSubject) {
        const value = reply.json<typeof prior>(); missedReads++;
        return changedReply(reply, { ...value, state: { ...value.state, first_seq: prior.state.first_seq,
          messages: value.state.messages + prior.state.messages, bytes: value.state.bytes + prior.state.bytes } });
      }
      return reply;
    };
    let answer: PolicyWriteResult;
    try {
      const changeId = hex(2210);
      const build = (head: Parameters<PolicyWriteBuild>[0]) => reserveChange(head, { v: 1, changeId, attempt: "missed-removal", kind: "end-membership",
        receiptKey: endKey(changeId), person: person.id, interval: "interval-1", base: policyOf(head).revision, deadline: 1001 }, logTime(world.store.log));
      const basis = await readRequestLog(world.store.log), target = build(basis.snapshot!.head); assert(target.status === "next");
      assert.equal(await checkpointRequestLog(world.store.log, basis, target.head, { kind: "end", epoch: world.store.log.epoch }), "moved");
      answer = await writePolicyHead(world.store, { reads: () => [], build });
    } finally { nc.request = original; }
    assert.equal(answer.status, "landed");
    assert.ok(missedReads > 0);
    const after = await readRequestLog(world.observer.log);
    assert.deepEqual([after.snapshot?.revision, after.retained, Object.keys(after.snapshot?.head.cut?.reservations ?? {}).length],
      [(observed.snapshot?.revision ?? 0) + 2, 2, 1]);
  } finally { await f.close(); }
}

async function settleLoss(broker: HostedAuthFixture, account: HostedAuthAccount, checkpoint: boolean): Promise<void> {
  const { tagged, store, observer } = await openWorld(broker, account);
  try {
    const basis = await readRequestLog(store.log), before = basis.snapshot;
    assert(before);
    const built = setOwner(before.head, person.id);
    assert(built.status === "next");
    const witness = tagged.placementAuthority.witness, settle = witness.settle;
    const id = randomUUID(), event = { kind: "policy" as const, epoch: store.log.epoch };
    let failed = 0;
    witness.settle = () => { failed++; throw new Error("witness settlement unavailable"); };
    try {
      const result = checkpoint ? await checkpointRequestLog(store.log, basis, built.head, event, undefined, id)
        : await appendRequestLog(store.log, basis, built.head, event, id);
      assert.equal(result, checkpoint ? "moved" : "unknown");
      assert.equal(failed, 1);
      assert.deepEqual(witness.snapshot().pending.map(([, point]) => point.id), checkpoint ? [] : [`${store.log.placement.incarnation}:${id}`]);
    } finally { witness.settle = settle; }
    const recovered = await readRequestLog(observer.log);
    assert.equal(recovered.snapshot?.revision, before.revision + 1);
    assert.equal(recovered.points.at(-1)?.id, `${store.log.placement.incarnation}:${id}`);
    assert.deepEqual(recovered.snapshot?.head, checkpoint ? before.head : built.head);
    assert.equal(witness.snapshot().pending.length, 0);

    const retry = await writePolicyHead(store, { reads: () => [], build: head => setOwner(head, person.id) });
    assert.equal(retry.status, checkpoint ? "landed" : "unchanged");
    const after = await readRequestLog(observer.log);
    assert.deepEqual(after.snapshot?.head, built.head);
    assert.equal(after.snapshot?.revision, before.revision + (checkpoint ? 2 : 1));
    assert.equal(after.points.filter(point => point.id === `${store.log.placement.incarnation}:${id}`).length, 1);
  } finally { await tagged.close(); }
}

async function excludedSettlementLoss(world: Opened, checkpoint: boolean, n: number): Promise<void> {
  const { tagged, store, observer } = world;
  const basis = await readRequestLog(store.log), before = basis.snapshot;
  assert(before);
  const owner = `u_${"b".repeat(25)}${n === 1 ? "b" : "c"}`, other = `u_${"c".repeat(25)}${n === 1 ? "b" : "c"}`;
  const built = setOwner(before.head, owner), winner = setOwner(before.head, other);
  assert(built.status === "next" && winner.status === "next");
  const witness = tagged.placementAuthority.witness, settle = witness.settle;
  const event = { kind: "policy" as const, epoch: store.log.epoch }, nonce = randomUUID(), winningNonce = randomUUID();
  const id = `${store.log.placement.incarnation}:${nonce}`, winningId = `${store.log.placement.incarnation}:${winningNonce}`;
  const nc = tagged.writer.nc, original = nc.request;
  let overtook = false, failed = 0;
  nc.request = async function(subject, data, options) {
    if (!overtook && subject === tagged.subject && options?.headers?.get("Nats-Msg-Id") === id) {
      overtook = true;
      assert.equal(await appendRequestLog(observer.log, basis, winner.head, event, winningNonce), "landed");
    }
    return original.call(this, subject, data, options);
  };
  witness.settle = function(point, disposition) {
    if (point.id === id && disposition === "excluded") { failed++; throw new Error("witness exclusion settlement unavailable"); }
    settle.call(this, point, disposition);
  };
  try {
    const result = checkpoint ? await checkpointRequestLog(store.log, basis, built.head, event, undefined, nonce)
      : await appendRequestLog(store.log, basis, built.head, event, nonce);
    assert.equal(result, checkpoint ? "moved" : "unknown");
    assert(overtook);
    assert.equal(failed, 1);
  } finally { nc.request = original; witness.settle = settle; }
  const observed = await readRequestLog(observer.log);
  assert.equal(observed.snapshot?.revision, before.revision + 1);
  assert.equal(observed.points.at(-1)?.id, winningId);
  assert.deepEqual(observed.snapshot?.head, winner.head);
  assert(!observed.points.some(point => point.id === id));
  assert.equal(witness.snapshot().pending.length, 0);
  const retry = await writePolicyHead(store, { reads: () => [], build: head => setOwner(head, owner) });
  assert.equal(retry.status, "landed");
  const after = await readRequestLog(observer.log);
  assert.equal(after.snapshot?.revision, before.revision + 2);
  assert.deepEqual(after.snapshot?.head.owners, { ...winner.head.owners, [JSON.stringify(owner)]: true });
  assert.equal(after.points.filter(point => point.id === winningId).length, 1);
  assert(!after.points.some(point => point.id === id));
}

export const policyStoreCells: readonly [string, (broker: HostedAuthFixture, account: HostedAuthAccount) => Promise<void>][] = [
  ["01 cut through settle and membership end through swept, observed on a second connection", fullCutAndEnd],
  ["02 documents stored before a stopped append do not move the head and the operation can commit", documentsBeforeHead],
  ["07 builder steps are accepted, one-field damage is refused before append, and retained damage is refused on read", transitionsRefuseDamage],
  ["08 owed for good: after a save marker recovery stores a stop; after a recovery marker no terminal can land", saveMarkerInterleaving],
  ["03 two stale-position writers each land once and a revision-aware builder restarts", concurrentWriters],
  ["04 a lost append acknowledgement is classified by the retained entry at position N", lostAcknowledgements],
  ["05 document writes are broker-write-once and idempotent", documentImmutability],
  ["06 only documents required by the operation stop its builder", selectiveDocumentFaults],
  ["09 broker restart preserves policy stores and the next write lands", policyStoreRestartCell],
  ["10 a policy entry makes room by a checkpoint and keeps promised entries", retainedRoomLimit],
  ["11 lifecycle runs advance by position and malformed or foreign values are unreadable", runStoreProgress],
  ["12 a 100-lifecycle end lands and document size is bounded by the leader read envelope", largeEndAndDocumentLimit],
  ["13 a finished end leaves the head once eight newer ends are finished, never in the step that finishes it", finishedEndRetention],
  ["14 compact and roomy policy histories keep the same results through repeated checkpoints", repeatedPolicyCheckpoints],
  ["15 unknown policy appends are classified by sequence after compaction", unknownAfterCompaction],
  ["16 an open save marker admits a policy checkpoint only after exclusion", policyBesideOpenMarker],
  ["17 an entry that disagrees with its document about being finished is not written", openFlagIsProved],
  ["18 reservations, plans and commits cannot end a different interval", attemptIntervals],
  ["19 end attempts disclose only the change ID and a dead worker cannot block the replacement", attemptRecovery],
  ["20 the marked head keeps room for every end at the exact byte limit and one below", markedHeadEdge],
  ["21 first use refuses a 16-digit revision without spending the witness claim", firstRevision],
  ["22 the writer and retained reader require the matching policy or end header", logKinds],
  ["23 a save marker with no room checkpoints without storing the save and the next try lands", async (broker, account) => {
    await markerNeedsCheckpoint(broker, account);
    await retrySaveAfterRecovery(broker, account);
  }],
  ["24 an end lands when one checkpoint reports that its old prefix was not removed", endAfterMissedRemoval],
  ["25 failed settlement reports an unknown append and a fresh read recovers it once", (broker, account) => settleLoss(broker, account, false)],
  ["26 failed settlement of a checkpoint is cleared by the new reading", (broker, account) => settleLoss(broker, account, true)],
  ["27 failed exclusion settlement leaves only the competing append before one retry", async (broker, account) => {
    const world = await openWorld(broker, account);
    try { await excludedSettlementLoss(world, false, 1); await excludedSettlementLoss(world, true, 2); }
    finally { await world.tagged.close(); }
  }],
];
