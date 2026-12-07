import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createSuite } from "@cotal-ai/smoke-kit";
import { jetstreamManager } from "@nats-io/jetstream";
import { continueOriginalChannelTagEntry, enterChannelTagWrite } from "../src/channel-tag-entry.js";
import { pinnedChannelTagAuthority } from "../src/channel-tag-policy.js";
import type { RegistrationSnapshot } from "../src/channel-tag-store.js";
import { decide, fixture, memberKey, openConnection, operationId, person, pin, policyModule, reply, revision, type Fixture } from "./_channel-tag-decision-fixture.js";
import { assignment, child, effectFixture } from "./channel-tag-decision-effects.js";
import { startHostedAuthFixture, type HostedAuthAccount, type HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { recoverChannelTagEntries } from "../src/channel-tag-store.js";
import { RequestFixtureAuthority } from "./_channel-tag-log-proof.js";
import { neutralSave, runSaveProcess, type SaveProcessInput } from "./_channel-tag-save-process.js";
import { savedEffectCells } from "./_channel-tag-saved-effects.js";

const previousRevision = "9007199254740992";
const nextRevision = "9007199254740994";
const eventHeader = "Cotal-Tag-Transition";

const submit = (f: Fixture, transportId: string, operation = operationId) => enterChannelTagWrite(f.authority, {
  requester: person, transportId, raw: new TextEncoder().encode(JSON.stringify({ form: "submit", operationId: operation,
    channel: "build", tag: "team:eng", expectedRevision: revision })),
});

async function retained(f: Fixture, from: number) {
  const { state } = await f.manager.streams.info(f.stream);
  assert.equal(state.first_seq, 1);
  assert.equal(state.messages, state.last_seq);
  const messages = [];
  let bytes = 0;
  let previousId: string | undefined;
  for (let seq = 1; seq <= state.last_seq; seq++) {
    const message = await f.manager.streams.getMessage(f.stream, { seq });
    assert(message && message.header);
    assert.equal(message.seq, seq);
    assert.equal(message.subject, f.subject);
    assert.equal(message.header.get("Nats-Expected-Stream"), f.stream);
    assert.equal(message.header.get("Nats-Expected-Last-Subject-Sequence"), String(seq - 1));
    if (seq > 1) assert.equal(message.header.get("Nats-Expected-Last-Msg-Id"), previousId);
    previousId = message.header.get("Nats-Msg-Id");
    assert(previousId);
    bytes += message.data.byteLength + Buffer.byteLength(message.header.toString()) + Buffer.byteLength(f.subject) + 34;
    if (seq >= from) messages.push(message);
  }
  assert.equal(bytes, state.bytes);
  return messages;
}

async function regOnly(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    const before = await f.read();
    const original = await f.register();
    const after = await f.read();
    assert.deepEqual(original, { kind: "registered", key: JSON.stringify(["person", person.id, operationId]),
      attempt: original.attempt, writer: { ...person, interval: "interval-1" }, requester: person, transportId: "first-transport" });
    assert.deepEqual(after, { position: before.position + 1, head: { ...before.head, registrations: { [original.key]: {
      v: 1, operationId, writer: original.writer, input: ["add-channel-tag", "build", "team:eng", revision],
      ceiling: "cap-1", selectedAt: 1000, attempt: original.attempt, owner: f.authority.owner, fence: before.head.fence,
    } } } });
    const [reg] = await retained(f, after.position);
    assert.equal(reg?.header?.get(eventHeader)?.split(":", 1)[0], "registration");
    assert.equal(reg?.header?.get(eventHeader)?.split(":").at(-1), original.attempt);
    assert.deepEqual(await f.call(person, "submit", "repeated"), reply("repeated", "U"));
    assert.deepEqual(await f.read(), after);
    const snapshot = await f.authority.store.read();
    assert(snapshot);
    const row = after.head.registrations[original.key]!;
    const anotherId = operationId.replace(/1$/, "2");
    const another = JSON.stringify(["person", person.id, anotherId]);
    const terminal = { kind: "stop", phase: "projected", reason: "S", revision, ceiling: "cap-2", at: before.head.now!,
      predecessor: snapshot.revision } as const;
    await assert.rejects(() => f.authority.store.append(snapshot, { ...snapshot.head, registrations: { ...snapshot.head.registrations,
      [another]: { ...row, operationId: anotherId, terminal },
    } }), /ChannelTagTransitionUnproved/);
    assert.deepEqual(await f.read(), after);
    assert.deepEqual((await f.manager.streams.list().next()).map(info => info.config.name), [f.stream]);
  } finally { await f.close(); }
}

async function terminalSelection(broker: HostedAuthFixture, account: HostedAuthAccount, stale: boolean) {
  const given = stale ? previousRevision : revision;
  const f = await fixture(broker, account, { capacity: 1, policy: {
    assignments: [assignment({ kind: "channel", id: "build" }, "team:eng", person)],
  } });
  const app = (transport: string) => stale ? reply(transport, "S") : { kind: "reply", reply: { v: 1, id: transport, ok: true,
    data: { mutation: "unchanged", enforcement: "not-required", replacement: "not-required" } } };
  try {
    const original = await f.register(person, given);
    const before = await f.read();
    const terminal = { phase: "projected", predecessor: before.position + 1, at: before.head.now,
      revision, ceiling: "cap-2", ...(stale ? { kind: "stop", reason: "S" } : { kind: "unchanged" }) };
    assert.deepEqual(await decide(f, original, await pin(f)), { ...(stale ? { kind: "stopped", reason: "S" } : { kind: "unchanged" }),
      terminal, application: app(original.transportId) });
    const decided = { position: before.position + 2, head: { ...before.head, registrations: {
      [original.key]: { ...before.head.registrations[original.key], terminal },
    } } };
    assert.deepEqual(await f.read(), decided);
    const [marker, selected] = await retained(f, before.position + 1);
    assert(marker && selected);
    const digest = createHash("sha256").update(selected.data).digest("hex");
    assert.deepEqual(marker.json(), before.head, "preparation keeps the exact immutable registration");
    assert.equal(marker.header?.get(eventHeader)?.split(":").at(-1), digest);
    assert.equal(selected.header?.get(eventHeader)?.split(":", 1)[0], "terminal");
    assert.equal(marker.header?.get(eventHeader)?.split(":").at(-2), selected.header?.get("Nats-Msg-Id")?.split(":").at(-1));
    assert.deepEqual(await f.call(person, "submit", "full", operationId.replace(/1$/, "2"), given), reply("full", "V"));
    assert.deepEqual(await f.read(), decided);
    await f.editPolicy({ assignments: [], revision: nextRevision });
    const edited = await f.read();
    assert(policyModule);
    const reopened = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const originalStore = f.authority.store;
    f.authority.store = reopened;
    try { assert.deepEqual(await f.call(person, "observe", "original-result", operationId, given), app("original-result")); }
    finally { f.authority.store = originalStore; }
    assert.deepEqual(await f.read(), edited);
  } finally { await f.close(); }
}

