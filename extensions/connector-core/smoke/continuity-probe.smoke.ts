/**
 * Continuity probe: what peers and the owner see while a running agent goes through one disruption.
 *
 * A real MeshAgent runs on an authenticated broker with a delivery daemon, so its channel has a
 * stored-copy membership. A peer sends 200 direct messages and 200 channel posts to it, and a third
 * endpoint watches the agent's presence. A host loop surfaces the agent's inbox the way a connector
 * does: it drains what is buffered and acknowledges it. The agent goes through `disrupt`, the one
 * replaceable function below, five times during the stream. Today that is the in-place connection
 * rebuild behind `cotal_reconnect`.
 *
 * The streams send every 20 ms, and every 4 ms while a disruption runs, each send awaited, so the
 * disruption windows hold enough traffic to prove something. Two windows are measured per
 * disruption: the call window (from calling `disrupt` until it returns) and the outage window
 * (from the agent's own transport-down edge to its next bound connection, both public events).
 *
 * Asserted, because today's contract promises it:
 *  - every id the peer sent is surfaced at least once;
 *  - at least 20 of each kind were sent inside the call windows, summed;
 *  - the streams were not used up before the last disruption began;
 *  - the watcher saw no departure record for the agent.
 *  - no acknowledgement fails and no id is surfaced twice, because the rebuild keeps the consumer
 *    that delivered each copy.
 * Reported only: per-disruption counts, the longest stretch between two presence writes, and a
 * presence age-out.
 *
 * The run waits one ack wait after the last send, so a copy whose acknowledgement was lost comes
 * back and is counted as surfaced twice.
 *
 * Run: pnpm smoke:continuity-probe   (needs `nats-server` on PATH; about 80 seconds)
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CotalEndpoint, createSpaceAuth, isReachable, mintCreds, mintLifecycleUid, newIdentity, provisionAgent,
  serverConfig, setupSpaceStreams, type CotalMessage, type PresenceEvent,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { MeshAgent } from "../src/agent.js";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const COUNT = 200;
const INTERVAL_MS = 20;
/** The send interval while a disruption runs. Back to back would use up a 200-message stream in
 *  one rebuild window; five times the pace fills each window and leaves room for all five. */
const BURST_INTERVAL_MS = 4;
/** The send index of the DM stream at which each disruption starts. */
const DISRUPT_AT = [30, 60, 90, 120, 150];
const MIN_IN_WINDOWS = 20;
/** Provisioned DM and delivery durables keep the default ack wait. */
const ACK_WAIT_MS = 60_000;
const TAIL_MS = ACK_WAIT_MS + 10_000;
const SURFACE_EVERY_MS = 50;
const PRESENCE_POLL_MS = 25;

interface ProbeContext { agent: MeshAgent }
interface DisruptionResult { ok: boolean; detail: string }
/** The one thing that happens in the middle of the stream. Replace it to measure another handover. */
type Disruption = (ctx: ProbeContext) => Promise<DisruptionResult>;

const inPlaceRebuild: Disruption = async ({ agent }) => {
  const result = await agent.reconnect();
  return { ok: result.ok && agent.connected, detail: result.message };
};

const disrupt: Disruption = inPlaceRebuild;

type Kind = "dm" | "channel";
interface Sent { id: string; kind: Kind; at: number }

/** Presence of one agent as a watcher sees it. A write is a new `ts`; the poll resolution bounds
 *  how much a gap can be overstated. A departure is an offline record newer than the last write; an
 *  age-out is an offline verdict that carries the last write's own `ts`. */
function watchAgentPresence(watcher: CotalEndpoint, id: string) {
  const seen = { writes: 0, lastTs: 0, longestGapMs: 0, departures: 0, agedOut: 0 };
  let open = true;
  const poll = setInterval(() => {
    const p = watcher.getRoster().find((r) => r.card.id === id);
    if (!p || p.status === "offline" || p.ts === seen.lastTs) return;
    if (seen.lastTs) seen.longestGapMs = Math.max(seen.longestGapMs, p.ts - seen.lastTs);
    seen.lastTs = p.ts;
    seen.writes++;
  }, PRESENCE_POLL_MS);
  watcher.on("presence", (e: PresenceEvent) => {
    if (!open || e.type !== "offline" || e.presence.card.id !== id) return;
    if (e.presence.ts > seen.lastTs) seen.departures++;
    else seen.agedOut++;
  });
  return { seen, stop: () => { open = false; clearInterval(poll); } };
}

/** Whether a disruption is running now, and the paused streams to wake when one starts. */
const pace = { bursting: false, waiting: new Set<() => void>() };
function setBursting(on: boolean): void {
  pace.bursting = on;
  for (const wake of [...pace.waiting]) wake();
}

