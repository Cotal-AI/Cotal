import assert from "node:assert/strict";
import { BROKER_USER_INFO_SUBJECT, credsFromJwt, newIdentity, standaloneConnectOpts } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { jetstreamManager } from "@nats-io/jetstream";
import { encodeUser } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect } from "@nats-io/transport-node";
import { tagAppendHeaders } from "../src/tag-store-broker.js";
import { prepareTagWrite, proposeTagHead, proposeTagMutation } from "../src/tag-store-proposal.js";
import { decodeTagHead, encodeTagHead, isTagHeadSuccessor, tagRecordFits, type TagHead } from "../src/tag-store-head.js";
import type { TagAssignment, VerifiedTagObject, VerifiedTagOwner, VerifiedTagWriter } from "../src/tag-store-records.js";
import { initializeTagStore, openTagStore, readTagTerminal, writeTag, type TagWrite, type VerifiedFirstTagProvisioning } from "../src/tag-store.js";
import { startHostedAuthFixture, type HostedAuthFixture } from "./_hosted-auth-fixture.js";

const suite = createSuite();
const alice = ["https://idp.example", "alice"] as const as VerifiedTagOwner;
const bob = ["https://idp.example", "bob"] as const as VerifiedTagOwner;
const person = (id: VerifiedTagOwner) => ({ kind: "person", id } as TagAssignment["addedBy"]) as VerifiedTagWriter;
const agent = { kind: "agent", agentUid: "ag_aaaaaaaaaaaaaaaaaaaaaaaaaa" } as VerifiedTagWriter;
const object = { kind: "channel", id: "Work.release-1" } as VerifiedTagObject;
const genesis: TagHead = { v: 2, revision: 0, auditSeq: 0, assignments: [], change: null };
const limits = { subject: "$KV.cotal_tags_test.head.v1", maxMessageSize: 196_608, maxPayload: 262_144 };

function input(tag: string, fields: Partial<TagWrite> = {}): TagWrite {
  return { op: "add", tag, object, owner: alice, writer: person(alice), fixtureTimeMs: 3100, operationRef: tag, expectedRevision: 0, ...fields };
}

function row(tag: string, owner = alice, addedBy = agent): TagAssignment {
  return { v: 1, object, tag, writerOwner: owner, addedBy, addedAt: 2000 };
}

async function cell(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    suite.check(name, true);
  } catch (error) {
    suite.check(name, false, error instanceof Error ? error.stack : error);
  }
}

async function dial(fx: HostedAuthFixture, grants: string[]) {
  const { auth } = fx.accounts[0]!;
  const id = newIdentity();
  const jwt = await encodeUser("tag-proposal-fixture", fromPublic(id.id), fromPublic(auth.account.pub), {
    pub: { allow: [...grants, BROKER_USER_INFO_SUBJECT] }, sub: { allow: [`_INBOX_${id.id}.>`] },
  }, { signer: fromSeed(new TextEncoder().encode(auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + 600 });
  const nc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: credsFromJwt(jwt, id), tls: false }), reconnect: false });
  return { nc, user: id.id };
}

