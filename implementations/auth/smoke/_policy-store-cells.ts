import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tagRecordFits } from "../src/tag-store-head.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { fixture, openConnection, person, reply, type Fixture } from "./_channel-tag-decision-fixture.js";
import { checkpointRequestLog, openRequestLog, readRequestLog } from "../src/channel-tag-log-broker.js";
import { tagAppendHeaders } from "../src/tag-store-broker.js";
import { encodeCheckpoint, encodeLogEvent, promisedSlots, rawTagPolicy, transitionHeader } from "../src/channel-tag-log-records.js";
import {
  commitCut, commitCutDocuments, commitMembershipEnd, commitMembershipEndDocuments, endKey, extendEnd, extendEndDocuments,
  clearOwner, installIntent, installIntentDocuments, intentKey, policyHeadDocuments, policyOf, policyTransition, receiptKey, reservationKey, reserveChange, setForbidMarker, setOwner, setStartedMark, settle, settleDocuments,
  type Built,
} from "../src/channel-tag-policy-head.js";
import { cutStanding } from "../src/cut-standing.js";
import { issuanceFenceRead } from "../src/cut-fence-reads.js";
import {
  openRecord, policyDocumentName, readPolicyChangeDocument, type PolicyEntity,
  policyDocumentLocator, encodePolicyChangeDocument,
} from "../src/policy-change-document.js";
import { completeRun, policyChangeFixture } from "./_policy-change-fixture.js";
import { openPolicyStores, provisionPolicyStores } from "../src/policy-store-broker.js";
import { readPolicy, writePolicyHead, type PolicyHeadStore, type PolicyWriteBuild, type PolicyWriteResult } from "../src/policy-head-write.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { decide, pin } from "./_channel-tag-decision-fixture.js";
import { recoverChannelTagEntries } from "../src/channel-tag-store.js";
import { retained } from "./_channel-tag-saved-request.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { advanceRun, startRun } from "../src/policy-lifecycle-run.js";
import { channelTagTerminalGrowth, tagPolicyRevision } from "../src/channel-tag-terminal.js";

const hex = (n: number, width = 32): string => n.toString(16).padStart(width, "0");
const lifecycle = (n: number): string => `lc${n}`.padEnd(26, "x");
const target = { kind: "agent", id: `ag_${"a".repeat(26)}` } as const;
const caller: PolicyEntity = person;
const now = 1_700_000_000_000;

type Opened = Awaited<ReturnType<typeof openWorld>>;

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

const next = async (store: PolicyHeadStore, reads: (head: Parameters<PolicyWriteBuild>[0]) => readonly string[], build: PolicyWriteBuild) => {
  const answer = await writePolicyHead(store, { reads, build });
  assert.equal(answer.status, "landed");
  if (answer.status !== "landed") throw new Error("policy head did not land");
  return answer.head;
};
type WriteNext = typeof next;

function cutRule(id: string) {
  return { v: 1 as const, id, who: target, action: "read" as const, which: { kind: "channel" as const, id: "work.pay" }, effect: "may-not" as const,
    author: { kind: "person" as const, id: person.id }, authorOwner: person.id, reach: "owner" as const, spaceOwnerTags: false, createdAt: now };
}

async function installPlan(world: Opened, kind: "cut" | "end-membership", changeId: string, attempt: string, receipt: string,
  change: { kind: "cut"; rule: ReturnType<typeof cutRule> } | { kind: "end-membership"; person: string }, altered: readonly PolicyEntity[], unresolved: readonly PolicyEntity[] = []) {
  const snapshot = await readPolicy(world.observer);
  assert.equal(snapshot.status, "read");
  if (snapshot.status !== "read") throw new Error("policy head unavailable");
  const request = { changeId, attempt, kind, receiptKey: receipt, base: policyOf(snapshot.head).revision, change, altered, reach: kind === "cut" ? [target] : [caller], unresolved };
  const reservation = world.change.reservationOf(request);
  await next(world.store, () => [], head => reserveChange(head, reservation));
  const locator = world.change.planFor(request), name = policyDocumentName(changeId, locator), bytes = world.change.documents[name];
  if (bytes === undefined) throw new Error("fixture did not build its plan");
  const plan = { locator, name, bytes };
  assert.equal(await world.store.policy.putDocument(plan.name, plan.bytes), "stored");
  await next(world.store, head => installIntentDocuments({ changeId, plan: plan.locator }),
    (head, documents) => installIntent(head, documents, { changeId, attempt, plan: plan.locator, change }));
  return { reservation, plan };
}

