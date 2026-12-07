/**
 * A BROKER RESTART UNDER A MEMBERSHIP WATCH: THE WATCH MUST DELIVER AGAIN WITHOUT WAITING FOR THE
 * JETSTREAM CLIENT'S IDLE-HEARTBEAT MONITOR.
 *
 * The membership bucket is memory-backed, so a broker that restarts comes back without it and the
 * space boot creates it again. The endpoint's own connection is back within a second. The watch
 * must then deliver again within a bound the transport reconnect can meet, not after the ordered
 * consumer has missed two 30 s idle heartbeats.
 *
 * Also graded across the same restart: a change is delivered once, the watch holds one broker consumer,
 * and a watch the caller closed before the restart is not armed again. A second restart runs the space
 * boot 4 s after the broker is reachable: the failed re-arm keeps the watch's consumer, a further
 * reconnect starts no second retry, the watch resumes once the bucket exists, and a watch closed or an
 * endpoint stopped while the retry is pending is not armed again.
 *
 * Run: pnpm smoke:membership-watch-broker-restart   (needs `nats-server` on PATH; auth/JetStream, local-only)
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import {
  CotalEndpoint, createSpaceAuth, DEV_OWNER, isReachable, membershipBucket, mintCreds, mintMembershipObserverCreds, newIdentity,
  principalKey, serverConfig, setupSpaceStreams, standaloneConnectOpts, startMembershipFeed, type MembershipChange, type MembershipFeedHandle,
} from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, budgetMs: number): Promise<boolean> => {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) { if (pred()) return true; await wait(50); }
  return pred();
};

/** What the transport reconnect can meet with a wide margin. The idle-heartbeat path takes about 60 s. */
const BOUND_S = 15;
const GIVE_UP_MS = 90_000;
/** How long the second restart leaves the space without its membership bucket after the broker is reachable. */
const LATE_BOOT_MS = 4_000;
const LATE_GIVE_UP_MS = 30_000;

const PORT = await pickFreePort();
const MON = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `watchrestart-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }) + `
http: "127.0.0.1:${MON}"
`);
let releaseBroker = (): void => {};
const startBroker = (): ChildProcess => {
  releaseBroker();
  const p = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  releaseBroker = teardownOnSignal(p, dir);
  return p;
};
const reachable = async () => { for (let i = 0; i < 100; i++) { if (await isReachable(SERVERS)) return true; await wait(100); } return false; };

const rwCreds = await mintCreds(auth, newIdentity(), "membership-rw");
const putFeedKey = async (key: string): Promise<void> => {
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: rwCreds, tls: false }) });
  try {
    await (await new Kvm(nc).open(membershipBucket(space))).put(key, JSON.stringify({ live: ["ops"], durable: [], observedAt: Date.now() }));
  } finally { await nc.drain(); }
};
const consumerCount = async (): Promise<number> => {
  const jsz = await (await fetch(`http://127.0.0.1:${MON}/jsz?consumers=true&streams=true&accounts=true`)).json() as
    { account_details?: { stream_detail?: { name: string; consumer_detail?: unknown[] }[] }[] };
  return (jsz.account_details ?? []).flatMap((a) => a.stream_detail ?? [])
    .filter((st) => st.name === `KV_${membershipBucket(space)}`).reduce((n, st) => n + (st.consumer_detail?.length ?? 0), 0);
};
/** Member keys in the shape the feed writes: `<owner>.<actor>`. */
const keys = { before: principalKey(DEV_OWNER, newIdentity().id).key, after: principalKey(DEV_OWNER, newIdentity().id).key, late: principalKey(DEV_OWNER, newIdentity().id).key };
const puts = (rows: { change: MembershipChange }[], id: string) =>
  rows.filter(({ change }) => change.type === "member" && change.id === id && change.operation === "PUT" && change.update).length;

