import assert from "node:assert/strict";
import { canonicalJson } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { accessRulePolicy } from "../src/access-rule-policy.js";
import type { PersonReadForbid } from "../src/access-rule-record.js";
import { commitPersonReadForbid, nextPolicyRevision, policyFieldsReadable, policyOf, policyTransition, setForbidMarker, setStartedMark } from "../src/channel-tag-policy-head.js";
import { readPolicy, writePolicyHead } from "../src/policy-head-write.js";
import type { RegistrationHead } from "../src/channel-tag-store.js";
import { policyDocumentLocator, policyDocumentName } from "../src/policy-change-document.js";
import { readPolicyRecord } from "../src/policy-records.js";
import { fixture, person } from "./_channel-tag-decision-fixture.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { completeEmptyStart, openPolicyTestWorld, preparePolicyCut } from "./_policy-store-cells.js";
import { brokerRecord, brokerRecords, emptyRecords } from "./_policy-change-fixture.js";

type World = Awaited<ReturnType<typeof openPolicyTestWorld>>;
const suite = createSuite();
const channel = "restricted", other = `u_${"b".repeat(26)}`;
const unavailable = /could not prove/;
const rule: PersonReadForbid = { v: 1, id: "a".repeat(32), who: person, action: "read",
  which: { kind: "channel", id: channel }, effect: "may-not", createdAt: 1 };

async function checkRule(world: World) {
  const { store, observer } = world;
  const check = accessRulePolicy(observer, () => {}).check;
  const startId = "e".repeat(32);
  assert.equal((await writePolicyHead(store, { reads: () => [], build: head => setStartedMark(head, startId) })).status, "landed");
  await completeEmptyStart(world, startId);
  const marked = await writePolicyHead(store, { reads: () => [], build: setForbidMarker });
  assert.equal(marked.status, "landed");
  const base = policyOf(marked.head).revision;
  assert.equal(await check(person.id, channel), base, "a proved empty head preserves the independent allow");

  const built = commitPersonReadForbid(marked.head, rule, base, emptyRecords());
  assert.equal(built.status, "next");
  const { head } = built;
  assert.ok(policyFieldsReadable({ ...head }));
  assert.equal(policyTransition(marked.head, head), "end");
  const cut = head.cut!;
  const audit = { v: 1 as const, seq: 1, op: "write" as const, writer: "local operator" as const, at: rule.createdAt, before: null, after: rule };
  const tip = cut.records!;
  const record = readPolicyRecord(head, tip, built.documents[policyDocumentName(tip.changeId, tip.document)]!);
  assert.deepEqual(record.forbid?.audit, audit);
  const withAudit = (edit: Record<string, unknown>) => {
    const bytes = Buffer.from(canonicalJson({ ...record, forbid: { audit: { ...audit, ...edit } } }));
    const document = policyDocumentLocator(tip.document.token, bytes);
    return { bytes, next: { ...tip, document } };
  };
  const wrapped = withAudit({ after: { record: rule, side: "object", scope: { kind: "space" }, writerGrantOccurrence: "fixture-writer" } });
  assert.throws(() => readPolicyRecord(head, wrapped.next, wrapped.bytes), "an object-side wrapper is unreadable");
  assert.deepEqual(await writePolicyHead(store, { reads: () => [], build: () => ({ ...built,
    head: { ...head, cut: { ...cut, records: wrapped.next } }, documents: { [policyDocumentName(tip.changeId, wrapped.next.document)]: wrapped.bytes } }) }), { status: "unproved" });
  assert.equal(await check(person.id, channel), base);
  const wrongPerson = { ...rule, who: { kind: "person", id: ["https://synthetic.example", "reader"] } };
  const unreadable = (edit: Record<string, unknown>) => { const { bytes, next } = withAudit(edit); assert.throws(() => readPolicyRecord(head, next, bytes)); };
  unreadable({ after: wrongPerson });
  unreadable({ after: { ...rule, createdAt: 2 } });
  const badChannel = { ...rule, which: { ...rule.which, id: `${channel}\n` } };
  unreadable({ after: badChannel });
  const falseAudit = { ...head, auditSeq: 2 };
  assert.equal(policyTransition(marked.head, falseAudit), undefined, "an addition must advance the audit by one");
  assert.equal(policyTransition(marked.head, { ...head, owners: { [JSON.stringify(person.id)]: true } }), undefined, "a rule cannot also set an owner");
  assert.ok(!policyFieldsReadable({ ...head, cut: { ...cut, rules: { [rule.id]: { rule, audit } } } }), "the old rule table is refused");

  const priorInfo = await store.log.manager.streams.info(store.log.stream);
  const landed = await writePolicyHead(store, { reads: () => [], observe: head => brokerRecords(observer, head), build: (head, _docs, records) => commitPersonReadForbid(head, rule, base, records) });
  assert.equal(landed.status, "landed");
  const snapshot = await readPolicy(observer);
  assert.equal(snapshot.status, "read");
  assert.deepEqual(snapshot.head, landed.head);
  await assert.rejects(check(person.id, channel), /withdrawn/);
  return { priorInfo, revision: policyOf(snapshot.head).revision };
}

