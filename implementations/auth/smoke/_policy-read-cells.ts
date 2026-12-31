import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { chatHistDurable, chatStream, connectionRecordKey, CotalEndpoint, dinboxSubject, inboxStream, INBOX_READER_DURABLE, isStreamNotFound, mintCreds, mintLifecycleUid, newIdentity,
  pluginChannelStream, uidReservationKey, type Plane3Entry } from "@cotal-ai/core";
import { openAuthorityClient } from "../src/authority-client.js";
import { admitMember, admitMemberDocuments, changeKey, ownerKey } from "../src/channel-tag-policy-head.js";
import { credRowKey } from "../src/credential-ledger.js";
import { listConnectionRecords } from "../src/connection-records.js";
import { registryScanner, registryStores } from "../src/lifecycle-registry.js";
import { readRemovalGrants, type ReadRemoval } from "../src/policy-read-steps.js";
import { copyStore, finished, until, type EnforcementFixture, type Root, type Worker } from "./_policy-enforcement-fixture.js";
import { ended, handoff, history, neighbour, openChat, planEnd, PLUGIN, post, publishHistory, queued, readCell, take } from "./_policy-read-fixture.js";
import { authImage, managed, withHttp, write, type ReleaseCell } from "./_policy-release-world.js";
import { provisionServiceCallout } from "./_policy-release-service.js";
import { hex } from "./_policy-start-fixture.js";

const pending = () => new Promise<never>(() => {});
const active = async (f: EnforcementFixture, id: string) => assert.equal((await f.snapshot()).head.cut?.changes[changeKey(id)]?.open, true);
const run = async (w: Worker) => { w.wake(); await w.idle(); };
const shut = async (f: EnforcementFixture, root: Root) => assert.equal((await f.row(root))?.state, "revoked");
const settled = (f: EnforcementFixture, id: string, ms?: number) => until(async () =>
  (await f.document(id)).obligations.every(row => row.mark.state === "closed") || undefined, "settlement", ms);
const joins = (f: EnforcementFixture) => write(f.world, (head, docs) => admitMember(head, docs, { person: f.owner.owner, fresh: hex(891) }, new Map()), admitMemberDocuments);

const readers = readCell(async f => {
  const a = await f.agent("readers"), b = await neighbour(f);
  const [x, y] = await Promise.all([f.dial(a), f.dial(b)]);
  const own = await Promise.all(["general", PLUGIN].map(channel => history(f, a, x, channel)));
  const peer = await Promise.all(["general", PLUGIN].map(channel => history(f, b, y, channel)));
  for (const [i, channel] of ["general", PLUGIN].entries()) await publishHistory(f, channel, `history${i}`);
  const id = await ended(f, 80, [a]);
  await run(f.worker());
  await finished(f, id);
  assert.deepEqual(await Promise.all(own.map(r => r.present())), [false, false]);
  assert.deepEqual(await Promise.all(peer.map(r => r.present())), [true, true]);
  for (const [i, r] of peer.entries()) assert.equal((await r.next())?.json<{ id: string }>().id, `history${i}`);
}, { pluginChannels: true });

const absentReaders = readCell(async f => {
  const a = await f.agent("gone"), b = await neighbour(f);
  const [x, y] = await Promise.all([f.dial(a), f.dial(b)]);
  const own = await history(f, a, x), peer = await history(f, b, y);
  assert(await own.present());
  assert(await f.world.store.log.manager.consumers.delete(own.stream, own.reader));
  await assert.rejects(f.world.observer.log.manager.streams.info(pluginChannelStream(f.world.account.space)), isStreamNotFound);
  const id = await ended(f, 81, [a]);
  await run(f.worker());
  await finished(f, id);
  assert.equal(await own.present(), false);
  assert.equal(await peer.present(), true);
});