async function boundedAbort(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { capacity: 1 });
  try {
    const original = await f.register();
    const before = await f.read();
    f.loseOwner();
    assert.deepEqual(await decide(f, original, await pin(f)), { kind: "unresolved", application: reply(original.transportId, "U") });
    assert.deepEqual(await f.read(), before);
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "reconciled");
    const [fence, terminal, cleanup] = await retained(f, before.position + 1);
    assert.deepEqual([fence, terminal, cleanup].map(message => message?.header?.get(eventHeader)?.split(":", 1)[0]),
      ["recovery", "terminal", "cleanup"]);
    const after = { position: before.position + 3, head: { ...before.head, fence: before.head.fence + 1, registrations: {
      [original.key]: { ...before.head.registrations[original.key], terminal: { kind: "stop", phase: "before-target", reason: "A",
        at: before.head.now, predecessor: before.position + 1, revision } },
    } } };
    assert.deepEqual(await f.read(), after);
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "reconciled");
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
  const expired = await fixture(broker, account);
  try {
    await expired.register();
    await expired.editFixtureHead(head => ({ ...head, now: 1100, lastTime: 1100, floor: 1001 }));
    const closed = await expired.read();
    assert.equal(await recoverChannelTagEntries(expired.authority.store, { owner: expired.authority.owner }), "owed");
    assert.deepEqual(await expired.call(person, "observe", "expired"), reply("expired", "T"));
    assert.deepEqual(await expired.read(), closed);
  } finally { await expired.close(); }
}

async function afterMarkerAuthority(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const kind of ["grant", "expiry", "marker-ack"] as const) {
    const f = await fixture(broker, account);
    try {
      const original = await f.register(person, previousRevision);
      const before = await f.read();
      const basis = await pin(f);
      const nc = f.writer.nc, request = nc.request;
      let normalTerminalSends = 0;
      f.placementAuthority.beforeAccept = async cut => {
        if (cut.kind !== "terminal") return;
        if (kind === "grant") f.placementAuthority.terminalAllowed = false;
        if (kind === "expiry") f.placementAuthority.setTime(1100);
      };
      nc.request = async function(subject, data, options) {
        const transition = options?.headers?.get(eventHeader)?.split(":", 1)[0];
        if (subject === f.subject && transition === "terminal") normalTerminalSends++;
        const ack = await request.call(this, subject, data, options);
        if (subject === f.subject && transition === "prepare" && kind === "marker-ack") throw new Error("fixture withheld the actual marker acknowledgement");
        return ack;
      };
      try {
        assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") });
      } finally { nc.request = request; }
      assert.equal(normalTerminalSends, 0);
      const prepared = { ...before, position: before.position + 1 };
      assert.deepEqual(await f.read(), prepared);
      await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
      const [marker] = await retained(f, prepared.position);
      assert.equal(marker?.header?.get(eventHeader)?.split(":", 1)[0], "prepare");
      assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
      assert.deepEqual(await f.read(), prepared);
      if (kind === "grant") {
        // STAND-IN: the independent proof attests no publish escaped this sealed acceptance cut.
        const { epoch } = f.placementAuthority.read();
        f.placementAuthority.witness.certifyDrained(prepared.position + 1, epoch);
        assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "reconciled");
        const final = { position: prepared.position + 3, head: { ...before.head, fence: before.head.fence + 1, registrations: {
          [original.key]: { ...before.head.registrations[original.key], terminal: { kind: "stop", phase: "before-target", reason: "A",
            at: before.head.now, predecessor: prepared.position + 1, revision } },
        } } };
        assert.deepEqual(await f.read(), final);
      }
    } finally { await f.close(); }
  }
}

async function exactBinding(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register(person, previousRevision);
    const basis = await pin(f);
    const before = await f.read();
    await assert.rejects(() => decide(f, { ...original }, basis), /ChannelTagFirstCreatorUnproved/);
    assert(policyModule);
    const anotherBinding = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const anotherPin = await policyModule.pinChannelTagSpace(anotherBinding);
    await assert.rejects(() => decide(f, original, anotherPin), /ChannelTagBasisUnproved/);
    assert.deepEqual(await f.call(person, "observe", "conflict", operationId, revision), reply("conflict", "C"));
    assert.deepEqual(await f.read(), before);
    await f.editFixtureHead(head => ({ ...head, members: { [memberKey]: "interval-2" } }));
    const moved = await f.read();
    assert.deepEqual(await f.call(person, "observe", "new-interval", operationId, previousRevision), reply("new-interval", "D"));
    assert.deepEqual(await f.read(), moved);
  } finally { await f.close(); }
}

async function releaseAtEpochChange(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register(person, previousRevision);
    const before = await f.read();
    const basis = await pin(f);
    f.beforeHandoff(() => f.placementAuthority.advanceEpoch());
    assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: { kind: "silent" } });
    const terminal = { kind: "stop", phase: "projected", reason: "S", revision, ceiling: "cap-2", at: before.head.now,
      predecessor: before.position + 1 };
    assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, registrations: {
      [original.key]: { ...before.head.registrations[original.key], terminal },
    } } });
  } finally { await f.close(); }
}

