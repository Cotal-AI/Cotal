// Policy changes as documents: what one change stores, how later changes, results and runs meet on one lifecycle, and what a
// cut waits for. Every head comes from the shipped decoder and every state from the shipped builders, except where a cell says
// that it writes one by hand. Each cell carries its own control.
import { canonicalJson } from "@cotal-ai/core";
import type { AccessRule } from "../src/access-evaluator.js";
import {
  changeKey, commitCut, commitMembershipEnd, endKey, extendEnd, installIntent, ownerKey, policyOf, policyTransition, receiptKey, reserveChange, setOwner, settle,
  type Built, type EndResult, type PolicyHeadState,
} from "../src/channel-tag-policy-head.js";
import { decodeRegistrationHead, type RegistrationHead } from "../src/channel-tag-store.js";
import { issuanceFenceRead, releaseCheck } from "../src/cut-fence-reads.js";
import { cutStanding } from "../src/cut-standing.js";
import {
  encodePolicyChangeDocument, encodePolicyPlanDocument, openRecord, policyDocumentLocator, policyDocumentName,
  type PolicyDocumentBytes, type PolicyEntity,
} from "../src/policy-change-document.js";
import { advanceRun, parsePolicyLifecycleRun, startRun, type PolicyLifecycleRun, type PolicyRunStep } from "../src/policy-lifecycle-run.js";
import { completeRun, INCARNATION, policyChangeFixture, runSteps, sweepOrdinary, type TestRequest } from "./_policy-change-fixture.js";

export type PolicyChangeCheck = { eq(label: string, actual: unknown, expected: unknown): void; ok(label: string, condition: boolean): void };
type Ck = PolicyChangeCheck;
type Obligation = Parameters<typeof commitCut>[2]["obligations"][number];
type FenceSubject = Parameters<typeof issuanceFenceRead>[2];
type CutEdit = { obligations?: readonly Obligation[]; decisions?: readonly PolicyEntity[] };
type EndEdit = CutEdit & { person?: string; reach?: readonly PolicyEntity[]; unresolved?: readonly PolicyEntity[] };

const SPACE = "documentspace", AT = 1_700_000_000_000, RECORD_LIMIT = 262_144, HEADROOM = 100_000;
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
const range = (count: number): number[] => Array.from({ length: count }, (_, index) => index + 1);
const personOf = (id: string): PolicyEntity => ({ kind: "person", id });
const agentOf = (n: number): PolicyEntity => ({ kind: "agent", id: agent(n) });

const alice = person(1), bob = person(2), carol = person(3), dave = person(4);
const ALICE = personOf(alice), BOB = personOf(bob), TARGET = agentOf(1);
const EMPTY: PolicyHeadState = { rules: {}, receipts: {}, reservations: {}, intents: {}, changes: {} };
const INPUTS = { token: hex(91), sha256: hex(91, 64) };
const POSITION = { incarnation: INCARNATION, sequence: 7 };
const OWN = ["eviction", "consumer", "purge"];

const encoded = (text: string): Uint8Array => new TextEncoder().encode(text);
const without = <T>(table: Readonly<Record<string, T>>, key: string): Record<string, T> => Object.fromEntries(Object.entries(table).filter(([name]) => name !== key));
const namesOf = ({ obligations = [], decisions = [] }: CutEdit): PolicyEntity[] =>
  [...new Map([...obligations.map(row => row.principal), ...decisions].map((who): [string, PolicyEntity] => [`${who.kind}.${who.id}`, who])).values()];

/** One change's work on lifecycle n. */
function obligation(principal: PolicyEntity, n: number, edit: Partial<Obligation> = {}): Obligation {
  return { principal, lifecycle: lifecycle(n), superseded: [credential(n)], replace: false, readSteps: true, ...edit };
}
const narrowed = (principal: PolicyEntity, ...obligations: Obligation[]): EndResult => ({ principal, kind: "obligations", obligations });

function ruleFor(n: number): AccessRule {
  return { v: 1, id: hex(n), who: { kind: "agent", id: TARGET.id }, action: "read", which: { kind: "channel", id: "work.pay" }, effect: "may-not",
    author: { kind: "person", id: alice }, authorOwner: alice, reach: "owner", spaceOwnerTags: false, createdAt: AT };
}

/** Whether a call throws one of the policy modules' own refusals. Another error is a fault of the cell and goes on. */
function refused(run: () => unknown): boolean {
  try { run(); return false; }
  catch (error) { if (error instanceof Error && error.message.startsWith("policy-")) return true; throw error; }
}

function readHead(value: unknown): RegistrationHead {
  const read = decodeRegistrationHead(encoded(JSON.stringify(value)), SPACE, 1);
  if (read === undefined) throw new Error("the head does not read back");
  return read.head;
}

/** One space with its documents and the shipped builders. Change n has the id hex(n), one attempt and, for a cut, one request of Alice's. */
function world(extra: Record<string, unknown> = {}) {
  const fixture = policyChangeFixture(SPACE), { documents, nextToken, keep, reserve, install, documentOf, recordOf } = fixture;
  const start = readHead({ v: 1, space: SPACE, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: 5, agents: {}, registrations: {}, fence: 0, policyVersion: 1,
    members: Object.fromEntries([alice, bob, carol].map(id => [ownerKey(id), `interval-${id}`])), incarnation: INCARNATION, policy: { v: 1, revision: "5", assignments: [] }, cut: EMPTY, ...extra });
  const landed = (built: Built): RegistrationHead => readHead(keep(built));
  const requestOf = (head: RegistrationHead, n: number) => ({ changeId: hex(n), attempt: `attempt-${n}`, base: policyOf(head).revision });
  const cutRequest = (head: RegistrationHead, n: number, edit: CutEdit = {}): TestRequest => ({ ...requestOf(head, n), receiptKey: receiptKey(ALICE, `req-${n}`),
    change: { kind: "cut", rule: ruleFor(n) }, altered: namesOf(edit), reach: [TARGET], unresolved: [] });
  const endRequest = (head: RegistrationHead, n: number, edit: EndEdit = {}): TestRequest => ({ ...requestOf(head, n), receiptKey: endKey(hex(n)),
    change: { kind: "end-membership", person: edit.person ?? bob }, altered: namesOf(edit), reach: edit.reach ?? [personOf(edit.person ?? bob)], unresolved: edit.unresolved ?? [] });
  const opened = (head: RegistrationHead, request: TestRequest): RegistrationHead => landed(install(landed(reserve(head, request)), request));
  const cutInput = (head: RegistrationHead, n: number, edit: CutEdit = {}): Parameters<typeof commitCut>[2] => {
    const rule = ruleFor(n), altered = namesOf(edit);
    return { attempt: `attempt-${n}`, changeId: hex(n), rule, audit: { v: 1, seq: (head.auditSeq ?? 0) + 1, op: "write", writer: ALICE, at: AT + 1, before: null, after: rule },
      receipt: { v: 1, caller: ALICE, requestId: `req-${n}`, inputDigest: hex(1, 64), target: TARGET.id, ruleId: hex(n), revision: String(BigInt(policyOf(head).revision) + 1n),
        changed: altered.length > 0, affected: altered.length, at: AT + 2 },
      altered, obligations: edit.obligations ?? [], decisions: edit.decisions ?? [], token: nextToken() };
  };
  const endInput = (n: number, edit: EndEdit = {}): Parameters<typeof commitMembershipEnd>[2] => ({ attempt: `attempt-${n}`, changeId: hex(n), altered: namesOf(edit), obligations: edit.obligations ?? [],
    decisions: edit.decisions ?? [], unresolved: edit.unresolved ?? [], ...((edit.unresolved ?? []).length === 0 ? {} : { inputs: INPUTS }), token: nextToken(), at: AT + 3 });
  const cutBuilt = (head: RegistrationHead, n: number, edit: CutEdit = {}): Built => {
    const open = opened(head, cutRequest(head, n, edit));
    return commitCut(open, documents, cutInput(open, n, edit));
  };
  const cut = (head: RegistrationHead, n: number, edit: CutEdit = {}): RegistrationHead => landed(cutBuilt(head, n, edit));
  const end = (head: RegistrationHead, n: number, edit: EndEdit = {}): RegistrationHead =>
    landed(commitMembershipEnd(opened(head, endRequest(head, n, edit)), documents, endInput(n, edit)));
  const extended = (head: RegistrationHead, n: number, { sweep, swept, results }: { sweep?: readonly Obligation[]; swept?: true; results?: readonly EndResult[] },
    held: PolicyDocumentBytes = documents): Built => {
    const changeId = hex(n), token = nextToken(), person = head.cut?.changes[changeKey(changeId)]?.person;
    if (!person) throw new Error("fixture expected an ordinary end");
    const lifecycles = new Map((sweep ?? []).map(row => [row.lifecycle, person]));
    const agents = new Map((sweep ?? []).filter(row => row.principal.kind === "agent").map(row => [row.principal.id, person]));
    return extendEnd(head, held, { changeId, token, results, keys: sweep === undefined && swept === undefined ? [] : [{ person, sweep, swept }] },
      new Map(), { lifecycles, agents });
  };
  const resolve = (head: RegistrationHead, n: number, ...results: EndResult[]): RegistrationHead => landed(extended(head, n, { results }));
  const sweep = (head: RegistrationHead, n: number): RegistrationHead => landed(sweepOrdinary(head, documents, { changeId: hex(n), token: nextToken() }));
  const finishedEnd = (head: RegistrationHead, n: number): RegistrationHead => {
    const swept = sweep(end(readmitted(head, person(n)), n, { person: person(n) }), n);
    const pruned = settle(swept, documents, { token: nextToken(), runs: [] });
    return pruned.status === "unchanged" ? swept : landed(pruned);
  };
  const runOf = (head: RegistrationHead, n: number, stored?: PolicyLifecycleRun, late: readonly string[] = []): PolicyLifecycleRun => completeRun(recordOf(head, lifecycle(n)), stored, late);
  const settled = (head: RegistrationHead, edit: Partial<Parameters<typeof settle>[2]>, held: PolicyDocumentBytes = documents): Built =>
    settle(head, held, { token: nextToken(), runs: [], ...edit });
  const taken = (head: RegistrationHead, run: PolicyLifecycleRun): RegistrationHead => landed(settled(head, { runs: [run] }));
  const close = (head: RegistrationHead, ...lifecycles: number[]): RegistrationHead => landed(settled(head, { runs: lifecycles.map(n => runOf(head, n)) }));
  const standing = (head: RegistrationHead, n: number, runs: Readonly<Record<string, PolicyLifecycleRun>> = {}, held: PolicyDocumentBytes = documents) => cutStanding(head, held, runs, hex(n));
  const waiting = (head: RegistrationHead, n: number, ...runs: PolicyLifecycleRun[]): unknown => {
    const found = standing(head, n, Object.fromEntries(runs.map(run => [run.lifecycle, run])));
    return found.status === "read" ? [...found.waiting] : found.status;
  };
  const entry = (head: RegistrationHead, n: number): PolicyHeadState["changes"][string] => {
    const found = head.cut?.changes[changeKey(hex(n))];
    if (found === undefined) throw new Error(`the head holds no change ${n}`);
    return found;
  };
  const marks = (head: RegistrationHead, n: number) => documentOf(head, hex(n)).obligations.map(row => row.mark);
  const states = (head: RegistrationHead, ...changes: number[]): string[] => changes.flatMap(n => marks(head, n).map(mark => mark.state));
  const fence = (head: RegistrationHead, subject: FenceSubject, held: PolicyDocumentBytes = documents) => issuanceFenceRead({ head, position: POSITION }, held, subject);
  return { documents, nextToken, reserve, install, documentOf, recordOf, start, landed, cutRequest, endRequest, opened, cutInput, endInput, cutBuilt, cut, end, extended, resolve, sweep,
    finishedEnd, runOf, settled, taken, close, standing, waiting, entry, marks, states, fence };
}
const changesOf = (head: RegistrationHead): string[] => Object.keys(head.cut?.changes ?? {}).sort();
const keysOf = (...changes: number[]): string[] => changes.map(n => changeKey(hex(n))).sort();
const sizeOf = (head: RegistrationHead): number => Buffer.byteLength(JSON.stringify(head));
const cutOf = (head: RegistrationHead): PolicyHeadState => { if (head.cut === undefined) throw new Error("the head has no cut state"); return head.cut; };
const agentSubject = (n: number, owner = alice): FenceSubject => ({ kind: "agent", record: { agentUid: agent(n), owner }, chain: { v: 1, agentUid: agent(n), startChain: [] } });
const readmitted = (head: RegistrationHead, id: string): RegistrationHead => readHead({ ...head, members: { ...head.members, [ownerKey(id)]: "interval-again" } });

