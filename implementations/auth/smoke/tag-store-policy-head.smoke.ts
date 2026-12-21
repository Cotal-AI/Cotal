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
  openIntent, ownerKey, POLICY_HEAD_CAPS, receiptKey, setForbidMarker, setOwner, setStartedMark, updateEnforcement,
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
const aliceEntity = { kind: "person", id: alice } as const;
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

function ruleFor(n: number, name = "work.pay"): AccessRule {
  return { v: 1, id: hex(n), who: { kind: "agent", id: target }, action: "read", which: { kind: "channel", id: name }, effect: "may-not",
    author: { kind: "person", id: alice }, authorOwner: alice, reach: "owner",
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
function cutIntent(rule: AccessRule, attempt: string, requestId: string, baseRevision = "5") {
  return { v: 1, cutId: rule.id, attempt, expiresAt: 1_700_000_100_000, receiptKey: receiptKey(aliceEntity, requestId), baseRevision,
    change: { kind: "cut", rule }, principals: [], reach: [], at: 1_700_000_000_000 };
}
function endIntent(endId: string, attempt: string, baseRevision = "5") {
  return { v: 1, cutId: endId, attempt, expiresAt: 1_700_000_100_000, receiptKey: endKey(endId), baseRevision,
    change: { kind: "end-membership", person: alice }, principals: [], reach: [], at: 1_700_000_000_000 };
}
const endRecord = (endId: string, baseRevision = "5", revision = "6") => ({
  v: 1, endId, person: alice, baseRevision, revision, lifecycles: [], decisionOnly: [], waitsFor: [], swept: false, at: 1_700_000_000_003,
});
function cutCommitInput(rule: AccessRule, attempt: string, base: string, requestId: string) {
  const next = nextPolicyRevision(base);
  return { attempt, baseRevision: base, rule, audit: auditFor(rule, 1), receipt: receiptFor(rule, requestId, next),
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
  assert.ok(!refused(withIntents({ [key]: good, [intentKey(hex(5))]: end })), "both change kinds are valid");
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
}

function intentStep() {
  const rule = ruleFor(1), intent = cutIntent(rule, "attempt-1", "req-1");
  const first = landed(openIntent(cutHead(), intent));
  assert.deepEqual(Object.keys(cutOf(first).intents), [intentKey(rule.id)]);
  assert.equal(revisionOf(first), "5", "opening an intent raises no revision");
  assert.equal(status(openIntent(first, intent)), "next", "the attempt replaces its own intent");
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
  const input = { attempt: "attempt-1", baseRevision: "5", end: endRecord(id), enforcement: {} };
  const done = landed(commitMembershipEnd(opened, input));
  assert.equal(done.members[JSON.stringify(alice)], null, "the person's membership ends");
  assert.equal(done.members[JSON.stringify(bob)], "interval-2", "no other member changes");
  assert.deepEqual(Object.keys(cutOf(done).ends), [endKey(id)]);
  assert.equal(revisionOf(done), "6");
  assert.deepEqual(cutOf(done).intents, {});
  assert.equal(status(commitMembershipEnd(done, input)), "restart", "a second end at the same revision restarts");
  assert.throws(() => commitMembershipEnd(opened, { ...input, end: endRecord(id, "5", "9") }), /policy-head/);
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
  const rows = compileChannelRows(compileInput(f), agent(worker));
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
  assert.deepEqual(mentions, ["channel-tag-save-records.ts", "channel-tag-store.ts"], "control: the two known importers are found");
  const names = (file: string) => [...text.get(file)!.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/channel-tag-policy-head\.js"/g)]
    .flatMap(found => found[1]!.split(",").map(item => item.trim().replace(/^type\s+/, ""))).sort();
  assert.deepEqual(names("channel-tag-store.ts"), ["PolicyHeadState", "policyFieldsReadable"]);
  assert.deepEqual(names("channel-tag-save-records.ts"), ["nextPolicyRevision"]);
  for (const word of ["policy-head", "channel-tag", "tag-store"]) assert.ok(!text.get("service.ts")!.includes(word), `service.ts names no ${word} module`);
  const readers = files.filter(name => /\bhead\.(owners|cut)\b/.test(text.get(name)!));
  assert.deepEqual(readers, [], "no module reads the new fields from a head");
  assert.ok(/\bhead\.(owners|cut)\b/.test(readFileSync(dir + "channel-tag-policy-head.ts", "utf8")), "control: the builders do read them");
}

function fullHead(nameLength: number): RegistrationHead {
  const caps = POLICY_HEAD_CAPS, name = `${"a".repeat(nameLength - 2)}.b`, count = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  const rules = Object.fromEntries(count(caps.rules).map(n => { const rule = ruleFor(n, name); return [rule.id, { rule, audit: auditFor(rule, n) }]; }));
  const receipts = Object.fromEntries(count(caps.receipts).map(n => [receiptKey(aliceEntity, `req-${n}`), receiptFor(ruleFor(n, name), `req-${n}`, "6", caps.list)]));
  const intents = Object.fromEntries(count(caps.intents).map(n => { const rule = ruleFor(100 + n, name); return [intentKey(rule.id), cutIntent(rule, `attempt-${n}`, `intent-${n}`)]; }));
  const enforce = Object.fromEntries(count(caps.enforce).map(n => [enforceKey(lifecycle(n)), { ...enforcementFor(hex(n)), superseded: count(caps.list).map(credential) }]));
  const ends = Object.fromEntries(count(caps.ends).map(n => [endKey(hex(n)), { ...endRecord(hex(n)), lifecycles: count(caps.list).map(lifecycle) }]));
  const owners = Object.fromEntries(count(caps.owners).map(n => [ownerKey(personKey(n)), true]));
  return headOf({ owners, cut: { rules, receipts, intents, enforce, ends } });
}

function sizeBound() {
  const limits = { subject: "$KV.cotal_tag_operations_tagspace.entry.v1", maxMessageSize: 262_144, maxPayload: 1_048_576 };
  const size = (head: RegistrationHead) => Buffer.byteLength(JSON.stringify(head));
  const empty = size(headOf()), typical = size(fullHead(256)), widest = size(fullHead(4096));
  const fits = (n: number) => tagRecordFits(limits, n, 300);
  console.log(`HEAD-SIZE empty=${empty} full-caps-256-char-names=${typical} full-caps-4096-char-names=${widest} limit=${limits.maxMessageSize} `
    + `fits(empty)=${fits(empty)} fits(256)=${fits(typical)} fits(4096)=${fits(widest)}`);
  assert.ok(fits(empty), "control: the empty head fits");
  assert.ok(typical > empty);
  assert.ok(fits(typical), "the head at every cap, with 256-character channel names, fits one record");
  assert.equal(JSON.stringify(fullHead(256)), JSON.stringify(fullHead(256)), "the encoding is deterministic");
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
  ["An intent lands once per attempt and raises no revision", intentStep],
  ["A cut commits its rule, audit entry, receipt and records at one revision", cutCommit],
  ["A membership end commits at one revision", membershipEnd],
  ["Enforcement evidence and completion", enforcementSteps],
  ["Coalescing unions holders and restarts the run", coalescing],
  ["Which appends raise the policy revision", revisionRules],
  ["G11 the started mark and the forbid marker are set, never cleared", markerFields],
  ["G2 owners is a sibling field keyed like members", ownersField],
  ["G2 a head with owners gives the same answers, rows and credential bytes as one without", ownersAreInert],
  ["G1 the log refuses a transition that changes owners or cut", logTransitions],
  ["G1 a genesis head carrying owners or cut is refused", genesis],
  ["No shipped module imports the builders or reads the new fields", dormancy],
  ["The head at every count cap fits one record", sizeBound],
  ["The one revision helper raises known pairs, beyond 2^53, and refuses a malformed revision", revisionHelper],
] as const) await cell(name, run);

const total = suite.passed() + suite.failed();
if (total !== 22) suite.check(`cell count: ran ${total}, expected 22`, false);
suite.finish();
