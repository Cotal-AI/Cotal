import assert from "node:assert/strict";
import { credsFromJwt, newIdentity, standaloneConnectOpts } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { jetstreamManager, type JetStreamManager, type MsgRequest } from "@nats-io/jetstream";
import { encodeUser } from "@nats-io/jwt";
import { Kvm } from "@nats-io/kv";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  initializeTagStore, openTagStore, readObjectTags, writeTag, type TagStore, type TagWrite, type TagWriteResult,
} from "../src/tag-store.js";
import {
  parseTag, parseTagObjectKey, type TagAssignment, type TagAuditEntry, type TagObjectKey,
  type VerifiedRetiredTagWriter, type VerifiedTagObject, type VerifiedTagOwner, type VerifiedTagWriter,
} from "../src/tag-store-records.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const suite = createSuite();
const fx = await startHostedAuthFixture("tags", 1, { maxPayload: 262_144 });
const account = fx.accounts[0]!;
const headKey = "head.v1";
const maxMessageSize = 196_608;
const alice = ["https://idp.example", "alice"] as const as VerifiedTagOwner;
const bob = ["https://idp.example", "bob"] as const as VerifiedTagOwner;
// The fixture supplies the proofs the future authority will establish before invoking the store.
const person = (id: VerifiedTagOwner): VerifiedTagWriter => ({ kind: "person", id } as TagAssignment["addedBy"]) as VerifiedTagWriter;
const agentUid = "ag_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const retiredId = agentUid as VerifiedRetiredTagWriter;
const agent = { kind: "agent", agentUid } as VerifiedTagWriter;
const channel = (id: string): VerifiedTagObject => ({ kind: "channel", id }) as VerifiedTagObject;
const object = channel("Work.release-1");
const otherObject = ({ kind: "person", id: bob } as TagObjectKey) as VerifiedTagObject;
const firstTime = 1000;

type Fixture = { store: TagStore; nc: NatsConnection; jsm: JetStreamManager; bucket: string; subject: string; stream: string };
type Scope = Fixture & { peer: NatsConnection };
type ExpectedChange = { operationRef: string; entries: TagAuditEntry[] };

async function dial(publish: string[]): Promise<NatsConnection> {
  const id = newIdentity();
  const jwt = await encodeUser("tag-store-fixture", fromPublic(id.id), fromPublic(account.auth.account.pub), {
    pub: { allow: publish }, sub: { allow: [`_INBOX_${id.id}.>`] },
  }, { signer: fromSeed(new TextEncoder().encode(account.auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + 600 });
  return connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: credsFromJwt(jwt, id), tls: false }), reconnect: false });
}