function sizesCell(ck: Ck): void {
  const lengths: number[] = [];
  for (const count of [9, 100]) {
    const w = world(), half = Math.ceil(count / 2), committed = w.cut(w.start, 1, { obligations: range(count).map(n => obligation(agentOf(n), n)) });
    const first = w.close(committed, ...range(half));
    ck.eq(`${count} lifecycles: the first batch closes its own and no other`, w.states(first, 1), range(count).map(n => n <= half ? "closed" : "open"));
    ck.eq(`${count} lifecycles: the change is open until the last one closes`, w.entry(first, 1).open, true);
    const done = w.close(first, ...range(count).slice(half));
    ck.eq(`${count} lifecycles: the second batch finishes the change`, [w.states(done, 1).filter(state => state === "closed").length, w.entry(done, 1).open], [count, false]);
    const entry = w.entry(committed, 1), stored = w.documents[policyDocumentName(hex(1), entry.document)];
    lengths.push(JSON.stringify(entry).length);
    console.log(`CHANGE-SIZE lifecycles=${count} document=${stored?.length} head=${sizeOf(committed)} limit=${RECORD_LIMIT}`);
    ck.ok(`${count} lifecycles: the head keeps ${HEADROOM} bytes of room in one record`, RECORD_LIMIT - sizeOf(committed) >= HEADROOM);
  }
  ck.eq("the head's entry has the same length for 9 and for 100 lifecycles", lengths[0], lengths[1]);
}

function lateAdditionCell(ck: Ck): void {
  const w = world(), uid = lifecycle(1), first = w.cut(w.start, 1, { obligations: [obligation(TARGET, 1, { replace: true, readSteps: false })] }), run = w.runOf(first, 1);
  const addition = { obligations: [obligation(TARGET, 1, { superseded: [credential(2)] })] }, joined = w.cut(first, 2, addition);
  const late = w.taken(joined, run), record = w.recordOf(late, uid);
  ck.eq("an addition before the closing write: only the run's own id is confirmed", w.states(late, 1, 2), ["confirmed", "open"]);
  ck.eq("the record stays open with the later target, and is confirmed just below the addition", [record.ids.length, record.target, record.enforced], [2, "7", "6"]);
  ck.eq("the refused replacement, the read steps and both credentials stay", [record.replace, record.readSteps, record.superseded], [false, true, [credential(1), credential(2)]]);
  ck.eq("control: before that write the record was confirmed below the first change", w.recordOf(joined, uid).enforced, "5");
  const own = w.recordOf(w.cut(w.taken(first, run), 2, addition), uid);
  ck.eq("an addition after the closing write opens a record of its own", [own.ids.length, own.target, own.enforced, own.superseded], [1, "7", "6", [credential(2)]]);

  const pending = w.end(w.start, 3, { unresolved: [TARGET] }), result = narrowed(TARGET, obligation(TARGET, 1));
  const open = w.opened(pending, w.cutRequest(pending, 4, addition)), between = w.resolve(open, 3, result);
  const both = w.recordOf(w.landed(commitCut(between, w.documents, w.cutInput(between, 4, addition))), uid);
  ck.eq("a result that lands between a cut's intent and its commit is not overwritten by the commit", [both.ids.length, both.target, both.enforced, both.superseded], [2, "7", "5", [credential(1), credential(2)]]);

  const newer = w.cut(pending, 5, { obligations: [obligation(TARGET, 1, { superseded: [credential(5)] })] }), newerRun = w.runOf(newer, 1);
  const before = w.taken(w.resolve(newer, 3, result), newerRun), after = w.recordOf(w.resolve(w.taken(newer, newerRun), 3, result), uid);
  ck.eq("a result of an older revision before the closing write: the run confirms its own id only", w.states(before, 5, 3), ["confirmed", "open"]);
  ck.eq("and the later target stays while the confirmation goes below the older revision", [w.recordOf(before, uid).target, w.recordOf(before, uid).enforced], ["7", "5"]);
  ck.eq("the same result after the closing write opens a record at its own revision", [after.ids.length, after.target, after.enforced], [1, "6", "5"]);

  const ended = w.end(w.start, 6, { obligations: [obligation(BOB, 6)] }), again = { sweep: [obligation(BOB, 6, { superseded: [credential(60)] })] };
  ck.eq("an addition at the same revision before the closing write is refused, because the record is open", w.extended(ended, 6, again).status, "no-commit");
  const reopened = w.recordOf(w.landed(w.extended(w.close(ended, 6), 6, again)), lifecycle(6));
  ck.eq("after the closing write it opens a record at that revision", [reopened.ids.length, reopened.target, reopened.enforced, reopened.superseded], [1, "6", "5", [credential(60)]]);
}

function joinsCell(ck: Ck): void {
  const w = world(), uid = lifecycle(1), one = w.cut(w.start, 1, { obligations: [obligation(TARGET, 1, { readSteps: false })] }), run1 = w.runOf(one, 1, undefined, w.recordOf(one, uid).ids);
  const two = w.cut(one, 2, { obligations: [obligation(TARGET, 1)] }), run2 = w.runOf(two, 1, run1);
  const three = w.cut(two, 3, { obligations: [obligation(TARGET, 1)] }), exact = w.runOf(three, 1, run2), firstId = w.recordOf(one, uid).ids;
  const enforced = (head: RegistrationHead): string => w.recordOf(head, uid).enforced;
  ck.eq("the first run did no read steps, and the later ones do", [run1.readSteps, run2.readSteps, exact.readSteps], [false, true, true]);
  const a = w.taken(three, run1), b = w.taken(a, run2), c = w.taken(three, run2);
  ck.eq("run 1 settled late confirms its own id, although the record needs read steps since", [w.states(a, 1, 2, 3), enforced(a)], [["confirmed", "open", "open"], "6"]);
  ck.eq("then run 2 confirms both of its ids", [w.states(b, 1, 2, 3), enforced(b)], [["confirmed", "confirmed", "open"], "7"]);
  ck.eq("run 2 settled first does the same", [w.states(c, 1, 2, 3), enforced(c)], [["confirmed", "confirmed", "open"], "7"]);
  ck.eq("and run 1 after it restarts, because it leaves out an id that is confirmed", w.settled(c, { runs: [run1] }).status, "restart");
  const token = hex(700), closed = w.landed(w.settled(b, { token, runs: [exact] }));
  ck.eq("the exact run closes all three with one close; only the first id carries the miss of run 1", [1, 2, 3].flatMap(n => w.marks(closed, n)),
    [true, false, false].map(targetMissed => ({ state: "closed", targetMissed, close: token, replacement: "refused" })));
  ck.eq("a join and a new run keep a miss for its own id", [run1.missed, run2.missed, exact.missed], [firstId, firstId, firstId]);
  ck.eq("no record is open after the close", openRecord([1, 2, 3].map(n => w.documentOf(closed, hex(n))), uid), undefined);

  const other = w.cut(three, 4, { obligations: [obligation(agentOf(2), 2)] }), foreign = w.recordOf(other, lifecycle(2)).ids;
  const bad: [string, PolicyLifecycleRun][] = [["names an id of another lifecycle", { ...exact, ids: [...exact.ids, ...foreign].sort() }], ["is not complete", { ...exact, step: "purge" }],
    ["skipped the read steps that its ids need", { ...exact, readSteps: false }], ["is of a lifecycle with no open record", { ...exact, lifecycle: lifecycle(9) }]];
  for (const [label, run] of bad) ck.eq(`a run that ${label} is refused`, w.settled(other, { runs: [run] }).status, "restart");
  ck.eq("two runs of one lifecycle in one call are refused", w.settled(other, { runs: [exact, exact] }).status, "restart");
  ck.eq("control: the exact run on that head is taken", w.settled(other, { runs: [exact] }).status, "next");
}

