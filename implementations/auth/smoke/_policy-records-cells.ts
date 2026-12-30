import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { canonicalJson, MAX_CHANNEL_LENGTH } from "@cotal-ai/core";
import { auditRecord, putAuditRecord, readAuditArchive } from "../src/channel-tag-audit-archive.js";
import { evaluateAccess, type AccessRule } from "../src/access-evaluator.js";
import { accessRulePolicy } from "../src/access-rule-policy.js";
import type { PersonReadForbid } from "../src/access-rule-record.js";
import { authorizeCutAgent } from "../src/cut-agent-authority.js";
import {
  admitMember, admitMemberDocuments, changeKey, commitCut, commitMembershipEnd, commitMembershipEndDocuments, commitPersonReadForbid,
  dropAttempt, endKey, extendEnd, extendEndDocuments, installIntent, installIntentDocuments, intentKey, nextPolicyRevision, ownerKey, policyOf,
  policyTransition, receiptKey, removePersonReadForbid, reservationKey, reserveChange, setForbidMarker, setOwner, setStartedMark, settle, settleDocuments,
  type Built,
} from "../src/channel-tag-policy-head.js";
import { appendRequestLog, checkpointRequestLog, logTime, openRequestLog, policyLogFits, readRequestLog } from "../src/channel-tag-log-broker.js";
import { removableRows } from "../src/channel-tag-log-write.js";
import { encodeCheckpoint, encodeLogEvent, logDigest, transitionHeader } from "../src/channel-tag-log-records.js";
import { decodeRegistrationHead, type RegistrationHead } from "../src/channel-tag-store.js";
import { cutStanding } from "../src/cut-standing.js";
import { encodePolicyChangeDocument, openRecord, policyDocumentLocator, policyDocumentName, readPolicyChangeDocument,
  type CutWaits, type PolicyEntity } from "../src/policy-change-document.js";
import { readPolicy, writePolicyHead, type PolicyWriteBuild } from "../src/policy-head-write.js";
import { cutRuleDigest, readPolicyRecord, readPolicyRecords, type PolicyRecords, type PolicyRecordTip } from "../src/policy-records.js";
import { localLogAuthority } from "../src/local-policy-service.js";
import { tagAppendHeaders } from "../src/tag-store-broker.js";
import { decide, fixture, person, pin, reply } from "./_channel-tag-decision-fixture.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { brokerRecord, brokerRecords, completeRun, emptyRecords, policyChangeFixture, sweepOrdinary, type TestRequest } from "./_policy-change-fixture.js";
import { completeEmptyStart, openPolicyTestWorld, preparePolicyCut, type Opened } from "./_policy-store-cells.js";
import { hex, key } from "./_policy-start-fixture.js";
import { effectFixture } from "./channel-tag-decision-effects.js";

type Cell = (broker: HostedAuthFixture, account: HostedAuthAccount) => Promise<void>;
type Records = PolicyRecords;
const markId = hex(9_999), now = 1000, other = key(8), third = key(9);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const noReads = () => [];
const revision = (head: RegistrationHead) => policyOf(head).revision;
const personOf = (id: string) => ({ kind: "person", id } as const);
const agentOf = (n: number) => ({ kind: "agent", id: `ag_${key(n).slice(2)}` } as const);
const lifecycle = (n: number) => `lc${n}`.padEnd(26, "x");
const ruleFor = (n: number, actor: ReturnType<typeof personOf> = person, name = `room.${n}`): AccessRule => ({ v: 1, id: hex(n), who: agentOf(n), action: "read",
  which: { kind: "channel", id: name }, effect: "may-not", author: actor, authorOwner: actor.id, reach: "owner", spaceOwnerTags: false, createdAt: now });
const obligation = (n: number, principal: PolicyEntity = agentOf(n)) => ({ principal, lifecycle: lifecycle(n), superseded: [], replace: false, readSteps: false });
const deferred = () => { let release!: () => void; const ready = new Promise<void>(resolve => { release = resolve; }); return { ready, release }; };

async function snapshot(world: Opened) {
  const found = await readPolicy(world.observer);
  assert(found.status === "read");
  return found;
}

async function storeState(world: Opened) {
  const { state } = await world.observer.log.manager.streams.info(world.observer.log.stream);
  return { snapshot: await snapshot(world), entries: state.messages, position: state.last_seq };
}

const documentCount = async (world: Opened) => (await world.observer.log.manager.streams.info(`KV_cotal_policy_documents_${world.store.log.placement.space}`)).state.messages;
const write = (world: Opened, build: PolicyWriteBuild, reads = noReads as (head: RegistrationHead) => readonly string[]) => writePolicyHead(world.store, { reads, build });
const writeRecords = (world: Opened, build: PolicyWriteBuild<Records>, reads = noReads as (head: RegistrationHead) => readonly string[]) =>
  writePolicyHead(world.store, { reads, observe: head => brokerRecords(world.observer, head), build });

async function land(world: Opened, build: PolicyWriteBuild, reads?: (head: RegistrationHead) => readonly string[]) {
  const result = await write(world, build, reads);
  assert(result.status === "landed", result.status);
  return result.head;
}

async function inWorld<T>(broker: HostedAuthFixture, account: HostedAuthAccount, run: (world: Opened) => Promise<T>, options?: Parameters<typeof fixture>[2]) {
  return withTagged(await fixture(broker, account, options), account, run);
}

async function withTagged<T>(tagged: Opened["tagged"], account: HostedAuthAccount, run: (world: Opened) => Promise<T>) {
  try {
    assert.equal(tagged.inspector.nc.info?.version, "2.15.1");
    const world = await openPolicyTestWorld(tagged, account);
    try { return await run(world); }
    finally { for (const kind of ["documents", "runs"]) await world.store.log.manager.streams.delete(`KV_cotal_policy_${kind}_${account.space}`); }
  } finally { await tagged.close(); }
}

async function enable(world: Opened) {
  await land(world, head => setStartedMark(head, markId));
  await completeEmptyStart(world, markId);
  return land(world, setForbidMarker);
}

async function install(world: Opened, request: TestRequest) {
  const plan = world.change.planFor(request), name = policyDocumentName(request.changeId, plan), document = world.change.documents[name];
  assert(document && await world.store.policy.putDocument(name, document) === "stored");
  return write(world, (head, docs) => installIntent(head, docs, { changeId: request.changeId, attempt: request.attempt, change: request.change, plan }),
    () => installIntentDocuments({ changeId: request.changeId, plan }));
}

function reserve(world: Opened, request: TestRequest) {
  const at = logTime(world.store.log);
  return request.change.kind === "cut"
    ? writeRecords(world, (head, _docs, records) => reserveChange(head, world.change.reservationOf(request, head, at), at, records))
    : write(world, head => reserveChange(head, world.change.reservationOf(request, head, at), at));
}

function cutRequest(head: RegistrationHead, n: number, caller: PolicyEntity = person): TestRequest {
  const rule = caller.kind === "person" ? ruleFor(n, personOf(caller.id))
    : { ...ruleFor(n), author: { kind: "agent" as const, agentUid: caller.id } };
  return { changeId: rule.id, attempt: `archive-cut-${n}`, receiptKey: receiptKey(caller, `archive-cut-${n}`), base: revision(head),
    change: { kind: "cut", rule }, altered: [], reach: [agentOf(n)], unresolved: [] };
}

function cut(world: Opened, n: number, options?: Parameters<typeof preparePolicyCut>[2]) {
  return preparePolicyCut(world, n, { rule: ruleFor(n), ...options }).then(commit => commit(world.store));
}

function changeDocument(world: Opened, read: Awaited<ReturnType<typeof snapshot>>, id: string) {
  const entry = read.head.cut?.changes[changeKey(id)];
  assert(entry);
  const document = readPolicyChangeDocument(read.documents, entry.document, { changeId: id, kind: entry.kind, revision: entry.revision,
    space: read.head.space, incarnation: world.store.log.placement.incarnation });
  assert(document.status === "read");
  return document.document;
}

async function closeRuns(world: Opened, ...lifecycles: number[]) {
  const read = await snapshot(world), open = Object.entries(read.head.cut?.changes ?? {}).flatMap(([name, row]) => row.open ? [changeDocument(world, read, name.slice("policychange.".length))] : []);
  const runs = lifecycles.map(n => { const record = openRecord(open, lifecycle(n)); assert(record && !("status" in record)); return completeRun(record); });
  return land(world, (head, docs) => settle(head, docs, { token: world.change.nextToken(), runs }), settleDocuments);
}

async function end(world: Opened, n: number, member: string, unresolved: readonly PolicyEntity[] = []) {
  const start = await snapshot(world), changeId = hex(n), attempt = `end-${n}`;
  const request: TestRequest = { changeId, attempt, receiptKey: endKey(changeId), base: revision(start.head),
    change: { kind: "end-membership", person: member }, altered: [], reach: [personOf(member)], unresolved };
  assert.equal((await reserve(world, request)).status, "landed");
  assert.equal((await install(world, request)).status, "landed");
  const token = world.change.nextToken(), input = Buffer.from(`compared-${n}`), inputs = policyDocumentLocator(token, input);
  if (unresolved.length) assert.equal(await world.store.policy.putDocument(policyDocumentName(changeId, inputs), input), "stored");
  await land(world, (head, docs) => commitMembershipEnd(head, docs, { changeId, attempt, altered: [], obligations: [], decisions: [], unresolved,
    ...(unresolved.length ? { inputs } : {}), token, at: now }), head => commitMembershipEndDocuments(head, changeId));
  if (!unresolved.length) await land(world, (head, docs) => sweepOrdinary(head, docs, { changeId, token: world.change.nextToken() }), extendEndDocuments);
}