async function cell(observer: JetStreamManager, admin: NatsConnection, name: string, run: (f: Scope) => Promise<void>): Promise<void> {
  const space = `${account.space}-${suite.passed() + suite.failed()}`;
  const bucket = `cotal_tags_${space}`, stream = `KV_${bucket}`, subject = `$KV.${bucket}.${headKey}`;
  const grants = ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.${stream}`, subject];
  let nc: NatsConnection | undefined, peer: NatsConnection | undefined;
  try {
    await initializeTagStore(admin, space, maxMessageSize);
    nc = await dial(grants);
    peer = await dial(grants);
    await run({ store: await openTagStore(nc, space), nc, jsm: observer, bucket, subject, stream, peer });
    suite.check(name, true);
  } catch (error) {
    suite.check(name, false, error instanceof Error ? error.stack : error);
  } finally {
    await nc?.close();
    await peer?.close();
  }
}

function request(operationRef: string, expectedRevision: number, tag: string, fields: Partial<TagWrite> = {}): TagWrite {
  return { op: "add", object, owner: alice, writer: person(alice), tag, at: firstTime, operationRef, expectedRevision, ...fields };
}

function assignment(input: TagWrite, addedAt = input.at): TagAssignment {
  return { v: 1, object: input.object, tag: input.tag, writerOwner: input.owner, addedBy: input.writer, addedAt };
}

function audit(input: TagWrite, seq: number, before: TagAssignment | null, after: TagAssignment | null): TagAuditEntry {
  return { v: 1, seq, op: after === null ? "remove" : "write", writer: input.writer, at: input.at, before, after };
}

function change(input: TagWrite, ...entries: TagAuditEntry[]): ExpectedChange {
  return { operationRef: input.operationRef, entries };
}

function result(revision: number, current: TagAssignment | null, removed: TagAssignment[] = [], status = "stored") {
  return { status, revision, assignment: current, removed };
}

async function checkWrite(store: TagStore, input: TagWrite, expected: TagWriteResult | ReturnType<typeof result>) {
  assert.deepEqual(await writeTag(store, input), expected);
}

async function stored(f: Fixture, request: MsgRequest = { last_by_subj: f.subject }) {
  const message = await f.jsm.streams.getMessage(f.stream, request);
  assert.ok(message, "expected a retained tag head");
  assert.equal(message.subject, f.subject);
  return message;
}

async function checkState(f: Fixture, assignments: TagAssignment[], changes: ExpectedChange[], physicalCopies = 0): Promise<void> {
  const info = await f.jsm.streams.info(f.stream);
  assert.equal(info.state.messages, 1 + changes.length + physicalCopies);
  const initial = await stored(f, { seq: 1 });
  assert.deepEqual(initial.json(), { v: 1, revision: 0, auditSeq: 0, assignments: [], change: null });
  let revision = 0, auditCount = 0;
  for (let seq = 2; seq <= info.state.last_seq; seq++) {
    const raw = await stored(f, { seq });
    const head = raw.json<{ revision: number; auditSeq: number; change: ExpectedChange }>();
    if (head.revision === revision) continue;
    assert.equal(head.revision, ++revision);
    const expected = changes[revision - 1]!;
    assert.deepEqual(head.change, expected);
    auditCount += expected.entries.length;
    assert.equal(head.auditSeq, auditCount);
  }
  assert.equal(revision, changes.length);
  assert.equal(auditCount, changes.reduce((count, item) => count + item.entries.length, 0));
  assert.deepEqual((await stored(f)).json(), {
    v: 1, revision, auditSeq: auditCount, assignments, change: changes.at(-1) ?? null,
  });
  const targets = new Map([object, otherObject, ...assignments.map(entry => entry.object as VerifiedTagObject)]
    .map(target => [JSON.stringify(target), target]));
  for (const target of targets.values()) {
    const matching = assignments.filter(entry => JSON.stringify(entry.object) === JSON.stringify(target));
    assert.deepEqual(await readObjectTags(f.store, target), { revision, assignments: matching });
  }
}

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release, wait };
}

/** Hold the next native publish after the leader read. Other connections use the real broker directly. */
function holdPublish(f: Fixture, action: "send" | "interrupt" | "lose-ack" = "send", capture?: (body: Uint8Array) => void) {
  const reached = latch(), resume = latch();
  const original = f.nc.request;
  f.nc.request = async function (subject, body, options) {
    if (subject !== f.subject) return original.call(this, subject, body, options);
    this.request = original;
    if (body instanceof Uint8Array) capture?.(body);
    reached.release();
    await resume.wait;
    if (action === "interrupt") throw new Error("fixture interrupted before publish");
    const reply = await original.call(this, subject, body, options);
    if (action === "lose-ack") throw new Error("fixture discarded the broker acknowledgement");
    return reply;
  };
  return { reached: reached.wait, release: resume.release };
}

async function duringPublish(f: Fixture, input: TagWrite, other: () => Promise<void>, action?: "interrupt" | "lose-ack") {
  const gate = holdPublish(f, action);
  const attempt = writeTag(f.store, input);
  try {
    await Promise.race([gate.reached, attempt.then(() => assert.fail("write returned before its CAS"))]);
    await other();
  } finally {
    gate.release();
  }
  return attempt;
}

async function grammar(f: Scope) {
  const longest = `${"a".repeat(64)}:${"0".repeat(64)}`;
  for (const tag of ["a", "0-z_9", "env:prod", longest]) assert.deepEqual(parseTag(tag), tag);
  for (const tag of ["", ":a", "a:", "a:b:c"]) assert.throws(() => parseTag(tag), /tag-components/);
  for (const tag of ["a".repeat(65), `a:${"b".repeat(65)}`, `${"a".repeat(64)}:${"b".repeat(65)}`]) {
    assert.throws(() => parseTag(tag), /tag-component-length/);
  }
  for (const tag of ["A", "é", "_a", "-a", "a b", "a\n", "a:*", "a:x\0"]) assert.throws(() => parseTag(tag), /tag-component-characters/);
  await assert.rejects(writeTag(f.store, request("invalid-tag", 0, "x\n")), /tag-component-characters/);
  await checkState(f, [], []);
}

async function objectKeys(f: Scope) {
  const exact = { kind: "person", id: ["https://idp.example/Issuer", "subject\u0301"] } as const;
  assert.deepEqual(parseTagObjectKey(exact), exact);
  assert.deepEqual(parseTagObjectKey(object), object);
  for (const id of ["x\ny", "x\n", "x.*", "x.>", "x/1", "x..1", "a".repeat(4097)]) {
    assert.throws(() => parseTagObjectKey({ kind: "channel", id }), /tag-channel-key/);
  }
  for (const id of [["", "x"], ["a", "é".repeat(513)], ["a", "\ud800"], ["person-only"], "alias"]) {
    assert.throws(() => parseTagObjectKey({ kind: "person", id }), /tag-person-key/);
  }
  for (const kind of ["agent", "endpoint", "role", "template"]) {
    const invalid = { kind, id: "alias" } as unknown as VerifiedTagObject;
    await assert.rejects(writeTag(f.store, request(kind, 0, "tag", { object: invalid })), new RegExp(`tag-object-kind.*${kind}`));
    await assert.rejects(readObjectTags(f.store, invalid), new RegExp(`tag-object-kind.*${kind}`));
  }
  const tag = request("person-target", 0, "tag", { object: otherObject });
  const a = assignment(tag);
  await checkWrite(f.store, tag, result(1, a));
  await checkState(f, [a], [change(tag, audit(tag, 1, null, a))]);
  assert.deepEqual(await readObjectTags(f.store, exact as VerifiedTagObject), { revision: 1, assignments: [] });
}

async function identical(f: Scope) {
  const add = request("add", 0, "tag");
  const a = assignment(add);
  await checkWrite(f.store, add, result(1, a));
  await checkWrite(f.store, request("again", 1, "tag", { writer: agent, at: firstTime + 1 }), result(1, a, [], "unchanged"));
  await checkState(f, [a], [change(add, audit(add, 1, null, a))]);
}

async function removeAdd(f: Scope) {
  const add = request("add", 0, "tag"), remove = request("remove", 1, "tag", { op: "remove", writer: person(bob), at: 1100 });
  const readd = request("readd", 2, "tag", { at: 1200 });
  const a = assignment(add), b = assignment(readd);
  await checkWrite(f.store, add, result(1, a));
  await checkWrite(f.store, remove, result(2, null, [a]));
  await checkState(f, [], [change(add, audit(add, 1, null, a)), change(remove, audit(remove, 2, a, null))]);
  await checkWrite(f.store, { ...remove, expectedRevision: 2, operationRef: "absent" }, result(2, null, [], "unchanged"));
  await checkWrite(f.store, readd, result(3, b));
  await checkState(f, [b], [change(add, audit(add, 1, null, a)), change(remove, audit(remove, 2, a, null)), change(readd, audit(readd, 3, null, b))]);
}

async function separateOwners(f: Scope) {
  const first = request("alice", 0, "tag"), second = request("bob", 1, "tag", { owner: bob, writer: person(bob) });
  const a = assignment(first), b = assignment(second);
  await checkWrite(f.store, first, result(1, a));
  await checkWrite(f.store, second, result(2, b));
  await checkState(f, [a, b], [change(first, audit(first, 1, null, a)), change(second, audit(second, 2, null, b))]);
}

async function quota(f: Scope) {
  const changes: ExpectedChange[] = [], assignments: TagAssignment[] = [];
  for (let i = 0; i < 64; i++) {
    const input = request(`create-${i}`, i, `tag-${i}`, { writer: i % 2 ? agent : person(alice) });
    const a = assignment(input);
    await checkWrite(f.store, input, result(i + 1, a));
    assignments.push(a);
    changes.push(change(input, audit(input, i + 1, null, a)));
  }
  await checkWrite(f.store, request("limit", 64, "overflow"), { status: "refused", reason: "tag-owner-quota", revision: 64 });
  const input = request("bob-extra", 64, "overflow", { owner: bob, writer: person(bob) });
  const a = assignment(input);
  await checkWrite(f.store, input, result(65, a));
  await checkState(f, [...assignments, a], [...changes, change(input, audit(input, 65, null, a))]);
}

async function race(f: Scope, reversed: boolean) {
  const space = f.bucket.slice("cotal_tags_".length);
  const competitor = await openTagStore(f.peer, space);
  const a = request("alice", 0, "x"), b = request("bob", 0, "y", { owner: bob, writer: person(bob) });
  const [winner, loser] = reversed ? [b, a] : [a, b];
  const first = assignment(winner), second = assignment(loser);
  const lost = await duringPublish(f, loser, () => checkWrite(competitor, winner, result(1, first)));
  assert.deepEqual(lost, { status: "cas-lost" });
  await checkState(f, [first], [change(winner, audit(winner, 1, null, first))]);
  await checkWrite(f.store, loser, { status: "refused", reason: "stale-revision", revision: 1 });
  await checkWrite(f.store, { ...loser, expectedRevision: 1 }, result(2, second));
  await checkState(f, [first, second], [change(winner, audit(winner, 1, null, first)), change(loser, audit(loser, 2, null, second))]);
}

async function physicalOnly(f: Scope) {
  const input = request("first", 0, "x"), a = assignment(input);
  const lost = await duringPublish(f, input, async () => {
    const old = await stored(f);
    const kv = await new Kvm(f.peer).open(f.bucket, { allow_direct: false });
    await kv.update(headKey, old.data, old.seq);
  });
  assert.deepEqual(lost, { status: "cas-lost" });
  await checkState(f, [], [], 1);
  await checkWrite(f.store, input, result(1, a));
  await checkState(f, [a], [change(input, audit(input, 1, null, a))], 1);
}

async function bareSet(f: Scope) {
  await assert.rejects(writeTag(f.store, request("bare", 0, "team", { op: "set" })), /tag-set-requires-value/);
  await checkState(f, [], []);
}

async function setValues(f: Scope) {
  const inputs = [request("red", 0, "team:red"), request("blue", 1, "team:blue"), request("bare", 2, "team"),
    request("foreign", 3, "team:red", { owner: bob, writer: person(bob) }), request("other-category", 4, "team-alt:red")];
  const records = inputs.map(input => assignment(input));
  const changes = inputs.map((input, i) => change(input, audit(input, i + 1, null, records[i]!)));
  for (const [i, input] of inputs.entries()) await checkWrite(f.store, input, result(i + 1, records[i]!));
  const [red, blue, bare, foreign, otherCategory] = records as [TagAssignment, TagAssignment, TagAssignment, TagAssignment, TagAssignment];
  const keep = request("keep-blue", 5, "team:blue", { op: "set", at: 1100, writer: agent });
  await checkWrite(f.store, keep, result(6, blue, [red]));
  changes.push(change(keep, audit(keep, 6, red, null)));
  await checkState(f, [blue, bare, foreign, otherCategory], changes);
  await checkWrite(f.store, { ...keep, expectedRevision: 6, operationRef: "keep-again" }, result(6, blue, [], "unchanged"));
  const replace = request("replace", 6, "team:green", { op: "set", at: 1200 });
  const green = assignment(replace);
  await checkWrite(f.store, replace, result(7, green, [blue]));
  changes.push(change(replace, audit(replace, 7, blue, null), audit(replace, 8, null, green)));
  await checkState(f, [bare, foreign, otherCategory, green], changes);
}

async function interruptedSet(f: Scope) {
  const add = request("old", 0, "team:old"), a = assignment(add);
  await checkWrite(f.store, add, result(1, a));
  const attempt = request("interrupted-set", 1, "team:new", { op: "set" });
  const expected = [change(add, audit(add, 1, null, a))];
  assert.deepEqual(await duringPublish(f, attempt, () => checkState(f, [a], expected), "interrupt"), {
    status: "unknown", operationRef: attempt.operationRef, previousKvRevision: 2,
  });
  await checkState(f, [a], expected);
}

async function retiredWriter(f: Scope) {
  const add = request("old-writer", 0, "tag", { writer: agent });
  const replace = request("new-writer", 1, "tag", { retiredWriter: retiredId, at: 1100 });
  const before = assignment(add), after = assignment(replace, add.at);
  await checkWrite(f.store, add, result(1, before));
  await checkWrite(f.store, replace, result(2, after));
  await checkState(f, [after], [change(add, audit(add, 1, null, before)), change(replace, audit(replace, 2, before, after))]);
}

async function lostAck(f: Scope) {
  const add = request("opaque:original\u0000←", 0, "x"), a = assignment(add);
  const reply = await duringPublish(f, add, async () => {}, "lose-ack");
  assert.equal(reply.status, "unknown");
  assert.deepEqual(reply, { status: "unknown", operationRef: add.operationRef, previousKvRevision: 1 });
  const remove = request("next", 1, "x", { op: "remove" });
  await checkWrite(f.store, remove, result(2, null, [a]));
  const committed = await stored(f, { seq: reply.previousKvRevision + 1 });
  assert.deepEqual(committed.json<{ change: unknown }>().change, change(add, audit(add, 1, null, a)));
  await checkState(f, [], [change(add, audit(add, 1, null, a)), change(remove, audit(remove, 2, a, null))]);
}

async function capacity(f: Scope) {
  const bigObject = channel("a".repeat(4096));
  const changes: ExpectedChange[] = [], assignments: TagAssignment[] = [];
  for (let i = 0; i < 30; i++) {
    const owner = ["\u0001".repeat(1024), `${i}`.padEnd(1024, "\u0002")] as const as VerifiedTagOwner;
    const input = request(`capacity-${i}`, i, "x", { object: bigObject, owner, writer: person(owner) });
    const a = assignment(input), event = change(input, audit(input, i + 1, null, a));
    const candidate = Buffer.byteLength(JSON.stringify({ v: 1, revision: i + 1, auditSeq: i + 1, assignments: [...assignments, a], change: event }));
    const outcome = await writeTag(f.store, input);
    if (outcome.status === "refused") {
      assert.deepEqual(outcome, { status: "refused", reason: "tag-store-capacity", revision: i });
      const prior = await stored(f);
      assert.ok(i >= 2 && prior.data.byteLength < maxMessageSize && candidate > maxMessageSize);
      const readReply = await f.nc.request(`$JS.API.STREAM.MSG.GET.${f.stream}`, JSON.stringify({ last_by_subj: f.subject }));
      console.log(`  capacity: ${i} owners / ${i} tags fit at ${prior.data.byteLength} body bytes (${readReply.data.byteLength} leader reply bytes); next needs ${candidate} body bytes (max message ${maxMessageSize}, max payload ${f.nc.info?.max_payload})`);
      await checkState(f, assignments, changes);
      return;
    }
    assert.deepEqual(outcome, result(i + 1, a));
    assert.equal((await stored(f)).data.byteLength, candidate);
    assignments.push(a);
    changes.push(event);
  }
  assert.fail("object never reached the byte bound");
}

async function malformed(f: Scope) {
  const kv = await new Kvm(f.peer).open(f.bucket, { allow_direct: false });
  const old = await stored(f);
  const bad = JSON.stringify({ ...old.json<object>(), assignments: [{ v: 1, object, tag: "x", addedBy: person(alice), addedAt: firstTime }] });
  await kv.update(headKey, bad, old.seq);
  await assert.rejects(readObjectTags(f.store, object), /tag-store-invalid-head/);
  await assert.rejects(writeTag(f.store, request("bad-head", 0, "x")), /tag-store-invalid-head/);
  assert.equal((await f.jsm.streams.info(f.stream)).state.messages, 2);
  assert.equal((await stored(f)).string(), bad);
  assert.deepEqual(old.json(), { v: 1, revision: 0, auditSeq: 0, assignments: [], change: null });
}

const cells: [string, (f: Scope) => Promise<void>][] = [
  ["Grammar: exact ASCII, length, separators and full-string checks", grammar],
  ["DECISION 2: canonical channel and exact person keys, other kinds refuse", objectKeys],
  ["DECISION 3: identical add preserves original writer, timestamp and revision", identical],
  ["DECISION 3: remove, absent remove and re-add retain old snapshots", removeAdd],
  ["Same tag spelling on two owners is two assignments", separateOwners],
  ["64 tags per owner across person and agents; another owner can add", quota],
  ["DECISION 3: Alice wins race; Bob loses CAS then sees stale revision", f => race(f, false)],
  ["DECISION 3: Bob wins race; Alice loses CAS then sees stale revision", f => race(f, true)],
  ["DECISION 3: physical collision without logical revision change", physicalOnly],
  ["DECISION 4: set refuses a bare name", bareSet],
  ["DECISION 3; DECISION 4; DECISION 5: set retains desired record and foreign owners, or replaces with grouped audit", setValues],
  ["DECISION 3; DECISION 4; DECISION 5: interrupted set leaves old values and audit", interruptedSet],
  ["DECISION 3: retired writer replacement preserves creation time", retiredWriter],
  ["DECISION 3: lost acknowledgement leaves exact operation reference in retained change", lostAck],
  ["Exact byte capacity refuses an oversized object and preserves the current head", capacity],
  ["An ownerless or corrupt head fails closed for reads and writes", malformed],
];

let admin: NatsConnection | undefined, observer: NatsConnection | undefined;
try {
  admin = await dial(["$JS.API.INFO", "$JS.API.STREAM.INFO.*", "$JS.API.STREAM.CREATE.*", "$KV.>"]);
  observer = await dial(["$JS.API.INFO", "$JS.API.STREAM.INFO.*", "$JS.API.STREAM.MSG.GET.*"]);
  const jsm = await jetstreamManager(observer);
  for (const [name, run] of cells) await cell(jsm, admin, name, run);
} finally {
  await admin?.close();
  await observer?.close();
  await fx.close();
  const count = suite.passed() + suite.failed();
  if (count !== 16) suite.check(`cell count: ran ${count}, expected 16`, false);
  suite.finish();
}