async function checkTargetsAndAuthority({ store, observer, tagged }: World, revision: string) {
  const check = accessRulePolicy(observer, () => {}).check;
  for (const bad of [">", "*", "restricted.*", "restricted ", "restricted\n", "", "foo/bar", "a..b", "a.>.b", "a".repeat(4097)]) {
    await assert.rejects(check(person.id, bad), { code: "bad-request" });
  }
  for (const bad of ["", `u_${"a".repeat(25)}\uD800`]) {
    await assert.rejects(check(bad, channel), { code: "bad-request" });
  }
  assert.equal(await check(other, channel), revision);
  assert.equal(await check(person.id, "allowed"), revision);
  assert.throws(() => accessRulePolicy({ ...observer, policy: { ...observer.policy,
    placement: { ...observer.policy.placement, space: "other" },
  } }, () => {}), unavailable, "a document store from another space cannot back the reader");
  const policy = accessRulePolicy(store, () => {});
  tagged.placementAuthority.witness.refuseReads = true;
  try {
    await assert.rejects(check(other, channel), unavailable, "unproved authority withholds even for a nonmatching rule");
    await assert.rejects(policy.withdraw(person.id, "unproved", revision), unavailable);
    await assert.rejects(policy.remove(person.id, channel, revision), unavailable);
  } finally { tagged.placementAuthority.witness.refuseReads = false; }
  assert.equal(await check(other, channel), revision);
  await assert.rejects(check(person.id, channel), /withdrawn/);
}

async function checkMissingAndBehind({ store, observer }: World, priorInfo: Awaited<ReturnType<typeof checkRule>>["priorInfo"], revision: string) {
  const streams = store.log.manager.streams, info = streams.info, get = streams.getMessage;
  const policy = accessRulePolicy(store, () => {});
  const before = await readPolicy(observer);
  assert.equal(before.status, "read");
  try {
    streams.getMessage = async () => null;
    await assert.rejects(policy.check(person.id, channel), unavailable);
    await assert.rejects(policy.withdraw(person.id, "missing", revision), unavailable);
    streams.getMessage = get;
    streams.info = async () => priorInfo;
    await assert.rejects(policy.check(person.id, channel), unavailable, "a valid head behind the witness cannot lose a denial");
    await assert.rejects(policy.remove(person.id, channel, revision), unavailable);
  } finally {
    streams.info = info;
    streams.getMessage = get;
  }
  assert.deepEqual(await readPolicy(observer), before);
}