async function standing(world: Opened, n: number) {
  const read = await snapshot(world), id = hex(n), records = await brokerRecords(world.observer, read.head), archived = records.left.get(id);
  const docs = { ...read.documents };
  if (archived) {
    const stored = await world.observer.policy.readDocuments([policyDocumentName(id, archived.document)]);
    assert(stored.status === "read");
    Object.assign(docs, stored.documents);
  }
  return cutStanding(read.head, docs, {}, id, records);
}

const forbidRule = (n: number, channel = `forbid.${n}`, id = hex(n)): PersonReadForbid => ({ v: 1, id, who: person, action: "read",
  which: { kind: "channel", id: channel }, effect: "may-not", createdAt: now });
const setRule = (world: Opened, rule: PersonReadForbid) => writeRecords(world, (head, _docs, records) => commitPersonReadForbid(head, rule, revision(head), records));
const removeRule = (world: Opened, rule: PersonReadForbid) => writeRecords(world, (head, _docs, records) => removePersonReadForbid(head, rule.who.id, rule.which.id, revision(head), now, records));

function headShape(head: RegistrationHead) {
  const state = head.cut!;
  return { fields: Object.keys(state).sort(), reservations: Object.keys(state.reservations).length, intents: Object.keys(state.intents).length,
    kinds: Object.values(state.changes).map(row => row.kind).sort() };
}

const countWidth = (head: RegistrationHead) => [head.auditSeq, revision(head), head.cut?.records?.n, head.cut?.records?.forbids]
  .reduce<number>((width, value) => width + String(value).length, 0);

const hundredCuts: Cell = (broker, account) => inWorld(broker, account, async world => {
  const callers = [person, personOf(other), personOf(third)];
  await world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(other)]: "other", [ownerKey(third)]: "third" } }));
  await enable(world);
  let twenty: RegistrationHead | undefined;
  for (let n = 1; n <= 100; n++) {
    const caller = callers[(n - 1) % callers.length]!;
    const result = await cut(world, n, { caller, rule: ruleFor(n, caller) });
    assert.equal(result.status, "landed");
    if (n === 20) twenty = result.head;
  }
  assert(twenty);
  const { head } = await snapshot(world), records = await brokerRecords(world.observer, head);
  // Every rule names an agent, and the evaluator reads a rule only when its agent is recorded.
  const agents = Array.from({ length: 100 }, (_, index) => ({ agentUid: agentOf(index + 1).id, active: true as const,
    owner: callers[index % callers.length]!.id, startChain: [] }));
  assert.deepEqual(headShape(head), headShape(twenty));
  assert.equal(bytes(head) - bytes(twenty), countWidth(head) - countWidth(twenty), "only numeric widths change");
  assert.deepEqual([records.rules.size, records.receipts.size, records.at?.n, records.left.has(hex(1))], [100, 100, 100, true]);
  for (const [index, rule] of [...records.rules.values()].entries()) {
    const n = index + 1, caller = callers[(n - 1) % callers.length]!, target = agentOf(n), channel = { kind: "channel" as const, id: `room.${n}` };
    const query = { subject: { kind: "agent" as const, agentUid: target.id }, action: "read" as const, object: channel };
    const inputs = { people: callers.map(who => ({ key: who.id, active: true, spaceOwner: false })), agents,
      assignments: [], grants: [{ source: "standing" as const, principal: query.subject, action: query.action, which: channel }], queries: [query], pluginChannelsEnabled: false };
    assert.deepEqual(rule, ruleFor(n, caller));
    assert.equal(evaluateAccess({ ...inputs, rules: [...records.rules.values()] })[0]?.reason, "forbidden");
    assert.equal(evaluateAccess({ ...inputs, rules: [] })[0]?.reason, "granted");
  }
});

const stalled: Cell = (broker, account) => inWorld(broker, account, async world => {
  await enable(world);
  assert.equal((await cut(world, 1, { obligations: [obligation(1)] })).status, "landed");
  for (let n = 2; n <= 101; n++) {
    assert.equal((await cut(world, n, { obligations: [obligation(n)] })).status, "landed");
    await closeRuns(world, n);
    const result = await standing(world, n);
    assert(result.status === "read" && result.waiting.includes("earlier-narrowing"));
  }
  const prior = await standing(world, 2);
  assert(prior.status === "read" && prior.waiting.includes("earlier-narrowing"));
  assert((await brokerRecords(world.observer, (await snapshot(world)).head)).left.has(hex(2)));
  await closeRuns(world, 1);
  for (let n = 1; n <= 101; n++) {
    const result = await standing(world, n);
    assert(result.status === "read" && result.inForce);
  }
});

const recordReads: Cell = (broker, account) => inWorld(broker, account, async world => {
  await enable(world);
  for (let n = 1; n <= 100; n++) assert.equal((await cut(world, n)).status, "landed");
  const reader = () => {
    let count = 0;
    return { count: () => count, policy: { ...world.observer.policy, async readDocuments(names: readonly string[]) {
      count += names.length;
      return world.observer.policy.readDocuments(names);
    } } };
  };
  const first = reader(), at = performance.now(), before = await snapshot(world);
  const initial = await readPolicyRecords(first.policy, before.head);
  console.log(`POLICY-RECORDS cold=100 elapsed-ms=${Math.round(performance.now() - at)}`);
  assert(!("status" in initial));
  assert.equal(first.count(), 100);
  assert.equal((await cut(world, 102)).status, "landed");
  const after = await snapshot(world), increment = await readPolicyRecords(first.policy, after.head), second = reader();
  assert.deepEqual(await readPolicyRecords(second.policy, after.head), increment);
  assert.deepEqual([first.count(), second.count(), initial.rules.size], [101, 101, 100]);
});

const manyForbids: Cell = (broker, account) => inWorld(broker, account, async world => {
  await world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(other)]: "other" } }));
  await enable(world);
  const policy = accessRulePolicy(world.store, () => {}), reader = accessRulePolicy(world.observer, () => {});
  let at = revision((await snapshot(world)).head), twenty: RegistrationHead | undefined;
  const removed = new Set<number>();
  const channelFor = (n: number) => n <= 8 ? `${"a".repeat(MAX_CHANNEL_LENGTH - 2)}.${n}` : `forbid.${n}`;
  for (let n = 1; n <= 100; n++) {
    const channel = channelFor(n);
    at = await policy.withdraw(person.id, channel, at);
    if (n === 8) for (let first = 1; first <= 8; first++) {
      at = await policy.remove(person.id, channelFor(first), at);
      removed.add(first);
    }
    if (n > 8 && n % 2 === 0) {
      at = await policy.remove(person.id, channel, at);
      removed.add(n);
    }
    if (n === 9) await assert.rejects(reader.check(person.id, channel), /withdrawn/);
    if (n === 10) {
      assert.equal((await cut(world, 500)).status, "landed");
      await end(world, 501, other);
      at = revision((await snapshot(world)).head);
    }
    if (n === 20) twenty = (await snapshot(world)).head;
  }
  assert(twenty);
  const { head } = await snapshot(world), records = await brokerRecords(world.observer, head);
  assert.deepEqual(headShape(head), headShape(twenty));
  assert.equal(bytes(head) - bytes(twenty), countWidth(head) - countWidth(twenty));
  assert.equal(records.forbids.size, 100);
  for (let n = 1; n <= 100; n++) {
    const channel = channelFor(n);
    if (removed.has(n)) assert.equal(await reader.check(person.id, channel), at);
    else await assert.rejects(reader.check(person.id, channel), /withdrawn/);
  }
});

const readerHandoff: Cell = (broker, account) => inWorld(broker, account, async world => {
  await world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(other)]: "other" } }));
  await enable(world);
  const policy = accessRulePolicy(world.store, () => {});
  let recordReads = 0, heads = 0, pause: { reached: ReturnType<typeof deferred>; resume: ReturnType<typeof deferred> } | undefined;
  const reader = accessRulePolicy({ ...world.observer, policy: { ...world.observer.policy, async readDocuments(names) {
    const stored = await world.observer.policy.readDocuments(names);
    const records = stored.status === "read" && Object.values(stored.documents).filter(data => Object.hasOwn(JSON.parse(Buffer.from(data).toString()), "previous")).length;
    if (records) recordReads += records;
    else {
      heads++;
      const current = pause;
      if (current) { pause = undefined; current.reached.release(); await current.resume.ready; }
    }
    return stored;
  } } }, () => {});
  let at = revision((await snapshot(world)).head), sends = 0;
  const release = (channel: string) => reader.release(person.id, channel, async () => {}, async () => { sends++; });
  const held = async (channel: string, target: string) => {
    const gates = { reached: deferred(), resume: deferred() };
    pause = gates;
    const result = release(channel), outcome = result.then(() => "released", (error: Error) => error.message);
    try { await Promise.race([gates.reached.ready, outcome.then(() => assert.fail("reader did not reach the pause"))]);
      at = await policy.withdraw(target, channel, at);
    } finally { gates.resume.release(); }
    return outcome;
  };
  assert.match(await held("same", person.id), /withdrawn/);
  assert.deepEqual([recordReads, sends], [1, 0]);
  const readBefore = recordReads, headsBefore = heads;
  assert.equal(await held("still-allowed", other), "released");
  assert.equal(sends, 1);
  assert(heads >= headsBefore + 2);
  assert.equal(recordReads - readBefore, 1);
  const warm = recordReads;
  await release("still-allowed");
  assert.deepEqual([recordReads, sends], [warm, 2]);

  const witness = world.observer.log.proofs.witness, check = witness.check;
  for (const neverConfirmed of [false, true]) {
    let checks = 0;
    const priorHeads: number = heads, priorSends: number = sends;
    // The log read is proved first. The handoff's synchronous check can still see a newer witness.
    witness.check = (points, epoch) => (++checks % 2 !== 0 || !neverConfirmed && checks >= 4) && check.call(witness, points, epoch);
    try {
      if (neverConfirmed) await assert.rejects(release("still-allowed"), { code: "unavailable" });
      else await release("still-allowed");
    } finally { witness.check = check; }
    assert.deepEqual([heads - priorHeads, sends - priorSends, recordReads], [neverConfirmed ? 4 : 2, neverConfirmed ? 0 : 1, warm]);
  }
});

