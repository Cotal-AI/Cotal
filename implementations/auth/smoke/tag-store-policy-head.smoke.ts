// The policy head: the optional `owners` and `cut` fields of the tag head, their closed parsers and the pure append builders.
// No broker: every cell decodes bytes or calls a builder, and each cell carries its own control.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEV_OWNER, permissionsFor, type MintPrincipal } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { evaluateAccess, compileChannelRows, type AccessRule } from "../src/access-evaluator.js";
import { applyLogEvent } from "../src/channel-tag-log-records.js";
import { decodeRegistrationHead, type RegistrationHead } from "../src/channel-tag-store.js";
import {
  clearOwner, coalesceEnforcement, commitCut, commitMembershipEnd, completeEnforcement, endKey, enforceKey, intentKey, nextPolicyRevision,
  openIntent, ownerKey, POLICY_HEAD_CAPS, receiptKey, resolveEndPrincipal, setForbidMarker, setOwner, setStartedMark, updateEnforcement,
  type Built, type Enforcement, type PolicyHeadState,
} from "../src/channel-tag-policy-head.js";
import { tagRecordFits } from "../src/tag-store-head.js";
import { accessInput, agent, channelObject, compileInput, emptyFixture, person, standing, addTag } from "./_access-lowering-fixture.js";

const suite = createSuite();
const space = "tagspace";
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function token(prefix: string, n: number): string {
  let body = "", rest = n + 1000;
  do { body = ALPHABET[rest % 32]! + body; rest = Math.floor(rest / 32); } while (rest > 0);
  return prefix + body.padStart(26, "a");
}
const personKey = (n: number): string => token("u_", n);
const agentUid = (n: number): string => token("ag_", n);
const hex = (n: number, width = 32): string => n.toString(16).padStart(width, "0");
const lifecycle = (n: number): string => `lc${n}`.padEnd(26, "x");
const credential = (n: number): string => `sha256-${hex(n, 64)}`;

const alice = personKey(1), bob = personKey(2), target = agentUid(1);
type TestEntity = { kind: "person" | "agent"; id: string };
const aliceEntity = { kind: "person", id: alice } as const;
const bobEntity = { kind: "person", id: bob } as const;
const baseObject = {
  v: 1, space, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: 5,
  members: { [JSON.stringify(alice)]: "interval-1", [JSON.stringify(bob)]: "interval-2" }, agents: {}, registrations: {}, fence: 0,
  policyVersion: 1, incarnation: "incarnation", policy: { v: 1, revision: "5", assignments: [] },
};
const emptyCut: PolicyHeadState = { rules: {}, receipts: {}, intents: {}, enforce: {}, ends: {} };
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const decode = (value: unknown): RegistrationHead | undefined => decodeRegistrationHead(bytes(value), space, 1)?.head;

function headOf(extra: Record<string, unknown> = {}): RegistrationHead {
  const head = decode({ ...baseObject, ...extra });
  assert.ok(head, "the fixture head decodes");
  return head;
}
const cutHead = (cut: unknown = emptyCut, extra: Record<string, unknown> = {}): RegistrationHead => headOf({ cut, ...extra });

function landed(built: Built): RegistrationHead {
  assert.ok(built.status === "next", `the builder answered ${built.status}`);
  assert.ok(decode(built.head), "a head a builder returns reads back");
  return built.head;
}
const revisionOf = (head: RegistrationHead): string => (head as RegistrationHead & { policy: { revision: string } }).policy.revision;
const refused = (value: unknown): boolean => decode(value) === undefined;
const status = (built: Built): string => built.status;

