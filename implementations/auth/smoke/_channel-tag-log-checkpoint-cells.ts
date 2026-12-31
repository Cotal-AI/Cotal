import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { enterChannelTagWrite } from "../src/channel-tag-entry.js";
import { checkpointRequestLog, openRequestLog, readRequestLog, type RequestLogHistory } from "../src/channel-tag-log-broker.js";
import { pinnedChannelTagAuthority } from "../src/channel-tag-policy.js";
import type { RequestLogLimits } from "../src/channel-tag-log-proof.js";
import { recoverChannelTagEntries, type ChannelTagAppendResult, type ChannelTagEntryStore } from "../src/channel-tag-store.js";
import { decodeCheckpoint, encodeCheckpoint, type RequestCheckpoint } from "../src/channel-tag-log-records.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import { decide, fixture, openConnection, operationId, person, pin, policyModule, previousRevision, reply, revision, type Fixture, type FixtureHead } from "./_channel-tag-decision-fixture.js";
import { startHostedAuthFixture, type HostedAuthAccount, type HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { eventHeader } from "./_channel-tag-saved-request.js";
import { RequestFixtureAuthority } from "./_channel-tag-log-proof.js";

type FixtureRequest = Fixture["writer"]["nc"]["request"];

export function changedReply(reply: Awaited<ReturnType<FixtureRequest>>, value: unknown) {
  const data = Buffer.from(JSON.stringify(value));
  return new Proxy(reply, { get(target, property) {
    if (property === "data") return data;
    if (property === "json") return () => value;
    if (property === "string") return () => data.toString();
    const member: unknown = Reflect.get(target, property, target);
    return typeof member === "function" ? member.bind(target) : member;
  } });
}

async function retainRemovedPrefix(f: Fixture, missed: number) {
  const nc = f.writer.nc, request = nc.request;
  const infoSubject = `$JS.API.STREAM.INFO.${f.stream}`, getSubject = `$JS.API.STREAM.MSG.GET.${f.stream}`;
  const initial = (await request.call(nc, infoSubject, new Uint8Array()))
    .json<{ state: { first_seq: number; last_seq: number; messages: number; bytes: number } }>();
  const ghosts = new Map<number, Awaited<ReturnType<FixtureRequest>>>();
  for (let seq = initial.state.first_seq; seq <= initial.state.last_seq; seq++) {
    ghosts.set(seq, await request.call(nc, getSubject, Buffer.from(JSON.stringify({ seq }))));
  }
  let ghostBytes = initial.state.bytes, failures = missed, active = false, infoAnswers = 0, oldFetches = 0, reportedMessages = 0, reportedBytes = 0;
  nc.request = async function(subject, data, options) {
    if (active && subject === getSubject && data instanceof Uint8Array) {
      const seq = JSON.parse(Buffer.from(data).toString()).seq as number;
      const ghost = ghosts.get(seq);
      if (ghost) { oldFetches++; return ghost; }
    }
    if (active && subject === infoSubject) {
      const reply = await request.call(this, subject, data, options);
      const value = reply.json<{ state: { first_seq: number; messages: number; bytes: number } }>();
      infoAnswers++;
      reportedMessages = value.state.messages + ghosts.size;
      reportedBytes = value.state.bytes + ghostBytes;
      return changedReply(reply, { ...value, state: { ...value.state, first_seq: initial.state.first_seq,
        messages: reportedMessages, bytes: reportedBytes } });
    }
    const checkpoint = subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("checkpoint:") === true;
    let prior: Awaited<ReturnType<FixtureRequest>> | undefined;
    let priorBytes = 0;
    if (checkpoint && active && failures > 0) {
      const real = await request.call(this, infoSubject, new Uint8Array());
      const state = real.json<{ state: { last_seq: number; messages: number; bytes: number } }>().state;
      assert.equal(state.messages, 1);
      prior = await request.call(this, getSubject, Buffer.from(JSON.stringify({ seq: state.last_seq })));
      priorBytes = state.bytes;
    }
    const reply = await request.call(this, subject, data, options);
    if (checkpoint) {
      if (!active && failures > 0) { active = true; failures--; }
      else if (active && failures > 0 && prior) {
        failures--;
        const seq = prior.json<{ message: { seq: number } }>().message.seq;
        ghosts.set(seq, prior);
        ghostBytes += priorBytes;
      } else if (active && failures === 0) active = false;
    }
    return reply;
  };
  return { restore: () => { nc.request = request; }, counts: () => ({ infoAnswers, oldFetches, reportedMessages, reportedBytes,
    oldMessages: ghosts.size, oldBytes: ghostBytes }) };
}

async function appendControl(store: ChannelTagEntryStore) {
  for (;;) {
    const snapshot = await store.read();
    assert(snapshot);
    const result: ChannelTagAppendResult = await store.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1 });
    if (result === "landed") return snapshot.revision + 1;
    assert.equal(result, "moved");
  }
}

async function kinds(f: Fixture) {
  const state = (await f.manager.streams.info(f.stream)).state;
  const result: string[] = [];
  for (let seq = state.first_seq; seq <= state.last_seq; seq++) {
    const message = await f.manager.streams.getMessage(f.stream, { seq });
    assert(message?.header);
    const transition = message.header.get(eventHeader)?.split(":", 1)[0];
    assert(transition);
    result.push(transition);
  }
  return { state, result };
}

const storedCharge = (f: Fixture, message: { data: Uint8Array; header?: { toString(): string } }) =>
  message.data.byteLength + Buffer.byteLength(message.header?.toString() ?? "") + Buffer.byteLength(f.subject) + 34;

const operation = (index: number) => operationId.slice(0, -4) + index.toString(16).padStart(4, "0");

const submitAs = (f: Fixture, transportId: string, id: string, expectedRevision: string) => enterChannelTagWrite(f.authority, {
  requester: person, transportId,
  raw: Buffer.from(JSON.stringify({ form: "submit", operationId: id, channel: "build", tag: "team:eng", expectedRevision })),
});

async function finishSave(f: Fixture, index: number) {
  const creator = await f.register(person, "7", "team:eng", operation(index));
  const result = await decide(f, creator, await pin(f));
  const terminal = (await f.read()).head.registrations[creator.key]?.terminal;
  assert(terminal);
  return { creator, result: { kind: result.kind, reason: "reason" in result ? result.reason : undefined }, terminal };
}

async function firstRetained(f: Fixture) {
  const state = (await f.manager.streams.info(f.stream)).state;
  const message = await f.manager.streams.getMessage(f.stream, { seq: state.first_seq });
  assert(message?.header);
  return { position: state.first_seq, kind: message.header.get(eventHeader)?.split(":", 1)[0] };
}

async function secondHistory(f: Fixture): Promise<RequestLogHistory> {
  const bound = await openRequestLog({ ...f.openOptions, ...f.inspector });
  return readRequestLog(bound);
}

async function firstUse(f: Fixture, name: string, limits: RequestLogLimits) {
  assert(policyModule);
  const { provisionChannelTagPolicyStore } = policyModule;
  const authority = new RequestFixtureAuthority(limits), incarnation = randomUUID(), space = `${f.openOptions.space}-${name}`;
  const { audit: _audit, ...oldHead } = (await f.read()).head;
  const head = { ...oldHead, space, incarnation };
  const options = { ...f.openOptions, ...f.writer, space, incarnation, proofs: { authority, witness: authority.witness } };
  return { authority, head, options, stream: `KV_cotal_tag_operations_${space}`,
    auditStream: `KV_cotal_tag_audit_${space}`,
    provision: () => provisionChannelTagPolicyStore(options, head, limits, 48 * 1024 * 1024) };
}

async function withholdAndDrain(f: Fixture, terminal: "save" | "terminal", run: () => Promise<unknown>) {
  assert(f.pinnedStore);
  const store = f.pinnedStore;
  const nc = f.writer.nc, request = nc.request;
  let attempts = 0;
  nc.request = function(subject, data, options) {
    if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith(`${terminal}:`)) {
      attempts++;
      throw new Error("withheld result");
    }
    return request.call(this, subject, data, options);
  };
  try { await run(); }
  finally { nc.request = request; }
  assert.equal(attempts, 1);
  await assert.rejects(() => store.read(), /checkpoint cannot prove current history/);
  const marker = await f.read(), time = f.placementAuthority.read();
  assert(time);
  f.placementAuthority.witness.certifyDrained(marker.position + 1, time.epoch);
  const proved = await store.read();
  assert.equal(proved?.revision, marker.position);
  return proved;
}

function countLogPublishes(f: Fixture) {
  const connections = [f.writer.nc, f.inspector.nc];
  const requests = connections.map(connection => connection.request);
  let count = 0;
  connections.forEach((connection, index) => {
    const request = requests[index];
    assert(request);
    connection.request = function(subject, data, options) {
      if (subject === f.subject) count++;
      return request.call(this, subject, data, options);
    };
  });
  return { count: () => count, restore: () => connections.forEach((connection, index) => {
    const request = requests[index];
    assert(request);
    connection.request = request;
  }) };
}

async function forceCheckpoint(f: Fixture) {
  assert(f.pinnedStore);
  for (let count = 0; count < 12; count++) {
    const snapshot = await f.pinnedStore.read();
    assert(snapshot);
    const result: ChannelTagAppendResult = await f.pinnedStore.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1 });
    if (result === "moved") {
      assert.equal((await firstRetained(f)).kind, "checkpoint");
      return;
    }
    assert.equal(result, "landed");
  }
  assert.fail("checkpoint was not forced");
}

async function continuingLog(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const run = async (maxRetainedMessages: number) => {
    const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages, maxRetainedBytes: 48 * 1024 * 1024, capacity: 32 });
    try {
      assert(f.pinnedStore);
      const results: { kind: string; reason?: string; order: number }[] = [];
      let last = 1;
      const checkpoints = new Set<number>();
      for (let count = 1; count <= 14; count++) {
        const saved = await finishSave(f, count);
        results.push({ ...saved.result, order: count });
        const info = await f.manager.streams.info(f.stream);
        assert(info.state.last_seq > last);
        assert(info.state.messages <= maxRetainedMessages);
        last = info.state.last_seq;
        const first = await firstRetained(f);
        if (first.kind === "checkpoint") checkpoints.add(first.position);
        const history = await secondHistory(f);
        for (const prior of results) {
          const row = history.snapshot?.head.registrations[JSON.stringify(["person", person.id, operation(prior.order)])];
          assert.equal(row?.terminal?.kind, prior.kind === "stored" ? "stored" : "stop");
        }
      }
      const history = await secondHistory(f);
      assert.equal(history.rows.size, 14);
      return { results, first: await firstRetained(f), checkpoints: checkpoints.size };
    } finally { await f.close(); }
  };
  const compact = await run(10), control = await run(64);
  assert.deepEqual(compact.results, control.results);
  assert.equal(compact.first.kind, "checkpoint");
  assert(compact.checkpoints > 1);
  assert.deepEqual(control.first, { position: 1, kind: "genesis" });
  assert.equal(control.checkpoints, 0);
}