const twoForbids: Cell = (broker, account) => inWorld(broker, account, async world => {
  const first = await enable(world), at = revision(first), policy = accessRulePolicy(world.store, () => {});
  const paused = deferred(), resume = deferred(), authority = world.tagged.placementAuthority;
  authority.beforeAccept = async candidate => {
    if (candidate.personForbid !== "set") return;
    authority.beforeAccept = undefined;
    paused.release();
    await resume.ready;
  };
  const loser = policy.withdraw(person.id, "one", at), refused = assert.rejects(loser, { code: "conflict" });
  let winner: string;
  try {
    await Promise.race([paused.ready, refused.then(() => assert.fail("rule writer did not reach acceptance"))]);
    winner = await policy.withdraw(person.id, "two", at);
  } finally { resume.release(); authority.beforeAccept = undefined; }
  await refused;
  assert.equal(winner, nextPolicyRevision(at));
  assert.equal((await snapshot(world)).head.cut?.records?.n, 1);
  const second = await policy.withdraw(person.id, "one", winner);
  const { head } = await snapshot(world), records = await brokerRecords(world.observer, head);
  assert.deepEqual([revision(head), records.at?.n, records.forbids.size], [second, 2, 2]);
});

const independentIds: Cell = (broker, account) => inWorld(broker, account, async world => {
  await enable(world);
  for (let n = 1; n <= 10; n++) assert.equal((await cut(world, n)).status, "landed");
  const { head } = await snapshot(world), records = await brokerRecords(world.observer, head);
  assert(records.left.has(hex(1)) && head.cut?.changes[changeKey(hex(10))]);
  for (const id of [hex(1), hex(10), markId]) assert.deepEqual(await setRule(world, forbidRule(200, "collision", id)), { status: "no-commit" });
  const kept = forbidRule(600), removed = forbidRule(601);
  assert.equal((await setRule(world, kept)).status, "landed");
  assert.equal((await setRule(world, removed)).status, "landed");
  assert.equal((await removeRule(world, removed)).status, "landed");
  const before = await storeState(world);
  assert.deepEqual(await setRule(world, forbidRule(602, "collision", removed.id)), { status: "no-commit" });
  for (const n of [600, 601]) assert.deepEqual(await reserve(world, cutRequest(before.snapshot.head, n)), { status: "replay" });
  assert.deepEqual(await storeState(world), before);
  assert.equal((await cut(world, 602)).status, "landed");
  await end(world, 600, person.id);
  const after = await snapshot(world), reader = accessRulePolicy(world.observer, () => {});
  await assert.rejects(reader.check(person.id, kept.which.id), /withdrawn/);
  assert.equal((await brokerRecords(world.observer, after.head)).forbids.get(kept.id)?.removed, false);
  assert.equal((await removeRule(world, kept)).status, "landed");
});

const archivedReplay: Cell = (broker, account) => inWorld(broker, account, async world => {
  await enable(world);
  await land(world, head => setOwner(head, person.id));
  const raw = { requestId: "archive-cut-1", agent: agentOf(1).id, action: "read", which: { kind: "channel", id: "room.1" } };
  const { requestId: _requestId, ...body } = raw;
  assert.equal((await cut(world, 1, { inputDigest: createHash("sha256").update(canonicalJson(body)).digest("hex") })).status, "landed");
  for (let n = 2; n <= 10; n++) assert.equal((await cut(world, n)).status, "landed");
  const before = await storeState(world), head = before.snapshot.head, records = await brokerRecords(world.observer, head);
  assert(records.left.has(hex(1)));
  const input = { head, records, raw, assignments: [], grants: [], agents: Array.from({ length: 10 }, (_, index) => ({ agentUid: agentOf(index + 1).id, owner: person.id, active: true as const, startChain: [] })),
    pluginChannelsEnabled: false, boundEndpoints: [], caller: { entity: person, currentLink: true }, ruleId: hex(111), now };
  const replay = authorizeCutAgent(input);
  assert(replay.status === "replay" && replay.receipt.ruleId === hex(1));
  const status = await standing(world, 1);
  assert(status.status === "read" && status.inForce);
  const conflict = authorizeCutAgent({ ...input, raw: { ...raw, which: { kind: "channel", id: "other" } } });
  assert(conflict.status === "refused" && conflict.reply.error.code === "conflict");
  assert.equal(authorizeCutAgent({ ...input, raw: { ...raw, requestId: "distinct" } }).status, "admitted");
  assert.deepEqual(await storeState(world), before);
});

const concurrentCuts: Cell = (broker, account) => inWorld(broker, account, async world => {
  await enable(world);
  const first = await preparePolicyCut(world, 1, { rule: ruleFor(1) });
  const raced = await Promise.all([first(world.store), first(world.observer)]);
  assert.equal(raced.filter(result => result.status === "landed").length, 1);
  assert(raced.some(result => result.status === "no-commit" || result.status === "restart" || result.status === "unavailable"));
  const landed = await snapshot(world), records = await brokerRecords(world.observer, landed.head);
  assert.equal(records.receipts.get(receiptKey(person, "archive-cut-1"))?.ruleId, hex(1));
  const beforeReplay = await storeState(world);
  assert.deepEqual(await reserve(world, { ...cutRequest(landed.head, 2), receiptKey: receiptKey(person, "archive-cut-1") }), { status: "replay" });
  assert.deepEqual(await storeState(world), beforeReplay);
  const second = await preparePolicyCut(world, 2, { rule: ruleFor(2) }), third = await preparePolicyCut(world, 3, { rule: ruleFor(3) });
  const results = await Promise.all([second(world.store), third(world.observer)]);
  assert.equal(results.filter(result => result.status === "landed").length, 1);
  const lost = results[0]?.status === "landed" ? 3 : 2, current = await snapshot(world);
  assert.equal((await install(world, cutRequest(current.head, lost))).status, "landed");
  assert.equal((await (lost === 2 ? second : third)(world.store)).status, "landed");
  const after = await snapshot(world), final = await brokerRecords(world.observer, after.head);
  assert.deepEqual([final.at?.n, final.receipts.size], [3, 3]);
});

const lostAndInterrupted: Cell = (broker, account) => inWorld(broker, account, async world => {
  await enable(world);
  const first = await preparePolicyCut(world, 1), nc = world.tagged.writer.nc, ask = nc.request;
  let lost = false;
  nc.request = async function(subject, data, options) {
    const reply = await ask.call(this, subject, data, options);
    if (!lost && subject === world.tagged.subject && options?.headers?.get(transitionHeader)?.startsWith("end:")) {
      lost = true;
      throw new Error("fixture withheld the cut acknowledgement");
    }
    return reply;
  };
  try { assert.equal((await first(world.store)).status, "landed"); }
  finally { nc.request = ask; }
  assert(lost);
  const second = await preparePolicyCut(world, 2), before = await storeState(world), count = await documentCount(world);
  world.tagged.placementAuthority.beforeAccept = async candidate => { if (candidate.kind === "end") world.tagged.placementAuthority.setTime(now + 1); };
  try { assert.equal((await second(world.store)).status, "unavailable"); }
  finally { world.tagged.placementAuthority.beforeAccept = undefined; world.tagged.placementAuthority.setTime(now); }
  assert.deepEqual(await storeState(world), before);
  assert.equal(await documentCount(world), count + 2);
  await land(world, head => setOwner(head, person.id));
  const next = await cut(world, 3);
  assert.equal(next.status, "landed");
  const { head } = await snapshot(world), records = await brokerRecords(world.observer, head);
  assert.deepEqual([records.at?.n, [...records.rules.keys()]], [2, [hex(1), hex(3)]]);
  assert.equal((await brokerRecord(world.observer, head)).previous?.changeId, hex(1));
});

const admission = (person: string, n: number): PolicyWriteBuild => (head, docs) => admitMember(head, docs, { person, fresh: hex(n) }, new Map());

function tagInventory(count: number, tagWidth: number) {
  return Array.from({ length: count }, (_, n) => {
    const object = { kind: "channel", id: `capacity.${n}` }, tag = `team:${"a".repeat(tagWidth)}${n}`;
    return { object, owner: person.id, tag, record: JSON.stringify({ v: 1, object, tag, writerOwner: person.id, addedBy: person, addedAt: now }) };
  });
}

async function fillAudit(world: Opened) {
  const { tagged, observer } = world;
  const registered = await tagged.register(person, revision((await snapshot(world)).head), "team:eng");
  assert.equal((await decide(tagged, registered, await pin(tagged))).kind, "stored");
  await tagged.editFixtureHead(head => ({ ...head, now: now + 200, lastTime: now + 200 }));
  const basis = await readRequestLog(observer.log), audit = basis.snapshot?.head.audit;
  const saved = removableRows(basis).find(row => row.save?.attempt === registered.attempt);
  assert(audit && saved?.save);
  const { space, account, incarnation } = observer.log.placement, record = auditRecord(audit.digest, saved.row, saved.save);
  assert(record && await putAuditRecord(world.store.log.manager, space, incarnation, 1, record));
  const { state } = await observer.log.manager.streams.info(tagged.auditStream);
  await world.store.log.manager.streams.update(tagged.auditStream, { max_bytes: state.bytes });
  const full = await observer.log.manager.streams.info(tagged.auditStream);
  assert.deepEqual([full.state.messages, full.state.bytes], [1, full.config.max_bytes]);
  assert.deepEqual(await readAuditArchive(observer.log.manager, account, space, incarnation, audit, observer.log.limits.maxMessageSize), [record]);
  assert.equal(await putAuditRecord(world.store.log.manager, space, incarnation, 2, {
    ...record, save: { ...record.save, id: randomUUID() }, audit: { ...record.audit, seq: record.audit.seq + 1 },
  }), false, "the broker refuses another archive copy at the byte limit");
  return full.state;
}

