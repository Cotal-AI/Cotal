// Run on Linux with nats-server on PATH: pnpm exec tsx implementations/auth/smoke/credential-reissue-rehearsal.ts
// Add --overlap to bind a replacement on the same lifecycle before stopping the old endpoint.
// The coordinated rewrite of child rows is rehearsal policy, not a shipped access-rules command.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { jetstreamManager } from "@nats-io/jetstream";
import { decodeJwt } from "jose";
import { connect, PermissionViolationError, type Msg, type NatsConnection } from "@nats-io/transport-node";
import {
  CotalEndpoint, dmDurable, dmStream, dlvDurable, dlvStream, chatSubject, livenessServeFilter,
  mintCreds, mintLifecycleUid, newIdentity, provisionAgentDurables, seedChannelRegistry,
  setupSpaceStreams, standaloneConnectOpts, type CotalMessage, type Delivery, type MessageMeta, type PresenceEvent,
} from "@cotal-ai/core";
import { deriveOwnerToken, grantActor, grantManagedActor, newActorToken } from "../src/index.js";
import { makeDeliveryAdminHolderEvictor } from "../src/barrier-evict.js";
import { bootDeliveryDaemon } from "../../manager/smoke/_boot-delivery.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { startReissueAuthority } from "./_credential-reissue-authority.js";

const COUNT = 50;
const WIDTH = 8;
const REQUESTS = WIDTH;
const CHANNELS = ["durable", "live"];
const REMOVED = "spare";
const owner = deriveOwnerToken("rehearsal only, never a real owner secret", "fixture");
const parent = `${owner}.parent`;
const round = (n: number) => Math.round(n * 10) / 10;

async function limited<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(items.length, WIDTH) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i]!);
    }
  });
  const settled = await Promise.allSettled(workers);
  for (const result of settled) if (result.status === "rejected") throw result.reason;
  return out;
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 12_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await check())) {
    assert.ok(performance.now() < deadline, `timed out waiting for ${what}`);
    await sleep(20);
  }
}

function readUsage(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const rss = /^VmRSS:\s+(\d+) kB$/m.exec(status);
  assert.ok(rss, `RSS unavailable for PID ${pid}`);
  return { ticks: Number(fields[11]) + Number(fields[12]), rssKiB: Number(rss[1]) };
}

function sampleUsage(authorityPid: number, brokerPid: number) {
  const ticksPerSecond = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
  assert.ok(ticksPerSecond > 0);
  const start = performance.now();
  const series = [authorityPid, brokerPid].map(pid => {
    const baseline = readUsage(pid);
    return { pid, baseline, latest: baseline, peakRssKiB: baseline.rssKiB };
  });
  const sample = () => {
    for (const p of series) {
      p.latest = readUsage(p.pid);
      p.peakRssKiB = Math.max(p.peakRssKiB, p.latest.rssKiB);
    }
  };
  const timer = setInterval(sample, 25);
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
      sample();
      const windowMs = performance.now() - start;
      const summarize = ({ baseline, latest, peakRssKiB }: typeof series[number]) => {
        const cpuMs = (latest.ticks - baseline.ticks) * 1000 / ticksPerSecond;
        return { cpuMs, averageCpuPercent: round(100 * cpuMs / windowMs), startRssKiB: baseline.rssKiB, peakRssKiB, endRssKiB: latest.rssKiB };
      };
      return { windowMs: round(windowMs), authority: summarize(series[0]!), broker: summarize(series[1]!) };
    },
    cancel() { clearInterval(timer); },
  };
}

