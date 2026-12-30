// The policy head: the optional `owners` and `cut` fields of the tag head, their closed parsers and the pure append builders.
// No broker: every cell decodes bytes or calls a builder, and each cell carries its own control.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEV_OWNER, MAX_CHANNEL_LENGTH, permissionsFor, type MintPrincipal } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { evaluateAccess, compileChannelRows, type AccessRule } from "../src/access-evaluator.js";
import { applyLogEvent } from "../src/channel-tag-log-records.js";
import { decodeRegistrationHead, type RegistrationHead } from "../src/channel-tag-store.js";
import {
  changeKey, clearOwner, commitCut, commitMembershipEnd, endKey, extendEnd, installIntent, intentKey, nextPolicyRevision, ownerKey, POLICY_HEAD_CAPS, receiptKey,
  reservationKey, reserveChange, setForbidMarker, setOwner, setStartedMark, settle,
  type Built, type EndResult, type PolicyHeadState,
} from "../src/channel-tag-policy-head.js";
import { encodePolicyChangeDocument, encodePolicyPlanDocument, openRecord, type OpenPolicyRecord, type PolicyChangeDocument } from "../src/policy-change-document.js";
import { advanceRun, startRun } from "../src/policy-lifecycle-run.js";
import { widestPolicyHead } from "../src/policy-head-room.js";
import { tagRecordFits } from "../src/tag-store-head.js";
import { accessInput, agent, channelObject, compileInput, emptyFixture, person, standing, addTag } from "./_access-lowering-fixture.js";
import { ATTEMPT_TIME, completeRun, INCARNATION, policyChangeFixture, recordIn, type TestRequest } from "./_policy-change-fixture.js";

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
const targetEntity = { kind: "agent", id: target } as const;
const baseObject = {
  v: 1, space, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: 5,
  members: { [JSON.stringify(alice)]: "interval-1", [JSON.stringify(bob)]: "interval-2" }, agents: {}, registrations: {}, fence: 0,
  policyVersion: 1, incarnation: "incarnation", policy: { v: 1, revision: "5", assignments: [] },
};
const emptyCut: PolicyHeadState = { rules: {}, receipts: {}, reservations: {}, intents: {}, changes: {} };
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const decode = (value: unknown): RegistrationHead | undefined => decodeRegistrationHead(bytes(value), space, 1)?.head;

function headOf(extra: Record<string, unknown> = {}): RegistrationHead {
  const head = decode({ ...baseObject, ...extra });
  assert.ok(head, "the fixture head decodes");
  return head;
}
const { documents, nextToken, keep, reservationOf, reservationRow, intentRow, reserve, install, documentOf, openDocuments, recordOf } = policyChangeFixture(space);
const cutHead = (cut: unknown = emptyCut, extra: Record<string, unknown> = {}): RegistrationHead => headOf({ cut, ...extra });

function landed(built: Built): RegistrationHead {
  assert.ok(built.status === "next", `the builder answered ${built.status}`);
  assert.ok(decode(built.head), "a head a builder returns reads back");
  return keep(built);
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
const receiptFor = (rule: AccessRule, requestId: string, revision: string) => ({
  v: 1, caller: aliceEntity, requestId, inputDigest: hex(7, 64), target, ruleId: rule.id, revision, changed: true, affected: 1, at: 1_700_000_000_002,
});
const INPUTS = { token: hex(91), sha256: hex(91, 64) };
type CutInput = Parameters<typeof commitCut>[2];
type EndInput = Parameters<typeof commitMembershipEnd>[2];
type Obligation = CutInput["obligations"][number];

function obligationFor(principal: TestEntity = targetEntity, edit: Partial<Obligation> = {}): Obligation {
  return { principal, lifecycle: lifecycle(1), superseded: [credential(1)], replace: true, readSteps: false, ...edit };
}
function cutRequest(rule: AccessRule, attempt: string, requestId: string, base = "5", caller: TestEntity = aliceEntity, altered: readonly TestEntity[] = [targetEntity]): TestRequest {
  return { changeId: rule.id, attempt, receiptKey: receiptKey(caller, requestId), base, change: { kind: "cut", rule }, altered, reach: [targetEntity], unresolved: [] };
}
function endRequest(endId: string, attempt: string, base = "5", unresolved: readonly TestEntity[] = [], altered: readonly TestEntity[] = [aliceEntity]): TestRequest {
  return { changeId: endId, attempt, receiptKey: endKey(endId), base, change: { kind: "end-membership", person: alice, interval: "interval-1" }, altered, reach: [aliceEntity], unresolved };
}
/** The attempt's whole first part: it reserves its change and installs the intent with its plan. */
const opened = (head: RegistrationHead, request: TestRequest): RegistrationHead => landed(install(landed(reserve(head, request)), request));

function cutCommitInput(rule: AccessRule, attempt: string, base: string, requestId: string, obligations: readonly Obligation[] = [obligationFor()],
  altered: readonly TestEntity[] = [targetEntity], seq = 1): CutInput {
  return { attempt, changeId: rule.id, rule, audit: auditFor(rule, seq), receipt: receiptFor(rule, requestId, nextPolicyRevision(base)), altered, obligations,
    decisions: [], token: nextToken() };
}
function endCommitInput(endId: string, attempt: string, unresolved: readonly TestEntity[] = [], edit: Partial<EndInput> = {}): EndInput {
  return { attempt, changeId: endId, altered: [aliceEntity], obligations: [], decisions: [], unresolved, ...(unresolved.length === 0 ? {} : { inputs: INPUTS }),
    token: nextToken(), at: 1_700_000_000_003, ...edit };
}
function committedCut(): { head: RegistrationHead; rule: AccessRule } {
  const rule = ruleFor(1);
  return { head: landed(commitCut(opened(cutHead(), cutRequest(rule, "attempt-1", "req-1")), documents, cutCommitInput(rule, "attempt-1", "5", "req-1"))), rule };
}
/** Commits one more cut on any head, with one principal's obligation. */
function cutOn(head: RegistrationHead, n: number, obligation: Obligation): RegistrationHead {
  const rule = ruleFor(n), base = revisionOf(head), altered = [{ ...obligation.principal }];
  const open = opened(head, cutRequest(rule, `attempt-${n}`, `req-${n}`, base, aliceEntity, altered));
  return landed(commitCut(open, documents, cutCommitInput(rule, `attempt-${n}`, base, `req-${n}`, [obligation], altered, (head.auditSeq ?? 0) + 1)));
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
    { rules: {}, receipts: {}, reservations: {}, intents: {} }, [], null]) {
    assert.ok(refused({ ...baseObject, cut }), `cut ${JSON.stringify(cut)} is refused`);
  }
  const crowded = Object.fromEntries(Array.from({ length: POLICY_HEAD_CAPS.rules + 1 }, (_, i) => [hex(i + 1), {}]));
  assert.ok(refused({ ...baseObject, cut: { ...emptyCut, rules: crowded } }), "a table past its count is refused whole");
  const start = { changeId: hex(900) }, id = changeKey(start.changeId);
  const entry = { kind: "start", revision: "5", document: { token: hex(1), sha256: hex(1, 64) }, open: true };
  const attempt = { v: 1, changeId: start.changeId, kind: "start", attempt: "start", receiptKey: endKey(start.changeId), base: "5", deadline: ATTEMPT_TIME };
  for (const cut of [{ started: true }, { start: {} }, { start: { ...start, done: false } },
    { start: { ...start, done: true }, changes: { [id]: entry } }, { start, changes: { [id]: { ...entry, open: false } } },
    { reservations: { [reservationKey(start.changeId)]: attempt } }]) assert.ok(refused({ ...baseObject, cut: { ...emptyCut, ...cut } }));
  assert.ok(!refused({ ...baseObject, owners: { [key]: true }, cut: { ...emptyCut, start: { ...start, done: true }, forbidWrite: true } }), "the valid form reads");
}

function keyBuilders() {
  assert.equal(receiptKey(aliceEntity, "req-1"), `cutreq.person.${alice}.req-1`);
  assert.equal(receiptKey({ kind: "agent", id: target }, "r"), `cutreq.agent.${target}.r`);
  assert.equal(intentKey(hex(9)), `cutintent.${hex(9)}`);
  assert.equal(reservationKey(hex(3)), `cutreservation.${hex(3)}`);
  assert.equal(changeKey(hex(6)), `policychange.${hex(6)}`);
  assert.equal(endKey(hex(4)), `memberend.${hex(4)}`);
  assert.equal(ownerKey(alice), JSON.stringify(alice));
  for (const requestId of ["", "a".repeat(65), "a b", "a.b", "a:b"]) assert.throws(() => receiptKey(aliceEntity, requestId), /policy-head/);
  assert.throws(() => receiptKey({ kind: "person", id: "alice" }, "r"), /policy-head/);
  assert.throws(() => intentKey("xyz"), /policy-head/);
  assert.throws(() => reservationKey("A"), /policy-head/);
  assert.throws(() => changeKey(hex(1, 31)), /policy-head/);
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
    { ...good, lifecycles: [] }, { ...good, decisionOnly: [] }, { ...good, waitsFor: [] }, { ...good, reissued: 0 }, { ...good, affected: -1 }];
  for (const receipt of bad) assert.ok(refused(withReceipts({ [key]: receipt })), `${JSON.stringify(receipt).slice(0, 60)} is refused`);
  assert.ok(refused(withReceipts({ [receiptKey(aliceEntity, "other")]: good })), "a key naming another request is refused");
  assert.deepEqual(decode(withReceipts({ [key]: good }))?.cut?.receipts[key], good, "a valid receipt round-trips");
}

