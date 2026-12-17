import assert from "node:assert/strict";
import { createSuite } from "@cotal-ai/smoke-kit";
import { tagAppendHeaders } from "../src/tag-store-broker.js";
import { prepareTagWrite, proposeTagHead, proposeTagMutation, type TagMutationInput } from "../src/tag-store-proposal.js";
import { decodeTagHead, encodeTagHead, isTagHeadSuccessor, tagRecordFits, type TagHead } from "../src/tag-store-head.js";
import type { TagAssignment, VerifiedTagObject, VerifiedTagOwner, VerifiedTagWriter } from "../src/tag-store-records.js";

const suite = createSuite();
const alice = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa" as VerifiedTagOwner;
const bob = "u_bbbbbbbbbbbbbbbbbbbbbbbbbb" as VerifiedTagOwner;
const person = (id: VerifiedTagOwner) => ({ kind: "person", id } as TagAssignment["addedBy"]) as VerifiedTagWriter;
const agent = { kind: "agent", id: "ag_aaaaaaaaaaaaaaaaaaaaaaaaaa" } as unknown as VerifiedTagWriter;
const object = { kind: "channel", id: "Work.release-1" } as VerifiedTagObject;
const genesis: TagHead = { v: 2, revision: 0, auditSeq: 0, assignments: [], change: null };
const limits = { subject: "$KV.cotal_tags_test.head.v1", maxMessageSize: 196_608, maxPayload: 262_144 };

type TagWrite = TagMutationInput & { expectedRevision: number };

function input(tag: string, fields: Partial<TagWrite> = {}): TagWrite {
  return { op: "add", tag, object, owner: alice, writer: person(alice), fixtureTimeMs: 3100, operationRef: tag, expectedRevision: 0, ...fields };
}

function row(tag: string, owner = alice, addedBy = agent, addedAt = 2000): TagAssignment {
  return { v: 1, object, tag, writerOwner: owner, addedBy, addedAt };
}

async function cell(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    suite.check(name, true);
  } catch (error) {
    suite.check(name, false, error instanceof Error ? error.stack : error);
  }
}

function createAssignment() {
  const value = input("env:a");
  const expected = row(value.tag, alice, value.writer, value.fixtureTimeMs);
  assert.deepEqual(proposeTagMutation([], 0, prepareTagWrite(value)), {
    status: "stored", assignment: expected, removed: [], assignments: [expected], auditSeq: 1,
    change: { operationRef: value.operationRef, entries: [{ v: 1, seq: 1, op: "write", writer: value.writer,
      at: value.fixtureTimeMs, before: null, after: expected }] },
  });
}

function auditWriterEqualsAddedBy() {
  const value = input("env:agent", { writer: agent });
  const plan = proposeTagMutation([], 0, prepareTagWrite(value));
  assert.equal(plan.status, "stored");
  if (plan.status !== "stored") return;
  assert.deepEqual(plan.change.entries[0]?.writer, { kind: "agent", id: "ag_aaaaaaaaaaaaaaaaaaaaaaaaaa" });
  assert.deepEqual(plan.change.entries[0]?.writer, plan.assignment?.addedBy);
}

function personAuditWriterEqualsAddedBy() {
  const plan = proposeTagMutation([], 0, prepareTagWrite(input("env:person")));
  assert.equal(plan.status, "stored");
  if (plan.status !== "stored") return;
  assert.deepEqual(plan.change.entries[0]?.writer, person(alice));
  assert.deepEqual(plan.change.entries[0]?.writer, plan.assignment?.addedBy);
}

function removeAssignment() {
  const value = input("env:a", { op: "remove", writer: person(bob), operationRef: "remove-a" });
  const before = row(value.tag);
  const foreign = row(value.tag, bob, person(bob));
  const assignments = Object.freeze([before, foreign]);
  assert.deepEqual(proposeTagMutation(assignments, 2, prepareTagWrite(value)), {
    status: "stored", assignment: null, removed: [before], assignments: [foreign], auditSeq: 3,
    change: { operationRef: value.operationRef, entries: [{ v: 1, seq: 3, op: "remove", writer: value.writer,
      at: value.fixtureTimeMs, before, after: null }] },
  });
  assert.deepEqual(assignments, [before, foreign]);
}

function groupedSet() {
  const value = input("env:keep", { op: "set", operationRef: "set-keep", fixtureTimeMs: 4200 });
  const z = row("env:z"), a = row("env:a"), keep = row(value.tag), foreign = row("env:a", bob, person(bob));
  const before = Object.freeze([z, a, keep, foreign]);
  assert.deepEqual(proposeTagMutation(before, 4, prepareTagWrite(value)), {
    status: "stored", assignment: keep, removed: [a, z], assignments: [keep, foreign], auditSeq: 6,
    change: { operationRef: "set-keep", entries: [a, z].map((assignment, i) => ({ v: 1, seq: i + 5,
      op: "remove", writer: value.writer, at: value.fixtureTimeMs, before: assignment, after: null })) },
  });
  assert.deepEqual(before, [z, a, keep, foreign]);
}

function identicalAdd() {
  const value = input("env:a");
  const assignment = Object.freeze(row(value.tag));
  assert.deepEqual(proposeTagMutation(Object.freeze([assignment]), 1, prepareTagWrite(value)),
    { status: "unchanged", assignment, removed: [] });
}

