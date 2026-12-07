import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { createSuite } from "@cotal-ai/smoke-kit";
import { jetstream, PubHeaders, type StoredMsg } from "@nats-io/jetstream";
import { headers } from "@nats-io/transport-node";
import { openJoin, provisionJoin } from "../src/channel-tag-join.js";
import type { JoinCreator, JoinStore } from "../src/channel-tag-join.js";
import type { VerifiedTagOwner } from "../src/tag-store-records.js";
import {
  at, defaultMessageSize, discardAck, dupeMs, input, intercept, latch, nextRevision, owner, person, reopen, restart, revision,
  setup, snapshot, target, until, using, writer, FixtureWitness, type Fixture,
} from "./_channel-tag-join.js";

const suite = createSuite();
const stream = "JOIN_FIXTURE";
const subject = "$KV.join_fixture.entry.v1";
const maxCharge = defaultMessageSize + Buffer.byteLength(subject) + 34;
const full = { maxMessages: 6, registrations: 1 };
const pending = { status: "unresolved" };
const noSpace = { status: "capacity" };
const unavailable = /join-(?:checkpoint|epoch|history|placement|first-use)/;
const success = { kind: "stored", revision: nextRevision,
  assignment: { v: 1, object: target, tag: "team:eng", writerOwner: owner, addedBy: writer, addedAt: at }, removed: [] };

async function admit(store: JoinStore, id = "request-1"): Promise<JoinCreator> {
  const result = await store.admit(input(id), 1);
  assert.equal(result.status, "admitted");
  return result.creator;
}

async function read(f: Fixture): Promise<StoredMsg[]> {
  const info = await f.observer.streams.info(stream);
  assert.equal(info.state.first_seq, 1);
  assert.equal(info.state.messages, info.state.last_seq);
  let bytes = 0;
  const entries: StoredMsg[] = [];
  for (let seq = 1; seq <= info.state.last_seq; seq++) {
    const msg = await f.observer.streams.getMessage(stream, { seq });
    assert.ok(msg);
    assert.equal(msg.subject, subject);
    assert.equal(msg.seq, seq);
    assert.equal(msg.header?.get(PubHeaders.ExpectedStreamHdr), stream);
    assert.equal(msg.header?.get(PubHeaders.ExpectedLastSubjectSequenceHdr), String(seq - 1));
    if (seq > 1) assert.equal(msg.header?.get(PubHeaders.ExpectedLastMsgIdHdr), entries.at(-1)?.header?.get(PubHeaders.MsgIdHdr));
    bytes += msg.data.byteLength + Buffer.byteLength(msg.header!.toString()) + Buffer.byteLength(subject) + 34;
    entries.push(msg);
  }
  assert.equal(info.state.bytes, bytes);
  return entries;
}

function events(messages: StoredMsg[]) { return messages.map(message => message.json<{ kind: string }>().kind); }

function recovered(ref: string) { return { status: "terminal", ref, outcome: { kind: "abort", revision }, cleanupOwed: false }; }
function stored(ref: string) { return { status: "terminal", ref, outcome: success, cleanupOwed: false }; }

// nats-server rebuilds a recovered stream's last message id only from messages inside the duplicate window, and the port answers before that is done.
// Until then a publish that expects the last id is refused as "wrong last msg ID" with an empty id. The probe expects an id that never matches, so it
// can never be stored, and the refusal names the id the broker holds.
async function servedAfterRestart(f: Fixture, written: StoredMsg[]): Promise<"present" | "missing"> {
  const tipId = written.at(-1)!.header!.get(PubHeaders.MsgIdHdr);
  let last = "";
  for (let attempt = 0; attempt < 150; attempt++) {
    const info = await f.observer.streams.info(stream).then(found => found, () => undefined);
    if (info?.state.last_seq === written.length - 1) {
      const kept = await f.observer.streams.getMessage(stream, { seq: info.state.last_seq });
      assert.equal(kept?.header?.get(PubHeaders.MsgIdHdr), written.at(-2)!.header!.get(PubHeaders.MsgIdHdr));
      assert.deepEqual(Buffer.from(kept!.data), Buffer.from(written.at(-2)!.data));
      return "missing";
    }
    if (info?.state.last_seq === written.length) {
      const probe = headers();
      probe.set(PubHeaders.ExpectedStreamHdr, stream);
      probe.set(PubHeaders.ExpectedLastSubjectSequenceHdr, String(written.length));
      probe.set(PubHeaders.ExpectedLastMsgIdHdr, "never-stored");
      const answer = await f.nc.request(subject, new Uint8Array(), { headers: probe, timeout: 2000 }).then(reply => reply.json<{ error?: { err_code?: number; description?: string } }>(), () => undefined);
      last = JSON.stringify(answer);
      assert.notEqual(answer?.error, undefined, "a probe that expects another id is never stored");
      if (answer?.error?.err_code === 10070 && answer.error.description?.endsWith(`: ${tipId}`)) return "present";
    }
    await delay(100);
  }
  throw new Error(`the restarted broker never served the stored tip (${tipId}): ${last}`);
}