function intentRecord() {
  const rule = ruleFor(1), request = cutRequest(rule, "attempt-1", "req-1"), [key, good] = intentRow(request);
  const withIntents = (intents: unknown) => ({ ...baseObject, cut: { ...emptyCut, intents } });
  const [endAt, end] = intentRow(endRequest(hex(5), "attempt-2"));
  const bad: unknown[] = [{ ...good, change: { kind: "grant", rule } }, { ...good, change: { kind: "cut", rule: { ...rule, id: hex(2) } } },
    { ...good, receiptKey: endKey(rule.id) }, { ...good, extra: 1 }, { ...good, deadline: 0 }, { ...good, kind: "end-membership" }, { ...good, plan: { token: hex(1), sha256: hex(1, 63) } }];
  for (const intent of bad) assert.ok(refused(withIntents({ [key]: intent })), `${JSON.stringify(intent).slice(0, 60)} is refused`);
  assert.ok(refused(withIntents({ [endAt]: { ...end, receiptKey: receiptKey(aliceEntity, "r") } })), "an end names an end record key");
  for (const named of ["cutreq.person.u_bad.req-1", "cutreq.agent.ag_bad.req-1", `cutreq.person.${target}.req-1`, `cutreq.agent.${alice}.req-1`, `cutreq.person.${alice}.req-1.x`]) {
    assert.ok(refused(withIntents({ [key]: { ...good, receiptKey: named } })), `the receipt key ${named} is refused by the head parser`);
    assert.throws(() => reserveChange(cutHead(), { ...reservationOf(request), receiptKey: named }, ATTEMPT_TIME), /policy-head/, `the receipt key ${named} is refused by reserveChange`);
  }
  assert.ok(!refused(withIntents({ [key]: good })), "control: a key the builder makes is read");
  assert.equal(status(reserve(cutHead(), request)), "next", "control: reserveChange takes a key the builder makes");
  assert.ok(!refused(withIntents({ [key]: { ...good, receiptKey: receiptKey(targetEntity, "req-1") } })), "control: an agent caller's key is read");
  assert.ok(!refused(withIntents({ [key]: good, [endAt]: end })), "both change kinds are valid");
  for (const field of ["principals", "reach", "unresolved"]) assert.ok(refused(withIntents({ [endAt]: { ...end, [field]: [] } })), `an intent that holds ${field} itself is refused, since its plan names them`);
  const pending = Array.from({ length: 20 }, (_, i) => ({ kind: "agent" as const, id: agentUid(20 + i) }));
  const plan = (edit: Record<string, unknown> = {}) => encodePolicyPlanDocument({ v: 1, space, incarnation: INCARNATION, changeId: hex(6), kind: "end-membership", base: "5",
    altered: [aliceEntity], reach: [aliceEntity], unresolved: pending, ...edit }, nextToken()).document;
  assert.deepEqual(plan().unresolved, pending, "a plan that names twenty unresolved principals reads");
  const invalid: Record<string, unknown>[] = [{ unresolved: [bobEntity, bobEntity] }, { unresolved: [{ kind: "agent", id: "bad" }] }, { unresolved: [aliceEntity] },
    { reach: [aliceEntity, targetEntity], unresolved: [targetEntity] }, { altered: [aliceEntity, bobEntity], unresolved: [bobEntity] }, { extra: 1 }];
  for (const edit of invalid) assert.throws(() => plan(edit), /policy-document/, `the plan form ${JSON.stringify(edit)} is refused`);
  assert.throws(() => plan({ kind: "cut", altered: [targetEntity], reach: [targetEntity], unresolved: [bobEntity] }), /policy-document/, "a cut's plan with unresolved principals is refused");
  assert.deepEqual(plan({ kind: "cut", altered: [targetEntity], reach: [targetEntity], unresolved: [] }).unresolved, [], "control: a cut's plan with none is read");
  const rewritten = cutOf(landed(setStartedMark(headOf(withIntents({ [key]: good, [endAt]: end })), hex(900))));
  assert.equal(JSON.stringify(rewritten.intents[endAt]), JSON.stringify(end), "a builder that rewrites the head leaves the bytes of an end's intent");
  assert.equal(JSON.stringify(rewritten.intents[key]), JSON.stringify(good), "control: the same rewrite leaves the bytes of a cut's intent");
}

function changeRecord() {
  const key = changeKey(hex(1)), good = { kind: "cut", revision: "6", document: { token: hex(1), sha256: hex(1, 64) }, open: true };
  const withChanges = (changes: unknown) => ({ ...baseObject, cut: { ...emptyCut, changes } });
  const bad: unknown[] = [{ ...good, kind: "grant" }, { ...good, open: "yes" }, { ...good, document: { token: hex(1) } }, { ...good, document: { token: hex(1), sha256: "sha256-xyz" } },
    { ...good, revision: "06" }, { ...good, person: alice }, { ...good, later: true }, { ...good, extra: 1 }];
  for (const record of bad) assert.ok(refused(withChanges({ [key]: record })), `${JSON.stringify(record).slice(0, 60)} is refused`);
  assert.ok(refused(withChanges({ [hex(1)]: good })), "a key that is not policychange.<changeId> is refused");
  assert.deepEqual(decode(withChanges({ [key]: good }))?.cut?.changes[key], good, "a valid entry round-trips");
  const row = { id: `${hex(1)}.${hex(3)}.1`, ...obligationFor(), from: "commit", mark: { state: "open" } };
  const stored = (obligation: unknown) => encodePolicyChangeDocument({ v: 1, space, incarnation: INCARNATION, changeId: hex(1), kind: "cut", base: "5", revision: "6",
    at: 1_700_000_000_002, affected: 1, obligations: [obligation], decisions: [], decisionsServed: true, unresolved: [], waits: { records: [], unresolved: [] } }, nextToken()).document.obligations[0];
  const badRows: Record<string, unknown>[] = [{ mark: { state: "later" } }, { replace: "yes" }, { readSteps: "no" }, { superseded: ["sha256-xyz"] }, { principal: { kind: "endpoint", id: target } },
    { lifecycle: "A" }, { id: "1" }, { id: `${hex(1)}.1` }, { id: `${hex(2)}.${hex(3)}.1` }, { from: "elsewhere" }, { mark: { state: "confirmed" } }, { mark: { state: "closed", targetMissed: false, close: hex(2), replacement: "later" } }, { extra: 1 }];
  for (const edit of badRows) assert.throws(() => stored({ ...row, ...edit }), /policy-document/, `an obligation with ${JSON.stringify(edit)} is refused`);
  const marks = [{ state: "open" }, { state: "confirmed", targetMissed: false }, { state: "confirmed", targetMissed: true },
    ...["refused", "allowed", "made"].map(replacement => ({ state: "closed", targetMissed: false, close: hex(2), replacement }))];
  for (const mark of marks) assert.deepEqual(stored({ ...row, mark }), { ...row, mark }, `an obligation marked ${JSON.stringify(mark)} reads`);
}

function endRecordCell() {
  const id = hex(5), key = changeKey(id), entry = { kind: "end-membership", revision: "6", document: { token: hex(1), sha256: hex(1, 64) }, open: true, person: alice };
  const withChanges = (changes: unknown) => ({ ...baseObject, cut: { ...emptyCut, changes } });
  const { person: _person, ...nameless } = entry;
  for (const record of [nameless, { ...entry, person: "alice" }, { ...entry, person: target }, { ...entry, later: false }, { ...entry, swept: true }, { ...entry, extra: 1 }]) {
    assert.ok(refused(withChanges({ [key]: record })), `${JSON.stringify(record).slice(0, 60)} is refused`);
  }
  assert.deepEqual(decode(withChanges({ [key]: entry }))?.cut?.changes[key], entry, "a valid end entry round-trips");
  assert.deepEqual(decode(withChanges({ [key]: { ...entry, later: true } }))?.cut?.changes[key]?.later, true);
  const good = { v: 1, space, incarnation: INCARNATION, changeId: id, kind: "end-membership", base: "5", revision: "6", at: 1_700_000_000_003, affected: 1,
    obligations: [], decisions: [], decisionsServed: true, unresolved: [], keys: [{ person: alice, open: false, swept: false }] };
  const stored = (edit: Record<string, unknown> = {}) => encodePolicyChangeDocument({ ...good, ...edit }, nextToken()).document;
  for (const edit of [{ revision: "5" }, { base: "7" }, { keys: [{ person: alice, open: true, swept: true }] }, { keys: [{ person: "alice", open: false, swept: false }] }, { extra: 1 }]) {
    assert.throws(() => stored(edit), /policy-document/, `an end with ${JSON.stringify(edit)} is refused`);
  }
  assert.deepEqual(stored(), good, "a valid end document round-trips");
  const swept = { keys: [{ person: alice, open: false, swept: true }] };
  assert.deepEqual(stored(swept), { ...good, ...swept });
  const pending = Array.from({ length: 20 }, (_, i) => ({ kind: "agent" as const, id: agentUid(20 + i) }));
  const accepted = { ...good, unresolved: pending, inputs: INPUTS };
  assert.deepEqual(stored(accepted), accepted, "twenty unresolved principals and the locator of their inputs read");
  const invalid: Record<string, unknown>[] = [
    { inputs: INPUTS },
    { unresolved: [bobEntity, bobEntity], inputs: INPUTS },
    { unresolved: [{ kind: "agent", id: "bad" }], inputs: INPUTS },
    { unresolved: [aliceEntity], inputs: INPUTS },
    { unresolved: [bobEntity] },
    { unresolved: [bobEntity], inputs: { token: hex(91), sha256: hex(1, 63) } },
    { unresolved: [bobEntity], inputs: INPUTS, decisions: [{ principal: bobEntity, from: "commit" }] },
    { unresolved: [bobEntity], inputs: INPUTS, obligations: [{ id: `${id}.${hex(3)}.1`, ...obligationFor(bobEntity), from: "commit", mark: { state: "open" } }] },
    { decisions: [{ principal: bobEntity, from: "commit" }, { principal: bobEntity, from: "resolution" }] },
  ];
  for (const edit of invalid) assert.throws(() => stored(edit), /policy-document/, `end form ${JSON.stringify(edit)} is refused`);
  const different = { unresolved: [bobEntity], inputs: INPUTS, decisions: [{ principal: targetEntity, from: "commit" }], decisionsServed: false };
  assert.deepEqual(stored(different), { ...good, ...different }, "different unresolved and decision-only principals read together");
  const later = { ...entry, open: false, later: true }, rewritten = cutOf(landed(setStartedMark(headOf(withChanges({ [key]: entry, [changeKey(hex(6))]: later })), hex(900))));
  assert.equal(JSON.stringify(rewritten.changes[key]), JSON.stringify(entry), "a builder that rewrites the head leaves the bytes of an end's entry");
  assert.equal(JSON.stringify(rewritten.changes[changeKey(hex(6))]), JSON.stringify(later), "control: the same rewrite keeps the later mark of the entry that has it");
}