async function oneCheckpoint(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { maxRetainedMessages: 6 });
  try {
    assert(policyModule && f.pinnedStore);
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    const before = await f.pinnedStore.read();
    assert(before);
    assert.equal((await f.manager.streams.getMessage(f.stream, { seq: 1 }))?.seq, 1);
    assert.equal((await f.manager.streams.getMessage(f.stream, { seq: before.revision }))?.seq, before.revision);
    assert.equal(await f.pinnedStore.append(before, { ...before.head, fence: before.head.fence + 1 }), "moved");
    assert.equal(await f.manager.streams.getMessage(f.stream, { seq: 1 }), null);
    assert.equal(await f.manager.streams.getMessage(f.stream, { seq: before.revision }), null);
    const checkpoint = await f.manager.streams.getMessage(f.stream, { seq: before.revision + 1 });
    assert.equal(checkpoint?.seq, before.revision + 1);
    assert.equal(checkpoint?.header?.get(eventHeader)?.split(":", 1)[0], "checkpoint");
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    assert.deepEqual(await other.read(), { ...before, revision: before.revision + 1 });
    const retained = await kinds(f);
    assert.equal(retained.state.first_seq, before.revision + 1);
    assert.deepEqual(retained.result, ["checkpoint"]);
    const oldStore = f.pinnedStore;
    const oldSnapshot = await oldStore.read();
    assert(oldSnapshot);
    const landed = await oldStore.append(oldSnapshot, { ...oldSnapshot.head, fence: oldSnapshot.head.fence + 1 });
    assert.equal(landed, "landed");
    const stale = await oldStore.read();
    assert(stale);
    f.placementAuthority.advanceEpoch();
    const nextEpoch = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    assert.deepEqual(await nextEpoch.read(), stale, "a new epoch reads the old checkpoint");
    await assert.rejects(() => oldStore.append(stale, { ...stale.head, fence: stale.head.fence + 1 }), /stale or unproved writer epoch/);
  } finally { await f.close(); }

  await checkpointRows(broker, account);
}

async function checkpointRows(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 15, capacity: 8 });
  try {
    assert(f.pinnedStore);
    await finishSave(f, 1);
    const open = await f.register(person, "7", "team:eng", operation(2));
    const recovered = await f.register(person, "7", "team:eng", operation(3));
    f.loseOwner();
    assert.equal((await decide(f, recovered, await pin(f))).kind, "unresolved");
    const ticket = f.abandoned.at(-1);
    assert(ticket);
    assert.equal(await recoverChannelTagEntries(f.pinnedStore, ticket), "owed");
    const before = await secondHistory(f);
    assert(before.rows.get(open.attempt));
    assert(before.rows.get(recovered.attempt)?.recovery);
    await forceCheckpoint(f);
    const after = await secondHistory(f);
    assert.deepEqual([...after.rows], [...before.rows]);
    assert.equal((await firstRetained(f)).kind, "checkpoint");
  } finally { await f.close(); }
}

async function openRowSlots(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const mode of ["recovery", "marker-recovery", "lost-result"] as const) {
    const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 15, capacity: 8 });
    try {
      assert(policyModule && f.pinnedStore);
      const original = await f.register(person, "7", "team:eng", operation(mode === "recovery" ? 21 : mode === "marker-recovery" ? 22 : 23));
      if (mode !== "recovery") {
        await withholdAndDrain(f, "save", async () => { assert.equal((await decide(f, original, await pin(f))).kind, "unresolved"); });
      }
      if (mode !== "lost-result") {
        f.loseOwner();
        const ticket = mode === "marker-recovery" ? f.abandoned.at(-1) : { key: original.key, attempt: original.attempt, basis: (await f.read()).position };
        assert(ticket);
        const store = f.pinnedStore;
        assert(store);
        await withholdAndDrain(f, "terminal", async () => { assert.equal(await recoverChannelTagEntries(store, ticket), "owed"); });
      }
      await appendControl(f.pinnedStore);
      const before = await secondHistory(f), expected = mode === "marker-recovery" ? 2 : 3;
      assert.equal(before.rows.get(original.attempt)?.slots, expected);
      await forceCheckpoint(f);
      const after = await secondHistory(f);
      assert.deepEqual([...after.rows], [...before.rows]);
      assert.equal(after.rows.get(original.attempt)?.slots, expected);
    } finally { await f.close(); }
  }
}

async function savedResult(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 10 });
  try {
    assert(policyModule && f.pinnedStore);
    const original = await f.register(person, "7");
    const basis = await pin(f);
    assert(basis);
    assert.equal((await decide(f, original, basis)).kind, "stored");
    const ticket = { key: original.key, attempt: original.attempt, basis: 1 };
    await appendControl(f.pinnedStore);
    assert.deepEqual(await firstRetained(f), { position: 1, kind: "genesis" });
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    assert.equal(await pinnedChannelTagAuthority(basis)?.inspectSaveAttempt?.(ticket), "stored");
    assert.equal((await firstRetained(f)).kind, "checkpoint");
    const snapshot = await f.pinnedStore.read();
    assert(snapshot);
    assert.equal(f.pinnedStore.ownsTerminal?.(snapshot, original.attempt), true);
    const second = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const secondSnapshot = await second.read();
    assert(secondSnapshot);
    assert.equal(second.ownsTerminal?.(secondSnapshot, original.attempt), false, "another binding does not own the compacted marker");
    assert.equal(await pinnedChannelTagAuthority(await policyModule.pinChannelTagSpace(second))?.inspectSaveAttempt?.(ticket), "stored");
  } finally { await f.close(); }

  await saveAfterCheckpoint(broker, account);

  const excluded = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 11 });
  try {
    const { f: overtaken } = excluded;
    assert(policyModule && overtaken.pinnedStore);
    const original = await overtaken.register(person, "7"), basis = await pin(overtaken);
    assert(basis);
    const other = await policyModule.openChannelTagPolicyStore({ ...overtaken.openOptions, ...overtaken.inspector });
    const nc = overtaken.writer.nc, request = nc.request;
    let marker: Awaited<ReturnType<ChannelTagEntryStore["read"]>> = undefined;
    overtaken.placementAuthority.beforeAccept = async cut => { if (cut.kind === "save") marker = await other.read(); };
    nc.request = async function(subject, data, options) {
      if (subject === overtaken.subject && options?.headers?.get(eventHeader)?.startsWith("save:")) {
        assert(marker);
        assert.equal(await other.append(marker, { ...marker.head, fence: marker.head.fence + 1 }), "landed");
      }
      return request.call(this, subject, data, options);
    };
    try { assert.equal((await decide(overtaken, original, basis)).kind, "unresolved"); }
    finally { nc.request = request; overtaken.placementAuthority.beforeAccept = undefined; }
    const ticket = overtaken.abandoned[0];
    assert(ticket);
    assert.equal(await pinnedChannelTagAuthority(basis)?.inspectSaveAttempt?.(ticket), "excluded", "exactly one successor excludes the Save");
    for (let count = 0; count < 4; count++) await appendControl(overtaken.pinnedStore);
    assert.equal(await pinnedChannelTagAuthority(basis)?.inspectSaveAttempt?.(ticket), "excluded", "the compacted proof keeps the exclusion");
  } finally { await excluded.f.close(); }

  for (const [compact, marked] of [[false, false], [false, true], [true, false], [true, true]] as const) {
    const recovered = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: compact ? 13 : 64 });
    try {
      const { f: stopped } = recovered;
      assert(stopped.pinnedStore);
      const original = await stopped.register(person, "7"), basis = await pin(stopped);
      assert(basis);
      if (marked) await withholdAndDrain(stopped, "save", async () => { assert.equal((await decide(stopped, original, basis)).kind, "unresolved"); });
      stopped.loseOwner();
      if (!marked) assert.equal((await decide(stopped, original, basis)).kind, "unresolved");
      const time = stopped.placementAuthority.read(), ticket = stopped.abandoned.at(-1);
      assert(time && ticket);
      stopped.placementAuthority.witness.certifyDrained((await stopped.read()).position + 1, time.epoch);
      assert.equal(await recoverChannelTagEntries(stopped.pinnedStore, ticket), "owed");
      if (compact) await forceCheckpoint(stopped);
      const snapshot = await stopped.pinnedStore.read();
      assert(snapshot);
      assert.equal(snapshot.head.registrations[original.key]?.terminal?.kind, "stop");
      assert.equal(stopped.pinnedStore.ownsTerminal?.(snapshot, original.attempt), false);
      assert.equal(await pinnedChannelTagAuthority(basis)?.inspectSaveAttempt?.(ticket), marked ? "excluded" : "unresolved");
      if (compact) {
        const first = await firstRetained(stopped);
        const allocation = (await secondHistory(stopped)).rows.get(original.attempt);
        assert(first.position > (allocation?.recovery?.position ?? 0));
        assert.equal(allocation?.slots, 1);
      }
    } finally { await recovered.f.close(); }
  }
  await openRowSlots(broker, account);
}

async function saveAfterCheckpoint(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 10, capacity: 8 });
  try {
    assert(policyModule && f.pinnedStore);
    await forceCheckpoint(f);
    const first = await firstRetained(f);
    assert.equal(first.kind, "checkpoint");
    const original = await f.register(person, "7"), basis = await pin(f);
    assert(basis);
    assert.equal((await decide(f, original, basis)).kind, "stored");
    const retained = await kinds(f);
    assert.deepEqual(retained.result, ["checkpoint", "registration", "prepare-save", "save"]);
    assert.equal(retained.state.first_seq, first.position);
    const second = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const snapshot = await second.read();
    assert(snapshot);
    const terminal = snapshot.head.registrations[original.key]?.terminal;
    assert.equal(terminal?.kind, "stored");
    assert.equal(terminal?.kind === "stored" ? terminal.savedRevision : undefined, "8");
    assert.equal(((snapshot.head as FixtureHead).policy as { revision?: string }).revision, "8");
    const ticket = { key: original.key, attempt: original.attempt, basis: basis.position };
    const pinned = await policyModule.pinChannelTagSpace(second);
    assert.equal(await pinnedChannelTagAuthority(pinned)?.inspectSaveAttempt?.(ticket), "stored");
  } finally { await f.close(); }
}

async function retainedAccounting(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { maxRetainedMessages: 6 });
  try {
    assert(f.pinnedStore);
    for (let count = 0; count < 5; count++) await appendControl(f.pinnedStore);
    const { state, result } = await kinds(f);
    assert(state.first_seq > 1);
    assert(state.messages <= 6);
    assert(result.includes("checkpoint"));
    assert.equal((await f.pinnedStore.read())?.head.fence, 5);
  } finally { await f.close(); }
}

async function roomBound(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, maxRetainedMessages: 10 });
  try {
    const original = await f.register();
    const before = await f.read();
    assert.equal(before.position, 2);
    assert.deepEqual(await f.call(person, "submit", "full", operationId.replace(/1$/, "2")), reply("full", "V"));
    assert.deepEqual(await f.read(), before);
    assert.equal(before.head.registrations[original.key]?.attempt, original.attempt);
  } finally { await f.close(); }
  for (const maxRetainedMessages of [10, 9]) {
    const boundary = await fixture(broker, account, { capacity: 8, maxRetainedMessages });
    try {
      const before = (await boundary.manager.streams.info(boundary.stream)).state.last_seq;
      const result = await boundary.call(person, "submit", `boundary-${maxRetainedMessages}`, operation(130), revision);
      if (maxRetainedMessages === 10) assert.equal(result.kind, "registered");
      else {
        assert.deepEqual(result, reply(`boundary-${maxRetainedMessages}`, "V"));
        assert.equal((await boundary.manager.streams.info(boundary.stream)).state.last_seq, before);
      }
    } finally { await boundary.close(); }
  }
  const firstFixture = await fixture(broker, account);
  try {
    for (const maxMessages of [4, 5]) {
      const limits = { maxMessages, maxBytes: 48 * 1024 * 1024, maxMessageSize: 512 * 1024 };
      const use = await firstUse(firstFixture, `a${maxMessages}`, limits);
      if (maxMessages === 4) {
        await assert.rejects(use.provision);
        assert.equal(use.authority.witness.snapshot().claimed, undefined);
        await assert.rejects(() => firstFixture.manager.streams.info(use.stream), /stream not found/i);
        await assert.rejects(() => firstFixture.manager.streams.info(use.auditStream), /stream not found/i);
      } else {
        try {
          await use.provision();
          assert.equal((await firstFixture.manager.streams.info(use.stream)).state.messages, 1);
        } finally { await Promise.all([use.stream, use.auditStream].map(stream => firstFixture.manager.streams.delete(stream))); }
      }
    }
  } finally { await firstFixture.close(); }
}

