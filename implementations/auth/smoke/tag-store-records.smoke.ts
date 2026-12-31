// SPEC.md at fba886cdc0 section 15.1 (lines 9297-9479): records, person keys, object keys, retained assignments.
// Person keys are the derived owner token of section 2, so every cell here uses `u_` + 26 base32-lower.
import assert from "node:assert/strict";
import { createSuite } from "@cotal-ai/smoke-kit";
import { decodeTagHead, encodeTagHead, type TagHead } from "../src/tag-store-head.js";
import { prepareTagWrite, proposeTagMutation } from "../src/tag-store-proposal.js";
import { parseTagAssignment, parseTagObjectKey } from "../src/tag-store-records.js";

const suite = createSuite();
const alice = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const bob = "u_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const red = "ag_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const blue = "ag_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const agentObject = { kind: "agent", id: red };
const unknownPrepare = prepareTagWrite as (input: unknown) => ReturnType<typeof prepareTagWrite>;
const propose = (current: unknown[], auditSeq: number, input: Record<string, unknown>) =>
  proposeTagMutation(current as never, auditSeq, unknownPrepare({ op: "add", fixtureTimeMs: 5000, operationRef: "op", ...input }));
const person = (id: string) => ({ kind: "person", id });
const agent = (id: string) => ({ kind: "agent", id });
const row = (object: unknown, tag: string, owner: string, addedBy: unknown, addedAt = 1000) =>
  ({ v: 1, object, tag, writerOwner: owner, addedBy, addedAt });

async function cell(name: string, run: () => void | Promise<void>) {
  try { await run(); suite.check(name, true); }
  catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
}

function personKey() {
  assert.deepEqual(parseTagObjectKey({ kind: "person", id: alice }), { kind: "person", id: alice });
  for (const id of ["u_aaaaaaaaaaaaaaaaaaaaaaaaa", "u_aaaaaaaaaaaaaaaaaaaaaaaaaaa", "u_AAAAAAAAAAAAAAAAAAAAAAAAAA",
    "u_aaaaaaaaaaaaaaaaaaaaaaaaa1", "p_aaaaaaaaaaaaaaaaaaaaaaaaaa", "local", "alice"]) {
    assert.throws(() => parseTagObjectKey({ kind: "person", id }), /tag-person-key/, `person id ${id} must be refused, not sanitized`);
  }
  assert.throws(() => parseTagObjectKey({ kind: "person", id: ["https://idp.example", "alice"] }), /tag-person-key/, "the pair form is not a person key");
}

function agentKey() {
  assert.deepEqual(parseTagObjectKey(agentObject), agentObject);
  for (const id of ["alice", "ag_aaaaaaaaaaaaaaaaaaaaaaaaa", "AG_aaaaaaaaaaaaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaaaaaaaaaaaa", ["ag", red]]) {
    assert.throws(() => parseTagObjectKey({ kind: "agent", id }), /agent ID/, `agent id ${JSON.stringify(id)} is an alias or a lifecycle UID`);
  }
  assert.throws(() => parseTagObjectKey({ kind: "agent", id: red, extra: 1 }), /tag-object-key/, "closed shape");
}

function endpointKey() {
  const exact = { kind: "endpoint", id: ["linear", alice] };
  assert.deepEqual(parseTagObjectKey(exact), exact);
  for (const id of ["linear", ["linear"], ["linear", "alice"], ["linear", alice, "x"], ["", alice], [alice, "linear"], { name: "linear", owner: alice }]) {
    assert.throws(() => parseTagObjectKey({ kind: "endpoint", id }), /tag-endpoint-key/, `endpoint id ${JSON.stringify(id)}`);
  }
}

function reservedAndUnknownKinds() {
  for (const kind of ["template", "role", "service"]) {
    assert.throws(() => parseTagObjectKey({ kind, id: "alias" }), new RegExp(`tag-object-kind.*${kind}`));
  }
  assert.throws(() => parseTagObjectKey({ kind: "template", id: "build" }), /tag-object-kind/, "a writer of this revision refuses a template");
}