function noEarlyReplacementCell(ck: Ck): void {
  const w = world(), ended = w.end(w.start, 1, { obligations: [obligation(BOB, 1)] }), run = w.runOf(ended, 1);
  const joined = w.cut(readmitted(ended, bob), 2, { obligations: [obligation(BOB, 1, { replace: true })] }), late = w.taken(joined, run);
  ck.eq("before the logical close no obligation says anything about a replacement", [...w.marks(late, 1), ...w.marks(late, 2)], [{ state: "confirmed", targetMissed: false }, { state: "open" }]);
  const token = hex(701), closed = w.landed(w.settled(late, { token, runs: [w.runOf(late, 1)] })), mark = { state: "closed", targetMissed: false, close: token, replacement: "refused" };
  ck.eq("at the close the change that refuses one decides for both", [...w.marks(closed, 1), ...w.marks(closed, 2)], [mark, mark]);
  const alone = w.cut(w.start, 2, { obligations: [obligation(BOB, 1, { replace: true })] });
  ck.eq("control: the later change alone is allowed one at its close", w.marks(w.landed(w.settled(alone, { token, runs: [w.runOf(alone, 1)] })), 2), [{ ...mark, replacement: "allowed" }]);
}

function planFenceCell(ck: Ck): void {
  const w = world(), edit = { obligations: [obligation(TARGET, 1)] }, wider = { ...edit, decisions: [agentOf(2)] }, request = w.cutRequest(w.start, 1, edit), subject = agentSubject(1);
  const reserved = w.landed(w.reserve(w.start, request)), planned = w.landed(w.install(reserved, request)), replaced = w.landed(w.install(planned, w.cutRequest(w.start, 1, wider)));
  ck.eq("a reservation alone fences nobody", w.fence(reserved, subject).answer, "clear");
  ck.eq("a reservation alone commits nothing", commitCut(reserved, w.documents, w.cutInput(reserved, 1, edit)).status, "no-commit");
  ck.eq("the installed plan fences, and so does the plan that replaces it", [w.fence(planned, subject).answer, w.fence(replaced, subject).answer], ["fenced", "fenced"]);
  ck.eq("a commit that alters other principals than its plan must plan again", commitCut(replaced, w.documents, w.cutInput(replaced, 1, edit)).status, "replan");
  ck.eq("control: with the plan's principals it commits", commitCut(replaced, w.documents, w.cutInput(replaced, 1, wider)).status, "next");
  ck.eq("control: the first plan commits with its own principals", commitCut(planned, w.documents, w.cutInput(planned, 1, edit)).status, "next");
}

function endCell(ck: Ck): void {
  const w = world(), [x, y, z] = [agentOf(2), agentOf(3), agentOf(4)], ended = w.end(w.start, 1, { obligations: [obligation(BOB, 1)], unresolved: [x, y, z] });
  ck.eq("an end stores the names it could not compare and the inputs for them", [w.documentOf(ended, hex(1)).unresolved, w.documentOf(ended, hex(1)).inputs], [[x, y, z], INPUTS]);
  const two = w.resolve(ended, 1, narrowed(x, obligation(x, 2)), { principal: y, kind: "decision" }), partly = w.documentOf(two, hex(1));
  ck.eq("two results in one write", [partly.unresolved, partly.inputs, partly.obligations.map(row => [row.lifecycle, row.from]), partly.decisions, partly.decisionsServed],
    [[z], INPUTS, [[lifecycle(1), "commit"], [lifecycle(2), "resolution"]], [{ principal: y, from: "resolution" }], false]);
  const all = w.resolve(two, 1, { principal: z, kind: "unchanged" }), last = w.documentOf(all, hex(1));
  ck.eq("the inputs go with the last name", [last.unresolved, Object.hasOwn(last, "inputs"), last.obligations.length, policyOf(all).revision], [[], false, 2, "6"]);
  const request = w.endRequest(w.start, 1, { reach: [BOB, x], unresolved: [x] });
  ck.ok("a plan that leaves an agent of the ended person unresolved is refused", refused(() => w.install(w.landed(w.reserve(w.start, request)), request)));

  const own = obligation(agentOf(5), 5), sweepOf = (head: RegistrationHead, ...sweep: Obligation[]): string => w.extended(head, 1, { sweep }).status;
  const swept = w.landed(w.extended(all, 1, { sweep: [own, obligation(BOB, 6)] }));
  ck.eq("a sweep adds a list in one write", w.documentOf(swept, hex(1)).obligations.slice(2).map(row => [row.lifecycle, row.from]), [[lifecycle(5), "sweep"], [lifecycle(6), "sweep"]]);
  ck.eq("a sweep leaves a lifecycle with an open record alone, and takes it once that is closed", [sweepOf(all, obligation(BOB, 1)), sweepOf(w.close(all, 1), obligation(BOB, 1))], ["no-commit", "next"]);
  ck.eq("a sweep that names a lifecycle twice, allows a replacement or needs no read steps is refused",
    [sweepOf(all, own, own), sweepOf(all, { ...own, replace: true }), sweepOf(all, { ...own, readSteps: false })], ["no-commit", "no-commit", "no-commit"]);
  ck.eq("a sweep of a lifecycle that a result in the same call opens is refused", w.extended(ended, 1, { results: [narrowed(x, obligation(x, 5))], sweep: [own] }).status, "no-commit");
  ck.eq("a sweep never comes with the swept mark", w.extended(all, 1, { sweep: [own], swept: true }).status, "no-commit");
  const decided = w.end(w.start, 1, { decisions: [agentOf(5)] });
  ck.eq("a sweep takes a new lifecycle of an agent that the commit listed as a decision", sweepOf(decided, own), "next");
  const back = readmitted(all, bob);
  ck.eq("after a readmission a sweep adds nothing, and the end can still be marked swept", [sweepOf(back, own), w.extended(back, 1, { swept: true }).status], ["no-commit", "next"]);
  const later = w.end(readmitted(ended, bob), 7);
  ck.eq("a later end of the same person marks the earlier one only", [w.entry(later, 1).later, w.entry(later, 7).later], [true, undefined]);
  ck.eq("the earlier end then adds nothing by its sweep, but takes the mark, and its results go on", [sweepOf(later, own), w.extended(later, 1, { swept: true }).status,
    w.extended(later, 1, { results: [narrowed(x, obligation(x, 2))] }).status], ["no-commit", "next", "next"]);
  ck.ok("an end refuses a result for a principal that its plan does not alter",
    refused(() => commitMembershipEnd(w.opened(w.start, w.endRequest(w.start, 8)), w.documents, { ...w.endInput(8), decisions: [x] })));
}

function waitsCell(ck: Ck): void {
  const w = world(), older = w.cut(w.start, 1, { obligations: [obligation(TARGET, 1)] }), both = w.cut(older, 2, { obligations: [obligation(agentOf(2), 2)] }), own = w.close(both, 2);
  ck.eq("beside an older open record: its own steps and the earlier one, then the earlier one, then nothing", [w.waiting(both, 2), w.waiting(own, 2), w.waiting(w.close(own, 1), 2)],
    [[...OWN, "earlier-narrowing"], ["earlier-narrowing"], []]);
  ck.eq("the older cut never waits for the later one", w.waiting(w.close(both, 1), 1), []);
  const shared = w.cut(older, 2, { obligations: [obligation(TARGET, 1)] });
  ck.eq("on a lifecycle that it shares with an older change a cut names its own steps only", [w.waiting(shared, 2), w.waiting(w.close(shared, 1), 2)], [OWN, []]);
  const unswept = w.cut(w.end(w.start, 1), 2);
  ck.eq("an older end that only waits for its sweep holds nothing back", [w.entry(unswept, 1).open, w.waiting(unswept, 2)], [true, []]);
  const decided = w.cut(w.cut(w.start, 1, { decisions: [agentOf(2)] }), 2);
  ck.eq("an older change's own decision holds that change only", [w.waiting(decided, 1), w.waiting(decided, 2)], [["decision"], []]);
  ck.eq("until its revision is served", [w.settled(decided, { servedRevision: "5" }).status, w.waiting(w.landed(w.settled(decided, { servedRevision: "6" })), 1)], ["unchanged", []]);
  ck.eq("the head's own revision counts as served, and one that no head has committed yet does not", [policyOf(decided).revision, w.waiting(w.landed(w.settled(decided, { servedRevision: "7" })), 1), w.settled(decided, { servedRevision: "8" }).status], ["7", [], "restart"]);
  ck.eq("a change committed later is never counted", w.waiting(w.cut(w.cut(w.start, 1), 2, { obligations: [obligation(TARGET, 1)] }), 1), []);

  const pending = w.end(w.start, 1, { unresolved: [TARGET] }), beside = w.cut(w.cut(pending, 2, { obligations: [obligation(TARGET, 1)] }), 3), closed = w.close(beside, 1);
  ck.eq("a principal unresolved at the commit holds the cut, also when the open record beside it is closed", [w.waiting(beside, 3), w.waiting(closed, 3)], [["earlier-narrowing"], ["earlier-narrowing"]]);
  const joined = w.resolve(beside, 1, narrowed(TARGET, obligation(TARGET, 1)));
  ck.eq("resolved into the open record: until that record is closed", [w.waiting(joined, 3), w.waiting(w.close(joined, 1), 3)], [["earlier-narrowing"], []]);
  ck.eq("resolved as unchanged: no longer", w.waiting(w.resolve(closed, 1, { principal: TARGET, kind: "unchanged" }), 3), []);
  const decision = w.resolve(closed, 1, { principal: TARGET, kind: "decision" });
  ck.eq("resolved as a decision: until it is served", [w.waiting(decision, 3), w.waiting(w.landed(w.settled(decision, { servedRevision: "6" })), 3)], [["earlier-narrowing"], []]);
}