async function fillLog(world: Opened) {
  const { head } = await snapshot(world), original = policyOf(head).assignments;
  // The head is wide enough that even a checkpoint cannot make room for a policy append.
  await world.tagged.editPolicyHere({ assignments: tagInventory(195, 45) });
  const basis = await readRequestLog(world.observer.log), current = basis.snapshot!.head;
  const owner = setOwner(current, key(91));
  const request = cutRequest(current, 91), narrow = reserveChange(current, world.change.reservationOf(request, current, logTime(world.store.log)),
    logTime(world.store.log), await brokerRecords(world.observer, current));
  assert(owner.status === "next" && narrow.status === "next");
  assert.equal(policyLogFits(world.observer.log, basis, owner.head, "policy"), false, "admission-class append cannot fit even after compaction");
  assert.equal(policyLogFits(world.observer.log, basis, narrow.head, "end"), true, "a narrowing fits through the reserved place");
  return async () => {
    await world.tagged.editPolicyHere({ assignments: original });
    const history = await readRequestLog(world.observer.log), head = history.snapshot!.head;
    const target = setOwner(head, key(91));
    assert(target.status === "next");
    assert.equal(await checkpointRequestLog(world.store.log, history, target.head, { kind: "policy", epoch: world.store.log.epoch }), "moved");
  };
}

async function fullControls(world: Opened, n: number) {
  const before = await storeState(world), docs = await documentCount(world), id = `00000000-04b0-7000-8000-${hex(n, 12)}`;
  assert.deepEqual(await world.tagged.call(person, "submit", `full-${n}`, id, revision(before.snapshot.head), "build", "team:eng"), reply(`full-${n}`, "V"));
  assert.deepEqual(await write(world, admission(key(n), n), admitMemberDocuments), { status: "full" });
  assert.deepEqual(await storeState(world), before);
  assert.equal(await documentCount(world), docs);
}

async function atFullLog(broker: HostedAuthFixture, account: HostedAuthAccount, run: (world: Opened, makeRoom: () => Promise<void>) => Promise<void>) {
  const { f } = await effectFixture(broker, account, neutralSave,
    { maxHeadBytes: 131_072, maxRetainedBytes: 1_145_000 });
  await withTagged(f, account, async world => {
    await f.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(other)]: "other", [ownerKey(third)]: "third" } }));
    await enable(world);
    const archive = await fillAudit(world);
    const held = await f.register(person, revision((await snapshot(world)).head), "team:eng", `00000000-04b0-7000-8000-${hex(89, 12)}`);
    assert.equal((await readRequestLog(world.observer.log)).rows.get(held.attempt)?.slots, 4);
    const makeRoom = await fillLog(world);
    await run(world, makeRoom);
    assert.deepEqual((await world.observer.log.manager.streams.info(f.auditStream)).state, archive);
  });
}

const cutAtFullLog: Cell = (broker, account) => atFullLog(broker, account, async world => {
  await fullControls(world, 90);
  const pending = await preparePolicyCut(world, 1, { rule: ruleFor(1) });
  await end(world, 11, other);
  const before = await storeState(world);
  assert.deepEqual(await pending(world.store), { status: "restart" });
  assert.deepEqual(await storeState(world), before);
  assert.equal((await install(world, cutRequest(before.snapshot.head, 1))).status, "landed");
  assert.equal((await pending(world.store)).status, "landed");
  assert.equal((await cut(world, 2)).status, "landed");
  await end(world, 12, third);
  await fullControls(world, 92);
  const { head } = await snapshot(world), records = await brokerRecords(world.observer, head);
  assert.deepEqual([records.rules.size, head.members[ownerKey(other)], head.members[ownerKey(third)]], [2, null, null]);
});

const forbidAtFullLog: Cell = (broker, account) => atFullLog(broker, account, async (world, makeRoom) => {
  await fullControls(world, 90);
  const policy = accessRulePolicy(world.store, () => {}), reader = accessRulePolicy(world.observer, () => {});
  const at = await policy.withdraw(person.id, "restricted", revision((await snapshot(world)).head));
  await assert.rejects(reader.check(person.id, "restricted"), /withdrawn/);
  const before = await storeState(world), docs = await documentCount(world);
  await assert.rejects(policy.remove(person.id, "restricted", at), { code: "resource-exhausted", message: "the space has no room for this change" });
  assert.deepEqual(await storeState(world), before);
  assert.equal(await documentCount(world), docs);
  await end(world, 11, other);
  await fullControls(world, 92);
  await makeRoom();
  const removed = await policy.remove(person.id, "restricted", revision((await snapshot(world)).head));
  assert.equal(await reader.check(person.id, "restricted"), removed);
  assert.equal((await snapshot(world)).head.cut?.records?.n, 2);
});

const attemptRoom: Cell = (broker, account) => inWorld(broker, account, async world => {
  await enable(world);
  const owner = await land(world, head => setOwner(head, person.id));
  const ordinary = personOf(other);
  const held: TestRequest[] = [];
  for (let n = 1; n <= 7; n++) {
    const request = cutRequest(owner, n, ordinary);
    held.push(request);
    assert.equal((await reserve(world, request)).status, "landed");
  }
  const proveLast = async (n: number) => {
    const before = await storeState(world), docs = await documentCount(world);
    for (const caller of [ordinary, agentOf(100)]) assert.deepEqual(await reserve(world, cutRequest(owner, n, caller)), { status: "full" });
    assert.deepEqual(await storeState(world), before);
    assert.equal(await documentCount(world), docs);
    assert.equal((await reserve(world, cutRequest(owner, n))).status, "landed");
  };
  await proveLast(8);
  for (const request of held) assert.equal((await install(world, request)).status, "landed");
  for (const [n, caller] of [[9, ordinary], [10, agentOf(100)]] as const) {
    const request = cutRequest(owner, n, caller);
    assert.equal((await reserve(world, request)).status, "landed");
    const before = await storeState(world);
    assert.deepEqual(await install(world, request), { status: "full" });
    assert.deepEqual(await storeState(world), before);
    const state = before.snapshot.head.cut!, reservation = state.reservations[reservationKey(request.changeId)]!;
    assert(request.change.kind === "cut");
    const { [reservationKey(request.changeId)]: _used, ...reservations } = state.reservations;
    const intent = { ...reservation, kind: "cut" as const, plan: world.change.planFor(request), rule: cutRuleDigest(request.change.rule) };
    assert.equal(policyTransition(before.snapshot.head, { ...before.snapshot.head, cut: { ...state, reservations,
      intents: { ...state.intents, [intentKey(request.changeId)]: intent } } }), undefined);
    await land(world, head => dropAttempt(head, request));
  }
  assert.equal((await install(world, cutRequest(owner, 8))).status, "landed");
});

const cutRoom: Cell = (broker, account) => inWorld(broker, account, async world => {
  await world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(other)]: "other" } }));
  await enable(world);
  await land(world, head => setOwner(head, person.id));
  const ordinary = personOf(other);
  for (let n = 1; n <= 52; n++) {
    const result = await cut(world, n, { caller: ordinary, rule: ruleFor(n, ordinary), obligations: [obligation(n)] });
    assert.equal(result.status, "landed");
  }
  let head = (await snapshot(world)).head;
  for (let n = 53; n <= 56; n++) {
    const request = cutRequest(head, n, ordinary);
    assert.equal((await reserve(world, request)).status, "landed");
    if (n <= 54) assert.equal((await install(world, request)).status, "landed");
  }
  const edge = await storeState(world), documents = await documentCount(world);
  for (const caller of [ordinary, agentOf(777)]) assert.deepEqual(await reserve(world, cutRequest(head, 57, caller)), { status: "full" });
  assert.deepEqual(await storeState(world), edge);
  assert.equal(await documentCount(world), documents);
  const refusedReservation = (basis: RegistrationHead, request: TestRequest) => {
    const state = basis.cut!, row = world.change.reservationOf(request, basis, logTime(world.store.log));
    assert.equal(policyTransition(basis, { ...basis, cut: { ...state, reservations: { ...state.reservations, [reservationKey(request.changeId)]: row } } }), undefined);
  };
  refusedReservation(edge.snapshot.head, cutRequest(head, 57, ordinary));
  for (let n = 57; n <= 64; n++) assert.equal((await cut(world, n, { obligations: [obligation(n)] })).status, "landed");
  head = (await snapshot(world)).head;
  const at64 = await storeState(world), documentsAt64 = await documentCount(world);
  assert.deepEqual(await reserve(world, cutRequest(head, 65)), { status: "full" });
  assert.deepEqual(await storeState(world), at64);
  assert.equal(await documentCount(world), documentsAt64);
  refusedReservation(head, cutRequest(head, 65));
  await end(world, 900, other);
  for (let n = 53; n <= 56; n++) {
    head = (await snapshot(world)).head;
    const request = cutRequest(head, n, ordinary), altered = [agentOf(n)];
    assert.equal((await install(world, { ...request, altered, change: { kind: "cut", rule: ruleFor(n, ordinary) } })).status, "landed");
    const committed = await cut(world, n, { skipPlan: true, caller: ordinary, rule: ruleFor(n, ordinary), obligations: [obligation(n)] });
    assert.equal(committed.status, "landed");
  }
  assert.equal(Object.values((await snapshot(world)).head.cut?.changes ?? {}).filter(entry => entry.kind === "cut" && entry.open).length, 64);
  await closeRuns(world, 1);
  const next = await cut(world, 65, { obligations: [obligation(65)] });
  assert.equal(next.status, "landed");
  const records = await brokerRecords(world.observer, next.head);
  assert(records.left.has(hex(1)), "the admitted cut makes way for its entry without a settle");
});

