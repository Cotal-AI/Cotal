import assert from "node:assert/strict";
import { pinnedChannelTagAuthority } from "../src/channel-tag-policy.js";
import type { ChannelTagEntryStore } from "../src/channel-tag-store.js";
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
  } finally { await f.close(); }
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
    ["retained accounting follows the broker after checkpoint removal", () => retainedAccounting(broker, account)],
    ["registration room keeps promised, control and checkpoint berths", () => roomBound(broker, account)],
    ["the checkpoint carries the exact closed body and rollup header", () => exactCheckpoint(broker, account)],
    ["an open Save marker prevents checkpointing for another registration", () => openMarkerBlocksCheckpoint(broker, account)],
  ] as const;
}