function namedRefusals() {
  const assignments = Array.from({ length: 64 }, (_, i) => row(`quota:${i}`));
  const prepared = prepareTagWrite(input("quota:extra"));
  assert.deepEqual(proposeTagMutation(assignments, 64, prepared), { status: "refused", reason: "tag-owner-quota" });
  assert.deepEqual(proposeTagMutation([], Number.MAX_SAFE_INTEGER, prepared), { status: "refused", reason: "tag-store-sequence-exhausted" });
  assert.deepEqual(proposeTagHead(genesis, prepared, 1, 2, limits, 0), { status: "refused", reason: "stale-revision", revision: 0 });
  assert.deepEqual(proposeTagHead(genesis, prepared, 0, Number.MAX_SAFE_INTEGER + 1, limits, 0), {
    status: "refused", reason: "tag-store-sequence-exhausted", revision: 0,
  });
}

function explicitTime() {
  const value = input("actual-time", { fixtureTimeMs: 4567 });
  const Clock = globalThis.Date;
  const denied = () => { throw new Error("tag proposal read the clock"); };
  globalThis.Date = new Proxy(Clock, {
    apply: denied, construct: denied,
    get(target, key, receiver) { return key === "now" ? denied : Reflect.get(target, key, receiver); },
  });
  try {
    const plan = proposeTagMutation([], 0, prepareTagWrite(value));
    assert.equal(plan.status, "stored");
    assert.equal(plan.assignment?.addedAt, 4567);
    assert.equal(plan.change.entries[0]?.at, 4567);
  } finally {
    globalThis.Date = Clock;
  }
}

function encodedCapacity() {
  const prepared = prepareTagWrite(input("env:keep", { op: "set", operationRef: 'set "é"' }));
  let before = genesis;
  for (const tag of ["env:keep", "env:z", "env:a"]) {
    const add = proposeTagHead(before, prepareTagWrite(input(tag)), before.revision, before.revision + 2, limits, 0);
    assert.equal(add.status, "stored");
    before = add.head;
  }
  const h = tagAppendHeaders("KV_cotal_tags_test", "test-id", 4, "previous-id");
  const headerBytes = Buffer.byteLength(h.toString());
  const full = proposeTagHead(before, prepared, 3, 5, limits, headerBytes);
  assert.equal(full.status, "stored");
  assert.deepEqual(decodeTagHead(full.body), full.head);
  assert.equal(full.head.assignments.length, 1);
  assert.equal(full.head.change?.entries.length, 2);
  const capped = { ...limits, maxMessageSize: full.body.byteLength + headerBytes };
  const tight = { ...capped, maxMessageSize: capped.maxMessageSize - 1 };
  const projection = encodeTagHead({ ...full.head, change: null });
  assert.equal(tagRecordFits(tight, projection.byteLength, headerBytes), true);
  const original = encodeTagHead(before);
  assert.deepEqual(proposeTagHead(before, prepared, 3, 5, capped, headerBytes), full);
  assert.deepEqual(proposeTagHead(before, prepared, 3, 5, tight, headerBytes), { status: "refused", reason: "tag-store-capacity", revision: 3 });
  assert.deepEqual(encodeTagHead(before), original);
  assert.equal(before.assignments.length, 3);
  // Native publish fits at this payload, but its base64 leader readback cannot fit.
  assert.equal(tagRecordFits({ ...capped, maxPayload: capped.maxMessageSize }, full.body.byteLength, headerBytes), false);
}

function recordControls() {
  const next = proposeTagHead(genesis, prepareTagWrite(input("env:keep")), 0, 2, limits, 0);
  assert.equal(next.status, "stored");
  const initialBytes = encodeTagHead(genesis);
  const accepts = (candidate: TagHead, bytes = encodeTagHead(candidate)) => isTagHeadSuccessor(genesis, initialBytes, candidate, bytes);
  assert.equal(accepts(next.head), true);
  assert.equal(accepts(genesis), true);
  assert.equal(accepts(genesis, new TextEncoder().encode(JSON.stringify({ ...genesis, privateField: "control" }))), false);
  assert.equal(accepts({ ...next.head, revision: 2 }), false);
  assert.equal(accepts({ ...next.head, auditSeq: 2 }), false);
  assert.equal(accepts({ ...next.head, change: null }), false);
  assert.throws(() => decodeTagHead(encodeTagHead({ ...next.head, assignments: [row("env:other")] })), /tag-store-invalid-head/);
}

await cell("Add proposes the complete owner-keyed assignment and before/after audit", createAssignment);
await cell("Remove proposes one exact audit and preserves the foreign spelling", removeAssignment);
await cell("Set preserves desired and foreign rows and audits reverse insertion in byte order", groupedSet);
await cell("Identical add keeps original writer and time with no mutation audit", identicalAdd);
await cell("Quota, stale revision and sequence refusals are named and yield no audit", namedRefusals);
await cell("Explicit input time supplies creation and audit without reading the clock", explicitTime);
await cell("Shrinking set must fit its complete encoded audit and readback envelope", encodedCapacity);
await cell("Codec and successor controls preserve strict same-revision bytes and revision/audit increments", recordControls);
await cell("W5 an agent writer's audit entry equals addedBy in the { kind, id } shape", auditWriterEqualsAddedBy);
await cell("W5 near miss: a person writer's audit entry equals addedBy", personAuditWriterEqualsAddedBy);
const count = suite.passed() + suite.failed();
if (count !== 10) suite.check(`cell count: ran ${count}, expected 10`, false);
suite.finish();