async function promisedEntries(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const [missed, markerNeedsRoom] of [[0, false], [1, false], [1, true], [2, true]] as const) {
    const { f } = await effectFixture(broker, account, neutralSave, { capacity: 8, maxRetainedMessages: 15 });
    try {
      assert(f.pinnedStore);
      const first = await f.register(person, "7", "team:eng", operation(30));
      let successor = f;
      if (markerNeedsRoom) {
        assert(policyModule);
        const owner = "fixture-successor";
        const store = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.writer, withExclusiveSelection: run => run(() => owner) });
        successor = { ...f, authority: { ...f.authority, owner, store } };
      }
      const secondCreator = markerNeedsRoom ? await submitAs(successor, "second-owner", operation(31), "7")
        : await f.register(person, "7", "team:eng", operation(31));
      assert(secondCreator.kind === "registered");
      const creators = [first, secondCreator];
      if (markerNeedsRoom) await appendControl(f.pinnedStore);
      const retained = missed ? await retainRemovedPrefix(f, missed) : undefined;
      try {
        let checkpointRequests = 0;
        if (missed) {
          const nc = f.writer.nc, request = nc.request;
          nc.request = function(subject, data, options) {
            if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("checkpoint:")) checkpointRequests++;
            return request.call(this, subject, data, options);
          };
          try {
            if (!markerNeedsRoom) {
              const log = await openRequestLog({ ...f.openOptions, ...f.writer }), basis = await readRequestLog(log);
              const head = basis.snapshot?.head; assert(head);
              assert.equal(await checkpointRequestLog(log, basis, { ...head, fence: head.fence + 1 }, { kind: "control", epoch: log.epoch }), "moved");
              const afterCheckpoint = await readRequestLog(log);
              assert.equal(afterCheckpoint.retained, 4, "one failed removal keeps the two registrations and the end berth");
            } else {
              for (let count = 0; count < missed; count++) await forceCheckpoint(f);
            }
          }
          finally { nc.request = request; }
          assert.equal(checkpointRequests, missed);
        }
        if (markerNeedsRoom) {
          const history = await readRequestLog(await openRequestLog({ ...f.openOptions, ...f.writer }));
          const promised = [...history.rows.values()].reduce((sum, row) => sum + row.slots, 0);
          assert.deepEqual([history.retained, promised, history.retained + 1 + (promised - 1) + 3], [4 + missed, 8, 15 + missed],
            "the marker must leave two checkpoint places and one end place");
          assert(history.retained + promised + 1 <= 15, "the checkpoint still fits alongside the promises");
          const before = await f.read();
          assert.equal((await decide(f, creators[0]!, await pin(f))).kind, "unresolved");
          assert.deepEqual(await f.read(), { ...before, position: before.position + 1 }, "the checkpoint lands without writing the marker or result");
          assert.deepEqual(await firstRetained(f), { kind: "checkpoint", position: before.position + 1 }, "the checkpoint removes the old prefix");
          retained?.restore();
          const ticket = f.abandoned.at(-1); assert(ticket);
          assert.equal(await recoverChannelTagEntries(f.pinnedStore, ticket), "owed");
          const other = creators[1]!;
          const successorStore = successor.authority.store;
          assert(policyModule);
          assert.equal((await decide(successor, other, await policyModule.pinChannelTagSpace(successorStore))).kind, "stored");
          const recovered = await secondHistory(f);
          assert.equal(recovered.snapshot?.head.registrations[ticket.key]?.terminal?.kind, "stop");
          assert.equal(recovered.snapshot?.head.registrations[other.key]?.terminal?.kind, "stored");
          assert.deepEqual([recovered.rows.get(ticket.attempt)?.slots, recovered.rows.get(other.attempt)?.slots], [1, 0], "only the recovered attempt's cleanup remains owed");
          continue;
        }
        for (const creator of creators) {
          const result = await decide(f, creator, await pin(f));
          assert(["stored", "stopped"].includes(result.kind));
        }
        const second = await secondHistory(f);
        for (const creator of creators) {
          assert.equal(second.rows.get(creator.attempt)?.slots, 0);
          assert(second.snapshot?.head.registrations[creator.key]?.terminal);
        }
        if (retained) {
          await f.pinnedStore.read();
          const counts = retained.counts();
          assert(counts.infoAnswers > 0);
          assert.equal(counts.oldFetches, 0);
          const real = (await f.manager.streams.info(f.stream)).state;
          assert.equal(counts.reportedMessages, counts.oldMessages + real.messages);
          assert.equal(counts.reportedBytes, counts.oldBytes + real.bytes);
        }
      } finally { retained?.restore(); }
    } finally { await f.close(); }
  }

  const crowded = await fixture(broker, account, { capacity: 8, maxRetainedMessages: 15 });
  try {
    assert(crowded.pinnedStore);
    for (let index = 40; index < 42; index++) await crowded.register(person, revision, "team:eng", operation(index));
    const before = await crowded.pinnedStore.read();
    assert(before);
    assert.equal(await crowded.pinnedStore.append(before, { ...before.head, fence: before.head.fence + 1 }), "landed");
    const sent = (await crowded.manager.streams.info(crowded.stream)).state;
    assert.deepEqual(await crowded.call(person, "submit", "full", operation(42), revision), reply("full", "V"));
    const after = (await crowded.manager.streams.info(crowded.stream)).state;
    assert.deepEqual({ last_seq: after.last_seq, messages: after.messages }, { last_seq: sent.last_seq, messages: sent.messages });
    const snapshot = await crowded.pinnedStore.read();
    assert(snapshot);
    assert.equal(await crowded.pinnedStore.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1 }), "moved");
    assert.equal((await firstRetained(crowded)).kind, "checkpoint");
  } finally { await crowded.close(); }
}

async function oneMissedRemoval(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const controlLimits = [{ maxRetainedMessages: 7, maxHeadBytes: 8192 }, await measuredControlByteLimit(broker, account)];
  for (const limit of controlLimits) {
    const f = await fixture(broker, account, limit);
    try {
      assert(f.pinnedStore);
      await appendControl(f.pinnedStore);
      await appendControl(f.pinnedStore);
      await appendControl(f.pinnedStore);
      const before = await f.pinnedStore.read();
      assert(before);
      await f.pinnedStore.read();
      const retained = await retainRemovedPrefix(f, 1);
      try {
        assert.equal(await f.pinnedStore.append(before, { ...before.head, fence: before.head.fence + 1 }), "moved");
        assert.equal(await appendControl(f.pinnedStore), before.revision + 3, "a later checkpoint clears the retained prefix before the control lands");
      }
      finally { retained.restore(); }
      assert((await kinds(f)).state.messages <= limit.maxRetainedMessages);
    } finally { await f.close(); }
  }

  const full = await fixture(broker, account, { maxHeadBytes: 8192, maxRetainedMessages: 7 });
  try {
    assert(full.pinnedStore);
    await appendControl(full.pinnedStore);
    await appendControl(full.pinnedStore);
    await appendControl(full.pinnedStore);
    await full.editFixtureHead(head => ({ ...head }));
    const first = await full.pinnedStore.read();
    assert(first);
    const retained = await retainRemovedPrefix(full, 2);
    try {
      assert.equal(await full.pinnedStore.append(first, { ...first.head, fence: first.head.fence + 1 }), "moved");
      const after = await full.pinnedStore.read();
      assert(after);
      assert.equal(await full.pinnedStore.append(after, { ...after.head, fence: after.head.fence + 1 }), "moved");
      const blocked = await full.pinnedStore.read();
      assert(blocked);
      assert.equal((await readRequestLog(await openRequestLog({ ...full.openOptions, ...full.writer }))).retained, 7,
        "the two failed removals used all seven places");
      assert.equal(await full.pinnedStore.append(blocked, { ...blocked.head, fence: blocked.head.fence + 1 }), "unavailable");
    } finally { retained.restore(); }
  } finally { await full.close(); }

  const registration = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, maxRetainedMessages: 10 });
  try {
    assert(registration.pinnedStore);
    for (let count = 0; count < 6; count++) await appendControl(registration.pinnedStore);
    const before = (await registration.manager.streams.info(registration.stream)).state.last_seq;
    const retained = await retainRemovedPrefix(registration, 1);
    const nc = registration.writer.nc, request = nc.request;
    let checkpoints = 0;
    nc.request = function(subject, data, options) {
      if (subject === registration.subject && options?.headers?.get(eventHeader)?.startsWith("checkpoint:")) checkpoints++;
      return request.call(this, subject, data, options);
    };
    let result: Awaited<ReturnType<typeof submitAs>>;
    try { result = await submitAs(registration, "after-missed-removal", operation(60), revision); }
    finally { nc.request = request; retained.restore(); }
    assert.equal(result.kind, "registered");
    assert.equal(checkpoints, 2);
    const history = await secondHistory(registration);
    assert.equal(history.snapshot?.head.registrations[result.key]?.attempt, result.attempt);
    const real = await registration.manager.streams.info(registration.stream);
    assert.equal(real.state.first_seq, before + 2);
    const first = await registration.manager.streams.getMessage(registration.stream, { seq: real.state.first_seq });
    assert.equal(first?.header?.get(eventHeader)?.split(":", 1)[0], "checkpoint");
  } finally { await registration.close(); }

  await byteLimitedRegistration(broker, account);

  const blocked = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, maxRetainedMessages: 10 });
  try {
    assert(blocked.pinnedStore);
    for (let count = 0; count < 6; count++) await appendControl(blocked.pinnedStore);
    const retained = await retainRemovedPrefix(blocked, 3);
    try {
      for (let count = 0; count < 3; count++) {
        const current = await blocked.pinnedStore.read();
        assert(current);
        assert.equal(await blocked.pinnedStore.append(current, { ...current.head, fence: current.head.fence + 1 }), "moved");
      }
      assert.equal((await readRequestLog(await openRequestLog({ ...blocked.openOptions, ...blocked.writer }))).retained, 10);
      await assertFullRefusals(blocked);
    } finally { retained.restore(); }
  } finally { await blocked.close(); }

  await byteFullRefusals(broker, account);
}

async function measuredFullByteLimit(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const measured = await measureRegistrationCharges(broker, account);
  // The margin covers longer decimal positions after repeated checkpoints.
  return { maxHeadBytes: 8192, maxRetainedMessages: 64, maxRetainedBytes: measured.k + measured.r + 8 * measured.m + 64 };
}

async function assertFullRefusals(blocked: Fixture) {
  assert(blocked.pinnedStore);
  const bound = await openRequestLog({ ...blocked.openOptions, ...blocked.writer }), history = await readRequestLog(bound);
  const snapshot = await blocked.pinnedStore.read();
  assert(snapshot);
  const nc = blocked.writer.nc, request = nc.request;
  let publishes = 0;
  nc.request = function(subject, data, options) {
    if (subject === blocked.subject) publishes++;
    return request.call(this, subject, data, options);
  };
  const state = (await blocked.manager.streams.info(blocked.stream)).state;
  try {
    assert.equal(await blocked.pinnedStore.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1 }), "unavailable");
    assert.equal(await checkpointRequestLog(bound, history, { ...snapshot.head, fence: snapshot.head.fence + 1 },
      { kind: "control", epoch: bound.epoch }), "unavailable");
    assert.deepEqual(await submitAs(blocked, "full", operation(61), revision), reply("full", "V"));
  } finally { nc.request = request; }
  assert.equal(publishes, 0);
  assert.equal((await blocked.manager.streams.info(blocked.stream)).state.last_seq, state.last_seq);
}