const queue = readCell(async f => {
  const a = await f.agent("queued"), b = await neighbour(f);
  const [x, y] = await Promise.all([f.dial(a), f.dial(b)]), q = handoff(f, a), peer = handoff(f, b);
  for (const spec of [q, peer]) { await spec.provision(2_000); await spec.push(["1", "2", "3", "4", "5"]); }
  for (const consumer of [await q.pull(x), await peer.pull(y)]) {
    for (const id of ["1", "2"]) assert(await (await take(consumer, id)).ackAck());
    await take(consumer, "3");
  }
  const peerBefore = await peer.info(), ownBefore = await q.info();
  assert.equal(peerBefore.num_ack_pending, 1);
  assert.deepEqual(await Promise.all([q.count(), peer.count()]), [5, 5]);
  const id = await ended(f, 82, [a]);
  await run(f.worker());
  await finished(f, id);
  const after = await peer.info();
  assert.equal((await q.info()).name, ownBefore.name);
  assert.deepEqual([after.name, after.delivered, after.ack_floor], [peerBefore.name, peerBefore.delivered, peerBefore.ack_floor]);
  assert.deepEqual(await Promise.all([q.count(), peer.count()]), [0, 5]);
  await y.close();
  const consumer = await peer.pull(await f.dial(b));
  assert(await (await take(consumer, "3")).ackAck());
  for (const id of ["4", "5"]) assert(await (await take(consumer, id)).ackAck());
  assert(!await consumer.next({ expires: 1_000 }));
});

const allKinds = readCell(async f => {
  const person = await f.root(f.owner), agent = await f.agent("child"), chat = await openChat(f), peer = await neighbour(f);
  const roots = [person, agent, chat], clients = await Promise.all([...roots, peer].map(f.dial));
  const all = await Promise.all([...roots, peer].map(async (root, i) => ({
    h: await history(f, root, clients[i]!), q: await queued(f, root, `one${i}`),
  })));
  const id = await ended(f, 83, roots);
  await run(f.worker());
  await finished(f, id, 3);
  assert.deepEqual(await Promise.all(all.map(async ({ h, q }) => [await h.present(), await q.count()])), [[false, 0], [false, 0], [false, 0], [true, 1]]);
});

const readerConfirmation = readCell(async f => {
  const a = await f.agent("confirmation"), b = await neighbour(f);
  const q = await queued(f, a, "held"), peer = await queued(f, b, "peer");
  const id = await ended(f, 84, [a]), committed = (await f.snapshot()).position;
  const positions: typeof committed[] = [];
  const worker = f.worker({ async trustedReader(position) {
    positions.push(position);
    if (positions.length === 1) return false;
    if (positions.length === 2) throw new Error("reader unavailable");
    if (positions.length === 3) return pending();
    return true;
  } });
  worker.wake();
  for (const reason of [/not confirmed/, /reader unavailable/, /timed out/]) {
    await until(() => reason.test(worker.held().get(a.lifecycleUid) ?? "") || undefined, `reader refusal ${reason}`, 32_000);
    assert.equal(await q.count(), 1);
    await active(f, id);
  }
  await settled(f, id, 20_000);
  assert.equal(positions.length, 4);
  assert(positions.every(p => p.incarnation === committed.incarnation && p.sequence >= committed.sequence));
  assert.deepEqual(await Promise.all([q.count(), peer.count()]), [0, 1]);
});

const moving = readCell(async f => {
  const { space, auth } = f.world.account, servers = f.world.broker.servers;
  const a = await f.agent("moving"), b = await neighbour(f), q = handoff(f, a), peer = handoff(f, b);
  await Promise.all([q.provision(), peer.provision()]);
  const ep = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "delivery"),
    card: { name: "policy-reader", kind: "endpoint" }, channels: [], consume: false, registerPresence: false, watchPresence: false });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false, draining = true;
  try {
    await ep.start();
    await ep.startPlane3(async principal => {
      const owner = principal.split(".")[0]!;
      const { head } = await f.snapshot();
      const interval = head.members[ownerKey(owner)];
      const allowed = typeof interval === "string" && interval.length > 0;
      if (owner === a.owner && allowed && !entered) { entered = true; await gate; }
      return allowed ? ["general"] : [];
    });
    const publish = (row: Root, id: string) => {
      const entry: Plane3Entry = { msg: post(space, id, "general"), channel: "general", seq: 1, generation: 1, reason: "live-mention" };
      return jetstream(f.world.tagged.writer.nc).publish(dinboxSubject(space, row.owner, row.actor, row.lifecycleUid), JSON.stringify(entry));
    };
    await publish(a, "inflight");
    await until(() => entered || undefined, "in-flight ACL read");
    const id = await ended(f, 85, [a]);
    const worker = f.worker({ trustedReader: async () => !draining });
    await run(worker);
    assert.match(worker.held().get(a.lifecycleUid) ?? "", /not confirmed/);
    assert.equal(await q.count(), 0);
    release();
    await until(async () => await q.count() === 1 || undefined, "in-flight transfer");
    draining = false;
    await settled(f, id);
    await publish(a, "after");
    const last = await publish(b, "after");
    await until(async () => await peer.count() === 1 || undefined, "neighbour's committed transfer");
    await until(async () => (await f.world.observer.log.manager.consumers.info(inboxStream(space), INBOX_READER_DURABLE))
      .ack_floor.stream_seq >= last.seq || undefined, "both post-commit read decisions acknowledged");
    await take(await peer.pull(await f.dial(b)), "after");
    assert.equal(await q.count(), 0);
  } finally { release(); await ep.stop(); }
}, { retires: false });

