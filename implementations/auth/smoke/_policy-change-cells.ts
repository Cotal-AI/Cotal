import type { AccessRule } from "../src/access-evaluator.js";
import {
  changeKey, commitCut, commitMembershipEnd, endKey, extendEnd, installIntent, intentKey, ownerKey, receiptKey,
  reserveChange, reservationKey, settle, setOwner, type Built, type PolicyHeadState,
} from "../src/channel-tag-policy-head.js";
import { decodeRegistrationHead, type RegistrationHead } from "../src/channel-tag-store.js";
import { cutStanding } from "../src/cut-standing.js";
import {
  encodePolicyChangeDocument, encodePolicyPlanDocument, type PolicyDocumentBytes, type PolicyEntity, type PolicyObligation,
} from "../src/policy-change-document.js";

export type PolicyChangeCheck = { eq(label: string, actual: unknown, expected: unknown): void; ok(label: string, condition: boolean): void };

const space = "documentspace", incarnation = "incarnation", at = 1_700_000_000_000;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
function token(prefix: string, n: number): string {
  let body = "", rest = n + 1000;
  do { body = ALPHABET[rest % 32] + body; rest = Math.floor(rest / 32); } while (rest > 0);
  return prefix + body.padStart(26, "a");
}
const person = (n: number): string => token("u_", n);
const agent = (n: number): string => token("ag_", n);
const hex = (n: number, width = 32): string => n.toString(16).padStart(width, "0");
const lifecycle = (n: number): string => `lc${n}`.padEnd(26, "x");
const credential = (n: number): string => `sha256-${hex(n, 64)}`;
const alice = person(1), bob = person(2), target = agent(1);
const aliceEntity = { kind: "person", id: alice } as const;
const bobEntity = { kind: "person", id: bob } as const;
const agentEntity = (n: number): PolicyEntity => ({ kind: "agent", id: agent(n) });
const emptyCut = (): PolicyHeadState => ({ rules: {}, receipts: {}, reservations: {}, intents: {}, changes: {} });
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
function head(revision = "5", cut: PolicyHeadState = emptyCut(), members: Record<string, string | null> = { [ownerKey(alice)]: "interval", [ownerKey(bob)]: "interval" }): RegistrationHead {
  const raw = { v: 1, space, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: 5, members, agents: {}, registrations: {}, fence: 0,
    policyVersion: 1, incarnation, policy: { v: 1, revision, assignments: [] }, cut };
  const decoded = decodeRegistrationHead(bytes(raw), space, 1);
  if (decoded === undefined) throw new Error("fixture head did not decode");
  return decoded.head;
}
function next(value: Built): Extract<Built, { status: "next" }> {
  if (value.status !== "next") throw new Error(`builder answered ${value.status}`);
  return value;
}
function rule(id: string): AccessRule {
  return { v: 1, id, who: { kind: "agent", id: target }, action: "read", which: { kind: "channel", id: "work.pay" }, effect: "may-not",
    author: { kind: "person", id: alice }, authorOwner: alice, reach: "owner", spaceOwnerTags: false, createdAt: at };
}
function obligation(principal: PolicyEntity, uid: string, options: { replace?: boolean; readSteps?: boolean } = {}): Omit<PolicyObligation, "id" | "mark" | "from"> {
  return { principal, lifecycle: uid, superseded: [credential(1)], replace: options.replace ?? false, readSteps: options.readSteps ?? true };
}
function planned(value: RegistrationHead, documents: PolicyDocumentBytes, input: { id: string; attempt: string; kind: "cut" | "end-membership"; base: string;
  change: { kind: "cut"; rule: AccessRule } | { kind: "end-membership"; person: string }; altered?: readonly PolicyEntity[]; reach?: readonly PolicyEntity[]; unresolved?: readonly PolicyEntity[]; token: string }) {
  const key = input.kind === "cut" ? receiptKey(aliceEntity, `r${input.id.slice(-2)}`) : endKey(input.id);
  const reserved = next(reserveChange(value, { v: 1, changeId: input.id, attempt: input.attempt, kind: input.kind, receiptKey: key, base: input.base, deadline: at + 1000 })).head;
  const plan = encodePolicyPlanDocument({ v: 1, space, incarnation, changeId: input.id, kind: input.kind, base: input.base,
    altered: input.altered ?? [], reach: input.reach ?? [], unresolved: input.unresolved ?? [] }, input.token);
  const all = { ...documents, [plan.name]: plan.bytes };
  return { built: installIntent(reserved, all, { changeId: input.id, attempt: input.attempt, plan: plan.locator, change: input.change }), documents: all };
}
function commitSimpleCut(value: RegistrationHead, documents: PolicyDocumentBytes, id: string, attempt: string, valueRule: AccessRule,
  obligations: readonly Omit<PolicyObligation, "id" | "mark" | "from">[] = [], decisions: readonly { principal: PolicyEntity }[] = [], tokenValue = hex(500)) {
  const requestId = `r${id.slice(-2)}`;
  return commitCut(value, documents, { attempt, changeId: id, rule: valueRule,
    audit: { v: 1, seq: (value.auditSeq ?? 0) + 1, op: "write", writer: aliceEntity, at: at + 1, before: null, after: valueRule },
    receipt: { v: 1, caller: aliceEntity, requestId, inputDigest: hex(1, 64), target, ruleId: id, revision: String(BigInt((value as RegistrationHead & { policy: { revision: string } }).policy.revision) + 1n),
      changed: obligations.length > 0 || decisions.length > 0, affected: obligations.length + decisions.length, at: at + 2 },
    altered: [...obligations.map(item => item.principal), ...decisions.map(item => item.principal)], obligations, decisions, token: tokenValue });
}
function merged(documents: PolicyDocumentBytes, built: Extract<Built, { status: "next" }>): PolicyDocumentBytes { return { ...documents, ...built.documents }; }
function encodedCut(id: string, revision: string, obligations: readonly PolicyObligation[], tokenValue: string, waits: { records: { lifecycle: string; ids: string[] }[]; unresolved: { endId: string; principal: PolicyEntity }[] } = { records: [], unresolved: [] }) {
  return encodePolicyChangeDocument({ v: 1, space, incarnation, changeId: id, kind: "cut", base: String(BigInt(revision) - 1n), revision, at, affected: obligations.length,
    obligations, decisions: [], decisionsServed: true, unresolved: [], waits }, tokenValue);
}
function markedObligation(id: string, principal: PolicyEntity, uid: string, mark: PolicyObligation["mark"], replace = false): PolicyObligation {
  return { id, principal, lifecycle: uid, superseded: [credential(1)], replace, readSteps: true, from: "commit", mark };
}