function assignmentRecord() {
  const ownerAgent = row(agentObject, "team:red", alice, agent(red));
  assert.deepEqual(parseTagAssignment(ownerAgent), ownerAgent);
  const endpoint = row({ kind: "endpoint", id: ["linear", alice] }, "tier:gold", alice, person(alice));
  assert.deepEqual(parseTagAssignment(endpoint), endpoint);
  assert.throws(() => parseTagAssignment(row(agentObject, "team:red", alice, person(bob))), /tag-assignment/, "a person writer owns the assignment");
  assert.throws(() => parseTagAssignment({ ...ownerAgent, extra: 1 }), /tag-assignment/, "closed shape");
  assert.throws(() => parseTagAssignment({ ...ownerAgent, addedAt: 0 }), /tag-assignment/, "positive addedAt");
  assert.throws(() => parseTagAssignment({ ...ownerAgent, writerOwner: "alice" }), /tag-person-key/, "writerOwner is a person key");
}

function agentAssignmentLifecycle() {
  const first = propose([], 0, { object: agentObject, owner: alice, writer: person(alice), tag: "team:red" });
  assert.equal(first.status, "stored");
  const stored = first.status === "stored" ? first.assignments : [];
  assert.deepEqual(stored, [row(agentObject, "team:red", alice, person(alice), 5000)]);
  assert.equal(propose(stored, 1, { object: agentObject, owner: alice, writer: agent(red), tag: "team:red" }).status, "unchanged");
  const other = propose(stored, 1, { object: { kind: "agent", id: blue }, owner: alice, writer: person(alice), tag: "team:red" });
  assert.equal(other.status === "stored" ? other.assignments.length : -1, 2, "the same tag on another agent is its own assignment");
  const foreign = propose(stored, 1, { object: agentObject, owner: bob, writer: person(bob), tag: "team:red" });
  assert.equal(foreign.status === "stored" ? foreign.assignments.length : -1, 2, "another owner holds the same tag separately");
  const removed = propose(stored, 1, { op: "remove", object: agentObject, owner: alice, writer: person(bob), tag: "team:red" });
  assert.deepEqual(removed.status === "stored" ? removed.assignments : null, []);
}

function endpointAssignmentLifecycle() {
  const object = { kind: "endpoint", id: ["linear", alice] };
  const first = propose([], 0, { object, owner: bob, writer: person(bob), tag: "tier:gold" });
  assert.equal(first.status, "stored");
  const stored = first.status === "stored" ? first.assignments : [];
  assert.equal(propose(stored, 1, { object, owner: bob, writer: person(bob), tag: "tier:gold" }).status, "unchanged");
  const elsewhere = propose(stored, 1, { object: { kind: "endpoint", id: ["linear", bob] }, owner: bob, writer: person(bob), tag: "tier:gold" });
  assert.equal(elsewhere.status === "stored" ? elsewhere.assignments.length : -1, 2, "name and owner together identify the endpoint");
}

function retainedHeadReadsEveryKind() {
  const assignments = [
    row({ kind: "channel", id: "Work.release-1" }, "env:a", alice, person(alice)),
    row(agentObject, "team:red", alice, agent(red)),
    row({ kind: "endpoint", id: ["linear", alice] }, "tier:gold", bob, person(bob)),
    row({ kind: "person", id: bob }, "role:lead", alice, person(alice)),
  ];
  const last = assignments[3]!;
  const entries = [{ v: 1, seq: 1, op: "write", writer: last.addedBy, at: last.addedAt, before: null, after: last }];
  const head = { v: 2, revision: 1, auditSeq: 1, assignments, change: { operationRef: "r", entries, terminal: { status: "stored", assignmentIndex: 3 } } };
  const bytes = encodeTagHead(head as unknown as TagHead);
  const decoded = decodeTagHead(bytes);
  assert.deepEqual(decoded.assignments, assignments);
}