async function copiedHandoff(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const abandoned = await fixture(broker, account);
  try {
    const original = await abandoned.register();
    const basis = await pin(abandoned);
    abandoned.loseOwner();
    assert.deepEqual(await decide(abandoned, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") });
    assert.equal(await recoverChannelTagEntries(abandoned.authority.store, abandoned.abandoned[0]!), "reconciled");
    const settled = await abandoned.read();
    assert.deepEqual(await continueOriginalChannelTagEntry(abandoned.authority, { ...original }), { kind: "silent" });
    original.transportId = "substituted-transport";
    assert.deepEqual(await continueOriginalChannelTagEntry(abandoned.authority, original), { kind: "silent" });
    assert.deepEqual(await abandoned.call(person, "observe", "bound-abort"), reply("bound-abort", "A"));
    assert.deepEqual(await abandoned.read(), settled);
  } finally { await abandoned.close(); }
}

async function typedReplay(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register();
    const before = await f.read();
    const store = f.authority.store;
    const snapshot = await store.read();
    assert(snapshot);
    const row = before.head.registrations[original.key]!;
    await assert.rejects(() => store.append(snapshot, { ...before.head, registrations: { [original.key]: {
      ...row, ceiling: "substituted",
    } } }), /ChannelTagTransitionUnproved/);
    await assert.rejects(() => store.append(snapshot, before.head), /ChannelTagTransitionUnproved/);
    assert.deepEqual(await f.read(), before);
    const predecessor = await f.manager.streams.getMessage(f.stream, { seq: before.position });
    const id = predecessor?.header?.get("Nats-Msg-Id");
    assert(id);
    const forged = await f.js.publish(f.subject, JSON.stringify(before.head), { msgID: `${f.openOptions.incarnation}:00000000-0000-4000-8000-000000000001`,
      expect: { streamName: f.stream, lastSubjectSequence: before.position, lastMsgID: id } });
    await assert.rejects(() => store.read(), /ChannelTagStoreUnavailable.*(?:transition|history)/);
    assert.deepEqual(await f.read(), { position: forged.seq, head: before.head });
  } finally { await f.close(); }
}

async function collisionAndReserve(broker: HostedAuthFixture, account: HostedAuthAccount, sameKey: boolean, bytes: boolean) {
  const f = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192,
    ...(bytes ? { maxRetainedBytes: 49000 } : { maxRetainedMessages: 7 }) });
  try {
    assert(policyModule && f.pinnedStore);
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const second = { ...f, authority: { ...f.authority, store: other } };
    const before = await f.read();
    const ready: (() => void)[] = [], publishing: (() => void)[] = [];
    const rendezvous = (group: (() => void)[]) => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("both native contenders did not reach the barrier")), 4000);
      group.push(() => { clearTimeout(timeout); resolve(); });
      if (group.length === 2) group.forEach(go => go());
    });
    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "registration" && ready.length < 2) await rendezvous(ready); };
    let attempts = 0;
    // Both connections enter the actual publish after reading the same predecessor.
    const restore = [f.writer.nc, f.inspector.nc].map(nc => {
      const request = nc.request;
      nc.request = async function(subject, data, options) {
        if (subject === f.subject) {
          attempts++;
          if (attempts <= 2) await rendezvous(publishing);
        }
        return request.call(this, subject, data, options);
      };
      return () => { nc.request = request; };
    });
    let results;
    try { results = await Promise.all([submit(f, "a"), submit(second, "b", sameKey ? operationId : operationId.replace(/1$/, "2"))]); }
    finally { restore.forEach(undo => undo()); f.placementAuthority.beforeAccept = undefined; }
    const winners = results.filter(result => result.kind === "registered");
    assert.equal(winners.length, 1, JSON.stringify({ attempts, sameKey, bytes, results, after: await f.read() }));
    const [winner] = winners;
    assert(winner);
    const loserId = winner.transportId === "a" ? "b" : "a";
    assert.deepEqual(results.find(result => result.kind !== "registered"), reply(loserId, sameKey ? "U" : "V"));
    const after = await f.read();
    assert.equal(attempts, 2);
    assert.equal(after.position, before.position + 1);
    const row = after.head.registrations[winner.key];
    assert(row && row.attempt === winner.attempt && row.terminal === undefined);
    assert.deepEqual(after.head, { ...before.head, registrations: { [winner.key]: row } });
    assert.deepEqual(winner, { kind: "registered", key: JSON.stringify(["person", person.id, row.operationId]),
      attempt: row.attempt, writer: { ...person, interval: "interval-1" }, requester: person, transportId: winner.transportId });
  } finally { await f.close(); }
}

async function collisionAndRevision(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const revised of [false, true]) {
    const f = await fixture(broker, account);
    try {
      const before = await f.read();
      const nc = f.writer.nc, request = nc.request;
      let advanced = false, lost = 0;
      nc.request = async function(subject, data, options) {
        if (subject !== f.subject || advanced) return request.call(this, subject, data, options);
        advanced = true;
        if (revised) await f.editPolicyHere({ revision: nextRevision });
        else await f.editFixtureHead(head => ({ ...head, horizon: 99, floor: 902 }));
        const reply = await request.call(this, subject, data, options);
        if (reply.json<{ error?: object }>().error) lost++;
        return reply;
      };
      let original;
      try { original = await submit(f, "real-collision"); }
      finally { nc.request = request; }
      assert.equal(lost, 1, "native predecessor loss was observed");
      assert(original.kind === "registered");
      const registered = await f.read();
      const moved = revised ? { ...before.head, policy: { ...before.head.policy as object, revision: nextRevision } }
        : { ...before.head, horizon: 99, floor: 902 };
      assert.deepEqual(registered, { position: before.position + 2, head: { ...moved,
        registrations: { [original.key]: registered.head.registrations[original.key] },
      } });
      if (revised) {
        const terminal = { kind: "stop", reason: "S", phase: "projected", revision: nextRevision, ceiling: "cap-2",
          at: registered.head.now, predecessor: registered.position + 1 };
        assert.deepEqual(await decide(f, original, await pin(f)), { kind: "stopped", reason: "S", terminal,
          application: reply(original.transportId, "S") });
        assert.deepEqual(await f.read(), { position: registered.position + 2, head: { ...registered.head, registrations: {
          [original.key]: { ...registered.head.registrations[original.key], terminal },
        } } });
      } else {
        const basis = await pin(f);
        await assert.rejects(() => decide(f, original, basis), /ChannelTagGate4Unavailable/);
        assert.deepEqual(await f.read(), registered);
      }
    } finally { await f.close(); }
  }
}