function intentStep() {
  const rule = ruleFor(1), request = cutRequest(rule, "attempt-1", "req-1");
  const reserved = landed(reserve(cutHead(), request));
  assert.deepEqual([Object.keys(cutOf(reserved).reservations), Object.keys(cutOf(reserved).intents)], [[reservationKey(rule.id)], []], "a reservation is stored before any intent");
  assert.equal(status(reserve(reserved, request)), "unchanged", "an exact repeat of the attempt's reservation leaves the head as it is");
  const first = landed(install(reserved, request));
  assert.deepEqual([Object.keys(cutOf(first).reservations), Object.keys(cutOf(first).intents)], [[], [intentKey(rule.id)]], "the intent takes the reservation's place in one head");
  assert.equal(revisionOf(first), "5", "opening an intent raises no revision");
  const stored = cutOf(first).intents[intentKey(rule.id)]?.plan;
  assert.ok(stored, "the intent names its plan");
  assert.equal(status(installIntent(first, documents, { changeId: rule.id, attempt: "attempt-1", change: request.change, plan: stored })), "unchanged", "an exact repeat of the attempt's stored intent leaves the head as it is");
  const wider = cutRequest(rule, "attempt-1", "req-1", "5", aliceEntity, [targetEntity, bobEntity]), changed = landed(install(first, wider));
  assert.notDeepEqual(cutOf(changed).intents[intentKey(rule.id)]?.plan, stored, "another plan from the same attempt replaces the stored one");
  const reopened = landed(install(landed(setOwner(first, alice)), cutRequest(rule, "attempt-1", "req-1", "6")));
  assert.equal(cutOf(reopened).intents[intentKey(rule.id)]?.base, "6", "the reopen at the new revision replaces the stored intent");
  assert.equal(revisionOf(reopened), "6", "the reopen leaves the revision at 6");
  assert.equal(status(reserve(first, cutRequest(ruleFor(2), "attempt-2", "req-1"))), "replay", "another attempt at the receipt key goes to replay");
  assert.equal(status(reserve(cutHead(), cutRequest(rule, "attempt-1", "req-1", "4"))), "restart", "a moved revision restarts");
  const { head: done, rule: done1 } = committedCut();
  assert.equal(status(reserve(done, cutRequest(ruleFor(2), "attempt-3", "req-1", "6"))), "replay", "a stored receipt goes to replay");
  assert.equal(done1.id, hex(1));
}

function cutCommit() {
  const rule = ruleFor(1), open = opened(cutHead(), cutRequest(rule, "attempt-1", "req-1"));
  const input = cutCommitInput(rule, "attempt-1", "5", "req-1");
  const done = landed(commitCut(open, documents, input)), state = cutOf(done);
  assert.equal(revisionOf(done), "6", "the commit raises the revision once");
  assert.equal(done.auditSeq, 1, "the audit sequence advances by one");
  assert.deepEqual(Object.keys(state.rules), [rule.id]);
  assert.deepEqual(Object.keys(state.receipts), [receiptKey(aliceEntity, "req-1")]);
  assert.deepEqual(state.intents, {}, "the intent is removed");
  assert.deepEqual(Object.keys(state.changes), [changeKey(rule.id)]);
  assert.deepEqual(documentOf(done, rule.id).obligations.map(row => [row.lifecycle, row.from, row.mark.state]), [[lifecycle(1), "commit", "open"]], "the change's document holds the open obligation");
  assert.equal(status(commitCut(landed(setOwner(open, alice)), documents, input)), "restart", "a moved revision restarts");
  assert.equal(status(commitCut(cutHead(), documents, input)), "no-commit", "a missing intent commits nothing");
  assert.equal(status(commitCut(landed(reserve(cutHead(), cutRequest(rule, "attempt-1", "req-1"))), documents, input)), "no-commit", "a reservation alone commits nothing");
  assert.equal(status(commitCut(open, documents, { ...input, attempt: "attempt-2" })), "no-commit", "another attempt's intent commits nothing");
  assert.throws(() => commitCut(open, documents, { ...input, receipt: receiptFor(rule, "req-1", "9") }), /policy-head/);
  assert.throws(() => commitCut(open, documents, { ...input, audit: auditFor(rule, 5) }), /policy-head/);
  const [key, intent] = intentRow(cutRequest(rule, "attempt-1", "req-1", "6"));
  const again = cutHead({ ...state, intents: { [key]: intent } }, { policy: { v: 1, revision: "6", assignments: [] } });
  assert.equal(status(commitCut(again, documents, cutCommitInput(rule, "attempt-1", "6", "req-1"))), "no-commit", "a stored receipt commits nothing");
}

function membershipEnd() {
  const id = hex(5), open = opened(cutHead(), endRequest(id, "attempt-1")), input = endCommitInput(id, "attempt-1");
  const done = landed(commitMembershipEnd(open, documents, input));
  assert.equal(done.members[JSON.stringify(alice)], null, "the person's membership ends");
  assert.equal(done.members[JSON.stringify(bob)], "interval-2", "no other member changes");
  assert.deepEqual(Object.keys(cutOf(done).changes), [changeKey(id)]);
  assert.equal(cutOf(done).changes[changeKey(id)]?.person, alice, "the entry names the person of the intent");
  assert.equal(revisionOf(done), "6");
  assert.equal(documentOf(done, id).revision, "6", "the document commits at the raised revision");
  assert.deepEqual(cutOf(done).intents, {});
  assert.equal(status(commitMembershipEnd(done, documents, input)), "no-commit", "a second end from the same attempt finds no intent and commits nothing");
  assert.equal(status(commitMembershipEnd(open, documents, { ...input, attempt: "attempt-2" })), "no-commit", "another attempt's intent ends nobody");
}

function unresolvedMembershipEnd() {
  const id = hex(5), unresolved = [bobEntity], open = opened(cutHead(), endRequest(id, "attempt-1", "5", unresolved));
  const input = endCommitInput(id, "attempt-1", unresolved);
  const done = landed(commitMembershipEnd(open, documents, input)), stored = documentOf(done, id);
  assert.deepEqual(stored.unresolved, unresolved, "the committed end keeps the unresolved principal");
  assert.deepEqual(stored.inputs, INPUTS, "the committed end keeps the locator of the comparison inputs");
  assert.deepEqual(stored.obligations, [], "an unresolved principal opens no obligation");
  assert.deepEqual(cutOf(done).intents, {}, "the intent is removed in the same head");
  assert.equal(revisionOf(done), "6", "the commit raises the revision once");
  assert.equal(status(commitMembershipEnd(open, documents, endCommitInput(id, "attempt-1"))), "replan", "a principal missing from the end is not committed");
  const plainOpen = opened(cutHead(), endRequest(id, "attempt-1"));
  assert.equal(status(commitMembershipEnd(plainOpen, documents, input)), "replan", "a principal missing from the plan is not committed");
  assert.throws(() => commitMembershipEnd(open, documents, { ...input, obligations: [obligationFor(bobEntity)] }), /policy-/, "an obligation of the unresolved principal is refused");
  const altered = [aliceEntity, targetEntity], both = opened(cutHead(), endRequest(id, "attempt-1", "5", unresolved, altered));
  const accepted = landed(commitMembershipEnd(both, documents, { ...input, altered, obligations: [obligationFor()] }));
  assert.deepEqual(documentOf(accepted, id).obligations.map(row => row.principal), [targetEntity], "an obligation of another principal is accepted");
}

function unresolvedHead(endId = hex(5), unresolved: readonly TestEntity[] = [bobEntity], start = cutHead()): RegistrationHead {
  const open = opened(start, endRequest(endId, "attempt-1", revisionOf(start), unresolved));
  return landed(commitMembershipEnd(open, documents, endCommitInput(endId, "attempt-1", unresolved)));
}

const resultFor = (principal: TestEntity, ...obligations: Obligation[]): EndResult => ({ principal, kind: "obligations", obligations });
const resolved = (head: RegistrationHead, endId: string, ...results: EndResult[]): Built => extendEnd(head, documents, { changeId: endId, token: nextToken(), results });