async function byteFullRefusals(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const limits = await measuredFullByteLimit(broker, account), f = await fixture(broker, account, { capacity: 8, ...limits });
  try {
    assert(f.pinnedStore);
    const retained = await retainRemovedPrefix(f, 64), bound = await openRequestLog({ ...f.openOptions, ...f.writer });
    let checkpoints = 0, history: RequestLogHistory | undefined;
    try {
      for (;;) {
        history = await readRequestLog(bound);
        const snapshot = history.snapshot;
        assert(snapshot);
        const result: ChannelTagAppendResult = await checkpointRequestLog(bound, history, { ...snapshot.head, fence: snapshot.head.fence + 1 },
          { kind: "control", epoch: bound.epoch });
        if (result === "unavailable") break;
        assert.equal(result, "moved");
        checkpoints++;
      }
      assert(checkpoints >= 2);
      assert(history);
      assert(history.retained + 1 <= 64);
      await assertFullRefusals(f);
    } finally { retained.restore(); }
    const positive = await submitAs(f, "after-old-entries", operation(64), revision);
    assert.equal(positive.kind, "registered");
  } finally { await f.close(); }
}

async function measureRegistrationCharges(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, maxRetainedMessages: 64 });
  try {
    assert(f.pinnedStore);
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    const bound = await openRequestLog({ ...f.openOptions, ...f.writer }), history = await readRequestLog(bound), snapshot = history.snapshot;
    assert(snapshot);
    assert.equal(await checkpointRequestLog(bound, history, { ...snapshot.head, fence: snapshot.head.fence + 1 },
      { kind: "control", epoch: bound.epoch }), "moved");
    const checkpoint = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
    const result = await submitAs(f, "measure", operation(62), revision);
    const registration = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
    assert(checkpoint && registration && result.kind === "registered");
    return { k: storedCharge(f, checkpoint), r: storedCharge(f, registration), m: 8192 + Buffer.byteLength(f.subject) + 34 };
  } finally { await f.close(); }
}

async function measuredControlByteLimit(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { maxHeadBytes: 4096, maxRetainedMessages: 64 });
  try {
    assert(f.pinnedStore);
    const genesis = await f.manager.streams.getMessage(f.stream, { seq: 1 });
    assert(genesis);
    const g = storedCharge(f, genesis), charges: number[] = [];
    for (let count = 0; count < 4; count++) {
      await appendControl(f.pinnedStore);
      const message = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
      assert(message);
      charges.push(storedCharge(f, message));
    }
    const [a, b, d, c] = charges;
    assert(a && b && d && c);
    const s = g + a + b + d, m = 4096 + Buffer.byteLength(f.subject) + 34, bytes = s + c + 3 * m - 1;
    assert(s + c + 3 * m > bytes);
    assert(g + 4 * m <= bytes);
    return { maxHeadBytes: 4096, maxRetainedMessages: 64, maxRetainedBytes: bytes };
  } finally { await f.close(); }
}

async function byteLimitedRegistration(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const calibration = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, maxRetainedMessages: 64 });
  let bytes = 0;
  try {
    assert(calibration.pinnedStore);
    const genesis = await calibration.manager.streams.getMessage(calibration.stream, { seq: 1 });
    assert(genesis);
    const g = storedCharge(calibration, genesis), charges: number[] = [];
    for (let count = 0; count < 2; count++) {
      await appendControl(calibration.pinnedStore);
      const message = await calibration.manager.streams.getMessage(calibration.stream, { last_by_subj: calibration.subject });
      assert(message);
      charges.push(storedCharge(calibration, message));
    }
    const bound = await openRequestLog({ ...calibration.openOptions, ...calibration.writer });
    const history = await readRequestLog(bound), snapshot = history.snapshot;
    assert(snapshot);
    assert.equal(await checkpointRequestLog(bound, history, { ...snapshot.head, fence: snapshot.head.fence + 1 },
      { kind: "control", epoch: bound.epoch }), "moved");
    const checkpoint = await calibration.manager.streams.getMessage(calibration.stream, { last_by_subj: calibration.subject });
    assert(checkpoint);
    const k = storedCharge(calibration, checkpoint), result = await submitAs(calibration, "calibration", operation(62), revision);
    assert.equal(result.kind, "registered");
    const registration = await calibration.manager.streams.getMessage(calibration.stream, { last_by_subj: calibration.subject });
    assert(registration);
    const r = storedCharge(calibration, registration), m = 8192 + Buffer.byteLength(calibration.subject) + 34;
    const c = charges[0];
    assert(c && charges[1]);
    bytes = k + r + 8 * m;
    assert(g + c + charges[1] > k);
    assert(g + c + charges[1] + r + 8 * m > bytes);
    assert(g + c + charges[1] + 2 * k <= bytes);
    assert(k + r + 8 * m <= bytes);
  } finally { await calibration.close(); }

  const f = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, maxRetainedMessages: 64, maxRetainedBytes: bytes });
  try {
    assert(f.pinnedStore);
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    const retained = await retainRemovedPrefix(f, 1), nc = f.writer.nc, request = nc.request;
    let checkpoints = 0;
    nc.request = function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("checkpoint:")) checkpoints++;
      return request.call(this, subject, data, options);
    };
    let result: Awaited<ReturnType<typeof submitAs>>;
    try { result = await submitAs(f, "byte-after-missed-removal", operation(63), revision); }
    finally { nc.request = request; retained.restore(); }
    assert.equal(result.kind, "registered");
    assert.equal(checkpoints, 2);
    const history = await secondHistory(f);
    assert.equal(history.snapshot?.head.registrations[result.key]?.attempt, result.attempt);
    const real = await f.manager.streams.info(f.stream);
    assert.equal(real.state.bytes + 8 * (8192 + Buffer.byteLength(f.subject) + 34), bytes);
    const first = await f.manager.streams.getMessage(f.stream, { seq: real.state.first_seq });
    assert.equal(first?.header?.get(eventHeader)?.split(":", 1)[0], "checkpoint");
  } finally { await f.close(); }
}

async function exactCheckpoint(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { maxRetainedMessages: 6 });
  try {
    assert(f.pinnedStore);
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    const before = await f.pinnedStore.read();
    assert(before);
    const history = await secondHistory(f), point = history.points.at(-1);
    assert(point);
    assert.equal(await f.pinnedStore.append(before, { ...before.head, fence: before.head.fence + 1 }), "moved");
    const message = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
    assert(message?.header);
    assert.equal(message.header.get("Nats-Rollup"), "sub");
    assert.deepEqual(message.json(), { v: 1, before: { position: before.revision,
      id: point.id,
      digest: point.digest,
      revision, floor: before.head.floor }, rows: [], head: before.head });
  } finally { await f.close(); }
}

async function refusedCheckpointForms(broker: HostedAuthFixture, account: HostedAuthAccount) {
  await checkpointDecoderTable(broker, account);
  await checkpointRoomVariants(broker, account);
  const variants = ["accepted", "head", "row-less", "slots", "before-digest", "rollup", "extra"] as const;
  for (const variant of variants) {
    const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 16, capacity: 8 });
    try {
      assert(policyModule && f.pinnedStore);
      const { openChannelTagPolicyStore } = policyModule;
      await finishSave(f, 80);
      await f.register(person, "7", "team:eng", operation(81));
      await forceCheckpoint(f);
      const first = await firstRetained(f), nc = f.inspector.nc, request = nc.request;
      const get = `$JS.API.STREAM.MSG.GET.${f.stream}`;
      nc.request = async function(subject, data, options) {
        const reply = await request.call(this, subject, data, options);
        if (subject !== get || !(data instanceof Uint8Array) || JSON.parse(Buffer.from(data).toString()).seq !== first.position) return reply;
        const raw = reply.json<{ message: { data: string; hdrs?: string } }>();
        const checkpoint = JSON.parse(Buffer.from(raw.message.data, "base64").toString()) as RequestCheckpoint;
        let body: RequestCheckpoint | (RequestCheckpoint & { extra: true }) = checkpoint;
        if (variant === "head") body = { ...checkpoint, head: { ...checkpoint.head, fence: checkpoint.head.fence + 1 } };
        if (variant === "row-less") body = { ...checkpoint, rows: checkpoint.rows.slice(1) };
        if (variant === "slots") {
          const row = checkpoint.rows[0];
          assert(row);
          body = { ...checkpoint, rows: checkpoint.rows.map((current, index) => index === 0 ? { ...current, slots: row.slots + 1 } : current) };
        }
        if (variant === "before-digest") body = { ...checkpoint, before: { ...checkpoint.before, digest: "0".repeat(64) } };
        if (variant === "extra") body = { ...checkpoint, extra: true };
        const message = { ...raw.message, data: Buffer.from(JSON.stringify(body)).toString("base64") };
        if (variant === "rollup") {
          assert(message.hdrs);
          message.hdrs = Buffer.from(Buffer.from(message.hdrs, "base64").toString().replace("Nats-Rollup: sub\r\n", "")).toString("base64");
        }
        return changedReply(reply, { ...raw, message });
      };
      const expected = variant === "head" || variant === "before-digest"
        ? /checkpoint cannot prove current history through possible suffix/ : /invalid retained history transition/;
      try {
        if (variant === "accepted") assert(await openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector }));
        else await assert.rejects(() => openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector }), expected);
      }
      finally { nc.request = request; }
    } finally { await f.close(); }
  }
  const purged = await fixture(broker, account, { maxRetainedMessages: 9 });
  try {
    assert(policyModule && purged.pinnedStore);
    const { openChannelTagPolicyStore } = policyModule;
    await appendControl(purged.pinnedStore);
    await appendControl(purged.pinnedStore);
    await purged.manager.streams.purge(purged.stream, { seq: 3 });
    await assert.rejects(() => openChannelTagPolicyStore({ ...purged.openOptions, ...purged.inspector }), /incomplete retained history|invalid retained history/);
  } finally { await purged.close(); }
}

async function checkpointRoomVariants(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const extra of [1, 2]) {
    const f = await fixture(broker, account, { capacity: 8, maxRetainedMessages: 10 });
    try {
      assert(policyModule && f.pinnedStore);
      const { openChannelTagPolicyStore } = policyModule;
      const original = await f.register(person, "7", "team:eng", operation(190));
      await forceCheckpoint(f);
      const first = await firstRetained(f), nc = f.inspector.nc, request = nc.request, get = `$JS.API.STREAM.MSG.GET.${f.stream}`;
      nc.request = async function(subject, data, options) {
        const reply = await request.call(this, subject, data, options);
        if (subject !== get || !(data instanceof Uint8Array) || JSON.parse(Buffer.from(data).toString()).seq !== first.position) return reply;
        const raw = reply.json<{ message: { data: string } }>(), body = JSON.parse(Buffer.from(raw.message.data, "base64").toString()) as RequestCheckpoint;
        const source = body.head.registrations[original.key];
        assert(source);
        const registrations = { ...body.head.registrations }, rows = [...body.rows];
        for (let index = 0; index < extra; index++) {
          const id = operation(200 + index), key = JSON.stringify(["person", person.id, id]), attempt = randomUUID();
          registrations[key] = { ...source, operationId: id, attempt };
          rows.push({ attempt, key, epoch: 1, slots: 4 });
        }
        const changed = { ...body, head: { ...body.head, registrations }, rows };
        return changedReply(reply, { ...raw, message: { ...raw.message, data: Buffer.from(JSON.stringify(changed)).toString("base64") } });
      };
      const expected = extra === 1 ? /checkpoint cannot prove current history through possible suffix/ : /invalid retained history transition/;
      try { await assert.rejects(() => openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector }), expected); }
      finally { nc.request = request; }
    } finally { await f.close(); }
  }
}