async function crashAfterPublish(f: Fixture, store: JoinStore) {
  const creator = await admit(store);
  const reached = latch(), allow = latch();
  f.authority.beforeTerminal = async () => { reached.release(); await allow.wait; };
  let sends = 0;
  intercept(f.nc, async (send, body) => {
    if (JSON.parse(Buffer.from(body).toString()).kind !== "terminal") return send();
    sends++;
    await send();
    await f.nc.close();
    throw new Error("fixture publisher died before receiving its acknowledgement");
  });
  const decision = store.decide(creator);
  await Promise.race([reached.wait, decision.then(() => assert.fail("returned before terminal cut"))]);
  try { assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared"]); }
  finally { allow.release(); }
  assert.deepEqual(await decision, pending);
  assert.equal(sends, 1);
  const written = await read(f);
  assert.deepEqual(events(written), ["genesis", "registration", "prepared", "terminal"]);
  await restart(f);
  if (await servedAfterRestart(f, written) === "missing") {
    // The broker lost the acknowledged terminal in the stop: the witness still holds it as possible history, so the only correct result is the named refusal.
    await assert.rejects(() => reopen(f), /join-checkpoint/);
    assert.equal((await f.observer.streams.info(stream)).state.last_seq, written.length - 1, "the refused open wrote nothing");
    return;
  }
  const fresh = await reopen(f);
  assert.deepEqual(await fresh.inspect(creator.ref, 1), stored(creator.ref));
  const before = await read(f);
  assert.deepEqual(events(before), ["genesis", "registration", "prepared", "terminal"]);
  const last = before[3]!.json<Record<string, unknown>>();
  assert.deepEqual(last.outcome, success);
  assert.deepEqual(last.assignments, [success.assignment]);
  assert.deepEqual(last.audit, [{ v: 1, seq: 1, op: "write", writer, at, before: null, after: success.assignment }]);
  assert.deepEqual(last.work, { kind: "save", ref: creator.ref });
  assert.equal(last.charge, 1);
  assert.deepEqual(await fresh.admit(input("other", { revision: nextRevision }), 1).then(result => result.status), "admitted");
  assert.deepEqual(await fresh.inspect(creator.ref, 1), stored(creator.ref));
  assert.deepEqual((await read(f)).slice(0, 4).map(msg => msg.data), before.map(msg => msg.data));
}

async function lostMarker(f: Fixture, store: JoinStore) {
  const creator = await admit(store);
  assert.deepEqual(await store.decide({ ...creator }), { status: "authority" });
  const sends: string[] = [];
  intercept(f.nc, (send, body) => {
    const kind = JSON.parse(Buffer.from(body).toString()).kind as string;
    sends.push(kind);
    return kind === "prepared" ? discardAck(send) : send();
  });
  assert.deepEqual(await store.decide(creator), pending);
  assert.deepEqual(await store.decide(creator), pending);
  assert.deepEqual(await (await reopen(f)).inspect(creator.ref, 1), pending);
  assert.deepEqual(sends, ["prepared"]);
  assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared"]);
}

async function contender(f: Fixture, store: JoinStore, duplicate: boolean) {
  const peerNc = await f.dial();
  const peer = await openJoin(peerNc, f.placement, f.proofs);
  const blocked = latch(), pass = latch();
  const peerBlocked = latch(), peerPass = latch();
  f.authority.beforeRegistration = async () => { peerBlocked.release(); await peerPass.wait; };
  const rightPending = peer.admit(input(duplicate ? "left" : "right"), 1);
  await Promise.race([peerBlocked.wait, rightPending.then(() => assert.fail("peer did not read common predecessor"))]);
  f.authority.beforeRegistration = undefined;
  const restore = intercept(f.nc, async send => { blocked.release(); peerPass.release(); await pass.wait; return send(); });
  const left = store.admit(input("left"), 1);
  await Promise.race([blocked.wait, left.then(() => assert.fail("left did not attempt native CAS"))]);
  let right;
  try { right = await rightPending; }
  finally { pass.release(); }
  assert.equal(right.status, "admitted");
  assert.deepEqual(await left, { status: "collision" });
  restore();
  assert.deepEqual(await store.admit(input("left"), 1), duplicate ? { status: "occupied" } : noSpace);
  assert.deepEqual(events(await read(f)), ["genesis", "registration"]);
  assert.equal((await read(f))[1]!.json<{ binding: { operationId: string } }>().binding.operationId, duplicate ? "left" : "right");
  assert.deepEqual(await store.inspect(right.creator.ref, 1), pending);
}

async function recoverFull(f: Fixture, store: JoinStore, loseAck: boolean) {
  const creator = await admit(store);
  const terminalCut = latch(), release = latch();
  f.authority.beforeTerminal = async () => { terminalCut.release(); await release.wait; };
  const attempted = store.decide(creator);
  await Promise.race([terminalCut.wait, attempted.then(() => assert.fail("prepared did not land"))]);
  f.authority.change(() => { f.authority.epoch = 2; f.authority.fenced = true; });
  release.release();
  assert.deepEqual(await attempted, { status: "authority" });
  assert.deepEqual(await store.admit(input("other"), 2), noSpace);
  const sends: string[] = [];
  const restore = intercept(f.nc, (send, body) => {
    const kind = JSON.parse(Buffer.from(body).toString()).kind as string;
    sends.push(kind);
    return loseAck && kind === "terminal" ? discardAck(send) : send();
  });
  const fresh = await reopen(f);
  assert.deepEqual(await fresh.recover(creator.ref, 2), loseAck ? pending : recovered(creator.ref));
  restore();
  if (loseAck) {
    assert.deepEqual(sends, ["fence", "terminal"]);
    assert.deepEqual(await fresh.admit(input("another"), 2), noSpace);
    assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared", "fence", "terminal"]);
    assert.deepEqual(await (await reopen(f)).recover(creator.ref, 2), recovered(creator.ref));
  } else assert.deepEqual(sends, ["fence", "terminal", "cleanup"]);
  assert.deepEqual(await fresh.recover(creator.ref, 2), recovered(creator.ref));
  assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared", "fence", "terminal", "cleanup"]);
  const terminal = (await read(f))[4]!.json<Record<string, unknown>>();
  assert.deepEqual({ outcome: terminal.outcome, audit: terminal.audit, charge: terminal.charge, work: terminal.work },
    { outcome: { kind: "abort", revision }, audit: [], charge: 0, work: { kind: "cleanup", ref: creator.ref } });
}

async function loseAuthority(f: Fixture, store: JoinStore, expire: boolean) {
  const creator = await admit(store);
  const cut = latch(), release = latch();
  f.authority.beforeTerminal = async () => { cut.release(); await release.wait; };
  let terminals = 0;
  intercept(f.nc, (send, body) => { if (JSON.parse(Buffer.from(body).toString()).kind === "terminal") terminals++; return send(); });
  const decision = store.decide(creator);
  await Promise.race([cut.wait, decision.then(() => assert.fail("no accepted marker"))]);
  try {
    assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared"]);
    f.authority.change(() => { if (expire) f.authority.now = until; else f.authority.allowed = false; });
  } finally { release.release(); }
  assert.deepEqual(await decision, { status: "authority" });
  assert.deepEqual(await store.inspect(creator.ref, 1), pending);
  assert.equal(terminals, 0);
  assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared"]);
}

async function quiet(f: Fixture, store: JoinStore) {
  const creator = await admit(store);
  let terminals = 0;
  intercept(f.nc, (send, body) => {
    if (JSON.parse(Buffer.from(body).toString()).kind !== "terminal") return send();
    terminals++;
    throw new Error("fixture connection lost at dispatch");
  });
  assert.deepEqual(await store.decide(creator), pending);
  await delay(dupeMs + 50);
  f.nc = await f.dial();
  await assert.rejects(reopen(f), unavailable);
  assert.equal(terminals, 1);
  assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared"]);
  f.authority.change(() => { f.authority.epoch = 2; f.authority.fenced = true; });
  await assert.rejects(reopen(f), unavailable);
  f.witness.attestDrainedPrefix(2);
  assert.deepEqual(await (await reopen(f)).recover(creator.ref, 2), recovered(creator.ref));
  assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared", "fence", "terminal", "cleanup"]);
}

async function restoreMissingSave(f: Fixture, store: JoinStore) {
  const creator = await admit(store);
  f.authority.beforeTerminal = async () => {
    assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared"]);
    snapshot(f);
  };
  intercept(f.nc, (send, body) => JSON.parse(Buffer.from(body).toString()).kind === "terminal" ? discardAck(send) : send());
  assert.deepEqual(await store.decide(creator), pending);
  assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared", "terminal"]);
  await restart(f, true);
  assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared"]);
  await assert.rejects(reopen(f), unavailable);
  f.authority.change(() => { f.authority.epoch = 2; f.authority.fenced = true; });
  await assert.rejects(reopen(f), unavailable);
  assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared"]);
}

async function firstUse() {
  const f = await setup();
  try {
    await assert.rejects(reopen(f), unavailable);
    await assert.rejects(provisionJoin(f.nc, f.placement, { authority: f.authority }), unavailable);
    await assert.rejects(provisionJoin(f.nc, { ...f.placement, maxMessageSize: 1024 }, f.proofs), /join-placement/);
    const restore = intercept(f.nc, () => { throw new Error("fixture interrupted genesis dispatch"); });
    await assert.rejects(provisionJoin(f.nc, f.placement, f.proofs), unavailable);
    restore();
    assert.equal((await f.observer.streams.info(stream)).state.messages, 0);
    await assert.rejects(provisionJoin(f.nc, f.placement, f.proofs), unavailable);
    await f.observer.streams.delete(stream);
    await assert.rejects(provisionJoin(f.nc, f.placement, f.proofs), unavailable);
    await assert.rejects(reopen(f), unavailable);
  } finally { await f.close(); }
}

async function provisionOnce(f: Fixture, store: JoinStore) {
  const before = await read(f);
  assert.deepEqual(events(before), ["genesis"]);
  assert.deepEqual(before[0]!.json(), { kind: "genesis", revision, floor: 0 });
  assert.equal(before[0]!.header?.get(PubHeaders.MsgIdHdr), f.placement.genesis);
  await assert.rejects(provisionJoin(await f.dial(), { ...f.placement, genesis: randomUUID() }, f.proofs), unavailable);
  await assert.rejects(reopen(f, { witness: new FixtureWitness(), authority: f.authority }), unavailable);
  assert.deepEqual((await read(f)).map(message => message.data), before.map(message => message.data));
  assert.deepEqual(await store.inspect(f.placement.genesis, 1), pending);
}

async function competingSuccessor(f: Fixture, store: JoinStore) {
  const creator = await admit(store);
  const peer = await openJoin(await f.dial(), f.placement, f.proofs);
  const entered = latch(), release = latch();
  const ready = latch(), proceed = latch();
  f.authority.beforeTerminal = async () => { entered.release(); await release.wait; };
  f.authority.beforeRegistration = async () => { ready.release(); await proceed.wait; };
  const decision = store.decide(creator);
  await Promise.race([entered.wait, decision.then(() => assert.fail("marker did not land"))]);
  const other = peer.admit(input("other"), 1);
  const sending = latch(), sent = latch();
  const restore = intercept(f.nc, async send => { sending.release(); await sent.wait; return send(); });
  try {
    await Promise.race([ready.wait, other.then(() => assert.fail("peer did not read marker"))]);
    release.release();
    await Promise.race([sending.wait, decision.then(() => assert.fail("terminal did not reach native CAS"))]);
    proceed.release();
    assert.equal((await other).status, "admitted");
  } finally { release.release(); proceed.release(); sent.release(); }
  assert.deepEqual(await decision, { status: "collision" });
  restore();
  assert.deepEqual(await peer.inspect(creator.ref, 1), { status: "excluded" });
  assert.deepEqual(await peer.recover(creator.ref, 1), { status: "excluded" });
  assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared", "registration"]);
}

async function staleAndMissingAuthority(f: Fixture, store: JoinStore) {
  const entry = await store.admit(input("stale", { revision: "9007199254740993" }), 1);
  assert.equal(entry.status, "admitted");
  const result = { status: "terminal", ref: entry.creator.ref, outcome: { kind: "refused", revision, reason: "stale" }, cleanupOwed: false };
  assert.deepEqual(await store.decide(entry.creator), result);
  const before = (await read(f)).map(msg => msg.data);
  await assert.rejects(reopen(f, { witness: f.witness }), unavailable);
  await assert.rejects(reopen(f, { authority: f.authority }), unavailable);
  f.authority.change(() => { f.authority.epoch = null; });
  await assert.rejects(store.inspect(entry.creator.ref, 1), unavailable);
  await assert.rejects(store.admit(input("no-epoch"), 1), unavailable);
  f.authority.change(() => { f.authority.epoch = 2; });
  await assert.rejects(store.inspect(entry.creator.ref, 1), unavailable);
  assert.deepEqual(await store.inspect(entry.creator.ref, 2), result);
  assert.deepEqual((await read(f)).map(msg => msg.data), before);
}

async function corruptSuccessor(f: Fixture, store: JoinStore) {
  const creator = await admit(store);
  const restore = intercept(f.nc, async (send, body) => {
    if (JSON.parse(Buffer.from(body).toString()).kind !== "terminal") return send();
    const offset = Buffer.from(body).indexOf('"charge":1');
    assert.ok(offset > 0);
    body[offset + '"charge":'.length] = 50;
    return discardAck(send);
  });
  assert.deepEqual(await store.decide(creator), pending);
  restore();
  const before = await read(f);
  assert.deepEqual(events(before), ["genesis", "registration", "prepared", "terminal"]);
  assert.equal(before[3]!.json<{ charge: number }>().charge, 2);
  await assert.rejects(reopen(f), unavailable);
  assert.deepEqual((await read(f)).map(msg => msg.data), before.map(msg => msg.data));
}

async function gappedRead(f: Fixture, store: JoinStore) {
  const creator = await admit(store);
  const restore = intercept(f.nc, (send, body) => JSON.parse(Buffer.from(body).toString()).kind === "terminal" ? discardAck(send) : send());
  assert.deepEqual(await store.decide(creator), pending);
  restore();
  const original = f.nc.request;
  let skipped = false;
  f.nc.request = function(subject, data, options) {
    if (subject !== `$JS.API.STREAM.MSG.GET.${stream}` || !(data instanceof Uint8Array)
      || JSON.parse(Buffer.from(data).toString()).seq !== 3) return original.call(this, subject, data, options);
    skipped = true;
    return original.call(this, subject, Buffer.from(JSON.stringify({ seq: 4 })), options);
  };
  await assert.rejects(reopen(f), unavailable);
  assert.equal(skipped, true);
  f.nc.request = original;
  assert.deepEqual(await (await reopen(f)).inspect(creator.ref, 1), stored(creator.ref));
  assert.deepEqual(events(await read(f)), ["genesis", "registration", "prepared", "terminal"]);
}

async function size(f: Fixture, store: JoinStore) {
  const wide = ["\\\"\u0001".repeat(150), "é".repeat(125)] as const as VerifiedTagOwner;
  const mutation = { ...input("x").mutation, owner: wide, writer: person(wide) };
  const req = input("wide", { mutation });
  const entry = await store.admit(req, 1);
  assert.equal(entry.status, "admitted");
  const result = await store.decide(entry.creator);
  assert.deepEqual(result, { status: "terminal", ref: entry.creator.ref, outcome: { kind: "refused", revision, reason: "size" }, cleanupOwed: false });
  const records = await read(f);
  assert.deepEqual(events(records), ["genesis", "registration", "prepared", "terminal"]);
  const terminal = records[3]!.json<Record<string, unknown>>();
  assert.deepEqual({ audit: terminal.audit, charge: terminal.charge, work: terminal.work }, { audit: [], charge: 0, work: null });
  assert.deepEqual(await (await reopen(f)).inspect(entry.creator.ref, 1), result);
}

async function nativeLimit(f: Fixture, store: JoinStore) {
  const first = await admit(store);
  const prefix = await read(f);
  const header = headers();
  header.set(PubHeaders.MsgIdHdr, randomUUID());
  header.set(PubHeaders.ExpectedStreamHdr, stream);
  header.set(PubHeaders.ExpectedLastSubjectSequenceHdr, String(prefix.length));
  header.set(PubHeaders.ExpectedLastMsgIdHdr, prefix.at(-1)!.header!.get(PubHeaders.MsgIdHdr));
  const tooLarge = Buffer.alloc(defaultMessageSize - Buffer.byteLength(header.toString()) + 1);
  await assert.rejects(jetstream(f.nc).publish(subject, tooLarge, { headers: header, retries: 1 }), /maximum|message size/i);
  assert.deepEqual((await read(f)).map(message => message.data), prefix.map(message => message.data));
  assert.deepEqual(await store.decide(first), stored(first.ref));
  const records = await read(f);
  assert.deepEqual(events(records), ["genesis", "registration", "prepared", "terminal"]);
  const [marker, terminal] = records.slice(2);
  const digest = createHash("sha256").update(terminal!.data).digest("hex");
  assert.equal(marker!.json<{ digest: string }>().digest, digest);
  const raw = await f.nc.request(`$JS.API.STREAM.MSG.GET.${stream}`, Buffer.from(JSON.stringify({ seq: 4 })));
  assert.ok(raw.data.byteLength <= f.nc.info!.max_payload);
  assert.equal(raw.json<{ message: { data: string } }>().message.data, Buffer.from(terminal!.data).toString("base64"));
}

const cells: readonly [string, () => Promise<void>][] = [
  ["J11: lost Save ack survives restart; original successor is still exact after later Reg", () => using(crashAfterPublish, { duplicateWindow: 120_000_000_000 })],
  ["J11: uncertain marker acknowledgement cannot authorize any terminal send", () => using(lostMarker)],
  ["J11: revoke authority between the landed marker and actual terminal acceptance", () => using((f, s) => loseAuthority(f, s, false))],
  ["J11: expire authority between the landed marker and actual terminal acceptance", () => using((f, s) => loseAuthority(f, s, true))],
  ["J06/J09: separate connections race for the last retained count; losing CAS wrote nothing", () => using((f, s) => contender(f, s, false), { maxMessages: 6 })],
  ["J09: separate connections race for the last retained byte allocation; same key observes", () => using((f, s) => contender(f, s, true), { maxBytes: 4 * maxCharge + 2200 })],
  ["J04/J10: fence, abort and owned cleanup use the old reservation with admission full", () => using((f, s) => recoverFull(f, s, false), full)],
  ["J10: lost recovery ack at full capacity; prove abort before cleaning, no second reservation", () => using((f, s) => recoverFull(f, s, true), full)],
  ["J12: a different valid immediate successor excludes only this attempted terminal", () => using(competingSuccessor)],
  ["J13: beyond dedup with a missing successor only independent continuity and drain can reopen", () => using(quiet)],
  ["J14: restore exactly to last witnessed marker across the Save/checkpoint gap", () => using(restoreMissingSave)],
  ["J15: interrupted first use cannot claim a second genesis even if the stream disappears", firstUse],
  ["J15: known genesis survives repeat provisioning; a fresh witness cannot adopt it", () => using(provisionOnce)],
  ["J06/J14: exact decimal stale is durably distinct; missing and stale proofs close release", () => using(staleAndMissingAuthority)],
  ["J12: a native successor with altered terminal bytes cannot prove the attempted Save", () => using(corruptSuccessor)],
  ["J12: a skipped leader position is unproved; the intact broker history proves the original result", () => using(gappedRead)],
  ["J16: escaped UTF-8 input fits Reg but complete mutation does not; typed refusal is retained", () => using(size, { maxMessageSize: 4700 })],
  ["J16: native message cap includes headers and the leader returns the exact frozen terminal", () => using(nativeLimit)],
];

for (const [label, run] of cells) {
  try { await run(); suite.check(label, true); }
  catch (error) { suite.check(label, false, error instanceof Error ? error.stack : error); }
}
const count = suite.passed() + suite.failed();
if (count !== 18) suite.check(`cell count: ran ${count}, expected 18`, false);
suite.finish();