function resolutionJoinsNewer() {
  const id = hex(5), uid = lifecycle(1), pending = unresolvedHead(id), incoming = obligationFor(bobEntity);
  const withOpen = cutOn(landed(setOwner(pending, alice)), 8, obligationFor(bobEntity, { superseded: [credential(8)], replace: false, readSteps: true }));
  const before = recordOf(withOpen, uid), finished = completeRun(before);
  assert.deepEqual([before.target, before.enforced], ["8", "7"], "control: the open record works toward 8 and is confirmed at 7");
  const joinedHead = landed(resolved(withOpen, id, resultFor(bobEntity, incoming))), record = recordOf(joinedHead, uid), document = documentOf(joinedHead, id);
  assert.equal(record.target, "8", "a later stored target stays later");
  assert.equal(record.enforced, "5", "the joined confirmation is below the end revision even when the stored record was confirmed at 7");
  assert.deepEqual(record.ids, [...before.ids, ...document.obligations.map(row => row.id)].sort(), "both obligations are retained");
  assert.deepEqual(record.principal, bobEntity, "the record keeps its one principal");
  assert.deepEqual(record.superseded, [credential(1), credential(8)], "both superseded credential ids are retained");
  assert.equal(record.readSteps, true, "the read steps stay once either obligation needs them");
  assert.equal(record.replace, false, "a replacement stays only while both allow it");
  const next = startRun(finished, record);
  assert.deepEqual([next.step, next.ackAt], ["revoke", null], "the joined run starts again at revoke with no acknowledgement");
  assert.deepEqual(document.unresolved, [], "the resolved name leaves the end");
  assert.deepEqual(document.obligations.map(row => [row.lifecycle, row.from]), [[uid, "resolution"]], "the result adds its lifecycle once to the end");
  const equal = recordIn([changeWith(5, "6", { ...incoming, superseded: [credential(7)], replace: false, mark: { state: "confirmed", targetMissed: false } }), changeWith(7, "6", incoming)], uid);
  assert.deepEqual([equal.target, equal.enforced, equal.replace], ["6", "5", false], "an equal target with a new superseded id is confirmed below 6 again and does not restore the replacement");
  assert.deepEqual(equal.superseded, [credential(1), credential(7)]);
  const earlier = landed(setOwner(cutOn(cutHead(emptyCut, { policy: { v: 1, revision: "3", assignments: [] } }), 7, obligationFor(bobEntity, { superseded: [credential(7)] })), alice));
  const raised = recordOf(landed(resolved(unresolvedHead(id, [bobEntity], earlier), id, resultFor(bobEntity, incoming))), uid);
  assert.deepEqual([raised.target, raised.enforced, raised.ids.length], ["6", "3", 2], "an earlier stored target rises to the end revision and keeps its lower confirmation");
  const control = recordOf(landed(resolved(pending, id, resultFor(bobEntity, incoming))), uid);
  assert.deepEqual([control.target, control.enforced, control.ids.length, control.superseded, control.replace], ["6", "5", 1, [credential(1)], true], "with no open record the result opens one at the end revision");
}

function otherResolutionResults() {
  const firstId = hex(5), secondId = hex(6), principal = bobEntity;
  const decision = landed(resolved(unresolvedHead(firstId), firstId, { principal, kind: "decision" })), decided = documentOf(decision, firstId);
  assert.deepEqual(decided.decisions, [{ principal, from: "resolution" }], "a decision-only result is recorded");
  assert.equal(decided.decisionsServed, false, "a decision that was just added is not served yet");
  assert.equal(decided.inputs, undefined, "the last resolved name removes inputs");
  assert.deepEqual(decided.unresolved, [], "the last resolved name leaves the list empty");
  const unchanged = landed(resolved(unresolvedHead(firstId), firstId, { principal, kind: "unchanged" }));
  assert.deepEqual(documentOf(unchanged, firstId).decisions, [], "unchanged or widened adds no decision or obligation");
  assert.deepEqual(documentOf(unchanged, firstId).obligations, []);
  const two = unresolvedHead(firstId, [principal, targetEntity]), oneLeft = documentOf(landed(resolved(two, firstId, { principal, kind: "unchanged" })), firstId);
  assert.deepEqual(oneLeft.unresolved, [targetEntity], "one of two unresolved names remains");
  assert.deepEqual(oneLeft.inputs, INPUTS, "inputs remain until the last name is resolved");
  assert.equal(status(resolved(unchanged, firstId, { principal, kind: "unchanged" })), "no-commit", "a second resolution changes nothing");
  assert.equal(status(resolved(unresolvedHead(firstId), secondId, { principal, kind: "unchanged" })), "no-commit", "an absent end changes nothing");
  assert.equal(status(resolved(unresolvedHead(firstId), firstId, { principal: targetEntity, kind: "unchanged" })), "no-commit", "a principal the end does not name changes nothing");
  assert.equal(status(resolved(two, firstId, { principal, kind: "unchanged" }, { principal: aliceEntity, kind: "unchanged" })), "no-commit", "one name the end does not hold makes the whole batch nothing");
  const before = unresolvedHead(firstId);
  const bad: Obligation[][] = [
    [obligationFor(targetEntity)],
    [obligationFor(bobEntity), obligationFor(targetEntity, { lifecycle: lifecycle(2) })],
    [],
    [obligationFor(bobEntity, { lifecycle: "A" })],
    [obligationFor(bobEntity, { superseded: ["sha256-xyz"] })],
    [obligationFor(bobEntity, { superseded: [credential(1), credential(1)] })],
  ];
  for (const obligations of bad) assert.throws(() => resolved(before, firstId, resultFor(principal, ...obligations)), /policy-/, `the result ${JSON.stringify(obligations).slice(0, 80)} is refused`);
  assert.deepEqual(documentOf(before, firstId).unresolved, [principal], "the input head still names the principal after a refusal");
  const nine = Array.from({ length: 9 }, (_, i) => ({ kind: "agent" as const, id: agentUid(30 + i) }));
  const many = landed(resolved(unresolvedHead(firstId, nine), firstId, ...nine.map((name): EndResult => ({ principal: name, kind: "decision" }))));
  assert.deepEqual(documentOf(many, firstId).decisions.map(row => row.principal), nine, "nine results land in one write");
  assert.equal(revisionOf(decision), "6", "resolution raises no policy revision");
  assert.deepEqual(decision.members, unresolvedHead(firstId).members, "resolution changes no membership");
}

function staleIntent() {
  const rule = ruleFor(1), id = hex(5);
  const open = opened(opened(cutHead({ ...emptyCut, start: completedMark }), cutRequest(rule, "attempt-1", "req-1")), endRequest(id, "attempt-2"));
  for (const [label, raised] of [["an owner added", landed(setOwner(open, alice))], ["the forbid marker", landed(setForbidMarker(open))]] as const) {
    assert.equal(revisionOf(raised), "6", `${label} raises the revision and keeps both intents`);
    assert.deepEqual(Object.keys(cutOf(raised).intents).sort(), [intentKey(id), intentKey(rule.id)].sort());
    assert.equal(status(commitCut(raised, documents, cutCommitInput(rule, "attempt-1", "6", "req-1"))), "restart", `a cut opened at 5 restarts after ${label}`);
    assert.equal(status(commitMembershipEnd(raised, documents, endCommitInput(id, "attempt-2"))), "restart", `a membership end opened at 5 restarts after ${label}`);
    const reopenedCut = landed(install(raised, cutRequest(rule, "attempt-1", "req-1", "6")));
    assert.equal(revisionOf(landed(commitCut(reopenedCut, documents, cutCommitInput(rule, "attempt-1", "6", "req-1")))), "7", `control: the cut reopened at 6 commits after ${label}`);
    const reopenedEnd = landed(install(raised, endRequest(id, "attempt-2", "6")));
    assert.equal(revisionOf(landed(commitMembershipEnd(reopenedEnd, documents, endCommitInput(id, "attempt-2")))), "7", `control: the end reopened at 6 commits after ${label}`);
  }
}

function identityBinding() {
  const rule = ruleFor(1), request = cutRequest(rule, "attempt-1", "req-1"), open = opened(cutHead(), request);
  const input = cutCommitInput(rule, "attempt-1", "5", "req-1"), bobRule = ruleFor(1, "work.pay", bob);
  assert.equal(revisionOf(landed(commitCut(open, documents, input))), "6", "control: the intent, receipt, rule author and audit writer all name Alice");
  const forged: [string, CutInput, RegistrationHead][] = [
    ["the audit writer", { ...input, audit: { ...auditFor(rule, 1), writer: bobEntity } }, open],
    ["the receipt caller", { ...input, receipt: { ...receiptFor(rule, "req-1", "6"), caller: bobEntity } }, open],
    ["the rule author", { ...input, rule: bobRule, audit: auditFor(bobRule, 1) }, open],
    ["the intent caller", input, opened(cutHead(), cutRequest(rule, "attempt-1", "req-1", "5", bobEntity))],
  ];
  for (const [label, forgedInput, head] of forged) assert.throws(() => commitCut(head, documents, forgedInput), /one identity/, `${label} set to Bob is refused`);
}