/** Sends `COUNT` messages, one every `INTERVAL_MS`, or one every `BURST_INTERVAL_MS` while a
 *  disruption runs. Each send is awaited, and the next is timed from the end of the previous one,
 *  so a slow publish or a burst never causes a catch-up rush. */
async function sendStream(kind: Kind, send: (i: number) => Promise<CotalMessage>, sent: Sent[], progress: number[]): Promise<void> {
  let last = 0;
  for (let i = 0; i < COUNT; i++) {
    for (;;) {
      const wait = last + (pace.bursting ? BURST_INTERVAL_MS : INTERVAL_MS) - Date.now();
      if (wait <= 0) break;
      await new Promise<void>((resolve) => {
        const wake = () => { clearTimeout(timer); pace.waiting.delete(wake); resolve(); };
        const timer = setTimeout(wake, wait);
        pace.waiting.add(wake);
      });
    }
    const at = Date.now();
    const msg = await send(i);
    sent.push({ id: msg.id, kind, at });
    progress[0] = i + 1;
    last = Date.now();
  }
}

interface Window { from: number; to: number }
const inside = (at: number, w: Window | undefined) => w !== undefined && at >= w.from && at <= w.to;

/** The agent's outage per disruption, from its public edges: transport down, then bound again. */
function watchOutages(agent: MeshAgent) {
  const outages: Window[] = [];
  let down: number | undefined;
  agent.on("transport", (e: { connected: boolean }) => {
    if (!e.connected && down === undefined) down = Date.now();
  });
  agent.on("connection", (e: { connected: boolean }) => {
    if (e.connected && down !== undefined) {
      outages.push({ from: down, to: Date.now() });
      down = undefined;
    }
  });
  return outages;
}

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = "continuityprobe";
const channel = "general";
const auth = await createSpaceAuth(space);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], {
  transport: { kind: "plaintext" }, port, storeDir: join(dir, "js"),
}));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

const endpoints: CotalEndpoint[] = [];
let agent: MeshAgent | undefined;
let surfacer: ReturnType<typeof setInterval> | undefined;
let presence: ReturnType<typeof watchAgentPresence> | undefined;