function rewriteCutWaits(world: Opened, id: string, change: (waits: CutWaits) => CutWaits) {
  return (built: Built): Built => {
    assert(built.status === "next");
    const state = built.head.cut!, key = changeKey(id), entry = state.changes[key];
    assert(entry?.kind === "cut");
    const read = readPolicyChangeDocument(built.documents, entry.document, { changeId: id, kind: "cut", revision: entry.revision,
      space: built.head.space, incarnation: world.store.log.placement.incarnation });
    assert(read.status === "read" && read.document.kind === "cut");
    const replacement = encodePolicyChangeDocument({ ...read.document, waits: change(read.document.waits) }, entry.document.token);
    const { [policyDocumentName(id, entry.document)]: _prior, ...rest } = built.documents;
    return { ...built, head: { ...built.head, cut: { ...state, changes: { ...state.changes, [key]: { ...entry, document: replacement.locator } } } },
      documents: { ...rest, [replacement.name]: replacement.bytes } };
  };
}

async function waitingWorld(world: Opened) {
  await world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(other)]: "other", [ownerKey(third)]: "third" } }));
  await enable(world);
  assert.equal((await cut(world, 1, { obligations: [obligation(1)] })).status, "landed");
  assert.equal((await cut(world, 2, { obligations: [obligation(2)] })).status, "landed");
  await end(world, 11, other, [agentOf(11)]);
  await end(world, 12, third, [agentOf(12)]);
}

const wrongWaits: Cell = (broker, account) => inWorld(broker, account, async world => {
  await waitingWorld(world);
  assert.equal((await cut(world, 13, { obligations: [obligation(13)] })).status, "landed");
  const closed = changeDocument(world, await snapshot(world), hex(13)).obligations[0]!.id;
  await closeRuns(world, 13);
  await land(world, (head, docs) => extendEnd(head, docs, { changeId: hex(11), token: world.change.nextToken(),
    results: [{ principal: agentOf(11), kind: "unchanged" }] }), extendEndDocuments);
  const n = 20, id = hex(n);
  const good = await preparePolicyCut(world, n, { rule: ruleFor(n) });
  const before = await storeState(world);
  const bad: [string, (waits: CutWaits) => CutWaits][] = [
    ["absent change", waits => ({ ...waits, records: [...waits.records, { lifecycle: lifecycle(99), ids: [`${hex(99)}.${hex(1)}.1`] }] })],
    ["closed change", waits => ({ ...waits, records: [...waits.records, { lifecycle: lifecycle(13), ids: [closed] }] })],
    ["nonexistent work on an open change", waits => ({ ...waits, records: waits.records.map((row, i) => i ? row : { ...row, ids: [`${hex(1)}.${hex(99)}.1`] }) })],
    ["wrong lifecycle", waits => ({ ...waits, records: waits.records.map((row, i) => i ? row : { ...row, lifecycle: lifecycle(99) }) })],
    ["missing wait", waits => ({ ...waits, records: waits.records.slice(1) })],
    ["already resolved principal", waits => ({ ...waits, unresolved: [...waits.unresolved, { endId: hex(11), principal: agentOf(11) }] })],
  ];
  for (const [label, change] of bad) {
    assert.deepEqual(await cut(world, n, { skipPlan: true, edit: rewriteCutWaits(world, id, change) }),
      { status: "unproved" }, label);
    assert.deepEqual(await storeState(world), before);
  }
  assert.equal((await good(world.store)).status, "landed");
});

const rightWaits: Cell = async (broker, account) => {
  for (const reversed of [false, true]) await inWorld(broker, account, async world => {
    await waitingWorld(world);
    const result = await cut(world, 20, { reads: (_head, names) => reversed ? [...names].reverse() : names,
      edit: reversed ? rewriteCutWaits(world, hex(20), waits => ({ records: [...waits.records].reverse(), unresolved: [...waits.unresolved].reverse() })) : undefined });
    assert.equal(result.status, "landed");
    const read = await snapshot(world), document = changeDocument(world, read, hex(20));
    assert(document.kind === "cut" && document.waits.records.length === 2 && document.waits.unresolved.length === 2);
    const next = await preparePolicyCut(world, 21);
    await closeRuns(world, 1);
    assert.equal((await next(world.store)).status, "landed");
    const later = changeDocument(world, await snapshot(world), hex(21));
    assert(later.kind === "cut" && !later.waits.records.some(row => row.lifecycle === lifecycle(1)));
  });
};

const resolvedWait: Cell = (broker, account) => inWorld(broker, account, async world => {
  await world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(other)]: "other" } }));
  await enable(world);
  await end(world, 600, other, [agentOf(1)]);
  assert.equal((await cut(world, 1)).status, "landed");
  const readWaiting = async (expected: boolean) => { const result = await standing(world, 1); assert(result.status === "read"); assert.equal(result.waiting.includes("earlier-narrowing"), expected); };
  await readWaiting(true);
  const changeId = hex(600);
  await land(world, (head, docs) => extendEnd(head, docs, { changeId, token: world.change.nextToken(),
    results: [{ principal: agentOf(1), kind: "obligations", obligations: [{ ...obligation(1), readSteps: true }] }] }), extendEndDocuments);
  await readWaiting(true);
  const withFault = async (id: string) => {
    const read = await snapshot(world), records = await brokerRecords(world.observer, read.head);
    const built = rewriteCutWaits(world, hex(1), waits => ({ ...waits, records: [{ lifecycle: lifecycle(99), ids: [`${id}.${hex(9)}.1`] }] }))(
      { status: "next", head: read.head, documents: read.documents });
    assert(built.status === "next");
    assert.deepEqual(cutStanding(built.head, { ...read.documents, ...built.documents }, {}, hex(1), records), { status: "unreadable", changeId: hex(1) });
  };
  await withFault(changeId);
  await withFault(hex(1));
  await closeRuns(world, 1);
  await readWaiting(false);
  await land(world, (head, docs) => sweepOrdinary(head, docs, { changeId, token: world.change.nextToken() }), extendEndDocuments);
  for (let n = 1; n <= 8; n++) {
    const member = key(30 + n);
    assert.equal((await write(world, admission(member, n), admitMemberDocuments)).status, "landed");
    await end(world, 700 + n, member);
  }
  await land(world, (head, docs) => settle(head, docs, { token: world.change.nextToken(), runs: [] }), settleDocuments);
  assert.equal((await snapshot(world)).head.cut?.changes[changeKey(changeId)], undefined);
  await readWaiting(false);
});

const recycledEndId: Cell = async (broker, account) => {
  for (const mode of ["record", "unresolved", "later-cut"] as const) await inWorld(broker, account, async world => {
    const member = (n: number) => key(40 + n), endId = hex(600), watched = 20;
    await world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(member(0))]: "first" } }));
    await enable(world);
    await end(world, 600, member(0), [agentOf(1)]);
    const open = () => land(world, (head, docs) => extendEnd(head, docs, { changeId: endId, token: world.change.nextToken(),
      results: [{ principal: agentOf(1), kind: "obligations", obligations: [{ ...obligation(1), readSteps: true }] }] }), extendEndDocuments);
    if (mode === "record") await open();
    assert.equal((await cut(world, watched)).status, "landed");
    const pending = await standing(world, watched);
    assert(pending.status === "read" && pending.waiting.includes("earlier-narrowing"));
    if (mode !== "record") await open();
    await closeRuns(world, 1);
    await land(world, (head, docs) => sweepOrdinary(head, docs, { changeId: endId, token: world.change.nextToken() }), extendEndDocuments);
    for (let n = 1; n <= 8; n++) {
      await land(world, admission(member(n), n), admitMemberDocuments);
      await end(world, 700 + n, member(n));
    }
    const pruned = await land(world, (head, docs) => settle(head, docs, { token: world.change.nextToken(), runs: [] }), settleDocuments);
    assert.equal(pruned.cut?.changes[changeKey(endId)], undefined);
    const before = await standing(world, watched);
    assert(before.status === "read" && before.inForce);
    if (mode === "later-cut") assert.equal((await cut(world, 600, { obligations: [obligation(1)] })).status, "landed");
    else {
      await land(world, admission(member(9), 9), admitMemberDocuments);
      await end(world, 600, member(9), [agentOf(1)]);
      if (mode === "record") await open();
    }
    assert.deepEqual(await standing(world, watched), before, mode);
  });
};

type RecordShape = ReturnType<typeof readPolicyRecord>;
type Damage = { name: string; alter?: (record: RecordShape) => unknown; tip?: (tip: PolicyRecordTip) => PolicyRecordTip;
  omit?: "newest" | "middle"; corrupt?: true };

async function seedTip(world: Opened, edit: (head: RegistrationHead) => RegistrationHead) {
  const { log } = world.store, basis = await readRequestLog(log), previous = basis.points.at(-1), source = basis.snapshot;
  assert(previous && source && basis.rows.size === 0);
  const head = edit(source.head), id = `${log.placement.incarnation}:${randomUUID()}`;
  const before = { position: previous.seq, id: previous.id, digest: previous.digest, revision: previous.revision, floor: previous.floor };
  const body = Buffer.from(encodeCheckpoint({ v: 1, before, rows: [], head }));
  const headers = tagAppendHeaders(log.stream, id, previous.seq, previous.id);
  headers.set(transitionHeader, encodeLogEvent({ kind: "checkpoint", epoch: log.epoch }));
  headers.set("Nats-Rollup", "sub");
  const point = { ...previous, id, seq: previous.seq + 1, digest: logDigest(JSON.stringify([previous.digest, headers.toString(), logDigest(body)])) };
  assert(log.proofs.witness.begin(previous, point));
  const ack = await log.manager.jetstream().publish(log.subject, body, { headers, retries: 1 });
  assert.equal(ack.seq, point.seq);
  log.proofs.witness.settle(point, "landed");
}