function repeatedAnswerCell(ck: Ck): void {
  const w = world(), edit = { obligations: [obligation(TARGET, 1, { replace: true }), obligation(agentOf(2), 2)], decisions: [agentOf(3)] };
  const done = w.landed(w.settled(w.close(w.cut(w.start, 1, edit), 1, 2), { servedRevision: "6" })), answer = w.standing(done, 1);
  ck.eq("the finished cut's answer", answer, { status: "read", affected: 3, reissued: 0, targetMissed: false, waiting: [], inForce: true });
  ck.eq("the cut is finished and its entry stays for its receipt", [w.entry(done, 1).open, changesOf(done)], [false, keysOf(1)]);
  const later = w.cut(done, 2, { obligations: [obligation(TARGET, 1)] });
  ck.eq("the same answer while a later change works on the same lifecycle, and after it", [w.standing(later, 1), w.standing(w.close(later, 1), 1)], [answer, answer]);
  ck.eq("control: the later change has its own answer", w.waiting(later, 2), OWN);
}

function damageCell(ck: Ck): void {
  const w = world(), head = w.cut(w.end(w.start, 1, { unresolved: [agentOf(2)] }), 2, { obligations: [obligation(TARGET, 1)] }), run = w.runOf(head, 1), open = w.opened(head, w.cutRequest(head, 3));
  const source = w.documentOf(open, hex(2)), name = policyDocumentName(hex(2), w.entry(open, 2).document), bytes = w.documents[name];
  if (bytes === undefined) throw new Error("the fixture stores no such document");
  /** The head with change 2 naming these bytes by their true digest, for a document no builder would write. */
  const placed = (content: Uint8Array): [RegistrationHead, PolicyDocumentBytes] => {
    const document = policyDocumentLocator(w.nextToken(), content), cut = cutOf(open);
    return [readHead({ ...open, cut: { ...cut, changes: { ...cut.changes, [changeKey(hex(2))]: { ...w.entry(open, 2), document } } } }), { ...w.documents, [policyDocumentName(hex(2), document)]: content }];
  };
  const answers = (on: RegistrationHead, held: PolicyDocumentBytes): unknown[] => {
    const read = w.fence(on, agentSubject(1), held);
    return [w.settled(on, { runs: [run] }, held).status, w.extended(on, 1, { sweep: [obligation(BOB, 9)] }, held).status, commitCut(on, held, w.cutInput(on, 3)).status,
      w.standing(on, 2, {}, held).status, read.answer === "fenced" ? read.why : read.answer];
  };
  ck.eq("control: the document placed again as it was is read by every reader and builder", answers(...placed(encoded(canonicalJson(source)))), ["next", "next", "next", "read", "reached"]);
  const damaged: [string, [RegistrationHead, PolicyDocumentBytes]][] = [
    ["missing", [open, without(w.documents, name)]],
    ["altered by one byte", [open, { ...w.documents, [name]: Uint8Array.from(bytes, (byte, index) => index === bytes.length - 2 ? byte ^ 1 : byte) }]],
    ["of another space", placed(encoded(canonicalJson({ ...source, space: "otherspace" })))], ["of another incarnation", placed(encoded(canonicalJson({ ...source, incarnation: "other" })))],
    ["of another change", placed(encoded(canonicalJson({ ...source, changeId: hex(9) })))], ["of another revision", placed(encoded(canonicalJson({ ...source, revision: "9" })))],
    ["in another byte form", placed(encoded(JSON.stringify(source, null, 1)))],
  ];
  for (const [label, [on, held]] of damaged) ck.eq(`a document that is ${label} is refused by every reader and builder`, answers(on, held), ["unreadable", "unreadable", "unreadable", "unreadable", "unreadable-document"]);

  const ending = w.opened(head, w.endRequest(head, 4, { person: carol }));
  ck.eq("a membership still ends while another change's document is missing", commitMembershipEnd(ending, without(w.documents, name), w.endInput(4)).status, "next");
  const plan = cutOf(open).intents[Object.keys(cutOf(open).intents)[0] ?? ""]?.plan;
  if (plan === undefined) throw new Error("the head holds no intent");
  const planless = without(w.documents, policyDocumentName(hex(3), plan)), refusal = { status: "unreadable", changeId: hex(3) };
  ck.eq("a commit whose own plan is missing is refused", commitCut(open, planless, w.cutInput(open, 3)), refusal);
  const reserved = w.landed(w.reserve(head, w.cutRequest(head, 3))), input = { changeId: hex(3), attempt: "attempt-3", change: { kind: "cut", rule: ruleFor(3) }, plan } as const;
  ck.eq("a plan that is not among the documents is not installed; beside it the plan that is", [installIntent(reserved, planless, input), installIntent(reserved, w.documents, input).status], [refusal, "next"]);
}

function restoredHeadCell(ck: Ck): void {
  const w = world(), edit = { obligations: [obligation(TARGET, 1)] }, lost = w.cut(w.start, 1, edit), lostRun = w.runOf(lost, 1), again = w.cut(w.start, 1, edit), record = w.recordOf(again, lifecycle(1));
  ck.ok("the change made again on a restored head has new obligation ids", !record.ids.some(id => lostRun.ids.includes(id)));
  ck.eq("the run of the lost time is not resumed for them", startRun(lostRun, record), { v: 1, lifecycle: lifecycle(1), ids: record.ids, readSteps: true, step: "revoke", ackAt: null, missed: [] });
  ck.eq("and it settles nothing, while their own run does", [w.settled(again, { runs: [lostRun] }).status, w.settled(again, { runs: [w.runOf(again, 1)] }).status], ["restart", "next"]);
}

function roomCell(ck: Ck): void {
  const w = world(), fillerId = (n: number): number => 1000 + n;
  /** A head with `count` ends of Carol and, independently, any number of cut entries. */
  const filled = (count: number, finished = 0): RegistrationHead => {
    const rows = range(count).map((n): [string, unknown] => {
      const id = hex(fillerId(n)), revision = String(n + 5), open = n <= count - finished, work = n === 2;
      const document = encodePolicyChangeDocument({ v: 1, space: SPACE, incarnation: INCARNATION, changeId: id, kind: "end-membership", base: String(n + 4), revision, at: AT, affected: 1,
        obligations: work ? [{ id: `${id}.${hex(3)}.1`, ...obligation(personOf(carol), 50), from: "commit", mark: { state: "open" } }] : [], decisions: [], decisionsServed: true, unresolved: [],
        keys: [{ person: carol, open: false, swept: work || !open }] }, w.nextToken());
      w.documents[document.name] = document.bytes;
      return [changeKey(id), { kind: "end-membership", revision, document: document.locator, open, person: carol }];
    });
    return readHead({ ...w.start, policy: { v: 1, revision: String(count + 5), assignments: [] }, cut: { ...EMPTY, changes: Object.fromEntries(rows) } });
  };
  const withCuts = (count: number): RegistrationHead => {
    const head = filled(80), state = cutOf(head), changes = { ...state.changes };
    for (const n of range(count)) changes[changeKey(hex(n + 10))] = { kind: "cut", revision: "5", document: INPUTS, open: false };
    return readHead({ ...head, cut: { ...state, changes } });
  };
  ck.eq("with 63 cuts another cut commits and with 64 it is full, regardless of ends", [w.cutBuilt(withCuts(63), 1).status, w.cutBuilt(withCuts(64), 1).status], ["next", "full"]);
  const ending = (count: number, finished = 0): RegistrationHead => { const head = filled(count, finished); return w.opened(head, w.endRequest(head, 1)); };
  const ends = (head: RegistrationHead): Built => commitMembershipEnd(head, w.documents, w.endInput(1));
  ck.eq("with 64 and with 79 changes a membership ends", [ends(ending(64)).status, ends(ending(79)).status], ["next", "next"]);
  const full = ending(80, 8), done = w.landed(ends(full));
  ck.eq("the 81st end commits without waiting for any older end to leave", [changesOf(done).length, done.members[ownerKey(bob)]], [81, null]);
  const eight = range(8).reduce((head, n) => w.cut(head, n), w.start), { rules, receipts } = cutOf(eight), firstReceipt = receiptKey(ALICE, "req-1");
  const ninth = (cut: Partial<PolicyHeadState>): string => w.cutBuilt(readHead({ ...eight, cut: { ...cutOf(eight), ...cut } }), 9).status;
  ck.eq("the ninth rule alone and the ninth receipt alone are full; with room in both the cut commits",
    [ninth({ receipts: without(receipts, firstReceipt) }), ninth({ rules: without(rules, hex(1)) }), ninth({ receipts: without(receipts, firstReceipt), rules: without(rules, hex(1)) })], ["full", "full", "next"]);
}

function subjectsOf(owner: string, n: number): [string, FenceSubject][] {
  const chain = { v: 1, agentUid: agent(n), startChain: [] } as const, journal = { agentUid: agent(n), owner };
  return [["a person", { kind: "person", person: owner }], ["a chat session", { kind: "chat-session", row: { owner } }], ["a recorded agent", { kind: "agent", record: journal, chain: { ...chain, startChain: [] } }],
    ["a pending first link", { kind: "pending-first-link", journal: { ...journal, startChain: [] } }], ["a pending later link", { kind: "pending-later-link", journal, chain: { ...chain, startChain: [] } }]];
}

