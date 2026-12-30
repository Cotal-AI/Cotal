// The dormant reads of the issuance fence and of pending links: the membership test, the open-intent and
// enforcement lookup, and the pending-link arms. No broker and no store: every cell builds a head, a link
// journal or an identity record directly, and each cell asserts its refusal beside the allowed read.
import assert from "node:assert/strict";
import type { AgentChainEntry, AgentChainRecord, AgentIdentityRecord } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { AccessRule } from "../src/access-evaluator.js";
import type { LinkJournal, LinkPlan } from "../src/agent-link-rows.js";
import { decodeRegistrationHead, type RegistrationHead } from "../src/channel-tag-store.js";
import {
  changeKey, commitMembershipEnd, endKey, extendEnd, intentKey, ownerKey, receiptKey, setStartedMark, type Built, type EndResult,
} from "../src/channel-tag-policy-head.js";
import { classifyPendingLink, issuanceFenceRead, membershipBeforeBranch } from "../src/cut-fence-reads.js";
import { encodePolicyChangeDocument, type PolicyDocumentBytes, type PolicyEntity } from "../src/policy-change-document.js";
import { INCARNATION, policyChangeFixture, type TestRequest } from "./_policy-change-fixture.js";

type MembershipProfile = Parameters<typeof membershipBeforeBranch>[1];
type FenceSubject = Parameters<typeof issuanceFenceRead>[2];
type FenceRead = ReturnType<typeof issuanceFenceRead>;
type PendingLinkRead = ReturnType<typeof classifyPendingLink>;
type CommittedLink = Parameters<typeof classifyPendingLink>[0]["committed"];

const suite = createSuite();
const space = "fencespace";
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function token(prefix: string, n: number): string {
  let body = "", rest = n + 1000;
  do { body = ALPHABET[rest % 32] + body; rest = Math.floor(rest / 32); } while (rest > 0);
  return prefix + body.padStart(26, "a");
}
const personKey = (n: number): string => token("u_", n);
const agentUid = (n: number): string => token("ag_", n);
const hex = (n: number, width = 32): string => n.toString(16).padStart(width, "0");
const lifecycle = (n: number): string => `lc${n}`.padEnd(26, "x");

const M = personKey(1), N = personKey(2), P = personKey(3), Q = personKey(4), ALICE = personKey(5);
const D = agentUid(1), T = agentUid(2), B = agentUid(3), A = agentUid(4), U = agentUid(5), X = agentUid(6);
const X2 = agentUid(7), X4 = agentUid(8), X5 = agentUid(9), OTHER = agentUid(10);
const agentEntry = (id: string): AgentChainEntry => ({ kind: "agent", id });
const personEntry = (id: string): AgentChainEntry => ({ kind: "person", id });
const chainOfD: AgentChainEntry[] = [agentEntry(T), agentEntry(B), agentEntry(A), personEntry(M)];

const bare = { v: 1, space, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: 5, agents: {}, registrations: {}, fence: 0, policyVersion: 1, incarnation: "incarnation" };
const policy = { v: 1, revision: "5", assignments: [] };
const emptyCut = { reservations: {}, intents: {}, changes: {} };
const { documents, nextToken, keep, intentRow, reserve, install } = policyChangeFixture(space);
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

function decoded(value: unknown): RegistrationHead {
  const snapshot = decodeRegistrationHead(bytes(value), space, 1);
  if (snapshot === undefined) throw new Error("the fixture head does not decode");
  return snapshot.head;
}

const interval = (person: string, value: string | null): [string, string | null] => [ownerKey(person), value];
const membersOf = (...entries: [string, string | null][]): Record<string, string | null> => Object.fromEntries(entries);
const cutOf = (extra: Record<string, unknown> = {}) => ({ ...emptyCut, ...extra });
const headOf = (members: Record<string, string | null>, cut?: unknown): RegistrationHead =>
  decoded({ ...bare, policy, members, ...(cut === undefined ? {} : { cut }) });
const headWithoutRevision = (members: Record<string, string | null>, cut: unknown): RegistrationHead => decoded({ ...bare, members, cut });

const activeMembers = membersOf(interval(M, "interval-m"), interval(N, "interval-n"), interval(P, "interval-p"), interval(Q, "interval-q"));
const endedN = membersOf(interval(M, "interval-m"), interval(N, null), interval(P, "interval-p"), interval(Q, "interval-q"));
const readmittedN = membersOf(interval(M, "interval-m"), interval(N, "interval-n2"), interval(P, "interval-p"), interval(Q, "interval-q"));
const endedP = membersOf(interval(M, "interval-m"), interval(N, "interval-n"), interval(P, null), interval(Q, "interval-q"));

function ruleFor(n: number): AccessRule {
  return { v: 1, id: hex(n), who: { kind: "agent", id: T }, action: "read", which: { kind: "channel", id: "work.pay" }, effect: "may-not",
    author: { kind: "person", id: ALICE }, authorOwner: ALICE, reach: "owner", spaceOwnerTags: false, createdAt: 1_700_000_000_000 };
}
const aliceEntity = { kind: "person", id: ALICE } as const;
const agentRef = (id: string) => ({ kind: "agent" as const, id });
const personRef = (id: string) => ({ kind: "person" as const, id });

function openCut(n: number, reach: PolicyEntity[], base = "5"): [string, unknown] {
  const rule = ruleFor(n);
  return intentRow({ changeId: rule.id, attempt: `attempt-${n}`, receiptKey: receiptKey(aliceEntity, `req-${n}`), base, change: { kind: "cut", rule }, altered: [], reach, unresolved: [] });
}
function endRequest(n: number, person: string, reach: PolicyEntity[], unresolved: PolicyEntity[] = [], base = "5"): TestRequest {
  return { changeId: hex(n), attempt: `attempt-${n}`, receiptKey: endKey(hex(n)), base, change: { kind: "end-membership", person }, altered: [], reach, unresolved };
}
const openEnd = (...request: Parameters<typeof endRequest>): [string, unknown] => intentRow(endRequest(...request));
const tableOf = (...pairs: [string, unknown][]): Record<string, unknown> => Object.fromEntries(pairs);

/** The entry of a committed change whose document leaves one obligation open: the principal's enforcement record on that lifecycle. */
function openRecord(n: number, principal: PolicyEntity): [string, unknown] {
  const id = hex(n), encoded = encodePolicyChangeDocument({ v: 1, space, incarnation: INCARNATION, changeId: id, kind: "cut", base: "5", revision: "6", at: 1_700_000_000_002, affected: 1,
    obligations: [{ id: `${id}.${hex(3)}.1`, principal, lifecycle: lifecycle(n), superseded: [`sha256-${hex(n, 64)}`], replace: true, readSteps: false, from: "commit", mark: { state: "open" } }],
    decisions: [], decisionsServed: true, unresolved: [], waits: { records: [], unresolved: [] } }, nextToken());
  documents[encoded.name] = encoded.bytes;
  return [changeKey(id), { kind: "cut", revision: "6", document: encoded.locator, open: true }];
}

const pins = { rootId: "root1", identityRevision: 1, headRevision: 1, gateRevision: 1, rootRevision: 1 };
type PlanOptions = { agent: string; owner: string; lifecycle: number; actor?: string; linkSeq?: number; startChain?: AgentChainEntry[] };