async function openFixture() {
  const fx = await startHostedAuthFixture("credential-reissue", 1);
  const a = fx.accounts[0]!;
  const { space, auth, stateDir, sentinelCreds } = a;
  const servers = fx.servers;
  const resources: (() => Promise<unknown>)[] = [fx.close];
  async function close() {
    const errors: unknown[] = [];
    for (const dispose of resources.reverse()) {
      try { await dispose(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "fixture cleanup failed");
  }
  try {
    const creds = await mintCreds(auth, newIdentity(), "provisioner");
    await setupSpaceStreams({ servers, space, creds });
    await seedChannelRegistry({ servers, space, creds, file: { defaults: { replay: false }, channels: {
      durable: { deliveryClass: "durable" }, live: { deliveryClass: "live" }, spare: { deliveryClass: "live" },
    } } });
    const ephemeral = { space, servers, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false };
    const provisioner = new CotalEndpoint({ ...ephemeral, creds, card: { name: "provisioner", kind: "endpoint" } });
    resources.push(() => provisioner.stop());
    await provisioner.start();
    const inspector = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }) });
    resources.push(() => inspector.close());
    const jsm = await jetstreamManager(inspector);
    const delivery = await bootDeliveryDaemon({ space, servers, auth, reloadStoreIdentity: a.store.identity });
    resources.push(delivery.stop);
    const authority = await startReissueAuthority(a, servers);
    resources.push(authority.close);
    const sender = new CotalEndpoint({ ...ephemeral, creds: await mintCreds(auth, newIdentity(), "operator"), card: { name: "sender", kind: "endpoint" } });
    resources.push(() => sender.stop());
    await sender.start();
    const supervisor = await connect({ servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "supervisor"), tls: false }) });
    resources.push(() => supervisor.close());
    const evict = makeDeliveryAdminHolderEvictor({ space, server: servers, dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed! }, log: console.error });
    async function observePresence() {
      const observer = new CotalEndpoint({ ...ephemeral, watchPresence: true, creds: await mintCreds(auth, newIdentity(), "observer"),
        card: { name: "presence-observer", kind: "endpoint" } });
      resources.push(() => observer.stop());
      await observer.start();
      return observer;
    }
    return { resources, close, space, servers, stateDir, sentinelCreds, brokerPid: fx.brokerPid, provisioner, jsm, authority, sender, supervisor, evict, observePresence };
  } catch (error) {
    await close();
    throw error;
  }
}

type Fixture = Awaited<ReturnType<typeof openFixture>>;
function makeAgent(index: number, publish: string[]) {
  const actor = `worker${index + 1}`;
  const lifecycleUid = mintLifecycleUid();
  const { actorToken, tokenHash } = newActorToken();
  const grant = { owner, actor, parent, lifecycleUid, tokenHash, custody: { kind: "foreground" as const }, scope: [], allowSubscribe: CHANNELS, allowPublish: publish };
  return {
    actorToken, grant, principal: `${owner}.${actor}`, received: new Map<string, number>(),
    ep: undefined as CotalEndpoint | undefined, nc: undefined as NatsConnection | undefined,
    dropped: undefined as Promise<void> | undefined, rejoinMs: undefined as number | undefined,
    offlineMs: undefined as number | undefined, failure: undefined as string | undefined,
  };
}
type Agent = ReturnType<typeof makeAgent>;