function sharedOwnerQuota() {
  const owned = Array.from({ length: 64 }, (_, i) => row(agentObject, `n:${i}`, alice, i % 2 ? person(alice) : agent(red)));
  const refused = propose(owned, 64, { object: agentObject, owner: alice, writer: agent(red), tag: "n:extra" });
  assert.deepEqual(refused, { status: "refused", reason: "tag-owner-quota" });
  const other = propose(owned, 64, { object: agentObject, owner: bob, writer: person(bob), tag: "n:extra" });
  assert.equal(other.status, "stored", "another owner's assignments do not use this quota");
  const swapped = propose(owned, 64, { op: "set", object: agentObject, owner: alice, writer: person(alice), tag: "n:swap" });
  assert.equal(swapped.status, "stored", "the quota is tested on the result the write would commit");
  assert.equal(swapped.status === "stored" ? swapped.assignments.length : -1, 1, "set replaces every n value of the owner, so only n:swap remains");
  const moved = propose(owned, 64, { object: { kind: "agent", id: blue }, owner: alice, writer: person(alice), tag: "n:1" });
  assert.equal(moved.status, "stored", "the quota is per owner and object");
}

function quotaApartFromSet() {
  const owned = Array.from({ length: 64 }, (_, i) => row(agentObject, `n:${i}`, alice, person(alice)));
  const before = JSON.stringify(owned);
  const refused = propose(owned, 64, { object: agentObject, owner: alice, writer: person(alice), tag: "n:64" });
  assert.deepEqual(refused, { status: "refused", reason: "tag-owner-quota" }, "a plain add of a 65th value is over quota");
  assert.equal(JSON.stringify(owned), before, "nothing is stored");
}

function retiredWriterReplacement() {
  const old = row(agentObject, "team:red", alice, agent(red), 1000);
  const live = propose([old], 1, { object: agentObject, owner: alice, writer: agent(blue), tag: "team:red", retiredWriter: red });
  assert.equal(live.status, "stored");
  if (live.status !== "stored") return;
  assert.deepEqual(live.assignments, [row(agentObject, "team:red", alice, agent(blue), 1000)]);
  assert.deepEqual(live.change.entries, [{ v: 1, seq: 2, op: "write", writer: agent(blue), at: 5000, before: old, after: live.assignments[0] }]);
  assert.equal(propose([old], 1, { object: agentObject, owner: alice, writer: agent(blue), tag: "team:red" }).status, "unchanged",
    "a live recorded writer is never replaced");
  const viaSet = propose([old], 1, { op: "set", object: agentObject, owner: alice, writer: person(alice), tag: "team:red", retiredWriter: red });
  assert.equal(viaSet.status === "stored" ? viaSet.assignments[0]?.addedBy.kind : null, "person", "set replaces addedBy as a repeated add does");
  assert.equal(viaSet.status === "stored" ? viaSet.assignments[0]?.addedAt : null, 1000);
}

function setLeavesBareAndForeign() {
  const own = [row(agentObject, "team:a", alice, person(alice)), row(agentObject, "team", alice, person(alice))];
  const foreign = row(agentObject, "team:a", bob, person(bob));
  const plan = propose([...own, foreign], 3, { op: "set", object: agentObject, owner: alice, writer: person(alice), tag: "team:b" });
  assert.equal(plan.status, "stored");
  if (plan.status !== "stored") return;
  assert.deepEqual(plan.removed, [own[0]]);
  assert.deepEqual(plan.assignments.map(a => `${a.writerOwner}/${a.tag}`).sort(), [`${alice}/team`, `${alice}/team:b`, `${bob}/team:a`]);
  assert.deepEqual(plan.change.entries.map(e => [e.seq, e.op]), [[4, "remove"], [5, "write"]], "one audit record per removal and per add");
  assert.equal(propose([own[0]!], 1, { op: "set", object: agentObject, owner: alice, writer: person(alice), tag: "team:a" }).status, "unchanged");
}

const oldAgent = (agentUid: string) => ({ kind: "agent", agentUid });
const unreadable = /tag-writer/;
const invalidHead = /tag-store-invalid-head/;
const decode = (head: unknown) => decodeTagHead(encodeTagHead(head as TagHead));

// One stored write: the assignment carries `addedBy` and the audit entry carries `auditWriter`.
function headOf(addedBy: unknown, auditWriter: unknown = addedBy, extra: unknown[] = []) {
  const first = row(agentObject, "team:red", alice, addedBy);
  const entries = [{ v: 1, seq: 1, op: "write", writer: auditWriter, at: first.addedAt, before: null, after: first }];
  return { v: 2, revision: 1, auditSeq: 1, assignments: [first, ...extra],
    change: { operationRef: "r", entries, terminal: { status: "stored", assignmentIndex: 0 } } };
}