async function damagedRecord(world: Opened, damage: Damage) {
  await world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(other)]: "other" } }));
  await enable(world);
  await land(world, head => setOwner(head, person.id));
  assert.equal((await cut(world, 1)).status, "landed");
  const rule = forbidRule(30);
  assert.equal((await setRule(world, rule)).status, "landed");
  assert.equal((await cut(world, 2)).status, "landed");
  const pending = await preparePolicyCut(world, 9, { rule: ruleFor(9) });
  const before = await snapshot(world), tip = before.head.cut?.records;
  assert(tip);
  const record = await brokerRecord(world.observer, before.head, tip), middle = record.previous;
  assert(record.cut && middle?.n === 2);
  let badTip = tip;
  if (damage.alter) {
    const changed = Buffer.from(canonicalJson(damage.alter(record)));
    const document = policyDocumentLocator(world.change.nextToken(), changed);
    badTip = { ...tip, document };
    if (damage.tip) badTip = damage.tip(badTip);
    assert.equal(await world.store.policy.putDocument(policyDocumentName(badTip.changeId, document), changed), "stored");
  }
  else if (damage.tip) badTip = damage.tip(badTip);
  if (badTip !== tip) await seedTip(world, head => ({ ...head, cut: { ...head.cut!, records: badTip } }));
  const missing = damage.omit === "middle" ? middle : damage.omit === "newest" ? tip : undefined;
  const missingName = missing && policyDocumentName(missing.changeId, missing.document);
  const corruptName = damage.corrupt && policyDocumentName(tip.changeId, tip.document);
  const policy = { ...world.observer.policy, async readDocuments(names: readonly string[]) {
    const found = await world.observer.policy.readDocuments(names);
    if (found.status !== "read") return found;
    const documents = { ...found.documents };
    if (missingName) delete documents[missingName];
    if (corruptName && documents[corruptName]) { const changed = Uint8Array.from(documents[corruptName]); changed[0] = 0; documents[corruptName] = changed; }
    return { status: "read" as const, documents };
  } };
  const current = await snapshot(world), proof = await readPolicyRecords(policy, current.head);
  assert.deepEqual(proof, { status: "unreadable" }, damage.name);
  const damagedStore = { ...world.store, policy }, rules = accessRulePolicy(damagedStore, () => {}), at = revision(current.head);
  const beforeAttempt = await storeState(world), documentsBefore = await documentCount(world);
  let releases = 0;
  await assert.rejects(rules.release(person.id, rule.which.id, async () => {}, async () => { releases++; }), { code: "unavailable" }, damage.name);
  assert.equal(releases, 0);
  await assert.rejects(rules.withdraw(person.id, "new", at), { code: "unavailable" });
  await assert.rejects(rules.remove(person.id, rule.which.id, at), { code: "unavailable" });
  const refusal = authorizeCutAgent({ head: current.head, records: emptyRecords(),
    raw: { requestId: "fresh", agent: agentOf(9).id, action: "read", which: { kind: "channel", id: "room" } }, caller: { entity: person, currentLink: true },
    ruleId: hex(9), now, assignments: [], grants: [], agents: [], boundEndpoints: [], pluginChannelsEnabled: false });
  assert(refusal.status === "refused" && refusal.reply.error.code === "unavailable");
  const refused = await (await preparePolicyCut({ ...world, observer: { ...world.observer, policy } }, 9, { skipPlan: true, rule: ruleFor(9) }))(damagedStore);
  assert.equal(refused.status, "unobserved");
  assert.deepEqual(await storeState(world), beforeAttempt);
  assert.equal(await documentCount(world), documentsBefore);
  await end({ ...world, store: damagedStore }, 900, other);
  assert.equal((await snapshot(world)).head.members[ownerKey(other)], null);
  assert.equal((await brokerRecords(world.observer, before.head)).rules.size, 2, "the right bytes remain readable");
  if (badTip === tip) {
    assert.equal((await install(world, cutRequest((await snapshot(world)).head, 9))).status, "landed");
    assert.equal((await pending(world.store)).status, "landed");
  }
}

const chainDamage: Cell = async (broker, account) => {
  const cases: Damage[] = [
    { name: "missing newest", omit: "newest" }, { name: "missing middle", omit: "middle" }, { name: "changed byte", corrupt: true },
    { name: "wrong previous", alter: record => ({ ...record, previous: { ...record.previous, document: { token: hex(99), sha256: hex(99, 64) } } }) },
    { name: "gap in count", tip: tip => ({ ...tip, n: tip.n + 1 }) },
    { name: "foreign space", alter: record => ({ ...record, space: "other" }) },
    { name: "foreign incarnation", alter: record => ({ ...record, incarnation: "other" }) },
    { name: "audit out of sequence", alter: record => ({ ...record, cut: { ...record.cut, audit: { ...record.cut!.audit, seq: 1 } } }) },
    { name: "duplicate rule", alter: record => ({ ...record, cut: { audit: { ...record.cut!.audit, after: { ...record.cut!.audit.after, id: hex(1) } },
      receipt: { ...record.cut!.receipt, ruleId: hex(1) } } }), tip: tip => ({ ...tip, changeId: hex(1) }) },
    { name: "duplicate receipt", alter: record => ({ ...record, cut: { ...record.cut, receipt: { ...record.cut!.receipt, requestId: "archive-cut-1" } } as RecordShape["cut"] }) },
  ];
  for (const damage of cases) await inWorld(broker, account, world => damagedRecord(world, damage));
};

const forbidDamage: Cell = async (broker, account) => {
  const audit = (op: "write" | "remove", rule: PersonReadForbid) => ({ v: 1, seq: 3, at: now, writer: "local operator", op,
    before: op === "write" ? null : rule, after: op === "write" ? rule : null });
  const forbid = (record: RecordShape, op: "write" | "remove", rule: PersonReadForbid) => {
    const { cut: _cut, ...rest } = record;
    return { ...rest, forbid: { audit: audit(op, rule) } };
  };
  const cases: Damage[] = [
    { name: "removal of no active rule", alter: record => forbid(record, "remove", forbidRule(42)), tip: tip => ({ ...tip, changeId: hex(42), forbids: 0 }) },
    { name: "wrong before rule", alter: record => forbid(record, "remove", { ...forbidRule(30), createdAt: now + 1 }), tip: tip => ({ ...tip, changeId: hex(30), forbids: 0 }) },
    { name: "duplicate active pair", alter: record => forbid(record, "write", forbidRule(31, "forbid.30")), tip: tip => ({ ...tip, changeId: hex(31), forbids: 2 }) },
    { name: "wrong active count", tip: tip => ({ ...tip, forbids: 0 }) },
    { name: "forbid beside a cut", alter: record => ({ ...record, forbid: { audit: audit("write", forbidRule(31)) } }) },
  ];
  for (const damage of cases) await inWorld(broker, account, world => damagedRecord(world, damage));
};

const memberRoom: Cell = (broker, account) => inWorld(broker, account, async world => {
  const member = (n: number) => key(10_000 + n);
  const seeded = 244;
  await world.tagged.editFixtureHead(head => ({ ...head,
    members: { [ownerKey(person.id)]: "interval-1", ...Object.fromEntries(Array.from({ length: seeded }, (_, n) => [ownerKey(member(n)), hex(n)])) },
  }));
  await world.tagged.editPolicyHere({ assignments: tagInventory(100, 8) });
  await enable(world);
  const policy = accessRulePolicy(world.store, () => {});
  let at = revision((await snapshot(world)).head);
  for (let n = 1; n <= 20; n++) at = await policy.withdraw(person.id, `capacity.forbid.${n}`, at);
  let n = seeded;
  while (true) {
    const before = await storeState(world), docs = await documentCount(world);
    const result = await write(world, admission(member(n), n), admitMemberDocuments);
    if (result.status === "full") {
      assert.deepEqual(await storeState(world), before);
      assert.equal(await documentCount(world), docs);
      break;
    }
    assert.equal(result.status, "landed");
    n++;
  }
  const count = n + 1, atEdge = await snapshot(world);
  assert.equal(Object.values(atEdge.head.members).filter(value => value !== null).length, count);
  assert.equal((policyOf(atEdge.head).assignments as unknown[]).length, 100);
  assert.equal(atEdge.head.cut?.records?.forbids, 20);
  console.log(`POLICY-RECORDS head-limit=262144 members=${count}`);
  assert(n - seeded >= 5 && count >= 250);
  assert.equal((await cut(world, 800)).status, "landed");
  for (const [index, name] of Object.keys(atEdge.head.members).entries()) {
    await end(world, 1100 + index, JSON.parse(name) as string);
    const pruned = await write(world, (head, docs) => settle(head, docs, { token: world.change.nextToken(), runs: [] }), settleDocuments);
    assert(pruned.status === "landed" || pruned.status === "unchanged");
  }
  const done = (await snapshot(world)).head;
  assert.equal(Object.values(done.members).filter(value => value === null).length, count);
  assert.equal(done.cut?.records?.forbids, 20);
}, { maxHeadBytes: 262_144 });

async function checkLogStep(world: Opened, kind: "policy" | "end", built: Built, damage?: (head: RegistrationHead) => RegistrationHead) {
  assert(built.status === "next");
  const before = await storeState(world), history = await readRequestLog(world.observer.log);
  assert.equal(policyTransition(before.snapshot.head, built.head), kind);
  await assert.rejects(appendRequestLog(world.store.log, history, built.head, { kind: kind === "end" ? "policy" : "end", epoch: world.store.log.epoch }),
    /ChannelTagTransitionUnproved/);
  if (damage) {
    assert.equal(policyTransition(before.snapshot.head, damage(built.head)), undefined);
    await assert.rejects(write(world, () => ({ ...built, head: damage(built.head) })), /ChannelTagTransitionUnproved/);
  }
  assert.deepEqual(await storeState(world), before);
  const accepted = await write(world, () => built);
  assert.equal(accepted.status, "landed");
  return accepted;
}