async function recoveryAck(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const limit of [{ maxRetainedMessages: 7 }, { maxRetainedBytes: 49000 }]) {
    const f = await fixture(broker, account, { capacity: 8, maxHeadBytes: 8192, ...limit });
    try {
      const original = await f.register();
      const before = await f.read();
      assert.deepEqual(await submit(f, "full", operationId.replace(/1$/, "2")), reply("full", "V"));
      assert.deepEqual(await f.read(), before);
      f.loseOwner();
      assert.deepEqual(await decide(f, original, await pin(f)), { kind: "unresolved", application: reply(original.transportId, "U") });
      const nc = f.writer.nc, request = nc.request;
      let lost = 0;
      nc.request = async function(subject, data, options) {
        const ack = await request.call(this, subject, data, options);
        if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("cleanup:")) {
          assert.equal(ack.json<{ seq: number }>().seq, before.position + 3);
          lost++;
          throw new Error("fixture withheld the actual cleanup acknowledgement");
        }
        return ack;
      };
      try { assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "reconciled"); }
      finally { nc.request = request; }
      assert.equal(lost, 1);
      const after = await f.read();
      assert.deepEqual(after, { position: before.position + 3, head: { ...before.head, fence: before.head.fence + 1,
        registrations: { [original.key]: { ...before.head.registrations[original.key], terminal: {
          kind: "stop", phase: "before-target", reason: "A", at: before.head.now, predecessor: before.position + 1, revision,
        } } },
      } });
      const [fence, terminal, cleanup] = await retained(f, before.position + 1);
      assert.deepEqual([fence, terminal, cleanup].map(message => message?.header?.get(eventHeader)?.split(":", 1)[0]),
        ["recovery", "terminal", "cleanup"]);
      assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "reconciled");
      assert.deepEqual(await f.read(), after);
    } finally { await f.close(); }
  }
}

async function missingProof(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    assert(policyModule);
    await f.register(person, previousRevision);
    const before = await f.read();
    const closed = { ...f.openOptions, ...f.inspector, proofs: undefined! };
    await assert.rejects(() => policyModule!.openChannelTagPolicyStore(closed), /ChannelTagStoreUnavailable.*witness/);
    // STAND-IN: the independent checkpoint can become unavailable outside the broker.
    f.placementAuthority.witness.refuseReads = true;
    await assert.rejects(() => submit(f, "unproved-prefix", operationId.replace(/1$/, "2")), /ChannelTagStoreUnavailable.*checkpoint/);
    f.placementAuthority.witness.refuseReads = false;
    f.placementAuthority.advanceEpoch();
    await assert.rejects(() => submit(f, "stale-epoch", operationId.replace(/1$/, "2")), /ChannelTagStoreUnavailable.*epoch/);
    assert.deepEqual(await f.read(), before);
  } finally { await f.close(); }
}

async function restoredCheckpoint() {
  const broker = await startHostedAuthFixture("tagrestore", 1, { keepFiles: true });
  const account = broker.accounts[0]!;
  let f: Fixture | undefined;
  try {
    f = await fixture(broker, account);
    assert(policyModule && f.pinnedStore);
    const checkpoint = await f.read();
    const live = join(broker.dir, "js-primary"), saved = join(broker.dir, "checkpoint");
    cpSync(live, saved, { recursive: true });
    const { subject, writer, openOptions, stream } = f;
    const request = writer.nc.request;
    writer.nc.request = async function(name, body, options) {
      const ack = await request.call(this, name, body, options);
      if (name === subject) {
        assert.equal(ack.json<{ seq: number }>().seq, checkpoint.position + 1);
        throw new Error("fixture withheld the actual control acknowledgement before checkpoint advancement");
      }
      return ack;
    };
    const snapshot = await f.pinnedStore.read();
    assert(snapshot);
    const advanced = { ...checkpoint.head, horizon: 1, floor: 1000 };
    assert.equal(await f.pinnedStore.append(snapshot, advanced), "unknown");
    assert.deepEqual(await f.read(), { position: checkpoint.position + 1, head: advanced });
    await broker.stopBroker();
    renameSync(live, join(broker.dir, "newer"));
    renameSync(saved, live);
    await broker.restartBroker();
    const fresh = await openConnection(broker, account);
    try {
      const inspector = await jetstreamManager(fresh.nc);
      const message = await inspector.streams.getMessage(stream, { last_by_subj: subject });
      assert.deepEqual({ position: message?.seq, head: message?.json() }, checkpoint);
      await assert.rejects(() => policyModule!.openChannelTagPolicyStore({ ...openOptions, ...fresh }), /checkpoint.*possible suffix/);
      assert.equal((await inspector.streams.info(stream)).state.last_seq, checkpoint.position);
    } finally { await fresh.nc.close(); }
  } finally {
    if (f) await Promise.all([f.writer.nc.close(), f.inspector.nc.close()]);
    await broker.close();
    rmSync(broker.dir, { recursive: true, force: true });
  }
}

