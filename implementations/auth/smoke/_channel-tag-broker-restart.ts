import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { PubHeaders, jetstreamManager, type JetStreamManager, type StoredMsg } from "@nats-io/jetstream";
import { headers, type NatsConnection } from "@nats-io/transport-node";
import type { JoinStore } from "../src/channel-tag-join.js";
import type { ChannelTagEntryStore } from "../src/channel-tag-store.js";
import { decide, openConnection, person, pin, policyModule } from "./_channel-tag-decision-fixture.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { input, reopen, using, type Fixture } from "./_channel-tag-join.js";
import { eventHeader } from "./_channel-tag-saved-request.js";

// nats-server up to v2.12.15 and up to v2.14.6 rebuilds a recovered stream's last message id only from messages inside the duplicate window.
// Every cell reads the version of the broker it runs against and asserts the result recorded for that version; a version with no record fails.
const joinStream = "JOIN_FIXTURE", joinSubject = "$KV.join_fixture.entry.v1";
const shortWindow = 120_000_000, longWindow = 120_000_000_000;
type Wire = { err_code?: number; description?: string; stored?: number };
type Outcome<T> = { result: T } | { threw: string };

const attempt = <T>(run: () => Promise<T>): Promise<Outcome<T>> =>
  run().then(result => ({ result }), (error: unknown) => ({ threw: error instanceof Error ? error.message : String(error) }));

function wireOf(body: { error?: { err_code?: number; description?: string }; seq?: number }): Wire {
  return body.error ? { err_code: body.error.err_code, description: body.error.description } : { stored: body.seq };
}

async function observed<T>(nc: NatsConnection, subject: string, run: () => Promise<T>) {
  const wire: Wire[] = [], original = nc.request;
  nc.request = async function(name, data, options) {
    const answer = await original.call(this, name, data, options);
    if (name === subject) wire.push(wireOf(answer.json()));
    return answer;
  };
  try { return { result: await attempt(run), wire }; } finally { nc.request = original; }
}

// The probe names the tip's real id and sequence, so only the broker's remembered last id can refuse it.
async function correctPredecessor(nc: NatsConnection, subject: string, stream: string, written: StoredMsg) {
  const probe = headers();
  probe.set(PubHeaders.MsgIdHdr, `probe-${written.seq}`);
  probe.set(PubHeaders.ExpectedStreamHdr, stream);
  probe.set(PubHeaders.ExpectedLastSubjectSequenceHdr, String(written.seq));
  probe.set(PubHeaders.ExpectedLastMsgIdHdr, written.header!.get(PubHeaders.MsgIdHdr));
  return wireOf((await nc.request(subject, new Uint8Array(), { headers: probe, timeout: 2000 })).json());
}

async function served(observer: JetStreamManager, stream: string, written: StoredMsg) {
  for (let attempts = 0; attempts < 150; attempts++) {
    const info = await observer.streams.info(stream).then(found => found, () => undefined);
    if (info?.state.last_seq === written.seq) {
      const kept = await observer.streams.getMessage(stream, { seq: written.seq });
      if (kept?.header?.get(PubHeaders.MsgIdHdr) === written.header?.get(PubHeaders.MsgIdHdr)
        && Buffer.from(kept!.data).equals(Buffer.from(written.data))) return;
    }
    await delay(100);
  }
  throw new Error("the restarted broker never served the stored tip");
}

async function tipOf(observer: JetStreamManager, stream: string) {
  const { state } = await observer.streams.info(stream);
  const message = await observer.streams.getMessage(stream, { seq: state.last_seq });
  if (!message || !message.header?.get(PubHeaders.MsgIdHdr)) throw new Error("the stream tip carries no message id");
  return message;
}

const lastSeq = async (observer: JetStreamManager, stream: string) => (await observer.streams.info(stream)).state.last_seq;
const status = (result: { status: string }) => result.status;