async function withStore(fx: HostedAuthFixture, name: string, run: (f: {
  write: (value: TagWrite) => ReturnType<typeof writeTag>;
  read: (position?: number) => Promise<TagHead>;
  terminal: (ref: string) => ReturnType<typeof readTagTerminal>;
}) => Promise<void>) {
  const account = fx.accounts[0]!;
  const space = `${account.space}-${name}`, stream = `KV_cotal_tags_${space}`, subject = `$KV.cotal_tags_${space}.head.v1`;
  const readGrants = ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.${stream}`];
  const admin = await dial(fx, [...readGrants, `$JS.API.STREAM.CREATE.${stream}`, subject]);
  try {
    const first = { user: admin.user, account: account.accountPublicKey } as VerifiedFirstTagProvisioning;
    const pin = await initializeTagStore(admin.nc, space, limits.maxMessageSize, first);
    const store = await openTagStore(admin.nc, space, pin, admin.user);
    const observer = await dial(fx, readGrants);
    try {
      const jsm = await jetstreamManager(observer.nc);
      await run({
        write: value => writeTag(store, value), terminal: ref => readTagTerminal(store, ref),
        async read(position) {
          const message = await jsm.streams.getMessage(stream, position === undefined ? { last_by_subj: subject } : { seq: position });
          assert.ok(message, "expected an independently observed retained record");
          return message.json<TagHead>();
        },
      });
    } finally {
      await observer.nc.close();
    }
  } finally {
    await admin.nc.close();
  }
}

async function parity(fx: HostedAuthFixture, op: TagWrite["op"], seeds: TagWrite[], value: TagWrite) {
  await withStore(fx, op, async ({ write, read, terminal }) => {
    for (const seed of seeds) assert.equal((await write(seed)).status, "stored");
    const before = await read();
    const proposal = proposeTagMutation(before.assignments, before.auditSeq, prepareTagWrite(value));
    assert.equal(proposal.status, "stored");
    const result = await write(value);
    assert.deepEqual(result, { status: "stored", revision: before.revision + 1, assignment: proposal.assignment, removed: proposal.removed });
    const after = await read();
    assert.deepEqual(after, {
      v: 2, revision: before.revision + 1, assignments: proposal.assignments, auditSeq: proposal.auditSeq,
      change: { ...proposal.change, terminal: {
        status: "stored", assignmentIndex: proposal.assignment === null ? null : proposal.assignments.indexOf(proposal.assignment),
      } },
    });
    assert.deepEqual(await terminal(value.operationRef), result);
    assert.deepEqual(await read(seeds.length + 1), before);
    if (op === "set") {
      assert.deepEqual(proposal.assignment, before.assignments[2]);
      assert.deepEqual(after.assignments, [before.assignments[2], before.assignments[3]]);
      assert.deepEqual(proposal.change.entries.map(e => [e.op, e.before?.tag, e.seq]), [
        ["remove", "env:a", before.auditSeq + 1], ["remove", "env:z", before.auditSeq + 2],
      ]);
    }
  });
}

async function identicalAdd(fx: HostedAuthFixture) {
  await withStore(fx, "unchanged", async ({ write, read, terminal }) => {
    const original = input("env:a", { writer: agent, fixtureTimeMs: 2000 });
    assert.equal((await write(original)).status, "stored");
    const before = await read();
    const assignments = Object.freeze(before.assignments.map(assignment => Object.freeze(assignment)));
    const next = input(original.tag, { expectedRevision: 1, operationRef: "duplicate-add" });
    const plan = proposeTagMutation(assignments, before.auditSeq, prepareTagWrite(next));
    assert.deepEqual(plan, { status: "unchanged", assignment: row(original.tag), removed: [] });
    assert.deepEqual(await write(next), { ...plan, revision: 1 });
    assert.equal(await terminal(next.operationRef), null);
    assert.deepEqual(await read(), before);
  });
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

const fx = await startHostedAuthFixture("tag-proposal", 1, { maxPayload: limits.maxPayload });
try {
  await cell("Add matches the donor result and full record", () => parity(fx, "add", [], input("env:a")));
  await cell("Remove matches the donor result, full record and retained predecessor", () => parity(fx, "remove", [input("env:a")],
    input("env:a", { op: "remove", expectedRevision: 1, operationRef: "remove-a" })));
  await cell("Set matches the donor, keeps desired and foreign rows, and audits reverse insertion in byte order", () => parity(fx, "set", [
    input("env:z"), input("env:a", { expectedRevision: 1 }), input("env:keep", { expectedRevision: 2, writer: agent }),
    input("env:a", { expectedRevision: 3, owner: bob, writer: person(bob), operationRef: "bob-a" }),
  ], input("env:keep", { op: "set", expectedRevision: 4, operationRef: "set-keep", fixtureTimeMs: 4200 })));
  await cell("Identical add keeps original writer and time with no mutation audit", () => identicalAdd(fx));
  await cell("Quota, stale revision and sequence refusals are named and yield no audit", namedRefusals);
  await cell("Explicit input time supplies creation and audit without reading the clock", explicitTime);
  await cell("Shrinking set must fit its complete encoded audit and readback envelope", encodedCapacity);
  await cell("Codec and successor controls preserve strict same-revision bytes and revision/audit increments", recordControls);
} finally {
  await fx.close();
  const count = suite.passed() + suite.failed();
  if (count !== 8) suite.check(`cell count: ran ${count}, expected 8`, false);
  suite.finish();
}