async function checkpointDecoderTable(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 64, capacity: 8 });
  try {
    assert(policyModule && f.pinnedStore);
    const done = await f.register(person, "6", "team:eng", operation(140));
    assert.equal((await decide(f, done, await pin(f))).kind, "stopped");
    assert.equal(((await f.read()).head.policy as { revision: string }).revision, "7");
    const first = await f.register(person, "7", "team:eng", operation(141));
    const owner = "fixture-successor";
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.writer, withExclusiveSelection: run => run(() => owner) });
    const live = { ...f, authority: { ...f.authority, owner, store: other, relinquish: () => { f.placementAuthority.forgetOwner(owner); } } };
    const second = await submitAs(live, "second-owner", operation(142), "7");
    assert(second.kind === "registered");
    await withholdAndDrain(f, "save", async () => { assert.equal((await decide(f, first, await pin(f))).kind, "unresolved"); });
    const basis = await policyModule.pinChannelTagSpace(other);
    await withholdAndDrain(live, "save", async () => { assert.equal((await decide(live, second, basis)).kind, "unresolved"); });
    const bound = await openRequestLog({ ...f.openOptions, ...f.writer }), history = await readRequestLog(bound), snapshot = history.snapshot;
    assert(snapshot);
    assert.equal(await checkpointRequestLog(bound, history, { ...snapshot.head, fence: snapshot.head.fence + 1 },
      { kind: "control", epoch: bound.epoch }), "moved");
    const entry = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
    assert(entry);
    const body = entry.json<RequestCheckpoint>(), incarnation = f.openOptions.incarnation;
    assert(decodeCheckpoint(encodeCheckpoint(body), incarnation));
    const openRow = body.rows[1], newest = body.rows[2];
    const doneMarker = body.rows[0]?.marker, openMarker = openRow?.marker, newestMarker = newest?.marker, openRegistration = body.head.registrations[first.key];
    assert(openRow && newest && doneMarker && openMarker && newestMarker && openRegistration);
    assert.deepEqual(body.rows.map(row => row.attempt), [done.attempt, first.attempt, second.attempt]);
    assert.equal(openMarker.kind, "prepare-save");
    assert.equal(newestMarker.kind, "prepare-save");
    assert.equal(newestMarker.position, body.before.position);
    const mutations = [
      { ...body, before: { ...body.before, revision: null } },
      { ...body, before: { ...body.before, floor: body.before.floor + 1 } },
      { ...body, head: { ...body.head, policyVersion: 2 } },
      { ...body, head: { ...body.head, now: null } },
      { ...body, head: { ...body.head, capacity: 1 } },
      { ...body, head: { ...body.head, registrations: { ...body.head.registrations,
        [first.key]: { ...openRegistration, writer: null } } } },
      { ...body, head: { ...body.head, registrations: { ...body.head.registrations,
        [first.key]: { ...openRegistration, extra: true } } } },
      { ...body, rows: body.rows.map(row => row === openRow ? { ...row, marker: { ...openMarker, position: 1 } } : row) },
      { ...body, rows: body.rows.map(row => row === openRow ? { ...row, marker: { ...openMarker, position: doneMarker.position } } : row) },
      { ...body, rows: body.rows.map(row => row === openRow ? { ...row, marker: { ...openMarker, id: doneMarker.id } } : row) },
      { ...body, rows: body.rows.map(row => row === newest ? { ...row, marker: { ...newestMarker, id: `${incarnation}:${randomUUID()}` } } : row) },
    ];
    for (const changed of mutations) assert.equal(decodeCheckpoint(encodeCheckpoint(changed as RequestCheckpoint), incarnation), undefined);
  } finally { await f.close(); }
}

async function refusedInfoTotals(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const shape of ["genesis", "later", "checkpoint"] as const) {
    for (const field of ["bytes", "messages"] as const) {
      const f = await fixture(broker, account, { maxRetainedMessages: 9 });
      try {
        assert(policyModule && f.pinnedStore);
        const { openChannelTagPolicyStore } = policyModule;
        if (shape !== "genesis") await appendControl(f.pinnedStore);
        if (shape === "checkpoint") await forceCheckpoint(f);
        const nc = f.inspector.nc, request = nc.request, subject = `$JS.API.STREAM.INFO.${f.stream}`;
        nc.request = async function(name, data, options) {
          const reply = await request.call(this, name, data, options);
          if (name !== subject) return reply;
          const value = reply.json<{ state: { bytes: number; messages: number } }>();
          return changedReply(reply, { ...value, state: { ...value.state, [field]: value.state[field] + 1 } });
        };
        try { await assert.rejects(() => openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector }),
          /incomplete retained history|checkpoint cannot prove current history|invalid retained history/); }
        finally { nc.request = request; }
      } finally { await f.close(); }
    }
  }
  const honest = await fixture(broker, account, { maxRetainedMessages: 7 });
  try {
    assert(policyModule && honest.pinnedStore);
    const { openChannelTagPolicyStore } = policyModule;
    await appendControl(honest.pinnedStore);
    await appendControl(honest.pinnedStore);
    await appendControl(honest.pinnedStore);
    const retained = await retainRemovedPrefix(honest, 1);
    try {
      const before = await honest.pinnedStore.read();
      assert(before);
      assert.equal(await honest.pinnedStore.append(before, { ...before.head, fence: before.head.fence + 1 }), "moved");
      assert(await openChannelTagPolicyStore({ ...honest.openOptions, ...honest.writer }));
      const nc = honest.writer.nc, request = nc.request, subject = `$JS.API.STREAM.INFO.${honest.stream}`;
      const real = await honest.manager.streams.info(honest.stream);
      for (const variant of ["messages-read", "bytes-read", "positions"] as const) {
        nc.request = async function(name, data, options) {
          const reply = await request.call(this, name, data, options);
          if (name !== subject) return reply;
          const value = reply.json<{ state: { first_seq: number; last_seq: number; messages: number; bytes: number } }>();
          const state = { ...value.state };
          if (variant === "messages-read") state.messages = 1;
          if (variant === "bytes-read") state.bytes = real.state.bytes;
          if (variant === "positions") state.messages = state.last_seq - state.first_seq + 2;
          return changedReply(reply, { ...value, state });
        };
        try { await assert.rejects(() => openChannelTagPolicyStore({ ...honest.openOptions, ...honest.writer }),
          /checkpoint cannot prove current history/); }
        finally { nc.request = request; }
      }
      assert(await openChannelTagPolicyStore({ ...honest.openOptions, ...honest.writer }));
    } finally { retained.restore(); }
  } finally { await honest.close(); }
}

async function openMarkerBlocksCheckpoint(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const kind of ["prepare", "prepare-save", "recovery"] as const) {
    for (const overtaken of [false, true]) {
      const { f } = await effectFixture(broker, account, neutralSave, { capacity: 8, maxRetainedMessages: 13 });
      try {
        assert(policyModule && f.pinnedStore);
        const expected = kind === "prepare" ? previousRevision : "7";
        const original = await f.register(person, expected), basis = await pin(f);
        if (kind === "recovery") {
          f.loseOwner();
          assert.equal((await decide(f, original, basis)).kind, "unresolved");
        }
        await withholdAndDrain(f, kind === "prepare-save" ? "save" : "terminal", async () => {
          if (kind === "recovery") {
            const ticket = f.abandoned[0];
            const store = f.pinnedStore;
            assert(ticket);
            assert(store);
            assert.equal(await recoverChannelTagEntries(store, ticket), "owed");
          } else {
            assert.equal((await decide(f, original, basis)).kind, "unresolved");
          }
        });
        assert.equal((await kinds(f)).result.at(-1), kind);
        const owner = "fixture-successor";
        const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector,
          withExclusiveSelection: run => run(() => owner) });
        const live = { ...f, authority: { ...f.authority, owner, store: other } };
        const allocation = (await secondHistory(f)).rows.get(original.attempt);
        assert(allocation);
        if (overtaken) {
          await appendControl(other);
          const before = await f.read();
          const result = await submitAs(live, `${kind}-overtaken`, operationId.replace(/1$/, "2"), expected);
          assert.equal(result.kind, "registered");
          assert((await f.read()).position > before.position + 1, "the overtaken marker needs a checkpoint before registration");
          assert.equal((await firstRetained(f)).kind, "checkpoint");
        } else {
          const marker = allocation.recovery ?? allocation.marker;
          assert(marker);
          const result = await submitAs(live, `${kind}-drained`, operationId.replace(/1$/, "2"), expected);
          assert.equal(result.kind, "registered");
          const first = await firstRetained(f), after = await secondHistory(f);
          assert.deepEqual(after.rows.get(original.attempt), allocation);
          assert.deepEqual(first, { position: marker.position + 1, kind: "checkpoint" });
        }
      } finally { await f.close(); }
    }
    await runningOpenMarker(broker, account, kind);
  }
  const f = await fixture(broker, account, { capacity: 8, maxRetainedMessages: 10 });
  try {
    assert(f.pinnedStore);
    const original = await f.register(person, "7");
    await appendControl(f.pinnedStore);
    f.loseOwner();
    const ticket = { key: original.key, attempt: original.attempt, basis: (await f.read()).position };
    const store = f.pinnedStore;
    assert(store);
    await withholdAndDrain(f, "terminal", async () => { assert.equal(await recoverChannelTagEntries(store, ticket), "owed"); });
    const marker = (await secondHistory(f)).rows.get(original.attempt)?.recovery;
    assert(marker);
    const state = (await f.manager.streams.info(f.stream)).state, nc = f.writer.nc, request = nc.request;
    let checkpoints = 0;
    nc.request = function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("checkpoint:")) checkpoints++;
      return request.call(this, subject, data, options);
    };
    try {
      const snapshot = await store.read();
      assert(snapshot);
      const owner = "fixture-successor";
      assert(policyModule);
      const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector,
        withExclusiveSelection: run => run(() => owner) });
      const live = { ...f, authority: { ...f.authority, owner, store: other } };
      const liveNc = f.inspector.nc, liveRequest = liveNc.request;
      let livePublishes = 0;
      liveNc.request = function(subject, data, options) {
        if (subject === f.subject) livePublishes++;
        return liveRequest.call(this, subject, data, options);
      };
      try { assert.deepEqual(await submitAs(live, "dead-end", operation(110), "7"), reply("dead-end", "V")); }
      finally { liveNc.request = liveRequest; }
      assert.equal(livePublishes, 0);
      const witness = f.placementAuthority.witness;
      let proofRemoved = 0;
      f.placementAuthority.beforeAccept = async cut => {
        if (cut.kind !== "checkpoint") return;
        f.placementAuthority.beforeAccept = undefined;
        proofRemoved++;
        witness.restore({ ...witness.snapshot(), drained: [] });
      };
      assert.equal(await store.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1 }), "unavailable");
      assert.equal(proofRemoved, 1);
      assert.equal(checkpoints, 0);
      const time = f.placementAuthority.read();
      assert(time);
      witness.certifyDrained(marker.position + 1, time.epoch);
      const moved = await store.read();
      assert(moved);
      assert.equal(await store.append(moved, { ...moved.head, fence: moved.head.fence + 1 }), "moved");
      const retry = await store.read();
      assert(retry);
      assert.equal(await store.append(retry, { ...retry.head, fence: retry.head.fence + 1 }), "landed");
      assert.equal(await recoverChannelTagEntries(store, ticket), "owed");
    } finally { nc.request = request; }
    assert.equal(checkpoints, 1);
    assert.equal((await f.manager.streams.info(f.stream)).state.last_seq, state.last_seq + 2);
    const row = (await secondHistory(f)).rows.get(original.attempt);
    assert(row);
    assert.equal(row.recovery?.position, marker.position);
    assert.equal(row.slots, 3);
  } finally { await f.close(); }
}