async function restartedJoin(f: Fixture, store: JoinStore, settle: number) {
  const admitted = await store.admit(input("request-1"), 1);
  assert.equal(admitted.status, "admitted");
  if (admitted.status !== "admitted") return undefined;
  assert.equal((await store.decide(admitted.creator)).status, "terminal");
  const written = await tipOf(f.observer, joinStream);
  assert.equal(written.seq, 4);
  await f.broker.stopBroker();
  await delay(settle);
  await f.broker.restartBroker();
  await f.reconnect();
  await served(f.observer, joinStream, written);
  const version = f.nc.info?.version ?? "unknown";
  const fresh = await reopen(f);
  const first = await observed(f.nc, joinSubject, () => fresh.admit(input("after-restart"), 1).then(status));
  const later = [await observed(f.nc, joinSubject, () => fresh.admit(input("later-1"), 1).then(status)),
    await observed(f.nc, joinSubject, () => fresh.admit(input("later-2"), 1).then(status))];
  const afterAppends = await lastSeq(f.observer, joinStream);
  const reopened = await attempt(() => reopen(f));
  const next = "result" in reopened ? await observed(f.nc, joinSubject, () => reopened.result.admit(input("fresh-next"), 1).then(status)) : "not opened";
  const tipNow = await tipOf(f.observer, joinStream);
  const raw = await correctPredecessor(f.nc, joinSubject, joinStream, tipNow);
  return { version, first, later, lastSeq: { written: written.seq, after: afterAppends }, reopen: "result" in reopened ? "opened" : reopened, next, raw };
}

const emptyId = { err_code: 10070, description: "wrong last msg ID: " };
const unproved = { threw: "join-checkpoint: cannot prove continuity through possible suffix" };
const joinStuck = { first: { result: { result: "unresolved" }, wire: [emptyId] }, later: [{ result: unproved, wire: [] }, { result: unproved, wire: [] }],
  lastSeq: { written: 4, after: 4 }, reopen: unproved, next: "not opened", raw: emptyId };
const joinStored = { first: { result: { result: "admitted" }, wire: [{ stored: 5 }] },
  later: [{ result: { result: "admitted" }, wire: [{ stored: 6 }] }, { result: { result: "admitted" }, wire: [{ stored: 7 }] }],
  lastSeq: { written: 4, after: 7 }, reopen: "opened", next: { result: { result: "admitted" }, wire: [{ stored: 8 }] }, raw: { stored: 9 } };
const joinRecorded: Record<string, unknown> = { "2.12.12": joinStuck, "2.14.0": joinStuck, "2.15.1": joinStored };
const logStuck = { save: { wire: emptyId, cuts: [{ kind: "prepare-save", result: "landed" }, { kind: "save", result: "moved" }],
  decision: { result: { kind: "unresolved", application: { kind: "silent" } } } },
  later: [{ result: { result: "moved" }, wire: [emptyId] }, { result: { result: "moved" }, wire: [emptyId] }],
  lastSeq: { marker: 3, after: 3 }, reopen: "opened", next: { result: { result: "moved" }, wire: [emptyId] }, raw: emptyId };
const logStored = { save: { wire: { stored: 4 }, cuts: [{ kind: "prepare-save", result: "landed" }, { kind: "save", result: "landed" }],
  decision: { result: { kind: "unresolved", application: { kind: "silent" } } } },
  later: [{ result: { result: "landed" }, wire: [{ stored: 5 }] }, { result: { result: "landed" }, wire: [{ stored: 6 }] }],
  lastSeq: { marker: 3, after: 6 }, reopen: "opened", next: { result: { result: "landed" }, wire: [{ stored: 7 }] }, raw: { stored: 8 } };
const logRecorded: Record<string, unknown> = { "2.12.12": logStuck, "2.14.0": logStuck, "2.15.1": logStored };

function pinned(table: Record<string, unknown>, seen: { version?: string }) {
  const { version, ...rest } = seen;
  assert.ok(version !== undefined && version in table, `no recorded result for nats-server ${version}`);
  assert.deepEqual(rest, table[version]);
}

export async function joinAfterRestartOutsideWindow() {
  let seen: Awaited<ReturnType<typeof restartedJoin>>;
  await using(async (f, store) => { seen = await restartedJoin(f, store, 1000); }, { duplicateWindow: shortWindow, registrations: 6 });
  console.log(`Q23 join outside window: ${JSON.stringify(seen)}`);
  pinned(joinRecorded, seen!);
}