function planOf(o: PlanOptions): LinkPlan {
  const linkSeq = o.linkSeq ?? 1;
  return {
    space, agentUid: o.agent, operationId: `operation-${o.lifecycle}`, owner: o.owner, actor: o.actor ?? `alias${o.lifecycle}`, lifecycleUid: lifecycle(o.lifecycle),
    authorization: { principalRef: "principal", requestDigest: hex(1, 64), proofDigest: hex(2, 64), kind: "owner" },
    custody: { incarnation: "incarnation", custodianId: "custodian", managerInstance: "manager", originalDelegation: { kind: "independent" } },
    expectedIdentityRevision: linkSeq === 1 ? 0 : 7, linkSeq, ...(o.startChain === undefined ? {} : { startChain: o.startChain }),
  };
}
const bound = (plan: LinkPlan): LinkJournal => ({ ...plan, v: 1, stage: "bound", bindingRevision: 3 });
const reserved = (plan: LinkPlan): LinkJournal => ({ ...plan, v: 1, stage: "reserved" });
const prepared = (plan: LinkPlan): LinkJournal => ({ ...plan, v: 1, stage: "release-prepared", bindingRevision: 3, pins });

type RecordOptions = { agent: string; owner: string; linkSeq: number; lifecycle: number; actor?: string; state?: "active" | "revoked"; linkedAt?: number };
function recordOf(o: RecordOptions): AgentIdentityRecord {
  const base = {
    v: 1 as const, agentUid: o.agent, owner: o.owner, linkSeq: o.linkSeq, createdAt: 1000,
    current: { lifecycleUid: lifecycle(o.lifecycle), actor: o.actor ?? `alias${o.lifecycle}`, linkedAt: o.linkedAt ?? 1000, via: "owner" as const },
  };
  return o.state === "revoked" ? { ...base, state: "revoked", revokedAt: 2000 } : { ...base, state: "active" };
}
const chainRecord = (agent: string, startChain: AgentChainEntry[]): AgentChainRecord => ({ v: 1, agentUid: agent, startChain });

const member = (head: RegistrationHead, profile: MembershipProfile): string => {
  const read = membershipBeforeBranch(head, profile);
  return read.answer === "refused" ? read.why : read.answer;
};
const fenceRead = (head: RegistrationHead, subject: FenceSubject, held: PolicyDocumentBytes = documents): FenceRead =>
  issuanceFenceRead({ head, position: { incarnation: INCARNATION, sequence: 7 } }, held, subject);
const fence = (head: RegistrationHead, subject: FenceSubject, held: PolicyDocumentBytes = documents): string => {
  const read = fenceRead(head, subject, held);
  return read.answer === "fenced" ? `fenced:${read.why}` : read.answer;
};
const pending = (input: { journal: LinkJournal; committed?: CommittedLink; record?: AgentIdentityRecord }): string => {
  const read: PendingLinkRead = classifyPendingLink({ journal: input.journal, committed: input.committed, record: input.record });
  return read.answer === "pending" ? `pending:${read.arm}` : `not-pending:${read.why}`;
};
function fencedRead(head: RegistrationHead, subject: FenceSubject): Extract<FenceRead, { answer: "fenced" }> {
  const read = fenceRead(head, subject);
  if (read.answer !== "fenced") throw new Error(`expected a fenced answer, got ${read.answer}`);
  return read;
}
function landed(built: Built): RegistrationHead {
  if (built.status !== "next") throw new Error(`expected a next head, got ${built.status}`);
  return decoded(keep(built));
}
const openedOn = (head: RegistrationHead, request: TestRequest): RegistrationHead => landed(install(landed(reserve(head, request)), request));
/** A committed end of one person's membership that leaves these names unresolved. */
function endedOn(head: RegistrationHead, n: number, person: string, names: PolicyEntity[], base: string): RegistrationHead {
  const opened = openedOn(head, endRequest(n, person, [], names, base));
  return landed(commitMembershipEnd(opened, documents, { attempt: `attempt-${n}`, changeId: hex(n), altered: [], obligations: [], decisions: [], unresolved: names,
    ...(names.length === 0 ? {} : { inputs: { token: hex(n), sha256: hex(n, 64) } }), token: nextToken(), at: 1_700_000_000_003 }));
}
const unresolvedEnd = (n: number, ...names: PolicyEntity[]): RegistrationHead => endedOn(headOf(activeMembers, cutOf()), n, N, names, "5");
const resolvedOn = (head: RegistrationHead, endId: string, result: EndResult): RegistrationHead => landed(extendEnd(head, documents, { changeId: endId, token: nextToken(), results: [result] }));
const unchangedResult = (principal: PolicyEntity): EndResult => ({ principal, kind: "unchanged" });
const narrowedResult = (principal: PolicyEntity): EndResult => ({ principal, kind: "obligations",
  obligations: [{ principal, lifecycle: lifecycle(90), superseded: [`sha256-${hex(90, 64)}`], replace: false, readSteps: true }] });
function byReach(head: RegistrationHead, subject: FenceSubject): Extract<FenceRead, { answer: "unfenced-by-reach" }> {
  const read = fenceRead(head, subject);
  if (read.answer !== "unfenced-by-reach") throw new Error(`expected unfenced-by-reach, got ${read.answer}`);
  return read;
}