const rejoined = readCell(async f => {
  const a = await f.agent("joined"), q = await queued(f, a, "kept"), id = await ended(f, 86, [a]);
  let checked = 0, purged = 0;
  const worker = f.worker({ trustedReader: async () => { checked++; await joins(f); return true; },
    removal: { ...f.removal, async dropCopies(target, last) { purged++; return f.removal.dropCopies(target, last); } } });
  await run(worker);
  assert.deepEqual([checked, purged, await q.count()], [1, 0, 1]);
  assert.match(worker.held().get(a.lifecycleUid) ?? "", /the reads of a member are not decided here yet/);
  await active(f, id);
});

export const memberReads = readCell(async f => {
  const a = await f.agent("member"), b = await neighbour(f), client = await f.dial(a), control = await f.dial(b);
  const reader = await history(f, a, client), peer = await history(f, b, control), q = await queued(f, a, "kept");
  const id = await f.cut(87, [a], { readSteps: true });
  let confirmations = 0;
  const worker = f.worker({ trustedReader: async () => { confirmations++; return true; } });
  await run(worker);
  const saved = await f.world.observer.policy.readRun(a.lifecycleUid);
  assert(saved.status === "read" && saved.run.step === "purge");
  assert.match(worker.held().get(a.lifecycleUid) ?? "", /the reads of a member are not decided here yet/);
  await active(f, id);
  assert.equal(await reader.present(), false);
  assert.equal(await peer.present(), true);
  assert.equal(await q.count(), 1);
  await assert.rejects(f.dial(a), /authorization/i);
  assert.match(f.broker.logs.at(-1) ?? "", /FENCED retry-after 2s/);
  const reads = f.world.tagged.writer.nc.stats().outMsgs;
  await wait(1_100);
  assert.equal(f.world.tagged.writer.nc.stats().outMsgs, reads);
  assert.equal(confirmations, 0);
});

const crashes = readCell(async f => {
  for (const [index, stop] of ["revoke", "evict", "consumer", "purge", "removed", "complete"].entries()) {
    const root = await f.agent(`restart${index}`), q = await queued(f, root, `before${index}`);
    const h = await history(f, root, await f.dial(root));
    // One membership end can be replayed as a new fixture lifecycle only after readmission.
    const end = await ended(f, 90 + index, [root]);
    const before = (await f.snapshot()).position.sequence, { policy } = f.world.store;
    let crash: Worker;
    crash = f.worker({ store: copyStore(f, { async putRun(value, position, admitted) {
      const answer = await policy.putRun(value, position, admitted);
      if (answer === "stored" && value.lifecycle === root.lifecycleUid && value.step === stop) void crash.close();
      return answer;
    } }), removal: { ...f.removal, async dropCopies(target, last) {
      const remaining = await f.removal.dropCopies(target, last);
      if (stop === "removed" && target.lifecycleUid === root.lifecycleUid) void crash.close();
      return remaining;
    } } });
    await run(crash);
    await active(f, end);
    const saved = await f.world.observer.policy.readRun(root.lifecycleUid);
    assert(saved.status === "read" && saved.run.step === (stop === "removed" ? "purge" : stop));
    if (stop === "removed") assert.equal(await q.count(), 0);
    await run(f.worker());
    assert.equal((await f.snapshot()).position.sequence, before + 1);
    await finished(f, end);
    assert.deepEqual([await h.present(), await q.count()], [false, 0]);
    await shut(f, root);
    if (stop !== "complete") await write(f.world, (head, docs) => admitMember(head, docs, { person: root.owner, fresh: hex(900 + index) }, new Map()), admitMemberDocuments);
  }
});