function rewriteTip(built: Built, contents: (record: RecordShape) => unknown): Built {
  assert(built.status === "next" && built.head.cut?.records);
  const tip = built.head.cut.records, name = policyDocumentName(tip.changeId, tip.document);
  const bytes = built.documents[name];
  assert(bytes);
  const edited = Buffer.from(canonicalJson(contents(readPolicyRecord(built.head, tip, bytes))));
  const document = policyDocumentLocator(tip.document.token, edited);
  const { [name]: _original, ...otherDocuments } = built.documents;
  return { ...built, head: { ...built.head, cut: { ...built.head.cut, records: { ...tip, document } } },
    documents: { ...otherDocuments, [policyDocumentName(tip.changeId, document)]: edited } };
}

const withoutChange = (head: RegistrationHead, n: number): RegistrationHead => {
  const { [changeKey(hex(n))]: _removed, ...changes } = head.cut!.changes;
  return { ...head, cut: { ...head.cut!, changes } };
};

const tipOf = (head: RegistrationHead, records: PolicyRecordTip): RegistrationHead => ({ ...head, cut: { ...head.cut!, records } });

function cutCommitLogChecks(built: Built, before: RegistrationHead) {
  assert(built.status === "next" && built.head.cut?.records);
  const head = built.head, tip = head.cut!.records!;
  assert.equal(policyTransition(before, head), "end");
  const staleAudit = { ...head, auditSeq: before.auditSeq };
  for (const [label, invalid] of [
    ["commit drops open cut", withoutChange(head, 11)],
    ["commit drops a recent closed cut despite room", withoutChange(head, 9)],
    ["commit drops the start end", withoutChange(head, 9_999)],
    ["commit changes forbid count", tipOf(head, { ...tip, forbids: tip.forbids + 1 })],
    ["commit skips a record count", tipOf(head, { ...tip, n: tip.n + 1 })],
    ["commit does not raise audit sequence", staleAudit],
  ] as const) assert.equal(policyTransition(before, invalid), undefined, label);
  return built;
}

async function intentWriterCheck(world: Opened) {
  const request = cutRequest((await snapshot(world)).head, 60), changeId = request.changeId;
  assert.equal((await reserve(world, request)).status, "landed");
  const plan = world.change.planFor(request), name = policyDocumentName(changeId, plan), document = world.change.documents[name];
  assert(document && await world.store.policy.putDocument(name, document) === "stored");
  const before = await storeState(world);
  const installFromPlan: PolicyWriteBuild = (head, docs) => installIntent(head, docs, { changeId, attempt: request.attempt, change: request.change, plan });
  const reads = () => installIntentDocuments({ changeId, plan });
  const refused = await write(world, (head, docs) => {
    const built = installFromPlan(head, docs, undefined);
    assert(built.status === "next" && built.head.cut);
    const key = intentKey(changeId), intent = built.head.cut.intents[key];
    assert(intent?.kind === "cut");
    const candidate = { ...built.head, cut: { ...built.head.cut, intents: { ...built.head.cut.intents, [key]: { ...intent, rule: hex(123, 64) } } } };
    assert.equal(policyTransition(head, candidate), "end");
    return { ...built, head: candidate };
  }, reads);
  assert.deepEqual(refused, { status: "unproved" });
  assert.deepEqual(await storeState(world), before);
  await land(world, installFromPlan, reads);
  await land(world, head => dropAttempt(head, request));
}

async function recordWriterChecks(world: Opened) {
  assert.equal((await cut(world, 1, { obligations: [obligation(1)] })).status, "landed");
  for (let n = 2; n <= 9; n++) assert.equal((await cut(world, n)).status, "landed");
  assert.equal((await cut(world, 11, { obligations: [obligation(11)] })).status, "landed");
  await closeRuns(world, 1);
  const commit = await preparePolicyCut(world, 10, { rule: ruleFor(10), edit: cutCommitLogChecks });
  const before = await storeState(world), bad: [string, (record: RecordShape) => unknown][] = [
    ["wrong predecessor", record => ({ ...record, previous: { ...record.previous, document: { token: hex(123), sha256: hex(123, 64) } } })],
    ["wrong record count", record => ({ ...record, n: record.n + 1 })],
    ["missing left", ({ left: _left, ...record }) => record],
    ["wrong left locator", record => ({ ...record, left: record.left?.map(row => ({ ...row, document: { ...row.document, token: hex(123) } })) })],
    ["wrong cut audit sequence", record => ({ ...record, cut: { ...record.cut, audit: { ...record.cut?.audit, seq: 1 } } })],
    ["wrong receipt key", record => ({ ...record, cut: { ...record.cut, receipt: { ...record.cut?.receipt, requestId: "different" } } })],
    ["wrong receipt revision", record => ({ ...record, cut: { ...record.cut, receipt: { ...record.cut?.receipt, revision: "1" } } })],
    ["wrong rule digest", record => ({ ...record, cut: { ...record.cut, audit: { ...record.cut?.audit, after: { ...record.cut?.audit.after, createdAt: now + 1 } } } })],
  ];
  for (const [label, alter] of bad) {
    const result = await cut(world, 10, { skipPlan: true, edit: built => rewriteTip(built, alter) });
    assert.deepEqual(result, { status: "unproved" }, label);
    assert.deepEqual(await storeState(world), before);
  }
  assert.equal((await commit(world.store)).status, "landed");
  const newest = await snapshot(world), records = await brokerRecords(world.observer, newest.head);
  assert(records.left.has(hex(1)));
}

async function settleWriterChecks(world: Opened) {
  assert.equal((await cut(world, 61, { obligations: [obligation(61)] })).status, "landed");
  assert.equal((await cut(world, 62, { obligations: [obligation(62)] })).status, "landed");
  await closeRuns(world, 61);
  const before = await storeState(world), { head, documents } = before.snapshot;
  const settled = settle(head, documents, { token: hex(9100), runs: [] });
  assert(settled.status === "next" && settled.head.cut?.records && head.cut?.records);
  const after = settled.head, oldTip = head.cut.records;
  assert.equal(policyTransition(head, after), "end");
  const kept = head.cut.changes[changeKey(hex(62))]!;
  const noRetirement = { ...head, cut: { ...head.cut,
    changes: { ...head.cut.changes, [changeKey(hex(62))]: { ...kept, document: { ...kept.document, sha256: hex(123, 64) } } } } };
  assert.equal(policyTransition(head, noRetirement), "end", "the log permits a settle with no retirements");
  for (const [label, invalid] of [
    ["settle drops an open cut", withoutChange(after, 62)],
    ["settle drops a recent closed cut", withoutChange(after, 61)],
    ["settle retires a cut without a record", tipOf(after, oldTip)],
    ["settle advances the record without a retirement", { ...after, cut: { ...after.cut!, changes: head.cut.changes } }],
  ] as const) assert.equal(policyTransition(head, invalid), undefined, label);

  const departed = after.cut!.records!.changeId;
  const records = await brokerRecords(world.observer, head), rule = records.rules.get(departed), receipt = [...records.receipts.values()].find(row => row.ruleId === departed);
  assert(rule && receipt);
  for (const alter of [
    (record: RecordShape) => ({ ...record, left: [] }),
    (record: RecordShape) => ({ ...record, left: record.left?.map(row => ({ ...row, revision: "1" })) }),
    (record: RecordShape) => ({ ...record, cut: { audit: { v: 1, seq: 1, op: "write", writer: receipt.caller, at: rule.createdAt, before: null, after: rule }, receipt } }),
  ]) {
    assert.deepEqual(await write(world, () => rewriteTip(settled, alter), settleDocuments), { status: "unproved" });
    assert.deepEqual(await storeState(world), before);
  }
  await land(world, () => settled, settleDocuments);
}