async function firstUse(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    assert(policyModule);
    const before = await f.read();
    const options = f.openOptions;
    const provision = policyModule.provisionChannelTagPolicyStore;
    assert.equal(typeof provision, "function", "the request log has an explicit independent provisioning entry");
    const limits = { maxMessages: 64, maxBytes: 48 * 1024 * 1024, maxMessageSize: 512 * 1024 };
    const attempts = await Promise.allSettled([f.writer, f.inspector].map(async connection => provision({ ...options, ...connection }, before.head, limits)));
    for (const attempt of attempts) {
      assert.equal(attempt.status, "rejected");
      assert.match(String(attempt.reason), /first.use/i);
    }
    assert.deepEqual(await f.read(), before);
    const placement = new RequestFixtureAuthority(limits);
    const proofs = { authority: placement, witness: placement.witness };
    const incarnation = randomUUID();
    const space = `${options.space}-first-use`;
    const init = { ...options, space, incarnation, proofs };
    const seed = { ...before.head, space, incarnation };
    const stream = `KV_cotal_tag_operations_${space}`, subject = `$KV.cotal_tag_operations_${space}.entry.v1`;
    const race = await Promise.allSettled([f.writer, f.inspector].map(async connection => provision({ ...init, ...connection }, seed, limits)));
    assert.equal(race.filter(result => result.status === "fulfilled").length, 1);
    for (const result of race) if (result.status === "rejected") assert.match(String(result.reason), /first.use/);
    const genesis = await f.manager.streams.getMessage(stream, { last_by_subj: subject });
    assert.deepEqual({ position: genesis?.seq, head: genesis?.json() }, { position: 1, head: seed });
    await f.manager.streams.delete(stream);
    const interrupted = new RequestFixtureAuthority(limits);
    interrupted.beforeAccept = async cut => { if (cut.kind === "genesis") throw new Error("interrupted before genesis dispatch"); };
    const otherSpace = `${space}-interrupted`, otherStream = `KV_cotal_tag_operations_${otherSpace}`;
    const incomplete = { ...init, space: otherSpace, proofs: { authority: interrupted, witness: interrupted.witness } };
    const otherSeed = { ...seed, space: otherSpace };
    await assert.rejects(() => provision({ ...incomplete, ...f.writer }, otherSeed, limits), /interrupted before genesis dispatch/);
    assert.equal((await f.manager.streams.info(otherStream)).state.messages, 0);
    await f.manager.streams.delete(otherStream);
    await assert.rejects(() => provision({ ...incomplete, ...f.inspector }, otherSeed, limits), /first.use/);
    await assert.rejects(() => f.manager.streams.info(otherStream), /stream not found/i);
    assert.deepEqual(await f.read(), before);
  } finally { await f.close(); }
}

async function atomicSave(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    await f.editPolicy({ revision });
    const original = await f.register(person, revision);
    const before = await f.read();
    const basis = await pin(f);
    const row = { v: 1, object: { kind: "channel", id: "build" }, tag: "team:eng", writerOwner: person.id, addedBy: person, addedAt: 1000 };
    const saved = { object: row.object, owner: person.id, tag: row.tag, record: JSON.stringify(row) };
    const terminal = { kind: "stored", phase: "projected", at: 1000, predecessor: before.position + 1, revision, ceiling: "cap-2",
      savedRevision: nextRevision, assignment: saved,
      audit: { v: 1, seq: 1, op: "write", writer: person, at: 1000, before: null, after: saved },
      work: { gains: [], losses: [], controls: [], native: [], charges: { member: null, outside: null } },
    };
    const application = (id: string) => ({ kind: "reply", reply: { v: 1, id, ok: true,
      data: { mutation: "stored", enforcement: "not-required", replacement: "not-required" } } });
    let poised = false;
    const nc = f.writer.nc, request = nc.request;
    nc.request = async function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("save:")) {
        assert.deepEqual(await f.read(), { ...before, position: before.position + 1 }, "landed marker still has zero mutation");
        poised = true;
      }
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "stored", terminal, application: application(original.transportId) }); }
    finally { nc.request = request; }
    assert.equal(poised, true, "checked independently before native Save publish");
    const after = { position: before.position + 2, head: { ...before.head, auditSeq: 1,
      policy: { ...before.head.policy as object, revision: nextRevision, assignments: [saved] },
      registrations: { [original.key]: { ...before.head.registrations[original.key], terminal } },
    } };
    assert.deepEqual(await f.read(), after);
    const [marker, selected] = await retained(f, before.position + 1);
    assert(marker && selected);
    assert.equal(marker.header?.get(eventHeader)?.split(":").at(-1), createHash("sha256").update(selected.data).digest("hex"));
    assert.deepEqual(await f.call(person, "observe", "stored", operationId, revision), application("stored"));
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
}