function s1(ck: PolicyChangeCheck): void {
  const id = hex(1), valueRule = rule(id), first = planned(head(), {}, { id, attempt: "attempt", kind: "cut", base: "5", change: { kind: "cut", rule: valueRule }, token: hex(101) });
  const opened = next(first.built).head, raised = next(setOwner(opened, alice)).head;
  const secondPlan = encodePolicyPlanDocument({ v: 1, space, incarnation, changeId: id, kind: "cut", base: "6", altered: [], reach: [], unresolved: [] }, hex(102));
  const documents = { ...first.documents, [secondPlan.name]: secondPlan.bytes };
  const replaced = installIntent(raised, documents, { changeId: id, attempt: "attempt", plan: secondPlan.locator, change: { kind: "cut", rule: valueRule } });
  ck.eq("S1 an attempt whose intent base moved installs a new plan", replaced.status, "next");
  const committed = replaced.status === "next" ? commitSimpleCut(replaced.head, documents, id, "attempt", valueRule) : replaced;
  ck.eq("S1 the replanned attempt commits", committed.status, "next");
  const reservationId = hex(100), reservation = next(reserveChange(head(), { v: 1, changeId: reservationId, attempt: "reserve", kind: "end-membership",
    receiptKey: endKey(reservationId), base: "5", deadline: at })).head;
  const moved = next(setOwner(reservation, alice)).head;
  ck.eq("S1 an attempt whose reservation base moved reserves at the new base", reserveChange(moved, { v: 1, changeId: reservationId, attempt: "reserve",
    kind: "end-membership", receiptKey: endKey(reservationId), base: "6", deadline: at }).status, "next");
}