const logAndWriter: Cell = (broker, account) => inWorld(broker, account, async world => {
  const marker = await enable(world), request = cutRequest(marker, 50), time = logTime(world.store.log);
  const reservation = reserveChange(marker, world.change.reservationOf(request, marker, time), time, await brokerRecords(world.observer, marker));
  await checkLogStep(world, "end", reservation, head => ({ ...head, auditSeq: 1 }));
  await checkLogStep(world, "end", dropAttempt((await snapshot(world)).head, request), head => ({ ...head, auditSeq: 1 }));
  await intentWriterCheck(world);
  await recordWriterChecks(world);
  await settleWriterChecks(world);
  const collision = await storeState(world), current = collision.snapshot.head, vacant = cutRequest(current, 51);
  const ready = reserveChange(current, world.change.reservationOf(vacant, current, time), time, await brokerRecords(world.observer, current));
  await checkLogStep(world, "end", ready, candidate => {
    const state = candidate.cut!;
    const [row] = Object.values(state.reservations);
    assert(row);
    return { ...candidate, cut: { ...state, reservations: { [reservationKey(hex(10))]: { ...row, changeId: hex(10) } } } };
  });
  const before = await storeState(world), { head } = before.snapshot, records = await brokerRecords(world.observer, head), rule = forbidRule(90);
  const set = commitPersonReadForbid(head, rule, revision(head), records);
  assert(set.status === "next");
  const tip = set.head.cut?.records;
  assert(tip);
  for (const [label, invalid] of [
    ["forbids rises by two", tipOf(set.head, { ...tip, forbids: tip.forbids + 1 })],
    ["forbids stays unchanged", tipOf(set.head, { ...tip, forbids: tip.forbids - 1 })],
    ["owners also change", { ...set.head, owners: { [ownerKey(person.id)]: true } }],
  ] as const) assert.equal(policyTransition(head, invalid), undefined, label);
  const { forbidWrite: _marker, ...unmarked } = head.cut!;
  const { forbidWrite: _nextMarker, ...nextUnmarked } = set.head.cut!;
  assert.equal(policyTransition({ ...head, cut: unmarked }, { ...set.head, cut: nextUnmarked }), undefined, "setting requires the marker");
  const ordinaryId = hex(72), member = key(72);
  const { head: memberHead } = await snapshot(world);
  const admit = admission(member, 72)(memberHead, before.snapshot.documents, undefined), owner = setOwner(memberHead, member);
  for (const [label, ordinary] of [["admission", admit], ["owner change", owner]] as const) {
    assert(ordinary.status === "next");
    assert.equal(policyTransition(memberHead, ordinary.head), "policy", label);
    assert.equal(policyTransition(memberHead, tipOf(ordinary.head, tip)), undefined, `${label} cannot advance the tip`);
  }
  const ordinary: TestRequest = { changeId: ordinaryId, attempt: "ordinary", receiptKey: endKey(ordinaryId), base: revision(memberHead),
    change: { kind: "end-membership", person: person.id }, altered: [], reach: [person], unresolved: [] };
  const reserved = world.change.reserve(memberHead, ordinary);
  assert(reserved.status === "next");
  assert.equal(policyTransition(memberHead, reserved.head), "end");
  assert.equal(policyTransition(memberHead, tipOf(reserved.head, tip)), undefined, "a reservation cannot advance the tip");
  const intended = world.change.install(reserved.head, ordinary);
  assert(intended.status === "next");
  const ended = commitMembershipEnd(intended.head, world.change.documents, { changeId: ordinaryId, attempt: ordinary.attempt, altered: [], obligations: [],
    decisions: [], unresolved: [], token: hex(72), at: now });
  assert(ended.status === "next");
  assert.equal(policyTransition(intended.head, ended.head), "end");
  assert.equal(policyTransition(intended.head, tipOf(ended.head, tip)), undefined, "an end commit cannot advance the tip");
  for (const alter of [
    (record: RecordShape) => ({ ...record, forbid: { audit: { ...record.forbid?.audit, seq: 1 } } }),
    (record: RecordShape) => ({ ...record, forbid: { audit: { ...record.forbid?.audit, after: { ...rule, who: personOf(other) } } } }),
    (record: RecordShape) => ({ ...record, forbid: { audit: { ...record.forbid?.audit, op: "remove", before: rule, after: null } } }),
  ]) {
    assert.deepEqual(await write(world, () => rewriteTip(set, alter)), { status: "unproved" });
    assert.deepEqual(await storeState(world), before);
  }
  const noTip = (candidate: RegistrationHead) => { const { records: _records, ...cut } = candidate.cut!; return { ...candidate, cut }; };
  await checkLogStep(world, "end", set, noTip);
  const setHead = (await snapshot(world)).head;
  const remove = removePersonReadForbid(setHead, rule.who.id, rule.which.id, revision(setHead), now, await brokerRecords(world.observer, setHead));
  await checkLogStep(world, "policy", remove, noTip);
  assert.equal((await cut(world, 52, { obligations: [obligation(52)] })).status, "landed");
  const settleBefore = await storeState(world), document = changeDocument(world, settleBefore.snapshot, hex(52));
  const open = openRecord([document], lifecycle(52));
  assert(open && !("status" in open));
  const finish: PolicyWriteBuild = (head, docs) => settle(head, docs, { token: hex(9001), runs: [completeRun(open)] });
  const edited = rewriteCutWaits(world, hex(52), waits => ({ ...waits, records: [] }));
  assert.deepEqual(await write(world, (head, docs) => edited(finish(head, docs, undefined)), settleDocuments), { status: "unproved" });
  assert.deepEqual(await storeState(world), settleBefore);
  await land(world, finish, settleDocuments);
});

const localAuthority: Cell = (broker, account) => inWorld(broker, account, async world => {
  const head = await enable(world), { tagged } = world, options = tagged.openOptions;
  const authority = localLogAuthority(() => true, world.store.log.limits);
  const log = await openRequestLog({ ...options, ...tagged.writer, proofs: { authority, witness: options.proofs.witness } });
  const store = { ...world.store, log }, at = logTime(log), cut = cutRequest(head, 40), before = await storeState(world);
  const ordinaryEnd: TestRequest = { ...cut, changeId: hex(41), receiptKey: endKey(hex(41)), change: { kind: "end-membership", person: person.id } };
  const attempts = [ordinaryEnd, cut].map(request => reserveChange(head, world.change.reservationOf(request, head, at), at,
    request.change.kind === "cut" ? emptyRecords() : undefined));
  const builds = [...attempts, admitMember(head, {}, { person: other, fresh: hex(42) }, new Map()), setOwner(head, person.id)];
  const seen: string[] = [], accept = authority.accept.bind(authority);
  authority.accept = async (cut, append) => {
    const result = await accept(cut, append);
    seen.push(`${cut.kind}:${cut.personForbid ?? "-"}:${result}`);
    return result;
  };
  for (const built of builds) {
    assert(built.status === "next");
    assert.deepEqual(await writePolicyHead(store, { reads: noReads, build: () => built }), { status: "unavailable" });
    assert.deepEqual(await storeState(world), before);
  }
  const policy = accessRulePolicy(store, () => {}), reader = accessRulePolicy(world.observer, () => {});
  const set = await policy.withdraw(person.id, "restricted", revision(head));
  await assert.rejects(reader.check(person.id, "restricted"), /withdrawn/);
  const removed = await policy.remove(person.id, "restricted", set);
  assert.equal(await reader.check(person.id, "restricted"), removed);
  assert.deepEqual(seen, ["end:-:authority", "end:-:authority", "policy:-:authority", "policy:-:authority", "end:set:landed", "policy:remove:landed"]);
  const after = await storeState(world);
  assert.deepEqual([after.position - before.position, after.entries - before.entries, after.snapshot.head.cut?.records?.n], [2, 2, 2]);
});

export function encodeOldReaderFixture(): string {
  const space = "policy-records-old-reader", incarnation = "11111111-1111-4111-8111-111111111111";
  const seed = { v: 1 as const, policyVersion: 1, incarnation, space, now, lastTime: now, horizon: 100, floor: 0, capacity: 8,
    members: { [ownerKey(person.id)]: "interval-1" }, agents: {}, registrations: {}, fence: 0, policy: { v: 1, revision: "1", assignments: [] },
    audit: { created: "2000-01-01T00:00:00.000000000Z", last: 0, digest: hex(0, 64) } };
  const who = { kind: "agent" as const, id: `ag_${"a".repeat(26)}` };
  const rule = { ...ruleFor(1, person, "room"), who }, changeId = rule.id, attempt = "fixture";
  const fixtures = policyChangeFixture(space, incarnation), request: TestRequest = { changeId, attempt, receiptKey: receiptKey(person, attempt), base: "1",
    change: { kind: "cut", rule }, altered: [], reach: [who], unresolved: [] };
  const intended = fixtures.keep(fixtures.install(fixtures.keep(fixtures.reserve(seed, request)), request));
  const built = commitCut(intended, fixtures.documents, { attempt, changeId, rule, token: hex(1),
    audit: { v: 1, seq: 1, op: "write", writer: person, at: now, before: null, after: rule },
    receipt: { v: 1, caller: person, requestId: attempt, inputDigest: "b".repeat(64), target: who.id, ruleId: changeId,
      revision: "2", changed: false, affected: 0, at: 1001 }, altered: [], obligations: [], decisions: [] }, emptyRecords());
  assert(built.status === "next");
  return JSON.stringify(built.head);
}

const oldReaderForm: Cell = (broker, account) => inWorld(broker, account, async world => {
  const fixture = await readFile(new URL("./fixtures/policy-records-r3-head.json", import.meta.url));
  const encoded = encodeOldReaderFixture();
  assert.deepEqual(fixture, Buffer.from(`${encoded}\n`));
  assert(decodeRegistrationHead(Buffer.from(encoded), "policy-records-old-reader", 4)?.indexProved);
  // The actual append stores the same native JSON form; the fixture above fixes its placement and tokens.
  await enable(world);
  const live = await cut(world, 1);
  assert(live.status === "landed");
  const saved = await world.observer.log.manager.streams.getMessage(world.observer.log.stream, { seq: live.position.sequence });
  assert(saved);
  assert.equal(Buffer.from(saved.data).toString(), JSON.stringify(live.head));
});

export const policyRecordsCells: readonly [string, Cell][] = [
  ["01 one hundred cuts and their rules", hundredCuts],
  ["02 a cut and an end use the kept place beside a full tag audit archive", cutAtFullLog],
  ["03 the shipped encoder produces the exact old-reader fixture", oldReaderForm],
  ["04 archived cuts wait for stalled work", stalled],
  ["04a an unresolved end opens, closes and leaves the head", resolvedWait],
  ["04b a later change reusing an end id does not revive its waits", recycledEndId],
  ["05 cut reservations, intents and open changes share sixty-four places", cutRoom],
  ["05a the eighth reservation and intent are kept for a space owner", attemptRoom],
  ["06 archived replay keeps its receipt and derives current standing", archivedReplay],
  ["07 competing cuts publish each record once", concurrentCuts],
  ["08 lost acknowledgement and interruption between document storage and append", lostAndInterrupted],
  ["09 damaged chain refuses a cut without stopping a membership end", chainDamage],
  ["10 log and writer compare the successor head and written bytes", logAndWriter],
  ["10a the writer refuses any wrong or missing wait", wrongWaits],
  ["10b the writer compares all waits in either order at commit time", rightWaits],
  ["11 cold and warm readers read exactly the needed records", recordReads],
  ["12 member room with one hundred tags and twenty active person rules", memberRoom],
  ["23 the ninth and hundredth person rules", manyForbids],
  ["24 setting and an end fit through the kept place; removal needs room", forbidAtFullLog],
  ["25 a reader releases only from a proved current head", readerHandoff],
  ["26 person-rule readers and writers refuse damaged records", forbidDamage],
  ["27 two settings at one revision give one commit and one conflict", twoForbids],
  ["28 person rules share ids with neither cuts nor their archived records", independentIds],
  ["29 the shipped local authority only admits person-rule changes and checkpoints", localAuthority],
];
