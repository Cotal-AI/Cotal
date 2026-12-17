import assert from "node:assert/strict";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { Terminal } from "../src/channel-tag-join-records.js";
import type { JoinStore } from "../src/channel-tag-join.js";
import {
  parseTag, parseTagObjectKey, type TagAssignment, type VerifiedTagOwner, type VerifiedTagWriter,
} from "../src/tag-store-records.js";
import { prepareTagWrite } from "../src/tag-store-proposal.js";
import { at, input, owner, person, reopen, revision, target, using, writer, type Fixture } from "./_channel-tag-join.js";

const suite = createSuite();
const stream = "JOIN_FIXTURE";
const bob = "u_bbbbbbbbbbbbbbbbbbbbbbbbbb" as VerifiedTagOwner;
const agentId = "ag_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const agent = { kind: "agent", id: agentId } as unknown as VerifiedTagWriter;
const rev = (advance: number) => String(BigInt(revision) + BigInt(advance));
function row(tag: string, writerOwner = owner, addedBy: TagAssignment["addedBy"] = writer, addedAt = at): TagAssignment {
  return { v: 1, object: target, tag, writerOwner, addedBy, addedAt };
}

function grammar() {
  const longest = `${"a".repeat(64)}:${"0".repeat(64)}`;
  for (const tag of ["a", "0-z_9", "env:prod", longest]) assert.deepEqual(parseTag(tag), tag);
  for (const tag of ["", ":a", "a:", "a:b:c"]) assert.throws(() => parseTag(tag), /tag-components/);
  for (const tag of ["a".repeat(65), `a:${"b".repeat(65)}`, `${"a".repeat(64)}:${"b".repeat(65)}`]) {
    assert.throws(() => parseTag(tag), /tag-component-length/);
  }
  for (const tag of ["A", "é", "_a", "-a", "a b", "a\n", "a:*", "a:x\0"]) assert.throws(() => parseTag(tag), /tag-component-characters/);
}

