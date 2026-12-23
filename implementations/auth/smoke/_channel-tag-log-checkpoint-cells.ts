import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pinnedChannelTagAuthority } from "../src/channel-tag-policy.js";
import { recoverChannelTagEntries, type ChannelTagEntryStore } from "../src/channel-tag-store.js";
import { encodeCheckpoint, encodeLogEvent, logDigest, transitionHeader, type RequestCheckpoint } from "../src/channel-tag-log-records.js";
import { tagPolicyRevision } from "../src/channel-tag-terminal.js";
import { tagAppendHeaders } from "../src/tag-store-broker.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import { decide, fixture, operationId, person, pin, policyModule, reply, type Fixture } from "./_channel-tag-decision-fixture.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { eventHeader } from "./_channel-tag-saved-request.js";

async function appendControl(store: ChannelTagEntryStore) {
  for (;;) {
    const snapshot = await store.read();
    assert(snapshot);
    const result = await store.append(snapshot, { ...snapshot.head, fence: snapshot.head.fence + 1 });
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

async function continuingLog(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const run = async (maxRetainedMessages: number) => {
    const f = await fixture(broker, account, { maxRetainedMessages });
    try {
      assert(f.pinnedStore);
      let position = 1;
      for (let count = 0; count < 14; count++) {
        const next = await appendControl(f.pinnedStore);
        assert(next > position);
        position = next;
        assert((await f.manager.streams.info(f.stream)).state.messages <= maxRetainedMessages);
      }
      const snapshot = await f.pinnedStore.read();
      assert(snapshot);
      return snapshot;
    } finally { await f.close(); }
  };
  const compact = await run(5), control = await run(64);
  assert.deepEqual(compact.head, control.head);
  assert(compact.revision > 5);
}

async function oneCheckpoint(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { maxRetainedMessages: 5 });
  try {
    assert(policyModule && f.pinnedStore);
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    const before = await f.pinnedStore.read();
    assert(before);
    assert.equal(await f.pinnedStore.append(before, { ...before.head, fence: before.head.fence + 1 }), "moved");
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    assert.deepEqual(await other.read(), { ...before, revision: before.revision + 1 });
    const retained = await kinds(f);
    assert.equal(retained.state.first_seq, before.revision + 1);
    assert.deepEqual(retained.result, ["checkpoint"]);
  } finally { await f.close(); }
}

async function savedResult(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 9 });
  try {
    assert(policyModule && f.pinnedStore);
    const original = await f.register(person, "7");
    const basis = await pin(f);
    assert(basis);
    assert.equal((await decide(f, original, basis)).kind, "stored");
    const ticket = { key: original.key, attempt: original.attempt, basis: 1 };
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    assert.equal(await pinnedChannelTagAuthority(basis)?.inspectSaveAttempt?.(ticket), "stored");
    const snapshot = await f.pinnedStore.read();
    assert(snapshot);
    assert.equal(f.pinnedStore.ownsTerminal?.(snapshot, original.attempt), true);
    const second = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const secondSnapshot = await second.read();
    assert(secondSnapshot);
    assert.equal(second.ownsTerminal?.(secondSnapshot, original.attempt), false, "another binding does not own the compacted marker");
  } finally { await f.close(); }

  const excluded = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: 10 });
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

  for (const compact of [false, true]) {
    const recovered = await effectFixture(broker, account, neutralSave, { maxRetainedMessages: compact ? 12 : 64 });
    try {
      const { f: stopped } = recovered;
      assert(stopped.pinnedStore);
      const original = await stopped.register(person, "7"), basis = await pin(stopped);
      stopped.loseOwner();
      assert.equal((await decide(stopped, original, basis)).kind, "unresolved");
      const time = stopped.placementAuthority.read(), ticket = stopped.abandoned[0];
      assert(time && ticket);
      stopped.placementAuthority.witness.certifyDrained((await stopped.read()).position + 1, time.epoch);
      assert.equal(await recoverChannelTagEntries(stopped.pinnedStore, ticket), "owed");
      if (compact) for (let count = 0; count < 4; count++) await appendControl(stopped.pinnedStore);
      const snapshot = await stopped.pinnedStore.read();
      assert(snapshot);
      assert.notEqual(snapshot.head.registrations[original.key]?.terminal?.kind, "stored");
      assert.equal(stopped.pinnedStore.ownsTerminal?.(snapshot, original.attempt), false);
    } finally { await recovered.f.close(); }
  }
}