async function withSaveProcess(input: SaveProcessInput, inspect: (message: unknown) => Promise<void>) {
  const child = fork(fileURLToPath(import.meta.url), ["--save-process"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = once(child, "exit");
  const message = once(child, "message", { signal: AbortSignal.timeout(15_000) });
  child.send(input);
  try {
    const [seen] = await Promise.race([message, exited.then(([code, signal]) => { throw new Error(`Save worker exited ${code ?? signal}`); })]);
    await inspect(seen);
    if (input.mode === "recover") assert.deepEqual(await exited, [0, null]);
    else {
      assert.equal(child.kill("SIGKILL"), true);
      assert.deepEqual(await exited, [null, "SIGKILL"]);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

async function processLoss(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const mode of ["escaped", "before-send"] as const) {
    const { f } = await effectFixture(broker, account, neutralSave);
    const witnessFile = join(broker.dir, `save-witness-${mode}.json`);
    try {
      const genesis = await f.read();
      writeFileSync(witnessFile, JSON.stringify(f.placementAuthority.witness.snapshot()), { mode: 0o600 });
      const { created, space, incarnation } = f.openOptions;
      const coordinates = { created, space, incarnation, servers: broker.servers, signingSeed: account.auth.account.signingSeed!,
        account: account.accountPublicKey, witnessFile };
      let end: Awaited<ReturnType<Fixture["read"]>> | undefined;
      await withSaveProcess({ ...coordinates, mode }, async message => {
        assert.deepEqual(message, { poised: mode });
        const [reg, marker, save] = await retained(f, 2);
        assert(reg && marker);
        assert.equal(reg.header?.get(eventHeader)?.split(":")[0], "registration");
        assert.equal(marker.header?.get(eventHeader)?.split(":")[0], "prepare-save");
        assert.deepEqual(marker.json(), reg.json());
        assert.deepEqual((marker.json() as { policy: unknown }).policy, genesis.head.policy);
        if (mode === "before-send") assert.equal(save, undefined);
        else {
          assert(save);
          assert.equal(save.header?.get(eventHeader)?.split(":")[0], "save");
          assert.equal(marker.header?.get(eventHeader)?.split(":").at(-1), createHash("sha256").update(save.data).digest("hex"));
          const { head } = await f.read();
          const terminal = Object.values(head.registrations)[0]?.terminal;
          assert(terminal?.kind === "stored");
          assert.equal(terminal.audit.seq, 1);
          assert.equal(head.auditSeq, 1);
          assert.equal(terminal.savedRevision, "8");
          assert.deepEqual(terminal.work.charges, { member: null, outside: null });
        }
        end = await f.read();
      });
      assert.deepEqual(await f.read(), end);
      if (mode === "escaped") {
        await withSaveProcess({ ...coordinates, mode: "recover", advanceAfterRecovery: true }, async message => {
          assert.deepEqual(message, { advanced: true });
          assert(end);
          const next = { position: end.position + 1, head: { ...end.head, fence: end.head.fence + 1 } };
          assert.deepEqual(await f.read(), next);
          end = next;
        });
      }
      await withSaveProcess({ ...coordinates, mode: "recover" }, async message => {
        if (mode === "before-send") {
          assert.match(String((message as { error?: string }).error), /checkpoint cannot prove current history/);
        } else {
          assert.deepEqual(message, { recovery: "reconciled", seen: { kind: "reply", reply: { v: 1, id: "recover", ok: true,
            data: { mutation: "stored", enforcement: "not-required", replacement: "not-required" } } } });
        }
        assert.deepEqual(await f.read(), end, "recovery cannot append a second Save or guess absence");
      });
    } finally { await f.close(); }
  }
}

async function saveAcceptance(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const variant of ["grant", "expiry", "marker-ack", "capacity"] as const) {
    const tag = `${"a".repeat(64)}:${"b".repeat(64)}`;
    const { f } = await effectFixture(broker, account, variant === "capacity" ? {
      ...neutralSave, rules: [{ id: "01", record: neutralSave.rules[0].record.replace("team:eng", tag) }],
    } : neutralSave, variant === "capacity" ? { maxHeadBytes: 4800 } : undefined);
    try {
      const original = await f.register(person, "7", variant === "capacity" ? tag : undefined);
      const before = await f.read();
      const basis = await pin(f);
      const nc = f.writer.nc, request = nc.request;
      let sends = 0;
      f.placementAuthority.beforeAccept = async cut => {
        if (cut.kind !== "save") return;
        if (variant === "grant") f.placementAuthority.terminalAllowed = false;
        if (variant === "expiry") f.placementAuthority.setTime(1100);
      };
      nc.request = async function(subject, data, options) {
        const transition = options?.headers?.get(eventHeader)?.split(":", 1)[0];
        if (subject === f.subject && transition === "save") sends++;
        const ack = await request.call(this, subject, data, options);
        if (subject === f.subject && transition === "prepare-save" && variant === "marker-ack") throw new Error("withheld actual Save-marker acknowledgement");
        return ack;
      };
      try {
        if (variant === "capacity") {
          const terminal = { kind: "stop", reason: "K", phase: "projected", revision: "7", ceiling: "cap-2", at: before.head.now,
            predecessor: before.position + 1 };
          assert.deepEqual(await decide(f, original, basis), { kind: "stopped", reason: "K", terminal, application: reply(original.transportId, "K") });
          assert.deepEqual(await f.read(), { position: before.position + 2, head: { ...before.head, registrations: {
            [original.key]: { ...before.head.registrations[original.key], terminal },
          } } });
        } else {
          assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") });
          assert.deepEqual(await f.read(), { ...before, position: before.position + 1 });
        }
        assert.equal(sends, 0);
      } finally { nc.request = request; }
    } finally { await f.close(); }
  }
}

async function saveSuccessor(broker: HostedAuthFixture, account: HostedAuthAccount, gap: boolean) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    assert(basis);
    const privateBinding = pinnedChannelTagAuthority(basis);
    assert(privateBinding?.inspectSaveAttempt);
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const nc = f.writer.nc, request = nc.request;
    let marker: RegistrationSnapshot | undefined;
    let nativeConflict: unknown;
    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "save") marker = await other.read(); };
    nc.request = async function(subject, data, options) {
      if (subject !== f.subject || !options?.headers?.get(eventHeader)?.startsWith("save:")) return request.call(this, subject, data, options);
      assert(marker);
      assert.equal(marker.revision, before.position + 1);
      assert.equal(await other.append(marker, { ...marker.head, fence: marker.head.fence + 1 }), "landed");
      try {
        const reply = await request.call(this, subject, data, options);
        nativeConflict = reply.json();
        return reply;
      }
      catch (error) { nativeConflict = error; throw error; }
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") }); }
    finally { nc.request = request; }
    assert.match(nativeConflict instanceof Error ? nativeConflict.message : JSON.stringify(nativeConflict ?? null),
      /wrong last (sequence|msg)/i, "physical CAS lost on the broker");
    const after = { position: before.position + 2, head: { ...before.head, fence: before.head.fence + 1 } };
    assert.deepEqual(await f.read(), after);
    const ticket = f.abandoned[0]!;
    if (gap) {
      let skipped = false;
      nc.request = function(subject, data, options) {
        if (subject !== `$JS.API.STREAM.MSG.GET.${f.stream}` || !(data instanceof Uint8Array)
          || JSON.parse(Buffer.from(data).toString()).seq !== before.position + 1) return request.call(this, subject, data, options);
        skipped = true;
        return request.call(this, subject, Buffer.from(JSON.stringify({ seq: before.position + 2 })), options);
      };
      try { await assert.rejects(() => privateBinding.inspectSaveAttempt!(ticket), /invalid retained history transition/); }
      finally { nc.request = request; }
      assert.equal(skipped, true);
    } else {
      assert.equal(await privateBinding.inspectSaveAttempt(ticket), "excluded");
      await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
      assert.deepEqual(await f.call(person, "observe", "after-collision", operationId, "7"), reply("after-collision", "U"));
    }
    assert.deepEqual(await f.read(), after, "neither narrow evidence result selects a different terminal");
  } finally { await f.close(); }
}