function objectKeys() {
  const exact = { kind: "person", id: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa" } as const;
  assert.deepEqual(parseTagObjectKey(exact), exact);
  assert.deepEqual(parseTagObjectKey(target), target);
  for (const id of ["x\ny", "x\n", "x.*", "x.>", "x/1", "x..1", "a".repeat(4097)]) {
    assert.throws(() => parseTagObjectKey({ kind: "channel", id }), /tag-channel-key/);
  }
  for (const id of [["", "x"], ["https://idp.example", "alice"], "u_aaaaaaaaaaaaaaaaaaaaaaaaa", "p_aaaaaaaaaaaaaaaaaaaaaaaaaa", "alias"]) {
    assert.throws(() => parseTagObjectKey({ kind: "person", id }), /tag-person-key/);
  }
  for (const kind of ["role", "template"]) {
    assert.throws(() => parseTagObjectKey({ kind, id: "alias" }), new RegExp(`tag-object-kind.*${kind}`));
  }
}

function bareSet() {
  assert.throws(() => prepareTagWrite({ ...input("bare").mutation, op: "set", tag: "team", fixtureTimeMs: at, operationRef: "bare" }),
    /tag-set-requires-value/);
}

async function mutation(f: Fixture, store: JoinStore, index: number, tag: string, fields: Partial<ReturnType<typeof input>["mutation"]> = {}) {
  const req = input(`edit-${index}`, { revision: rev(index), mutation: { ...input("fixture").mutation, tag, ...fields } });
  const admitted = await store.admit(req, 1);
  assert.equal(admitted.status, "admitted");
  const result = await store.decide(admitted.creator);
  assert.equal(result.status, "terminal");
  const position = (index + 1) * 3 + 1;
  const message = await f.observer.streams.getMessage(stream, { seq: position });
  assert(message);
  const terminal = message.json<Terminal>();
  assert.deepEqual(result, { status: "terminal", ref: admitted.creator.ref, outcome: terminal.outcome, cleanupOwed: false });
  assert.equal(terminal.at, f.authority.now);
  assert.equal(terminal.marker.seq, position - 1);
  return { position, message, terminal, ref: admitted.creator.ref };
}

async function removeAndReadd(f: Fixture, store: JoinStore) {
  const first = await mutation(f, store, 0, "team:red");
  const previous = row("team:red");
  assert.deepEqual(first.terminal.outcome, { kind: "stored", revision: rev(1), assignment: previous, removed: [] });
  f.authority.change(() => { f.authority.now = 1100; });
  const removed = await mutation(f, store, 1, "team:red", { op: "remove", writer: person(bob) });
  assert.deepEqual(removed.terminal, { kind: "terminal", ref: removed.ref, marker: removed.terminal.marker, at: 1100,
    outcome: { kind: "stored", revision: rev(2), assignment: null, removed: [previous] }, assignments: [],
    audit: [{ v: 1, seq: 2, op: "remove", writer: person(bob), at: 1100, before: previous, after: null }],
    charge: 1, work: { kind: "save", ref: removed.ref },
  });
  f.authority.change(() => { f.authority.now = 1200; });
  const readded = await mutation(f, store, 2, "team:red");
  const replacement = row("team:red", owner, writer, 1200);
  assert.deepEqual(readded.terminal.assignments, [replacement]);
  assert.deepEqual(readded.terminal.audit, [{ v: 1, seq: 3, op: "write", writer, at: 1200, before: null, after: replacement }]);
  assert.deepEqual((await f.observer.streams.getMessage(stream, { seq: removed.position }))?.data, removed.message.data);
  assert.deepEqual(await (await reopen(f)).inspect(removed.ref, 1), { status: "terminal", ref: removed.ref,
    outcome: removed.terminal.outcome, cleanupOwed: false });
}

async function groupedSet(f: Fixture, store: JoinStore) {
  const ownZ = row("team:z"), ownA = row("team:a"), foreign = row("team:a", bob, person(bob));
  await mutation(f, store, 0, ownZ.tag);
  await mutation(f, store, 1, ownA.tag);
  await mutation(f, store, 2, foreign.tag, { owner: bob, writer: person(bob) });
  f.authority.change(() => { f.authority.now = 1100; });
  const saved = await mutation(f, store, 3, "team:keep", { op: "set", writer: agent });
  const desired = row("team:keep", owner, agent, 1100);
  assert.deepEqual(saved.terminal, { kind: "terminal", ref: saved.ref, marker: saved.terminal.marker, at: 1100,
    outcome: { kind: "stored", revision: rev(4), assignment: desired, removed: [ownA, ownZ] }, assignments: [foreign, desired],
    audit: [{ v: 1, seq: 4, op: "remove", writer: agent, at: 1100, before: ownA, after: null },
      { v: 1, seq: 5, op: "remove", writer: agent, at: 1100, before: ownZ, after: null },
      { v: 1, seq: 6, op: "write", writer: agent, at: 1100, before: null, after: desired }],
    charge: 1, work: { kind: "save", ref: saved.ref },
  });
  const stats = (await f.observer.streams.info(stream)).state;
  assert.deepEqual([stats.first_seq, stats.last_seq, stats.messages], [1, saved.position, saved.position]);
}

async function agentAuditWriterEqualsAddedBy(f: Fixture, store: JoinStore) {
  const saved = await mutation(f, store, 0, "team:agent", { writer: agent });
  const entry = saved.terminal.audit[0];
  assert.deepEqual(entry?.writer, { kind: "agent", id: agentId });
  assert.deepEqual(entry?.writer, saved.terminal.assignments?.[0]?.addedBy);
}

async function personAuditWriterEqualsAddedBy(f: Fixture, store: JoinStore) {
  const saved = await mutation(f, store, 0, "team:person");
  const entry = saved.terminal.audit[0];
  assert.deepEqual(entry?.writer, writer);
  assert.deepEqual(entry?.writer, saved.terminal.assignments?.[0]?.addedBy);
}

for (const [name, run] of [
  ["Grammar: exact ASCII, length, separators and full-string checks", grammar],
  ["Canonical channel and exact person keys; other kinds refuse", objectKeys],
  ["Set refuses a bare name", bareSet],
  ["Isolated joined remove and re-add retain old audited snapshots", () => using(removeAndReadd)],
  ["Isolated joined set audits sorted removals and insertion atomically", () => using(groupedSet)],
  ["W5 a joined agent write's audit writer equals addedBy in the { kind, id } shape", () => using(agentAuditWriterEqualsAddedBy)],
  ["W5 near miss: a joined person write's audit writer equals addedBy", () => using(personAuditWriterEqualsAddedBy)],
] as const) {
  try { await run(); suite.check(name, true); }
  catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
}
const count = suite.passed() + suite.failed();
if (count !== 7) suite.check(`cell count: ran ${count}, expected 7`, false);
suite.finish();