async function retainedAccounting(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { maxRetainedMessages: 5 });
  try {
    assert(f.pinnedStore);
    for (let count = 0; count < 5; count++) await appendControl(f.pinnedStore);
    const { state, result } = await kinds(f);
    assert(state.first_seq > 1);
    assert(state.messages <= 5);
    assert(result.includes("checkpoint"));
    assert.equal((await f.pinnedStore.read())?.head.fence, 5);
  } finally { await f.close(); }
}

async function roomBound(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, maxRetainedMessages: 9 });
  try {
    const original = await f.register();
    const before = await f.read();
    assert.equal(before.position, 2);
    assert.deepEqual(await f.call(person, "submit", "full", operationId.replace(/1$/, "2")), reply("full", "V"));
    assert.deepEqual(await f.read(), before);
    assert.equal(before.head.registrations[original.key]?.attempt, original.attempt);
  } finally { await f.close(); }
}

async function oneMissedRemoval(broker: HostedAuthFixture, account: HostedAuthAccount) {
  // STAND-IN: the retained-old-entry branch cannot be reached on a live broker after an acknowledged rollup.
  // These two bounds exercise the same admission arithmetic after the real broker removes the prefix.
  for (const limit of [{ maxRetainedMessages: 6 }, { maxRetainedBytes: 38_000 }]) {
    const f = await fixture(broker, account, { maxHeadBytes: 8192, ...limit });
    try {
      assert(f.pinnedStore);
      await appendControl(f.pinnedStore);
      await appendControl(f.pinnedStore);
      await appendControl(f.pinnedStore);
      const before = await f.pinnedStore.read();
      assert(before);
      assert.equal(await f.pinnedStore.append(before, { ...before.head, fence: before.head.fence + 1 }), "moved");
      assert.equal(await appendControl(f.pinnedStore), before.revision + 2, "the next control lands after the checkpoint removal");
      assert((await kinds(f)).state.messages <= ("maxRetainedMessages" in limit ? limit.maxRetainedMessages : 6));
    } finally { await f.close(); }
  }
}

async function exactCheckpoint(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { maxRetainedMessages: 5 });
  try {
    assert(f.pinnedStore);
    await appendControl(f.pinnedStore);
    await appendControl(f.pinnedStore);
    const before = await f.pinnedStore.read();
    assert(before);
    assert.equal(await f.pinnedStore.append(before, { ...before.head, fence: before.head.fence + 1 }), "moved");
    const message = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
    assert(message?.header);
    assert.equal(message.header.get("Nats-Rollup"), "sub");
    assert.deepEqual(message.json(), { v: 1, before: { position: before.revision,
      id: message.json<{ before: { id: string } }>().before.id,
      digest: message.json<{ before: { digest: string } }>().before.digest,
      revision: "9007199254740993", floor: before.head.floor }, rows: [], head: before.head });
  } finally { await f.close(); }
}

async function publishCheckpointVariant(f: Fixture, edit: (checkpoint: RequestCheckpoint, rollup: () => void) => RequestCheckpoint) {
  const previous = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
  assert(previous?.header);
  const snapshot = await f.pinnedStore?.read();
  assert(snapshot);
  const previousId = previous.header.get("Nats-Msg-Id"), id = `${f.openOptions.incarnation}:${randomUUID()}`;
  assert(previousId);
  let includeRollup = true;
  const base: RequestCheckpoint = { v: 1, before: { position: previous.seq, id: previousId,
    digest: logDigest("fixture-before"), revision: tagPolicyRevision((snapshot.head as { policy?: unknown }).policy), floor: snapshot.head.floor },
    rows: [], head: snapshot.head };
  const checkpoint = edit(base, () => { includeRollup = false; });
  const body = encodeCheckpoint(checkpoint), header = tagAppendHeaders(f.stream, id, previous.seq, previousId);
  header.set(transitionHeader, encodeLogEvent({ kind: "checkpoint", epoch: f.placementAuthority.read()?.epoch ?? 1 }));
  if (includeRollup) header.set("Nats-Rollup", "sub");
  f.placementAuthority.witness.noteExternal(id, previous.seq + 1, body);
  await f.js.publish(f.subject, body, { headers: header, retries: 1 });
}