async function quietSave(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const duplicateWindow = 120_000_000;
  const { f } = await effectFixture(broker, account, neutralSave, { duplicateWindow });
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    const savedConfig = (await f.manager.streams.info(f.stream)).config;
    assert.equal(savedConfig.duplicate_window, duplicateWindow);
    const nc = f.writer.nc, request = nc.request;
    let attempts = 0;
    nc.request = function(subject, data, options) {
      if (subject !== f.subject || !options?.headers?.get(eventHeader)?.startsWith("save:")) return request.call(this, subject, data, options);
      attempts++;
      throw new Error("transport could not prove dispatch");
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { nc.request = request; }
    assert.equal(attempts, 1);
    const prepared = { ...before, position: before.position + 1 };
    assert.deepEqual(await f.read(), prepared);
    const start = process.hrtime.bigint();
    await delay(2 * duplicateWindow / 1_000_000);
    assert(process.hrtime.bigint() - start > BigInt(duplicateWindow));
    const replacement = await openConnection(broker, account);
    try {
      const options = { ...f.openOptions, ...replacement };
      await assert.rejects(() => policyModule!.openChannelTagPolicyStore(options), /checkpoint cannot prove current history/);
      assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
      assert.deepEqual(await f.read(), prepared);
      // STAND-IN: only the intact-prefix drain certificate makes this attempt eligible for fenced A.
      f.placementAuthority.witness.certifyDrained(prepared.position + 1, f.placementAuthority.read().epoch);
      const reopened = await policyModule.openChannelTagPolicyStore(options);
      assert.equal(await recoverChannelTagEntries(reopened, f.abandoned[0]!), "reconciled");
      const terminal = { kind: "stop", reason: "A", phase: "before-target", revision: "7",
        at: before.head.now, predecessor: prepared.position + 1 };
      assert.deepEqual(await f.read(), { position: prepared.position + 3, head: { ...before.head, fence: before.head.fence + 1,
        registrations: { [original.key]: { ...before.head.registrations[original.key], terminal } },
      } });
    } finally { await replacement.nc.close(); }
  } finally { await f.close(); }
}

async function saveRetention(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const object = { kind: "channel", id: "build" } as const;
  const legacy = assignment(object, "team:eng", child, person.id, 850, true);
  const { f } = await effectFixture(broker, account, { ...neutralSave, assignments: [legacy], retirement: true, childOwner: person.id });
  try {
    assert(policyModule);
    const first = await f.register(person, "7");
    const firstBefore = await f.read();
    const firstResult = await decide(f, first, await pin(f));
    assert.equal(firstResult.kind, "stored");
    const firstAfter = await f.read();
    const terminal = firstAfter.head.registrations[first.key]?.terminal;
    assert(terminal?.kind === "stored");
    const firstRow = { v: 1, object, tag: "team:eng", writerOwner: person.id, addedBy: person, addedAt: 850 };
    const saved = { object, owner: person.id, tag: firstRow.tag, record: JSON.stringify(firstRow) };
    assert.deepEqual(terminal, { kind: "stored", phase: "projected", at: 1000, predecessor: firstBefore.position + 1,
      revision: "7", ceiling: "cap-2", savedRevision: "8", assignment: saved,
      audit: { v: 1, seq: 1, op: "write", writer: person, at: 1000, before: legacy, after: saved },
      work: { gains: [], losses: [], controls: [], native: [], charges: { member: null, outside: null } },
    });
    assert.deepEqual(firstAfter, { position: firstBefore.position + 2, head: { ...firstBefore.head, auditSeq: 1,
      policy: { ...firstBefore.head.policy as object, revision: "8", assignments: [saved] },
      registrations: { [first.key]: { ...firstBefore.head.registrations[first.key], terminal } },
    } });
    const originalRecord = await f.manager.streams.getMessage(f.stream, { seq: firstAfter.position });
    assert(originalRecord);
    // This later ordered fixture rule edit enables a second operation without changing the saved receipt.
    const tag = "team:ops";
    await f.editPolicy({ revision: "9", rules: [{ id: "01", record: neutralSave.rules[0].record.replace("team:eng", tag) }] });
    const nextId = operationId.replace(/1$/, "2");
    const next = await f.register(person, "9", tag, nextId);
    const secondBefore = await f.read();
    const secondResult = await decide(f, next, await pin(f));
    assert.equal(secondResult.kind, "stored");
    const after = await f.read();
    const second = after.head.registrations[next.key]?.terminal;
    assert(second?.kind === "stored");
    const secondSaved = { object, owner: person.id, tag, record: JSON.stringify({ ...firstRow, tag, addedAt: 1000 }) };
    assert.deepEqual(second, { ...terminal, revision: "9", savedRevision: "10", predecessor: secondBefore.position + 1,
      assignment: secondSaved, audit: { ...terminal.audit, seq: 2, before: null, after: secondSaved } });
    assert.deepEqual(after, { position: secondBefore.position + 2, head: { ...secondBefore.head, auditSeq: 2,
      policy: { ...secondBefore.head.policy as object, revision: "10", assignments: [saved, secondSaved] },
      registrations: { ...secondBefore.head.registrations, [next.key]: { ...secondBefore.head.registrations[next.key], terminal: second } },
    } });
    assert.deepEqual((await f.manager.streams.getMessage(f.stream, { seq: firstAfter.position }))?.data, originalRecord.data);
    const reopened = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    f.authority.store = reopened;
    assert.deepEqual(await f.call(person, "observe", "original", operationId, "7"), { kind: "reply", reply: { v: 1, id: "original", ok: true,
      data: { mutation: "stored", enforcement: "not-required", replacement: "not-required" } } });
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
}

async function saveRelease(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    f.beforeHandoff(() => { f.placementAuthority.witness.refuseReads = true; });
    const result = await decide(f, original, basis);
    assert.deepEqual(result, { kind: "unresolved", application: { kind: "silent" } });
    const after = await f.read();
    assert.equal(after.position, before.position + 2);
    const terminal = after.head.registrations[original.key]?.terminal;
    assert(terminal?.kind === "stored");
    const [marker, selected] = await retained(f, before.position + 1);
    assert(marker && selected);
    assert.equal(marker.header?.get(eventHeader)?.split(":").at(-1), createHash("sha256").update(selected.data).digest("hex"));
    await assert.rejects(() => f.call(person, "observe", "unproved", operationId, "7"), /checkpoint cannot prove current history/);
    f.placementAuthority.witness.refuseReads = false;
    assert.deepEqual(await f.call(person, "observe", "proved", operationId, "7"), { kind: "reply", reply: { v: 1, id: "proved", ok: true,
      data: { mutation: "stored", enforcement: "not-required", replacement: "not-required" } } });
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
}

async function malformedSave(broker: HostedAuthFixture, account: HostedAuthAccount, corruption: "body" | "predecessor" | "lineage") {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const before = await f.read(), basis = await pin(f);
    const nc = f.writer.nc, request = nc.request;
    let attempted = false;
    nc.request = async function(subject, data, options) {
      const header = options?.headers;
      if (subject !== f.subject || !header?.get(eventHeader)?.startsWith("save:")) return request.call(this, subject, data, options);
      attempted = true;
      if (corruption === "predecessor") header.set("Nats-Expected-Last-Msg-Id", `${f.openOptions.incarnation}:${randomUUID()}`);
      if (corruption === "lineage") header.set("Nats-Msg-Id", `${randomUUID()}:${randomUUID()}`);
      if (corruption === "body") {
        assert(data instanceof Uint8Array);
        const body = Buffer.from(data).toString();
        const changed = body.replace('"auditSeq":1', '"auditSeq":2');
        assert.notEqual(changed, body);
        return request.call(this, subject, Buffer.from(changed), options);
      }
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved",
      application: corruption === "predecessor" ? reply(original.transportId, "U") : { kind: "silent" } }); }
    finally { nc.request = request; }
    assert(attempted);
    const after = await f.read();
    if (corruption === "predecessor") {
      assert.deepEqual(after, { ...before, position: before.position + 1 });
    } else {
      assert.equal(after.position, before.position + 2);
      await assert.rejects(() => policyModule!.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector }), /invalid retained history transition/);
    }
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
}