async function runningOpenMarker(broker: HostedAuthFixture, account: HostedAuthAccount,
  kind: "prepare" | "prepare-save" | "recovery",
) {
  const { f } = await effectFixture(broker, account, neutralSave, { capacity: 8, maxRetainedMessages: 13 });
  try {
    assert(policyModule && f.pinnedStore);
    const expected = kind === "prepare" ? previousRevision : "7";
    const original = await f.register(person, expected), basis = await pin(f), owner = "fixture-running-successor";
    if (kind === "recovery") {
      f.loseOwner();
      assert.equal((await decide(f, original, basis)).kind, "unresolved");
    }
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector,
      withExclusiveSelection: run => run(() => owner) });
    const live = { ...f, authority: { ...f.authority, owner, store: other } };
    const resultCut = kind === "prepare" ? "terminal" : kind === "prepare-save" ? "save" : "abort";
    const publishes = countLogPublishes(f);
    let hookCalls = 0, blockedPublishes = -1, blocked: Awaited<ReturnType<typeof submitAs>> | undefined;
    f.placementAuthority.beforeAccept = async cut => {
      if (cut.kind !== resultCut) return;
      f.placementAuthority.beforeAccept = undefined;
      hookCalls++;
      const before = publishes.count();
      blocked = await submitAs(live, `${kind}-running`, operation(120), expected);
      blockedPublishes = publishes.count() - before;
    };
    try {
      if (kind === "recovery") {
        const ticket = f.abandoned.at(-1);
        assert(ticket);
        await recoverChannelTagEntries(f.pinnedStore, ticket);
      } else {
        const result = await decide(f, original, basis);
        assert(["stored", "stopped"].includes(result.kind));
      }
    } finally { publishes.restore(); f.placementAuthority.beforeAccept = undefined; }
    assert.equal(hookCalls, 1);
    assert.deepEqual(blocked, reply(`${kind}-running`, "V"));
    assert.equal(blockedPublishes, 0);
    assert.equal(publishes.count(), 2);
    const rows = await secondHistory(f), allocation = rows.rows.get(original.attempt), last = rows.points.at(-1);
    const marker = allocation?.recovery ?? allocation?.marker;
    assert(marker && last);
    assert.equal(last.seq, marker.position + 1);
    const markerEntry = await f.manager.streams.getMessage(f.stream, { seq: marker.position });
    const resultEntry = await f.manager.streams.getMessage(f.stream, { seq: marker.position + 1 });
    assert(markerEntry?.header && resultEntry?.header);
    assert.equal(markerEntry.header.get(eventHeader)?.split(":", 1)[0], kind);
    assert.equal(resultEntry.header.get(eventHeader)?.split(":", 1)[0], kind === "prepare-save" ? "save" : "terminal");
    const terminal = resultEntry.json<{ registrations: Record<string, { terminal?: { kind: string; predecessor: number; phase: string; reason?: string } }> }>()
      .registrations[original.key]?.terminal;
    assert(terminal);
    assert.equal(terminal.kind, kind === "prepare-save" ? "stored" : "stop");
    assert.equal(terminal.predecessor, marker.position);
    if (kind === "recovery") assert.deepEqual({ phase: terminal.phase, reason: terminal.reason }, { phase: "before-target", reason: "A" });
  } finally { await f.close(); }
}

async function restoredCheckpoint() {
  for (const restore of ["before", "after"] as const) {
    const broker = await startHostedAuthFixture(`tagcheckpoint-${restore}`, 1, { keepFiles: true });
    const account = broker.accounts[0];
    assert(account);
    let f: Fixture | undefined;
    try {
      const current = await fixture(broker, account, { maxRetainedMessages: 7 });
      f = current;
      assert(policyModule && current.pinnedStore);
      const { openChannelTagPolicyStore } = policyModule;
      await appendControl(current.pinnedStore);
      await appendControl(current.pinnedStore);
      await appendControl(current.pinnedStore);
      const live = join(broker.dir, "js-primary"), saved = join(broker.dir, "checkpoint-copy");
      const beforeTip = await current.manager.streams.getMessage(current.stream, { last_by_subj: current.subject });
      assert(beforeTip?.header);
      if (restore === "before") cpSync(live, saved, { recursive: true });
      await forceCheckpoint(current);
      const expected = await current.pinnedStore.read();
      assert(expected);
      const afterTip = await current.manager.streams.getMessage(current.stream, { last_by_subj: current.subject });
      assert(afterTip?.header);
      if (restore === "after") cpSync(live, saved, { recursive: true });
      await broker.stopBroker();
      renameSync(live, join(broker.dir, "newer"));
      renameSync(saved, live);
      await broker.restartBroker();
      const connection = await openConnection(broker, account);
      try {
        const inspector = await (await jetstreamManager(connection.nc)).streams.getMessage(current.stream, { last_by_subj: current.subject });
        const wanted = restore === "before" ? beforeTip : afterTip;
        assert.deepEqual({ seq: inspector?.seq, id: inspector?.header?.get("Nats-Msg-Id"), body: inspector?.data },
          { seq: wanted.seq, id: wanted.header.get("Nats-Msg-Id"), body: wanted.data });
        if (restore === "before") {
          await assert.rejects(() => openChannelTagPolicyStore({ ...current.openOptions, ...connection }),
            /checkpoint cannot prove current history/);
        } else {
          const reopened = await openChannelTagPolicyStore({ ...current.openOptions, ...connection });
          assert.deepEqual(await reopened.read(), expected);
          await appendControl(reopened);
        }
      } finally { await connection.nc.close(); }
    } finally {
      if (f) await Promise.all([f.writer.nc.close(), f.inspector.nc.close()]);
      await broker.close();
      rmSync(broker.dir, { recursive: true, force: true });
    }
  }
}

async function lostCheckpointAck(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const readable of [true, false]) {
    const f = await fixture(broker, account, { maxRetainedMessages: 10 });
    try {
      assert(f.pinnedStore);
      for (let count = 0; count < 6; count++) await appendControl(f.pinnedStore);
      const nc = f.writer.nc, request = nc.request;
      let checkpoints = 0, infoFailed = false;
      nc.request = async function(subject, data, options) {
        const checkpoint = subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("checkpoint:");
        const reply = await request.call(this, subject, data, options);
        if (checkpoint) { checkpoints++; throw new Error("withheld checkpoint acknowledgement"); }
        if (!readable && checkpoints === 1 && !infoFailed && subject === `$JS.API.STREAM.INFO.${f.stream}`) {
          infoFailed = true;
          throw new Error("withheld checkpoint read");
        }
        return reply;
      };
      try {
        const result = await submitAs(f, readable ? "readable" : "unknown", operation(readable ? 90 : 91), revision);
        if (readable) assert.equal(result.kind, "registered");
        else assert.deepEqual(result, reply("unknown", "U"));
      } finally { nc.request = request; }
      assert.equal(checkpoints, 1);
      assert.equal(infoFailed, !readable);
      const history = await secondHistory(f);
      const first = await firstRetained(f);
      const state = (await f.manager.streams.info(f.stream)).state;
      assert.equal(first.kind, "checkpoint");
      assert.equal(state.last_seq, first.position + Number(readable));
      assert.equal(history.points.filter(point => point.seq === first.position).length, 1);
      const snapshot = history.snapshot;
      assert(snapshot);
      const key = JSON.stringify(["person", person.id, operation(readable ? 90 : 91)]);
      if (readable) assert(snapshot.head.registrations[key]);
      else assert.equal(snapshot.head.registrations[key], undefined);
    } finally { await f.close(); }
  }
  await checkpointRace(broker, account);
  await checkpointNeverSent(broker, account);
}

async function checkpointRace(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { maxRetainedMessages: 10 });
  try {
    assert(policyModule && f.pinnedStore);
    for (let count = 0; count < 5; count++) await appendControl(f.pinnedStore);
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const nc = f.writer.nc, request = nc.request;
    let raced = false, refusedId: string | undefined, nativeError: number | undefined;
    let competing: Awaited<ReturnType<ChannelTagEntryStore["read"]>>;
    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "checkpoint" && !competing) competing = await other.read(); };
    nc.request = async function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("checkpoint:") && !raced) {
        raced = true;
        refusedId = options.headers.get("Nats-Msg-Id") ?? undefined;
        assert(competing);
        assert.equal(await other.append(competing, { ...competing.head, fence: competing.head.fence + 1 }), "landed");
      }
      const reply = await request.call(this, subject, data, options);
      if (raced && subject === f.subject) nativeError ??= reply.json<{ error?: { err_code?: number } }>().error?.err_code;
      return reply;
    };
    let result: Awaited<ReturnType<typeof submitAs>>;
    try { result = await submitAs(f, "race", operation(150), revision); }
    finally { nc.request = request; f.placementAuthority.beforeAccept = undefined; }
    assert.equal(result.kind, "registered");
    assert([10070, 10071].includes(nativeError ?? 0));
    const history = await secondHistory(f);
    assert.equal(history.snapshot?.head.registrations[result.key]?.attempt, result.attempt);
    assert(competing);
    assert.equal(history.snapshot.head.fence, competing.head.fence + 1);
    for (const point of history.points) assert.notEqual(point.id, refusedId);
  } finally { await f.close(); }
}

async function checkpointNeverSent(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { maxRetainedMessages: 10 });
  try {
    assert(f.pinnedStore);
    for (let count = 0; count < 6; count++) await appendControl(f.pinnedStore);
    const before = (await f.manager.streams.info(f.stream)).state, nc = f.writer.nc, request = nc.request;
    const append = f.authority.store.append, answers: ChannelTagAppendResult[] = [];
    f.authority.store.append = async (snapshot, head) => {
      const answer = await append(snapshot, head);
      answers.push(answer);
      return answer;
    };
    let withheld = 0;
    nc.request = function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("checkpoint:") && withheld++ === 0) {
        throw new Error("withheld checkpoint request");
      }
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await submitAs(f, "never-sent", operation(151), revision), { kind: "silent" }); }
    finally { nc.request = request; f.authority.store.append = append; }
    assert.deepEqual(answers, ["unknown"]);
    assert.equal(withheld, 1);
    const after = (await f.manager.streams.info(f.stream)).state;
    assert.deepEqual({ first: after.first_seq, last: after.last_seq, messages: after.messages },
      { first: before.first_seq, last: before.last_seq, messages: before.messages });
    const time = f.placementAuthority.read();
    assert(time);
    f.placementAuthority.witness.certifyDrained(before.last_seq + 1, time.epoch);
    assert.equal(await appendControl(f.pinnedStore), before.last_seq + 2);
    assert.equal((await firstRetained(f)).kind, "checkpoint");
    assert.equal((await secondHistory(f)).snapshot?.head.fence, 7);
  } finally { await f.close(); }
}