async function refusedCheckpointForms(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const variants = [
    (checkpoint: RequestCheckpoint) => ({ ...checkpoint, head: { ...checkpoint.head, fence: checkpoint.head.fence + 1 } }),
    (checkpoint: RequestCheckpoint) => ({ ...checkpoint, rows: checkpoint.rows.slice(1) }),
    (checkpoint: RequestCheckpoint) => ({ ...checkpoint, rows: [{ attempt: randomUUID(), key: "missing", epoch: 1, slots: 5 }] }),
    (checkpoint: RequestCheckpoint) => ({ ...checkpoint, before: { ...checkpoint.before, digest: "0".repeat(64) } }),
    (checkpoint: RequestCheckpoint, rollup: () => void) => { rollup(); return checkpoint; },
    (checkpoint: RequestCheckpoint) => Object.assign(checkpoint, { extra: true }),
  ] satisfies readonly ((checkpoint: RequestCheckpoint, rollup: () => void) => RequestCheckpoint)[];
  for (const variant of variants) {
    const f = await fixture(broker, account, { maxRetainedMessages: 8 });
    try {
      assert(policyModule && f.pinnedStore);
      await publishCheckpointVariant(f, variant);
      const second = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
      await assert.rejects(() => second.read(), /invalid retained history transition/);
    } finally { await f.close(); }
  }
  const purged = await fixture(broker, account, { maxRetainedMessages: 8 });
  try {
    assert(policyModule && purged.pinnedStore);
    await appendControl(purged.pinnedStore);
    await appendControl(purged.pinnedStore);
    await purged.manager.streams.purge(purged.stream, { seq: 3 });
    const second = await policyModule.openChannelTagPolicyStore({ ...purged.openOptions, ...purged.inspector });
    await assert.rejects(() => second.read(), /incomplete retained history|invalid retained history/);
  } finally { await purged.close(); }
}

async function openMarkerBlocksCheckpoint(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave, { capacity: 8, maxRetainedMessages: 12 });
  try {
    const original = await f.register(person, "7"), basis = await pin(f);
    const nc = f.writer.nc, request = nc.request;
    nc.request = function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("save:")) throw new Error("withheld terminal");
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { nc.request = request; }
    const before = await f.read();
    assert.deepEqual(await f.call(person, "submit", "blocked", operationId.replace(/1$/, "2"), "7"), reply("blocked", "V"));
    assert.deepEqual(await f.read(), before);
    assert.equal((await kinds(f)).result.at(-1), "prepare-save");
  } finally { await f.close(); }
}

export function checkpointCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["a compact log admits more completed work than its retained limit", () => continuingLog(broker, account)],
    ["a checkpoint preserves the head and becomes the first retained record", () => oneCheckpoint(broker, account)],
    ["a stored result and its owner remain proved across a checkpoint", () => savedResult(broker, account)],
    ["missing removal and retained accounting keep the next checkpoint bounded", async () => {
      await retainedAccounting(broker, account);
      await oneMissedRemoval(broker, account);
    }],
    ["registration room keeps promised, control and checkpoint berths", () => roomBound(broker, account)],
    ["the checkpoint carries the exact closed body and rejects each changed form", async () => {
      await exactCheckpoint(broker, account);
      await refusedCheckpointForms(broker, account);
    }],
    ["an open Save marker prevents checkpointing for another registration", () => openMarkerBlocksCheckpoint(broker, account)],
  ] as const;
}