const grows = readCell(async f => {
  const root = await f.agent("growing_read"), other = await f.siblingRoot(root, ["session.growing"]);
  const q = await queued(f, root, "growing"), peer = await queued(f, await neighbour(f), "peer");
  const [client, next] = await Promise.all([f.dial(root), f.dial(other)]), first = await f.cut(97, [root], { readSteps: true });
  const worker = f.worker();
  await run(worker);
  assert.match(worker.held().get(root.lifecycleUid) ?? "", /reads of a member/);
  assert.equal(await q.count(), 1);
  await next.flush();
  const end = await ended(f, 98, [other]);
  await run(worker);
  await finished(f, first); await finished(f, end);
  await shut(f, root); await shut(f, other);
  await until(() => client.isClosed() || undefined, "superseded connection closed");
  await until(() => next.isClosed() || undefined, "second connection closed");
  assert.deepEqual(await Promise.all([q.count(), peer.count()]), [0, 1]);
});

const ownership = readCell(async f => {
  const missing = await f.agent("missing_uid"), broken = await f.agent("bad_uid"), foreign = await f.agent("foreign_uid"), control = await neighbour(f);
  const targets = [missing, broken, foreign];
  const { witness } = await provisionServiceCallout(f.world, f.owner.owner);
  const service = { ...witness.principal, credentialId: witness.rootCredentialId, scope: [] };
  const clients = await Promise.all([...targets, control].map(f.dial));
  const readers = await Promise.all([...targets, control].map((row, i) => history(f, row, clients[i]!)));
  const { recordsKv } = registryStores(f.registry), keys = targets.map(row => uidReservationKey(row.lifecycleUid));
  // The missing-UID arm has a root under a fresh UID for which no reservation was made.
  const missingUid = mintLifecycleUid(), source = await f.row(missing);
  assert(source);
  await f.authKv.create(credRowKey(missingUid, missing.credentialId), Buffer.from(JSON.stringify({ ...source, lifecycleUid: missingUid })));
  const [pair] = await listConnectionRecords(registryScanner(f.registry), missing.lifecycleUid, missing.credentialId, f.registry.space);
  assert(pair);
  const connection = await f.authKv.get(connectionRecordKey(missing.lifecycleUid, missing.credentialId, pair.serverId, pair.cid));
  assert(connection?.operation === "PUT");
  await f.authKv.create(connectionRecordKey(missingUid, missing.credentialId, pair.serverId, pair.cid), connection.value);
  assert.equal(await recordsKv.get(uidReservationKey(missingUid)), null);
  await recordsKv.put(keys[1]!, Buffer.from("{"));
  await recordsKv.put(keys[2]!, Buffer.from(JSON.stringify({ owner: control.owner, actor: control.actor, mintedBy: "fixture" })));
  const affected = [{ ...missing, lifecycleUid: missingUid }, broken, foreign, service];
  const queues = await Promise.all([...affected, control].map((row, i) => queued(f, row, `reservation${i}`)));
  const id = await ended(f, 99, affected), worker = f.worker();
  await run(worker);
  assert.equal(worker.held().size, 4);
  assert.match(worker.held().get(missingUid) ?? "", /^consumer: UID reservation missing/);
  await shut(f, affected[0]!);
  await until(() => clients[0]!.isClosed() || undefined, "missing reservation's connection closed");
  await Promise.all(clients.slice(1).map(client => client.flush()));
  assert.match(worker.held().get(broken.lifecycleUid) ?? "", /reservation|JSON/i);
  assert.match(worker.held().get(foreign.lifecycleUid) ?? "", /holder differs from UID reservation/);
  assert.match(worker.held().get(service.lifecycleUid) ?? "", /immutable service custody/);
  assert.deepEqual(await Promise.all(queues.map(q => q.count())), [1, 1, 1, 1, 1]);
  assert.deepEqual(await Promise.all(readers.map(h => h.present())), [true, true, true, true]);
  assert.deepEqual(await Promise.all(targets.map(async row => (await f.row(row))?.state)), ["active", "active", "active"]);
  const serviceRow = await f.authKv.get(credRowKey(service.lifecycleUid, service.credentialId));
  assert(serviceRow?.operation === "PUT" && JSON.parse(Buffer.from(serviceRow.value).toString("utf8")).state === "active");
  await active(f, id);
});