let broker = startBroker();
let endpoint: CotalEndpoint | undefined;
let feed: MembershipFeedHandle | undefined;
try {
  if (!(await reachable())) throw new Error(`fixture broker never came up on ${SERVERS}`);
  const provisioner = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provisioner });
  feed = await startMembershipFeed({
    servers: SERVERS, tls: false, space, accountId: auth.account.pub,
    observerCreds: await mintMembershipObserverCreds(auth, newIdentity()),
    rwCreds, log: () => undefined,
  });
  const watcher = newIdentity();
  endpoint = new CotalEndpoint({
    space, servers: SERVERS, creds: await mintCreds(auth, watcher, "observer"),
    card: { id: watcher.id, name: "restart-watcher", kind: "endpoint" },
    channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
  });
  endpoint.on("error", () => { /* the outage's errors are expected; the cells grade the recovery */ });
  const warnings: string[] = [];
  endpoint.on("warning", (e: Error) => warnings.push(e.message));
  let transportUp = false;
  endpoint.on("transport", (state) => { transportUp = state.connected; });
  await endpoint.start();
  const deliveries: { at: number; change: MembershipChange }[] = [];
  await endpoint.watchMembership((change) => { deliveries.push({ at: Date.now(), change }); });
  const closed: { at: number; change: MembershipChange }[] = [];
  const closedWatch = await endpoint.watchMembership((change) => { closed.push({ at: Date.now(), change }); });
  const replayed = (rows: { change: MembershipChange }[]) => rows.some(({ change }) => change.type === "replayed");
  check("before the restart each watch delivers its replay and ends it with a replayed marker", await until(() => replayed(deliveries) && replayed(closed), 5_000), { deliveries: deliveries.length, closed: closed.length });
  await putFeedKey(keys.before);
  check("a change made before the restart is delivered once", await until(() => puts(deliveries, keys.before) > 0, 5_000) && (await wait(500), puts(deliveries, keys.before) === 1), puts(deliveries, keys.before));
  await closedWatch.stop();
  const closedAtStop = closed.length;

  await killAndAwaitExit(broker, "SIGTERM");
  await wait(1_500);
  const restartedAt = Date.now();
  broker = startBroker();
  if (!(await reachable())) throw new Error("the restarted broker never came up");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provisioner });

  const delivered = await until(() => deliveries.some((d) => d.at >= restartedAt), GIVE_UP_MS);
  const first = deliveries.find((d) => d.at >= restartedAt);
  const seconds = first ? Number(((first.at - restartedAt) / 1000).toFixed(1)) : undefined;
  console.log(`  first watch delivery after the restart: ${seconds === undefined ? `none in ${GIVE_UP_MS / 1000} s` : `${seconds} s`} (bound ${BOUND_S} s)`);
  check(`the first watch delivery after the restart arrives within ${BOUND_S} s`, delivered && seconds !== undefined && seconds <= BOUND_S, { seconds });

  await putFeedKey(keys.after);
  check("a change made after the restart is delivered once", await until(() => puts(deliveries, keys.after) > 0, 5_000) && (await wait(1_000), puts(deliveries, keys.after) === 1), puts(deliveries, keys.after));
  const beforeKeyAfterRestart = deliveries.filter((d) => d.at >= restartedAt && d.change.type === "member" && d.change.id === keys.before && d.change.operation === "PUT");
  check("the key written before the restart is not delivered again after it, as an update or in a replay", puts(deliveries, keys.before) === 1 && beforeKeyAfterRestart.length === 0, { total: puts(deliveries, keys.before), afterRestart: beforeKeyAfterRestart.length });
  const consumers = await consumerCount();
  check("the re-armed watch holds one broker consumer and the closed one holds none", consumers === 1, consumers);
  check("a watch closed before the restart delivers nothing after it", closed.length === closedAtStop, { closedAtStop, now: closed.length });

  // The memory-backed bucket does not exist after a restart until the space boot creates it again, which can
  // be seconds after the transport is back. The watch must still resume once the bucket is there.
  type Intent = { consumer?: unknown; iter?: unknown };
  const intents = () => [...(endpoint as unknown as { conn: { membershipFeedWatches: Set<Intent> } }).conn.membershipFeedWatches];
  const pending: { at: number; change: MembershipChange }[] = [];
  const pendingWatch = await endpoint.watchMembership((change) => { pending.push({ at: Date.now(), change }); });
  await until(() => pending.length > 0, 5_000);
  const [liveIntent] = intents();
  const consumerBefore = liveIntent.consumer;
  await killAndAwaitExit(broker, "SIGTERM");
  await until(() => !transportUp, 5_000);
  await wait(1_500);
  const lateRestartedAt = Date.now();
  broker = startBroker();
  if (!(await reachable())) throw new Error("the restarted broker never came up");
  await until(() => transportUp, 10_000);
  await until(() => warnings.filter((w) => w.includes("not fully re-armed")).length >= 2, 5_000);
  const notRearmed = () => warnings.filter((w) => w.includes("not fully re-armed")).length;
  const reportedAfterFirst = notRearmed();
  check("while the bucket is missing each live watch reports its failed re-arm once and keeps its consumer",
    reportedAfterFirst === 2 && liveIntent.consumer === consumerBefore && liveIntent.iter !== undefined, { warnings, kept: liveIntent.consumer === consumerBefore });
  await pendingWatch.stop();
  const pendingAtStop = pending.length;
  await killAndAwaitExit(broker, "SIGTERM");
  await until(() => !transportUp, 5_000);
  broker = startBroker();
  if (!(await reachable())) throw new Error("the restarted broker never came up");
  await until(() => transportUp, 10_000);
  await wait(500);
  check("a second reconnect while a retry is pending starts no second retry", notRearmed() === reportedAfterFirst, warnings);
  await wait(LATE_BOOT_MS);
  await setupSpaceStreams({ servers: SERVERS, space, creds: provisioner });
  const bootDoneAt = Date.now();
  const lateDelivered = await until(() => deliveries.some((d) => d.at >= lateRestartedAt), LATE_GIVE_UP_MS);
  const lateFirst = deliveries.find((d) => d.at >= lateRestartedAt);
  const lateSeconds = lateFirst ? Number((Math.max(0, lateFirst.at - bootDoneAt) / 1000).toFixed(1)) : undefined;
  console.log(`  first watch delivery when the space boot finished ${((bootDoneAt - lateRestartedAt) / 1000).toFixed(1)} s after the restart: ${lateSeconds === undefined ? `none in ${LATE_GIVE_UP_MS / 1000} s` : `${lateSeconds} s after the boot finished`} (bound ${BOUND_S} s)`);
  check(`when the space boot runs after the transport is back, the first watch delivery arrives within ${BOUND_S} s of the boot`, lateDelivered && lateSeconds !== undefined && lateSeconds <= BOUND_S, { lateSeconds });
  await putFeedKey(keys.late);
  check("a change made after the late re-arm is delivered once", await until(() => puts(deliveries, keys.late) > 0, 5_000) && (await wait(1_000), puts(deliveries, keys.late) === 1), puts(deliveries, keys.late));
  const lateConsumers = await consumerCount();
  check("after the late re-arm the stream holds the one live watch's consumer", lateConsumers === 1, lateConsumers);
  check("a watch closed while the retry was pending delivers nothing after the boot", pending.length === pendingAtStop && closed.length === closedAtStop, { pendingAtStop, pending: pending.length, closedAtStop, closed: closed.length });

  const stopper = new CotalEndpoint({
    space, servers: SERVERS, creds: await mintCreds(auth, newIdentity(), "observer"),
    card: { name: "restart-stopper", kind: "endpoint" },
    channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
  });
  stopper.on("error", () => {});
  stopper.on("warning", () => {});
  let stopperUp = false;
  stopper.on("transport", (state) => { stopperUp = state.connected; });
  const stopperRows: { at: number }[] = [];
  try {
    await stopper.start();
    await stopper.watchMembership(() => { stopperRows.push({ at: Date.now() }); });
    await until(() => stopperRows.length > 0, 5_000);
    await killAndAwaitExit(broker, "SIGTERM");
    await until(() => !stopperUp, 5_000);
    broker = startBroker();
    if (!(await reachable())) throw new Error("the restarted broker never came up");
    await until(() => stopperUp, 10_000);
    const stopperPauses = () => (stopper as unknown as { lifecycle: { membershipPauses: Set<unknown> } }).lifecycle.membershipPauses.size;
    const asleepBeforeStop = await until(() => stopperPauses() === 1, 5_000);
    const stoppedInTime = await Promise.race([stopper.stop().then(() => true, () => false), wait(5_000).then(() => false)]);
    const pauseReleased = await until(() => stopperPauses() === 0, 500);
    const rowsAtStop = stopperRows.length;
    await setupSpaceStreams({ servers: SERVERS, space, creds: provisioner });
    await wait(5_000);
    const afterStop = await consumerCount();
    check("an endpoint stopped while a retry is pending stops promptly, releases the sleeping pause and its watch is not armed again", asleepBeforeStop && stoppedInTime && pauseReleased && stopperRows.length === rowsAtStop && afterStop === 1, { asleepBeforeStop, pauseReleased, stoppedInTime, rowsAtStop, rows: stopperRows.length, afterStop });
  } finally { await stopper.stop().catch(() => {}); }

  console.log(`\nMEMBERSHIP-WATCH-BROKER-RESTART SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed)`);
} catch (e) {
  fail++;
  console.log(`  ✗ FAIL: ${(e as Error).message}`);
} finally {
  await endpoint?.stop().catch(() => {});
  await feed?.stop().catch(() => {});
  await killAndAwaitExit(broker, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}
process.exit(fail === 0 ? 0 : 1);