export async function preparePolicyCut(world: Opened, n: number) {
  const changeId = hex(n), attempt = `archive-cut-${n}`, requestId = `archive-cut-${n}`;
  const rule = cutRule(changeId), receipt = receiptKey(caller, requestId);
  await installPlan(world, "cut", changeId, attempt, receipt, { kind: "cut", rule }, []);
  return async (store: PolicyHeadStore) => writePolicyHead(store, { reads: head => commitCutDocuments(head, changeId),
    build: (head, documents) => commitCut(head, documents, { attempt, changeId, rule,
      audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + n, before: null, after: rule },
      receipt: { v: 1, caller, requestId, inputDigest: hex(n, 64), target: target.id, ruleId: changeId,
        revision: String(BigInt(policyOf(head).revision) + 1n), changed: false, affected: 0, at: now + n + 1 },
      altered: [], obligations: [], decisions: [], token: hex(2_000 + n) }),
  });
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
  await write(world.store, () => [], head => reserveChange(head, world.change.reservationOf(request)));
  await observed("clear");
  const locator = world.change.planFor(request), name = policyDocumentName(changeId, locator), bytes = world.change.documents[name]; assert(bytes);
  assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
  await write(world.store, () => [name], (head, documents) => installIntent(head, documents, { changeId, attempt, plan: locator, change: request.change }));
  await observed("fenced", "reached");
  const commit = (head: Parameters<PolicyWriteBuild>[0], documents: Parameters<PolicyWriteBuild>[1]): Built => commitCut(head, documents, {
    attempt, changeId, rule, audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: rule },
    receipt: { v: 1, caller, requestId: "cut-request", inputDigest: hex(1, 64), target: target.id, ruleId: changeId,
      revision: String(BigInt(policyOf(head).revision) + 1n), changed: true, affected: 1, at: now + 2 }, altered: [target],
    obligations: [{ principal: target, lifecycle: lifecycle(1), superseded: [], replace: false, readSteps: false }], decisions: [], token: hex(201),
  });
  const committed = await write(world.store, head => commitCutDocuments(head, changeId), commit);
  const read = await observed("fenced", "reached");
  const entry = committed.cut?.changes[`policychange.${changeId}`]; assert(entry);
  const document = readPolicyChangeDocument(read.documents, entry.document, { space: committed.space, incarnation: read.position.incarnation,
    changeId, kind: "cut", revision: entry.revision });
  assert.equal(document.status, "read"); if (document.status !== "read") return;
  const record = openRecord([document.document], lifecycle(1)); assert(record && !("status" in record));
  const run = completeRun(record);
  assert.deepEqual(cutStanding(committed, read.documents, {}, changeId), { status: "read", affected: 1, reissued: 0, targetMissed: false,
    waiting: ["eviction"], inForce: false });
  const settled = await write(world.store, settleDocuments, (head, documents) => settle(head, documents, { token: hex(202), runs: [run] }));
  const settledRead = await observed("clear");
  assert.deepEqual(cutStanding(settled, settledRead.documents, { [run.lifecycle]: run }, changeId), { status: "read", affected: 1, reissued: 0,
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
  await write(world.store, () => [], head => reserveChange(head, world.change.reservationOf(request))); assert.equal((await fence()).answer, "clear");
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
  const swept = await write(world.store, extendEndDocuments, (head, documents) => extendEnd(head, documents, { changeId, token: hex(204), swept: true }));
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
    await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(request)));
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
    world.tagged.placementAuthority.beforeAccept = async cut => { if (cut.kind === "policy") world.tagged.placementAuthority.setTime(1001); };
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
    const request = (n: number) => ({ v: 1 as const, changeId: hex(300 + n), attempt: `concurrent-${n}`, kind: "end-membership" as const,
      receiptKey: endKey(hex(300 + n)), base: policyOf(start.head).revision, deadline: now + n });
    const history = await readRequestLog(world.observer.log), startSequence = history.snapshot?.revision; assert(startSequence);
    const originalAccept = world.tagged.placementAuthority.beforeAccept;
    let releaseFirst: (() => void) | undefined, arrived: (() => void) | undefined, firstHeld = false;
    const held = new Promise<void>(resolve => { releaseFirst = resolve; }), firstAtAppend = new Promise<void>(resolve => { arrived = resolve; });
    const firstHeads: Parameters<PolicyWriteBuild>[0][] = [], secondHeads: Parameters<PolicyWriteBuild>[0][] = [];
    world.tagged.placementAuthority.beforeAccept = async cut => {
      if (cut.kind === "policy" && !firstHeld) { firstHeld = true; arrived?.(); await held; }
      await originalAccept?.(cut);
    };
    const first = writePolicyHead(world.store, { reads: () => [], build: head => { firstHeads.push(head); return reserveChange(head, { ...request(1), base: policyOf(head).revision }); } });
    let two;
    try {
      await Promise.race([firstAtAppend, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("first writer did not reach append")), 2_000))]);
      two = await writePolicyHead(world.store, { reads: () => [], build: head => { secondHeads.push(head); return reserveChange(head, { ...request(2), base: policyOf(head).revision }); } });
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
    const restarted = await writePolicyHead(world.store, { reads: () => [], build: head => { builds++; return reserveChange(head, { ...request(3), base }); } });
    assert.deepEqual([restarted.status, builds], ["restart", 1], "the builder owns revision restart and writes nothing");
    const afterRestart = await readPolicy(world.observer); assert(afterRestart.status === "read"); assert.equal(afterRestart.position.sequence, beforeRestart + 1, "only the owner move was appended");

    const overtakenBefore = await readPolicy(world.observer); assert(overtakenBefore.status === "read");
    const authority = world.tagged.placementAuthority, original = authority.beforeAccept;
    let inner = false, overtakenBuilds = 0, ownerNumber = 0;
    authority.beforeAccept = async cut => {
      if (cut.kind !== "policy" || inner) return original?.(cut);
      inner = true;
      try {
        const owner = `u_${String.fromCharCode(115 + ownerNumber).repeat(26)}`; ownerNumber++;
        assert.equal((await writePolicyHead(world.observer, { reads: () => [], build: head => setOwner(head, owner) })).status, "landed");
      } finally { inner = false; }
      return original?.(cut);
    };
    let overtaken;
    try { overtaken = await writePolicyHead(world.store, { reads: () => [], build: head => { overtakenBuilds++; return reserveChange(head, { v: 1,
      changeId: hex(399), attempt: "always-overtaken", kind: "end-membership", receiptKey: endKey(hex(399)), base: policyOf(head).revision, deadline: now + 399 }); } }); }
    finally { authority.beforeAccept = original; }
    assert.deepEqual([overtaken.status, overtakenBuilds], ["moved", 8]);
    const overtakenAfter = await readPolicy(world.observer); assert(overtakenAfter.status === "read");
    assert.equal(overtakenAfter.position.sequence, overtakenBefore.position.sequence + 8);
    assert.equal(Object.values(overtakenAfter.head.cut?.reservations ?? {}).some(row => row.attempt === "always-overtaken"), false);
    const control = await writePolicyHead(world.store, { reads: () => [], build: head => reserveChange(head, { v: 1,
      changeId: hex(399), attempt: "always-overtaken", kind: "end-membership", receiptKey: endKey(hex(399)), base: policyOf(head).revision, deadline: now + 399 }) });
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
  const refused = await startHostedAuthFixture("policy-room-eight", 1), refusedAccount = refused.accounts[0];
  if (refusedAccount === undefined) throw new Error("room fixture has no account");
  const crowded = await fixture(refused, refusedAccount, { maxRetainedMessages: 8 });
  try {
    const before = await crowded.read(), result = await crowded.call(person, "submit", "eight-places");
    assert.deepEqual(result, reply("eight-places", "V"), "eight places refuse the fresh registration");
    assert.deepEqual(await crowded.read(), before, "the refused registration appends nothing");
  } finally { await crowded.close(); await refused.close(); }

  const fill = async (label: string, maximum: number, firstBuild: boolean) => {
    const own = await startHostedAuthFixture(`policy-room-${label}`, 1), ownAccount = own.accounts[0];
    if (ownAccount === undefined) throw new Error("room fixture has no account");
    const tagged = await fixture(own, ownAccount, { maxRetainedMessages: maximum }), world = await openPolicyTestWorld(tagged, ownAccount);
    try {
      await tagged.register();
      const before = await readPolicy(world.observer); assert(before.status === "read");
      let builds = 0;
      const first = await writePolicyHead(world.store, { reads: () => [], build: head => { builds++; return setOwner(head, `u_${"k".repeat(26)}`); } });
      assert.deepEqual([first.status, builds], ["landed", firstBuild ? 1 : 2]);
      assert(first.status === "landed");
      const afterFirst = await readPolicy(world.observer); assert(afterFirst.status === "read");
      assert.deepEqual([afterFirst.head, afterFirst.position], [first.head, first.position]);
      if (!firstBuild) {
        assert.equal(first.position.sequence, before.position.sequence + 2, "at nine places the checkpoint and policy entry raise the position by two");
        assert.equal((await world.store.log.manager.streams.info(world.store.log.stream)).state.messages, 2,
          "at nine places the broker retains one checkpoint and one policy entry");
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
  await fill("ten", 10, true);
  await fill("nine", 9, false);

  const forms = (world: Opened, head: Parameters<PolicyWriteBuild>[0]) => {
    const currentTime = head.now; assert(currentTime !== null);
    const largest = Number.MAX_SAFE_INTEGER, x = (length: number) => "x".repeat(length);
    const id = `${world.store.log.placement.incarnation}:${x(36)}`, widest = { ...head, fence: largest, horizon: largest,
      floor: currentTime, lastTime: currentTime, ...(head.audit ? { audit: { ...head.audit, last: largest } } : {}) };
    const pending = Object.values(head.registrations).filter(row => row.terminal === undefined && row.stop === undefined).length;
    const growth = 128 + pending * (channelTagTerminalGrowth + (tagPolicyRevision(rawTagPolicy(head))?.length ?? 0));
    const marker = { kind: "prepare-save", epoch: largest, ref: x(36), terminalId: x(36), digest: x(64) } as const;
    const nextHeader = tagAppendHeaders(world.store.log.stream, id, largest, id);
    nextHeader.set(transitionHeader, encodeLogEvent(marker));
    const native = { ...marker, position: largest, id };
    const rows = Object.entries(head.registrations).map(([key, row]) => ({ attempt: row.attempt, key, epoch: largest,
      slots: row.terminal ? 0 : promisedSlots, marker: native, recovery: { ...native, kind: "recovery" as const }, cleanup: true as const }));
    const before = { position: largest, id, digest: x(64), revision: tagPolicyRevision(rawTagPolicy(head)), floor: widest.floor };
    const checkpoint = encodeCheckpoint({ v: 1, before, rows, head: widest });
    const checkpointHeader = tagAppendHeaders(world.store.log.stream, id, largest, id);
    checkpointHeader.set(transitionHeader, encodeLogEvent({ kind: "checkpoint", epoch: largest }));
    checkpointHeader.set("Nats-Rollup", "sub");
    return { next: { body: Buffer.byteLength(JSON.stringify(widest)) + growth, header: Buffer.byteLength(nextHeader.toString()) },
      checkpoint: { body: Buffer.byteLength(checkpoint) + growth, header: Buffer.byteLength(checkpointHeader.toString()) } };
  };
  const measuredFixture = await startHostedAuthFixture("policy-size-probe", 1), measuredAccount = measuredFixture.accounts[0];
  if (measuredAccount === undefined) throw new Error("size fixture has no account");
  const measuredTagged = await fixture(measuredFixture, measuredAccount), calibrate = await openPolicyTestWorld(measuredTagged, measuredAccount);
  let exact = 0;
  try {
    const read = await readPolicy(calibrate.observer); assert(read.status === "read");
    const built = reserveChange(read.head, { v: 1, changeId: hex(1800), attempt: "sized", kind: "end-membership",
      receiptKey: endKey(hex(1800)), base: policyOf(read.head).revision, deadline: now });
    assert(built.status === "next");
    const measured = forms(calibrate, built.head), payload = calibrate.tagged.writer.nc.info?.max_payload; assert(payload);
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
        obligations: [], decisions: [], decisionsServed: true, unresolved: [], person: `u_${"s".repeat(26)}`, swept: true }, hex(1800));
      const beforeDocuments = (await world.store.log.manager.streams.info(`KV_cotal_policy_documents_${ownAccount.space}`)).state.messages;
      const result = await writePolicyHead(world.store, { reads: () => [], build: head => {
        const built = reserveChange(head, { v: 1, changeId: hex(1800), attempt: "sized", kind: "end-membership",
          receiptKey: endKey(hex(1800)), base: policyOf(head).revision, deadline: now });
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
    await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(request)));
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
    await next(world.store, extendEndDocuments, (current, docs) => extendEnd(current, docs, { changeId, token: hex(1203), swept: true }));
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
      const built = cutWith(count)(before.head, before.documents); assert(built.status === "next");
      const [bytes] = Object.values(built.documents); assert(bytes);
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
    assert.deepEqual([landed.status, await documentCount()], ["landed", held + 1], "the same cut with one lifecycle less commits");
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
      const snapshot = await readPolicy(world.observer); assert(snapshot.status === "read");
      const request = { changeId, attempt, kind: "end-membership" as const, receiptKey: endKey(changeId), base: policyOf(snapshot.head).revision,
        change: { kind: "end-membership" as const, person: personId }, altered: [], reach: [], unresolved: [] };
      await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(request)));
      const plan = world.change.planFor(request), name = policyDocumentName(changeId, plan), bytes = world.change.documents[name]; assert(bytes);
      assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
      await next(world.store, () => [name], (head, docs) => installIntent(head, docs, { changeId, attempt, plan, change: request.change }));
      await next(world.store, head => commitMembershipEndDocuments(head, changeId), (head, docs) => commitMembershipEnd(head, docs,
        { attempt, changeId, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(1400 + index), at: now + index + 1 }));
    }
    for (const changeId of ids.slice(1, 7)) await next(world.store, extendEndDocuments, (head, docs) => extendEnd(head, docs,
      { changeId, token: hex(1500 + ids.indexOf(changeId)), swept: true }));
    const eighthBefore = await readPolicy(world.observer); assert(eighthBefore.status === "read");
    const eighthBuilt = extendEnd(eighthBefore.head, eighthBefore.documents, { changeId: ids[7]!, token: hex(1607), swept: true }); assert(eighthBuilt.status === "next");
    assert.equal(policyTransition(eighthBefore.head, eighthBuilt.head), true, "finishing end 8 without dropping end 1 is accepted");
    const endOneKey = `policychange.${ids[0]}`, eighthCut = eighthBuilt.head.cut; assert(eighthCut);
    const { [endOneKey]: _removed, ...withoutEndOne } = eighthCut.changes;
    assert.equal(policyTransition(eighthBefore.head, { ...eighthBuilt.head, cut: { ...eighthCut, changes: withoutEndOne } }), false,
      "seven newer finished ends do not allow end 1 to leave");
    await next(world.store, extendEndDocuments, () => eighthBuilt);
    const control = await readPolicy(world.observer); assert(control.status === "read");
    assert.deepEqual(Object.keys(control.head.cut?.changes ?? {}).sort(), [cutKey, ...ids.map(id => `policychange.${id}`)].sort(),
      "the cut and all ten ends remain after end 8 finishes");
    await next(world.store, extendEndDocuments, (head, docs) => extendEnd(head, docs, { changeId: ids[8]!, token: hex(1608), swept: true }));
    const finishAndCheck = async (changeId: string, leaving?: string) => {
      const before = await readPolicy(world.observer); assert(before.status === "read");
      const built = extendEnd(before.head, before.documents, { changeId, token: hex(1600 + ids.indexOf(changeId)), swept: true }); assert(built.status === "next");
      assert.equal(policyTransition(before.head, built.head), true);
      if (changeId === ids[0]) {
        const cut = built.head.cut; assert(cut);
        const { [cutKey]: _cut, ...withoutCut } = cut.changes;
        assert.equal(policyTransition(before.head, { ...built.head, cut: { ...cut, changes: withoutCut } }), false,
          "a finished cut stays even behind eight newer finished ends");
      }
      await next(world.store, extendEndDocuments, () => built);
      const after = await readPolicy(world.observer); assert(after.status === "read"); assert.deepEqual(after.head, built.head);
      assert.deepEqual(Object.keys(after.head.cut?.changes ?? {}).sort(), Object.keys(before.head.cut?.changes ?? {}).filter(key => key !== `policychange.${leaving}`).sort());
    };
    await finishAndCheck(ids[9]!, ids[1]!);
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
    const refuseThenLand = async (label: string, changeId: string, says: boolean, reads: (head: Parameters<PolicyWriteBuild>[0]) => readonly string[], build: PolicyWriteBuild) => {
      const key = `policychange.${changeId}`, before = await readPolicy(world.observer); assert(before.status === "read");
      const answer = await writePolicyHead(world.store, { reads, build: (head, documents) => {
        const built = build(head, documents); if (built.status !== "next") return built;
        const cut = built.head.cut, entry = cut?.changes[key]; assert(cut && entry);
        assert.equal(entry.open, !says, `${label}: the builder says the opposite`);
        const altered = { ...built.head, cut: { ...cut, changes: { ...cut.changes, [key]: { ...entry, open: says } } } };
        assert.equal(policyTransition(head, altered), true, `${label}: the head alone does not show it`);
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
    await refuseThenLand("a swept mark that finishes an end does not say open", endId, true, extendEndDocuments, (head, documents) => extendEnd(head, documents, { changeId: endId, token: hex(1715), swept: true }));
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
      const write: WriteNext = async (store, reads, build) => {
        const answer = await writePolicyHead(store, { reads, build });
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
      return { answers, revision: policyOf(final.head).revision, keys: {
        members: Object.keys(final.head.members).sort(), agents: Object.keys(final.head.agents).sort(), registrations: Object.keys(final.head.registrations).sort(),
        owners: Object.keys(final.head.owners ?? {}).sort(), rules: Object.keys(state.rules).sort(), receipts: Object.keys(state.receipts).sort(),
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
        unresolved: [], person: `u_${"s".repeat(26)}`, swept: true }, hex(1900));
      const build = (head: Parameters<PolicyWriteBuild>[0]) => {
        const built = reserveChange(head, { v: 1, changeId, attempt: "marker-policy", kind: "end-membership", receiptKey: endKey(changeId),
          base: policyOf(head).revision, deadline: now });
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
  assert.deepEqual([await run("compact", 10, true), await run("roomy", 12, false)], ["landed", "landed"]);
}

async function selectiveDocumentFaults(broker: HostedAuthFixture, account: HostedAuthAccount): Promise<void> {
  const world = await openWorld(broker, account);
  try {
    const changeId = hex(600), attempt = "missing-plan", rule = cutRule(changeId);
    const snapshot = await readPolicy(world.observer); assert(snapshot.status === "read");
    const request = { changeId, attempt, kind: "cut" as const, receiptKey: receiptKey(caller, "missing-plan"), base: policyOf(snapshot.head).revision,
      change: { kind: "cut" as const, rule }, altered: [], reach: [target], unresolved: [] };
    await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(request)));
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
    await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(openRequest)));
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
      const endRequest = { changeId: endChangeId, attempt: endAttempt, kind: "end-membership" as const, receiptKey: endKey(endChangeId),
        base: policyOf(at.head).revision, change: { kind: "end-membership" as const, person: endedPerson },
        altered: [], reach: [], unresolved: [] };
      await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(endRequest)));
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
    await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(endRequest)));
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
      const sweptResult = await writePolicyHead(world.store, { reads: extendEndDocuments, build: (head, documents) => extendEnd(head,
        documents, { changeId: endId, token: hex(603), swept: true }) });
      assert.equal(sweptResult.status, "landed", "work on an existing end does not read or re-prove its inputs");
      assert.equal(inputFaults, 1, "only the control read asked for the inputs document");
    } finally { nc.request = requestRead; }

    const missingId = hex(604), missingAttempt = "never-stored-inputs", missingSnapshot = await readPolicy(world.observer); assert(missingSnapshot.status === "read");
    const missingInputs = policyDocumentLocator(hex(604), new TextEncoder().encode("never stored"));
    const missingRequest = { changeId: missingId, attempt: missingAttempt, kind: "end-membership" as const, receiptKey: endKey(missingId),
      base: policyOf(missingSnapshot.head).revision, change: { kind: "end-membership" as const, person: `u_${"z".repeat(26)}` }, altered: [], reach: [], unresolved: [target] };
    await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(missingRequest)));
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
    const accept = async (label: string, reads: (head: Parameters<PolicyWriteBuild>[0]) => readonly string[], build: PolicyWriteBuild) => {
      const before = await readPolicy(world.observer); assert(before.status === "read");
      const after = await next(world.store, reads, build);
      assert.equal(policyTransition(before.head, after), true, label);
      return after;
    };
    const marksBase = await readPolicy(world.observer); assert(marksBase.status === "read");
    await accept("f: started", () => [], setStartedMark);
    await accept("f: forbid after started", () => [], setForbidMarker);
    await accept("g: owner added", () => [], head => setOwner(head, person.id));
    await accept("g: owner removed", () => [], head => clearOwner(head, person.id));
    const forbidFirst = setForbidMarker(marksBase.head); assert(forbidFirst.status === "next");
    const startedAfter = setStartedMark(forbidFirst.head); assert(startedAfter.status === "next");
    assert.equal(policyTransition(marksBase.head, forbidFirst.head) && policyTransition(forbidFirst.head, startedAfter.head), true, "f: both marks are accepted in the other order");
    const otherMember = `u_${"b".repeat(26)}`;
    const cutId = hex(70), cutAttempt = "transition-cut", rule = cutRule(cutId), cutReceipt = receiptKey(caller, "transition-cut");
    const beforeCut = await readPolicy(world.observer); assert(beforeCut.status === "read");
    const cutRequest = { changeId: cutId, attempt: cutAttempt, kind: "cut" as const, receiptKey: cutReceipt, base: policyOf(beforeCut.head).revision,
      change: { kind: "cut" as const, rule }, altered: [], reach: [target], unresolved: [] };
    await accept("a: reservation", () => [], head => reserveChange(head, world.change.reservationOf(cutRequest)));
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
      await accept(`a: end reservation ${n}`, () => [], head => reserveChange(head, world.change.reservationOf(request)));
      const plan = world.change.planFor(request), name = policyDocumentName(changeId, plan), bytes = world.change.documents[name]; assert(bytes);
      assert.equal(await world.store.policy.putDocument(name, bytes), "stored");
      await accept(`b: end intent ${n}`, () => [name], (head, documents) => installIntent(head, documents, { changeId, attempt, plan, change: request.change }));
      return accept(`d: end commit ${n}`, head => commitMembershipEndDocuments(head, changeId), (head, documents) => commitMembershipEnd(head, documents,
        { attempt, changeId, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(200 + n), at: now + n }));
    };
    await end(71);
    const twoEnds = await end(72);
    assert.equal(twoEnds.cut?.changes[`policychange.${hex(71)}`]?.later, true, "the second end marks the earlier open end later");
    await accept("e: work closes an end", extendEndDocuments, (head, documents) => extendEnd(head, documents, { changeId: hex(72), token: hex(372), swept: true }));

    const extraEndId = hex(77), extraAttempt = "other-member-damage", extraSnapshot = await readPolicy(world.observer); assert(extraSnapshot.status === "read");
    const extraRequest = { changeId: extraEndId, attempt: extraAttempt, kind: "end-membership" as const, receiptKey: endKey(extraEndId),
      base: policyOf(extraSnapshot.head).revision, change: { kind: "end-membership" as const, person: person.id }, altered: [], reach: [caller], unresolved: [] };
    await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(extraRequest)));
    const extraPlan = world.change.planFor(extraRequest), extraName = policyDocumentName(extraEndId, extraPlan), extraBytes = world.change.documents[extraName]; assert(extraBytes);
    assert.equal(await world.store.policy.putDocument(extraName, extraBytes), "stored");
    await next(world.store, () => [extraName], (head, documents) => installIntent(head, documents,
      { changeId: extraEndId, attempt: extraAttempt, plan: extraPlan, change: extraRequest.change }));
    const beforeExtra = await readPolicy(world.observer); assert(beforeExtra.status === "read");
    const extraControl = commitMembershipEnd(beforeExtra.head, beforeExtra.documents, { attempt: extraAttempt, changeId: extraEndId, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(377), at: now + 77 });
    assert.equal(extraControl.status, "next"); assert(extraControl.status === "next");
    assert.equal(policyTransition(beforeExtra.head, extraControl.head), true, "the end commit control is accepted");
    await assert.rejects(() => writePolicyHead(world.store, { reads: head => commitMembershipEndDocuments(head, extraEndId), build: () => ({ ...extraControl,
      head: { ...extraControl.head, members: { ...extraControl.head.members, [JSON.stringify(otherMember)]: null } } }) }), /ChannelTagTransitionUnproved/,
    "an end commit that also nulls another member is refused");
    const afterExtra = await readPolicy(world.observer); assert(afterExtra.status === "read"); assert.equal(afterExtra.position.sequence, beforeExtra.position.sequence);
    await next(world.store, head => commitMembershipEndDocuments(head, extraEndId), () => extraControl);

    const reject = async (label: string, build: PolicyWriteBuild, edit: (head: Parameters<PolicyWriteBuild>[0]) => Parameters<PolicyWriteBuild>[0]) => {
      const before = await readPolicy(world.observer); assert(before.status === "read");
      const control = build(before.head, before.documents); assert.equal(control.status, "next", `${label}: builder control is accepted`);
      if (control.status !== "next") return;
      assert.equal(policyTransition(before.head, control.head), true, `${label}: transition control is accepted`);
      await assert.rejects(() => writePolicyHead(world.store, { reads: () => [], build: () => ({ ...control, head: edit(control.head) }) }), /ChannelTagTransitionUnproved/, label);
      const after = await readPolicy(world.observer); assert(after.status === "read");
      assert.equal(after.position.sequence, before.position.sequence, `${label}: no entry was appended`);
    };
    const without = <T>(rows: Record<string, T>, key: string) => Object.fromEntries(Object.entries(rows).filter(([name]) => name !== key));
    const editCut = (head: Parameters<PolicyWriteBuild>[0], edit: (cut: NonNullable<Parameters<PolicyWriteBuild>[0]["cut"]>) => NonNullable<Parameters<PolicyWriteBuild>[0]["cut"]>) => {
      if (head.cut === undefined) throw new Error("head has no cut state");
      return { ...head, cut: edit(head.cut) };
    };
    const reservationBuild = (head: Parameters<PolicyWriteBuild>[0]) => reserveChange(head, { v: 1, changeId: hex(799), attempt: "damage-control", kind: "end-membership",
      receiptKey: endKey(hex(799)), base: policyOf(head).revision, deadline: now + 799 });
    const workBuild = (head: Parameters<PolicyWriteBuild>[0], documents: Parameters<PolicyWriteBuild>[1]) => extendEnd(head, documents,
      { changeId: extraEndId, token: hex(799), swept: true });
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
    assert.equal(policyTransition(tokenHead.head, tokenControl), true, "the same open bytes under another token are accepted");
    await reject("an end closes with the same document bytes under another token", workBuild, head => editCut(head, cut => {
      const entry = cut.changes[tokenKey]; if (entry === undefined) throw new Error("end 71 is absent");
      return { ...cut, changes: { ...cut.changes, [tokenKey]: { ...entry, open: false, document: newLocator } } };
    }));
    await reject("a rule leaves", reservationBuild, head => editCut(head, cut => ({ ...cut, rules: without(cut.rules, cutId) })));
    await reject("a receipt leaves", reservationBuild, head => editCut(head, cut => ({ ...cut, receipts: without(cut.receipts, cutReceipt) })));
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
    const reservation = world.change.reservationOf(badRequest), reserved = reserveChange(setup.head, reservation); assert(reserved.status === "next");
    const badReservationKey = reservationKey(badId);
    await assert.rejects(() => writePolicyHead(world.store, { reads: () => [], build: () => ({ ...reserved,
      head: editCut(reserved.head, cut => ({ ...cut, reservations: { ...cut.reservations,
        [badReservationKey]: { ...reservation, base: String(BigInt(reservation.base) + 1n) } } })) }) }), /ChannelTagTransitionUnproved/,
    "a reservation at another base is refused");
    await next(world.store, () => [], head => reserveChange(head, reservation));
    const plan = world.change.planFor(badRequest), planName = policyDocumentName(badId, plan), planBytes = world.change.documents[planName]; assert(planBytes);
    assert.equal(await world.store.policy.putDocument(planName, planBytes), "stored");
    const reservedRead = await readPolicy(world.observer); assert(reservedRead.status === "read");
    const intent = installIntent(reservedRead.head, { [planName]: planBytes }, { changeId: badId, attempt: badAttempt, plan, change: badRequest.change }); assert(intent.status === "next");
    const intentKeyName = intentKey(badId);
    const installedIntent = intent.head.cut?.intents[intentKeyName]; assert(installedIntent);
    await assert.rejects(() => writePolicyHead(world.store, { reads: () => [planName], build: () => ({ ...intent,
      head: editCut(intent.head, cut => ({ ...cut, intents: { ...cut.intents, [intentKeyName]: { ...installedIntent, receiptKey: receiptKey(caller, "other-request") } } })) }) }),
    /ChannelTagTransitionUnproved/, "an intent whose receipt differs from its reservation is refused");
    await assert.rejects(() => writePolicyHead(world.store, { reads: () => [planName], build: () => ({ ...intent,
      head: editCut(intent.head, cut => ({ ...cut, intents: { ...cut.intents, [intentKeyName]: { ...installedIntent,
        base: String(BigInt(policyOf(reservedRead.head).revision) + 1n) } } })) }) }), /ChannelTagTransitionUnproved/,
    "a new intent whose base is not the head revision is refused");
    await assert.rejects(() => writePolicyHead(world.store, { reads: () => [planName], build: () => ({ ...intent,
      head: editCut(intent.head, cut => ({ ...cut, intents: { ...cut.intents, [intentKeyName]: { ...installedIntent,
        kind: "end-membership", change: { kind: "end-membership", person: person.id }, receiptKey: endKey(badId) } } })) }) }), /ChannelTagTransitionUnproved/,
    "a new intent whose kind differs from its reservation is refused");
    await next(world.store, () => [planName], (head, documents) => installIntent(head, documents, { changeId: badId, attempt: badAttempt, plan, change: badRequest.change }));
    const intendedRead = await readPolicy(world.observer); assert(intendedRead.status === "read");
    const validCommit = commitCut(intendedRead.head, intendedRead.documents, { attempt: badAttempt, changeId: badId, rule: badRule,
      audit: { v: 1, seq: (intendedRead.head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: badRule },
      receipt: { v: 1, caller, requestId: "transition-bad", inputDigest: hex(73, 64), target: target.id, ruleId: badId,
        revision: String(BigInt(policyOf(intendedRead.head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(273) });
    assert(validCommit.status === "next");
    const oldIntent = intendedRead.head.cut?.intents[intentKeyName]; assert(oldIntent);
    await assert.rejects(() => writePolicyHead(world.store, { reads: head => commitCutDocuments(head, badId), build: () => ({ ...validCommit,
      head: editCut(validCommit.head, cut => ({ ...cut, intents: { ...cut.intents, [intentKeyName]: oldIntent } })) }) }), /ChannelTagTransitionUnproved/,
    "a commit whose intent stays is refused");
    const otherRule = { ...badRule, which: { kind: "channel" as const, id: "work.other" } };
    const committedRule = validCommit.head.cut?.rules[badId]; assert(committedRule);
    await assert.rejects(() => writePolicyHead(world.store, { reads: head => commitCutDocuments(head, badId), build: () => ({ ...validCommit,
      head: editCut(validCommit.head, cut => ({ ...cut, rules: { ...cut.rules, [badId]: { rule: otherRule, audit: {
        ...committedRule.audit, after: otherRule } } } })) }) }), /ChannelTagTransitionUnproved/,
    "a cut whose rule differs from its intent is refused");
    const endIntent = { ...oldIntent, kind: "end-membership" as const, change: { kind: "end-membership" as const, person: person.id }, receiptKey: endKey(badId) };
    const endBefore = editCut(intendedRead.head, cut => ({ ...cut, intents: { ...cut.intents, [intentKeyName]: endIntent } }));
    assert.equal(policyTransition(intendedRead.head, validCommit.head), true, "the cut commit control is accepted");
    assert.equal(policyTransition(endBefore, validCommit.head), false, "the same cut commit whose before-head intent is an end is refused");

    const movedId = hex(75), movedAttempt = "moved-reservation", movedRule = cutRule(movedId), movedReceipt = receiptKey(caller, "moved-reservation");
    const movedStart = await readPolicy(world.observer); assert(movedStart.status === "read");
    const oldRequest = { changeId: movedId, attempt: movedAttempt, kind: "cut" as const, receiptKey: movedReceipt, base: policyOf(movedStart.head).revision,
      change: { kind: "cut" as const, rule: movedRule }, altered: [], reach: [target], unresolved: [] };
    await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(oldRequest)));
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
    await next(world.store, head => commitCutDocuments(head, movedId), (head, documents) => commitCut(head, documents, { attempt: movedAttempt,
      changeId: movedId, rule: movedRule, audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: movedRule },
      receipt: { v: 1, caller, requestId: "moved-reservation", inputDigest: hex(75, 64), target: target.id, ruleId: movedId,
        revision: String(BigInt(policyOf(head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(275) }));

    const installedId = hex(76), installedAttempt = "moved-intent", installedRule = cutRule(installedId), installedReceipt = receiptKey(caller, "moved-intent");
    const installedStart = await readPolicy(world.observer); assert(installedStart.status === "read");
    const installedRequest = { changeId: installedId, attempt: installedAttempt, kind: "cut" as const, receiptKey: installedReceipt,
      base: policyOf(installedStart.head).revision, change: { kind: "cut" as const, rule: installedRule }, altered: [], reach: [target], unresolved: [] };
    await next(world.store, () => [], head => reserveChange(head, world.change.reservationOf(installedRequest)));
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
    await next(world.store, head => commitCutDocuments(head, installedId), (head, documents) => commitCut(head, documents, { attempt: installedAttempt,
      changeId: installedId, rule: installedRule, audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: caller, at: now + 1, before: null, after: installedRule },
      receipt: { v: 1, caller, requestId: "moved-intent", inputDigest: hex(76, 64), target: target.id, ruleId: installedId,
        revision: String(BigInt(policyOf(head).revision) + 1n), changed: false, affected: 0, at: now + 2 }, altered: [], obligations: [], decisions: [], token: hex(277) }));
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
    try {
      const original = await f.register(person, "7"), before = await f.read();
      if (hook === "abort") f.loseOwner();
      const result = await decide(f, original, await pin(f));
      assert.equal(result.kind, hook === "save" ? "stored" : "unresolved");
      if (hook === "abort") assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0] ?? { owner: f.authority.owner }), "owed");
      const messages = await retained(f, before.position + 1);
      const events = messages.map(message => message.header?.get("Cotal-Tag-Transition")?.split(":", 1)[0]);
      assert.deepEqual(events, hook === "save" ? ["prepare-save", "save"] : ["recovery", "terminal"], `${hook} control: exact two-entry marker/result pair`);
      assert.equal(messages.length, 2, `${hook} control: exact entry count`);
      return messages.length;
    } finally { await f.close(); }
  };
  const interrupted = async (hook: "save" | "abort") => {
    const { f } = await effectFixture(broker, account, neutralSave), world = await openPolicyTestWorld(f, account);
    try {
      const original = await f.register(person, "7"), before = await f.read(), assignments = JSON.stringify((before.head.policy as { assignments: unknown }).assignments);
      const changeId = hook === "save" ? hex(80) : hex(81), attempt = `end-between-${hook}`;
      await installPlan(world, "end-membership", changeId, attempt, endKey(changeId), { kind: "end-membership", person: person.id }, []);
      const landEnd = async () => { await next(world.store, head => commitMembershipEndDocuments(head, changeId), (head, documents) => commitMembershipEnd(head, documents,
        { attempt, changeId, altered: [], obligations: [], decisions: [], unresolved: [], token: hook === "save" ? hex(280) : hex(281), at: now + 4 })); };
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
      assert.deepEqual(events, hook === "save" ? ["policy", "policy", "prepare-save", "policy", "recovery", "terminal"] : ["policy", "policy", "recovery", "policy"],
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
    assert.deepEqual([await control(hook), await interrupted(hook)], [2, hook === "save" ? 6 : 4], `${hook}: control and interrupted logs have exact counts`);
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
    const standing = cutStanding(before.head, documents, {}, changeId);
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
    assert.deepEqual([issuanceFenceRead(after, after.documents, { kind: "agent", record: { agentUid: target.id, owner: person.id },
      chain: { v: 1, agentUid: target.id, startChain: [] } }), cutStanding(after.head, after.documents, {}, changeId)], [fence, standing]);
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
];