function fenceSubjectsCell(ck: Ck): void {
  const w = world(), names = [personOf(dave), agentOf(7)], cutPlan = w.cutRequest(w.start, 1);
  const heads: [string, RegistrationHead, string, string][] = [
    ["reached by an open intent", w.opened(w.start, { ...cutPlan, reach: names }), "reached", "unfenced-by-reach"],
    ["unresolved in an open intent", w.opened(w.start, w.endRequest(w.start, 1, { unresolved: names })), "unresolved", "unfenced-by-reach"],
    ["unresolved in a committed end", w.end(w.start, 1, { unresolved: names }), "unresolved", "clear"],
    ["named by an open record", w.cut(w.start, 1, { obligations: [obligation(personOf(dave), 1), obligation(agentOf(7), 2)] }), "reached", "clear"],
  ];
  const others = subjectsOf(person(5), 8);
  for (const [state, head, why, beside] of heads) for (const [index, [kind, subject]] of subjectsOf(dave, 7).entries()) {
    const read = w.fence(head, subject), control = w.fence(head, others[index]?.[1] ?? subject);
    ck.eq(`${kind} ${state} is fenced, and another one is not`, [read.answer === "fenced" ? read.why : read.answer, control.answer], [why, beside]);
    ck.eq(`${kind} ${state}: both answers carry the position they were read at`, [read.position, control.position], [POSITION, POSITION]);
  }
  const unlisted = w.opened(w.start, w.endRequest(w.start, 1, { reach: [] }));
  for (const [kind, subject] of subjectsOf(bob, 9)) ck.eq(`${kind} of the ended person is reached although the plan does not list it`, w.fence(unlisted, subject).answer, "fenced");
  for (const [kind, subject] of subjectsOf(dave, 9)) ck.eq(`control: ${kind} of another person is not`, w.fence(unlisted, subject).answer, "unfenced-by-reach");
  const clear = w.fence(w.start, agentSubject(1)), at = (sequence: number, incarnation = INCARNATION) => ({ head: w.start, position: { incarnation, sequence } });
  ck.eq("a clear answer releases at its own position and at no other", [releaseCheck(clear, at(7)), releaseCheck(clear, at(8)), releaseCheck(clear, at(7, "other"))], [true, false, false]);
  ck.eq("no other answer releases, also at its own position", [w.fence(unlisted, agentSubject(9, bob)), w.fence(unlisted, agentSubject(9))].map(read => [read.answer, releaseCheck(read, at(7))]), [["fenced", false], ["unfenced-by-reach", false]]);
}

function runStepsCell(ck: Ck): void {
  const w = world(), head = w.cut(w.start, 1, { obligations: [obligation(TARGET, 1), obligation(agentOf(2), 2, { readSteps: false })] });
  const reading = w.recordOf(head, lifecycle(1)), plain = w.recordOf(head, lifecycle(2)), runs = runSteps(reading), short = runSteps(plain);
  ck.eq("a run with read steps takes all five steps, and one without skips the two middle ones", [runs.map(run => run.step), short.map(run => run.step)], [["revoke", "evict", "consumer", "purge", "complete"], ["revoke", "evict", "complete"]]);
  const move = (from: PolicyLifecycleRun | undefined, step: PolicyRunStep, ackAt: number | null = AT, record = reading): string => from === undefined ? "absent" : advanceRun(from, from, record, { step, ackAt, missed: [] }).status;
  ck.eq("a step is never skipped and never goes back", [move(runs[0], "consumer"), move(runs[1], "purge"), move(runs[1], "complete"), move(runs[2], "evict"), move(short[1], "consumer", AT, plain)], range(5).map(() => "restart"));
  ck.eq("control: the next needed step is taken", [move(runs[0], "evict"), move(runs[1], "consumer"), move(short[1], "complete", AT, plain)], ["next", "next", "next"]);
  ck.eq("eviction needs an acknowledgement", [move(runs[0], "evict", null), move(runs[0], "evict", 0)], ["restart", "restart"]);
  ck.eq("the same value again changes nothing", move(runs[1], "evict", runs[1]?.ackAt ?? null), "unchanged");
  const evicting = runs[1] ?? runs[0], progress = { step: "consumer", ackAt: AT, missed: [] } as const, grown = w.recordOf(w.cut(head, 2, { obligations: [obligation(TARGET, 1)] }), lifecycle(1));
  ck.eq("a stale read and a record that gained an id restart", [advanceRun(evicting, runs[0], reading, progress).status, advanceRun(evicting, evicting, grown, progress).status], ["restart", "restart"]);
  ck.eq("a run keeps its miss to the last step", runSteps(reading, undefined, reading.ids).map(run => run.missed), [[], ...range(4).map(() => reading.ids)]);
  const missing = (from: PolicyLifecycleRun, step: PolicyRunStep, ackAt: number | null, missed: readonly string[]): string => advanceRun(from, from, reading, { step, ackAt, missed }).status;
  ck.eq("a miss is of an id the run names, and of an acknowledgement; with both it is taken", [missing(runs[0], "evict", AT, plain.ids), missing(runs[0], "revoke", null, reading.ids), missing(runs[0], "evict", AT, reading.ids)], ["restart", "restart", "next"]);
  ck.ok("a run with no ids is refused, and the same run with its ids is read", refused(() => parsePolicyLifecycleRun({ ...runs[0], ids: [] })) && !refused(() => parsePolicyLifecycleRun(runs[0])));
}

function movedBaseCell(ck: Ck): void {
  const w = world(), edit = { obligations: [obligation(TARGET, 1)] }, request = w.cutRequest(w.start, 1, edit), commit = (head: RegistrationHead): Built => commitCut(head, w.documents, w.cutInput(head, 1, edit));
  const reserved = w.landed(setOwner(w.landed(w.reserve(w.start, request)), alice)), planned = w.landed(setOwner(w.opened(w.start, request), alice));
  for (const [when, moved] of [["reservation", reserved], ["intent", planned]] as const) {
    const again = w.landed(w.install(moved, w.cutRequest(moved, 1, edit)));
    ck.eq(`the base moved after the ${when}: the same attempt installs a new plan and commits`, [policyOf(moved).revision, policyOf(w.landed(commit(again))).revision], ["6", "7"]);
  }
  ck.eq("control: with the old plan it does not commit, and its intent fences until the new one is there", [commit(planned).status, w.fence(planned, agentSubject(1)).answer], ["restart", "fenced"]);
  ck.eq("a reservation at the old base restarts and one at the new base is stored", [w.reserve(reserved, request).status, w.reserve(reserved, w.cutRequest(reserved, 1, edit)).status], ["restart", "next"]);
}

function sweptEndCell(ck: Ck): void {
  const w = world(), ended = w.end(w.start, 1), sweep = { sweep: [obligation(BOB, 1)] };
  ck.eq("an end that is swept takes no sweep addition, and before the mark it does", [w.extended(w.sweep(ended, 1), 1, sweep).status, w.extended(ended, 1, sweep).status], ["no-commit", "next"]);
}

function openFlagCell(ck: Ck): void {
  const w = world(), open = (head: RegistrationHead): boolean => w.entry(head, 1).open, work = { obligations: [obligation(TARGET, 1)] };
  ck.eq("a cut with nothing to do is finished at its commit; one with an obligation or a decision is not", [open(w.cut(w.start, 1)), open(w.cut(w.start, 1, work)), open(w.cut(w.start, 1, { decisions: [TARGET] }))], [false, true, true]);
  const ended = w.end(w.start, 1);
  ck.eq("the swept mark finishes an end that lacks nothing else", [open(ended), open(w.sweep(ended, 1))], [true, false]);
  const swept = w.sweep(w.end(w.start, 1, { unresolved: [TARGET] }), 1), decided = w.resolve(swept, 1, { principal: TARGET, kind: "decision" });
  ck.eq("the last result finishes an end that is swept", [open(swept), open(w.resolve(swept, 1, { principal: TARGET, kind: "unchanged" }))], [true, false]);
  ck.eq("but not when that result is a decision nobody serves yet", [open(decided), open(w.landed(w.settled(decided, { servedRevision: "6" })))], [true, false]);
}

function lastResultCell(ck: Ck): void {
  const w = world(), pending = w.end(w.start, 1, { unresolved: [TARGET] });
  const forms: [string, EndResult, unknown][] = [["obligations", narrowed(TARGET, obligation(TARGET, 1)), [1, 0, true]], ["a decision", { principal: TARGET, kind: "decision" }, [0, 1, false]], ["nothing", { principal: TARGET, kind: "unchanged" }, [0, 0, true]]];
  for (const [label, result, left] of forms) {
    const document = w.documentOf(w.resolve(pending, 1, result), hex(1));
    ck.eq(`the last name resolved by ${label}`, [document.unresolved, Object.hasOwn(document, "inputs"), [document.obligations.length, document.decisions.length, document.decisionsServed]], [[], false, left]);
  }
  ck.ok("a result with another principal's obligation, or with an empty list, is refused", [narrowed(TARGET, obligation(agentOf(9), 9)), narrowed(TARGET)].every(result => refused(() => w.extended(pending, 1, { results: [result] }))));
  ck.eq("a name the end does not leave open refuses the whole batch", w.extended(pending, 1, { results: [{ principal: TARGET, kind: "unchanged" }, { principal: agentOf(9), kind: "unchanged" }] }).status, "no-commit");
  ck.eq("a call that adds nothing changes nothing", [w.extended(pending, 1, {}).status, w.extended(pending, 1, { results: [], sweep: [] }).status], ["unchanged", "unchanged"]);
}

function oneDocumentCell(ck: Ck): void {
  const w = world(), three = range(3).reduce((head, n) => w.cut(head, n, { obligations: [obligation(agentOf(n), n)] }), w.start), built = w.settled(three, { runs: [w.runOf(three, 1)] });
  ck.eq("settling one of three cuts writes one new document", built.status === "next" ? Object.keys(built.documents).map(name => name.slice(0, 32)) : built.status, [hex(1)]);
  const after = w.landed(built), locator = (head: RegistrationHead, n: number) => w.entry(head, n).document;
  ck.eq("the other two entries keep their documents, and the settled one does not", range(3).map(n => canonicalJson(locator(after, n)) === canonicalJson(locator(three, n))), [false, true, true]);
}