async function started(ep: CotalEndpoint): Promise<CotalEndpoint> {
  ep.on("error", () => {});
  endpoints.push(ep);
  await ep.start();
  return ep;
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers, space, creds });
  const manager = await started(new CotalEndpoint({
    space, servers, creds, channels: [], consume: false, watchPresence: false, registerPresence: false,
    card: { name: "provisioner", kind: "endpoint" },
  }));
  const delivery = await started(new CotalEndpoint({
    space, servers, creds: await mintCreds(auth, newIdentity(), "delivery"),
    channels: [], consume: false, watchPresence: true, registerPresence: false, ttlMs: 60_000,
    card: { name: "delivery", kind: "endpoint" },
  }));
  await delivery.startPlane3((owner, uid) => delivery.aclForOwner(owner, uid));
  await delivery.markDeliveryLeaseReady(0, await delivery.acquireDeliveryLease(0));

  const grant = { subscribe: [channel], allowSubscribe: [channel], allowPublish: [channel] };
  const issue = async () => {
    const id = newIdentity();
    const uid = mintLifecycleUid();
    return { id, uid, creds: await provisionAgent(manager, auth, id, { ...grant, lifecycleUid: uid }) };
  };
  const sender = await issue();
  const peer = await started(new CotalEndpoint({
    space, servers, creds: sender.creds, lifecycleUid: sender.uid, channels: [channel],
    consume: false, watchPresence: false, registerPresence: false,
    card: { id: sender.id.id, name: "peer", kind: "agent" },
  }));
  const watcher = await started(new CotalEndpoint({
    space, servers, creds: await mintCreds(auth, newIdentity(), "observer"),
    channels: [], consume: false, registerPresence: false, card: { name: "watcher", kind: "endpoint" },
  }));

  const seat = await issue();
  const probed = new MeshAgent({
    space, servers, tls: false, name: "probed", id: seat.id.id, creds: seat.creds, lifecycleUid: seat.uid,
    ...grant, kind: "agent",
  });
  agent = probed;
  probed.on("error", () => {});
  presence = watchAgentPresence(watcher, probed.id);
  await probed.start();
  check("setup: the agent is connected with a stored-copy membership on the channel",
    probed.connected && probed.ep.hasDurableMembership(channel));
  for (let n = 0; n < 100 && presence.seen.writes === 0; n++) await sleep(50);
  check("setup: the watcher sees the agent's presence", presence.seen.writes > 0, presence.seen);

  const surfaced = new Map<string, number>();
  let failedAcks = 0;
  const surface = (): void => {
    const keys = probed.inboxKeys("all");
    if (!keys.length) return;
    const drained = probed.drainInboxDeliveries(keys);
    failedAcks += drained.failedAckKeys?.length ?? 0;
    for (const item of drained.items) surfaced.set(item.id, (surfaced.get(item.id) ?? 0) + 1);
  };
  surfacer = setInterval(surface, SURFACE_EVERY_MS);

  const outages = watchOutages(probed);
  const sent: Sent[] = [];
  const dmProgress = [0], postProgress = [0];
  const dms = sendStream("dm", (i) => peer.unicast(probed.id, `probe dm ${i}`), sent, dmProgress);
  const posts = sendStream("channel", (i) => peer.multicast(`probe post ${i}`, { channel }), sent, postProgress);
  const calls: (Window & { result: DisruptionResult; startedAt: { dm: number; channel: number } })[] = [];
  let exhausted: string | undefined;
  for (const at of DISRUPT_AT) {
    while (dmProgress[0] < at && dmProgress[0] < COUNT) await sleep(2);
    const startedAt = { dm: dmProgress[0], channel: postProgress[0] };
    if (startedAt.dm >= COUNT || startedAt.channel >= COUNT) {
      exhausted = `the streams were used up (dm ${startedAt.dm}, channel ${startedAt.channel} of ${COUNT}) before disruption ${calls.length + 1} of ${DISRUPT_AT.length}`;
      break;
    }
    setBursting(true);
    const from = Date.now();
    const result = await disrupt({ agent: probed });
    const to = Date.now();
    setBursting(false);
    calls.push({ from, to, result, startedAt });
  }
  await Promise.all([dms, posts]);
  await sleep(TAIL_MS);
  clearInterval(surfacer);
  surfacer = undefined;
  surface();
  presence.stop();

  // Outage n belongs to call n when it began inside it; a rebuild has exactly one.
  const outageOf = (c: Window) => outages.find((o) => o.from >= c.from && o.from <= c.to);
  const report = (kind: Kind) => {
    const mine = sent.filter((s) => s.kind === kind);
    return {
      sent: mine.length,
      missing: mine.filter((s) => !surfaced.has(s.id)).length,
      surfacedMoreThanOnce: mine.filter((s) => (surfaced.get(s.id) ?? 0) > 1).length,
      inCallWindows: mine.filter((s) => calls.some((c) => inside(s.at, c))).length,
      inOutageWindows: mine.filter((s) => calls.some((c) => inside(s.at, outageOf(c)))).length,
    };
  };
  const dm = report("dm");
  const post = report("channel");
  const perDisruption = calls.map((c, n) => {
    const outage = outageOf(c);
    const count = (kind: Kind, w: Window | undefined) => sent.filter((s) => s.kind === kind && inside(s.at, w)).length;
    return {
      n: n + 1,
      ok: c.result.ok,
      startedAt: c.startedAt,
      callMs: c.to - c.from,
      outageMs: outage ? outage.to - outage.from : null,
      dm: { call: count("dm", c), outage: count("dm", outage) },
      channel: { call: count("channel", c), outage: count("channel", outage) },
    };
  });
  console.log(`continuity probe: ${JSON.stringify({
    disruptions: perDisruption,
    dm,
    channel: post,
    failedAcks,
    omittedChannelPosts: probed.omittedChannelPosts,
    presence: { ...presence.seen, pollMs: PRESENCE_POLL_MS },
  })}`);

  check("every disruption ran before the streams were used up", exhausted === undefined && calls.length === DISRUPT_AT.length, exhausted ?? perDisruption);
  check("every disruption completed", calls.every((c) => c.result.ok), calls.map((c) => c.result));
  check("the peer sent every message", dm.sent === COUNT && post.sent === COUNT, { dm: dm.sent, channel: post.sent });
  check("every direct message id was surfaced at least once", dm.missing === 0, dm);
  check("every channel post id was surfaced at least once", post.missing === 0, post);
  check(`at least ${MIN_IN_WINDOWS} direct messages were sent inside the disruption windows`, dm.inCallWindows >= MIN_IN_WINDOWS, dm);
  check(`at least ${MIN_IN_WINDOWS} channel posts were sent inside the disruption windows`, post.inCallWindows >= MIN_IN_WINDOWS, post);
  check("the watcher saw no departure record for the agent", presence.seen.departures === 0, presence.seen);
  // The rebuild keeps the consumer that delivered each copy, so an acknowledgement made inside its
  // window has a connection to go out on once the bind finishes.
  check("no acknowledgement made during the disruptions failed", failedAcks === 0, { failedAcks });
  check("no direct message id was surfaced twice", dm.surfacedMoreThanOnce === 0, dm);
  check("no channel post id was surfaced twice", post.surfacedMoreThanOnce === 0, post);
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  setBursting(false);
  if (surfacer !== undefined) clearInterval(surfacer);
  presence?.stop();
  await agent?.stop().catch(() => {});
  for (const ep of endpoints.reverse()) await ep.stop().catch(() => {});
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  finish();
}
