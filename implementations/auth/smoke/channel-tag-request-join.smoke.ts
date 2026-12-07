import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { jetstreamManager } from "@nats-io/jetstream";
import { continueOriginalChannelTagEntry, enterChannelTagWrite } from "../src/channel-tag-entry.js";
import { decide, fixture, memberKey, openConnection, operationId, person, pin, policyModule, reply, revision, type Fixture } from "./_channel-tag-decision-fixture.js";
import { assignment, effectFixture, rule } from "./channel-tag-decision-effects.js";
import { startHostedAuthFixture, type HostedAuthAccount, type HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { recoverChannelTagEntries } from "../src/channel-tag-store.js";
import { RequestFixtureAuthority } from "./_channel-tag-log-proof.js";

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
  const { f } = await effectFixture(broker, account, {
    privateSave: true,
    rules: [rule("01", { tags: ["team:eng", "missing"] })],
    guarantee: cut => ({ position: cut.snapshot.revision, native: [], service: null, window: null }),
    // STAND-IN: unchanged external authority generations and a neutral cut with no owned controls.
    extraEvidence: { gate6: {
      generations: () => ({ authority: "a1", sources: "s1", effect: "e1" }), register: async () => true,
      acquire: async () => assert.fail("neutral selection has no controls"), inspect: () => assert.fail("neutral selection has no controls"),
      pathGeneration: () => assert.fail("neutral selection has no paths"), retire: async () => assert.fail("neutral selection has no controls"),
      intents: async () => "absent" as const,
    } },
  });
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
  ] as const) {
    try { await run(); suite.check(name, true); }
    catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
  suite.check("cell count: 12 behavior cells plus this count check", suite.passed() + suite.failed() === 12);
} finally {
  await broker.close();
  suite.finish();
}