async function main() {
  const suite = createSuite();
  const broker = await startHostedAuthFixture("tagrequestjoin", 1);
  const account = broker.accounts[0]!;
  try {
    for (const [name, run] of [
      ["J01 actual ingress creates only an immutable Reg", () => regOnly(broker, account)],
      ["J02 actual unchanged freezes an original result", () => terminalSelection(broker, account, false)],
      ["J03 actual stale Stop is immutable; pre-Reg refusal appends nothing", () => terminalSelection(broker, account, true)],
      ["J04 bounded abort, expiry and lost or revoked preparation at actual acceptance", async () => {
        await boundedAbort(broker, account);
        await afterMarkerAuthority(broker, account);
      }],
      ["J06 native CAS collision is distinct from exact-decimal policy staleness", () => collisionAndRevision(broker, account)],
      ["J07 same-R rebinding and an untyped copy are refused", () => typedReplay(broker, account)],
      ["J08 a copied coordinate and a new interval cannot use an original bound result", async () => {
        await exactBinding(broker, account);
        await copiedHandoff(broker, account);
      }],
      ["J09 native contenders compete for one retained-count or retained-byte reservation", async () => {
        for (const bytes of [false, true]) for (const sameKey of [false, true]) await collisionAndReserve(broker, account, sameKey, bytes);
      }],
      ["J10 full admission still owes bounded recovery, including lost cleanup acknowledgment", () => recoveryAck(broker, account)],
      ["J14 missing proof, stale epoch and restored possible suffix fail closed", async () => {
        await missingProof(broker, account);
        await restoredCheckpoint();
        await releaseAtEpochChange(broker, account);
      }],
      ["J15 two independent connections cannot provision an already claimed space", () => firstUse(broker, account)],
      ["J05 atomic Save lands assignment, exact decimal revision, audit and zero-charge receipt together", () => atomicSave(broker, account)],
      ["J11 process loss after native Save and before send", () => processLoss(broker, account)],
      ["J05 fitted refusal and J11 revoked, expired or unacknowledged Save preparation", () => saveAcceptance(broker, account)],
      ["J12 a real Save CAS collision is unresolved; verified competing successor excludes only that CAS", () => saveSuccessor(broker, account, false)],
      ["J12 a gapped Save read refuses before establishing exclusion", () => saveSuccessor(broker, account, true)],
      ["J13 a quiet Save remains unresolved beyond dedup until independent drain proof", () => quietSave(broker, account)],
      ["J16 a later Save retains the exact legacy takeover audit and original receipt", () => saveRetention(broker, account)],
      ["A landed Save waits for a verified C10 release cut", () => saveRelease(broker, account)],
      ["J12 wrong terminal digest, predecessor or lineage cannot prove Save", async () => {
        for (const corruption of ["body", "predecessor", "lineage"] as const) await malformedSave(broker, account, corruption);
      }],
      ...savedEffectCells.map(([name, run]) => [name, () => run(broker, account)] as const),
    ] as const) {
      try { await run(); suite.check(name, true); }
      catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
    }
    suite.check("cell count: 27 behavior cells plus this count check", suite.passed() + suite.failed() === 27);
  } finally {
    await broker.close();
    suite.finish();
  }
}

if (process.argv[2] === "--save-process") await runSaveProcess();
else await main();