function fullTablesCell(ck: Ck): void {
  const w = world(), request = (n: number): TestRequest => w.cutRequest(w.start, n);
  const reserved = (count: number): RegistrationHead => range(count).reduce((head, n) => w.landed(w.reserve(head, request(n))), w.start), planned = range(8).reduce((head, n) => w.opened(head, request(n)), w.start);
  ck.eq("the eighth reservation is stored and the ninth is full", [w.reserve(reserved(7), request(8)).status, w.reserve(reserved(8), request(9)).status], ["next", "full"]);
  const waiting = w.landed(w.reserve(planned, request(9)));
  ck.eq("the ninth intent is full and its reservation stays", [w.install(waiting, request(9)).status, Object.keys(cutOf(waiting).reservations).length, Object.keys(cutOf(waiting).intents).length], ["full", 1, 8]);
  ck.eq("control: with eight intents an attempt still replaces its own", w.install(waiting, { ...request(8), altered: [TARGET] }).status, "next");
  const ending = w.endRequest(waiting, 10);
  const reservedEnd = w.landed(w.reserve(reserved(8), ending));
  ck.eq("end reservations and intents are outside the cut counts", [Object.keys(cutOf(reservedEnd).reservations).length, w.install(w.landed(w.reserve(waiting, ending)), ending).status], [9, "next"]);
}

function ownStepsCell(ck: Ck): void {
  const w = world(), head = w.cut(w.start, 1, { obligations: [obligation(TARGET, 1)] }), runs = runSteps(w.recordOf(head, lifecycle(1)));
  ck.eq("with no run every needed step is named", w.waiting(head, 1), OWN);
  ck.eq("with its run each step that is not done; a complete run that no settle took in leaves the last one", runs.map(run => w.waiting(head, 1, run)), [OWN, OWN, ["consumer", "purge"], ["purge"], ["purge"]]);
  const plain = w.cut(w.start, 1, { obligations: [obligation(TARGET, 1, { readSteps: false })] });
  ck.eq("without read steps that is the eviction", runSteps(w.recordOf(plain, lifecycle(1))).map(run => w.waiting(plain, 1, run)), [["eviction"], ["eviction"], ["eviction"]]);
  const last = completeRun(w.recordOf(head, lifecycle(1))), joined = w.cut(head, 2, { obligations: [obligation(TARGET, 1)] }), late = w.taken(joined, last), fresh = startRun(last, w.recordOf(late, lifecycle(1)));
  ck.eq("a run from before a join counts for its own change and not for the later one", [w.waiting(joined, 1, last), w.waiting(joined, 2, last)], [["purge"], OWN]);
  ck.eq("a confirmed obligation names no step, also when a new run of the lifecycle starts at revoke", [fresh.step, w.waiting(late, 1), w.waiting(late, 1, fresh), w.waiting(late, 2, fresh)], ["revoke", [], [], OWN]);
  ck.eq("once a settle takes the run in, the cut is in force", [w.standing(w.taken(head, last), 1), w.waiting(w.taken(head, last), 1)], [{ status: "read", affected: 1, reissued: 0, targetMissed: false, waiting: [], inForce: true }, []]);
}

function sharedStepsCell(ck: Ck): void {
  const w = world(), uid = lifecycle(1), plain = { obligations: [obligation(TARGET, 1, { readSteps: false })] }, reading = { obligations: [obligation(TARGET, 1)] };
  const both = (words: readonly (readonly string[])[]): unknown[] => words.map(names => [names, names]);
  for (const [order, first, second] of [["without read steps is joined by one with them", plain, reading], ["with read steps is joined by one without them", reading, plain]] as const) {
    const head = w.cut(w.cut(w.start, 1, first), 2, second), runs = runSteps(w.recordOf(head, uid)), last = runs[runs.length - 1] ?? runs[0];
    const answers = (on: RegistrationHead, run: PolicyLifecycleRun): unknown[] => [w.waiting(on, 1, run), w.waiting(on, 2, run)];
    ck.eq(`a cut ${order}: both name every step of the shared run that is not done, and are pending at each`, runs.map(run => answers(head, run)), both([OWN, OWN, ["consumer", "purge"], ["purge"], ["purge"]]));
    ck.eq(`a cut ${order}: both are in force once a settle takes the run in`, answers(w.taken(head, last), last), [[], []]);
  }
  const alone = w.cut(w.start, 1, plain), joined = w.cut(alone, 2, reading), runs = runSteps(w.recordOf(alone, uid));
  ck.eq("a run from before the join starts again, unless it is complete and needs only its settle", runs.map(run => w.waiting(joined, 1, run)), [OWN, OWN, ["eviction"]]);
  ck.eq("control: before the join the same run names the eviction at each step", runs.map(run => w.waiting(alone, 1, run)), range(3).map(() => ["eviction"]));
}

function missedCell(ck: Ck): void {
  const w = world(), uid = lifecycle(1), work = { obligations: [obligation(TARGET, 1)] }, one = w.cut(w.start, 1, work), two = w.cut(one, 2, work), [firstId] = w.recordOf(one, uid).ids;
  if (firstId === undefined) throw new Error("the first change opened no obligation");
  const later = w.recordOf(two, uid).ids.filter(id => id !== firstId);
  const missed = (head: RegistrationHead, n: number, run?: PolicyLifecycleRun): unknown => { const found = w.standing(head, n, run === undefined ? {} : { [uid]: run }); return found.status === "read" ? found.targetMissed : found.status; };
  const pair = (head: RegistrationHead, run?: PolicyLifecycleRun): unknown[] => [missed(head, 1, run), missed(head, 2, run)];
  for (const [label, late, answer] of [["late for the first change", [firstId], [true, false]], ["late for the second", later, [false, true]], ["late for both", [firstId, ...later].sort(), [true, true]], ["in time for both", [], [false, false]]] as const) {
    const runs = runSteps(w.recordOf(two, uid), undefined, late), last = runs[runs.length - 1] ?? runs[0];
    ck.eq(`one acknowledgement ${label}: each pending answer says so from that step on`, runs.map(run => pair(two, run)), [[false, false], ...range(4).map(() => answer)]);
    ck.eq(`one acknowledgement ${label}: the same after the settle`, pair(w.taken(two, last)), answer);
  }
  const lateRun = w.runOf(one, 1, undefined, [firstId]), again = w.runOf(two, 1, lateRun);
  ck.eq("a miss from before a join stays with its own change while the joined run works and after it", [pair(two, lateRun), pair(two, startRun(lateRun, w.recordOf(two, uid))), pair(w.taken(two, again))], range(3).map(() => [true, false]));
  const confirmed = w.taken(two, w.runOf(one, 1)), all = w.runOf(confirmed, 1, undefined, [firstId, ...later].sort());
  ck.eq("a change that was confirmed in time stays so when the later run is late", [w.states(confirmed, 1, 2), pair(confirmed, all), pair(w.taken(confirmed, all))], [["confirmed", "open"], [false, true], [false, true]]);
}

function resolvedWaitCell(ck: Ck): void {
  const w = world(), pending = w.end(w.start, 1, { unresolved: [TARGET] }), result = narrowed(TARGET, obligation(TARGET, 1)), later = { obligations: [obligation(TARGET, 1)] };
  const opened = w.resolve(w.cut(pending, 2), 1, result), joined = w.cut(opened, 3, later), late = w.taken(joined, w.runOf(opened, 1));
  ck.eq("the result of a name that was unresolved holds the cut until it is confirmed; a later change that joins its lifecycle does not hold it again", [w.waiting(joined, 2), w.states(late, 1, 3), w.waiting(late, 2)],
    [["earlier-narrowing"], ["confirmed", "open"], []]);
  const own = w.cut(pending, 2, later), confirmed = w.taken(w.cut(own, 3, later), w.runOf(own, 1)), behind = w.resolve(confirmed, 1, result);
  ck.eq("an own confirmed obligation is not enough while that name is unresolved", [w.states(confirmed, 2, 3), w.waiting(confirmed, 2)], [["confirmed", "open"], ["earlier-narrowing"]]);
  ck.eq("nor while its result works on the same lifecycle below the cut", [w.recordOf(behind, lifecycle(1)).enforced, w.waiting(behind, 2), w.waiting(w.close(behind, 1), 2)], ["5", ["earlier-narrowing"], []]);
  ck.eq("control: resolved as unchanged the cut is in force, and the later change still is not", [w.waiting(w.resolve(confirmed, 1, { principal: TARGET, kind: "unchanged" }), 2), w.waiting(confirmed, 3)], [[], [...OWN, "earlier-narrowing"]]);
}

function onePrincipalCell(ck: Ck): void {
  const w = world(), one = w.cut(w.start, 1, { obligations: [obligation(TARGET, 1)] }), run = w.runOf(one, 1), both = w.end(one, 2, { obligations: [obligation(BOB, 1)] }), apart = w.end(one, 2, { obligations: [obligation(BOB, 2)] });
  const cut = { obligations: [obligation(TARGET, 1)] }, sweep = { sweep: [obligation(TARGET, 1)] };
  const answers = (head: RegistrationHead): unknown[] => {
    const read = w.fence(head, agentSubject(8));
    return [w.settled(head, { runs: [run] }).status, w.extended(head, 2, sweep).status, w.standing(head, 1).status, w.cutBuilt(head, 3, cut).status, read.answer === "fenced" ? read.why : read.answer];
  };
  ck.eq("a lifecycle with open work of two principals is unreadable for every builder and reader", answers(both), ["unreadable", "unreadable", "unreadable", "unreadable", "unreadable-document"]);
  ck.eq("control: the same end on a lifecycle of its own", answers(apart), ["next", "no-commit", "read", "next", "clear"]);
  const foreign = { status: "unreadable", changeId: hex(1) }, other = agentOf(3), pending = w.end(one, 2, { unresolved: [other] }), result = w.extended(pending, 2, { results: [narrowed(other, obligation(other, 1))] });
  ck.eq("a cut and a result never join the open record of another principal, and the name stays unresolved", [w.cutBuilt(one, 3, { obligations: [obligation(other, 1)] }), result, w.fence(pending, agentSubject(3)).answer], [foreign, foreign, "fenced"]);
  const same = w.end(one, 2, { unresolved: [TARGET] }), joined = w.resolve(w.cut(same, 3, cut), 2, narrowed(TARGET, obligation(TARGET, 1))), record = w.recordOf(joined, lifecycle(1));
  ck.eq("control: the same principal's result joins and keeps the later work", [record.ids.length, record.target, record.enforced], [3, "8", "5"]);
  ck.ok("one change never names two principals on one lifecycle", refused(() => w.cutBuilt(w.start, 1, { obligations: [obligation(TARGET, 1), obligation(other, 1)] })));
}