function ruleFor(n: number, name = "work.pay", by = alice): AccessRule {
  return { v: 1, id: hex(n), who: { kind: "agent", id: target }, action: "read", which: { kind: "channel", id: name }, effect: "may-not",
    author: { kind: "person", id: by }, authorOwner: by, reach: "owner",
    spaceOwnerTags: false, createdAt: 1_700_000_000_000 };
}
const auditFor = (rule: AccessRule, seq: number) => ({ v: 1, seq, op: "write", writer: aliceEntity, at: 1_700_000_000_001, before: null, after: rule });
const receiptFor = (rule: AccessRule, requestId: string, revision: string, lists = 1) => ({
  v: 1, caller: aliceEntity, requestId, inputDigest: hex(7, 64), target, ruleId: rule.id, revision, changed: true, affected: 1, reissued: 1,
  lifecycles: Array.from({ length: lists }, (_, i) => lifecycle(i)), decisionOnly: [], waitsFor: [], at: 1_700_000_000_002,
});
function enforcementFor(holder: string, targetRevision = "6", enforcedRevision = "5"): Enforcement {
  return { v: 1, principal: { kind: "agent", id: target }, targetRevision, enforcedRevision, holders: [holder], targets: [target],
    superseded: [credential(1)], replace: true, readNarrowed: false, ackAt: null, step: "revoke" };
}
function cutIntent(rule: AccessRule, attempt: string, requestId: string, baseRevision = "5", caller: typeof aliceEntity | typeof bobEntity = aliceEntity) {
  return { v: 1, cutId: rule.id, attempt, expiresAt: 1_700_000_100_000, receiptKey: receiptKey(caller, requestId), baseRevision,
    change: { kind: "cut", rule }, principals: [], reach: [], at: 1_700_000_000_000 };
}
function endIntent(endId: string, attempt: string, baseRevision = "5", unresolved?: readonly TestEntity[]) {
  return { v: 1, cutId: endId, attempt, expiresAt: 1_700_000_100_000, receiptKey: endKey(endId), baseRevision,
    change: { kind: "end-membership" as const, person: alice }, principals: [], reach: [],
    ...(unresolved === undefined ? {} : { unresolved }), at: 1_700_000_000_000 };
}
const endRecord = (endId: string, baseRevision = "5", revision = "6", unresolved?: readonly TestEntity[]) => ({
  v: 1, endId, person: alice, baseRevision, revision, lifecycles: [], decisionOnly: [], waitsFor: [], swept: false, at: 1_700_000_000_003,
  ...(unresolved === undefined ? {} : { unresolved, inputs: hex(91, 64) }),
});
function cutCommitInput(rule: AccessRule, attempt: string, base: string, requestId: string) {
  const next = nextPolicyRevision(base);
  return { attempt, cutId: rule.id, baseRevision: base, rule, audit: auditFor(rule, 1), receipt: receiptFor(rule, requestId, next),
    enforcement: { [lifecycle(1)]: enforcementFor(rule.id, next, base) } };
}
function committedCut(): { head: RegistrationHead; rule: AccessRule } {
  const rule = ruleFor(1);
  const opened = landed(openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1")));
  return { head: landed(commitCut(opened, cutCommitInput(rule, "attempt-1", "5", "req-1"))), rule };
}
const cutOf = (head: RegistrationHead): PolicyHeadState => {
  assert.ok(head.cut, "the head carries cut state");
  return head.cut;
};

async function cell(name: string, run: () => void | Promise<void>) {
  try { await run(); suite.check(name, true); }
  catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
}

function legacyHead() {
  const text = JSON.stringify(baseObject);
  const snapshot = decodeRegistrationHead(bytes(baseObject), space, 3);
  assert.ok(snapshot);
  assert.equal(JSON.stringify(snapshot.head), text, "a head without the new fields re-encodes to the bytes it was read from");
  assert.ok(!("owners" in snapshot.head) && !("cut" in snapshot.head));
  const marked = headOf({ owners: { [ownerKey(alice)]: true }, cut: emptyCut });
  assert.deepEqual(marked.owners, { [ownerKey(alice)]: true });
  assert.deepEqual(marked.cut, emptyCut);
}

function closedParsers() {
  const key = ownerKey(alice);
  for (const owners of [{ [alice]: true }, { [key]: false }, { [key]: 1 }, { [JSON.stringify("u_short")]: true }, [], "x", null]) {
    assert.ok(refused({ ...baseObject, owners }), `owners ${JSON.stringify(owners)} is refused`);
  }
  for (const cut of [{ ...emptyCut, extra: 1 }, { ...emptyCut, rules: [] }, { ...emptyCut, forbidWrite: false }, { ...emptyCut, started: 1 },
    { rules: {}, receipts: {}, intents: {}, enforce: {} }, [], null]) {
    assert.ok(refused({ ...baseObject, cut }), `cut ${JSON.stringify(cut)} is refused`);
  }
  const crowded = Object.fromEntries(Array.from({ length: POLICY_HEAD_CAPS.rules + 1 }, (_, i) => [hex(i + 1), {}]));
  assert.ok(refused({ ...baseObject, cut: { ...emptyCut, rules: crowded } }), "a table past its count is refused whole");
  assert.ok(!refused({ ...baseObject, owners: { [key]: true }, cut: { ...emptyCut, started: true, forbidWrite: true } }), "the valid form reads");
}

function keyBuilders() {
  assert.equal(receiptKey(aliceEntity, "req-1"), `cutreq.person.${alice}.req-1`);
  assert.equal(receiptKey({ kind: "agent", id: target }, "r"), `cutreq.agent.${target}.r`);
  assert.equal(intentKey(hex(9)), `cutintent.${hex(9)}`);
  assert.equal(enforceKey(lifecycle(3)), `enforce.${lifecycle(3)}`);
  assert.equal(endKey(hex(4)), `memberend.${hex(4)}`);
  assert.equal(ownerKey(alice), JSON.stringify(alice));
  for (const requestId of ["", "a".repeat(65), "a b", "a.b", "a:b"]) assert.throws(() => receiptKey(aliceEntity, requestId), /policy-head/);
  assert.throws(() => receiptKey({ kind: "person", id: "alice" }, "r"), /policy-head/);
  assert.throws(() => intentKey("xyz"), /policy-head/);
  assert.throws(() => enforceKey("A"), /policy-head/);
  assert.throws(() => endKey(hex(1).toUpperCase().replace(/0/g, "G")), /policy-head/);
  assert.throws(() => ownerKey("alice"), /policy-head/);
  assert.equal(receiptKey(aliceEntity, "a".repeat(64)), `cutreq.person.${alice}.${"a".repeat(64)}`, "the 64-character id builds");
}

function ruleRecord() {
  const rule = ruleFor(1), audit = auditFor(rule, 1);
  const withRules = (rules: unknown) => ({ ...baseObject, cut: { ...emptyCut, rules } });
  const bad: [string, unknown][] = [
    ["an extra key", { rule: { ...rule, extra: 1 }, audit }],
    ["a 31-digit id", { rule: { ...rule, id: hex(1, 31) }, audit }],
    ["a may rule", { rule: { ...rule, effect: "may" }, audit: auditFor({ ...rule, effect: "may" }, 1) }],
    ["a tag selector for who", { rule: { ...rule, who: { kind: "agent", tags: ["team:x"] } }, audit }],
    ["a person who", { rule: { ...rule, who: { kind: "person", id: bob } }, audit }],
    ["an audit of another rule", { rule, audit: auditFor(ruleFor(2), 1) }],
    ["an audit with a before image", { rule, audit: { ...audit, before: rule } }],
    ["owner tags on an owner-reach rule", { rule: { ...rule, spaceOwnerTags: true }, audit: auditFor({ ...rule, spaceOwnerTags: true }, 1) }],
  ];
  for (const [label, entry] of bad) assert.ok(refused(withRules({ [rule.id]: entry })), `${label} is refused`);
  assert.ok(refused(withRules({ [hex(99)]: { rule, audit } })), "a key naming another rule is refused");
  const stored = decode(withRules({ [rule.id]: { rule, audit } }));
  assert.deepEqual(stored?.cut?.rules[rule.id], { rule, audit }, "a valid forbid round-trips");
}

function receiptRecord() {
  const rule = ruleFor(1), key = receiptKey(aliceEntity, "req-1"), good = receiptFor(rule, "req-1", "6");
  const withReceipts = (receipts: unknown) => ({ ...baseObject, cut: { ...emptyCut, receipts } });
  const bad: unknown[] = [{ ...good, extra: 1 }, { ...good, inputDigest: hex(7, 63) }, { ...good, revision: "06" }, { ...good, requestId: "x y" },
    { ...good, lifecycles: [lifecycle(1), lifecycle(1)] }, { ...good, waitsFor: Array.from({ length: 9 }, (_, i) => lifecycle(i)) }, { ...good, affected: -1 }];
  for (const receipt of bad) assert.ok(refused(withReceipts({ [key]: receipt })), `${JSON.stringify(receipt).slice(0, 60)} is refused`);
  assert.ok(refused(withReceipts({ [receiptKey(aliceEntity, "other")]: good })), "a key naming another request is refused");
  assert.deepEqual(decode(withReceipts({ [key]: good }))?.cut?.receipts[key], good, "a valid receipt round-trips");
}

function intentRecord() {
  const rule = ruleFor(1), key = intentKey(rule.id), good = cutIntent(rule, "attempt-1", "req-1");
  const withIntents = (intents: unknown) => ({ ...baseObject, cut: { ...emptyCut, intents } });
  const end = endIntent(hex(5), "attempt-2");
  const bad: unknown[] = [{ ...good, change: { kind: "grant", rule } }, { ...good, change: { kind: "cut", rule: { ...rule, id: hex(2) } } },
    { ...good, receiptKey: endKey(rule.id) }, { ...good, extra: 1 }, { ...good, expiresAt: 0 }];
  for (const intent of bad) assert.ok(refused(withIntents({ [key]: intent })), `${JSON.stringify(intent).slice(0, 60)} is refused`);
  assert.ok(refused(withIntents({ [intentKey(hex(5))]: { ...end, receiptKey: receiptKey(aliceEntity, "r") } })), "an end names an end record key");
  for (const named of ["cutreq.person.u_bad.req-1", "cutreq.agent.ag_bad.req-1", `cutreq.person.${target}.req-1`, `cutreq.agent.${alice}.req-1`, `cutreq.person.${alice}.req-1.x`]) {
    const intent = { ...good, receiptKey: named };
    assert.ok(refused(withIntents({ [key]: intent })), `the receipt key ${named} is refused by the head parser`);
    assert.throws(() => openIntent(cutHead(), intent), /policy-head/, `the receipt key ${named} is refused by openIntent`);
  }
  assert.ok(!refused(withIntents({ [key]: good })), "control: a key the builder makes is read");
  assert.equal(status(openIntent(cutHead(), good)), "next", "control: openIntent takes a key the builder makes");
  const agentCaller = { kind: "agent", id: target } as const;
  assert.ok(!refused(withIntents({ [key]: { ...good, receiptKey: receiptKey(agentCaller, "req-1") } })), "control: an agent caller's key is read");
  assert.ok(!refused(withIntents({ [key]: good, [intentKey(hex(5))]: end })), "both change kinds are valid");
  const pending = Array.from({ length: POLICY_HEAD_CAPS.list }, (_, i) => ({ kind: "agent" as const, id: agentUid(20 + i) }));
  const pendingEnd = endIntent(hex(6), "attempt-3", "5", pending), pendingKey = intentKey(hex(6));
  assert.deepEqual(decode(withIntents({ [pendingKey]: pendingEnd }))?.cut?.intents[pendingKey], pendingEnd, "exactly the list cap of unresolved principals reads");
  const invalid = [
    { ...pendingEnd, unresolved: [] },
    { ...pendingEnd, unresolved: [bobEntity, bobEntity] },
    { ...pendingEnd, unresolved: [...pending, { kind: "agent", id: agentUid(99) }] },
    { ...pendingEnd, unresolved: [{ kind: "agent", id: "bad" }] },
    { ...pendingEnd, unresolved: [aliceEntity] },
  ];
  for (const intent of invalid) assert.ok(refused(withIntents({ [pendingKey]: intent })), `unresolved form ${JSON.stringify(intent.unresolved)} is refused`);
  assert.ok(refused(withIntents({ [key]: { ...good, unresolved: [bobEntity] } })), "a cut intent with unresolved principals is refused");
  const rewritten = cutOf(landed(setStartedMark(headOf(withIntents({ [intentKey(hex(5))]: end, [pendingKey]: pendingEnd })))));
  assert.equal(JSON.stringify(rewritten.intents[intentKey(hex(5))]), JSON.stringify(end), "a builder that rewrites the head leaves the bytes of an intent without the field");
  assert.equal(JSON.stringify(rewritten.intents[pendingKey]), JSON.stringify(pendingEnd), "control: the same rewrite keeps the field of the intent that has it");
}

function enforcementRecord() {
  const good = enforcementFor(hex(1)), key = enforceKey(lifecycle(1));
  const withEnforce = (enforce: unknown) => ({ ...baseObject, cut: { ...emptyCut, enforce } });
  const bad: unknown[] = [{ ...good, step: "later" }, { ...good, replace: "yes" }, { ...good, holders: [] }, { ...good, superseded: ["sha256-xyz"] },
    { ...good, targetRevision: "4" }, { ...good, ackAt: 0 }, { ...good, principal: { kind: "endpoint", id: target } }, { ...good, extra: 1 }];
  for (const record of bad) assert.ok(refused(withEnforce({ [key]: record })), `${JSON.stringify(record).slice(0, 60)} is refused`);
  assert.ok(refused(withEnforce({ [lifecycle(1)]: good })), "a key that is not enforce.<lifecycleUid> is refused");
  assert.deepEqual(decode(withEnforce({ [key]: good }))?.cut?.enforce[key], good, "a valid record round-trips");
  for (const step of ["revoke", "evict", "purge", "complete"]) assert.ok(!refused(withEnforce({ [key]: { ...good, step } })), `step ${step} reads`);
}

function endRecordCell() {
  const id = hex(5), key = endKey(id), good = endRecord(id);
  const withEnds = (ends: unknown) => ({ ...baseObject, cut: { ...emptyCut, ends } });
  for (const record of [{ ...good, revision: "5" }, { ...good, baseRevision: "7" }, { ...good, swept: "no" }, { ...good, person: "alice" }, { ...good, extra: 1 }]) {
    assert.ok(refused(withEnds({ [key]: record })), `${JSON.stringify(record).slice(0, 60)} is refused`);
  }
  assert.deepEqual(decode(withEnds({ [key]: good }))?.cut?.ends[key], good, "a valid end record round-trips");
  assert.deepEqual(decode(withEnds({ [key]: { ...good, swept: true } }))?.cut?.ends[key]?.swept, true);
  const pending = Array.from({ length: POLICY_HEAD_CAPS.list }, (_, i) => ({ kind: "agent" as const, id: agentUid(20 + i) }));
  const accepted = endRecord(id, "5", "6", pending);
  assert.deepEqual(decode(withEnds({ [key]: accepted }))?.cut?.ends[key], accepted, "exactly the list cap of unresolved principals and its inputs digest read");
  const invalid = [
    { ...good, unresolved: [], inputs: hex(1, 64) },
    { ...good, unresolved: [bobEntity, bobEntity], inputs: hex(1, 64) },
    { ...good, unresolved: [...pending, { kind: "agent", id: agentUid(99) }], inputs: hex(1, 64) },
    { ...good, unresolved: [{ kind: "agent", id: "bad" }], inputs: hex(1, 64) },
    { ...good, unresolved: [aliceEntity], inputs: hex(1, 64) },
    { ...good, unresolved: [bobEntity] },
    { ...good, inputs: hex(1, 64) },
    { ...good, unresolved: [bobEntity], inputs: hex(1, 63) },
    { ...good, unresolved: [bobEntity], inputs: hex(1, 64), decisionOnly: [bobEntity] },
  ];
  for (const record of invalid) assert.ok(refused(withEnds({ [key]: record })), `end form ${JSON.stringify(record)} is refused`);
  const different = { ...good, unresolved: [bobEntity], inputs: hex(1, 64), decisionOnly: [{ kind: "agent", id: target }] };
  assert.ok(!refused(withEnds({ [key]: different })), "different unresolved and decision-only principals read together");
  const other = endRecord(hex(6), "5", "6", pending);
  const rewritten = cutOf(landed(setStartedMark(headOf(withEnds({ [key]: good, [endKey(hex(6))]: other })))));
  assert.equal(JSON.stringify(rewritten.ends[key]), JSON.stringify(good), "a builder that rewrites the head leaves the bytes of an end without the fields");
  assert.equal(JSON.stringify(rewritten.ends[endKey(hex(6))]), JSON.stringify(other), "control: the same rewrite keeps both fields of the end that has them");
}

function intentStep() {
  const rule = ruleFor(1), intent = cutIntent(rule, "attempt-1", "req-1");
  const first = landed(openIntent(cutHead(), intent));
  assert.deepEqual(Object.keys(cutOf(first).intents), [intentKey(rule.id)]);
  assert.equal(revisionOf(first), "5", "opening an intent raises no revision");
  assert.equal(status(openIntent(first, intent)), "unchanged", "an exact repeat of the attempt's stored intent leaves the head as it is");
  const changed = landed(openIntent(first, { ...intent, expiresAt: intent.expiresAt + 1 }));
  assert.equal(cutOf(changed).intents[intentKey(rule.id)]?.expiresAt, intent.expiresAt + 1, "a changed intent from the same attempt replaces the stored one");
  const reopened = landed(openIntent(landed(setOwner(first, alice)), cutIntent(rule, "attempt-1", "req-1", "6")));
  assert.equal(cutOf(reopened).intents[intentKey(rule.id)]?.baseRevision, "6", "the reopen at the new revision replaces the stored intent");
  assert.equal(revisionOf(reopened), "6", "the reopen leaves the revision at 6");
  assert.equal(status(openIntent(first, cutIntent(rule, "attempt-2", "req-1"))), "replay", "another attempt at the receipt key goes to replay");
  assert.equal(status(openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1", "4"))), "restart", "a moved revision restarts");
  const { head: done, rule: done1 } = committedCut();
  assert.equal(status(openIntent(done, cutIntent(ruleFor(2), "attempt-3", "req-1", "6"))), "replay", "a stored receipt goes to replay");
  assert.equal(done1.id, hex(1));
}

function cutCommit() {
  const rule = ruleFor(1), opened = landed(openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1")));
  const input = cutCommitInput(rule, "attempt-1", "5", "req-1");
  const done = landed(commitCut(opened, input)), state = cutOf(done);
  assert.equal(revisionOf(done), "6", "the commit raises the revision once");
  assert.equal(done.auditSeq, 1, "the audit sequence advances by one");
  assert.deepEqual(Object.keys(state.rules), [rule.id]);
  assert.deepEqual(Object.keys(state.receipts), [receiptKey(aliceEntity, "req-1")]);
  assert.deepEqual(state.intents, {}, "the intent is removed");
  assert.deepEqual(Object.keys(state.enforce), [enforceKey(lifecycle(1))]);
  assert.equal(status(commitCut(opened, { ...input, baseRevision: "4" })), "restart", "a moved revision restarts");
  assert.equal(status(commitCut(cutHead(), input)), "no-commit", "a missing intent commits nothing");
  assert.equal(status(commitCut(opened, { ...input, attempt: "attempt-2" })), "no-commit", "another attempt's intent commits nothing");
  assert.throws(() => commitCut(opened, { ...input, receipt: receiptFor(rule, "req-1", "9") }), /policy-head/);
  assert.throws(() => commitCut(opened, { ...input, audit: auditFor(rule, 5) }), /policy-head/);
  const again = cutHead({ ...state, intents: { [intentKey(rule.id)]: cutIntent(rule, "attempt-1", "req-1", "6") } }, { policy: { v: 1, revision: "6", assignments: [] } });
  assert.equal(status(commitCut(again, cutCommitInput(rule, "attempt-1", "6", "req-1"))), "no-commit", "a stored receipt commits nothing");
}

function membershipEnd() {
  const id = hex(5), opened = landed(openIntent(cutHead(), endIntent(id, "attempt-1")));
  const input = { attempt: "attempt-1", endId: id, baseRevision: "5", end: endRecord(id), enforcement: {} };
  const done = landed(commitMembershipEnd(opened, input));
  assert.equal(done.members[JSON.stringify(alice)], null, "the person's membership ends");
  assert.equal(done.members[JSON.stringify(bob)], "interval-2", "no other member changes");
  assert.deepEqual(Object.keys(cutOf(done).ends), [endKey(id)]);
  assert.equal(revisionOf(done), "6");
  assert.deepEqual(cutOf(done).intents, {});
  assert.equal(status(commitMembershipEnd(done, input)), "restart", "a second end at the same revision restarts");
  assert.throws(() => commitMembershipEnd(opened, { ...input, end: endRecord(id, "5", "9") }), /policy-head/);
}

function unresolvedMembershipEnd() {
  const id = hex(5), unresolved = [bobEntity], opened = landed(openIntent(cutHead(), endIntent(id, "attempt-1", "5", unresolved)));
  const input = { attempt: "attempt-1", endId: id, baseRevision: "5", end: endRecord(id, "5", "6", unresolved), enforcement: {} };
  const done = landed(commitMembershipEnd(opened, input)), stored = cutOf(done).ends[endKey(id)];
  assert.deepEqual(stored?.unresolved, unresolved, "the committed end keeps the unresolved principal");
  assert.equal(stored?.inputs, hex(91, 64), "the committed end keeps the comparison inputs digest");
  assert.deepEqual(cutOf(done).enforce, {}, "an unresolved principal opens no enforcement record");
  assert.deepEqual(cutOf(done).intents, {}, "the intent is removed in the same head");
  assert.equal(revisionOf(done), "6", "the commit raises the revision once");
  assert.throws(() => commitMembershipEnd(opened, { ...input, end: endRecord(id) }), /policy-head/, "a principal missing from the end is refused");
  const plainOpened = landed(openIntent(cutHead(), endIntent(id, "attempt-1")));
  assert.throws(() => commitMembershipEnd(plainOpened, { ...input, end: endRecord(id, "5", "6", unresolved) }), /policy-head/, "a principal missing from the intent is refused");
  const unresolvedRecord = { ...enforcementFor(id), principal: bobEntity };
  assert.throws(() => commitMembershipEnd(opened, { ...input, enforcement: { [lifecycle(1)]: unresolvedRecord } }), /policy-head/, "an enforcement update for the unresolved principal is refused");
  const otherRecord = { ...enforcementFor(id), principal: { kind: "agent" as const, id: target } };
  const accepted = landed(commitMembershipEnd(opened, { ...input, enforcement: { [lifecycle(1)]: otherRecord } }));
  assert.deepEqual(cutOf(accepted).enforce[enforceKey(lifecycle(1))], otherRecord, "an enforcement update for another principal is accepted");
}

function unresolvedHead(endId = hex(5), unresolved: readonly TestEntity[] = [bobEntity]): RegistrationHead {
  const opened = landed(openIntent(cutHead(), endIntent(endId, "attempt-1", "5", unresolved)));
  return landed(commitMembershipEnd(opened, { attempt: "attempt-1", endId, baseRevision: "5", end: endRecord(endId, "5", "6", unresolved), enforcement: {} }));
}

function resultRecord(endId: string, principal: TestEntity, targetRevision = "6", enforcedRevision = "5"): Enforcement {
  return { ...enforcementFor(endId, targetRevision, enforcedRevision), principal };
}

function resolutionJoinsNewer() {
  const id = hex(5), uid = lifecycle(1), pending = unresolvedHead(id);
  const open = { ...resultRecord(hex(8), bobEntity, "8", "7"), holders: [hex(8)], targets: [agentUid(8)], superseded: [credential(8)],
    readNarrowed: true, replace: false, step: "complete" as const, ackAt: 1_700_000_000_500 };
  const withOpen = cutHead({ ...cutOf(pending), enforce: { [enforceKey(uid)]: open } },
    { members: pending.members, policy: { v: 1, revision: "8", assignments: [] } });
  const incoming = { ...resultRecord(id, bobEntity), targets: [target], superseded: [credential(1)] };
  const joined = cutOf(landed(resolveEndPrincipal(withOpen, { endId: id, principal: bobEntity, decisionOnly: false, enforcement: { [uid]: incoming } })));
  const record = joined.enforce[enforceKey(uid)];
  assert.equal(record?.targetRevision, "8", "a later stored target stays later");
  assert.equal(record?.enforcedRevision, "5", "the joined confirmation is below the end revision even when the stored record was confirmed at 7");
  assert.deepEqual(record?.holders, [hex(8), id], "both holders are retained");
  assert.deepEqual(record?.targets, [agentUid(8), target], "both targets are retained");
  assert.deepEqual(record?.superseded, [credential(8), credential(1)], "both superseded credential ids are retained");
  assert.equal(record?.readNarrowed, true, "read narrowing stays once either record has it");
  assert.equal(record?.replace, false, "replace stays only while both records have it");
  assert.deepEqual([record?.step, record?.ackAt], ["revoke", null], "the joined run starts again at revoke with no acknowledgement");
  assert.equal(joined.ends[endKey(id)]?.unresolved, undefined, "the resolved name leaves the end");
  assert.deepEqual(joined.ends[endKey(id)]?.lifecycles, [uid], "the result adds its lifecycle once to the end");
  const equalOpen = { ...resultRecord(hex(7), bobEntity, "6", "6"), holders: [hex(7)], superseded: [credential(7)],
    step: "complete" as const, ackAt: 1_700_000_000_500 };
  const equalHead = cutHead({ ...cutOf(pending), enforce: { [enforceKey(uid)]: equalOpen } },
    { members: pending.members, policy: { v: 1, revision: "6", assignments: [] } });
  const equal = cutOf(landed(resolveEndPrincipal(equalHead, { endId: id, principal: bobEntity, decisionOnly: false,
    enforcement: { [uid]: { ...incoming, superseded: [credential(1)], replace: false } } }))).enforce[enforceKey(uid)];
  assert.deepEqual([equal?.targetRevision, equal?.enforcedRevision, equal?.step, equal?.ackAt, equal?.replace], ["6", "5", "revoke", null, false],
    "an equal target with a new superseded id restarts below 6 and does not restore replace");
  assert.deepEqual(equal?.superseded, [credential(7), credential(1)]);
  const earlierHead = cutHead({ ...cutOf(pending), enforce: { [enforceKey(uid)]: { ...resultRecord(hex(7), bobEntity, "4", "3"), holders: [hex(7)] } } },
    { members: pending.members, policy: { v: 1, revision: "6", assignments: [] } });
  const raised = cutOf(landed(resolveEndPrincipal(earlierHead, { endId: id, principal: bobEntity, decisionOnly: false, enforcement: { [uid]: incoming } }))).enforce[enforceKey(uid)];
  assert.deepEqual([raised?.targetRevision, raised?.enforcedRevision, raised?.holders], ["6", "3", [hex(7), id]], "an earlier stored target rises to the end revision and keeps its lower confirmation");
  const control = cutOf(landed(resolveEndPrincipal(pending, { endId: id, principal: bobEntity, decisionOnly: false, enforcement: { [uid]: incoming } })));
  assert.deepEqual(control.enforce[enforceKey(uid)], incoming, "with no open record the result opens one at the end revision");
}

function otherResolutionResults() {
  const firstId = hex(5), secondId = hex(6), principal = bobEntity;
  const decision = landed(resolveEndPrincipal(unresolvedHead(firstId), { endId: firstId, principal, decisionOnly: true, enforcement: {} }));
  assert.deepEqual(cutOf(decision).ends[endKey(firstId)]?.decisionOnly, [principal], "a decision-only result is recorded");
  assert.equal(cutOf(decision).ends[endKey(firstId)]?.inputs, undefined, "the last resolved name removes inputs");
  assert.equal(cutOf(decision).ends[endKey(firstId)]?.unresolved, undefined, "the last resolved name removes unresolved");
  const unchanged = landed(resolveEndPrincipal(unresolvedHead(firstId), { endId: firstId, principal, decisionOnly: false, enforcement: {} }));
  assert.deepEqual(cutOf(unchanged).ends[endKey(firstId)]?.decisionOnly, [], "unchanged or widened adds no decision or enforcement record");
  assert.deepEqual(cutOf(unchanged).enforce, {});
  const two = unresolvedHead(firstId, [principal, { kind: "agent", id: target }]);
  const oneLeft = landed(resolveEndPrincipal(two, { endId: firstId, principal, decisionOnly: false, enforcement: {} }));
  assert.deepEqual(cutOf(oneLeft).ends[endKey(firstId)]?.unresolved, [{ kind: "agent", id: target }], "one of two unresolved names remains");
  assert.equal(cutOf(oneLeft).ends[endKey(firstId)]?.inputs, hex(91, 64), "inputs remain until the last name is resolved");
  assert.equal(status(resolveEndPrincipal(unchanged, { endId: firstId, principal, decisionOnly: false, enforcement: {} })), "no-commit", "a second resolution changes nothing");
  assert.equal(status(resolveEndPrincipal(unresolvedHead(firstId), { endId: secondId, principal, decisionOnly: false, enforcement: {} })), "no-commit", "an absent end changes nothing");
  assert.equal(status(resolveEndPrincipal(unresolvedHead(firstId), { endId: firstId, principal: { kind: "agent", id: target }, decisionOnly: false, enforcement: {} })), "no-commit", "a principal the end does not name changes nothing");
  const before = unresolvedHead(firstId), uid = lifecycle(1), good = resultRecord(firstId, principal);
  const bad = [
    { ...good, principal: { kind: "agent" as const, id: target } },
    { ...good, holders: [secondId] },
    { ...good, holders: [firstId, secondId] },
    { ...good, targetRevision: "7" },
    { ...good, enforcedRevision: "6" },
    { ...good, step: "evict" as const },
    { ...good, ackAt: 1_700_000_000_500 },
  ];
  for (const record of bad) assert.throws(() => resolveEndPrincipal(before, { endId: firstId, principal, decisionOnly: false, enforcement: { [uid]: record } }), /policy-head/);
  assert.throws(() => resolveEndPrincipal(before, { endId: firstId, principal, decisionOnly: true, enforcement: { [uid]: good } }), /policy-head/,
    "a decision-only result with an enforcement record is refused");
  const full = Array.from({ length: POLICY_HEAD_CAPS.list }, (_, i) => ({ kind: "agent" as const, id: agentUid(30 + i) }));
  const crowdedEnd = { ...endRecord(firstId, "5", "6", [principal]), decisionOnly: full };
  const crowded = cutHead({ ...emptyCut, ends: { [endKey(firstId)]: crowdedEnd } });
  assert.throws(() => resolveEndPrincipal(crowded, { endId: firstId, principal, decisionOnly: true, enforcement: {} }), /policy-head/,
    "a result past the list cap is refused");
  assert.deepEqual(cutOf(crowded).ends[endKey(firstId)]?.unresolved, [principal], "the unchanged input head still names the principal after refusal");
  assert.equal(revisionOf(decision), "6", "resolution raises no policy revision");
  assert.deepEqual(decision.members, unresolvedHead(firstId).members, "resolution changes no membership");
}

function staleIntent() {
  const rule = ruleFor(1), id = hex(5);
  const opened = landed(openIntent(landed(openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1"))), endIntent(id, "attempt-2")));
  const endInput = (base: string) => ({ attempt: "attempt-2", endId: id, baseRevision: base, end: endRecord(id, base, nextPolicyRevision(base)), enforcement: {} });
  for (const [label, raised] of [["an owner added", landed(setOwner(opened, alice))], ["the forbid marker", landed(setForbidMarker(opened))]] as const) {
    assert.equal(revisionOf(raised), "6", `${label} raises the revision and keeps both intents`);
    assert.deepEqual(Object.keys(cutOf(raised).intents).sort(), [intentKey(id), intentKey(rule.id)].sort());
    assert.equal(status(commitCut(raised, cutCommitInput(rule, "attempt-1", "6", "req-1"))), "restart", `a cut opened at 5 restarts after ${label}`);
    assert.equal(status(commitMembershipEnd(raised, endInput("6"))), "restart", `a membership end opened at 5 restarts after ${label}`);
    const reopenedCut = landed(openIntent(raised, cutIntent(rule, "attempt-1", "req-1", "6")));
    assert.equal(revisionOf(landed(commitCut(reopenedCut, cutCommitInput(rule, "attempt-1", "6", "req-1")))), "7", `control: the cut reopened at 6 commits after ${label}`);
    const reopenedEnd = landed(openIntent(raised, endIntent(id, "attempt-2", "6")));
    assert.equal(revisionOf(landed(commitMembershipEnd(reopenedEnd, endInput("6")))), "7", `control: the end reopened at 6 commits after ${label}`);
  }
}

function identityBinding() {
  const rule = ruleFor(1), opened = landed(openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1")));
  const input = cutCommitInput(rule, "attempt-1", "5", "req-1"), bobRule = ruleFor(1, "work.pay", bob);
  assert.equal(revisionOf(landed(commitCut(opened, input))), "6", "control: the intent, receipt, rule author and audit writer all name Alice");
  const forged: [string, unknown, unknown, unknown, Built][] = [
    ["the audit writer", input.rule, { ...input.audit, writer: bobEntity }, input.receipt, openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1"))],
    ["the receipt caller", input.rule, input.audit, { ...input.receipt, caller: bobEntity }, openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1"))],
    ["the rule author", bobRule, auditFor(bobRule, 1), input.receipt, openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1"))],
    ["the intent caller", input.rule, input.audit, input.receipt, openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1", "5", bobEntity))],
  ];
  for (const [label, forgedRule, audit, receipt, intentHead] of forged) {
    assert.throws(() => commitCut(landed(intentHead), { ...input, rule: forgedRule, audit, receipt }), /one identity/, `${label} set to Bob is refused`);
  }
}

function baseBeforeBody() {
  const rule = ruleFor(1), id = hex(5);
  const opened = landed(openIntent(landed(openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1"))), endIntent(id, "attempt-2")));
  const raised = landed(setForbidMarker(opened)), input = cutCommitInput(rule, "attempt-1", "5", "req-1");
  const badEnd = (base: string) => ({ attempt: "attempt-2", endId: id, baseRevision: base, end: { v: 1 }, enforcement: {} });
  assert.equal(status(commitCut(raised, { ...input, receipt: { extra: 1 } })), "restart", "a malformed receipt at a moved base restarts without a throw");
  assert.equal(status(commitCut(raised, { ...input, rule: null, audit: null })), "restart", "a malformed rule and audit at a moved base restart without a throw");
  assert.equal(status(commitMembershipEnd(raised, badEnd("5"))), "restart", "a malformed end record at a moved base restarts without a throw");
  const reopenedCut = landed(openIntent(raised, cutIntent(rule, "attempt-1", "req-1", "6")));
  assert.throws(() => commitCut(reopenedCut, { ...cutCommitInput(rule, "attempt-1", "6", "req-1"), receipt: { extra: 1 } }), /policy-head/, "control: the same receipt at the current base is read and refused");
  const reopenedEnd = landed(openIntent(raised, endIntent(id, "attempt-2", "6")));
  assert.throws(() => commitMembershipEnd(reopenedEnd, badEnd("6")), /policy-head/, "control: the same end record at the current base is read and refused");
}

function oneIntentPerKey() {
  const rule = ruleFor(1), other = ruleFor(2), first = landed(openIntent(cutHead(), cutIntent(rule, "attempt-1", "req-1")));
  assert.equal(status(openIntent(first, cutIntent(other, "attempt-1", "req-1"))), "no-commit", "the same attempt under a second change id at one receipt key commits nothing");
  assert.equal(status(openIntent(first, cutIntent(other, "attempt-2", "req-1"))), "replay", "another attempt at the receipt key goes to replay");
  const both = (second: string) => ({ ...baseObject, cut: { ...emptyCut, intents: { [intentKey(rule.id)]: cutIntent(rule, "attempt-1", "req-1"),
    [intentKey(other.id)]: cutIntent(other, "attempt-1", second) } } });
  assert.ok(refused(both("req-1")), "the head parser refuses two intents at one receipt key");
  assert.ok(!refused(both("req-2")), "control: two intents at two receipt keys are read");
  assert.equal(status(openIntent(first, { ...cutIntent(rule, "attempt-1", "req-1"), expiresAt: 1_700_000_100_001 })), "next", "control: the same attempt reopening the same change id replaces it");
}

function enforcementSteps() {
  const key = enforceKey(lifecycle(1)), record = enforcementFor(hex(1));
  const head = cutHead({ ...emptyCut, enforce: { [key]: record } });
  const removed = landed(completeEnforcement(head, lifecycle(1), "6"));
  assert.deepEqual(cutOf(removed).enforce, {}, "the run that read the target removes the record");
  assert.equal(status(completeEnforcement(head, lifecycle(1), "7")), "unchanged", "a moved target writes nothing");
  assert.equal(status(completeEnforcement(head, lifecycle(2), "6")), "unchanged", "an absent record writes nothing");
  const evidence = { ...record, step: "evict" as const, ackAt: 1_700_000_000_500 };
  assert.deepEqual(cutOf(landed(updateEnforcement(head, lifecycle(1), evidence))).enforce[key], evidence);
  assert.throws(() => updateEnforcement(head, lifecycle(1), { ...record, principal: { kind: "agent", id: agentUid(9) } }), /policy-head/);
  assert.throws(() => updateEnforcement(head, lifecycle(1), { ...record, targetRevision: "5" }), /policy-head/);
}

function coalescing() {
  const open = { ...enforcementFor(hex(1)), step: "purge" as const, ackAt: 5, readNarrowed: false };
  const incoming = { ...enforcementFor(hex(2), "8"), targets: [agentUid(2)], superseded: [credential(2)], readNarrowed: true, replace: false };
  const merged = coalesceEnforcement(open, incoming);
  assert.deepEqual(merged.holders, [hex(1), hex(2)]);
  assert.deepEqual(merged.targets, [target, agentUid(2)]);
  assert.deepEqual(merged.superseded, [credential(1), credential(2)]);
  assert.equal(merged.targetRevision, "8");
  assert.equal(merged.readNarrowed, true, "read narrowing is the old value or the new one");
  assert.equal(merged.replace, false, "replace holds only while both hold it");
  assert.equal(merged.step, "revoke", "the run starts again at its first step");
  assert.equal(merged.ackAt, null);
  const both = coalesceEnforcement(open, { ...enforcementFor(hex(3), "8"), replace: true });
  assert.equal(both.replace, true);
  assert.equal(both.readNarrowed, false);
  assert.deepEqual(coalesceEnforcement(open, open), open, "a repeat of its own cut changes nothing");
  const same = enforcementFor(hex(1));
  const additions: [string, Enforcement, (record: Enforcement) => boolean][] = [
    ["a new target", { ...same, targets: [target, agentUid(2)] }, record => record.targets.join() === [target, agentUid(2)].join()],
    ["a new superseded credential", { ...same, superseded: [credential(1), credential(2)] }, record => record.superseded.join() === [credential(1), credential(2)].join()],
    ["a read narrowing", { ...same, readNarrowed: true }, record => record.readNarrowed],
    ["a replace that is not held", { ...same, replace: false }, record => !record.replace],
  ];
  for (const [label, record, carried] of additions) {
    const result = coalesceEnforcement(open, record);
    assert.ok(carried(result), `${label} is carried`);
    assert.deepEqual([result.step, result.ackAt, result.targetRevision, result.holders], ["revoke", null, "6", [hex(1)]], `${label} at an equal target restarts at revoke`);
  }
  assert.deepEqual(coalesceEnforcement(open, { ...same, holders: [hex(1)], targets: [target], superseded: [credential(1)] }), open, "control: a fully represented record returns the open one");
  const bare = { ...open, replace: false };
  assert.deepEqual(coalesceEnforcement(bare, same), bare, "control: a replace the open record does not hold adds nothing");
  assert.throws(() => coalesceEnforcement(open, enforcementFor(hex(2), "5", "5")), /policy-head/);
  assert.throws(() => coalesceEnforcement(open, { ...incoming, principal: { kind: "agent", id: agentUid(9) } }), /policy-head/);
  assert.deepEqual(coalesceEnforcement(undefined, incoming), incoming);
}

function revisionRules() {
  const key = enforceKey(lifecycle(1));
  const withRecord = cutHead({ ...emptyCut, enforce: { [key]: enforcementFor(hex(1)) } });
  const opened = openIntent(cutHead(), cutIntent(ruleFor(1), "attempt-1", "req-1"));
  const rows: [string, Built, string][] = [
    ["an intent", opened, "5"], ["the started mark", setStartedMark(cutHead()), "5"],
    ["enforcement evidence", updateEnforcement(withRecord, lifecycle(1), { ...enforcementFor(hex(1)), step: "evict" }), "5"],
    ["enforcement completion", completeEnforcement(withRecord, lifecycle(1), "6"), "5"],
    ["the forbid marker", setForbidMarker(cutHead()), "6"], ["an owner added", setOwner(cutHead(), alice), "6"],
    ["an owner removed", clearOwner(landed(setOwner(cutHead(), alice)), alice), "7"], ["a cut", { status: "next", head: committedCut().head }, "6"],
  ];
  for (const [label, built, revision] of rows) assert.equal(revisionOf(landed(built)), revision, `${label} leaves the policy revision at ${revision}`);
}

function markerFields() {
  const started = landed(setStartedMark(cutHead()));
  assert.equal(cutOf(started).started, true);
  assert.equal(cutOf(started).forbidWrite, undefined, "the started mark is set before the marker");
  assert.equal(status(setStartedMark(started)), "unchanged");
  const marked = landed(setForbidMarker(started));
  assert.deepEqual([cutOf(marked).started, cutOf(marked).forbidWrite], [true, true]);
  assert.equal(status(setForbidMarker(marked)), "unchanged");
  const opened = landed(openIntent(marked, cutIntent(ruleFor(1), "attempt-1", "req-1", "6")));
  assert.deepEqual([cutOf(opened).started, cutOf(opened).forbidWrite], [true, true], "no later builder clears either field");
  assert.equal(cutOf(landed(setForbidMarker(cutHead()))).started, undefined, "the marker can be set with no started mark");
  assert.ok(refused({ ...baseObject, cut: { ...emptyCut, forbidWrite: false } }), "a stored false is unreadable");
  assert.equal(headOf().cut, undefined, "an unmarked head parses as before");
}

function ownersField() {
  const before = headOf(), key = ownerKey(alice);
  const added = landed(setOwner(before, alice));
  assert.deepEqual(added.owners, { [key]: true });
  assert.equal(JSON.stringify(added.members), JSON.stringify(before.members), "members is byte-equal");
  assert.equal(key, JSON.stringify(alice), "owners is keyed like members");
  assert.equal(status(setOwner(added, alice)), "unchanged");
  const cleared = landed(clearOwner(added, alice));
  assert.deepEqual(cleared.owners, {});
  assert.equal(status(clearOwner(cleared, alice)), "unchanged");
  assert.equal(JSON.stringify(cleared.members), JSON.stringify(before.members));
  assert.throws(() => setOwner(before, "alice"), /policy-head/);
  assert.throws(() => setOwner(headOf({ policy: undefined }), alice), /policy-head/, "a head with no policy revision refuses closed");
}

const PR: MintPrincipal = { owner: DEV_OWNER, actor: "worker", connId: "conn0123456789abcdef", lifecycleUid: "u".repeat(26) };

function evaluatorFixture(head: RegistrationHead, secondIsSpaceOwner: boolean) {
  const f = emptyFixture();
  const keys = Object.entries(head.members).filter(([, interval]) => interval !== null).map(([key]) => JSON.parse(key) as string);
  assert.equal(keys.length, 2, "the fixture people come from members, which every reader keeps");
  const [first, second] = keys as [string, string], third = personKey(3);
  f.people.push({ key: third, active: true, spaceOwner: false }, { key: first, active: true, spaceOwner: true },
    { key: second, active: true, spaceOwner: secondIsSpaceOwner });
  for (const key of [first, second, third]) {
    standing(f, person(key), "read", { kind: "channel", pattern: ">" });
    standing(f, person(key), "tags", { kind: "agent" });
    standing(f, person(key), "access", { kind: "agent" });
    standing(f, person(key), "access", { kind: "person" });
  }
  const worker = agentUid(2);
  f.agents.push({ agentUid: worker, owner: third, active: true, startChain: [] });
  addTag(f, { kind: "agent", id: worker }, "team:ops", second);
  f.rules.push({ v: 1, id: hex(40), who: { kind: "agent", tags: ["team:ops"] }, action: "read", which: { kind: "channel", id: "ops.room" }, effect: "may",
    author: person(first), authorOwner: first, reach: "space", spaceOwnerTags: true, createdAt: 1_700_000_000_000 });
  return { f, worker };
}

function outputsOf({ f, worker }: ReturnType<typeof evaluatorFixture>) {
  const decisions = evaluateAccess(accessInput(f, [{ subject: agent(worker), action: "read", object: channelObject("ops.room") }]));
  const compiled = compileChannelRows(compileInput(f), agent(worker));
  if (compiled.kind !== "complete") throw new Error(`the channel rows compile is ${compiled.kind}, and this fixture expects a complete one`);
  const rows = compiled.rows;
  const credentials = permissionsFor("agent", "tagspace", PR, { allowSubscribe: [...rows.read.exact], literalSubscribe: [...rows.read.literals, ...rows.read.patterns],
    denySubscribe: [...rows.read.deny], allowPublish: [...rows.post.exact], literalPublish: [...rows.post.literals, ...rows.post.patterns],
    denyPublish: [...rows.post.deny], eventActors: [...rows.eventActors], lifecycleUid: PR.lifecycleUid });
  return { decisions: JSON.stringify(decisions), rows: JSON.stringify(rows), credentials: JSON.stringify(credentials), allowed: decisions[0]?.allowed };
}

function ownersAreInert() {
  const without = headOf(), withOwners = headOf({ owners: { [ownerKey(alice)]: true, [ownerKey(bob)]: true } });
  assert.deepEqual(Object.keys(withOwners.owners ?? {}).length, 2, "the head under test carries the flag");
  const apartFromOwners = (head: RegistrationHead) => JSON.stringify({ ...head, owners: undefined });
  assert.equal(apartFromOwners(withOwners), apartFromOwners(without), "the two heads differ only in owners");
  const [fixtureWithout, fixtureWith] = [evaluatorFixture(without, true), evaluatorFixture(withOwners, true)];
  assert.deepEqual(fixtureWith, fixtureWithout, "the two fixtures hold the same people, agents and ids in the same order");
  const [a, b] = [outputsOf(fixtureWithout), outputsOf(fixtureWith)];
  assert.deepEqual(b, a, "a head with owners gives the same answers, rows and credential bytes");
  assert.equal(a.allowed, true, "the fixture's own space-owner record decides the answer");
  const flipped = outputsOf(evaluatorFixture(withOwners, false));
  assert.equal(flipped.allowed, false, "control: the fixture's own flag changes the answer");
  assert.notEqual(flipped.decisions, a.decisions);
}

function logTransitions() {
  const previous = headOf({ owners: { [ownerKey(alice)]: true }, cut: emptyCut });
  const rows = new Map();
  const control = (next: RegistrationHead) => applyLogEvent(rows, previous, next, { kind: "control", epoch: 1 }, 2, "id", "previous", "");
  const external = (next: RegistrationHead) => applyLogEvent(rows, previous, next, { kind: "external", epoch: 1 }, 2, "id", "previous", "");
  assert.ok(control({ ...previous, fence: 1 }), "control: a transition that leaves both fields as they were is accepted");
  assert.ok(external({ ...previous }), "control: an outside record that leaves both fields as they were is accepted");
  assert.ok(!control({ ...previous, fence: 1, owners: {} }), "a control transition that changes owners is refused");
  assert.ok(!control({ ...previous, fence: 1, cut: { ...emptyCut, started: true } }), "a control transition that changes cut is refused");
  assert.ok(!external({ ...previous, owners: {} }), "an outside record that changes owners is refused");
  assert.ok(!external({ ...previous, cut: { ...emptyCut, forbidWrite: true } }), "an outside record that changes cut is refused");
}

function genesis() {
  const accepts = (head: RegistrationHead) => Boolean(applyLogEvent(new Map(), undefined, head, { kind: "genesis", epoch: 1 }, 1, "id", undefined, ""));
  assert.ok(accepts(headOf()), "control: a genesis without the fields is accepted");
  assert.ok(!accepts(headOf({ owners: { [ownerKey(alice)]: true } })), "a genesis carrying owners is refused");
  assert.ok(!accepts(headOf({ cut: emptyCut })), "a genesis carrying cut is refused");
  assert.ok(!accepts(headOf({ owners: {}, cut: emptyCut })), "a genesis carrying both is refused");
}

function dormancy() {
  const dir = fileURLToPath(new URL("../src/", import.meta.url));
  const files = readdirSync(dir).filter(name => name.endsWith(".ts") && name !== "channel-tag-policy-head.ts");
  const text = new Map(files.map((name): [string, string] => [name, readFileSync(dir + name, "utf8")]));
  const mentions = files.filter(name => text.get(name)!.includes("policy-head")).sort();
  assert.deepEqual(mentions, ["channel-tag-save-records.ts", "channel-tag-store.ts", "cut-agent-authority.ts", "cut-fence-reads.ts"], "control: the known importers are found");
  const names = (file: string) => [...text.get(file)!.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/channel-tag-policy-head\.js"/g)]
    .flatMap(found => found[1]!.split(",").map(item => item.trim().replace(/^type\s+/, ""))).sort();
  assert.deepEqual(names("channel-tag-store.ts"), ["PolicyHeadState", "policyFieldsReadable"]);
  assert.deepEqual(names("channel-tag-save-records.ts"), ["nextPolicyRevision"]);
  assert.deepEqual(names("cut-agent-authority.ts"), ["PolicyHeadState", "nextPolicyRevision", "ownerKey", "policyFieldsReadable", "policyOf", "receiptKey"]);
  assert.deepEqual(names("cut-fence-reads.ts"), ["Enforcement", "PolicyHeadState", "ownerKey"]);
  for (const word of ["policy-head", "channel-tag", "tag-store"]) assert.ok(!text.get("service.ts")!.includes(word), `service.ts names no ${word} module`);
  const readers = files.filter(name => /\bhead\.(owners|cut)\b/.test(text.get(name)!)).sort();
  assert.deepEqual(readers, ["cut-agent-authority.ts", "cut-agent-request.ts", "cut-fence-reads.ts"], "only the fence reads, the cut request checks and the cut authority read the new fields from a head");
  assert.ok(/\bhead\.(owners|cut)\b/.test(readFileSync(dir + "channel-tag-policy-head.ts", "utf8")), "control: the builders do read them");
  const fenceImport = /["']\.{1,2}\/(?:src\/)?cut-fence-reads\.js["']/;
  assert.deepEqual(files.filter(name => fenceImport.test(text.get(name)!)), [], "no file under src imports the fence reads");
  assert.ok(fenceImport.test(readFileSync(fileURLToPath(new URL("./cut-fence-reads.smoke.ts", import.meta.url)), "utf8")), "control: the same search finds the import in the fence reads smoke");

  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const shipped: string[] = [];
  const walk = (path: string) => {
    let entries;
    try { entries = readdirSync(path, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const child = `${path}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!["node_modules", "dist", "smoke", "vendor", ".git", ".internal", "examples"].includes(entry.name)) walk(child);
      } else if (entry.isFile() && entry.name.endsWith(".ts") && (child.includes("/src/") || child.includes("/bin/"))) shipped.push(child);
    }
  };
  for (const root of ["implementations", "packages", "extensions", "bin"]) walk(`${repo}/${root}`);
  const relative = (path: string) => path.slice(repo.length + 1);
  const definitions = new Set([
    "implementations/auth/src/channel-tag-policy.ts",
    "implementations/auth/src/channel-tag-store.ts",
  ]);
  const opener = /\b(?:openChannelTagPolicyStore|openChannelTagEntryStore|provisionChannelTagPolicyStore)\s*\(/;
  assert.deepEqual(shipped.filter(path => !definitions.has(relative(path)) && opener.test(readFileSync(path, "utf8"))).map(relative), [],
    "before shipped source can start tag-policy enablement, renewal of an interactive root must apply the membership check and the issuance fence, including rollback and overlap with an older binary");
  assert.deepEqual(shipped.filter(path => /from\s*["'][^"']*cut-fence-reads\.js["']/.test(readFileSync(path, "utf8"))).map(relative), [],
    "before shipped source can start tag-policy enablement, renewal of an interactive root must apply the membership check and the issuance fence, including rollback and overlap with an older binary");
  const renewal = readFileSync(`${repo}/implementations/auth/src/root-renewal.ts`, "utf8");
  assert.ok(renewal.includes("this stock build has no production path to start tag-policy enablement")
    && renewal.includes("tag-policy census") && renewal.includes("auth smoke tree"), "root renewal names the stock enablement limit and this census");
}

const MAX = Number.MAX_SAFE_INTEGER, WIDE = "9".repeat(20), widest = { kind: "agent", id: agentUid(1) } as const;
const wideAgents = (n: number) => Array.from({ length: POLICY_HEAD_CAPS.list }, (_, i) => ({ kind: "agent", id: agentUid(100 + n * 8 + i) }) as const);
const wideLifecycle = (n: number, i: number) => `l${n}x${i}`.padEnd(32, "x");
const wideLifecycles = (n: number) => Array.from({ length: POLICY_HEAD_CAPS.list }, (_, i) => wideLifecycle(n, i));
const wideRequest = (n: number) => `${"r".repeat(62)}${String(n).padStart(2, "0")}`;
const channelOf = (length: number) => `${"a".repeat(length - 2)}.b`;

function wideRule(n: number, nameLength: number): AccessRule {
  return { ...ruleFor(n, channelOf(nameLength)), same: ["a", "b", "c", "d"].map(c => c.repeat(64)), author: { kind: "agent", agentUid: widest.id }, createdAt: MAX };
}

const wideEntry = (rule: AccessRule) => ({ rule, audit: { v: 1, seq: MAX, op: "write", writer: widest, at: MAX, before: null, after: rule } });

const wideReceipt = (n: number, revision = WIDE) => ({ v: 1, caller: widest, requestId: wideRequest(n), inputDigest: hex(7, 64), target, ruleId: hex(n), revision,
  changed: true, affected: MAX, reissued: MAX, lifecycles: wideLifecycles(n), decisionOnly: wideAgents(n), waitsFor: wideLifecycles(n + 50), at: MAX });

function wideCut(nameLength: number, intentsKind: "cut" | "end" = "cut") {
  const caps = POLICY_HEAD_CAPS, count = (n: number) => Array.from({ length: n }, (_, i) => i + 1), each = <T>(n: number, make: (n: number) => [string, T]) => Object.fromEntries(count(n).map(make));
  const intents = intentsKind === "cut" ? each(caps.intents, n => { const rule = wideRule(100 + n, nameLength);
    return [intentKey(rule.id), { v: 1, cutId: rule.id, attempt: "a".repeat(64), expiresAt: MAX, receiptKey: receiptKey(widest, wideRequest(20 + n)), baseRevision: WIDE,
      change: { kind: "cut", rule }, principals: wideAgents(30 + n), reach: wideAgents(40 + n), at: MAX }]; })
    : each(caps.intents, n => [intentKey(hex(100 + n)), { v: 1, cutId: hex(100 + n), attempt: "a".repeat(64), expiresAt: MAX,
      receiptKey: endKey(hex(100 + n)), baseRevision: WIDE, change: { kind: "end-membership", person: alice }, principals: wideAgents(30 + n),
      reach: wideAgents(40 + n), unresolved: wideAgents(50 + n), at: MAX }]);
  return {
    rules: each(caps.rules, n => { const rule = wideRule(n, nameLength); return [rule.id, wideEntry(rule)]; }),
    receipts: each(caps.receipts, n => [receiptKey(widest, wideRequest(n)), wideReceipt(n)]),
    intents,
    enforce: each(caps.enforce, n => [enforceKey(wideLifecycle(n, 0)), { v: 1, principal: widest, targetRevision: WIDE, enforcedRevision: WIDE,
      holders: count(caps.list).map(i => hex(n * 8 + i)), targets: count(caps.list).map(i => agentUid(n * 8 + i)), superseded: count(caps.list).map(i => credential(n * 8 + i)),
      replace: false, readNarrowed: false, ackAt: MAX, step: "complete" }]),
    ends: each(caps.ends, n => [endKey(hex(n)), { v: 1, endId: hex(n), person: alice, baseRevision: "8".repeat(20), revision: WIDE, lifecycles: wideLifecycles(n),
      decisionOnly: wideAgents(n + 60), waitsFor: wideLifecycles(n + 70), swept: false, unresolved: wideAgents(n + 80), inputs: hex(n, 64), at: MAX }]),
    forbidWrite: true, started: true,
  };
}

function fullHead(nameLength: number, intentsKind: "cut" | "end" = "cut"): RegistrationHead {
  const owners = Object.fromEntries(Array.from({ length: POLICY_HEAD_CAPS.owners }, (_, i) => [ownerKey(personKey(i + 1)), true]));
  return headOf({ policy: { v: 1, revision: WIDE, assignments: [] }, owners, cut: wideCut(nameLength, intentsKind) });
}

function sizeBound() {
  const limits = { subject: "$KV.cotal_tag_operations_tagspace.entry.v1", maxMessageSize: 262_144, maxPayload: 1_048_576 }, caps = POLICY_HEAD_CAPS;
  const size = (head: RegistrationHead) => Buffer.byteLength(JSON.stringify(head));
  const wide = fullHead(4096), wideEnds = fullHead(4096, "end"), empty = size(headOf()), narrow = size(fullHead(256));
  const widestSize = size(wide), endIntentsSize = size(wideEnds);
  const fits = (n: number) => tagRecordFits(limits, n, 300);
  console.log(`HEAD-SIZE empty=${empty} full-caps-256-char-names=${narrow} full-caps-4096-char-names=${widestSize} limit=${limits.maxMessageSize} `
    + `end-intents=${endIntentsSize} fits(empty)=${fits(empty)} fits(256)=${fits(narrow)} fits(4096)=${fits(widestSize)} fits(end-intents)=${fits(endIntentsSize)}`);
  assert.ok(fits(empty), "control: the empty head fits");
  const state = cutOf(wide);
  assert.deepEqual([state.rules, state.receipts, state.intents, state.enforce, state.ends, wide.owners].map(table => Object.keys(table ?? {}).length),
    [caps.rules, caps.receipts, caps.intents, caps.enforce, caps.ends, caps.owners], "every table of the head under test holds its full count");
  const copies = JSON.stringify(wide).split(channelOf(4096)).length - 1;
  assert.equal(copies, 2 * caps.rules + caps.intents, "every rule holds its 4096-character channel in the rule and in the audit entry, and every intent holds one more");
  assert.ok(widestSize > narrow && narrow > empty);
  assert.ok(fits(widestSize), "the head at every count cap with 4096-character channels fits one record");
  const headroom = 100_000;
  assert.ok(limits.maxMessageSize - widestSize >= headroom, `the cut fields leave at least ${headroom} bytes of the record to the rest of the head`);
  assert.ok(limits.maxMessageSize - endIntentsSize >= headroom, `the end-intent fields leave at least ${headroom} bytes of the record to the rest of the head`);
  const extraRule = wideRule(caps.rules + 1, 4096);
  assert.ok(refused({ ...baseObject, cut: { ...wideCut(4096), rules: { ...wideCut(4096).rules, [extraRule.id]: wideEntry(extraRule) } } }), "one rule past the count is refused");
  assert.ok(refused({ ...baseObject, cut: { ...wideCut(4096), rules: { [hex(1)]: wideEntry(wideRule(1, 4097)) } } }), "a 4097-character channel is refused");
  const withReceipt = (revision: string) => ({ ...baseObject, cut: { ...wideCut(4096), receipts: { [receiptKey(widest, wideRequest(1))]: wideReceipt(1, revision) } } });
  assert.ok(!refused(withReceipt("9".repeat(20))), "control: a 20-digit revision in a record is read");
  assert.ok(refused(withReceipt("9".repeat(21))), "a 21-digit revision in a record is refused");
}

function revisionBound() {
  const rule = ruleFor(1), id = hex(5), edge = `1${"0".repeat(19)}`, over = `1${"0".repeat(20)}`, bound = /policy-head: .*at most 20 digits/;
  const at = (revision: string, intents: Record<string, unknown> = {}) => cutHead({ ...emptyCut, intents }, { policy: { v: 1, revision, assignments: [] } });
  const cutIntents = { [intentKey(rule.id)]: cutIntent(rule, "attempt-1", "req-1", edge) }, endIntents = { [intentKey(id)]: endIntent(id, "attempt-2", edge) };
  const endInput = (base: string) => ({ attempt: "attempt-2", endId: id, baseRevision: base, end: endRecord(id, base, nextPolicyRevision(base)), enforcement: {} });
  assert.equal(status(openIntent(at(edge), cutIntent(rule, "attempt-1", "req-1", edge))), "next", "control: openIntent at 20 digits");
  assert.equal(revisionOf(landed(commitCut(at(edge, cutIntents), cutCommitInput(rule, "attempt-1", edge, "req-1")))), nextPolicyRevision(edge), "control: commitCut at 20 digits");
  assert.equal(revisionOf(landed(commitMembershipEnd(at(edge, endIntents), endInput(edge)))), nextPolicyRevision(edge), "control: commitMembershipEnd at 20 digits");
  assert.throws(() => openIntent(at(over), cutIntent(rule, "attempt-1", "req-1", edge)), bound, "openIntent at 21 digits");
  assert.throws(() => commitCut(at(over, cutIntents), cutCommitInput(rule, "attempt-1", edge, "req-1")), bound, "commitCut at 21 digits");
  assert.throws(() => commitMembershipEnd(at(over, endIntents), endInput(edge)), bound, "commitMembershipEnd at 21 digits");
  assert.throws(() => commitCut(at(edge, cutIntents), cutCommitInput(rule, "attempt-1", over, "req-1")), bound, "a 21-digit base is refused");
  const last = "9".repeat(20);
  assert.throws(() => setOwner(at(last), alice), bound, "an append that would raise the revision to 21 digits is refused");
  assert.equal(revisionOf(landed(setOwner(at(edge), alice))), nextPolicyRevision(edge), "control: the same append at 20 digits");
}

function revisionHelper() {
  const pairs: [string, string][] = [["0", "1"], ["5", "6"], ["9", "10"], ["99", "100"], ["9007199254740991", "9007199254740992"],
    ["9007199254740992", "9007199254740993"], ["18446744073709551615", "18446744073709551616"]];
  for (const [from, to] of pairs) assert.equal(nextPolicyRevision(from), to, `${from} then ${to}`);
  for (const bad of ["", "01", "-1", "1.5", "a", " 1", "1 ", "0x1", "１"]) assert.throws(() => nextPolicyRevision(bad), /policy-head/, `${JSON.stringify(bad)} is refused`);
}

for (const [name, run] of [
  ["G1 a head without the new fields reads and re-encodes byte for byte; with them it reads them", legacyHead],
  ["G1 the owners and cut parsers are closed", closedParsers],
  ["G1 key builders name the records and refuse a malformed id", keyBuilders],
  ["G1 a stored rule is a closed exact-agent forbid with its audit entry", ruleRecord],
  ["G1 a receipt is closed", receiptRecord],
  ["G1 an intent is closed", intentRecord],
  ["G1 an enforcement record is closed", enforcementRecord],
  ["G1 an end record is closed", endRecordCell],
  ["An intent is stored once per attempt: an exact repeat leaves the head unchanged and a changed one replaces it", intentStep],
  ["A cut commits its rule, audit entry, receipt and records at one revision", cutCommit],
  ["A membership end commits at one revision", membershipEnd],
  ["A membership end commits with an unresolved principal and no enforcement record", unresolvedMembershipEnd],
  ["A resolution joins an existing newer target", resolutionJoinsNewer],
  ["A resolution's other results", otherResolutionResults],
  ["A commit refuses an intent opened at an earlier revision", staleIntent],
  ["A cut commit refuses a caller, receipt, rule author or audit writer that is not one identity", identityBinding],
  ["A moved base restarts both commits before their bodies are read", baseBeforeBody],
  ["A receipt key holds one intent", oneIntentPerKey],
  ["Enforcement evidence and completion", enforcementSteps],
  ["Coalescing unions the whole incoming contribution and restarts the run; a fully represented one changes nothing", coalescing],
  ["Which appends raise the policy revision", revisionRules],
  ["G11 the started mark and the forbid marker are set, never cleared", markerFields],
  ["G2 owners is a sibling field keyed like members", ownersField],
  ["G2 a head with owners gives the same answers, rows and credential bytes as one without", ownersAreInert],
  ["G1 the log refuses a transition that changes owners or cut", logTransitions],
  ["G1 a genesis head carrying owners or cut is refused", genesis],
  ["No shipped module imports the builders or the fence reads, and only the fence reads, the cut request checks and the cut authority read the new fields", dormancy],
  ["The head at every count cap with 4096-character channels fits one record, and one step past a bound is refused", sizeBound],
  ["Cut records and builders refuse a policy revision of more than 20 digits", revisionBound],
  ["The one revision helper raises known pairs, beyond 2^53, and refuses a malformed revision", revisionHelper],
] as const) await cell(name, run);

const total = suite.passed() + suite.failed();
if (total !== 30) suite.check(`cell count: ran ${total}, expected 30`, false);
suite.finish();