export async function joinAfterRestartInsideWindow() {
  let seen: Awaited<ReturnType<typeof restartedJoin>>;
  await using(async (f, store) => { seen = await restartedJoin(f, store, 0); }, { duplicateWindow: longWindow, registrations: 6 });
  console.log(`Q23 join inside window: ${JSON.stringify(seen)}`);
  assert.deepEqual(seen, { version: seen!.version, ...joinStored });
}

type Opened = Awaited<ReturnType<typeof openConnection>>;

async function control(store: ChannelTagEntryStore, nc: NatsConnection, subject: string) {
  return observed(nc, subject, async () => { const snapshot = await store.read(); assert(snapshot); return store.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1 }); });
}

// The real decision runs to the Save. The broker is stopped and restarted while the Save is being sent, and the Save's own bytes then go
// to the restarted broker over a new connection (STAND-IN: the dead connection cannot carry them); the shipped code reads that answer.
async function restartedLog(window: number, settle: number) {
  const broker = await startHostedAuthFixture("tagrestartlog", 1, { keepFiles: true });
  const account = broker.accounts[0]!;
  const { f } = await effectFixture(broker, account, neutralSave, { duplicateWindow: window });
  const opened: Opened[] = [];
  const connect = async () => { const connection = await openConnection(broker, account); opened.push(connection); return connection; };
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const basis = await pin(f);
    const sent: { wire?: Wire; version?: string } = {};
    let marker: StoredMsg | undefined;
    const cuts: { kind: string; result: unknown }[] = [];
    const accept = f.placementAuthority.accept.bind(f.placementAuthority);
    f.placementAuthority.accept = async (cut, append) => {
      const result = await accept(cut, append);
      cuts.push({ kind: cut.kind, result });
      return result;
    };
    const nc = f.writer.nc, request = nc.request;
    nc.request = async function(subject, data, options) {
      if (subject !== f.subject || !options?.headers?.get(eventHeader)?.startsWith("save:")) return request.call(this, subject, data, options);
      marker = await tipOf(f.manager, f.stream);
      await broker.stopBroker();
      await delay(settle);
      await broker.restartBroker();
      const replacement = await connect();
      await served(await jetstreamManager(replacement.nc), f.stream, marker);
      sent.version = replacement.nc.info?.version;
      const answer = await replacement.nc.request(subject, data, options);
      sent.wire = wireOf(answer.json());
      return answer;
    };
    const decision = await attempt(async () => { const result = await decide(f, original, basis); return { kind: result.kind, application: result.application }; });
    nc.request = request;
    const decided = cuts.slice();
    assert(marker);
    const first = await connect();
    const watcher = await jetstreamManager(first.nc);
    const store = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...first });
    const later = [await control(store, first.nc, f.subject), await control(store, first.nc, f.subject)];
    const afterAppends = await lastSeq(watcher, f.stream);
    const second = await connect();
    const reopened = await attempt(() => policyModule!.openChannelTagPolicyStore({ ...f.openOptions, ...second }));
    const next = "result" in reopened ? await control(reopened.result, second.nc, f.subject) : "not opened";
    const raw = await correctPredecessor(first.nc, f.subject, f.stream, await tipOf(watcher, f.stream));
    return { version: sent.version, save: { wire: sent.wire, cuts: decided, decision }, later, lastSeq: { marker: marker.seq, after: afterAppends },
      reopen: "result" in reopened ? "opened" : reopened, next, raw };
  } finally {
    await Promise.all([f.writer.nc.close(), f.inspector.nc.close(), ...opened.map(connection => connection.nc.close())]);
    await broker.close();
  }
}

export async function logAfterRestartOutsideWindow() {
  const seen = await restartedLog(shortWindow, 1000);
  console.log(`Q23 log outside window: ${JSON.stringify(seen)}`);
  pinned(logRecorded, seen);
}

export async function logAfterRestartInsideWindow() {
  const seen = await restartedLog(longWindow, 0);
  console.log(`Q23 log inside window: ${JSON.stringify(seen)}`);
  assert.deepEqual(seen, { version: seen.version, ...logStored });
}