const brokerFailures = readCell(async f => {
  const faults = await Promise.all(["delete", "purge", "count"].map(name => f.agent(name)));
  const controls = await Promise.all(Array.from({ length: 10 }, (_, i) => f.agent(`control${i}`)));
  const all = [...faults, ...controls];
  const queues = await Promise.all(all.map((row, i) => queued(f, row, `fault${i}`)));
  const id = await ended(f, 100, all);
  const counts = [0, 0, 0];
  const fault = async <T>(index: number, label: string, operation: () => Promise<T>): Promise<T> => {
    counts[index] = (counts[index] ?? 0) + 1;
    if (counts[index] === 1) throw new Error(`${label} refused`);
    if (counts[index] === 2) return pending();
    return operation();
  };
  const removal: ReadRemoval = {
    ...f.removal,
    readers: target => target.actor === "delete" ? fault(0, "delete", () => f.removal.readers(target)) : f.removal.readers(target),
    async dropCopies(target, last) {
      if (target.actor === "purge") return fault(1, "purge", () => f.removal.dropCopies(target, last));
      const remaining = await f.removal.dropCopies(target, last);
      if (target.actor === "count") return fault(2, "count", async () => remaining);
      return remaining;
    },
  };
  const w = f.worker({ removal });
  w.wake();
  await until(() => faults.every((root, i) => w.held().get(root.lifecycleUid)?.includes(`${["delete", "purge", "count"][i]} refused`)) || undefined, "three initial broker refusals");
  await until(async () => (await f.document(id)).obligations.filter(row => row.mark.state === "closed").length === 10 || undefined, "ten unaffected lifecycles");
  await active(f, id);
  await until(() => faults.every(root => w.held().get(root.lifecycleUid)?.includes("timed out")) || undefined, "three timed-out broker calls", 32_000);
  await settled(f, id, 20_000);
  assert.deepEqual(counts, [3, 3, 3]);
  assert((await Promise.all(queues.map(q => q.count()))).every(n => n === 0));
  await finished(f, id, 13);
});

const grants = readCell(async f => {
  const a = await f.agent("grants"), b = await neighbour(f), space = f.world.account.space;
  const own = await history(f, a, await f.dial(a)), peer = await history(f, b, await f.dial(b));
  const q = await queued(f, a, "grantcopy"), { account, broker } = f.world;
  const removal = await openAuthorityClient({ space, server: broker.servers,
    dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! }, label: "policy-read-grant-control", noReconnect: true,
    grants: id => readRemovalGrants(space, id, a), log: () => {} });
  try {
    const { state } = await f.world.observer.log.manager.streams.info(q.stream);
    const blocked = async (subject: string, body: object) => {
      await assert.rejects(removal.nc.request(subject, JSON.stringify(body), { timeout: 500 }), /timeout|permission|no responders/i);
    };
    await blocked(`$JS.API.CONSUMER.DELETE.${chatStream(space)}.${chatHistDurable(b.owner, b.actor, b.lifecycleUid)}`, {});
    await blocked(`$JS.API.DIRECT.GET.${q.stream}`, { seq: state.last_seq });
    await blocked(`$JS.API.STREAM.MSG.GET.${q.stream}`, { seq: state.last_seq });
    await blocked(`$JS.API.CONSUMER.MSG.NEXT.${q.stream}.${q.name}`, { batch: 1 });
    await blocked(q.subject, { marker: "denied" });
    const manager = await jetstreamManager(removal.nc);
    assert(await manager.consumers.delete(own.stream, own.reader));
    assert.equal(await own.present(), false);
    assert.equal(await peer.present(), true);
    assert.equal(await q.count(), 1);
    assert.deepEqual(readRemovalGrants(space, removal.connId, a).publish.length, 7);
  } finally { await removal.close(); }
});