type Ck = { eq(label: string, actual: unknown, expected: unknown): void; ok(label: string, condition: boolean): void };
async function cell(name: string, body: (ck: Ck) => void): Promise<void> {
  let checked = 0;
  const ck: Ck = {
    eq(label, actual, expected) { checked++; assert.deepStrictEqual(actual, expected, label); },
    ok(label, condition) { checked++; assert.ok(condition, label); },
  };
  try {
    body(ck);
    suite.check(`${name}: ${checked} assertions`, true);
  } catch (error) {
    suite.check(`${name}: failed after ${checked} assertions: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, false);
  }
}

const started = { start: { changeId: hex(900) } }, forbid = { forbidWrite: true };
const sessionOf = (owner: string): MembershipProfile => ({ kind: "chat-session", row: { owner } });
const personOf = (person: string): MembershipProfile => ({ kind: "person", person });
const firstLinkOf = (owner: string): MembershipProfile => ({ kind: "pending-first-link", journal: { owner } });
const recordedAgent = (owner: string): MembershipProfile => ({ kind: "agent", record: { owner } });

function gateCell(ck: Ck) {
  const gated = [["started only", headOf(endedN, cutOf(started))], ["forbidWrite only", headOf(endedN, cutOf(forbid))], ["both marks", headOf(endedN, cutOf({ ...started, ...forbid }))]] as const;
  for (const [label, head] of gated) {
    ck.eq(`${label}: an ended member is refused, so a person away cannot mint a root`, member(head, personOf(N)), "ended");
    ck.eq(`${label}: an active member is admitted`, member(head, personOf(M)), "admitted");
  }
  for (const [label, head] of [["a cut with neither mark", headOf(endedN, cutOf())], ["no cut field", headOf(endedN)]] as const) {
    ck.eq(`${label}: no membership is read for an ended member`, member(head, personOf(N)), "not-applicable");
    ck.eq(`${label}: no membership is read for an active member`, member(head, personOf(M)), "not-applicable");
  }
}

function reasonsCell(ck: Ck) {
  const head = headOf(membersOf(interval(M, "interval-m"), interval(N, null), interval(P, "")), cutOf(started));
  const refusals = [
    ["an ended membership", personOf(N), "ended"], ["a key with no recorded membership", personOf(Q), "unrecorded"],
    ["an upper-case key, which is never lowered", personOf(M.toUpperCase()), "malformed-key"], ["a padded key, which is never trimmed", personOf(` ${M}`), "malformed-key"],
    ["an empty interval, which names no active membership", personOf(P), "unusable-record"],
  ] as const;
  const reasons = new Set<string>();
  for (const [label, profile, why] of refusals) {
    const read = membershipBeforeBranch(head, profile);
    ck.eq(`${label} is refused with its own reason`, read.answer === "refused" ? read.why : read.answer, why);
    if (read.answer === "refused") reasons.add(read.reason);
  }
  ck.eq("the four refusal kinds carry four different reasons", reasons.size, 4);
  ck.eq("control: an active member is admitted", member(head, personOf(M)), "admitted");
  ck.eq("control: the ended member is admitted once readmitted", member(headOf(readmittedN, cutOf(started)), personOf(N)), "admitted");
}

function agentProfilesCell(ck: Ck) {
  const head = headOf(endedN, cutOf(started));
  ck.eq("an agent with no identity record is judged on its journal owner: an ended owner is refused", member(head, firstLinkOf(N)), "ended");
  ck.eq("control: the same agent under a member owner is admitted", member(head, firstLinkOf(M)), "admitted");
  ck.eq("an agent with an identity record is judged on the record's owner: an ended owner is refused", member(head, recordedAgent(N)), "ended");
  ck.eq("control: a member owner on the record is admitted", member(head, recordedAgent(M)), "admitted");
  ck.eq("a journal owner outside the person grammar is refused, never sanitized", member(head, firstLinkOf(N.toUpperCase())), "malformed-key");
}

function cell78(ck: Ck) {
  ck.eq("cell 78: P's membership ended, so P's exchange is refused", member(headOf(endedP, cutOf(started)), personOf(P)), "ended");
  ck.eq("cell 78: P readmitted under the same key is admitted", member(headOf(activeMembers, cutOf(started)), personOf(P)), "admitted");
  ck.eq("cell 78 control: Q, whose membership does not end, is admitted while P is ended", member(headOf(endedP, cutOf(started)), personOf(Q)), "admitted");
}

function cell82run3(ck: Ck) {
  const away = headOf(endedN, cutOf(started)), back = headOf(readmittedN, cutOf(started));
  const profiles = [["N", personOf(N)], ["X on its first link with no identity record", firstLinkOf(N)], ["N's chat session", sessionOf(N)]] as const;
  for (const [label, profile] of profiles) ck.eq(`cell 82 run 3: ${label} is refused by the membership check while N is ended`, member(away, profile), "ended");
  for (const [label, profile] of profiles) ck.eq(`cell 82 run 3: ${label} is admitted after readmission`, member(back, profile), "admitted");
  ck.eq("cell 82 run 3 control: member M is admitted in the same space", member(away, personOf(M)), "admitted");
}

function cell82run7(ck: Ck) {
  const away = headOf(endedN, cutOf(started));
  ck.eq("cell 82 run 7: C_N, with a pending row and a reserved uid, is refused after N's end", member(away, sessionOf(N)), "ended");
  ck.eq("cell 82 run 7 control: a member's session in the same state is admitted", member(away, sessionOf(M)), "admitted");
  ck.eq("cell 82 run 7: C_N is admitted once N is readmitted", member(headOf(readmittedN, cutOf(started)), sessionOf(N)), "admitted");
}

function cell82run9(ck: Ck) {
  const open = headOf(activeMembers, cutOf({ ...started, intents: tableOf(openEnd(70, N, [personRef(N)])) }));
  const committed = headOf(endedN, cutOf(started));
  const key = intentKey(hex(70));
  ck.eq("cell 82 run 9: while the end's intent is open, N's membership still admits", member(open, personOf(N)), "admitted");
  ck.eq("cell 82 run 9: the open intent fences N's release", fence(open, { kind: "person", person: N }), "fenced:reached");
  ck.eq("cell 82 run 9: the fence names the end's intent", fencedRead(open, { kind: "person", person: N }).intents, [key]);
  ck.eq("cell 82 run 9: after the end commits, N's membership is refused", member(committed, personOf(N)), "ended");
  ck.eq("cell 82 run 9 control: a member's open passes the membership test", member(committed, personOf(M)), "admitted");
  ck.eq("cell 82 run 9 control: a member's open is clear once the intent is gone", fence(committed, { kind: "person", person: M }), "clear");
  ck.eq("cell 82 run 9 control: the open intent reaches only N, leaving M unaffected", fence(open, { kind: "person", person: M }), "unfenced-by-reach");
}

function cell82run14(ck: Ck) {
  const before = headOf(activeMembers, cutOf(started)), after = headOf(endedN, cutOf(started));
  const paths = (owner: string) => [
    ["(a) chat session open", sessionOf(owner)], ["(b) exchange on an unstamped head", personOf(owner)], ["(c) exchange on a revoked-head", personOf(owner)],
    ["(d) agent on its first link", firstLinkOf(owner)], ["(e) recorded agent on a pending later link", recordedAgent(owner)],
  ] as const;
  for (const [label, profile] of paths(N)) ck.eq(`cell 82 run 14 ${label}: passes its membership test before the end`, member(before, profile), "admitted");
  for (const [label, profile] of paths(N)) ck.eq(`cell 82 run 14 ${label}: is refused after the end, so no active root is minted`, member(after, profile), "ended");
  const x2 = bound(planOf({ agent: X2, owner: N, lifecycle: 82, linkSeq: 1 }));
  const x4 = bound(planOf({ agent: X4, owner: N, lifecycle: 84, linkSeq: 2 }));
  ck.eq("cell 82 run 14 (d): X2, whose identity record is absent, is arm (a)", pending({ journal: x2 }), "pending:a");
  ck.eq("cell 82 run 14 (e): X4, whose record names its earlier link, is arm (c)", pending({ journal: x4, record: recordOf({ agent: X4, owner: N, linkSeq: 1, lifecycle: 83 }) }), "pending:c");
  for (const [label, profile] of paths(M)) ck.eq(`cell 82 run 14 control ${label} of member M: admitted after N's end`, member(after, profile), "admitted");
}

function cell82run22(ck: Ck) {
  const l2 = bound(planOf({ agent: X, owner: N, lifecycle: 22, actor: "alias2", linkSeq: 2 }));
  const l1 = bound(planOf({ agent: X, owner: N, lifecycle: 21, actor: "alias1", linkSeq: 1 }));
  const l1Record = recordOf({ agent: X, owner: N, linkSeq: 1, lifecycle: 21, actor: "alias1" });
  const subject: FenceSubject = { kind: "pending-later-link", journal: l2, chain: chainRecord(X, [personEntry(N)]) };
  ck.eq("cell 82 run 22: L2, whose record still names L1, is a pending link by arm (c)", pending({ journal: l2, record: l1Record }), "pending:c");
  ck.eq("cell 82 run 22: L1, the committed link, is not pending", pending({ journal: l1, committed: { agentUid: X, linkSeq: 1 }, record: l1Record }), "not-pending:committed");
  ck.eq("cell 82 run 22: the cut's intent fences X on L2", fence(headOf(activeMembers, cutOf({ ...started, intents: tableOf(openCut(22, [agentRef(X)])) })), subject), "fenced:reached");
  ck.eq("cell 82 run 22 control: without the cut, X is clear", fence(headOf(activeMembers), subject), "clear");
}

function cell82run24(ck: Ck) {
  const x5 = bound(planOf({ agent: X5, owner: N, lifecycle: 24, actor: "alias24", linkSeq: 1 }));
  const written = recordOf({ agent: X5, owner: N, linkSeq: 1, lifecycle: 24, actor: "alias24" });
  ck.eq("cell 82 run 24: X5, judged on the owner of its identity record, is refused while N is retired", member(headOf(endedN, cutOf(started)), recordedAgent(written.owner)), "ended");
  ck.eq("cell 82 run 24: X5 is admitted after N's readmission", member(headOf(readmittedN, cutOf(started)), recordedAgent(written.owner)), "admitted");
  ck.eq("cell 82 run 24: the record naming this lifecycle at linkSeq 1 makes X5 a pending link by arm (b)", pending({ journal: x5, record: written }), "pending:b-first-link");
  ck.eq("cell 82 run 24 control, run 14 (d): with the record absent the same journal is arm (a)", pending({ journal: x5 }), "pending:a");
}

function cell46run2(ck: Ck) {
  const d = bound(planOf({ agent: D, owner: M, lifecycle: 46, linkSeq: 1, startChain: chainOfD }));
  const subject: FenceSubject = { kind: "pending-first-link", journal: d };
  const open = headOf(activeMembers, cutOf({ ...started, intents: tableOf(openCut(46, [agentRef(T)])) }));
  ck.eq("cell 46 run 2: T in the open intent's reach fences T's descendant D on its first link", fence(open, subject), "fenced:reached");
  ck.eq("cell 46 run 2: the fence names the cut's intent", fencedRead(open, subject).intents, [intentKey(ruleFor(46).id)]);
  ck.eq("cell 46 run 2: D has no identity record, so it is arm (a)", pending({ journal: d }), "pending:a");
  ck.eq("cell 46 run 2 control: a member's agent that records an empty chain, with no cut and no seam, is clear", fence(headOf(activeMembers), { kind: "pending-first-link", journal: planOf({ agent: U, owner: M, lifecycle: 47, startChain: [] }) }), "clear");
}

function chainCell(ck: Ck) {
  const open = headOf(activeMembers, cutOf({ ...started, intents: tableOf(openCut(46, [agentRef(T)])) }));
  const later = bound(planOf({ agent: D, owner: M, lifecycle: 48, linkSeq: 2 }));
  const asRecorded = (chain: AgentChainRecord): FenceSubject => ({ kind: "agent", record: { agentUid: D, owner: M }, chain });
  const asLater = (chain: AgentChainRecord): FenceSubject => ({ kind: "pending-later-link", journal: later, chain });
  ck.eq("an intent that reaches only T fences D through D's chain record", fence(open, asRecorded(chainRecord(D, chainOfD))), "fenced:reached");
  ck.eq("a chain record naming another agent is fenced for the mismatch, not clear", fence(open, asRecorded(chainRecord(U, chainOfD))), "fenced:chain-mismatch");
  ck.eq("control: a chain with no starter leaves the subject unaffected by the intent", fence(open, asRecorded(chainRecord(D, []))), "unfenced-by-reach");
  ck.eq("a pending later link fences through its chain record", fence(open, asLater(chainRecord(D, chainOfD))), "fenced:reached");
  ck.eq("a pending later link with another agent's chain record is fenced for the mismatch", fence(open, asLater(chainRecord(U, chainOfD))), "fenced:chain-mismatch");
  ck.eq("control: a pending first link that records an empty chain is not reached by T", fence(open, { kind: "pending-first-link", journal: planOf({ agent: D, owner: M, lifecycle: 49, startChain: [] }) }), "unfenced-by-reach");
  ck.eq("a mismatched chain record is fenced even where the head holds no intent", fence(headOf(activeMembers), asRecorded(chainRecord(U, chainOfD))), "fenced:chain-mismatch");
  ck.eq("control: the matching chain record on that head is clear", fence(headOf(activeMembers), asRecorded(chainRecord(D, chainOfD))), "clear");
}

function chainFailureCell(ck: Ck) {
  const open = headOf(activeMembers, cutOf({ ...started, intents: tableOf(openCut(46, [agentRef(T)])) }));
  const enabled = headOf(activeMembers, cutOf(started)), noCut = headOf(activeMembers);
  const first = (startChain?: AgentChainEntry[]): FenceSubject => ({ kind: "pending-first-link", journal: planOf({ agent: D, owner: M, lifecycle: 49, ...(startChain === undefined ? {} : { startChain }) }) });
  const agent = (chain: AgentChainRecord | undefined): FenceSubject => ({ kind: "agent", record: { agentUid: D, owner: M }, chain });
  const later = (chain: AgentChainRecord | undefined): FenceSubject => ({ kind: "pending-later-link", journal: planOf({ agent: D, owner: M, lifecycle: 48, linkSeq: 2 }), chain });
  ck.eq("a first link with no recorded chain is fenced under an open intent, never read as empty", fence(open, first()), "fenced:absent-chain");
  ck.eq("control: the same first link with an explicit empty chain is not reached by T", fence(open, first([])), "unfenced-by-reach");
  ck.eq("control: the same first link with a chain that holds T is reached", fence(open, first(chainOfD)), "fenced:reached");
  ck.eq("a first link with no recorded chain is fenced once enablement started, with no intent open", fence(enabled, first()), "fenced:absent-chain");
  ck.eq("control: the same head with an explicit empty chain is clear", fence(enabled, first([])), "clear");
  ck.eq("control: a first link with no recorded chain on a head with no cut is clear", fence(noCut, first()), "clear");
  ck.eq("control: an agent with no chain record on a head with no cut is clear", fence(noCut, agent(undefined)), "clear");
  ck.eq("an agent with no chain record is fenced under an open intent", fence(open, agent(undefined)), "fenced:absent-chain");
  ck.eq("control: an agent with its chain record is reached through it", fence(open, agent(chainRecord(D, chainOfD))), "fenced:reached");
  ck.eq("control: an agent whose chain record is empty is not reached by T", fence(open, agent(chainRecord(D, []))), "unfenced-by-reach");
  ck.eq("a pending later link with no chain record is fenced under an open intent", fence(open, later(undefined)), "fenced:absent-chain");
  ck.eq("control: a pending later link with its chain record is reached through it", fence(open, later(chainRecord(D, chainOfD))), "fenced:reached");
  ck.eq("a first-link chain that repeats an entity is unreadable and fenced", fence(open, first([agentEntry(T), agentEntry(T)])), "fenced:unreadable-chain");
  ck.eq("a chain record that names the agent itself is unreadable and fenced", fence(open, agent(chainRecord(D, [agentEntry(D)]))), "fenced:unreadable-chain");
  ck.eq("a chain that puts a person before its last entry is unreadable and fenced", fence(open, later(chainRecord(D, [personEntry(M), agentEntry(T)]))), "fenced:unreadable-chain");
  ck.eq("a chain with a malformed entry is unreadable and fenced", fence(open, first([agentEntry("nope")])), "fenced:unreadable-chain");
  ck.eq("an unreadable chain is fenced on a head with no cut as well", fence(noCut, agent(chainRecord(D, [agentEntry(T), agentEntry(T)]))), "fenced:unreadable-chain");
  const absent = fencedRead(open, first()).reason;
  const mismatched = fencedRead(open, agent(chainRecord(U, chainOfD))).reason;
  const unreadable = fencedRead(open, first([agentEntry(T), agentEntry(T)])).reason;
  ck.eq("the absent, mismatched and unreadable chains carry three different reasons", new Set([absent, mismatched, unreadable]).size, 3);
  ck.ok("the absent-chain reason cites the SPEC refusal and names the policy-enabled condition", absent.includes("10651-10653") && absent.includes("policy-enabled"));
}

function chainFailureKeysCell(ck: Ck) {
  const intents = tableOf(openCut(46, [agentRef(T)]));
  const withD = headOf(activeMembers, cutOf({ ...started, intents, changes: tableOf(openRecord(80, agentRef(D))) }));
  const withOther = headOf(activeMembers, cutOf({ ...started, intents, changes: tableOf(openRecord(81, agentRef(OTHER))) }));
  const noRecord = headOf(activeMembers, cutOf({ ...started, intents }));
  const asRecorded = (chain: AgentChainRecord): FenceSubject => ({ kind: "agent", record: { agentUid: D, owner: M }, chain });
  const key = lifecycle(80);
  const mismatch = fencedRead(withD, asRecorded(chainRecord(U, chainOfD)));
  ck.eq("a mismatched chain record still names the open enforcement of its principal", mismatch.records, [key]);
  ck.eq("the mismatch stays fenced as a chain mismatch", mismatch.why, "chain-mismatch");
  ck.eq("control: the matching chain record is reached and names the same lifecycle", fencedRead(withD, asRecorded(chainRecord(D, chainOfD))).records, [key]);
  ck.eq("a mismatched chain record names no lifecycle where the principal has no open record", fencedRead(noRecord, asRecorded(chainRecord(U, chainOfD))).records, []);
  ck.eq("an absent chain names the open enforcement of its principal", fencedRead(withD, { kind: "agent", record: { agentUid: D, owner: M }, chain: undefined }).records, [key]);
  ck.eq("an unreadable chain names the open enforcement of its principal", fencedRead(withD, asRecorded(chainRecord(D, [agentEntry(T), agentEntry(T)]))).records, [key]);
  ck.eq("an open enforcement of another agent is not named", fencedRead(withOther, asRecorded(chainRecord(U, chainOfD))).records, []);
  ck.eq("a principal outside its grammar names no lifecycle", fencedRead(withD, { kind: "person", person: M.toUpperCase() }).records, []);
}

function cell46run3(ck: Ck) {
  const l1 = planOf({ agent: D, owner: M, lifecycle: 31, actor: "alias1", linkSeq: 1 });
  const l2 = bound(planOf({ agent: D, owner: M, lifecycle: 32, actor: "alias2", linkSeq: 2 }));
  const recordOfL1 = recordOf({ agent: D, owner: M, linkSeq: 1, lifecycle: 31, actor: "alias1" });
  ck.eq("cell 46 run 3: D on a later link L2, whose record still names L1, is arm (c)", pending({ journal: l2, record: recordOfL1 }), "pending:c");
  ck.eq("cell 46 run 3 variant: D on its first link with no identity record is arm (a)", pending({ journal: bound(planOf({ agent: D, owner: M, lifecycle: 33, linkSeq: 1 })) }), "pending:a");
  ck.eq("cell 46 run 3: the committed earlier link L1 is not pending", pending({ journal: bound(l1), committed: { agentUid: D, linkSeq: 1 }, record: recordOfL1 }), "not-pending:committed");
  ck.eq("cell 46 run 3 control: a member's agent with no cut is clear", fence(headOf(activeMembers), { kind: "pending-later-link", journal: l2, chain: chainRecord(D, chainOfD) }), "clear");
}

function committedCell(ck: Ck) {
  const l2 = bound(planOf({ agent: D, owner: M, lifecycle: 32, linkSeq: 2 }));
  const record = recordOf({ agent: D, owner: M, linkSeq: 1, lifecycle: 31 });
  ck.eq("control: the committed answer for this journal's agent and link counts", pending({ journal: l2, committed: { agentUid: D, linkSeq: 2 }, record }), "not-pending:committed");
  ck.eq("another agent's committed answer is not this journal's commit", pending({ journal: l2, committed: { agentUid: U, linkSeq: 2 }, record }), "not-pending:committed-elsewhere");
  ck.eq("another link's committed answer is not this journal's commit", pending({ journal: l2, committed: { agentUid: D, linkSeq: 1 }, record }), "not-pending:committed-elsewhere");
  ck.eq("control: with no committed answer the same journal is pending by arm (c)", pending({ journal: l2, record }), "pending:c");
}

function cell46runs4and5(ck: Ck) {
  const first = planOf({ agent: D, owner: M, lifecycle: 41, linkSeq: 1 });
  const later = planOf({ agent: D, owner: M, lifecycle: 42, linkSeq: 2 });
  const recordOfL1 = recordOf({ agent: D, owner: M, linkSeq: 1, lifecycle: 40 });
  ck.eq("cell 46 run 4: a first link that wrote release-prepared is not pending", pending({ journal: prepared(first) }), "not-pending:release-prepared");
  ck.eq("cell 46 run 4 control: the same journal at bound is arm (a)", pending({ journal: bound(first) }), "pending:a");
  ck.eq("cell 46 run 5: a later link that wrote release-prepared is not pending", pending({ journal: prepared(later), record: recordOfL1 }), "not-pending:release-prepared");
  ck.eq("cell 46 run 5 control: the same journal at bound is arm (c)", pending({ journal: bound(later), record: recordOfL1 }), "pending:c");
}

function cell46run6(ck: Ck) {
  const l1 = bound(planOf({ agent: D, owner: M, lifecycle: 61, actor: "alias1", linkSeq: 1 }));
  const l2 = bound(planOf({ agent: D, owner: M, lifecycle: 62, actor: "alias2", linkSeq: 2 }));
  const relinked = recordOf({ agent: D, owner: M, linkSeq: 2, lifecycle: 62, actor: "alias2" });
  ck.eq("cell 46 run 6: D's earlier link L1, after the relink committed, is not pending", pending({ journal: l1, record: relinked }), "not-pending:earlier-link");
  ck.eq("cell 46 run 6: a bound lifecycle whose identity record is revoked is not pending",
    pending({ journal: l2, record: recordOf({ agent: D, owner: M, linkSeq: 1, lifecycle: 61, state: "revoked" }) }), "not-pending:revoked");
  ck.eq("cell 46 run 6 control, run 3: L2 over the record of L1 is arm (c)", pending({ journal: l2, record: recordOf({ agent: D, owner: M, linkSeq: 1, lifecycle: 61 }) }), "pending:c");
}

function cell80run2(ck: Ck) {
  const withRecord = headOf(activeMembers, cutOf({ ...started, changes: tableOf(openRecord(80, personRef(P))) }));
  const removed = headOf(activeMembers, cutOf(started));
  const session = (owner: string): FenceSubject => ({ kind: "chat-session", row: { owner } });
  const read = fencedRead(withRecord, session(P));
  ck.eq("cell 80 run 2: P's chat session is fenced by P's open record on another lifecycle", fence(withRecord, session(P)), "fenced:reached");
  ck.eq("cell 80 run 2: the fence names the record's lifecycle", read.records, [lifecycle(80)]);
  ck.eq("cell 80 run 2: no intent is named, for none is open", read.intents, []);
  ck.eq("cell 80 run 2: P's own exchange is fenced by the same record", fence(withRecord, { kind: "person", person: P }), "fenced:reached");
  ck.eq("cell 80 run 2: once the record is removed the session is clear", fence(removed, session(P)), "clear");
  ck.eq("cell 80 run 2 control: Q's session is clear while P's record is open", fence(withRecord, session(Q)), "clear");
}

function unresolvedCommittedEndCell(ck: Ck) {
  const unresolved = unresolvedEnd(90, agentRef(D));
  const shapes: [string, FenceSubject][] = [
    ["person", { kind: "person", person: M }],
    ["chat session", { kind: "chat-session", row: { owner: M } }],
    ["recorded agent", { kind: "agent", record: { agentUid: D, owner: M }, chain: chainRecord(D, []) }],
    ["pending first link", { kind: "pending-first-link", journal: planOf({ agent: D, owner: M, lifecycle: 90, startChain: [] }) }],
    ["pending later link", { kind: "pending-later-link", journal: planOf({ agent: D, owner: M, lifecycle: 91, linkSeq: 2 }), chain: chainRecord(D, []) }],
  ];
  const personHead = unresolvedEnd(91, personRef(M));
  for (const [label, subject] of shapes.slice(0, 2)) {
    const read = fencedRead(personHead, subject);
    ck.eq(`${label} is fenced unresolved by the committed end`, read.why, "unresolved");
    ck.eq(`${label} names the committed end`, read.ends, [hex(91)]);
  }
  for (const [label, subject] of shapes.slice(2)) {
    const read = fencedRead(unresolved, subject);
    ck.eq(`${label} is fenced unresolved by the committed end`, read.why, "unresolved");
    ck.eq(`${label} names the committed end`, read.ends, [hex(90)]);
  }
  const controls: [string, FenceSubject][] = [
    ["person", { kind: "person", person: Q }], ["chat session", { kind: "chat-session", row: { owner: Q } }],
    ["recorded agent", { kind: "agent", record: { agentUid: U, owner: M }, chain: chainRecord(U, []) }],
    ["pending first link", { kind: "pending-first-link", journal: planOf({ agent: U, owner: M, lifecycle: 92, startChain: [] }) }],
    ["pending later link", { kind: "pending-later-link", journal: planOf({ agent: U, owner: M, lifecycle: 93, linkSeq: 2 }), chain: chainRecord(U, []) }],
  ];
  for (const [label, subject] of controls.slice(0, 2)) ck.eq(`${label} of another principal is clear`, fence(personHead, subject), "clear");
  for (const [label, subject] of controls.slice(2)) ck.eq(`${label} of another principal is clear`, fence(unresolved, subject), "clear");
  const without = unresolvedEnd(90);
  ck.eq("control: that end is committed and still open", without.cut?.changes[changeKey(hex(90))]?.open, true);
  for (const [label, subject] of shapes) ck.eq(`${label} is clear when the end leaves nobody unresolved`, fence(without, subject), "clear");
}

function resolutionFenceCell(ck: Ck) {
  const endId = hex(90), principal = agentRef(D), subject: FenceSubject = { kind: "agent", record: { agentUid: D, owner: M }, chain: chainRecord(D, []) };
  const unresolved = unresolvedEnd(90, principal);
  ck.eq("the committed unresolved principal starts fenced", fence(unresolved, subject), "fenced:unresolved");
  const unchanged = resolvedOn(unresolved, endId, unchangedResult(principal));
  ck.eq("an unchanged resolution makes the principal clear in its returned head", fence(unchanged, subject), "clear");
  const narrowed = resolvedOn(unresolved, endId, narrowedResult(principal));
  const read = fencedRead(narrowed, subject);
  ck.eq("a narrowed resolution stays fenced by its enforcement record in the one returned head", read.why, "reached");
  ck.eq("the resolved end is no longer listed", read.ends, []);
  ck.eq("the new enforcement record is listed", read.records, [lifecycle(90)]);
}

function twoUnresolvedEndsCell(ck: Ck) {
  const firstId = hex(90), secondId = hex(91), principal = agentRef(D), onlyFirst = agentRef(U);
  const both = endedOn(unresolvedEnd(90, principal, onlyFirst), 91, Q, [principal], "6");
  const subject = (id: string): FenceSubject => ({ kind: "agent", record: { agentUid: id, owner: M }, chain: chainRecord(id, []) });
  const afterFirst = resolvedOn(both, firstId, unchangedResult(principal));
  ck.eq("resolving one end leaves the principal fenced by the other", fencedRead(afterFirst, subject(D)).why, "unresolved");
  ck.eq("only the other end remains listed", fencedRead(afterFirst, subject(D)).ends, [secondId]);
  const afterBoth = resolvedOn(afterFirst, secondId, unchangedResult(principal));
  ck.eq("resolving the second end makes the principal clear", fence(afterBoth, subject(D)), "clear");
  const narrowedFirst = fencedRead(resolvedOn(both, firstId, narrowedResult(principal)), subject(D));
  ck.eq("a principal narrowed by one end and unresolved in the other keeps the reached reason", narrowedFirst.why, "reached");
  ck.eq("its answer lists the enforcement record and the other end", [narrowedFirst.records, narrowedFirst.ends], [[lifecycle(90)], [secondId]]);
  const onlyFirstResolved = resolvedOn(both, firstId, unchangedResult(onlyFirst));
  ck.eq("a principal named in only the first end is clear after that resolution", fence(onlyFirstResolved, subject(U)), "clear");
}

function unresolvedIntentCell(ck: Ck) {
  const endId = hex(90);
  const end = landed(setStartedMark(unresolvedEnd(90, agentRef(D)), hex(900)));
  const open = openedOn(headOf(activeMembers, cutOf()), endRequest(90, N, [agentRef(U)], [agentRef(D)]));
  const d: FenceSubject = { kind: "agent", record: { agentUid: D, owner: M }, chain: chainRecord(D, []) };
  const unresolved = fencedRead(open, d);
  ck.eq("an unresolved principal of an open intent is fenced unresolved", unresolved.why, "unresolved");
  ck.eq("the unresolved intent key is listed", unresolved.intents, [intentKey(endId)]);
  ck.eq("another principal still gets unfenced-by-reach", fence(open, { kind: "agent", record: { agentUid: X, owner: M }, chain: chainRecord(X, []) }), "unfenced-by-reach");
  ck.eq("an agent whose starter is named unresolved but which is not named itself is not fenced by it",
    fence(open, { kind: "agent", record: { agentUid: X, owner: M }, chain: chainRecord(X, [agentEntry(D)]) }), "unfenced-by-reach");
  const committed = unresolvedEnd(91, agentRef(D));
  const namedOnly = openedOn(committed, endRequest(92, P, [agentRef(U)], [agentRef(D)], "6"));
  const reached = fencedRead(openedOn(namedOnly, endRequest(90, Q, [agentRef(D)], [], "6")), d);
  ck.eq("a reached and unresolved principal keeps the reached reason", reached.why, "reached");
  ck.eq("the reached answer lists every matching intent and end", [[...reached.intents].sort(), reached.ends], [[intentKey(endId), intentKey(hex(92))], [hex(91)]]);
  const failed = fencedRead(end, { kind: "agent", record: { agentUid: D, owner: M }, chain: undefined });
  ck.eq("a chain failure keeps its own reason", failed.why, "absent-chain");
  ck.eq("a chain failure still lists the unresolved end", failed.ends, [endId]);
  const personEnd = unresolvedEnd(93, personRef(M));
  ck.eq("a principal outside its grammar lists no unresolved end", fencedRead(personEnd, { kind: "person", person: M.toUpperCase() }).ends, []);
  ck.eq("control: the same person in the grammar lists it", fencedRead(personEnd, { kind: "person", person: M }).ends, [hex(93)]);
}

function unreadableDocumentCell(ck: Ck) {
  const reached: FenceSubject = { kind: "person", person: P }, other: FenceSubject = { kind: "person", person: Q };
  const intent = openCut(46, [personRef(P)]), entry = openRecord(80, personRef(P));
  const heads: [string, RegistrationHead, string][] = [
    ["an intent's plan", headOf(activeMembers, cutOf({ ...started, intents: tableOf(intent) })), hex(46)],
    ["a change's document", headOf(activeMembers, cutOf({ ...started, changes: tableOf(entry) })), hex(80)],
  ];
  for (const [label, head, id] of heads) {
    const name = Object.keys(documents).filter(key => key.startsWith(`${id}.`)).at(-1);
    if (name === undefined) throw new Error("the fixture stores no such document");
    const { [name]: stored, ...without } = documents;
    if (stored === undefined) throw new Error("the fixture stores no such document");
    const altered = Uint8Array.from(stored, (byte, index) => index === stored.length - 2 ? byte ^ 1 : byte);
    ck.eq(`control: ${label} reads, so the principal it names is fenced for that`, fence(head, reached), "fenced:reached");
    ck.ok(`control: ${label} reads, so another principal is not fenced`, !fence(head, other).startsWith("fenced"));
    for (const [damage, held] of [["missing", without], ["altered by one byte", { ...without, [name]: altered }]] as const) {
      ck.eq(`${label} ${damage}: the principal it names is fenced as unreadable`, fence(head, reached, held), "fenced:unreadable-document");
      ck.eq(`${label} ${damage}: a principal it does not name is fenced as well`, fence(head, other, held), "fenced:unreadable-document");
    }
  }
}

function answersCell(ck: Ck) {
  const d = planOf({ agent: D, owner: M, lifecycle: 46, linkSeq: 1, startChain: chainOfD });
  const subject: FenceSubject = { kind: "pending-first-link", journal: d };
  const [key] = openCut(46, [agentRef(T)]);
  const reached = headOf(activeMembers, cutOf({ ...started, intents: tableOf(openCut(46, [agentRef(T)])) }));
  const aside = headOf(activeMembers, cutOf({ ...started, intents: tableOf(openCut(46, [agentRef(U)])) }));
  ck.eq("cell 46 run 2's head fences D", fence(reached, subject), "fenced:reached");
  const open = byReach(aside, subject);
  ck.eq("an open intent that reaches neither D nor its chain gives unfenced-by-reach", open.answer, "unfenced-by-reach");
  ck.eq("unfenced-by-reach carries the head's policy revision", open.revision, "5");
  ck.eq("unfenced-by-reach lists the open intent under the key the head stores it by", open.open.map(row => row.key), [key]);
  ck.eq("unfenced-by-reach carries the unchanged intent", open.open.map(row => row.intent.base), ["5"]);
  ck.eq("a head with no intent and no record is clear", fence(headOf(activeMembers, cutOf(started)), subject), "clear");
  ck.eq("an intent opened at an earlier revision still fences, for this read lifts nothing", fence(headOf(activeMembers, cutOf({ ...started, intents: tableOf(openCut(46, [agentRef(T)], "4")) })), subject), "fenced:reached");
  ck.eq("a principal outside its grammar is fenced, not clear", fence(aside, { kind: "person", person: M.toUpperCase() }), "fenced:unreadable-subject");
  ck.eq("control: a well-formed person on the same head is unaffected", fence(aside, { kind: "person", person: M }), "unfenced-by-reach");
  ck.eq("an open intent under a head with no policy revision is fenced, since no base can be compared", fence(headWithoutRevision(activeMembers, cutOf({ ...started, intents: tableOf(openCut(46, [agentRef(U)])) })), subject), "fenced:no-revision");
}

function unlinkedChains(ck: Ck) {
  const noChain = { kind: "unlinked-agent", owner: M, lifecycle: lifecycle(90), chain: undefined } as const;
  const cut = openCut(91, [agentRef(T)]);
  ck.eq("no recorded chain before step 1 reads as clear", fence(headOf(activeMembers), noChain), "clear");
  ck.eq("no recorded chain after step 1 and with no open work is a final refusal", fence(headOf(activeMembers, cutOf(started)), noChain), "refused");
  ck.eq("an open intent makes a missing chain retryable", fence(headOf(activeMembers, cutOf({ ...started, intents: tableOf(cut) })), noChain), "fenced:absent-chain");
  ck.eq("an open obligation matches by lifecycle even with no agent ID", fence(headOf(activeMembers, cutOf({ ...started, changes: tableOf(openRecord(90, agentRef(U))) })),
    { ...noChain, chain: [] }), "fenced:reached");
  ck.eq("an empty chain on a distinct lifecycle stays clear", fence(headOf(activeMembers, cutOf({ ...started, changes: tableOf(openRecord(90, agentRef(U))) })),
    { ...noChain, lifecycle: lifecycle(92), chain: [] }), "clear");
}

function alteredRelease(ck: Ck) {
  const request = endRequest(93, P, [personRef(P)]);
  const intent = intentRow({ ...request, altered: [personRef(N), agentRef(T)] });
  const head = headOf(activeMembers, cutOf({ ...started, intents: tableOf(intent) }));
  const agent = (owner: string, chain: AgentChainEntry[]): FenceSubject => ({ kind: "unlinked-agent", owner, chain });
  ck.eq("outside reach, an altered person is fenced", fence(head, { kind: "person", person: N }), "fenced:altered");
  ck.eq("outside reach, an altered owner fences its unlinked agent", fence(head, agent(N, [])), "fenced:altered");
  ck.eq("outside reach, an altered starter fences its unlinked agent", fence(head, agent(M, [agentEntry(T)])), "fenced:altered");
  ck.eq("outside reach, an unaffected owner and starter pass", fence(head, agent(M, [agentEntry(U)])), "unfenced-by-reach");
}

function unresolvedUnlinked(ck: Ck) {
  const request = endRequest(94, P, [personRef(P)], [personRef(N), agentRef(T)]);
  const head = headOf(activeMembers, cutOf({ ...started, intents: tableOf(intentRow(request)) }));
  const agent = (owner: string, chain: AgentChainEntry[] | undefined): FenceSubject => ({ kind: "unlinked-agent", owner, chain });
  ck.eq("an unresolved owner fences its agent", fence(head, agent(N, [])), "fenced:unresolved");
  ck.eq("an unresolved starter fences the descendant", fence(head, agent(M, [agentEntry(T)])), "fenced:unresolved");
  ck.eq("an unaffected owner and starter don't carry an unresolved name", fence(head, agent(M, [agentEntry(U)])), "unfenced-by-reach");
  ck.eq("a missing chain with unresolved owner is retryable", fence(head, agent(N, undefined)), "fenced:absent-chain");
}

function arms(ck: Ck) {
  const first = planOf({ agent: D, owner: M, lifecycle: 71, actor: "alias71", linkSeq: 1 });
  const later = planOf({ agent: D, owner: M, lifecycle: 72, actor: "alias72", linkSeq: 2 });
  const own = (plan: LinkPlan, linkSeq: number) => recordOf({ agent: D, owner: M, linkSeq, lifecycle: plan === first ? 71 : 72, actor: plan === first ? "alias71" : "alias72" });
  const earlier = recordOf({ agent: D, owner: M, linkSeq: 1, lifecycle: 70, actor: "alias70" });
  const cases = [
    ["a", first, undefined, "pending:a"], ["b first link", first, own(first, 1), "pending:b-first-link"],
    ["b later link", later, own(later, 2), "pending:b-later-link"], ["c", later, earlier, "pending:c"],
  ] as const;
  for (const [name, plan, record, expected] of cases) {
    ck.eq(`arm ${name}: pending at bound`, pending({ journal: bound(plan), record }), expected);
    ck.eq(`arm ${name}: the same journal at reserved is not pending`, pending({ journal: reserved(plan), record }), "not-pending:reserved");
    ck.eq(`arm ${name}: the same journal at release-prepared is not pending`, pending({ journal: prepared(plan), record }), "not-pending:release-prepared");
  }
  const third = planOf({ agent: D, owner: M, lifecycle: 73, actor: "alias73", linkSeq: 3 });
  const refusals = [
    ["an earlier link: the record is of a later link", first, recordOf({ agent: D, owner: M, linkSeq: 2, lifecycle: 70 }), "earlier-link"],
    ["a first-link record that is not this journal's: written at another time", first, recordOf({ agent: D, owner: M, linkSeq: 1, lifecycle: 71, actor: "alias71", linkedAt: 1500 }), "first-link-refused"],
    ["a first-link record of another lifecycle", first, recordOf({ agent: D, owner: M, linkSeq: 1, lifecycle: 70 }), "first-link-refused"],
    ["a record naming this lifecycle at another linkSeq", third, recordOf({ agent: D, owner: M, linkSeq: 2, lifecycle: 73, actor: "alias73" }), "record-refused"],
    ["a record naming this lifecycle under another actor", later, recordOf({ agent: D, owner: M, linkSeq: 2, lifecycle: 72, actor: "other" }), "record-refused"],
    ["a record of another permanent ID", later, recordOf({ agent: OTHER, owner: M, linkSeq: 1, lifecycle: 70 }), "another-agent"],
    ["a later link with no record", later, undefined, "record-refused"],
    ["a record owned by another person", later, recordOf({ agent: D, owner: N, linkSeq: 1, lifecycle: 70 }), "record-refused"],
    ["a revoked record", later, recordOf({ agent: D, owner: M, linkSeq: 1, lifecycle: 70, state: "revoked" }), "revoked"],
    ["a record at the journal's linkSeq under another lifecycle", later, recordOf({ agent: D, owner: M, linkSeq: 2, lifecycle: 70 }), "record-refused"],
  ] as const;
  for (const [label, plan, record, why] of refusals) ck.eq(`${label} is not pending`, pending({ journal: bound(plan), record }), `not-pending:${why}`);
}

function laterLinkCell(ck: Ck) {
  const l2 = bound(planOf({ agent: D, owner: M, lifecycle: 72, actor: "alias72", linkSeq: 2 }));
  const l3 = bound(planOf({ agent: D, owner: M, lifecycle: 73, actor: "alias73", linkSeq: 3 }));
  const over = (seq: number) => recordOf({ agent: D, owner: M, linkSeq: seq, lifecycle: 70 });
  ck.eq("control: link 2 over the record of link 1 is arm (c)", pending({ journal: l2, record: over(1) }), "pending:c");
  ck.eq("link 3 over the record of link 1 is refused: the commit writes link 2, which is not the journal's", pending({ journal: l3, record: over(1) }), "not-pending:record-refused");
  ck.eq("control: link 3 over the record of link 2 is arm (c)", pending({ journal: l3, record: over(2) }), "pending:c");
  const l4 = bound(planOf({ agent: D, owner: M, lifecycle: 74, actor: "alias74", linkSeq: 4 }));
  ck.eq("link 4 over the record of link 1 is refused: a gap of three can never commit", pending({ journal: l4, record: over(1) }), "not-pending:record-refused");
  const own = (owner: string) => recordOf({ agent: D, owner, linkSeq: 2, lifecycle: 72, actor: "alias72" });
  ck.eq("a record of another owner that names this lifecycle is refused, so no root goes to a link over another person's record", pending({ journal: l2, record: own(N) }), "not-pending:record-refused");
  ck.eq("control: the same record under the journal's owner is arm (b) of a later link", pending({ journal: l2, record: own(M) }), "pending:b-later-link");
  const reasonOf = (journal: LinkJournal, record: AgentIdentityRecord | undefined): string => {
    const read = classifyPendingLink({ journal, committed: undefined, record });
    if (read.answer !== "not-pending") throw new Error("expected a refusal, got a pending link");
    return read.reason;
  };
  const reasons = [reasonOf(l2, undefined), reasonOf(l2, recordOf({ agent: D, owner: M, linkSeq: 2, lifecycle: 70 })), reasonOf(l2, own(N)), reasonOf(l3, over(1))];
  ck.eq("the four record-refused reasons of a later link are four different strings", new Set(reasons).size, 4);
  ck.ok("the other-owner reason says the read gives no replacement root and does not claim a commit refusal", reasonOf(l2, own(N)).includes("replacement root") && !reasonOf(l2, own(N)).includes("commit"));
}

for (const [name, run] of [
  ["membership: the gate applies once a start or forbid mark is set, and reads nothing without one", gateCell],
  ["membership: each refusal kind names its own failure, beside the admitted reads", reasonsCell],
  ["membership: an agent is judged on its record's owner, or on its journal owner when it has no record", agentProfilesCell],
  ["cell 78: an ended member is refused and admitted after readmission", cell78],
  ["cell 82 run 3: N, its first-link agent and its chat session are refused while ended", cell82run3],
  ["cell 82 run 7: a chat session with a pending row is refused after the end", cell82run7],
  ["cell 82 run 9: an open intent fences, then the committed end refuses", cell82run9],
  ["cell 82 run 14: each of five paths is admitted before the end and refused after", cell82run14],
  ["cell 82 run 22: a later link under a new alias is pending by arm (c) and fenced by the cut", cell82run22],
  ["cell 82 run 24: a first link whose record names it is arm (b), refused while its owner is ended", cell82run24],
  ["cell 46 run 2: a descendant on its first link is fenced through its chain", cell46run2],
  ["a subject's chain comes from its chain record, and a mismatched record is fenced", chainCell],
  ["an absent or unreadable start chain is fenced, beside the empty and readable chains and a head with no cut", chainFailureCell],
  ["a chain failure still names the lifecycles of the principal's open enforcement records", chainFailureKeysCell],
  ["cell 46 run 3: a later link over its earlier record, and a first link with no record", cell46run3],
  ["a committed answer counts only for the journal it describes", committedCell],
  ["cell 46 runs 4 and 5: a link that prepared its release is not pending", cell46runs4and5],
  ["cell 46 run 6: an earlier link and a revoked record are not pending", cell46run6],
  ["cell 80 run 2: an open enforcement record fences the principal's session", cell80run2],
  ["An unresolved principal of a committed end is fenced with no intent and no enforcement record", unresolvedCommittedEndCell],
  ["The fence follows a resolution", resolutionFenceCell],
  ["A principal unresolved in two ends", twoUnresolvedEndsCell],
  ["An unresolved principal of an open intent", unresolvedIntentCell],
  ["A plan or a change document that does not read fences every principal", unreadableDocumentCell],
  ["the lookup's three answers, and the edges that fail closed", answersCell],
  ["an unlinked agent needs a readable chain after step 1 and matches obligations by lifecycle", unlinkedChains],
  ["an unlinked agent outside reach is fenced by an altered owner or starter", alteredRelease],
  ["unresolved owner or starter fences an unlinked agent", unresolvedUnlinked],
  ["each pending arm at bound, and each refusal beside them", arms],
  ["a later link's record must be one link behind and the journal owner's, beside the ones that are", laterLinkCell],
] as const) await cell(name, run);

const total = suite.passed() + suite.failed();
if (total !== 30) suite.check(`cell count: ran ${total}, expected 30`, false);
suite.finish();