function baseBeforeBody() {
  const rule = ruleFor(1), id = hex(5);
  const open = opened(opened(cutHead({ ...emptyCut, start: completedMark }), cutRequest(rule, "attempt-1", "req-1")), endRequest(id, "attempt-2"));
  const raised = landed(setForbidMarker(open)), input = cutCommitInput(rule, "attempt-1", "5", "req-1"), badEnd = endCommitInput(id, "attempt-2", [], { at: 0 });
  assert.equal(status(commitCut(raised, documents, { ...input, receipt: { extra: 1 } })), "restart", "a malformed receipt at a moved base restarts without a throw");
  assert.equal(status(commitCut(raised, documents, { ...input, rule: null, audit: null })), "restart", "a malformed rule and audit at a moved base restart without a throw");
  assert.equal(status(commitMembershipEnd(raised, documents, badEnd)), "restart", "a malformed end at a moved base restarts without a throw");
  const reopenedCut = landed(install(raised, cutRequest(rule, "attempt-1", "req-1", "6")));
  assert.throws(() => commitCut(reopenedCut, documents, { ...cutCommitInput(rule, "attempt-1", "6", "req-1"), receipt: { extra: 1 } }), /policy-head/, "control: the same receipt at the current base is read and refused");
  const reopenedEnd = landed(install(raised, endRequest(id, "attempt-2", "6")));
  assert.throws(() => commitMembershipEnd(reopenedEnd, documents, badEnd), /policy-/, "control: the same end at the current base is read and refused");
}

function oneIntentPerKey() {
  const rule = ruleFor(1), other = ruleFor(2), request = cutRequest(rule, "attempt-1", "req-1"), first = opened(cutHead(), request);
  assert.equal(status(reserve(first, cutRequest(other, "attempt-1", "req-1"))), "no-commit", "the same attempt under a second change id at one receipt key commits nothing");
  assert.equal(status(reserve(first, cutRequest(other, "attempt-2", "req-1"))), "replay", "another attempt at the receipt key goes to replay");
  const two = (second: string) => cutRequest(other, "attempt-1", second), tables = (cut: Record<string, unknown>) => ({ ...baseObject, cut: { ...emptyCut, ...cut } });
  const intents = (second: string) => tables({ intents: Object.fromEntries([intentRow(request), intentRow(two(second))]) });
  const reservations = (second: string) => tables({ reservations: Object.fromEntries([reservationRow(request), reservationRow(two(second))]) });
  const across = (second: string) => tables({ intents: Object.fromEntries([intentRow(request)]), reservations: Object.fromEntries([reservationRow(two(second))]) });
  for (const [label, both] of [["two intents", intents], ["two reservations", reservations], ["a reservation and an intent", across]] as const) {
    assert.ok(refused(both("req-1")), `the head parser refuses ${label} at one receipt key`);
    assert.ok(!refused(both("req-2")), `control: ${label} at two receipt keys are read`);
  }
  assert.equal(status(install(first, cutRequest(rule, "attempt-1", "req-1", "5", aliceEntity, [targetEntity, bobEntity]))), "next", "control: the same attempt reopening the same change id replaces it");
}

function settlementSteps() {
  const uid = lifecycle(1), { head, rule } = committedCut(), record = recordOf(head, uid), run = completeRun(record);
  const settled = (on: RegistrationHead, ...runs: Parameters<typeof settle>[2]["runs"]): Built => settle(on, documents, { token: nextToken(), runs });
  const markOf = (on: RegistrationHead, changeId: string) => documentOf(on, changeId).obligations[0]?.mark.state;
  const closed = landed(settled(head, run));
  assert.deepEqual([markOf(closed, rule.id), openRecord(openDocuments(closed), uid)], ["closed", undefined], "the run that names the record's exact ids closes it");
  const joined = cutOn(head, 2, obligationFor(targetEntity, { superseded: [credential(2)] })), late = landed(settled(joined, run));
  assert.deepEqual([markOf(late, rule.id), markOf(late, hex(2))], ["confirmed", "open"], "a run from before a later cut confirms its own ids only");
  assert.deepEqual(recordOf(late, uid).ids, recordOf(joined, uid).ids, "and the record stays open with every id");
  assert.equal(status(settled(closed, run)), "restart", "an absent record writes nothing");
  assert.equal(status(settled(head, { ...run, lifecycle: lifecycle(2) })), "restart", "a run of a lifecycle with no record writes nothing");
  const begun = startRun(undefined, record), moved = advanceRun(begun, begun, record, { step: "evict", ackAt: 1_700_000_000_500, missed: [] });
  assert.ok(moved.status === "next");
  assert.deepEqual(moved.run, { ...begun, step: "evict", ackAt: 1_700_000_000_500 }, "progress changes the step and the acknowledgement and nothing else");
  assert.equal(status(settled(head, moved.run)), "restart", "a run that is not complete settles nothing");
  assert.equal(status(settled(head, { ...run, ids: [`${hex(99)}.${hex(3)}.1`] })), "restart", "a run that names an id the lifecycle does not hold settles nothing");
}

/** One change with one obligation, for a record that no order of builders can reach. */
function changeWith(n: number, revision: string, row: Obligation & { mark?: unknown }): PolicyChangeDocument {
  const id = hex(n), { mark, ...obligation } = row;
  return encodePolicyChangeDocument({ v: 1, space, incarnation: INCARNATION, changeId: id, kind: "cut", base: String(BigInt(revision) - 1n), revision, at: 1_700_000_000_002, affected: 1,
    obligations: [{ ...obligation, id: `${id}.${hex(3)}.1`, from: "commit", mark: mark ?? { state: "open" } }], decisions: [], decisionsServed: true, unresolved: [],
    waits: { records: [], unresolved: [] } }, nextToken()).document;
}

function coalescing() {
  const uid = lifecycle(1), first = obligationFor(), open = cutOn(cutHead(), 1, first), before = recordOf(open, uid), run = completeRun(before);
  const incoming = { superseded: [credential(2)], readSteps: true, replace: false }, merged = recordOf(cutOn(landed(setOwner(open, alice)), 2, obligationFor(targetEntity, incoming)), uid);
  assert.deepEqual(merged.ids, [...before.ids, ...merged.ids.filter(id => !before.ids.includes(id))].sort(), "the earlier ids stay");
  assert.equal(merged.ids.length, 2);
  assert.deepEqual(merged.principal, targetEntity);
  assert.deepEqual(merged.superseded, [credential(1), credential(2)]);
  assert.equal(merged.target, "8");
  assert.equal(merged.enforced, "5", "the record is confirmed below its earliest open change");
  assert.equal(merged.readSteps, true, "the read steps are needed once either change needs them");
  assert.equal(merged.replace, false, "a replacement holds only while both allow it");
  const again = startRun(run, merged);
  assert.equal(again.step, "revoke", "the run starts again at its first step");
  assert.equal(again.ackAt, null);
  assert.equal(again.readSteps, true, "the new run takes the record's read steps");
  const both = recordOf(cutOn(landed(setOwner(open, alice)), 3, obligationFor(targetEntity, { superseded: [credential(3)] })), uid);
  assert.equal(both.replace, true);
  assert.equal(both.readSteps, false);
  assert.deepEqual(startRun(run, before), run, "a repeat with the same ids changes nothing");
  const held = changeWith(1, "6", first), heldRecord = recordIn([held], uid), heldRun = completeRun(heldRecord);
  const additions: [string, Obligation, (record: OpenPolicyRecord) => boolean][] = [
    ["a new superseded credential", obligationFor(targetEntity, { superseded: [credential(2)] }), record => record.superseded.join() === [credential(1), credential(2)].join()],
    ["a read narrowing", obligationFor(targetEntity, { readSteps: true }), record => record.readSteps],
    ["a replacement that is refused", obligationFor(targetEntity, { replace: false }), record => !record.replace],
    ["an obligation that adds no flag and no credential", obligationFor(), record => record.replace && !record.readSteps && record.superseded.join() === credential(1)],
  ];
  for (const [label, obligation, carried] of additions) {
    const record = recordIn([held, changeWith(2, "6", obligation)], uid);
    assert.ok(carried(record), `${label} is carried`);
    const next = startRun(heldRun, record);
    assert.deepEqual([next.step, next.ackAt, record.target, record.enforced, next.ids], ["revoke", null, "6", "5", [`${hex(1)}.${hex(3)}.1`, `${hex(2)}.${hex(3)}.1`]], `${label} at an equal target restarts at revoke`);
  }
  assert.deepEqual(startRun(heldRun, heldRecord), heldRun, "control: a record that gained nothing keeps its run");
  const bare = recordIn([changeWith(1, "6", obligationFor(targetEntity, { replace: false })), changeWith(2, "6", first)], uid);
  assert.equal(bare.replace, false, "control: a later change that allows a replacement does not restore one that was refused");
  const older = recordIn([changeWith(1, "8", first), changeWith(2, "6", obligationFor(targetEntity, { superseded: [credential(2)] }))], uid);
  assert.deepEqual([older.target, older.enforced], ["8", "5"], "a change of an older revision never lowers the target, and lowers the confirmation");
  const fourth = ruleFor(4), base = revisionOf(open), other = opened(open, cutRequest(fourth, "attempt-4", "req-4", base, aliceEntity, [bobEntity]));
  const joinedAs = (edit: Partial<Obligation>): Built => commitCut(other, documents, cutCommitInput(fourth, "attempt-4", base, "req-4", [obligationFor(bobEntity, edit)], [bobEntity], 2));
  assert.deepEqual(joinedAs({}), { status: "unreadable", changeId: hex(1) }, "an open record never takes another principal");
  assert.equal(status(joinedAs({ lifecycle: lifecycle(2) })), "next", "control: the same change on another lifecycle lands");
  assert.deepEqual([recordOf(open, uid).ids.length, recordOf(open, uid).target], [1, "6"], "with no earlier record a change opens its own");
}