const noCredential = readCell(async f => {
  const grant = managed(f.world, f.owner.owner, "exchange_child"), person = await f.root(f.owner), agent = await f.root(grant);
  const end = await planEnd(f, 101, [person, agent]), control = f.other;
  let probes = 0;
  await withHttp(f.world, async routes => {
    const requests = [{ idpToken: await routes.proof(f.owner.name), actor: f.owner.actor }, { owner: grant.owner, actor: grant.actor, actorToken: grant.actorToken }];
    const sibling = { idpToken: await routes.proof(control.name), actor: control.actor };
    const refuse = async (status: number) => {
      const before = await authImage(f.world);
      for (const request of requests) {
        const reply = await routes.post(request);
        const body = await reply.json() as { error?: string; token?: string; code?: string };
        assert.equal(reply.status, status, JSON.stringify(body));
        assert.equal(body.token, undefined);
        if (status === 503) assert.equal(body.code, "FENCED");
        else assert.match(body.error ?? "", /isn't a member/);
        probes++;
      }
      assert.deepEqual(await authImage(f.world), before);
      assert.equal((await routes.post(sibling)).status, 200);
    };
    await refuse(503);
    await end.commit();
    await wait(2_000);
    await refuse(401);
    const worker = f.worker({ trustedReader: async () => false });
    await run(worker);
    for (const row of [person, agent]) {
      const saved = await f.world.observer.policy.readRun(row.lifecycleUid);
      assert(saved.status === "read" && saved.run.step === "purge");
    }
    await refuse(401);
    await worker.close();
    await run(f.worker());
    await finished(f, end.changeId, 2);
    await refuse(401);
  });
  assert.equal(probes, 8);
  await shut(f, person); await shut(f, agent);
  const scanner = registryScanner(f.registry);
  for (const root of [person, agent]) assert.deepEqual((await scanner.scanCredentialFamily(root.lifecycleUid)).map(row => row.key), [credRowKey(root.lifecycleUid, root.credentialId)]);
});

const cost = readCell(async f => {
  const peer = await queued(f, await neighbour(f), "control");
  for (const [index, count] of [1, 20].entries()) {
    const roots = await Promise.all(Array.from({ length: count }, (_, i) => f.agent(`size${index}_${i}`)));
    const queues = roots.map(root => handoff(f, root)), copies = count === 1 ? 300 : 1;
    await Promise.all(queues.map(async (queue, j) => {
      await queue.provision();
      await queue.push(Array.from({ length: copies }, (_, i) => `copy${j}_${i}`));
      assert.equal(await queue.count(), copies);
    }));
    const id = await ended(f, 102 + index, roots);
    let requests = 0;
    const removal: ReadRemoval = {
      readers: target => { requests++; return f.removal.readers(target); },
      handoffEnd: target => { requests++; return f.removal.handoffEnd(target); },
      dropCopies: (target, last) => { requests++; return f.removal.dropCopies(target, last); },
    };
    const before = f.world.tagged.writer.nc.stats().outMsgs, start = performance.now();
    await run(f.worker({ removal }));
    console.log(`POLICY-READ-STEPS copies=${copies * count} lifecycles=${count} policy_requests=${f.world.tagged.writer.nc.stats().outMsgs - before} removal_calls=${requests} duration_ms=${Math.round(performance.now() - start)}`);
    await finished(f, id, count);
    assert.deepEqual(await Promise.all(queues.map(q => q.count())), Array(count).fill(0));
    if (count === 1) await joins(f);
  }
  assert.equal(await peer.count(), 1);
});

const dormant: ReleaseCell = async () => {
  const dir = new URL("../src/", import.meta.url), src = readdirSync(dir).filter(name => name.endsWith(".ts"));
  const users = (module: string) => src.filter(name => readFileSync(new URL(name, dir), "utf8").includes(`"./${module}.js"`));
  assert(src.includes("policy-read-steps.ts") && src.includes("channel-tag-enforcement.ts"));
  assert.deepEqual(users("policy-read-steps"), ["channel-tag-enforcement.ts"]);
  assert.deepEqual(users("channel-tag-enforcement"), []);
};

export const readCells: readonly [string, ReleaseCell][] = [
  ["old history readers go on both rails and the neighbour still reads", readers],
  ["an absent plugin stream and an already absent history reader settle", absentReaders],
  ["the ended queue empties and the neighbour keeps copies and acknowledgements", queue],
  ["one end removes reads for the person, agent and chat session", allKinds],
  ["reader refusal, exception and timeout hold until it confirms", readerConfirmation],
  ["a transfer begun before commit drains before cutoff and purge", moving],
  ["admission between membership reads preserves the queue", rejoined],
  ["a remaining member loses their reader and holds at purge", memberReads],
  ["restarts from every durable step and after removal settle once", crashes],
  ["a growing purge record starts over and includes the second root", grows],
  ["unproved lifecycle ownership leaves the streams untouched", ownership],
  ["refused or timed-out removal holds without delaying other lifecycles", brokerFailures],
  ["the removal credential cannot read messages; its purge filter is enforced by code", grants],
  ["intent and ended exchanges refuse without issuing roots or bearers", noCredential],
  ["measure a 300-copy queue and an end with 20 lifecycles", cost],
  ["read removal and enforcement stay dormant", dormant],
];