async function exchange(fx: Fixture, a: Agent) {
  const res = await fetch(`${fx.authority.url}/exchange`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${fx.authority.cap}` },
    body: JSON.stringify({ owner, actor: a.grant.actor, actorToken: a.actorToken }), signal: AbortSignal.timeout(10_000),
  });
  const body = await res.json() as { token?: string; error?: string };
  return { status: res.status, ...body };
}

type BindOptions = { registerPresence?: boolean; onDelivery?: (key: string, delivery: Delivery) => boolean };

async function bind(fx: Fixture, a: Agent, bearer: string, cutover?: () => number, opts?: BindOptions) {
  const { actor, lifecycleUid } = a.grant;
  const ep = new CotalEndpoint({
    space: fx.space, servers: fx.servers, bearer, sentinelCreds: fx.sentinelCreds, lifecycleUid,
    channels: CHANNELS, registerPresence: opts?.registerPresence ?? false, watchPresence: false, watchChannels: false,
    card: { owner, actor, name: actor, kind: "agent" }, onConnection: nc => { a.nc = nc; },
  });
  fx.resources.push(() => ep.stop());
  a.ep = ep;
  ep.on("error", (error: Error) => {
    if (!/permission violation|connection closed/i.test(error.message)) console.error(`${actor}: ${error.message}`);
  });
  ep.on("message", (m: CotalMessage, d: Delivery, meta: MessageMeta) => {
    const key = m.parts.find(p => p.kind === "text")?.text;
    if (key && !meta.historical && (!key.startsWith("durable-") || d.durable))
      a.received.set(key, (a.received.get(key) ?? 0) + 1);
    if (!key || !opts?.onDelivery?.(key, d)) d.ack();
  });
  await ep.start();
  await a.nc!.flush();
  if (cutover) {
    a.dropped = new Promise<void>((resolve, reject) => {
      ep.on("transport", ({ connected }) => {
        if (connected || a.offlineMs !== undefined) return;
        a.offlineMs = cutover();
        // Keep the old credential offline while the authority verifies the sweep. The fixture
        // later starts a new transport for the same lifecycle, which is not a harness respawn.
        void ep.stop().then(resolve, reject);
      });
    });
    void a.dropped.catch(() => {});
  }
}

async function positions(fx: Fixture, agents: Agent[]) {
  return limited(agents, async a => {
    const { actor, lifecycleUid } = a.grant;
    const dm = await fx.jsm.consumers.info(dmStream(fx.space), dmDurable(owner, actor, lifecycleUid));
    const dlv = await fx.jsm.consumers.info(dlvStream(fx.space), dlvDurable(owner, actor, lifecycleUid));
    return [dm, dlv].map(i => ({ created: i.created, ackFloor: i.ack_floor.stream_seq }));
  });
}

async function sendMarkers(fx: Fixture, agents: Agent[], stage: string) {
  await fx.sender.multicast(`live-${stage}`, { channel: "live" });
  await fx.sender.multicast(`durable-${stage}`, { channel: "durable" });
  await limited(agents, a => fx.sender.unicast(a.principal, `dm-${stage}`));
}

async function checkPublishGrant(fx: Fixture, a: Agent, expect: "allowed" | "denied") {
  const nc = a.nc!;
  const subject = chatSubject(fx.space, owner, a.grant.actor, REMOVED);
  const status = nc.status() as ReturnType<NatsConnection["status"]> & { stop(): void };
  let denied = false;
  const watching = (async () => {
    for await (const event of status) {
      if (event.type === "error" && event.error instanceof PermissionViolationError && event.error.subject === subject) denied = true;
    }
  })();
  try {
    nc.publish(subject, new Uint8Array());
    await nc.flush();
    if (expect === "denied") await until(() => denied, `broker publish denial for ${a.grant.actor}`);
    else assert.ok(!denied && !nc.isClosed(), `original publish grant denied for ${a.grant.actor}`);
  } finally {
    status.stop();
    await watching;
  }
}

async function armedRequests(fx: Fixture, agents: Agent[]) {
  const held: Msg[] = [];
  const sub = fx.supervisor.subscribe(livenessServeFilter(fx.space, "manager"), {
    callback: (err, msg) => { if (err) throw err; held.push(msg); },
  });
  fx.resources.push(async () => { sub.unsubscribe(); });
  await fx.supervisor.flush();
  let completed = 0;
  const requests = Promise.all(agents.slice(0, REQUESTS).map(a => a.ep!.probeLiveness("manager", 20_000)
    .then(outcome => { completed++; return outcome.responder; }, (error: Error) => { completed++; return error.message; })));
  await until(() => held.length === REQUESTS, "all pending request arrivals");
  return {
    finish: async () => {
      const finishedBeforeReply = completed;
      for (const msg of held) msg.respond(JSON.stringify({ plane: "manager", responder: "bound" }));
      await fx.supervisor.flush();
      const results = await requests;
      assert.equal(held.length, REQUESTS, "a pending request was automatically replayed");
      return { attempted: REQUESTS, finishedBeforeReply, results };
    },
  };
}

async function run() {
  const fx = await openFixture();
  let sampler: ReturnType<typeof sampleUsage> | undefined;
  try {
    const original = [...CHANNELS, REMOVED];
    const agents = Array.from({ length: COUNT }, (_, i) => makeAgent(i, original));
    const parentRow = { owner, actor: "parent", scope: ["spawn"], allowSubscribe: CHANNELS };
    grantActor(fx.stateDir, { ...parentRow, allowPublish: original });
    let start = 0;
    const elapsed = () => performance.now() - start;
    await limited(agents, async a => {
      grantManagedActor(fx.stateDir, a.grant);
      await provisionAgentDurables(fx.provisioner, a.grant, { subscribe: CHANNELS });
      const initial = await exchange(fx, a);
      assert.ok(initial.token, `initial exchange for ${a.grant.actor}: ${initial.status} ${initial.error}`);
      await bind(fx, a, initial.token, elapsed);
      await checkPublishGrant(fx, a, "allowed");
    });
    await sendMarkers(fx, agents, "before");
    const seen = (a: Agent, stage: string) => ["live", "dm", "durable"].every(kind => a.received.has(`${kind}-${stage}`));
    await until(() => agents.every(a => seen(a, "before")), "all original live, durable, and DM markers");
    const before = await positions(fx, agents);
    assert.ok(before.every(pair => pair.every(p => p.ackFloor > 0)), "initial consumer ack floors must be nonzero");
    const requests = await armedRequests(fx, agents);
    assert.ok(agents.every(a => a.offlineMs === undefined), "an endpoint dropped before the cutover");
    sampler = sampleUsage(fx.authority.pid, fx.brokerPid);
    start = performance.now();
    grantActor(fx.stateDir, { ...parentRow, allowPublish: CHANNELS });
    const commitMs = elapsed();
    const evictions = await fx.evict(agents.map(a => a.principal));
    const verifiedMs = elapsed();
    assert.ok(evictions.every(e => e.verifiedGone && e.scanComplete && e.remaining === 0 && e.kicked === 1), JSON.stringify(evictions.filter(e => !e.verifiedGone || e.kicked !== 1)));
    await until(() => agents.every(a => a.offlineMs !== undefined), "all 50 disconnects");
    await limited(agents, async a => { await a.dropped; });
    const requestResults = await requests.finish();
    const offlinePositions = await positions(fx, agents);
    assert.deepEqual(offlinePositions, before, "consumer creation times and ack floors must survive eviction unchanged");
    const refused = await limited(agents, a => exchange(fx, a));
    assert.ok(refused.every(r => !r.token && (r.status === 429 || r.status === 401 && r.error?.includes("exceeds its spawner's CURRENT grant"))),
      "parent-only change did not refuse all fresh exchanges");
    assert.ok(refused.some(r => r.status === 401), "the parent change must produce a specific containment refusal, not just throttling");
    await sendMarkers(fx, agents, "offline");
    for (const a of agents) grantManagedActor(fx.stateDir, { ...a.grant, allowPublish: CHANNELS });
    const releaseMs = elapsed();
    await limited(agents, async a => {
      try {
        const replacement = await exchange(fx, a);
        assert.ok(replacement.token, `replacement exchange: ${replacement.status} ${replacement.error}`);
        await bind(fx, a, replacement.token);
        a.rejoinMs = elapsed();
      } catch (error) {
        a.failure = (error as Error).message;
      }
    });
    const usage = sampler.stop();
    sampler = undefined;
    const back = agents.filter(a => a.rejoinMs !== undefined);
    await limited(back, a => checkPublishGrant(fx, a, "denied"));
    await sendMarkers(fx, back, "after");
    await until(() => back.every(a => seen(a, "after") && a.received.has("dm-offline") && a.received.has("durable-offline")), "post-cutover and offline durable markers");
    await until(async () => (await positions(fx, agents)).every((pair, i) => pair.every((p, j) => p.ackFloor > before[i]![j]!.ackFloor)),
      "durable acknowledgments of post-cutover delivery");
    const after = await positions(fx, agents);
    const kept = before.map((pair, i) => pair.map((p, j) => {
      const q = after[i]?.[j];
      return !!q && q.created === p.created && q.ackFloor > p.ackFloor;
    }));
    const received = (key: string) => agents.filter(a => a.received.has(key)).length;
    const recoveries = back.map(a => a.rejoinMs!).sort((a, b) => a - b);
    const first = recoveries[0], last = recoveries.at(-1);
    const result = {
      agents: COUNT, concurrency: WIDTH, commitMs: round(commitMs), verifiedMs: round(verifiedMs), releaseMs: round(releaseMs),
      recovered: back.length, failures: agents.filter(a => a.failure).map(a => ({ actor: a.grant.actor, failure: a.failure })),
      parentOnlyRefused: refused.length, parentOnlyResponses: refused.reduce<Record<number, number>>((acc, r) => { acc[r.status] = (acc[r.status] ?? 0) + 1; return acc; }, {}),
      newApprovals: 0, firstMs: first === undefined ? null : round(first), lastMs: last === undefined ? null : round(last),
      spreadMs: first === undefined || last === undefined ? null : round(last - first),
      perAgentMs: agents.map(a => ({ actor: a.grant.actor, offline: round(a.offlineMs!), reconnected: a.rejoinMs === undefined ? null : round(a.rejoinMs) })),
      liveMissed: COUNT - received("live-offline"), dmRecovered: received("dm-offline"), durableRecovered: received("durable-offline"),
      dmPositionsKept: kept.filter(p => p[0]).length, durablePositionsKept: kept.filter(p => p[1]).length,
      requests: requestResults, usage,
    };
    console.log(JSON.stringify(result));
    assert.equal(result.recovered, COUNT);
    assert.equal(result.liveMissed, COUNT);
    assert.equal(result.dmPositionsKept, COUNT);
    assert.equal(result.durablePositionsKept, COUNT);
    assert.equal(requestResults.finishedBeforeReply, REQUESTS);
    assert.ok(requestResults.results.every(r => r === "unknown"));
  } finally {
    sampler?.cancel();
    await fx.close();
  }
}

function rootId(bearer: string): string {
  const { act } = decodeJwt(bearer);
  return (act as { credentialId: string }).credentialId;
}

async function overlap() {
  const fx = await openFixture();
  try {
    const observer = await fx.observePresence();
    const events: PresenceEvent[] = [];
    observer.on("presence", (event: PresenceEvent) => { events.push(event); });
    const original = [...CHANNELS, REMOVED];
    const parentRow = { owner, actor: "parent", scope: ["spawn"], allowSubscribe: CHANNELS };
    grantActor(fx.stateDir, { ...parentRow, allowPublish: original });
    const pairs = Array.from({ length: COUNT }, (_, i) => ({
      old: makeAgent(i, original), next: undefined as Agent | undefined, root: "", oldCid: 0,
      readyMs: 0, closedMs: 0, lastWideProbeMs: 0,
    }));
    const withheld = new Map<string, Delivery>();
    await limited(pairs, async p => {
      const { old } = p;
      grantManagedActor(fx.stateDir, old.grant);
      await provisionAgentDurables(fx.provisioner, old.grant, { subscribe: CHANNELS });
      const initial = await exchange(fx, old);
      assert.ok(initial.token, `first exchange: ${initial.status} ${initial.error}`);
      p.root = rootId(initial.token);
      assert.ok(p.root);
      p.next = { ...old, received: new Map() };
      await bind(fx, old, initial.token, undefined, { registerPresence: true, onDelivery: (key, d) => {
        if (old !== pairs[0]!.old || !d.durable || !/^(dm|durable)-(ack|redelivery)$/.test(key)) return false;
        withheld.set(key, d);
        return true;
      } });
      p.oldCid = old.nc!.info!.client_id!;
    });
    const probe = pairs[0]!;
    for (const marker of ["ack", "redelivery"]) {
      await fx.sender.unicast(probe.old.principal, `dm-${marker}`);
      await fx.sender.multicast(`durable-${marker}`, { channel: "durable" });
      await until(() => withheld.has(`dm-${marker}`) && withheld.has(`durable-${marker}`), `old endpoint holding both ${marker} copies`);
    }
    const [beforeAck] = await positions(fx, [probe.old]);
    const findPresence = (p: typeof probe) => observer.getRoster().find(r => r.card.id === p.old.principal);
    await until(() => pairs.every(p => findPresence(p)?.status === "idle"), "initial live presence");
    const oldSince = findPresence(probe)!.statusSince!;
    assert.ok(oldSince > 0);
    events.length = 0;
    const hold = await armedRequests(fx, pairs.map(p => p.old));

    const started = performance.now();
    const elapsed = () => performance.now() - started;
    grantActor(fx.stateDir, { ...parentRow, allowPublish: CHANNELS });
    for (const p of pairs) grantManagedActor(fx.stateDir, { ...p.old.grant, allowPublish: CHANNELS });
    const policyMs = elapsed();
    const samples: { key: string; pairs: typeof pairs }[] = [];
    for (let i = 0; i < pairs.length; i += WIDTH) {
      const batch = pairs.slice(i, i + WIDTH);
      await limited(batch, async p => {
        const { old, next } = p;
        const replacement = await exchange(fx, old);
        assert.ok(replacement.token, `overlap exchange: ${replacement.status} ${replacement.error}`);
        assert.equal(rootId(replacement.token), p.root, "this must be fresh broker material on the same ledger root");
        await bind(fx, next!, replacement.token, undefined, { registerPresence: true });
        p.readyMs = elapsed();
        assert.ok(!old.nc!.isClosed() && !next!.nc!.isClosed() && next!.nc!.info!.client_id !== p.oldCid,
          "both physical connections must be open with different broker connection IDs");
        // The broker acks this write on the old connection after the new one has bound.
        await old.ep!.multicast("old grant still works", { channel: REMOVED });
        p.lastWideProbeMs = elapsed();
      });
      // One marker per batch, while both sets of subscriptions are flushed.
      const key = `live-overlap-${i / WIDTH}`;
      samples.push({ key, pairs: batch });
      await fx.sender.multicast(key, { channel: "live" });
      if (i === 0) {
        for (const marker of ["dm-ack", "durable-ack"]) withheld.get(marker)!.ack();
        await probe.old.nc!.flush();
      }
      await limited(batch, async p => {
        await p.old.ep!.stop();
        p.closedMs = elapsed();
      });
    }
    const lastReadyMs = Math.max(...pairs.map(p => p.readyMs));
    const requests = await hold.finish();
    const [afterAck] = await positions(fx, [probe.old]);
    assert.ok(afterAck!.every((p, i) => p.created === beforeAck![i]!.created && p.ackFloor > beforeAck![i]!.ackFloor),
      "old connection acks advance both shared consumers without recreating them");
    const agents = new Set(pairs.map(p => p.old.principal));
    const hasEvent = (type: PresenceEvent["type"], p: typeof probe) => events.some(e => e.type === type && e.presence.card.id === p.old.principal);
    await until(() => pairs.every(p => hasEvent("offline", p) && hasEvent("join", p)), "old graceful stops and replacement heartbeats through roster watch");
    const newSince = findPresence(probe)!.statusSince!;
    const marker = "live-after-overlap";
    await fx.sender.multicast(marker, { channel: "live" });
    await until(() => pairs.every(p => p.next!.received.has(marker)), "all replacement-only live subscriptions");
    await limited(pairs, p => checkPublishGrant(fx, p.next!, "denied"));

    // Wait for native ack timeout, not a fixture NAK or republish. The surviving puller should see
    // both messages that the retired puller already saw and left outstanding.
    const ackWait = Math.max(...[...withheld.values()].map(d => d.redelivery?.ackWaitMs ?? 0));
    assert.ok(ackWait > 0);
    await until(() => probe.next!.received.has("dm-redelivery") && probe.next!.received.has("durable-redelivery"),
      "native redelivery to the replacement after the old puller closed", ackWait + 10_000);
    const exposed = pairs.map(p => p.lastWideProbeMs);
    const closed = pairs.map(p => p.closedMs);
    const overlaps = pairs.map(p => p.closedMs - p.readyMs);
    const liveCounts = samples.flatMap(s => s.pairs.map(p => (p.old.received.get(s.key) ?? 0) + (p.next!.received.get(s.key) ?? 0)));
    const result = {
      agents: COUNT, policyMs: round(policyMs), lastReadyMs: round(lastReadyMs), lastOldClosedMs: round(Math.max(...closed)),
      oldWriteSucceededMs: [round(Math.min(...exposed)), round(Math.max(...exposed))],
      oldClosedMs: [round(Math.min(...closed)), round(Math.max(...closed))],
      readyToOldClosedMs: [round(Math.min(...overlaps)), round(Math.max(...overlaps))],
      liveMissed: liveCounts.filter(n => n === 0).length,
      liveExtraCopies: liveCounts.reduce((n, count) => n + Math.max(0, count - 1), 0), requests,
      offlineEvents: events.filter(e => e.type === "offline" && agents.has(e.presence.card.id)).length,
      joinEvents: events.filter(e => e.type === "join" && agents.has(e.presence.card.id)).length,
      statusSinceRebased: newSince > oldSince, ackWaitMs: ackWait,
      durableProbes: ["dm-ack", "durable-ack", "dm-redelivery", "durable-redelivery"]
        .map(key => ({ key, old: probe.old.received.get(key) ?? 0, replacement: probe.next!.received.get(key) ?? 0 })),
    };
    console.log(JSON.stringify(result));
    assert.equal(result.liveMissed, 0);
    assert.equal(result.liveExtraCopies, COUNT);
    assert.deepEqual(result.durableProbes.map(p => [p.old, p.replacement]), [[1, 0], [1, 0], [1, 1], [1, 1]]);
    assert.equal(requests.finishedBeforeReply, REQUESTS);
    assert.ok(requests.results.every(r => r === "unknown"));
    assert.equal(result.statusSinceRebased, true);
  } finally {
    await fx.close();
  }
}

assert.equal(process.platform, "linux", "the credential rehearsal runs on Linux");
if (process.argv.includes("--overlap")) await overlap();
else await run();