type Surface = { name: string; refuses(writer: unknown): void; reads(writer: unknown): void };
const surfaces: Surface[] = [
  { name: "an assignment's addedBy",
    refuses: writer => assert.throws(() => parseTagAssignment(row(agentObject, "team:red", alice, writer)), unreadable),
    reads: writer => assert.deepEqual(parseTagAssignment(row(agentObject, "team:red", alice, writer)).addedBy, writer) },
  { name: "a proposal's writer",
    refuses: writer => assert.throws(() => propose([], 0, { object: agentObject, owner: alice, tag: "team:red", writer }), unreadable),
    reads: writer => {
      const plan = propose([], 0, { object: agentObject, owner: alice, tag: "team:red", writer });
      assert.equal(plan.status, "stored");
      assert.deepEqual(plan.status === "stored" ? plan.change.entries[0]?.writer : null, writer);
    } },
  { name: "an audit entry's writer",
    refuses: writer => assert.throws(() => decode(headOf(person(alice), writer)), invalidHead),
    reads: writer => assert.deepEqual(decode(headOf(writer)).change?.entries[0]?.writer, writer) },
];

const writerCells: (readonly [string, () => void])[] = [];
const writerCell = (name: string, run: () => void) => { writerCells.push([name, run]); };

function auditEqualsAddedBy(writer: unknown) {
  const plan = propose([], 0, { object: agentObject, owner: alice, tag: "team:red", writer });
  assert.equal(plan.status, "stored");
  if (plan.status !== "stored") return;
  assert.deepEqual(plan.change.entries[0]?.writer, writer);
  assert.deepEqual(plan.assignment?.addedBy, plan.change.entries[0]?.writer);
  const decoded = decode(headOf(writer));
  assert.deepEqual(decoded.assignments[0]?.addedBy, writer);
  assert.deepEqual(decoded.change?.entries[0]?.writer, decoded.assignments[0]?.addedBy);
}

writerCell("W1a an agent writer { kind, id } parses in an assignment",
  () => assert.deepEqual(parseTagAssignment(row(agentObject, "team:red", alice, agent(red))), row(agentObject, "team:red", alice, agent(red))));
writerCell("W1b an agent writer round-trips through a stored head, assignment and audit entry",
  () => { const head = decode(headOf(agent(red))); assert.deepEqual(head.assignments[0]?.addedBy, agent(red)); assert.deepEqual(head.change?.entries[0]?.writer, agent(red)); });
writerCell("W1c an agent writer's audit entry equals addedBy in the { kind, id } shape", () => auditEqualsAddedBy(agent(red)));
writerCell("W1d near miss: a person writer's assignment is unchanged",
  () => assert.deepEqual(parseTagAssignment(row(agentObject, "team:red", alice, person(alice))), row(agentObject, "team:red", alice, person(alice))));
writerCell("W1e near miss: a person writer's audit entry equals addedBy", () => auditEqualsAddedBy(person(alice)));

writerCell("W2a the old { kind, agentUid } writer is refused as unreadable in an assignment", () => surfaces[0]!.refuses(oldAgent(red)));
writerCell("W2a near miss: the same assignment with { kind, id } is read", () => surfaces[0]!.reads(agent(red)));
writerCell("W2b the old { kind, agentUid } writer is refused as unreadable in a proposal", () => surfaces[1]!.refuses(oldAgent(red)));
writerCell("W2b near miss: the same proposal with { kind, id } is stored", () => surfaces[1]!.reads(agent(red)));
writerCell("W2c the old writer is refused in a stored head, assignment and audit entry",
  () => assert.throws(() => decode(headOf(oldAgent(red))), invalidHead));
writerCell("W2c near miss: the same head with { kind, id } is read", () => assert.equal(decode(headOf(agent(red))).assignments.length, 1));
writerCell("W2d one old-shape assignment refuses the whole head, valid rows included",
  () => assert.throws(() => decode(headOf(person(alice), person(alice), [row(agentObject, "team:b", alice, oldAgent(red))])), invalidHead));
writerCell("W2d near miss: the same head with { kind, id } reads both assignments",
  () => assert.equal(decode(headOf(person(alice), person(alice), [row(agentObject, "team:b", alice, agent(red))])).assignments.length, 2));