const completedMark = { changeId: "f".repeat(32), done: true } as const;

function revisionRules() {
  const request = cutRequest(ruleFor(1), "attempt-1", "req-1"), { head: cut } = committedCut();
  const rows: [string, Built, string][] = [
    ["a reservation", reserve(cutHead(), request), "5"], ["an intent", install(landed(reserve(cutHead(), request)), request), "5"], ["the started mark", setStartedMark(cutHead(), hex(900)), "5"],
    ["a settlement", settle(cut, documents, { token: nextToken(), runs: [completeRun(recordOf(cut, lifecycle(1)))] }), "6"],
    ["an end's result", resolved(unresolvedHead(), hex(5), { principal: bobEntity, kind: "unchanged" }), "6"],
    ["an end's swept mark", extendEnd(unresolvedHead(), documents, { changeId: hex(5), token: nextToken(), keys: [{ person: alice, swept: true }] }, new Map()), "6"],
    ["the forbid marker", setForbidMarker(cutHead({ ...emptyCut, start: completedMark })), "6"], ["an owner added", setOwner(cutHead(), alice), "6"],
    ["an owner removed", clearOwner(landed(setOwner(cutHead(), alice)), alice), "7"],
    ["a cut", commitCut(opened(cutHead(), request), documents, cutCommitInput(ruleFor(1), "attempt-1", "5", "req-1")), "6"],
  ];
  for (const [label, built, revision] of rows) assert.equal(revisionOf(landed(built)), revision, `${label} leaves the policy revision at ${revision}`);
}

function widestRows() {
  const widestSource = fullHead(MAX_CHANNEL_LENGTH), projected = widestPolicyHead(widestSource), caps = POLICY_HEAD_CAPS;
  const widest = cutOf(projected), bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const exact = wideRule(1, MAX_CHANNEL_LENGTH), maker = (n: number) => n.toString(16).padStart(2, "0");
  const tags = Array.from({ length: 16 }, (_, n) => `${"a".repeat(64)}:${"b".repeat(62)}${maker(n)}`);
  const endpoint = ["a".repeat(64), alice] as const;
  const forms: AccessRule[] = [exact, { ...exact, which: { kind: "channel", pattern: `${"a".repeat(MAX_CHANNEL_LENGTH - 2)}.>` } },
    { ...exact, which: { kind: "channel", tags } },
    { ...exact, action: { call: Array.from({ length: 16 }, (_, n) => `${"a".repeat(30)}${maker(n)}`), endpoint, instanceId: "a".repeat(32) }, which: { kind: "endpoint", tags } }];
  for (const rule of forms) {
    const stored = cutHead({ ...emptyCut, rules: { [rule.id]: wideEntry(rule) }, intents: {
      [intentKey(rule.id)]: { ...wideCut(MAX_CHANNEL_LENGTH).intents[intentKey(hex(101))], changeId: rule.id, change: { kind: "cut", rule } },
    } });
    const state = cutOf(stored);
    assert.ok(bytesOf(state.rules[rule.id]) <= bytesOf(Object.values(widest.rules)[0]));
    assert.ok(bytesOf(Object.values(state.intents)[0]) <= bytesOf(Object.values(widest.intents)[0]));
  }
  const exactCut = cutOf(widestSource);
  for (const table of ["rules", "receipts", "reservations", "intents", "changes"] as const) {
    assert.equal(Object.keys(widest[table]).length, table === "changes" ? caps.cuts + 8 : table === "intents" ? caps.intents + 2 : caps[table]);
    assert.ok(bytesOf(exactCut[table]) <= bytesOf(widest[table]), `${table} bounds its maximum legal cut rows`);
  }
  const end = endRequest(hex(111), "a".repeat(64), WIDE), base = cutHead({ ...emptyCut, start: { changeId: hex(900) } }, { policy: { v: 1, revision: WIDE, assignments: [] } });
  const [reservationAt, reserved] = reservationRow(end), [intentAt, intended] = intentRow(end);
  const reservation = cutOf(cutHead({ ...emptyCut, reservations: { [reservationAt]: { ...reserved, deadline: MAX } } })).reservations[reservationAt];
  const intent = cutOf(cutHead({ ...emptyCut, intents: { [intentAt]: { ...intended, deadline: MAX } } })).intents[intentAt];
  const projection = cutOf(widestPolicyHead(base));
  const widestEnd = Object.entries(projection.intents).find(([, row]) => row.kind === "end-membership" && row.person === alice); assert.ok(widestEnd);
  assert.ok(bytesOf({ [reservationAt]: reservation }) <= bytesOf(Object.fromEntries([widestEnd])));
  assert.equal(bytesOf({ [intentAt]: intent }), bytesOf(Object.fromEntries([widestEnd])), "control: the longest legal end intent is exactly the projected row size");
  const [entryKey, entry] = Object.entries(projection.changes).find(([, row]) => row.kind === "end-membership")!;
  assert.deepEqual(cutHead({ ...emptyCut, changes: { [entryKey]: entry } }).cut?.changes[entryKey], entry);
  const unmarked = headOf();
  assert.equal(widestPolicyHead(unmarked), unmarked, "control: before the mark no room is charged");
  assert.ok(sizeOfHead(widestSource) <= sizeOfHead(projected));
}

const sizeOfHead = (head: RegistrationHead): number => Buffer.byteLength(JSON.stringify(head));

function markerFields() {
  const started = landed(setStartedMark(cutHead(), completedMark.changeId));
  assert.deepEqual(cutOf(started).start, { changeId: completedMark.changeId });
  assert.equal(cutOf(started).forbidWrite, undefined, "the started mark is set before the marker");
  assert.deepEqual(setStartedMark(started, hex(901)), { status: "started", changeId: completedMark.changeId });
  assert.equal(status(setForbidMarker(started)), "no-commit");
  const marked = landed(setForbidMarker(cutHead({ ...cutOf(started), start: completedMark })));
  assert.deepEqual([cutOf(marked).start, cutOf(marked).forbidWrite], [completedMark, true]);
  assert.equal(status(setForbidMarker(marked)), "unchanged");
  const open = opened(marked, cutRequest(ruleFor(1), "attempt-1", "req-1", "6"));
  assert.deepEqual([cutOf(open).start, cutOf(open).forbidWrite], [completedMark, true], "no later builder clears either field");
  assert.equal(status(setForbidMarker(cutHead())), "no-commit", "the marker requires a completed start");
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
  assert.ok(!control({ ...previous, fence: 1, cut: { ...emptyCut, start: { changeId: hex(900) } } }), "a control transition that changes cut is refused");
  assert.ok(!external({ ...previous, owners: {} }), "an outside record that changes owners is refused");
  assert.ok(!external({ ...previous, cut: { ...emptyCut, forbidWrite: true } }), "an outside record that changes cut is refused");
}

function genesis() {
  const accepts = (head: RegistrationHead) => Boolean(applyLogEvent(new Map(), undefined, head, { kind: "genesis", epoch: 1 }, 1, "id", undefined, ""));
  const audit = { created: "2000-01-01T00:00:00.000000000Z", last: 0, digest: "0".repeat(64) };
  assert.ok(accepts(headOf({ audit })), "control: a genesis without the fields is accepted");
  assert.ok(!accepts(headOf({ audit, owners: { [ownerKey(alice)]: true } })), "a genesis carrying owners is refused");
  assert.ok(!accepts(headOf({ audit, cut: emptyCut })), "a genesis carrying cut is refused");
  assert.ok(!accepts(headOf({ audit, owners: {}, cut: emptyCut })), "a genesis carrying both is refused");
  assert.ok(!accepts(headOf()), "a genesis without its archive's first position is refused");
  assert.ok(!accepts(headOf({ audit: { ...audit, last: 1 } })), "a genesis whose archive already holds a record is refused");
}