function s2(ck: PolicyChangeCheck): void {
  const id = hex(2), end = encodePolicyChangeDocument({ v: 1, space, incarnation, changeId: id, kind: "end-membership", base: "5", revision: "6", at, affected: 0,
    obligations: [], decisions: [], decisionsServed: true, unresolved: [], person: alice, swept: true }, hex(201));
  const value = head("6", { ...emptyCut(), changes: { [changeKey(id)]: { kind: "end-membership", revision: "6", document: end.locator, open: false, person: alice } } }, { [ownerKey(alice)]: null });
  ck.eq("S2 a swept end refuses a sweep addition", extendEnd(value, { [end.name]: end.bytes }, { changeId: id, token: hex(202), sweep: [obligation(aliceEntity, lifecycle(1))] }).status, "no-commit");
}

function s3(ck: PolicyChangeCheck): void {
  const cutId = hex(3), valueRule = rule(cutId), plan = planned(head(), {}, { id: cutId, attempt: "a", kind: "cut", base: "5", change: { kind: "cut", rule: valueRule }, token: hex(301) });
  const cut = next(commitSimpleCut(next(plan.built).head, plan.documents, cutId, "a", valueRule));
  ck.eq("S3 a cut with no obligation or decision is closed at commit", cut.head.cut?.changes[changeKey(cutId)]?.open, false);
  const endId = hex(4), endPlan = planned(head(), {}, { id: endId, attempt: "b", kind: "end-membership", base: "5", change: { kind: "end-membership", person: alice }, token: hex(302) });
  const end = next(commitMembershipEnd(next(endPlan.built).head, endPlan.documents, { attempt: "b", changeId: endId, altered: [], obligations: [], decisions: [], unresolved: [], token: hex(303), at }));
  const swept = next(extendEnd(end.head, merged(endPlan.documents, end), { changeId: endId, token: hex(304), swept: true }));
  ck.eq("S3 the swept mark closes an otherwise finished end", swept.head.cut?.changes[changeKey(endId)]?.open, false);
}

function s4(ck: PolicyChangeCheck): void {
  const id = hex(5), unresolved = [agentEntity(2), agentEntity(3), agentEntity(4)], inputs = { token: hex(401), sha256: hex(401, 64) };
  const plan = planned(head(), {}, { id, attempt: "a", kind: "end-membership", base: "5", change: { kind: "end-membership", person: alice }, unresolved, token: hex(402) });
  const committed = next(commitMembershipEnd(next(plan.built).head, plan.documents, { attempt: "a", changeId: id, altered: [], obligations: [], decisions: [], unresolved, inputs, token: hex(403), at }));
  const documents = merged(plan.documents, committed);
  const resolved = extendEnd(committed.head, documents, { changeId: id, token: hex(404), results: [
    { principal: unresolved[0], kind: "obligations", obligations: [obligation(unresolved[0] ?? agentEntity(2), lifecycle(2))] },
    { principal: unresolved[1], kind: "decision" }, { principal: unresolved[2], kind: "unchanged" },
  ] });
  ck.eq("S4 resolving the last names does not require caller inputs", resolved.status, "next");
  ck.ok("S4 a resolution decision remains unserved", resolved.status === "next" && resolved.head.cut?.changes[changeKey(id)]?.open === true);
  ck.eq("S4 an obligation for another principal is refused", extendEnd(committed.head, documents, { changeId: id, token: hex(406), results: [
    { principal: unresolved[0], kind: "obligations", obligations: [obligation(agentEntity(9), lifecycle(9))] },
  ] }).status, "no-commit");
  ck.eq("S4 a call with no additions is unchanged", extendEnd(committed.head, documents, { changeId: id, token: hex(405) }).status, "unchanged");
}