const nonActingKinds: [string, string, unknown][] = [["endpoint", "endpoint", ["linear", alice]], ["software", "software", "linear"],
  ["channel", "channel", "Work.release-1"], ["template", "template", "build"], ["unknown (bot)", "bot", red]];
for (const [label, kind, id] of nonActingKinds) {
  for (const surface of surfaces) writerCell(`W3 a ${label} writer is refused on ${surface.name}`, () => surface.refuses({ kind, id }));
}
for (const surface of surfaces) writerCell(`W3 near miss: an agent writer { kind, id } is accepted on ${surface.name}`, () => surface.reads(agent(red)));

const withExtra: [string, unknown][] = [["a person writer with an extra field", { ...person(alice), extra: 1 }],
  ["an agent writer with an extra field", { ...agent(red), extra: 1 }], ["an agent writer with both id and agentUid", { ...agent(red), agentUid: red }]];
for (const [what, writer] of withExtra) {
  for (const surface of surfaces) writerCell(`W4 ${what} is refused on ${surface.name}`, () => surface.refuses(writer));
}
for (const surface of surfaces) {
  writerCell(`W4 near miss: a person writer without the extra field is accepted on ${surface.name}`, () => surface.reads(person(alice)));
  writerCell(`W4 near miss: an agent writer without the extra field is accepted on ${surface.name}`, () => surface.reads(agent(red)));
}

for (const [name, run] of [
  ["P1 person key is the u_ owner token; pair, platform and malformed tokens refuse", personKey],
  ["P2 agent object id is the permanent agent ID; alias and lifecycle forms refuse", agentKey],
  ["P3 endpoint object id is [name, owner token]; other shapes refuse", endpointKey],
  ["P4 template, role and unknown kinds refuse by kind", reservedAndUnknownKinds],
  ["P5 assignment record accepts agent and endpoint objects with owner-token writers and stays closed", assignmentRecord],
  ["P6 add, repeat, other agent, other owner and exact remove on an agent object", agentAssignmentLifecycle],
  ["P7 endpoint assignments are keyed by name and owner together", endpointAssignmentLifecycle],
  ["P8 a stored head with channel, agent, endpoint and person assignments decodes and re-encodes", retainedHeadReadsEveryKind],
  ["P9 a person and their agents share one 64-assignment quota per object, tested on the result", sharedOwnerQuota],
  ["P10 repeated add replaces only a retired recorded writer, keeps addedAt and owner key, audits it", retiredWriterReplacement],
  ["P11 set leaves bare names and other owners alone and audits each removal and the add", setLeavesBareAndForeign],
  ["P12 a plain add of a 65th value of one category is refused over quota and stores nothing", quotaApartFromSet],
] as const) await cell(name, run);

const noRetired = { object: agentObject, owner: alice, writer: agent(blue), tag: "team:red" };
function noRetiredWriterKeepsAgentRow() {
  const old = row(agentObject, "team:red", alice, agent(red), 1000);
  assert.equal(propose([old], 1, noRetired).status, "unchanged");
}
function noRetiredWriterKeepsRowWithoutId() {
  const old = row(agentObject, "team:red", alice, oldAgent(red), 1000);
  assert.equal(propose([old], 1, noRetired).status, "unchanged");
}
function namedRetiredWriterReplacesAgentRow() {
  const old = row(agentObject, "team:red", alice, agent(red), 1000);
  const plan = propose([old], 1, { ...noRetired, retiredWriter: red });
  assert.equal(plan.status, "stored");
  assert.deepEqual(plan.status === "stored" ? plan.assignments[0]?.addedBy : null, agent(blue));
}
await cell("P13 with no retiredWriter an agent-written row is never replaced", noRetiredWriterKeepsAgentRow);
await cell("P13 with no retiredWriter a recorded agent actor with no id is never replaced", noRetiredWriterKeepsRowWithoutId);
await cell("P13 near miss: with the retired writer named, that agent's row is replaced", namedRetiredWriterReplacesAgentRow);
for (const [name, run] of writerCells) await cell(name, run);

const count = suite.passed() + suite.failed();
if (writerCells.length !== 46) suite.check(`writer cell count: built ${writerCells.length}, expected 46`, false);
if (count !== 61) suite.check(`cell count: ran ${count}, expected 61`, false);
suite.finish();