function revisionWidthCell(ck: Ck): void {
  const last = "9".repeat(20), over = `1${"0".repeat(20)}`, w = world({ policy: { v: 1, revision: last, assignments: [] } }), near = world({ policy: { v: 1, revision: "9".repeat(19), assignments: [] } });
  ck.ok("a cut and an end that would raise the revision past 20 digits are refused", refused(() => w.cutBuilt(w.start, 1)) && refused(() => w.end(w.start, 1)));
  ck.eq("control: one digit below, both land at 20 digits", [near.cut(near.start, 1), near.end(near.start, 1)].map(head => policyOf(head).revision), [`1${"0".repeat(19)}`, `1${"0".repeat(19)}`]);
  const head = near.cut(near.start, 1, { decisions: [TARGET] });
  ck.ok("a served revision of 21 digits or with a leading zero is refused", [over, "07"].every(servedRevision => refused(() => near.settled(head, { servedRevision }))));
  ck.eq("control: the head's own of 20 digits is taken, and a higher one of 20 digits is not committed", [policyOf(head).revision, last].map(servedRevision => near.settled(head, { servedRevision }).status), ["next", "restart"]);
  const plan = (base: string) => encodePolicyPlanDocument({ v: 1, space: SPACE, incarnation: INCARNATION, changeId: hex(1), kind: "cut", base, altered: [], reach: [], unresolved: [] }, hex(1)).document.base;
  ck.eq("a plan holds a base of 20 digits and not one of 21", [plan(last), refused(() => plan(over))], [last, true]);
}

function boundIntentCell(ck: Ck): void {
  const w = world(), open = w.opened(w.start, w.cutRequest(w.start, 1)), input = w.cutInput(open, 1), other: AccessRule = { ...ruleFor(1), which: { kind: "channel", id: "work.other" } };
  const audit = { v: 1, seq: 1, op: "write", writer: ALICE, at: AT + 1, before: null, after: other };
  ck.ok("a commit with another rule than its intent's is refused", refused(() => commitCut(open, w.documents, { ...input, rule: other, audit })));
  ck.eq("control: with the intent's rule it commits", commitCut(open, w.documents, input).status, "next");
  const request = w.endRequest(w.start, 2), ending = w.opened(w.start, request);
  const another: TestRequest = { ...request, change: { kind: "end-membership", person: carol }, reach: [personOf(carol)] };
  ck.eq("the same change cannot be reserved for another person, and a fresh plan keeps its person in the head",
    [w.reserve(w.landed(w.reserve(w.start, request)), another).status, w.install(ending, request).status], ["no-commit", "next"]);
  const members = w.landed(commitMembershipEnd(ending, w.documents, w.endInput(2))).members;
  ck.eq("the end that commits ends the intent's person and nobody else", [members[ownerKey(bob)], members[ownerKey(carol)] === null], [null, false]);
  ck.eq("a second change id at one receipt key is refused for the attempt that holds it, and sends another attempt to the first", [
    reserveChange(open, { v: 1, changeId: hex(3), attempt: "attempt-1", kind: "cut", receiptKey: receiptKey(ALICE, "req-1"), base: "5", deadline: AT }, AT).status,
    reserveChange(open, { v: 1, changeId: hex(3), attempt: "attempt-3", kind: "cut", receiptKey: receiptKey(ALICE, "req-1"), base: "5", deadline: AT }, AT).status], ["no-commit", "replay"]);
}

function waitedEndCell(ck: Ck): void {
  const w = world(), more = [11, 12, 13, 14, 15, 16, 17, 18], finish = (head: RegistrationHead): RegistrationHead => more.reduce(w.finishedEnd, head);
  const byRecord = w.sweep(w.close(w.cut(w.end(w.start, 1, { obligations: [obligation(BOB, 1)] }), 2), 1), 1);
  const byName = w.sweep(w.resolve(w.cut(w.end(w.start, 1, { unresolved: [TARGET] }), 2), 1, { principal: TARGET, kind: "unchanged" }), 1);
  for (const [label, waited] of [["an obligation id", byRecord], ["an unresolved principal", byName]] as const) {
    const after = finish(waited), cut = cutOf(after), name = policyDocumentName(hex(1), w.entry(after, 1).document);
    ck.eq(`the oldest of nine finished ends stays while a kept cut names it by ${label}`, [changesOf(after), w.waiting(after, 2)], [keysOf(1, 2, ...more), []]);
    ck.eq(`without that end's entry, or without its document, the cut named by ${label} is unreadable and never in force`,
      [w.standing(readHead({ ...after, cut: { ...cut, changes: without(cut.changes, changeKey(hex(1))) } }), 2).status, w.standing(after, 2, {}, without(w.documents, name)).status], ["unreadable", "unreadable"]);
  }
  ck.eq("control: with no cut that names it the oldest of the nine leaves", changesOf(finish(w.finishedEnd(w.start, 1))), keysOf(...more));
}

function keptChainCell(ck: Ck): void {
  const w = world(), more = [11, 12, 13, 14, 15, 16, 17, 18], first = w.cut(w.end(w.start, 1, { obligations: [obligation(BOB, 1)] }), 2, { obligations: [obligation(TARGET, 2)] });
  const second = w.close(w.cut(w.sweep(w.close(first, 1), 1), 3, { obligations: [obligation(agentOf(3), 3)] }), 2), crowded = more.reduce(w.finishedEnd, second);
  ck.eq("the last cut names the one before it, and only that one names the end", [w.documentOf(crowded, hex(3)), w.documentOf(crowded, hex(2))].map(document => document.kind === "cut" ? document.waits.records.map(row => row.lifecycle).sort() : []),
    [[lifecycle(2), lifecycle(3)], [lifecycle(1), lifecycle(2)]]);
  // No builder removes a receipt, so the cell takes them out by hand.
  const unnamed = w.finishedEnd(readHead({ ...crowded, cut: { ...cutOf(crowded), receipts: {} } }), 19), newest = [...more.slice(1), 19];
  ck.eq("an open cut keeps the cut it names and, through it, the end", changesOf(unnamed), keysOf(1, 2, 3, ...newest));
  const last = w.close(unnamed, 3);
  ck.eq("the write that finishes the last cut keeps it with all that it names", changesOf(last), keysOf(1, 2, 3, ...newest));
  ck.eq("when nothing names them any more all three leave in the next one", changesOf(w.landed(w.settled(last, {}))), keysOf(...newest));
}

function leavingEndCell(ck: Ck): void {
  const w = world(), more = [11, 12, 13, 14, 15, 16, 17, 18], crowded = more.reduce(w.finishedEnd, w.end(w.start, 1));
  const dropped = (head: RegistrationHead): RegistrationHead => readHead({ ...head, cut: { ...cutOf(head), changes: without(cutOf(head).changes, changeKey(hex(1))) } });
  ck.eq("an open end behind eight newer finished ones may not leave", [w.entry(crowded, 1).open, policyTransition(crowded, dropped(crowded))], [true, undefined]);
  const finished = w.sweep(crowded, 1);
  ck.eq("nor may it leave in the write that finishes it", [w.entry(finished, 1).open, changesOf(finished), policyTransition(crowded, finished), policyTransition(crowded, dropped(finished))], [false, keysOf(1, ...more), "end", undefined]);
  const later = w.landed(w.settled(finished, {}));
  ck.eq("control: once the head says it is closed it leaves in the next one", [changesOf(later), policyTransition(finished, later)], [keysOf(...more), "end"]);
}

function sharedTokenCell(ck: Ck): void {
  const w = world(), token = hex(900), plain = { obligations: [obligation(agentOf(2), 2, { readSteps: false })] };
  const cutWith = (head: RegistrationHead, n: number, edit: CutEdit): RegistrationHead => { const open = w.opened(head, w.cutRequest(head, n, edit)); return w.landed(commitCut(open, w.documents, { ...w.cutInput(open, n, edit), token })); };
  const both = cutWith(cutWith(w.start, 1, { obligations: [obligation(TARGET, 1)] }), 2, plain), waited = w.cut(both, 3);
  ck.eq("two changes written with one token have an obligation id each", [w.recordOf(both, lifecycle(1)).ids, w.recordOf(both, lifecycle(2)).ids], [[`${hex(1)}.${token}.1`], [`${hex(2)}.${token}.1`]]);
  ck.eq("a cut that waits for both is not in force while either is open", [w.waiting(waited, 3), w.waiting(w.close(waited, 1), 3), w.waiting(w.close(waited, 2), 3)], [["earlier-narrowing"], ["earlier-narrowing"], ["earlier-narrowing"]]);
  ck.eq("a run settles its own lifecycle only", [w.states(w.close(waited, 1), 1, 2), w.states(w.close(waited, 2), 1, 2)], [["closed", "open"], ["open", "closed"]]);
  ck.eq("control: with both closed the cut is in force", w.waiting(w.close(waited, 1, 2), 3), []);
}