function s5(ck: PolicyChangeCheck): void {
  const documents: Record<string, Uint8Array> = {}, changes: PolicyHeadState["changes"] = {};
  for (let n = 1; n <= 3; n++) {
    const id = hex(10 + n), obligationId = `${hex(510 + n)}.1`, doc = encodedCut(id, String(n + 5), [markedObligation(obligationId, agentEntity(n), lifecycle(n), { state: "open" })], hex(520 + n));
    documents[doc.name] = doc.bytes; changes[changeKey(id)] = { kind: "cut", revision: String(n + 5), document: doc.locator, open: true };
  }
  const first = `${hex(511)}.1`, settled = settle(head("8", { ...emptyCut(), changes }), documents, { token: hex(530), runs: [{ v: 1, lifecycle: lifecycle(1), ids: [first], step: "complete", ackAt: at, readSteps: true, missed: [] }] });
  ck.eq("S5 settling one of three cuts writes one document", settled.status === "next" ? Object.keys(settled.documents).length : settled.status, 1);
}

function s6(ck: PolicyChangeCheck): void {
  const reservations: PolicyHeadState["reservations"] = {};
  for (let n = 1; n <= 8; n++) reservations[reservationKey(hex(n))] = { v: 1, changeId: hex(n), attempt: `a${n}`, kind: "end-membership", receiptKey: endKey(hex(n)), base: "5", deadline: at };
  ck.eq("S6 the ninth reservation is full", reserveChange(head("5", { ...emptyCut(), reservations }),
    { v: 1, changeId: hex(9), attempt: "a9", kind: "end-membership", receiptKey: endKey(hex(9)), base: "5", deadline: at }).status, "full");
  const intents: PolicyHeadState["intents"] = {}, documents: Record<string, Uint8Array> = {};
  for (let n = 1; n <= 8; n++) {
    const id = hex(20 + n), plan = encodePolicyPlanDocument({ v: 1, space, incarnation, changeId: id, kind: "end-membership", base: "5", altered: [], reach: [], unresolved: [] }, hex(620 + n));
    documents[plan.name] = plan.bytes;
    intents[intentKey(id)] = { v: 1, changeId: id, attempt: `i${n}`, kind: "end-membership", receiptKey: endKey(id), base: "5", deadline: at,
      plan: plan.locator, change: { kind: "end-membership", person: alice } };
  }
  const ninth = hex(29), ninthPlan = encodePolicyPlanDocument({ v: 1, space, incarnation, changeId: ninth, kind: "end-membership", base: "5", altered: [], reach: [], unresolved: [] }, hex(629));
  const crowded = head("5", { ...emptyCut(), reservations: { [reservationKey(ninth)]: { v: 1, changeId: ninth, attempt: "i9", kind: "end-membership", receiptKey: endKey(ninth), base: "5", deadline: at } }, intents });
  ck.eq("S6 the ninth intent is full", installIntent(crowded, { ...documents, [ninthPlan.name]: ninthPlan.bytes },
    { changeId: ninth, attempt: "i9", plan: ninthPlan.locator, change: { kind: "end-membership", person: alice } }).status, "full");
}

function s7(ck: PolicyChangeCheck): void {
  const id = hex(20), obligationId = `${hex(601)}.1`, doc = encodedCut(id, "6", [markedObligation(obligationId, agentEntity(1), lifecycle(1), { state: "open" })], hex(602));
  const value = head("6", { ...emptyCut(), changes: { [changeKey(id)]: { kind: "cut", revision: "6", document: doc.locator, open: true } } });
  const complete = { v: 1 as const, lifecycle: lifecycle(1), ids: [obligationId], readSteps: true, step: "complete" as const, ackAt: at, missed: [] };
  const standing = cutStanding(value, { [doc.name]: doc.bytes }, { [lifecycle(1)]: complete }, id);
  ck.ok("S7 an unsettled complete run still waits for its last step", standing.status === "read" && standing.waiting.includes("purge") && !standing.inForce);
}