function dormancy() {
  const dir = fileURLToPath(new URL("../src/", import.meta.url));
  const files = readdirSync(dir).filter(name => name.endsWith(".ts") && name !== "channel-tag-policy-head.ts");
  const text = new Map(files.map((name): [string, string] => [name, readFileSync(dir + name, "utf8")]));
  const mentions = files.filter(name => text.get(name)!.includes("policy-head")).sort();
  assert.deepEqual(mentions, ["access-rule-policy.ts", "channel-tag-log-broker.ts", "channel-tag-log-records.ts", "channel-tag-save-records.ts", "channel-tag-store.ts", "cut-agent-authority.ts", "cut-fence-reads.ts", "cut-standing.ts", "local-policy-socket.ts", "policy-head-room.ts", "policy-head-write.ts"], "control: the known importers are found");
  const names = (file: string) => [...text.get(file)!.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/channel-tag-policy-head\.js"/g)]
    .flatMap(found => found[1]!.split(",").map(item => item.trim().replace(/^type\s+/, ""))).sort();
  assert.deepEqual(names("channel-tag-store.ts"), ["PolicyHeadState", "policyFieldsReadable"]);
  assert.deepEqual(names("channel-tag-save-records.ts"), ["nextPolicyRevision"]);
  assert.deepEqual(names("access-rule-policy.ts"), ["Built", "MAX_REVISION_DIGITS", "commitPersonReadForbid", "personReadForbidden", "policyOf", "removePersonReadForbid"]);
  assert.deepEqual(names("cut-agent-authority.ts"), ["PolicyHeadState", "nextPolicyRevision", "ownerKey", "policyFieldsReadable", "policyOf", "receiptKey"]);
  assert.deepEqual(names("cut-fence-reads.ts"), ["PolicyHeadState", "ownerKey"]);
  assert.deepEqual(names("cut-standing.ts"), ["PolicyChangeEntry", "changeKey"]);
  const importers = (module: string) => files.filter(name => text.get(name)!.includes(`"./${module}.js"`)).sort();
  assert.deepEqual(importers("policy-lifecycle-run"), ["cut-standing.ts", "policy-store-broker.ts"], "of the files under src only the standing, builders and run store read a run");
  assert.deepEqual(importers("policy-head-write"), ["access-rule-policy.ts"]);
  assert.deepEqual(importers("policy-store-broker"), ["local-policy-service.ts", "policy-head-write.ts"]);
  assert.deepEqual(importers("cut-standing"), [], "no file under src imports the standing of a cut");
  for (const word of ["policy-head", "channel-tag", "tag-store"]) assert.ok(!text.get("service.ts")!.includes(word), `service.ts names no ${word} module`);
  const readers = files.filter(name => /\bhead\.(owners|cut)\b/.test(text.get(name)!)).sort();
  assert.deepEqual(readers, ["cut-agent-authority.ts", "cut-agent-request.ts", "cut-fence-reads.ts", "cut-standing.ts", "local-policy-service.ts", "policy-head-room.ts"]);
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
  console.log(`POLICY-HEAD-CENSUS auth/src: ${files.length + 1} TypeScript files; implementations, packages, extensions and bin shipped sources: ${shipped.length} TypeScript files`);
  const relative = (path: string) => path.slice(repo.length + 1);
  const rulePolicyModule = /["'][^"']*access-rule-policy\.js["']/;
  assert.deepEqual(shipped.filter(path => rulePolicyModule.test(readFileSync(path, "utf8"))).map(relative).sort(),
    ["implementations/auth/src/local-policy-service.ts", "implementations/auth/src/local-policy-socket.ts"]);
  const commandModule = /["'][^"']*local-policy-command\.js["']/;
  assert.deepEqual(shipped.filter(path => commandModule.test(readFileSync(path, "utf8"))).map(relative), [], "no runtime entry registers the local command");
  const localServiceModule = /["'][^"']*local-policy-service\.js["']/;
  assert.deepEqual(shipped.filter(path => localServiceModule.test(readFileSync(path, "utf8"))).map(relative), ["implementations/auth/src/service-host.ts"]);
  assert.match(text.get("service-host.ts")!, /async function openLocalPolicy\([^\n]*\) \{\n +if \(o\.localPolicy !== undefined\) \{(?:(?!\n  \})[\s\S])*?await import\("\.\/local-policy-service\.js"\);(?:(?!\n  \})[\s\S])*?return await startLocalPolicyService\(/,
    "the host loads and starts the private service only with an explicit placement");
  assert.equal(text.get("service-host.ts")!.match(/\bimport\("\.\/local-policy-service\.js"\)/g)?.length, 1);
  assert.ok(!/^import\s+(?!type\b)[^\n]*from\s+"\.\/local-policy-service\.js"/m.test(text.get("service-host.ts")!));
  assert.deepEqual(files.filter(name => text.get(name)!.includes('"@cotal-ai/seat"')), [], "auth does not load the native Unix adapter");
  const definitions = new Set([
    "implementations/auth/src/channel-tag-policy.ts",
    "implementations/auth/src/channel-tag-store.ts",
  ]);
  const opener = /\b(?:openChannelTagPolicyStore|openChannelTagEntryStore|provisionChannelTagPolicyStore)\s*\(/;
  assert.deepEqual(shipped.filter(path => !definitions.has(relative(path)) && opener.test(readFileSync(path, "utf8"))).map(relative), [],
    "before shipped source can start tag-policy enablement, renewal of an interactive root must apply the membership check and the issuance fence, including rollback and overlap with an older binary");
  assert.deepEqual(shipped.filter(path => /from\s*["'][^"']*cut-fence-reads\.js["']/.test(readFileSync(path, "utf8"))).map(relative), [],
    "before shipped source can start tag-policy enablement, renewal of an interactive root must apply the membership check and the issuance fence, including rollback and overlap with an older binary");
  const policyEntry = /\b(?:provisionPolicyStores|openPolicyStores|writePolicyHead)\s*\(/;
  const policyDefinitions = new Set(["implementations/auth/src/access-rule-policy.ts", "implementations/auth/src/local-policy-service.ts",
    "implementations/auth/src/policy-store-broker.ts", "implementations/auth/src/policy-head-write.ts"]);
  assert.deepEqual(shipped.filter(path => !policyDefinitions.has(relative(path)) && policyEntry.test(readFileSync(path, "utf8"))).map(relative), [],
    "policy store entry points have no calls outside the dormant modules");
  const builderImport = /\bimport\s*\{[^}]*\b(?:dropAttempt|setStartedMark|commitStart|closeKey|admitMember|readActiveRoots|readObligationOwners)\b[^}]*\}/;
  assert.deepEqual(shipped.filter(path => builderImport.test(readFileSync(path, "utf8"))).map(relative), []);
  const builderCall = /\b(?:setStartedMark|commitStart|closeKey|admitMember|readActiveRoots|readObligationOwners)\s*\(/;
  const builders = new Set(["implementations/auth/src/channel-tag-policy-head.ts", "implementations/auth/src/policy-root-reading.ts"]);
  assert.deepEqual(shipped.filter(path => !builders.has(relative(path)) && builderCall.test(readFileSync(path, "utf8"))).map(relative), []);
  assert.deepEqual(shipped.filter(path => /\bimport\s*\{[^}]*\bwidestPolicyHead\b[^}]*\}/.test(readFileSync(path, "utf8"))).map(relative),
    ["implementations/auth/src/channel-tag-log-broker.ts"]);
  const renewal = readFileSync(`${repo}/implementations/auth/src/root-renewal.ts`, "utf8");
  assert.ok(renewal.includes("this stock build has no production path to start tag-policy enablement")
    && renewal.includes("tag-policy census") && renewal.includes("auth smoke tree"), "root renewal names the stock enablement limit and this census");
}

const MAX = Number.MAX_SAFE_INTEGER, WIDE = "9".repeat(20), widest = { kind: "agent", id: agentUid(1) } as const;
const wideLocator = (n: number) => ({ token: hex(n), sha256: hex(n, 64) });
const wideRequest = (n: number) => `${"r".repeat(62)}${String(n).padStart(2, "0")}`;
const channelOf = (length: number) => `${"a".repeat(length - 2)}.b`;

function wideRule(n: number, nameLength: number): AccessRule {
  return { ...ruleFor(n, channelOf(nameLength)), same: ["a", "b", "c", "d"].map(c => c.repeat(64)), author: { kind: "agent", agentUid: widest.id }, createdAt: MAX };
}

const wideEntry = (rule: AccessRule) => ({ rule, audit: { v: 1, seq: MAX, op: "write", writer: widest, at: MAX, before: null, after: rule } });

const wideReceipt = (n: number, revision = WIDE) => ({ v: 1, caller: widest, requestId: wideRequest(n), inputDigest: hex(7, 64), target, ruleId: hex(n), revision,
  changed: false, affected: MAX, at: MAX });

function wideCut(nameLength: number) {
  const caps = POLICY_HEAD_CAPS, count = (n: number) => Array.from({ length: n }, (_, i) => i + 1), each = <T>(n: number, make: (n: number) => [string, T]) => Object.fromEntries(count(n).map(make));
  const attempt = "a".repeat(64), reservation = (id: string, n: number) => ({ v: 1, changeId: id, attempt, kind: "cut", receiptKey: receiptKey(widest, wideRequest(n)), base: WIDE, deadline: MAX });
  const intents = each(caps.intents, n => { const rule = wideRule(100 + n, nameLength);
    return [intentKey(rule.id), { ...reservation(rule.id, 20 + n), change: { kind: "cut", rule }, plan: wideLocator(n) }]; });
  return {
    rules: each(caps.rules, n => { const rule = wideRule(n, nameLength); return [rule.id, wideEntry(rule)]; }),
    receipts: each(caps.receipts, n => [receiptKey(widest, wideRequest(n)), wideReceipt(n)]),
    reservations: each(caps.reservations, n => [reservationKey(hex(200 + n)), reservation(hex(200 + n), 40 + n)]),
    intents,
    changes: each(caps.cuts, n => [changeKey(hex(n)), { kind: "cut", revision: WIDE, document: wideLocator(n), open: false }]),
    forbidWrite: true, start: completedMark,
  };
}

function fullHead(nameLength: number): RegistrationHead {
  const owners = Object.fromEntries(Array.from({ length: POLICY_HEAD_CAPS.owners }, (_, i) => [ownerKey(personKey(i + 1)), true]));
  return headOf({ policy: { v: 1, revision: WIDE, assignments: [] }, owners, cut: wideCut(nameLength) });
}

function sizeBound() {
  const limits = { subject: "$KV.cotal_tag_operations_tagspace.entry.v1", maxMessageSize: 262_144, maxPayload: 1_048_576 }, caps = POLICY_HEAD_CAPS;
  const size = (head: RegistrationHead) => Buffer.byteLength(JSON.stringify(head));
  const wide = fullHead(MAX_CHANNEL_LENGTH), empty = size(headOf()), narrow = size(fullHead(256));
  const widestSize = size(widestPolicyHead(wide));
  const fits = (n: number) => tagRecordFits(limits, n, 300);
  console.log(`HEAD-SIZE empty=${empty} full-caps-256-char-names=${narrow} projected=${widestSize} limit=${limits.maxMessageSize}`);
  assert.ok(fits(empty), "control: the empty head fits");
  const state = cutOf(wide);
  assert.deepEqual([state.rules, state.receipts, state.reservations, state.intents, state.changes, wide.owners].map(table => Object.keys(table ?? {}).length),
    [caps.rules, caps.receipts, caps.reservations, caps.intents, caps.cuts, caps.owners], "every table of the head under test holds its full cut count");
  assert.deepEqual([caps.rules, caps.receipts, caps.reservations, caps.intents, caps.cuts, caps.owners], [8, 8, 8, 8, 64, 16]);
  const copies = JSON.stringify(wide).split(channelOf(4096)).length - 1;
  assert.equal(copies, 2 * caps.rules + caps.intents, "every rule holds its 4096-character channel in the rule and in the audit entry, and every intent holds one more");
  assert.ok(widestSize > narrow && narrow > empty);
  assert.ok(fits(widestSize), "the head at every count cap with 4096-character channels fits one record");
  const headroom = 100_000;
  assert.ok(limits.maxMessageSize - widestSize >= headroom, `the cut fields leave at least ${headroom} bytes of the record to the rest of the head`);
  const extraRule = wideRule(caps.rules + 1, 4096);
  assert.ok(refused({ ...baseObject, cut: { ...wideCut(4096), rules: { ...wideCut(4096).rules, [extraRule.id]: wideEntry(extraRule) } } }), "one rule past the count is refused");
  assert.ok(refused({ ...baseObject, cut: { ...wideCut(4096), rules: { [hex(1)]: wideEntry(wideRule(1, 4097)) } } }), "a 4097-character channel is refused");
  const crowded = wideCut(4096), past = { ...crowded.changes, [changeKey(hex(caps.cuts + 1))]: crowded.changes[changeKey(hex(1))] };
  assert.ok(refused({ ...baseObject, cut: { ...crowded, changes: past } }), "one cut entry past the count is refused");
  const extraReservation = cutRequest(ruleFor(300), "attempt-1", "req-1"), extraIntent = cutRequest(ruleFor(301), "attempt-1", "req-2");
  assert.ok(refused({ ...baseObject, cut: { ...crowded, reservations: { ...crowded.reservations, ...Object.fromEntries([reservationRow(extraReservation)]) } } }), "one reservation past the count is refused");
  assert.ok(refused({ ...baseObject, cut: { ...crowded, intents: { ...crowded.intents, ...Object.fromEntries([intentRow(extraIntent)]) } } }), "one intent past the count is refused");
  const withReceipt = (revision: string) => ({ ...baseObject, cut: { ...wideCut(4096), receipts: { [receiptKey(widest, wideRequest(1))]: wideReceipt(1, revision) } } });
  assert.ok(!refused(withReceipt("9".repeat(20))), "control: a 20-digit revision in a record is read");
  assert.ok(refused(withReceipt("9".repeat(21))), "a 21-digit revision in a record is refused");
}

function personForbidTableBound() {
  const caps = POLICY_HEAD_CAPS, count = caps.personReadForbids;
  assert.equal(count, 8);
  const cut = wideCut(MAX_CHANNEL_LENGTH);
  const entryOf = (n: number) => {
    const rule = { v: 1, id: hex(300 + n), who: { kind: "person", id: personKey(n) }, action: "read",
      which: { kind: "channel", id: channelOf(MAX_CHANNEL_LENGTH) }, effect: "may-not", createdAt: MAX };
    const audit = { v: 1, seq: 2 * n - 1, op: "write", writer: "local operator", at: MAX, before: null, after: rule };
    const removal = { v: 1, seq: 2 * n, op: "remove", writer: "local operator", at: MAX, before: rule, after: null };
    return [rule.id, { rule, audit, removal }] as const;
  };
  const personReadForbids = Object.fromEntries(Array.from({ length: count }, (_, n) => entryOf(n + 1)));
  const full = { ...fullHead(MAX_CHANNEL_LENGTH), auditSeq: 2 * count, cut: { ...cut, personReadForbids } };
  assert.ok(!refused(full), "the two full tables decode together");
  const copies = JSON.stringify(full).split(channelOf(MAX_CHANNEL_LENGTH)).length - 1;
  assert.equal(copies, 2 * caps.rules + caps.intents + 3 * count, "each removed person forbid holds its channel in the rule and both audit entries");
  const limits = { subject: "$KV.cotal_tag_operations_tagspace.entry.v1", maxMessageSize: 262_144, maxPayload: 1_048_576 };
  assert.ok(tagRecordFits(limits, bytes(full).byteLength, 300), "this actual head fits one record");
  const [id, entry] = entryOf(count + 1);
  assert.ok(refused({ ...full, cut: { ...full.cut, personReadForbids: { ...personReadForbids, [id]: entry } } }), "one person forbid past its own count is refused");
}

function revisionBound() {
  const rule = ruleFor(1), id = hex(5), edge = `1${"0".repeat(19)}`, over = `1${"0".repeat(20)}`, bound = /policy-head: .*at most 20 digits/;
  const at = (revision: string, intents: Record<string, unknown> = {}) => cutHead({ ...emptyCut, intents }, { policy: { v: 1, revision, assignments: [] } });
  const request = cutRequest(rule, "attempt-1", "req-1", edge), end = endRequest(id, "attempt-2", edge);
  const cutIntents = Object.fromEntries([intentRow(request)]), endIntents = Object.fromEntries([intentRow(end)]);
  const input = cutCommitInput(rule, "attempt-1", edge, "req-1"), endInput = endCommitInput(id, "attempt-2");
  assert.equal(status(reserve(at(edge), request)), "next", "control: reserveChange at 20 digits");
  assert.equal(status(install(landed(reserve(at(edge), request)), request)), "next", "control: installIntent at 20 digits");
  assert.equal(revisionOf(landed(commitCut(at(edge, cutIntents), documents, input))), nextPolicyRevision(edge), "control: commitCut at 20 digits");
  assert.equal(revisionOf(landed(commitMembershipEnd(at(edge, endIntents), documents, endInput))), nextPolicyRevision(edge), "control: commitMembershipEnd at 20 digits");
  assert.throws(() => reserve(at(over), request), bound, "reserveChange at 21 digits");
  assert.throws(() => install(at(over, cutIntents), request), bound, "installIntent at 21 digits");
  assert.throws(() => commitCut(at(over, cutIntents), documents, input), bound, "commitCut at 21 digits");
  assert.throws(() => commitMembershipEnd(at(over, endIntents), documents, endInput), bound, "commitMembershipEnd at 21 digits");
  assert.throws(() => reserveChange(at(edge), { ...reservationOf(request), base: over }, ATTEMPT_TIME), bound, "a 21-digit base is refused");
  const last = "9".repeat(20);
  assert.throws(() => setOwner(at(last), alice), bound, "an append that would raise the revision to 21 digits is refused");
  assert.throws(() => setForbidMarker(cutHead({ ...emptyCut, start: completedMark }, { policy: { v: 1, revision: last, assignments: [] } })),
    bound, "a marker that would raise the revision to 21 digits is refused");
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
  ["G1 a change entry and its obligations are closed", changeRecord],
  ["G1 an end record is closed", endRecordCell],
  ["An intent is stored once per attempt, after its reservation: an exact repeat leaves the head unchanged and a changed plan replaces it", intentStep],
  ["A cut commits its rule, audit entry, receipt and change at one revision", cutCommit],
  ["A membership end commits at one revision", membershipEnd],
  ["A membership end commits with an unresolved principal and no obligation of it", unresolvedMembershipEnd],
  ["A resolution joins an existing newer target", resolutionJoinsNewer],
  ["A resolution's other results", otherResolutionResults],
  ["A commit refuses an intent opened at an earlier revision", staleIntent],
  ["A cut commit refuses a caller, receipt, rule author or audit writer that is not one identity", identityBinding],
  ["A moved base restarts both commits before their bodies are read", baseBeforeBody],
  ["A receipt key holds one intent", oneIntentPerKey],
  ["A run settles the ids it names, and only a complete run settles any", settlementSteps],
  ["The open record of a lifecycle joins every unclosed obligation and restarts the run; with nothing new the run goes on", coalescing],
  ["Which appends raise the policy revision", revisionRules],
  ["G11 the started mark and the forbid marker are set, never cleared", markerFields],
  ["G2 owners is a sibling field keyed like members", ownersField],
  ["G2 a head with owners gives the same answers, rows and credential bytes as one without", ownersAreInert],
  ["G1 the log refuses a transition that changes owners or cut", logTransitions],
  ["G1 a genesis head carrying owners or cut is refused", genesis],
  ["No shipped module imports the builders or the fence reads, and only the fence reads, the cut request checks, the cut authority and the standing read the new fields", dormancy],
  ["The head at every count cap with 4096-character channels fits one record, and one step past a bound is refused", sizeBound],
  ["The person forbid table decodes at its own count cap beside all cuts and refuses one more", personForbidTableBound],
  ["The widest parsed cut and end rows fit the started-head projection", widestRows],
  ["Cut records and builders refuse a policy revision of more than 20 digits", revisionBound],
  ["The one revision helper raises known pairs, beyond 2^53, and refuses a malformed revision", revisionHelper],
] as const) await cell(name, run);

const total = suite.passed() + suite.failed();
if (total !== 32) suite.check(`cell count: ran ${total}, expected 32`, false);
suite.finish();
