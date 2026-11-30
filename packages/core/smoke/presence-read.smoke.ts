/**
 * THE ON-DEMAND ROSTER READ (SPEC §6): a member that does not watch presence reads it when it acts.
 *
 * Auth mode, the hosted shape: two seats provisioned and credentialed as the manager provisions them,
 * neither watching. A read returns both live, binds no consumer on the presence stream, shows a
 * gracefully stopped peer offline, and keeps that peer as offline after its key has left the bucket.
 * A credential without the Direct Get grant (the supervisor profile, which registers presence and may
 * only watch it) is refused with the grant named, and a watching endpoint refuses the call.
 *
 * Open mode: a bucket of 1,100 records reads complete (a single `multi_last` request refuses more
 * than 1,024), a mis-keyed record is dropped and counted as the watch drops it, and a record whose
 * `ts` is past the liveness window reads offline. A read whose connection closes while its page is
 * unanswered fails at the close instead of waiting forever.
 *
 * Needs nats-server on PATH.
 * Run: pnpm smoke:presence-read
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { connect } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import {
  CotalEndpoint, composeSpaceAuth, createBrokerAuth, createSpaceAccountAuth, freshRelaySleepRefusal, isReachable, mintCreds,
  lastKvEntries, mintLifecycleUid, newIdentity, presenceBucket, provisionAgent, resolvePeer, serverConfig,
  setupSpaceStreams, type Presence, type PresenceEvent,
} from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

let cells = 0;
let failed = 0;
const check = (name: string, condition: boolean, detail?: unknown): void => {
  cells++;
  if (condition) return console.log(`  ✓ ${name}`);
  failed++;
  console.log(`  x FAIL  ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const HEARTBEAT_MS = 200;
const TTL_MS = 1_200;
const byName = (roster: Presence[], name: string) => roster.find((p) => p.card.name === name);

async function brokerUp(servers: string, proc: ChildProcess): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) break;
    if (await isReachable(servers)) return;
    await wait(50);
  }
  throw new Error(`fixture broker never came up on ${servers} - refusing to report on a server that never started`);
}

async function presenceHandoff(kv: KV, reader: CotalEndpoint, watcher: CotalEndpoint): Promise<void> {
  const lifecycleUid = mintLifecycleUid();
  const card = { id: "local.handoff", name: "handoff", kind: "agent" } as const;
  const put = (status: Presence["status"], fields: Partial<Presence> = {}) =>
    kv.put(card.id, JSON.stringify({ card, lifecycleUid, status, ts: Date.now(), ...fields }));
  const watch = () => byName(watcher.getRoster(), card.name);
  const read = async () => byName(await reader.readPresence(), card.name);
  async function sees(status: Presence["status"]): Promise<boolean> {
    for (let i = 0; i < 110 && watch()?.status !== status; i++) await wait(20);
    return watch()?.status === status;
  }

  await put("working", { activity: "in progress" });
  check("a connected process reads working before its heartbeat stops", await sees("working") && (await read())?.status === "working");
  check("lost heartbeats read offline, not asleep", await sees("offline") && (await read())?.status === "offline");

  await put("idle");
  const live = await sees("idle");
  await put("offline");
  const gap = await sees("offline") && (await read())?.status === "offline";
  await put("idle");
  check("an update can leave an offline gap and then rejoin under the same lifecycle", live && gap && await sees("idle") && (await read())?.lifecycleUid === lifecycleUid);

  // The later revision has an older timestamp, but still within the liveness window.
  const liveRevision = await put("working", { activity: "do not merge this", ts: Date.now() });
  const sleepRevision = await put("asleep", { ts: Date.now() - 250 });
  const asleep = await sees("asleep") && (await read())?.status === "asleep";
  check("one key reads the newer valid revision without merging process fields", sleepRevision > liveRevision && asleep && watch()?.activity === undefined && (await read())?.activity === undefined && watcher.getRoster().filter((p) => p.card.id === card.id).length === 1);
  await put("idle");
  check("a reconnect replaces the sleep record without changing the lifecycle", await sees("idle") && watch()?.lifecycleUid === lifecycleUid && (await read())?.status === "idle");
}

async function sleepingStatusEvents(kv: KV, reader: CotalEndpoint, watcher: CotalEndpoint): Promise<void> {
  const card = { id: "local.events_sleeper", name: "events_sleeper", kind: "agent" } as const;
  const lifecycleUid = mintLifecycleUid();
  const at = Date.parse("2026-11-29T10:00:00.000Z");
  const events: PresenceEvent["type"][] = [];
  const roster = new Map<string, Presence>();
  const onPresence = (ev: PresenceEvent) => {
    if (ev.presence.card.id !== card.id) return;
    events.push(ev.type);
    roster.set(card.id, ev.presence);
  };
  watcher.on("presence", onPresence);
  try {
    const steps = [
      { status: "asleep", sleep: { at } },
      { status: "idle", sleep: { at } },
      { status: "asleep", sleep: { at: "bad" } },
      { status: "asleep", sleep: { at: 8_640_000_000_000_001 } },
      { status: "offline" },
    ] as const;
    let count = 0;
    for (const [index, step] of steps.entries()) {
      const ts = Date.now() + index;
      await kv.put(card.id, JSON.stringify({ card, lifecycleUid, ts, ...step }));
      // The second malformed timestamp is not a change to the normalized row.
      const notify = index !== 3;
      if (notify) count++;
      const watched = () => watcher.getRoster().find((p) => p.card.id === card.id);
      for (let i = 0; i < 100 && watched()?.ts !== ts; i++) await wait(20);
      const snapshot = (await reader.readPresence()).find((p) => p.card.id === card.id);
      const eventRow = roster.get(card.id);
      const expectedRow = !notify && eventRow ? { ...eventRow, ts } : eventRow;
      check(`sleeper transition ${index + 1}: event roster matches the snapshot`, snapshot?.status === step.status && isDeepStrictEqual(expectedRow, snapshot) && isDeepStrictEqual(watched(), snapshot) && events.length === count);
      if (index === 0) check("the valid sleep timestamp supplies the UTC refusal, not the heartbeat", snapshot?.sleep?.at === at && freshRelaySleepRefusal(snapshot, card.name)?.message === "events_sleeper is asleep since 2026-11-29T10:00:00.000Z. Ask the Manager that holds it to wake it.");
      else check(`sleeper transition ${index + 1}: no valid sleep field carried`, snapshot !== undefined && !Object.hasOwn(snapshot, "sleep"));
      if (index === 2) check("malformed sleep metadata falls back to the undated refusal", freshRelaySleepRefusal(snapshot, card.name)?.message === "events_sleeper is asleep. Ask the Manager that holds it to wake it.");
    }
    check("first sleeper, wake, sleep again and offline never emit a join", isDeepStrictEqual(events, ["update", "update", "update", "offline"]), events);
  } finally {
    watcher.off("presence", onPresence);
  }
}

async function sleepingRows(kv: KV, reader: CotalEndpoint, watcher: CotalEndpoint): Promise<void> {
  const id = "local.sleeper";
  const warnings: string[] = [];
  const watchWarnings: string[] = [];
  const capture = (out: string[]) => (e: Error) => {
    if (e.message.startsWith('dropped presence entry for key "local.')) out.push(e.message);
  };
  reader.on("warning", capture(warnings));
  watcher.on("warning", capture(watchWarnings));
  const put = (status: string, ts = Date.now(), key = id) => kv.put(key, JSON.stringify({ card: { id: key, name: key.slice(6), kind: "agent" }, status, ts }));
  const awaitWatch = async (test: () => boolean): Promise<boolean> => {
    for (let i = 0; i < 100 && !test(); i++) await wait(20);
    return test();
  };
  const lifecycleUid = mintLifecycleUid();
  const sleeping = await kv.put(id, JSON.stringify({
    card: { id, name: "sleeper", kind: "agent" }, status: "asleep", ts: Date.now(), lifecycleUid,
    prompts: { open: 1, seq: 1 }, agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, sent: true }, sent: { waiting: 1, seq: 17 }, options: { seq: 3 },
  }));
  const raw = await kv.get(id);
  const direct = await reader.readPresence();
  const peer = resolvePeer(direct, "sleeper");
  check("asleep round trips from the broker and resolves by name under the same lifecycle", raw?.revision === sleeping && raw.json<Presence>().status === "asleep" && peer?.status === "asleep" && peer.lifecycleUid === lifecycleUid);
  check("a sleeping record cannot advertise a process serving turns, prompts, a read-back store or settings", peer !== undefined && peer.agentEndpoint === undefined && peer.prompts === undefined && peer.sent === undefined && peer.options === undefined, peer);
  check("the watch strips the same fields from a sleeper", await awaitWatch(() => { const w = byName(watcher.getRoster(), "sleeper"); return w?.status === "asleep" && w.sent === undefined && w.options === undefined && w.prompts === undefined && w.agentEndpoint === undefined; }));
  check("the watch also sees a fresh sleeper as asleep", await awaitWatch(() => byName(watcher.getRoster(), "sleeper")?.status === "asleep"));
  await put("idle", Date.now(), "local.legacy");
  check("an older-shape presence row still reads idle", byName(await reader.readPresence(), "legacy")?.status === "idle");
  await put("asleep", Date.now() - TTL_MS - 100, "local.stale_sleeper");
  check("an aged asleep record reads offline", byName(await reader.readPresence(), "stale_sleeper")?.status === "offline");

  const drops = watcher.presenceBindingDropCount;
  for (let i = 0; i < 3; i++) {
    await put("unknown-future", Date.now(), "local.unknown");
    check("the direct read drops the unknown status", !byName(await reader.readPresence(), "unknown"));
  }
  check("the watch counts all unknown rows without surfacing any", await awaitWatch(() => watcher.presenceBindingDropCount === drops + 3) && !byName(watcher.getRoster(), "unknown"));
  check("each reader warns once for a repeated key and status", warnings.length === 1 && watchWarnings.length === 1, { warnings, watchWarnings });
  await put("different-future", Date.now(), "local.unknown");
  await put("unknown-future", Date.now(), "local.other");
  await reader.readPresence();
  check("another rejected status or key gets its own warning", warnings.length === 3 && await awaitWatch(() => watchWarnings.length === 3), { warnings, watchWarnings });
}

const dirs: string[] = [];
const brokers: ChildProcess[] = [];
const releases: Array<() => void> = [];
const endpoints: CotalEndpoint[] = [];
try {
  // ---- auth mode -----------------------------------------------------------------------------------
  {
    const port = await pickFreePort();
    const servers = `nats://127.0.0.1:${port}`;
    const tag = randomUUID().slice(0, 6);
    const space = `presence-read-${tag}`;
    const brokerAuth = await createBrokerAuth(`presence-read-${tag}`);
    const account = await createSpaceAccountAuth(brokerAuth, space);
    const auth = composeSpaceAuth(brokerAuth, account);
    const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
    dirs.push(dir);
    const monPort = await pickFreePort();
    writeFileSync(join(dir, "server.conf"), serverConfig(brokerAuth, [account], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }) + `\nhttp: 127.0.0.1:${monPort}\n`);
    const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
    brokers.push(broker);
    releases.push(teardownOnSignal(broker, dir));
    await brokerUp(servers, broker);

    const provCreds = await mintCreds(auth, newIdentity(), "provisioner");
    await setupSpaceStreams({ servers, space, creds: provCreds });
    const prov = new CotalEndpoint({ space, servers, creds: provCreds, channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false, card: { name: "prov", role: "manager", kind: "endpoint" } });
    prov.on("error", () => {});
    await prov.start();
    const seat = async (name: string): Promise<CotalEndpoint> => {
      const identity = newIdentity();
      const uid = mintLifecycleUid();
      const creds = await provisionAgent(prov, auth, identity, { subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: uid });
      // As connector-core's MeshAgent configures a seat: presence registered, not watched.
      const ep = new CotalEndpoint({ space, servers, creds, lifecycleUid: uid, channels: ["general"], watchPresence: false, heartbeatMs: HEARTBEAT_MS, ttlMs: TTL_MS, card: { id: identity.id, name, kind: "agent" } });
      ep.on("error", () => {});
      ep.on("warning", () => {});
      endpoints.push(ep);
      await ep.start();
      return ep;
    };

    // The presence stream's own consumer count, from the broker's monitor: a watch binds one there,
    // a Direct Get binds none.
    const consumerCount = async (): Promise<number> => {
      const jsz = await (await fetch(`http://127.0.0.1:${monPort}/jsz?accounts=true&streams=true`)).json() as { account_details?: Array<{ stream_detail?: Array<{ name: string; state: { consumer_count: number } }> }> };
      const stream = jsz.account_details?.flatMap((a) => a.stream_detail ?? []).find((st) => st.name === `KV_${presenceBucket(space)}`);
      if (!stream) throw new Error("the presence stream is not on the broker's monitor");
      return stream.state.consumer_count;
    };
    const consumersBefore = await consumerCount();
    const ada = await seat("ada");
    const bob = await seat("bob");
    check("a seat that does not watch holds no roster until it reads", ada.getRoster().length === 0, ada.getRoster());

    const first = await ada.readPresence();
    check("one read returns both seats live", byName(first, "ada")?.status === "idle" && byName(first, "bob")?.status === "idle", first.map((p) => [p.card.name, p.status]));
    check("the read is also what getRoster returns until the next read", ada.getRoster().length === first.length);
    const [r1, r2] = await Promise.all([ada.readPresence(), ada.readPresence()]);
    check("two reads made together agree", r1.length === 2 && r2.length === 2, [r1.length, r2.length]);
    check("neither seat nor any read left a consumer on the presence stream", (await consumerCount()) === consumersBefore, { before: consumersBefore, after: await consumerCount() });

    await bob.stop();
    const afterStop = await ada.readPresence();
    check("a gracefully stopped peer reads offline", byName(afterStop, "bob")?.status === "offline", byName(afterStop, "bob"));

    // The bucket's max_age drops bob's key; a peer an earlier read saw stays on the roster as offline.
    await wait(6_000 + 1_500);
    const keys = (await lastKvEntries((ada as unknown as { conn: { kv: KV } }).conn.kv)).map((e) => e.key);
    check("control: bob's key has left the bucket", !keys.includes(bob.card.id) && keys.includes(ada.card.id), keys);
    const gone = await ada.readPresence();
    check("a peer whose key left the bucket stays in the roster as offline", byName(gone, "bob")?.status === "offline" && byName(gone, "ada")?.status === "idle", gone.map((p) => [p.card.name, p.status]));

    const supIdentity = newIdentity();
    const supUid = mintLifecycleUid();
    const sup = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, supIdentity, "supervisor", { lifecycleUid: supUid }), lifecycleUid: supUid, channels: [], consume: false, watchPresence: false, watchChannels: false, heartbeatMs: HEARTBEAT_MS, ttlMs: TTL_MS, card: { id: supIdentity.id, name: "sup", role: "manager", kind: "endpoint" } });
    sup.on("error", () => {});
    sup.on("warning", () => {});
    endpoints.push(sup);
    await sup.start();
    let refusal = "";
    try { await sup.readPresence(); } catch (e) { refusal = (e as Error).message; }
    check("a credential without the read grant is refused with the grant named", refusal.includes(`$JS.API.DIRECT.GET.KV_${presenceBucket(space)}`), refusal);
    check("the remedy requires upgrading the issuer before minting again, even for newly minted credentials",
      refusal.includes("newly minted") && refusal.includes("upgrade the manager or auth service") && refusal.includes("reconnecting does not add the grant"), refusal);
    check("a refused read leaves the roster untouched", sup.getRoster().length === 0, sup.getRoster());

    const watcher = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "observer"), channels: [], consume: false, registerPresence: false, card: { name: "watcher", kind: "endpoint" } });
    watcher.on("error", () => {});
    endpoints.push(watcher);
    await watcher.start();
    check("control: a watch does bind a consumer on the presence stream", (await consumerCount()) === consumersBefore + 1, { before: consumersBefore, after: await consumerCount() });
    let watching = "";
    try { await watcher.readPresence(); } catch (e) { watching = (e as Error).message; }
    check("a watching endpoint refuses readPresence", /does not watch presence/.test(watching), watching);
    await prov.stop();
  }

  // ---- open mode: paging, the shared decode, staleness -------------------------------------------
  {
    const port = await pickFreePort();
    const servers = `nats://127.0.0.1:${port}`;
    const space = `presence-read-open-${randomUUID().slice(0, 8)}`;
    const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
    dirs.push(dir);
    const broker = spawn("nats-server", ["-js", "-sd", join(dir, "js"), "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
    brokers.push(broker);
    releases.push(teardownOnSignal(broker, dir));
    await brokerUp(servers, broker);
    await setupSpaceStreams({ servers, space });

    const reader = new CotalEndpoint({ space, servers, channels: [], consume: false, watchPresence: false, heartbeatMs: HEARTBEAT_MS, ttlMs: TTL_MS, card: { name: "reader", kind: "agent" } });
    reader.on("error", () => {});
    reader.on("warning", () => {});
    endpoints.push(reader);
    await reader.start();

    const nc = await connect({ servers });
    try {
      const kv = await new Kvm(nc).open(presenceBucket(space));
      // A completed Direct Get must release its reply subscription before another read starts.
      // Count native registrations, not consumers: Direct Get never creates a consumer.
      await lastKvEntries(kv);
      await nc.flush();
      const nativeSubscriptions = () => (nc as unknown as { protocol: { subscriptions: { size(): number } } }).protocol.subscriptions.size();
      const subscriptionsBefore = nativeSubscriptions();
      for (let i = 0; i < 20; i++) await lastKvEntries(kv);
      await nc.flush();
      check("completed reads release native reply subscriptions without waiting five seconds", nativeSubscriptions() === subscriptionsBefore, { before: subscriptionsBefore, after: nativeSubscriptions() });
      const empty = await new Kvm(nc).create(`empty-${randomUUID().slice(0, 8)}`, { history: 1, allow_direct: true });
      const emptySubscriptionsBefore = nativeSubscriptions();
      const emptyEntries = await lastKvEntries(empty);
      await nc.flush();
      check("an empty Direct Get reads empty without retaining a subscription", emptyEntries.length === 0 && nativeSubscriptions() === emptySubscriptionsBefore, { rows: emptyEntries.length, before: emptySubscriptionsBefore, after: nativeSubscriptions() });
      await empty.put("alive", "yes");
      await empty.put("gone", "old");
      await empty.delete("gone");
      await empty.put("alive", "new");
      const latest = await lastKvEntries(empty);
      check("Direct Get keeps the latest rewrite and deletion marker", latest.length === 2 && latest.find((e) => e.key === "alive")?.string() === "new" && latest.find((e) => e.key === "gone")?.operation === "DEL");
      await empty.destroy();
      // A page still waiting when its connection closes fails at the close (#7370): the close cancels
      // the page's five-second timeout and closes its reply subscription without calling back. The
      // bucket has no Direct Get responder, and a subscriber that never answers keeps the broker from
      // replying no-responders, so the page waits.
      const mutedName = `muted-${randomUUID().slice(0, 8)}`;
      await new Kvm(nc).create(mutedName, { history: 1, allow_direct: false });
      nc.subscribe(`$JS.API.DIRECT.GET.KV_${mutedName}`, { callback: () => {} });
      await nc.flush();
      const closing = await connect({ servers });
      let settledBeforeClose = false;
      const waiting = lastKvEntries(await new Kvm(closing).open(mutedName)).then(() => "answered", (e: Error) => e.message);
      void waiting.then(() => { settledBeforeClose = !closing.isClosed(); });
      await wait(300);
      check("control: the unanswered page is still waiting before the close", !settledBeforeClose);
      await closing.close();
      const outcome = await Promise.race([waiting, wait(2_000).then(() => "still waiting 2 s after the close")]);
      check("a Direct Get still waiting when its connection closes fails at the close", outcome === "connection closed before the Direct Get was answered", outcome);
      const N = 1_100;
      const record = (id: string, name: string, ts: number) => JSON.stringify({ card: { id, name, kind: "agent" }, status: "idle", ts });
      await Promise.all(Array.from({ length: N }, (_, i) => kv.put(`u_load.seat${i}`, record(`u_load.seat${i}`, `seat${i}`, Date.now()))));
      await kv.put("u_forged.mallory", record("u_load.seat0", "mallory", Date.now()));
      await kv.put("u_old.stale", record("u_old.stale", "stale", Date.now() - 60_000));
      const drops = reader.presenceBindingDropCount;
      const all = await reader.readPresence();
      const live = all.filter((p) => p.card.name.startsWith("seat") && p.status === "idle").length;
      check(`a bucket of ${N + 3} records reads complete (${N} load seats live)`, live === N, { live, rows: all.length });
      check("the reader's own record is in the read", byName(all, "reader")?.status === "idle");
      check("a record whose card.id is not its key is dropped and counted", !byName(all, "mallory") && reader.presenceBindingDropCount === drops + 1, { drops: reader.presenceBindingDropCount - drops });
      check("a record past the liveness window reads offline", byName(all, "stale")?.status === "offline", byName(all, "stale"));

      const watcher = new CotalEndpoint({ space, servers, channels: [], consume: false, watchPresence: true, registerPresence: false, heartbeatMs: HEARTBEAT_MS, ttlMs: TTL_MS, card: { name: "watcher", kind: "endpoint" } });
      endpoints.push(watcher);
      await watcher.start();
      if (await watcher.waitForPresenceSnapshot(5_000) !== "snapshot") throw new Error("open presence fixture watch did not finish its snapshot");
      await sleepingRows(kv, reader, watcher);
      await sleepingStatusEvents(kv, reader, watcher);
      await presenceHandoff(kv, reader, watcher);
    } finally {
      await nc.close();
    }
  }
} catch (e) {
  failed++;
  console.log(`  x FAIL  fixture: ${(e as Error).stack ?? e}`);
} finally {
  await Promise.all(endpoints.map((ep) => ep.stop().catch(() => {})));
  for (const b of brokers) await killAndAwaitExit(b).catch(() => {});
  for (const r of releases) r();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "PRESENCE READ SMOKE OK" : "PRESENCE READ SMOKE FAILED"}  (${cells - failed} passed, ${failed} failed)`);
process.exit(failed === 0 ? 0 : 1);