function s8(ck: PolicyChangeCheck): void {
  const endId = hex(30), cutId = hex(31), uid = lifecycle(1), resultId = `${hex(701)}.1`;
  const end = encodePolicyChangeDocument({ v: 1, space, incarnation, changeId: endId, kind: "end-membership", base: "4", revision: "5", at, affected: 1,
    obligations: [markedObligation(resultId, bobEntity, uid, { state: "confirmed", targetMissed: false })], decisions: [], decisionsServed: true, unresolved: [], person: alice, swept: true }, hex(702));
  const cut = encodedCut(cutId, "6", [], hex(703), { records: [], unresolved: [{ endId, principal: bobEntity }] });
  const later = encodedCut(hex(32), "7", [markedObligation(`${hex(704)}.1`, bobEntity, uid, { state: "open" })], hex(705));
  const changes = { [changeKey(endId)]: { kind: "end-membership" as const, revision: "5", document: end.locator, open: false, person: alice },
    [changeKey(cutId)]: { kind: "cut" as const, revision: "6", document: cut.locator, open: true }, [changeKey(hex(32))]: { kind: "cut" as const, revision: "7", document: later.locator, open: true } };
  const standing = cutStanding(head("7", { ...emptyCut(), changes }), { [end.name]: end.bytes, [cut.name]: cut.bytes, [later.name]: later.bytes }, {}, cutId);
  ck.ok("S8 a confirmed resolution remains satisfied after a later join", standing.status === "read" && !standing.waiting.includes("earlier-narrowing"));
}

function s9(ck: PolicyChangeCheck): void {
  const uid = lifecycle(1), first = encodedCut(hex(40), "6", [markedObligation(`${hex(801)}.1`, aliceEntity, uid, { state: "open" })], hex(803));
  const second = encodedCut(hex(41), "7", [markedObligation(`${hex(802)}.1`, bobEntity, uid, { state: "open" })], hex(804));
  const documents = { [first.name]: first.bytes, [second.name]: second.bytes };
  if (first.document.kind !== "cut" || second.document.kind !== "cut") throw new Error("cut fixture changed kind");
  const changes = { [changeKey(first.document.changeId)]: { kind: "cut" as const, revision: "6", document: first.locator, open: true },
    [changeKey(second.document.changeId)]: { kind: "cut" as const, revision: "7", document: second.locator, open: true } };
  const value = head("7", { ...emptyCut(), changes });
  const result = (run: () => Built | ReturnType<typeof cutStanding>): string => {
    try { return run().status; } catch { return "threw"; }
  };
  ck.eq("S9 settle answers unreadable for two principals on one lifecycle", result(() => settle(value, documents,
    { token: hex(805), runs: [{ v: 1, lifecycle: uid, ids: [first.document.obligations[0]?.id ?? "absent"], step: "complete", ackAt: at, readSteps: true, missed: [] }] })), "unreadable");
  const source = encodedCut(hex(42), "8", [], hex(806), { records: [{ lifecycle: uid, ids: [first.document.obligations[0]?.id ?? "absent"] }], unresolved: [] });
  if (source.document.kind !== "cut") throw new Error("standing fixture changed kind");
  const standingHead = head("8", { ...emptyCut(), changes: { ...changes, [changeKey(source.document.changeId)]: { kind: "cut", revision: "8", document: source.locator, open: true } } });
  ck.eq("S9 standing answers unreadable for two principals on one lifecycle", result(() => cutStanding(standingHead, { ...documents, [source.name]: source.bytes }, {}, source.document.changeId)), "unreadable");
  const endId = hex(43), end = encodePolicyChangeDocument({ v: 1, space, incarnation, changeId: endId, kind: "end-membership", base: "7", revision: "8", at, affected: 0,
    obligations: [], decisions: [], decisionsServed: true, unresolved: [], person: alice, swept: false }, hex(807));
  const endHead = head("8", { ...emptyCut(), changes: { ...changes, [changeKey(endId)]: { kind: "end-membership", revision: "8", document: end.locator, open: true, person: alice } } }, { [ownerKey(alice)]: null });
  ck.eq("S9 end extension answers unreadable for two principals on one lifecycle", result(() => extendEnd(endHead, { ...documents, [end.name]: end.bytes },
    { changeId: endId, token: hex(808), sweep: [obligation(agentEntity(9), uid)] })), "unreadable");
}