function laterSameTokenCell(ck: Ck): void {
  const token = hex(900), work = (n: number): CutEdit => ({ obligations: [obligation(TARGET, n)] });
  for (const [label, other] of [["on another lifecycle", 2], ["on the same lifecycle", 1]] as const) {
    const w = world(), cutWith = (head: RegistrationHead, n: number, edit: CutEdit): RegistrationHead => { const open = w.opened(head, w.cutRequest(head, n, edit)); return w.landed(commitCut(open, w.documents, { ...w.cutInput(open, n, edit), token })); };
    const waited = w.cut(cutWith(w.start, 9, work(1)), 8), both = cutWith(waited, 7, work(other)), earlier = w.runOf(waited, 1);
    // The builders keep the order of the commits. The cell puts the later change first by hand.
    const turned = readHead({ ...both, cut: { ...cutOf(both), changes: Object.fromEntries(Object.entries(cutOf(both).changes).sort(([a], [b]) => a < b ? -1 : 1)) } });
    ck.eq(`the later change ${label} stands before the earlier one`, Object.keys(cutOf(turned).changes), [7, 8, 9].map(n => changeKey(hex(n))));
    ck.eq(`the record of the earlier change is confirmed below it, not below the later one ${label}`, w.recordOf(turned, lifecycle(1)).enforced, "5");
    ck.eq(`a cut waits for the earlier change while a later one ${label} is open`, w.waiting(turned, 8), ["earlier-narrowing"]);
    ck.eq(`control: once the earlier one is confirmed the cut is in force, with the later one ${label} still open`, [w.waiting(w.taken(turned, earlier), 8), w.states(w.taken(turned, earlier), 7)], [[], ["open"]]);
  }
}

function runSizeCell(ck: Ck): void {
  const w = world(), changes = range(100), last = String(Number.MAX_SAFE_INTEGER);
  // The number at the end of each id is as long as a stored one can be.
  const full = readHead({ ...w.start, policy: { v: 1, revision: "105", assignments: [] }, cut: { ...EMPTY, changes: Object.fromEntries(changes.map((n): [string, unknown] => {
    const id = hex(n), revision = String(n + 5), document = encodePolicyChangeDocument({ v: 1, space: SPACE, incarnation: INCARNATION, changeId: id, kind: "end-membership", base: String(n + 4), revision, at: AT, affected: 1,
      obligations: [{ ...obligation(TARGET, 1), id: `${id}.${hex(3)}.${last}`, from: "commit", mark: { state: "open" } }], decisions: [], decisionsServed: true, unresolved: [],
      keys: [{ person: person(n), open: false, swept: false }] }, w.nextToken());
    w.documents[document.name] = document.bytes;
    return [changeKey(id), { kind: "end-membership", revision, document: document.locator, open: true, person: person(n) }];
  })) } });
  const record = w.recordOf(full, lifecycle(1)), run = w.runOf(full, 1, undefined, record.ids), size = Buffer.byteLength(JSON.stringify(run)), entries = Buffer.byteLength(JSON.stringify(cutOf(full).changes));
  console.log(`RUN-SIZE changes=${record.ids.length} run=${size} entries=${entries} head=${sizeOf(full)}`);
  ck.eq("a run names every open change, each of them also as missed", [run.ids.length, run.missed.length], [100, 100]);
  ck.ok("and it is shorter than the entries that the head holds for them", size < entries);
}

function noEndCount(ck: Ck): void {
  const w = world(), people = range(100).map(person);
  const head = people.reduce(readmitted, w.start);
  const requests = people.map((id, index) => w.endRequest(head, index + 100, { person: id }));
  const reserved = requests.reduce((current, request) => w.landed(w.reserve(current, request)), head);
  const intended = requests.reduce((current, request) => w.landed(w.install(current, request)), reserved);
  ck.eq("100 different memberships can hold reservations, then 100 intents", [Object.keys(cutOf(reserved).reservations).length,
    Object.keys(cutOf(intended).reservations).length, Object.keys(cutOf(intended).intents).length], [100, 0, 100]);
  const first = requests[0]!;
  ck.eq("control: one membership still has only one attempt", w.reserve(reserved, { ...first, changeId: hex(300),
    receiptKey: endKey(hex(300)), attempt: "second" }), { status: "attempted", changeId: first.changeId });
}

function replacementCell(ck: Ck): void {
  const w = world(), work = (replace: boolean): CutEdit => ({ obligations: [obligation(TARGET, 1, { replace })] }), [first, second] = [hex(801), hex(802)];
  const closeWith = (head: RegistrationHead, token: string, ...lifecycles: number[]): RegistrationHead => w.landed(w.settled(head, { token, runs: lifecycles.map(n => w.runOf(head, n)) }));
  const replaced = (head: RegistrationHead, close: string, uid = lifecycle(1)): Built => w.settled(head, { replaced: [{ lifecycle: uid, close }] });
  const said = (head: RegistrationHead, ...changes: number[]): unknown[] => changes.flatMap(n => w.marks(head, n).map(mark => mark.state === "closed" ? [mark.close, mark.replacement] : mark.state));
  const reissued = (head: RegistrationHead, n: number): unknown => { const found = w.standing(head, n); return found.status === "read" ? [found.reissued, found.inForce] : found.status; };
  const mixed = closeWith(w.cut(w.cut(w.start, 1, work(true)), 2, work(false)), first, 1);
  ck.eq("one change that refuses a replacement refuses it for the whole record, and it stays refused", [said(mixed, 1, 2), replaced(mixed, first).status], [[[first, "refused"], [first, "refused"]], "restart"]);
  const single = w.cut(w.start, 1, work(true)), joined = w.cut(single, 2, work(true)), allowed = closeWith(joined, first, 1);
  ck.eq("a record where both allow it is allowed, and allowed is not made", [said(allowed, 1, 2), reissued(allowed, 1)], [[[first, "allowed"], [first, "allowed"]], [0, true]]);
  const made = w.landed(replaced(allowed, first));
  ck.eq("the result marks both once, also after the changes are finished", [w.entry(allowed, 1).open, said(made, 1, 2), reissued(made, 1), reissued(made, 2), replaced(made, first).status],
    [false, [[first, "made"], [first, "made"]], [1, true], [1, true], "unchanged"]);
  const again = closeWith(w.cut(allowed, 3, work(true)), second, 1), delayed = w.landed(replaced(again, first));
  ck.eq("a delayed result for the first close never marks the second", said(delayed, 1, 2, 3), [[first, "made"], [first, "made"], [second, "allowed"]]);
  ck.eq("control: the result for the second close does", said(w.landed(replaced(delayed, second)), 1, 2, 3), [[first, "made"], [first, "made"], [second, "made"]]);
  ck.eq("a close that is not there, or belongs to another lifecycle, is refused", [replaced(again, hex(803)).status, replaced(again, first, lifecycle(2)).status], ["restart", "restart"]);
  ck.eq("a token that is already a close is not used again, and a new one is taken", [w.settled(again, { token: first, servedRevision: "6" }).status, w.settled(again, { servedRevision: "6" }).status], ["restart", "unchanged"]);
  ck.eq("a run that only confirms says nothing about a replacement", said(w.taken(joined, w.runOf(single, 1)), 1, 2), ["confirmed", "open"]);
  const several = closeWith(w.cut(w.start, 1, { obligations: [obligation(TARGET, 1, { replace: true }), obligation(TARGET, 1, { replace: true, superseded: [credential(9)] }), obligation(TARGET, 2, { replace: true })] }), first, 1, 2);
  ck.eq("the count is of lifecycles, not of obligations", [reissued(w.landed(replaced(several, first)), 1), reissued(w.landed(replaced(w.landed(replaced(several, first)), first, lifecycle(2))), 1)], [[1, true], [2, true]]);
}

export const policyChangeCells: readonly (readonly [string, (ck: Ck) => void])[] = [
  ["A change with 9 lifecycles and one with 100 take the same room in the head", sizesCell],
  ["An addition before the closing write keeps the record open, and one after it opens its own", lateAdditionCell],
  ["Two joins in one record, settled in either order", joinsCell],
  ["No replacement is allowed before the logical close", noEarlyReplacementCell],
  ["A reservation fences and commits nothing; a plan fences, also while it is replaced", planFenceCell],
  ["A membership end: its results, its sweep, readmission and a later end", endCell],
  ["What a cut waits for, before and after each wait ends", waitsCell],
  ["A finished cut gives the same answer again", repeatedAnswerCell],
  ["A document that is not exactly the one the head names is refused, never read as empty", damageCell],
  ["A run from before a restore is not resumed", restoredHeadCell],
  ["Cut counts do not limit membership ends", roomCell],
  ["The fence for each kind of subject, its position and the release check", fenceSubjectsCell],
  ["A run takes each needed step once, with an acknowledgement and on a fresh read", runStepsCell],
  ["An attempt whose base moved plans again and commits", movedBaseCell],
  ["A swept end takes no sweep addition", sweptEndCell],
  ["Every writer derives whether a change is open", openFlagCell],
  ["The last unresolved name of an end", lastResultCell],
  ["A settle writes only the documents it alters", oneDocumentCell],
  ["The ninth cut reservation and cut intent are full", fullTablesCell],
  ["The steps a cut names for its own work", ownStepsCell],
  ["A cut on a shared lifecycle is pending at every step of the shared run", sharedStepsCell],
  ["A miss belongs to the change it was late for, before and after the settle", missedCell],
  ["A name that was unresolved at the commit", resolvedWaitCell],
  ["One lifecycle has one principal", onePrincipalCell],
  ["A policy revision never passes 20 digits", revisionWidthCell],
  ["An intent binds the rule or the person that its commit stores", boundIntentCell],
  ["A finished end stays while a kept cut waited for it", waitedEndCell],
  ["What a kept entry names stays with it, and leaves with it", keptChainCell],
  ["An end leaves only after a stored head said that it is closed", leavingEndCell],
  ["One token on two lifecycles", sharedTokenCell],
  ["A later change with the same token never stands in for the earlier one", laterSameTokenCell],
  ["A run of 100 ends is shorter than its head entries", runSizeCell],
  ["End attempts are limited by membership rather than the cut counts", noEndCount],
  ["A replacement is marked for exactly the close it belongs to", replacementCell],
];