async function checkRefusedRemoval(world: World, stale: string) {
  const { store, observer, tagged } = world, policy = accessRulePolicy(store, () => {});
  const cut = await (await preparePolicyCut(world, 1))(store);
  assert.equal(cut.status, "landed");
  const current = policyOf(cut.head).revision;
  const before = await readPolicy(observer);
  assert.equal(before.status, "read");
  await assert.rejects(policy.remove(person.id, "absent", current), { code: "not-found" });
  assert.deepEqual(await readPolicy(observer), before);
  suite.check("removing an absent person forbid is refused without appending", true);

  await assert.rejects(policy.remove(person.id, channel, stale), { code: "conflict" });
  assert.deepEqual(await readPolicy(observer), before);

  let overtook: string | undefined;
  tagged.placementAuthority.beforeAccept = async cut => {
    if (cut.kind !== "policy") return;
    tagged.placementAuthority.beforeAccept = undefined;
    overtook = await policy.withdraw(person.id, "during-removal", current);
  };
  try { await assert.rejects(policy.remove(person.id, channel, current), { code: "conflict" }); }
  finally { tagged.placementAuthority.beforeAccept = undefined; }
  const updated = await readPolicy(observer);
  assert.equal(updated.status, "read");
  assert.equal(overtook, nextPolicyRevision(current));
  assert.equal(policyOf(updated.head).revision, overtook);
  assert.equal(updated.position.sequence, before.position.sequence + 1, "only the overtaking write appended");
  await assert.rejects(policy.check(person.id, channel), /withdrawn/);
  suite.check("removing at an old revision does not append at the new revision", true);
  return updated;
}

async function checkRemoval({ store, observer }: World, before: Awaited<ReturnType<typeof checkRefusedRemoval>>) {
  const policy = accessRulePolicy(store, () => {}), current = policyOf(before.head).revision;
  const removed = await policy.remove(person.id, channel, current);
  assert.equal(removed, nextPolicyRevision(current));
  const after = await readPolicy(observer);
  assert.equal(after.status, "read");
  const state = after.head.cut!, beforeRecords = await brokerRecords(observer, before.head), records = await brokerRecords(observer, after.head);
  assert.deepEqual(beforeRecords.forbids.get(rule.id), { rule, removed: false });
  assert.equal(after.head.auditSeq, (before.head.auditSeq ?? 0) + 1);
  assert.equal(after.position.sequence, before.position.sequence + 1);
  const removal = (await brokerRecord(observer, after.head)).forbid?.audit;
  assert(removal?.op === "remove");
  assert.deepEqual(removal, { v: 1, seq: after.head.auditSeq, op: "remove", writer: "local operator", at: removal.at, before: rule, after: null });
  assert.deepEqual(records.forbids.get(rule.id), { rule, removed: true });
  assert.equal(after.head.owners, undefined);
  assert.deepEqual(records.rules, beforeRecords.rules);
  assert.equal(await policy.check(person.id, channel), removed);
  await assert.rejects(policy.check(person.id, "during-removal"), /withdrawn/);
  await assert.rejects(policy.remove(person.id, channel, removed), { code: "not-found" });
  let sends = 0;
  await assert.rejects(policy.release(person.id, channel, async () => { throw new Error("independent allow refused"); }, async () => { sends++; }), /independent allow refused/);
  assert.equal(sends, 0);
  suite.check("removal commits atomically with the full rule in the audit before field", true);

  const { records: _removed, ...withoutTip } = state;
  for (const cut of [{ ...state, rules: {} }, withoutTip, { ...state, records: before.head.cut?.records }]) {
    const invalid = { ...after.head, cut, policy: { ...policyOf(after.head), revision: nextPolicyRevision(removed) } };
    await assert.rejects(writePolicyHead(store, { reads: () => [], build: () => ({ status: "next", head: invalid as RegistrationHead, documents: {} }) }), /ChannelTagTransitionUnproved/);
  }
  assert.deepEqual(await readPolicy(observer), after);
  suite.check("a different rule cannot disappear, and the removed forbid keeps its audit", true);

}

const broker = await startHostedAuthFixture("access-read", 1);
try {
  const account = broker.accounts[0]!, tagged = await fixture(broker, account);
  try {
    const world = await openPolicyTestWorld(tagged, account);
    const { priorInfo, revision } = await checkRule(world);
    await checkTargetsAndAuthority(world, revision);
    suite.check("only an exact person and channel match is withdrawn on a proved head", true);
    await checkMissingAndBehind(world, priorInfo, revision);
    suite.check("a missing or behind log refuses both reads and writes", true);
    await checkRemoval(world, await checkRefusedRemoval(world, revision));
  } finally { await tagged.close(); }
} finally { await broker.close(); }
suite.finish();