async function checkpointSize(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const expectedRevision = previousRevision;
  const attempt = async (maxHeadBytes: number) => {
    const f = await fixture(broker, account, { maxHeadBytes, maxRetainedMessages: 12 });
    try {
      const before = (await f.manager.streams.info(f.stream)).state.last_seq;
      let publishes = 0;
      const nc = f.writer.nc, request = nc.request;
      nc.request = function(subject, data, options) {
        if (subject === f.subject) publishes++;
        return request.call(this, subject, data, options);
      };
      let result: Awaited<ReturnType<Fixture["call"]>>;
      try { result = await f.call(person, "submit", "size", operation(100), expectedRevision); }
      finally { nc.request = request; }
      return { result, publishes, before, after: (await f.manager.streams.info(f.stream)).state.last_seq };
    } finally { await f.close(); }
  };
  let low = 1024, high = 16_384;
  while (high - low > 1) {
    const middle = Math.floor((high + low) / 2);
    if ((await attempt(middle)).result.kind === "registered") high = middle; else low = middle;
  }
  const literalFixture = await fixture(broker, account, { maxHeadBytes: 16_384, maxRetainedMessages: 12 });
  try {
    const original = await literalFixture.register(person, expectedRevision, "team:eng", operation(100));
    const registered = await literalFixture.read(), entry = Object.entries(registered.head.registrations)[0];
    assert(entry && entry[1].attempt === original.attempt);
    const x = (length: number) => "x".repeat(length), largest = 9007199254740991;
    const id = `${literalFixture.openOptions.incarnation}:${x(36)}`;
    const mark = { kind: "prepare-save", epoch: largest, ref: x(36), terminalId: x(36), digest: x(64), position: largest, id } as const;
    assert(registered.head.now !== null);
    assert(registered.head.audit);
    const widest = { ...registered.head, fence: largest, horizon: largest, floor: registered.head.now, lastTime: registered.head.now,
      audit: { ...registered.head.audit, last: largest } };
    const body = JSON.stringify({ v: 1, before: { position: largest, id, digest: x(64), revision, floor: widest.floor },
      rows: [{ attempt: x(36), key: entry[0], epoch: largest, slots: 4, marker: mark,
        recovery: { ...mark, kind: "recovery" }, cleanup: true }], head: widest });
    const header = ["NATS/1.0", `Nats-Expected-Stream: ${literalFixture.stream}`, `Nats-Expected-Last-Subject-Sequence: ${largest}`,
      `Nats-Expected-Last-Msg-Id: ${id}`, `Nats-Msg-Id: ${id}`, `Cotal-Tag-Transition: checkpoint:${largest}`,
      "Nats-Rollup: sub", "", ""].join("\r\n");
    assert.equal(high, Buffer.byteLength(body) + 128 + 1024 + revision.length + Buffer.byteLength(header));
  } finally { await literalFixture.close(); }
  const below = await attempt(low);
  assert.deepEqual(below.result, reply("size", "V"));
  assert.equal(below.publishes, 0);
  assert.equal(below.after, below.before);
  const f = await fixture(broker, account, { maxHeadBytes: high, maxRetainedMessages: 12 });
  try {
    assert(policyModule && f.pinnedStore);
    const original = await f.register(person, expectedRevision, "team:eng", operation(100));
    await withholdAndDrain(f, "terminal", async () => { assert.equal((await decide(f, original, await pin(f))).kind, "unresolved"); });
    const marker = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
    assert.equal(marker?.header?.get(eventHeader)?.split(":", 1)[0], "prepare");
    f.loseOwner();
    const ticket = f.abandoned.at(-1);
    assert(ticket);
    await recoverChannelTagEntries(f.pinnedStore, ticket);
    const history = await secondHistory(f), allocation = history.rows.get(original.attempt);
    assert(allocation?.recovery);
    const recovery = await f.manager.streams.getMessage(f.stream, { seq: allocation.recovery.position });
    const terminal = await f.manager.streams.getMessage(f.stream, { seq: allocation.recovery.position + 1 });
    assert(marker?.header && recovery?.header && terminal?.header);
    assert.equal(recovery.header.get(eventHeader)?.split(":", 1)[0], "recovery");
    assert.equal(terminal.header.get(eventHeader)?.split(":", 1)[0], "terminal");
    const terminalHead = terminal.json();
    const bound = await openRequestLog({ ...f.openOptions, ...f.writer }), current = await readRequestLog(bound), snapshot = current.snapshot;
    assert(snapshot);
    assert.equal(await checkpointRequestLog(bound, current, { ...snapshot.head, fence: snapshot.head.fence + 1 },
      { kind: "control", epoch: bound.epoch }), "moved");
    const checkpoint = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
    assert(checkpoint?.header);
    assert.equal(checkpoint.header.get(eventHeader)?.split(":", 1)[0], "checkpoint");
    assert.equal(checkpoint.header?.get("Nats-Rollup"), "sub");
    const body = checkpoint.json<RequestCheckpoint>();
    const row = body.rows.find(current => current.attempt === original.attempt);
    assert(row?.marker && row.recovery);
    assert.deepEqual({ position: row.marker.position, id: row.marker.id, digest: row.marker.digest },
      { position: marker.seq, id: marker.header.get("Nats-Msg-Id"), digest: marker.header.get(eventHeader)?.split(":").at(-1) });
    assert.deepEqual({ position: row.recovery.position, id: row.recovery.id, digest: row.recovery.digest },
      { position: recovery.seq, id: recovery.header.get("Nats-Msg-Id"), digest: recovery.header.get(eventHeader)?.split(":").at(-1) });
    assert.deepEqual({ position: body.before.position, id: body.before.id },
      { position: terminal.seq, id: terminal.header.get("Nats-Msg-Id") });
    assert.deepEqual(body.head, terminalHead);
    const second = await secondHistory(f);
    assert.deepEqual(second.snapshot?.head, (await f.pinnedStore.read())?.head);
    assert.deepEqual([...second.rows], [...(await readRequestLog(await openRequestLog({ ...f.openOptions, ...f.writer }))).rows]);
  } finally { await f.close(); }
  await firstHeadSize(broker, account);
  await firstHeadRoom(broker, account);
  await firstHeadControls(broker, account);
  await controlDigit(broker, account, high);
}

async function firstHeadSize(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const base = await fixture(broker, account);
  try {
    const { exact, forms } = await measuredFirstUse(base, "s0"), maxBytes = forms.h + forms.k + 3 * forms.m;
    assert(maxBytes - 1 >= forms.g + 4 * forms.m);
    for (const delta of [-1, 0]) {
      const limits = { maxMessages: 12, maxBytes, maxMessageSize: exact + delta };
      const use = await firstUse(base, delta ? "s1" : "s2", limits);
      if (delta) {
        await assert.rejects(use.provision);
        assert.equal(use.authority.witness.snapshot().claimed, undefined);
        await assert.rejects(() => base.manager.streams.info(use.stream), /stream not found/i);
        await assert.rejects(() => base.manager.streams.info(use.auditStream), /stream not found/i);
      } else {
        try {
          const created = await use.provision();
          assert(policyModule);
          const store = await policyModule.openChannelTagPolicyStore({ ...use.options, created });
          await appendControl(store);
        } finally { await Promise.all([use.stream, use.auditStream].map(stream => base.manager.streams.delete(stream))); }
      }
    }
  } finally { await base.close(); }
}

async function firstHeadRoom(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const base = await fixture(broker, account), limits = { maxMessages: 12, maxBytes: 48 * 1024 * 1024, maxMessageSize: 8192 };
  try {
    const roomy = await firstUse(base, "r0", limits);
    try {
      await roomy.provision();
      const message = await base.manager.streams.getMessage(roomy.stream, { seq: 1 });
      assert(message);
      const forms = firstUseFormCharges(roomy, 8192, message), room = forms.g + 4 * forms.m;
      assert(room - 1 >= forms.h + forms.k + 3 * forms.m);
      for (const delta of [0, -1]) {
        const use = await firstUse(base, delta ? "r1" : "r2", { ...limits, maxBytes: room + delta });
        if (delta) {
          await assert.rejects(use.provision);
          assert.equal(use.authority.witness.snapshot().claimed, undefined);
          await assert.rejects(() => base.manager.streams.info(use.stream), /stream not found/i);
          await assert.rejects(() => base.manager.streams.info(use.auditStream), /stream not found/i);
        } else {
          try { assert(await use.provision()); }
          finally { await Promise.all([use.stream, use.auditStream].map(stream => base.manager.streams.delete(stream))); }
        }
      }
    } finally { await Promise.all([roomy.stream, roomy.auditStream].map(stream => base.manager.streams.delete(stream))); }
  } finally { await base.close(); }
}

function firstUseFormCharges(use: Awaited<ReturnType<typeof firstUse>>, maxMessageSize: number,
  genesis: { data: Uint8Array; header?: { toString(): string } },
) {
  const largest = 9007199254740991, x = (length: number) => "x".repeat(length);
  const subject = `$KV.cotal_tag_operations_${use.options.space}.entry.v1`, overhead = Buffer.byteLength(subject) + 34;
  const id = `${use.options.incarnation}:${x(36)}`, marker = `prepare-save:${largest}:${x(36)}:${x(36)}:${x(64)}`;
  const nextHeader = ["NATS/1.0", `Nats-Expected-Stream: ${use.stream}`, `Nats-Expected-Last-Subject-Sequence: ${largest}`,
    `Nats-Expected-Last-Msg-Id: ${id}`, `Nats-Msg-Id: ${id}`, `Cotal-Tag-Transition: ${marker}`, "", ""].join("\r\n");
  assert(use.head.now !== null);
  const widest = { ...use.head, fence: largest, horizon: largest, floor: use.head.now, lastTime: use.head.now,
    audit: { created: "0".repeat(30), last: largest, digest: x(64) } };
  const before = { position: largest, id, digest: x(64), revision, floor: widest.floor };
  const checkpoint = JSON.stringify({ v: 1, before, rows: [], head: widest });
  const checkpointHeader = ["NATS/1.0", `Nats-Expected-Stream: ${use.stream}`, `Nats-Expected-Last-Subject-Sequence: ${largest}`,
    `Nats-Expected-Last-Msg-Id: ${id}`, `Nats-Msg-Id: ${id}`, `Cotal-Tag-Transition: checkpoint:${largest}`,
    "Nats-Rollup: sub", "", ""].join("\r\n");
  const growth = 128;
  return { g: genesis.data.byteLength + Buffer.byteLength(genesis.header?.toString() ?? "") + overhead,
    h: Buffer.byteLength(JSON.stringify(widest)) + growth + Buffer.byteLength(nextHeader) + overhead,
    k: Buffer.byteLength(checkpoint) + growth + Buffer.byteLength(checkpointHeader) + overhead,
    m: maxMessageSize + overhead };
}

async function measuredFirstUse(base: Fixture, name: string) {
  const probe = await firstUse(base, name, { maxMessages: 64, maxBytes: 48 * 1024 * 1024, maxMessageSize: 512 * 1024 });
  await probe.provision();
  try {
    const genesis = await base.manager.streams.getMessage(probe.stream, { seq: 1 });
    assert(genesis);
    const overhead = Buffer.byteLength(`$KV.cotal_tag_operations_${probe.options.space}.entry.v1`) + 34;
    const exact = firstUseFormCharges(probe, 512 * 1024, genesis).k - overhead;
    assert(exact > 0);
    const forms = firstUseFormCharges(probe, exact, genesis);
    assert.equal(forms.m, forms.k);
    return { exact, forms };
  } finally { await Promise.all([probe.stream, probe.auditStream].map(stream => base.manager.streams.delete(stream))); }
}

async function firstHeadControls(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const base = await fixture(broker, account);
  try {
    const { exact, forms } = await measuredFirstUse(base, "c0"), bytes = forms.h + forms.k + 3 * forms.m;
    assert(bytes - 1 >= forms.g + 4 * forms.m, "the first message still has its room one byte below");
    for (const delta of [-1, 0]) {
      const use = await firstUse(base, delta ? "c1" : "c2", { maxMessages: 12, maxBytes: bytes + delta, maxMessageSize: exact });
      let made = false;
      try {
        if (delta) {
          await assert.rejects(use.provision);
          assert.equal(use.authority.witness.snapshot().claimed, undefined);
          await assert.rejects(() => base.manager.streams.info(use.stream), /stream not found/i);
          await assert.rejects(() => base.manager.streams.info(use.auditStream), /stream not found/i);
          continue;
        }
        const useCreated = await use.provision();
        made = true;
        assert(policyModule);
        const second = await policyModule.openChannelTagPolicyStore({ ...use.options, ...base.inspector, created: useCreated });
        const checkpoints = new Set<number>();
        let controls = 0;
        while (checkpoints.size < 2) {
          assert(controls++ < 9);
          await appendControl(second);
          const { first_seq } = (await base.manager.streams.info(use.stream)).state;
          const message = await base.manager.streams.getMessage(use.stream, { seq: first_seq });
          if (message?.header?.get(eventHeader)?.startsWith("checkpoint:")) checkpoints.add(first_seq);
        }
        assert.equal((await second.read())?.head.fence, use.head.fence + controls);
      } finally { if (made) await Promise.all([use.stream, use.auditStream].map(stream => base.manager.streams.delete(stream))); }
    }
  } finally { await base.close(); }
}