function s10(ck: PolicyChangeCheck): void {
  const over = "9".repeat(21), id = hex(50);
  let refused = false;
  try { reserveChange(head(over), { v: 1, changeId: id, attempt: "a", kind: "end-membership", receiptKey: endKey(id), base: over, deadline: at }); } catch { refused = true; }
  ck.ok("S10 reserve refuses a revision beyond 20 digits", refused);
}

function s11(ck: PolicyChangeCheck): void {
  const id = hex(60), first = rule(id), another: AccessRule = { ...rule(id), which: { kind: "channel", id: "other" } };
  const plan = planned(head(), {}, { id, attempt: "a", kind: "cut", base: "5", change: { kind: "cut", rule: first }, token: hex(901) });
  ck.eq("S11 commit refuses another rule than the intent", commitSimpleCut(next(plan.built).head, plan.documents, id, "a", another).status, "no-commit");
  const endId = hex(61), endPlan = planned(head(), {}, { id: endId, attempt: "b", kind: "end-membership", base: "5", change: { kind: "end-membership", person: alice }, token: hex(902) });
  const otherPlan = encodePolicyPlanDocument({ v: 1, space, incarnation, changeId: endId, kind: "end-membership", base: "5", altered: [], reach: [], unresolved: [] }, hex(904));
  ck.eq("S11 the same attempt refuses a plan naming another person", installIntent(next(endPlan.built).head, { ...endPlan.documents, [otherPlan.name]: otherPlan.bytes },
    { changeId: endId, attempt: "b", change: { kind: "end-membership", person: bob }, plan: otherPlan.locator }).status, "no-commit");
}

function s12(ck: PolicyChangeCheck): void {
  const oldest = hex(70), cutId = hex(71), waitId = `${hex(1001)}.1`;
  const end = encodePolicyChangeDocument({ v: 1, space, incarnation, changeId: oldest, kind: "end-membership", base: "4", revision: "5", at, affected: 1,
    obligations: [markedObligation(waitId, bobEntity, lifecycle(1), { state: "closed", targetMissed: false, close: hex(900), replacement: "refused" })],
    decisions: [], decisionsServed: true, unresolved: [], person: alice, swept: true }, hex(1003));
  const cut = encodedCut(cutId, "6", [], hex(1004), { records: [{ lifecycle: lifecycle(1), ids: [waitId] }], unresolved: [] });
  const standing = cutStanding(head("6", { ...emptyCut(), changes: { [changeKey(cutId)]: { kind: "cut", revision: "6", document: cut.locator, open: true } } }), { [cut.name]: cut.bytes }, {}, cutId);
  ck.eq("S12 a missing waited end is unreadable", standing.status, "unreadable");
  const named = head("6", { ...emptyCut(), changes: { [changeKey(oldest)]: { kind: "end-membership", revision: "5", document: end.locator, open: false, person: alice },
    [changeKey(cutId)]: { kind: "cut", revision: "6", document: cut.locator, open: true } } });
  ck.eq("S12 a retained end whose document is missing is unreadable", cutStanding(named, { [cut.name]: cut.bytes }, {}, cutId).status, "unreadable");
}