async function controlDigit(broker: HostedAuthFixture, account: HostedAuthAccount, high: number) {
  const step = async (store: ChannelTagEntryStore) => {
    const snapshot = await store.read();
    assert(snapshot);
    return store.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1 });
  };
  const advance = async (store: ChannelTagEntryStore, roomy: boolean) => {
    if (roomy) for (let count = 0; count < 10; count++) assert.equal(await step(store), "landed");
    else for (let count = 0; count < 12; count++) await appendControl(store);
  };
  const base = await fixture(broker, account);
  try {
    assert(policyModule);
    const { exact } = await measuredFirstUse(base, "d0");
    // Before a control's numbers were measured at their longest, the limit was 34 bytes lower: fence 15, horizon 13, floor 3 twice.
    const old = await firstUse(base, "d1", { maxMessages: 64, maxBytes: 48 * 1024 * 1024, maxMessageSize: exact - 34 });
    await assert.rejects(old.provision);
    assert.equal(old.authority.witness.snapshot().claimed, undefined);
    await assert.rejects(() => base.manager.streams.info(old.stream), /stream not found/i);
    await assert.rejects(() => base.manager.streams.info(old.auditStream), /stream not found/i);
    for (const roomy of [true, false]) {
      const use = await firstUse(base, roomy ? "d2" : "d3", { maxMessages: roomy ? 64 : 12,
        maxBytes: 48 * 1024 * 1024, maxMessageSize: exact });
      const created = await use.provision();
      try {
        const writer = await policyModule.openChannelTagPolicyStore({ ...use.options, created });
        const second = await policyModule.openChannelTagPolicyStore({ ...use.options, ...base.inspector, created });
        await advance(writer, roomy);
        assert.equal((await second.read())?.head.fence, roomy ? 10 : 12);
        assert.equal((await firstRetained({ ...base, stream: use.stream } as Fixture)).kind, roomy ? "genesis" : "checkpoint");
      } finally { await Promise.all([use.stream, use.auditStream].map(stream => base.manager.streams.delete(stream))); }
    }
  } finally { await base.close(); }
  for (const roomy of [true, false]) {
    const f = await fixture(broker, account, { maxHeadBytes: high, maxRetainedMessages: roomy ? 64 : 14 });
    try {
      assert(f.pinnedStore);
      await f.register(person, previousRevision, "team:eng", operation(roomy ? 220 : 221));
      await advance(f.pinnedStore, roomy);
      assert.equal((await secondHistory(f)).snapshot?.head.fence, roomy ? 10 : 12);
      assert.equal((await firstRetained(f)).kind, roomy ? "genesis" : "checkpoint");
    } finally { await f.close(); }
  }
}

export function checkpointCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["a compact log admits more completed work than its retained limit", () => continuingLog(broker, account)],
    ["a checkpoint preserves the head and becomes the first retained record", () => oneCheckpoint(broker, account)],
    ["a save is stored before and after a checkpoint, and its result and owner stay proved", () => savedResult(broker, account)],
    ["missing removal and retained accounting keep the next checkpoint bounded", async () => {
      await retainedAccounting(broker, account);
      await oneMissedRemoval(broker, account);
    }],
    ["registration room keeps promised, control and checkpoint berths", async () => {
      await roomBound(broker, account);
      await promisedEntries(broker, account);
      await secondRegistrationBytes(broker, account);
    }],
    ["the checkpoint carries the exact closed body, and a changed body, room or total is refused", async () => {
      await exactCheckpoint(broker, account);
      await refusedCheckpointForms(broker, account);
      await refusedInfoTotals(broker, account);
    }],
    ["an open marker keeps its next position while its result can still arrive", () => openMarkerBlocksCheckpoint(broker, account)],
  ] as const;
}

async function secondRegistrationBytes(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const limits = { capacity: 8, maxHeadBytes: 16_384, maxRetainedMessages: 64 };
  let first = 0, second = 0;
  const { f: measured } = await effectFixture(broker, account, neutralSave, limits);
  try {
    const charge = async (query: { seq: number } | { last_by_subj: string }) => {
      const message = await measured.manager.streams.getMessage(measured.stream, query);
      assert(message);
      return storedCharge(measured, message);
    };
    await finishSave(measured, 170);
    const genesis = await charge({ seq: 1 }), registration = await charge({ seq: 2 });
    const bound = await openRequestLog({ ...measured.openOptions, ...measured.writer }), history = await readRequestLog(bound), snapshot = history.snapshot;
    assert(snapshot);
    assert.equal(await checkpointRequestLog(bound, history, { ...snapshot.head, fence: snapshot.head.fence + 1 },
      { kind: "control", epoch: bound.epoch }), "moved");
    const checkpoint = await charge({ last_by_subj: measured.subject });
    assert.equal((await submitAs(measured, "measure", operation(171), "7")).kind, "registered");
    const next = await charge({ last_by_subj: measured.subject }), places = 8 * (16_384 + Buffer.byteLength(measured.subject) + 34);
    first = genesis + registration + places;
    second = checkpoint + next + places;
    assert(first < second - 1);
  } finally { await measured.close(); }
  for (const maxRetainedBytes of [first, second - 1, second]) {
    const { f } = await effectFixture(broker, account, neutralSave, { ...limits, maxRetainedBytes });
    try {
      assert(policyModule);
      await finishSave(f, 170);
      if (maxRetainedBytes === second) {
        assert.equal((await submitAs(f, "fits", operation(171), "7")).kind, "registered");
        assert.equal((await firstRetained(f)).kind, "checkpoint");
        continue;
      }
      const refused = async (name: string, id: string) => {
        const rows = [...(await secondHistory(f)).rows], sent = countLogPublishes(f);
        try { assert.deepEqual(await submitAs(f, name, id, "7"), reply(name, "V")); }
        finally { sent.restore(); }
        assert.equal(sent.count(), 0);
        assert.deepEqual([...(await secondHistory(f)).rows], rows);
      };
      await refused("no-room", operation(171));
      const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
      const fence = (await other.read())?.head.fence, checkpoints = new Set<number>();
      assert(fence !== undefined);
      let controls = 0;
      while (checkpoints.size < 2) {
        assert(controls++ < 64);
        await appendControl(other);
        const oldest = await firstRetained(f);
        if (oldest.kind === "checkpoint") checkpoints.add(oldest.position);
      }
      assert.equal((await other.read())?.head.fence, fence + controls);
      await refused("still-no-room", operation(172));
    } finally { await f.close(); }
  }
}

type SavedDigitResult = {
  kind: string;
  reason?: string;
  saves: number;
  revision?: string;
  assignments: number;
  head: FixtureHead;
};

async function savedDigitRun(broker: HostedAuthFixture, account: HostedAuthAccount, maxHeadBytes: number,
  tag: string, rules: typeof neutralSave.rules, goOn: boolean,
): Promise<SavedDigitResult> {
  const { f } = await effectFixture(broker, account, { ...neutralSave, rules }, { maxHeadBytes, maxRetainedMessages: 14 });
  try {
    assert(policyModule);
    await f.editPolicy({ revision: "9" });
    const original = await f.register(person, "9", tag, operation(230));
    const connections = [f.writer.nc, f.inspector.nc], requests = connections.map(connection => connection.request);
    let saves = 0;
    connections.forEach((connection, index) => {
      const request = requests[index];
      assert(request);
      connection.request = function(subject, data, options) {
        if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("save:")) saves++;
        return request.call(this, subject, data, options);
      };
    });
    let decision: Awaited<ReturnType<typeof decide>>;
    try { decision = await decide(f, original, await pin(f)); }
    finally { connections.forEach((connection, index) => { connection.request = requests[index]!; }); }
    const after = await f.read(), head = after.head, policy = head.policy as { revision?: string; assignments?: unknown[] };
    const terminal = head.registrations[original.key]?.terminal;
    assert(terminal);
    if (goOn) await savedDigitContinues(f, original.key, policy.revision, terminal);
    return { kind: decision.kind, reason: "reason" in decision ? decision.reason : undefined, saves,
      revision: policy.revision, assignments: policy.assignments?.length ?? 0, head };
  } finally { await f.close(); }
}

async function savedDigitContinues(f: Fixture, key: string, revision: string | undefined,
  terminal: NonNullable<FixtureHead["registrations"][string]["terminal"]>,
) {
  assert(policyModule);
  const second = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
  const checkpoints = new Set<number>();
  let controls = 0;
  while (checkpoints.size < 2) {
    assert(controls++ < 64);
    await appendControl(second);
    const first = await firstRetained(f);
    if (first.kind === "checkpoint") checkpoints.add(first.position);
  }
  const final = await second.read();
  assert(final);
  assert(final.head.fence > 9);
  assert.equal(((final.head as FixtureHead).policy as { revision?: string }).revision, revision);
  assert.deepEqual(final.head.registrations[key]?.terminal, terminal);
}

function savedDigitLimit(head: FixtureHead, stream: string) {
  assert(head.now !== null);
  assert(head.audit);
  const largest = 9007199254740991, x = (length: number) => "x".repeat(length);
  const registrations = Object.entries(head.registrations);
  assert.equal(registrations.length, 1);
  assert.equal(registrations.filter(([, row]) => row.terminal === undefined && row.stop === undefined).length, 0);
  const widest = { ...head, fence: largest, horizon: largest, floor: head.now, lastTime: head.now,
    audit: { ...head.audit, last: largest } };
  const id = `${head.incarnation}:${x(36)}`, key = registrations[0]![0];
  const marker = { kind: "prepare-save", epoch: largest, ref: x(36), terminalId: x(36), digest: x(64), position: largest, id } as const;
  const body = JSON.stringify({ v: 1, before: { position: largest, id, digest: x(64), revision: "10", floor: widest.floor },
    rows: [{ attempt: x(36), key, epoch: largest, slots: 0, marker,
      recovery: { ...marker, kind: "recovery" }, cleanup: true }], head: widest });
  const header = ["NATS/1.0", `Nats-Expected-Stream: ${stream}`, `Nats-Expected-Last-Subject-Sequence: ${largest}`,
    `Nats-Expected-Last-Msg-Id: ${id}`, `Nats-Msg-Id: ${id}`, `Cotal-Tag-Transition: checkpoint:${largest}`,
    "Nats-Rollup: sub", "", ""].join("\r\n");
  return Buffer.byteLength(body) + 128 + Buffer.byteLength(header);
}

async function savedDigit(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const tag = `${"a".repeat(64)}:${"b".repeat(64)}`;
  const rules: typeof neutralSave.rules = [{ id: "01", record: neutralSave.rules[0].record.replace("team:eng", tag) }];
  const roomy = await savedDigitRun(broker, account, 512 * 1024, tag, rules, false);
  assert.deepEqual({ kind: roomy.kind, saves: roomy.saves, revision: roomy.revision }, { kind: "stored", saves: 1, revision: "10" });
  const limit = savedDigitLimit(roomy.head, `KV_cotal_tag_operations_${account.space}`);
  const exact = await savedDigitRun(broker, account, limit, tag, rules, true);
  assert.deepEqual({ kind: exact.kind, saves: exact.saves, revision: exact.revision }, { kind: "stored", saves: 1, revision: "10" });
  const under = await savedDigitRun(broker, account, limit - 1, tag, rules, true);
  assert.deepEqual({ kind: under.kind, reason: under.reason, saves: under.saves, revision: under.revision, assignments: under.assignments },
    { kind: "stopped", reason: "K", saves: 0, revision: "9", assignments: 0 });
}

export function laterCheckpointCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["restored files before a checkpoint refuse and files after it continue", () => restoredCheckpoint()],
    ["a lost checkpoint acknowledgement is moved only when the read proves it", () => lostCheckpointAck(broker, account)],
    ["a registration at the exact size limit gets its checkpoint, and one byte less sends nothing", () => checkpointSize(broker, account)],
    ["a save at the exact size limit is stored with a longer revision, one byte less refuses the save, and the log goes on after both",
      () => savedDigit(broker, account)],
  ] as const;
}