function s13(ck: PolicyChangeCheck): void {
  const endId = hex(80), middleId = hex(81), firstId = hex(82), waitId = `${hex(1101)}.1`;
  const end = encodePolicyChangeDocument({ v: 1, space, incarnation, changeId: endId, kind: "end-membership", base: "4", revision: "5", at, affected: 0,
    obligations: [], decisions: [], decisionsServed: true, unresolved: [], person: alice, swept: true }, hex(1102));
  const middle = encodedCut(middleId, "6", [markedObligation(waitId, bobEntity, lifecycle(1), { state: "closed", targetMissed: false, close: hex(900), replacement: "refused" })], hex(1103),
    { records: [], unresolved: [{ endId, principal: bobEntity }] });
  const firstOwn = `${hex(1105)}.1`, first = encodedCut(firstId, "7", [markedObligation(firstOwn, agentEntity(1), lifecycle(2), { state: "open" })], hex(1104),
    { records: [{ lifecycle: lifecycle(1), ids: [waitId] }, { lifecycle: lifecycle(2), ids: [firstOwn] }], unresolved: [] });
  const changes = { [changeKey(endId)]: { kind: "end-membership" as const, revision: "5", document: end.locator, open: false, person: alice },
    [changeKey(middleId)]: { kind: "cut" as const, revision: "6", document: middle.locator, open: false },
    [changeKey(firstId)]: { kind: "cut" as const, revision: "7", document: first.locator, open: true } };
  const built = settle(head("7", { ...emptyCut(), changes }), { [end.name]: end.bytes, [middle.name]: middle.bytes, [first.name]: first.bytes }, { token: hex(1106), servedRevision: "7", runs: [] });
  const retained = built.status === "next" ? Object.keys(built.head.cut?.changes ?? {}).sort() : [built.status];
  ck.eq("S13 a cut naming a second cut that names an end retains all three entries", retained,
    [changeKey(endId), changeKey(middleId), changeKey(firstId)].sort());
}

function s14(ck: PolicyChangeCheck): void {
  const uid = lifecycle(14), firstId = `${hex(1201)}.1`, secondId = `${hex(1202)}.1`, firstClose = hex(1203), secondClose = hex(1204);
  const first = encodedCut(hex(90), "6", [markedObligation(firstId, agentEntity(1), uid,
    { state: "closed", targetMissed: false, close: firstClose, replacement: "allowed" }, true)], hex(1205));
  const second = encodedCut(hex(91), "7", [markedObligation(secondId, agentEntity(1), uid,
    { state: "closed", targetMissed: false, close: secondClose, replacement: "allowed" }, true)], hex(1206));
  const changes = { [changeKey(first.document.changeId)]: { kind: "cut" as const, revision: "6", document: first.locator, open: false },
    [changeKey(second.document.changeId)]: { kind: "cut" as const, revision: "7", document: second.locator, open: false } };
  const documents = { [first.name]: first.bytes, [second.name]: second.bytes };
  const made = settle(head("7", { ...emptyCut(), changes }), documents,
    { token: hex(1207), runs: [], replaced: [{ lifecycle: uid, close: firstClose }] });
  ck.eq("S14 a delayed replacement result writes the retained first close", made.status, "next");
  const locators = made.status === "next" ? made.head.cut?.changes : undefined;
  ck.ok("S14 the delayed result changes only the first close", made.status === "next"
    && locators?.[changeKey(first.document.changeId)]?.document.sha256 !== first.locator.sha256
    && locators?.[changeKey(second.document.changeId)]?.document.sha256 === second.locator.sha256);
  const refused = encodePolicyChangeDocument({ ...first.document, obligations: first.document.obligations.map(row => ({ ...row,
    mark: { state: "closed" as const, targetMissed: false, close: firstClose, replacement: "refused" as const } })) }, hex(1208));
  ck.eq("S14 a refused close cannot be replaced", settle(head("6", { ...emptyCut(), changes: { [changeKey(first.document.changeId)]: {
    kind: "cut", revision: "6", document: refused.locator, open: false } } }), { [refused.name]: refused.bytes },
    { token: hex(1209), runs: [], replaced: [{ lifecycle: uid, close: firstClose }] }).status, "restart");
}

export const policyChangeCells: readonly (readonly [string, (ck: PolicyChangeCheck) => void])[] = [
  ["S1 moved bases replan the same attempt", s1], ["S2 a swept end accepts no sweep addition", s2], ["S3 every writer derives open", s3],
  ["S4 end resolution forms and inputs", s4], ["S5 settle writes only altered documents", s5], ["S6 room returns full", s6],
  ["S7 own standing uses settled marks", s7], ["S8 earlier standing survives a later join", s8], ["S9 ambiguous lifecycle principals are unreadable", s9],
  ["S10 revision width is bounded", s10], ["S11 intent change binds the commit", s11], ["S12 retained oldest end evidence", s12],
  ["S13 retained evidence is transitive", s13], ["S14 replacements bind lifecycle and close", s14],
];
