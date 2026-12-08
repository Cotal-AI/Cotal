/**
 * A MEMBERSHIP WATCH ACROSS RECONNECTS, ON AN OPEN BROKER (every consumer delete is permitted, so the
 * broker's consumer list is exact).
 *
 * Each cell has its own space. The broker is restarted on the same port and store where a cell needs the
 * memory-backed membership bucket to be gone, and the space boot runs again by hand.
 *
 * Run: pnpm smoke:membership-watch-reconnect   (needs `nats-server` on PATH; local-only)
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { CotalEndpoint, DEV_OWNER, isReachable, membershipBucket, newIdentity, principalKey, setupSpaceStreams, type MembershipChange } from "../src/index.js";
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

const PORT = await pickFreePort();
const MON = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
let releaseBroker = (): void => {};
const startBroker = (): ChildProcess => {
  releaseBroker();
  const p = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(PORT), "-m", String(MON), "-sd", join(dir, "js")], { stdio: "ignore" });
  releaseBroker = teardownOnSignal(p, dir);
  return p;
};
const reachable = async () => { for (let i = 0; i < 100; i++) { if (await isReachable(SERVERS)) return true; await wait(100); } return false; };
let broker = startBroker();

/** The consumers of one space's membership stream, as the broker lists them. */
const consumersOf = async (space: string): Promise<string[]> => {
  const jsz = await (await fetch(`http://127.0.0.1:${MON}/jsz?consumers=true&streams=true&accounts=true`)).json() as
    { account_details?: { stream_detail?: { name: string; consumer_detail?: { name: string }[] }[] }[] };
  return (jsz.account_details ?? []).flatMap((a) => a.stream_detail ?? [])
    .filter((st) => st.name === `KV_${membershipBucket(space)}`).flatMap((st) => (st.consumer_detail ?? []).map((c) => c.name)).sort();
};

const restartBroker = async (): Promise<void> => {
  await killAndAwaitExit(broker, "SIGTERM");
  await wait(1_000);
  broker = startBroker();
  if (!(await reachable())) throw new Error("the restarted broker never came up");
};

const newSpace = async (label: string): Promise<string> => {
  const space = `${label}-${randomUUID().slice(0, 8)}`;
  await setupSpaceStreams({ servers: SERVERS, space });
  return space;
};

/** One member record under the key shape the real feed writes: `<owner>.<actor>`. */
const putMember = async (space: string, key: string): Promise<void> => {
  const nc = await connect({ servers: SERVERS });
  try {
    await (await new Kvm(nc).open(membershipBucket(space))).put(key, JSON.stringify({ live: ["ops"], durable: [], observedAt: Date.now() }));
  } finally { await nc.drain(); }
};
const memberKey = (): string => principalKey(DEV_OWNER, newIdentity().id).key;
const puts = (rows: MembershipChange[], key: string): number =>
  rows.filter((c) => c.type === "member" && c.id === key && c.operation === "PUT" && c.update).length;
const sawPut = (rows: MembershipChange[], key: string): boolean =>
  rows.some((c) => c.type === "member" && c.id === key && c.operation === "PUT");
const replays = (rows: MembershipChange[]): number => rows.filter((c) => c.type === "replayed").length;

/** Records every pause the re-arm loop sleeps in (its start and length) and every attempt it makes, so a cell can
 *  tell a wake-up from a pause that simply ran out. */
const spyOnRetry = (ep: CotalEndpoint) => {
  type Reconnection = { membershipPause: (attempt: number, signal?: AbortSignal) => Promise<void> };
  type Subscriptions = { reviveMembershipWatch: (...a: unknown[]) => Promise<void> };
  const reconnection = (ep as unknown as { reconnection: Reconnection }).reconnection;
  const subscriptions = (ep as unknown as { subscriptions: Subscriptions }).subscriptions;
  const pauses: { at: number; ms: number }[] = [];
  const attempts: number[] = [];
  const pause = reconnection.membershipPause.bind(reconnection);
  reconnection.membershipPause = (attempt, signal) => { pauses.push({ at: Date.now(), ms: Math.min(30_000, 1000 * 2 ** attempt) }); return pause(attempt, signal); };
  const revive = subscriptions.reviveMembershipWatch.bind(subscriptions);
  subscriptions.reviveMembershipWatch = (...args) => { attempts.push(Date.now()); return revive(...args); };
  const sleeping = () => (ep as unknown as { lifecycle: { membershipPauses: Set<unknown> } }).lifecycle.membershipPauses.size;
  return { pauses, attempts, sleeping, long: () => pauses.filter((x) => x.ms >= 4_000) };
};

const endpoints: CotalEndpoint[] = [];
const newEndpoint = async (space: string, onNc?: (nc: NatsConnection) => void): Promise<{ ep: CotalEndpoint; transportUp: () => boolean; nc: () => NatsConnection }> => {
  let conn: NatsConnection | undefined;
  const ep = new CotalEndpoint({
    space, servers: SERVERS, consume: false, watchPresence: false, registerPresence: false,
    card: { name: `watcher-${endpoints.length}`, kind: "endpoint" }, onConnection: (nc) => { conn = nc; onNc?.(nc); },
  });
  ep.on("error", () => { /* the outage's errors are expected; the cells grade the recovery */ });
  ep.on("warning", () => {});
  let up = false;
  ep.on("transport", (state) => { up = state.connected; });
  endpoints.push(ep);
  await ep.start();
  return { ep, transportUp: () => up, nc: () => conn as NatsConnection };
};

try {
  if (!(await reachable())) throw new Error(`fixture broker never came up on ${SERVERS}`);

  // A watch re-armed after a restart onto an empty bucket whose caller throws from the empty replay's
  // marker: every attempt that created a broker consumer must leave nothing behind.
  {
    const space = await newSpace("armfail");
    const { ep, transportUp } = await newEndpoint(space);
    let failNext = 0, thrown = 0, accepted = 0;
    const handle = await ep.watchMembership((change: MembershipChange) => {
      if (change.type !== "replayed") return;
      if (failNext > 0) { failNext--; thrown++; throw new Error("caller failed on the replayed marker"); }
      accepted++;
    });
    check("armfail: the watch is armed and holds one consumer", accepted === 1 && (await consumersOf(space)).length === 1, { accepted });
    failNext = 2;
    accepted = 0;
    await restartBroker();
    await setupSpaceStreams({ servers: SERVERS, space });
    const resumed = await until(() => accepted > 0, 30_000);
    await wait(500);
    const consumers = await consumersOf(space);
    check("armfail: the caller's failures happened on re-arm attempts", thrown === 2 && transportUp(), { thrown });
    check("armfail: the watch resumes once the caller stops failing", resumed, { accepted });
    check("armfail: the stream holds exactly the resumed watch's consumer", consumers.length === 1, consumers);
    await handle.stop();
  }

  // A transport reconnect on a broker that kept its stream and the watch's consumer: nothing is replaced.
  {
    const space = await newSpace("intact");
    const { ep, transportUp, nc } = await newEndpoint(space);
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    const before = await consumersOf(space);
    await nc().reconnect();
    await until(() => !transportUp(), 5_000);
    await until(() => transportUp(), 10_000);
    await wait(3_000);
    const replaysAfter = replays(rows);
    const during = await consumersOf(space);
    const key = memberKey();
    await putMember(space, key);
    await until(() => puts(rows, key) > 0, 5_000);
    await wait(1_000);
    check("intact: a reconnect on an intact broker keeps the watch's consumer and replays nothing", before.length === 1 && during.length === 1 && during[0] === before[0] && replaysAfter === 1, { before, during, replays: replaysAfter });
    check("intact: a change after that reconnect is delivered once", puts(rows, key) === 1, puts(rows, key));
    await handle.stop();
    check("intact: once the watch is stopped the broker holds none of its consumers", (await consumersOf(space)).length === 0, await consumersOf(space));
    await ep.stop();
  }

  // A consumer that must be retired and whose delete times out: the identity is kept and a later pass deletes it.
  // The consumer check is made to report the consumer missing while it is still on the broker, so a replacement is
  // armed and the old consumer is retired with every delete refused.
  {
    const space = await newSpace("retire");
    const { ep, transportUp, nc } = await newEndpoint(space);
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    const before = await consumersOf(space);
    const stream = `KV_${membershipBucket(space)}`;
    const request = nc().request.bind(nc());
    const refusedDeletes: string[] = [];
    let refuse = true;
    nc().request = async (subject, ...rest) => {
      if (refuse && subject === `$JS.API.CONSUMER.INFO.${stream}.${before[0]}`) throw new JetStreamApiError({ code: 404, err_code: JetStreamApiCodes.ConsumerNotFound, description: "consumer not found" });
      if (refuse && subject.startsWith(`$JS.API.CONSUMER.DELETE.${stream}.`)) { refusedDeletes.push(subject.split(".").pop() as string); throw new TimeoutError(); }
      return request(subject, ...rest);
    };
    await nc().reconnect();
    await until(() => !transportUp(), 5_000);
    await until(() => transportUp(), 10_000);
    const replaced = await until(() => refusedDeletes.length > 0, 10_000);
    await wait(500);
    const during = await consumersOf(space);
    check("retire: the old consumer was retired and its delete timed out, so the broker holds it and its replacement", before.length === 1 && replaced && refusedDeletes.includes(before[0]) && during.length === 2, { before, refusedDeletes, during });
    refuse = false;
    const stopResult = await handle.stop().then(() => "resolved", (e: Error) => `rejected: ${e.message}`);
    await wait(500);
    const left = await consumersOf(space);
    check("retire: once the watch is stopped a later pass has deleted the consumer whose delete timed out, and stop() resolved", left.length === 0 && stopResult === "resolved", { before, left, refusedDeletes, stopResult });
    await ep.stop();
  }

  // A re-arm whose consume() is refused after its consumer was created, and whose cleanup delete times out:
  // the identity of that consumer must stay somewhere a later pass deletes it from.
  {
    const space = await newSpace("half");
    const { ep, nc } = await newEndpoint(space);
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    const consumers = (ep as unknown as { conn: { membershipFeedKv: { js: { consumers: { getPushConsumer: (...a: unknown[]) => Promise<{ consume: () => Promise<unknown> }> } } } } }).conn.membershipFeedKv.js.consumers;
    const getPushConsumer = consumers.getPushConsumer.bind(consumers);
    let failures = 1, refuse = true;
    consumers.getPushConsumer = async (...args) => {
      const made = await getPushConsumer(...args);
      if (failures > 0) { failures--; made.consume = () => Promise.reject(new Error("consume refused")); setTimeout(() => { refuse = false; }, 500); }
      return made;
    };
    const request = nc().request.bind(nc());
    nc().request = async (subject, ...rest) => {
      if (refuse && subject.startsWith(`$JS.API.CONSUMER.DELETE.KV_${membershipBucket(space)}.`)) throw new TimeoutError();
      return request(subject, ...rest);
    };
    await restartBroker();
    await setupSpaceStreams({ servers: SERVERS, space });
    const key = memberKey();
    await putMember(space, key);
    const resumed = await until(() => sawPut(rows, key), 30_000);
    await wait(2_000);
    const held = await consumersOf(space);
    check("half: the watch resumes after a refused consume()", resumed && failures === 0, { resumed, failures });
    check("half: the half-armed consumer whose delete timed out is deleted by a later pass", held.length === 1, held);
    await handle.stop();
  }

  // The connection is replaced (a rebuild) while the membership bucket is absent: the watch must still
  // resume once the bucket is back.
  {
    const space = await newSpace("rebuild");
    const { ep, transportUp } = await newEndpoint(space);
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    await restartBroker();
    await until(() => transportUp(), 10_000);
    await ep.reconnect();
    await setupSpaceStreams({ servers: SERVERS, space });
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 30_000);
    await wait(500);
    const held = await consumersOf(space);
    check("rebuild: a watch re-armed by a rebuild while the bucket was absent resumes once it is back", seen, { rows: rows.length });
    check("rebuild: the stream then holds exactly the watch's consumer", held.length === 1, held);
    await handle.stop();
  }

  // A watch stopped while its retry sleeps ends the retry at once. Both retries have started their 4 s pause when one
  // watch is stopped, so only a wake-up, not the pause running out, can release it within 500 ms.
  {
    const space = await newSpace("stopwake");
    const { ep, transportUp } = await newEndpoint(space);
    const spy = spyOnRetry(ep);
    const rows: MembershipChange[] = [];
    const keptRows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    const kept = await ep.watchMembership((change) => { keptRows.push(change); });
    await until(() => replays(rows) > 0 && replays(keptRows) > 0, 5_000);
    await restartBroker();
    await until(() => transportUp(), 10_000);
    const bothInLongPause = await until(() => spy.long().length >= 2 && spy.sleeping() === 2, 15_000);
    const stoppedAt = Date.now();
    await handle.stop();
    const rowsAfterStop = rows.length;
    const woke = await until(() => spy.sleeping() === 1, 500);
    const stillAsleep = spy.sleeping() === 1;
    const remaining = Math.max(...spy.long().map((x) => x.at + x.ms)) - stoppedAt;
    await setupSpaceStreams({ servers: SERVERS, space });
    const key = memberKey();
    await putMember(space, key);
    const resumed = await until(() => sawPut(keptRows, key), 30_000);
    check("stopwake: both watches' retries are inside their 4 s pause while the bucket is absent", bothInLongPause, { pauses: spy.pauses.length, sleeping: spy.sleeping() });
    check("stopwake: stopping one watch releases its pause within 500 ms, with most of the pause still to run, and leaves the other asleep", woke && stillAsleep && remaining > 2_000, { woke, stillAsleep, remaining });
    check("stopwake: the stopped watch receives nothing", rows.length === rowsAfterStop, { rowsAfterStop, rows: rows.length });
    check("stopwake: the watch left running resumes once the bucket is back and holds the one consumer", resumed && (await consumersOf(space)).length === 1, { resumed, consumers: await consumersOf(space) });
    await kept.stop();
  }

  // A warning listener that throws neither ends the retry nor becomes an unhandled rejection.
  {
    const space = await newSpace("listener");
    const { ep, transportUp } = await newEndpoint(space);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on("unhandledRejection", onRejection);
    ep.removeAllListeners("warning");
    let warned = 0;
    ep.on("warning", () => { warned++; throw new Error("listener failed"); });
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    await restartBroker();
    await until(() => transportUp(), 10_000);
    await until(() => warned > 0, 10_000);
    await setupSpaceStreams({ servers: SERVERS, space });
    const key = memberKey();
    await putMember(space, key);
    const resumed = await until(() => sawPut(rows, key), 30_000);
    await wait(500);
    process.off("unhandledRejection", onRejection);
    check("listener: the retry survives a warning listener that throws and the watch resumes", warned > 0 && resumed, { warned, resumed });
    check("listener: no rejection went unhandled", rejections.length === 0, { rejections });
    await handle.stop();
  }

  // A rebuild whose retained delete fails (the old connection closed under the watch, and the new one refuses
  // deletes at first): the retry arms the replacement and must delete the old consumer in the same pass.
  {
    const space = await newSpace("retained");
    const stream = `KV_${membershipBucket(space)}`;
    const refusal = { on: false, refused: [] as string[] };
    const { ep, transportUp, nc } = await newEndpoint(space, (conn) => {
      const request = conn.request.bind(conn);
      conn.request = (async (subject: string, ...rest: unknown[]) => {
        if (refusal.on && subject.startsWith(`$JS.API.CONSUMER.DELETE.${stream}.`)) { refusal.refused.push(subject.split(".").pop() as string); throw new TimeoutError(); }
        return (request as (...a: unknown[]) => Promise<unknown>)(subject, ...rest);
      }) as typeof conn.request;
    });
    const sleeping = () => (ep as unknown as { lifecycle: { membershipPauses: Set<unknown> } }).lifecycle.membershipPauses.size;
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    const before = await consumersOf(space);
    refusal.on = true;
    await nc().close();
    await until(() => !transportUp(), 5_000);
    await until(() => transportUp(), 20_000);
    const refusedFirst = await until(() => refusal.refused.length > 0, 10_000);
    const asleep = await until(() => sleeping() === 1, 10_000);
    refusal.on = false;
    let held: string[] = [];
    for (let i = 0; i < 100; i++) {
      held = await consumersOf(space);
      if (held.length === 1 && !held.includes(before[0])) break;
      await wait(100);
    }
    const key = memberKey();
    await putMember(space, key);
    const delivered = await until(() => sawPut(rows, key), 10_000);
    check("retained: the rebuild's delete of the old consumer was refused and the retry slept", before.length === 1 && refusedFirst && asleep && refusal.refused.includes(before[0]), { before, refused: refusal.refused, asleep });
    check("retained: the retry's pass deletes the old consumer along with arming the replacement", held.length === 1 && !held.includes(before[0]), { before, held });
    check("retained: the replacement delivers a later change", delivered, { rows: rows.length });
    await handle.stop();
    await ep.stop();
  }

  // A rebuild that lands during a sleeping pause ends it: the next attempt starts at once. The rebuild comes as the 4 s
  // pause starts, so an attempt within 2.5 s of that start can only be a wake-up.
  {
    const space = await newSpace("rebuildwake");
    const { ep, transportUp } = await newEndpoint(space);
    const spy = spyOnRetry(ep);
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    await restartBroker();
    await until(() => transportUp(), 10_000);
    const inLongPause = await until(() => spy.long().length >= 1 && spy.sleeping() === 1, 15_000);
    const pauseStart = spy.long()[0]?.at ?? Date.now();
    await ep.reconnect().catch(() => {});
    const woken = await until(() => spy.attempts.some((t) => t > pauseStart), 2_000);
    const attemptAfter = spy.attempts.find((t) => t > pauseStart);
    await setupSpaceStreams({ servers: SERVERS, space });
    const key = memberKey();
    await putMember(space, key);
    const delivered = await until(() => sawPut(rows, key), 10_000);
    await wait(500);
    const timesSeen = rows.filter((c) => c.type === "member" && c.id === key && c.operation === "PUT").length;
    check("rebuildwake: the retry is inside its 4 s pause while the bucket is absent", inLongPause, { pauses: spy.pauses.length, sleeping: spy.sleeping() });
    check("rebuildwake: a rebuild ends that pause: the next attempt starts within 2.5 s of the pause's start, not after its 4 s", woken && attemptAfter !== undefined && attemptAfter - pauseStart < 2_500, { woken, sinceStart: attemptAfter === undefined ? undefined : attemptAfter - pauseStart });
    check("rebuildwake: the rebuilt watch delivers a later change once, as an update or in its replay, and holds the one consumer", delivered && timesSeen === 1 && (await consumersOf(space)).length === 1, { timesSeen, consumers: await consumersOf(space) });
    await handle.stop();
    await ep.stop();
  }

  // The consumer check after a reconnect asks the broker for the stream and the consumer, and nothing else.
  {
    const space = await newSpace("count");
    const stream = `KV_${membershipBucket(space)}`;
    const sent: string[] = [];
    let counting = false;
    const { ep, transportUp, nc } = await newEndpoint(space, (conn) => {
      const request = conn.request.bind(conn);
      conn.request = (async (subject: string, ...rest: unknown[]) => {
        if (counting) sent.push(subject.replace(/\.oc_[A-Za-z0-9_]+$/, ".<consumer>"));
        return (request as (...a: unknown[]) => Promise<unknown>)(subject, ...rest);
      }) as typeof conn.request;
    });
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    counting = true;
    await nc().reconnect();
    await until(() => !transportUp(), 5_000);
    await until(() => transportUp(), 10_000);
    await wait(2_500);
    counting = false;
    check("count: an intact reconnect costs one stream status and one consumer info per watch", JSON.stringify([...sent].sort()) === JSON.stringify([`$JS.API.CONSUMER.INFO.${stream}.<consumer>`, `$JS.API.STREAM.INFO.${stream}`].sort()), sent);
    await handle.stop();
    await ep.stop();
  }

  // Two broker restarts, the second landing while the re-arm made after the first still retires the old
  // consumer: the replacement made before the second restart is gone with it and must be checked again.
  {
    const space = await newSpace("tworestarts");
    const stream = `KV_${membershipBucket(space)}`;
    const hold = { on: false, held: 0, release: () => {} };
    const gate = new Promise<void>((resolve) => { hold.release = resolve; });
    const { ep, transportUp } = await newEndpoint(space, (conn) => {
      const request = conn.request.bind(conn);
      conn.request = (async (subject: string, ...rest: unknown[]) => {
        if (hold.on && subject.startsWith(`$JS.API.CONSUMER.DELETE.${stream}.`)) { hold.held++; await gate; }
        return (request as (...a: unknown[]) => Promise<unknown>)(subject, ...rest);
      }) as typeof conn.request;
    });
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    hold.on = true;
    await restartBroker();
    await setupSpaceStreams({ servers: SERVERS, space });
    const heldFirst = await until(() => hold.held > 0, 15_000);
    await restartBroker();
    await setupSpaceStreams({ servers: SERVERS, space });
    await until(() => transportUp(), 15_000);
    await wait(500);
    hold.on = false;
    hold.release();
    const key = memberKey();
    await wait(1_500);
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 15_000);
    check("tworestarts: the first re-arm was holding the old consumer's delete when the second restart came", heldFirst, hold.held);
    check("tworestarts: the watch is checked again after the second restart and delivers a later change within 15 s", seen, { rows: rows.length });
    await handle.stop();
    await ep.stop();
  }

  // A reconnect on the same connection that lands during a sleeping pause ends it: the next attempt starts at once. The
  // bucket is created before the reconnect, so the attempt that follows it succeeds and the watch delivers.
  {
    const space = await newSpace("pausewake");
    const { ep, transportUp, nc } = await newEndpoint(space);
    const spy = spyOnRetry(ep);
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    await restartBroker();
    await until(() => transportUp(), 10_000);
    const inLongPause = await until(() => spy.long().length >= 1 && spy.sleeping() === 1, 15_000);
    const pauseStart = spy.long()[0]?.at ?? Date.now();
    await setupSpaceStreams({ servers: SERVERS, space });
    const socket = nc();
    await socket.reconnect();
    const woken = await until(() => spy.attempts.some((t) => t > pauseStart), 2_500);
    const attemptAfter = spy.attempts.find((t) => t > pauseStart);
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 20_000);
    check("pausewake: the retry is inside its 4 s pause when the reconnect lands", inLongPause, { pauses: spy.pauses.length, sleeping: spy.sleeping() });
    check("pausewake: the reconnect ends the pause: the next attempt starts within 2.5 s of the pause's start, not after its 4 s", woken && attemptAfter !== undefined && attemptAfter - pauseStart < 2_500, { woken, sinceStart: attemptAfter === undefined ? undefined : attemptAfter - pauseStart });
    check("pausewake: the watch then delivers a later change", seen, { seen });
    await handle.stop();
    await ep.stop();
  }

  // Three reconnect triggers. Trigger 1 is the reconnect after the first restart and starts a pass. Trigger 2 is
  // delivered synchronously as that pass's runner ends, and its pass is made to replace the watch. That
  // replacement is held after its consumer was created on the broker, the broker restarts a second time (trigger 3
  // is the reconnect after it), and the replacement is released: it installs a consumer the second restart already
  // removed. The watch must end armed on a consumer that exists and deliver a later change.
  {
    const space = await newSpace("three");
    const { ep } = await newEndpoint(space);
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    type Subs = Record<string, (...a: unknown[]) => Promise<unknown>> & { rearmMembershipWatchesAfterReconnect: () => void };
    const subs = (ep as unknown as { subscriptions: Subs }).subscriptions;
    const runner = ["runMembershipWatchRetry", "runMembershipWatch"].find((n) => typeof subs[n] === "function");
    if (!runner) throw new Error("three: no retry runner found on the subscriptions part");
    let triggers = 0, ended = 0, forceReplace = false, hold = false, held = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const rearm = subs.rearmMembershipWatchesAfterReconnect.bind(subs);
    subs.rearmMembershipWatchesAfterReconnect = () => { triggers++; rearm(); };
    const run = subs[runner].bind(subs);
    subs[runner] = async (...args) => {
      const result = await run(...args);
      if (++ended === 1) { forceReplace = true; hold = true; subs.rearmMembershipWatchesAfterReconnect(); }
      return result;
    };
    const intact = subs.membershipWatchIntact.bind(subs);
    subs.membershipWatchIntact = async (...args) => {
      if (forceReplace) { forceReplace = false; return false; }
      return intact(...args);
    };
    const feed = (ep as unknown as { conn: { membershipFeedKv: { js: { consumers: { getPushConsumer: (...a: unknown[]) => Promise<unknown> } } } } }).conn.membershipFeedKv.js.consumers;
    const getPushConsumer = feed.getPushConsumer.bind(feed);
    feed.getPushConsumer = async (...args) => {
      const made = await getPushConsumer(...args);
      if (hold) { hold = false; held = true; await gate; }
      return made;
    };
    const intents = () => [...(ep as unknown as { conn: { membershipFeedWatches: Set<{ consumer?: unknown }> } }).conn.membershipFeedWatches];
    await restartBroker();
    await setupSpaceStreams({ servers: SERVERS, space });
    const isHeld = await until(() => held, 30_000);
    await restartBroker();
    await setupSpaceStreams({ servers: SERVERS, space });
    const third = await until(() => triggers >= 3, 15_000);
    await wait(200);
    const noConsumerYet = intents().every((w) => w.consumer === undefined);
    release();
    await wait(1_500);
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 10_000);
    check("three: the second pass was holding a replacement with no consumer installed when the third trigger landed", isHeld && third && noConsumerYet, { isHeld, third, noConsumerYet, triggers });
    check("three: the watch ends armed on a consumer that exists and delivers a change made after the third trigger", seen && (await consumersOf(space)).length === 1, { seen, consumers: await consumersOf(space) });
    await handle.stop();
    await ep.stop();
  }

  // A trigger that arrives during a running pass whose attempt then rejects: the next attempt starts at once, not
  // after the pause. The first attempt is held until the trigger has landed, then rejected.
  {
    const space = await newSpace("rejecttrigger");
    const { ep } = await newEndpoint(space);
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    type Subs = { reviveMembershipWatch: (...a: unknown[]) => Promise<void>; rearmMembershipWatchesAfterReconnect: () => void };
    const subs = (ep as unknown as { subscriptions: Subs }).subscriptions;
    const revive = subs.reviveMembershipWatch.bind(subs);
    const startedAt: number[] = [];
    let rejected = false;
    subs.reviveMembershipWatch = async (...args) => {
      startedAt.push(Date.now());
      if (!rejected) {
        rejected = true;
        subs.rearmMembershipWatchesAfterReconnect();
        await wait(200);
        throw new Error("the attempt failed after the trigger landed");
      }
      return revive(...args);
    };
    subs.rearmMembershipWatchesAfterReconnect();
    await until(() => startedAt.length >= 2, 5_000);
    subs.reviveMembershipWatch = revive;
    const gap = startedAt.length >= 2 ? startedAt[1] - startedAt[0] : undefined;
    check("rejecttrigger: the attempt after a trigger that landed during a failing attempt starts within 1 s, not after the 1 s pause", gap !== undefined && gap < 900, { gap, startedAt: startedAt.length });
    await handle.stop();
    await ep.stop();
  }

  // A failed re-arm is reported once for a run of failures and again when the kind of failure changes, so a permanent
  // failure does not hide behind a transient one that came first. A success starts a new run.
  {
    const space = await newSpace("report");
    const { ep } = await newEndpoint(space);
    const warnings: string[] = [];
    ep.removeAllListeners("warning");
    ep.on("warning", (e: Error) => warnings.push(e.message));
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    type Subs = { reviveMembershipWatch: (...a: unknown[]) => Promise<void>; rearmMembershipWatchesAfterReconnect: () => void };
    const subs = (ep as unknown as { subscriptions: Subs }).subscriptions;
    const revive = subs.reviveMembershipWatch.bind(subs);
    const script: Error[] = [
      new JetStreamApiError({ code: 404, err_code: JetStreamApiCodes.StreamNotFound, description: "stream not found" }),
      new JetStreamApiError({ code: 404, err_code: JetStreamApiCodes.StreamNotFound, description: "stream not found" }),
      new TimeoutError(),
      new TimeoutError(),
      new Error("a retired membership consumer could not be deleted yet"),
      new Error("membership watch needs the @nats-io/kv Bucket implementation"),
      new Error("membership watch needs the @nats-io/kv Bucket implementation"),
    ];
    let calls = 0;
    subs.reviveMembershipWatch = async (...args) => {
      calls++;
      const next = script.shift();
      if (next) throw next;
      return revive(...args);
    };
    subs.rearmMembershipWatchesAfterReconnect();
    while (script.length > 0 || calls < 8) {
      const seen = calls;
      if (!(await until(() => calls > seen, 3_000))) subs.rearmMembershipWatchesAfterReconnect();
      if (calls >= 20) break;
    }
    await wait(500);
    const reports = warnings.filter((w) => w.includes("not fully re-armed"));
    check("report: seven failures of four kinds in a row, two of them plain errors with different messages, are reported four times, once per kind", reports.length === 4 && /stream not found/.test(reports[0]) && /timeout/i.test(reports[1]) && /could not be deleted/.test(reports[2]) && /Bucket implementation/.test(reports[3]), reports);
    script.push(new JetStreamApiError({ code: 404, err_code: JetStreamApiCodes.StreamNotFound, description: "stream not found" }));
    subs.rearmMembershipWatchesAfterReconnect();
    await until(() => calls >= 10, 10_000);
    if (calls < 10) subs.rearmMembershipWatchesAfterReconnect();
    await wait(300);
    const afterSuccess = warnings.filter((w) => w.includes("not fully re-armed"));
    check("report: a failure after a success starts a new run and is reported again", afterSuccess.length === 5, afterSuccess);
    subs.reviveMembershipWatch = revive;
    await handle.stop();
    await ep.stop();
  }

  // A rebuild that tears its epoch down while the watch's retry sleeps: the loop is woken by the teardown, and it must not
  // arm on the epoch that is being torn down. The rebuild takes the branch that waits for cleanup before it drops the
  // connection (the transport reported down), and the wait is widened so that the woken loop has time to run.
  {
    const space = await newSpace("teardown");
    const { ep, transportUp, nc } = await newEndpoint(space);
    const spy = spyOnRetry(ep);
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    type Subs = { armMembershipWatch: (...a: unknown[]) => Promise<void> };
    const subs = (ep as unknown as { subscriptions: Subs }).subscriptions;
    const arm = subs.armMembershipWatch.bind(subs);
    const internals = ep as unknown as { conn: { nc?: NatsConnection; nativeBound: boolean }; deliveryLease: { settleDeliveryLeaseWatches: () => Promise<void> } };
    const lease = internals.deliveryLease;
    const settle = lease.settleDeliveryLeaseWatches.bind(lease);
    let widen = false;
    lease.settleDeliveryLeaseWatches = async () => { if (widen) await wait(600); return settle(); };
    let oldSocket: NatsConnection | undefined;
    const armsOnTornEpoch: string[] = [];
    subs.armMembershipWatch = async (...args) => {
      if (widen && internals.conn.nc !== undefined && internals.conn.nc === oldSocket) armsOnTornEpoch.push(`old socket closed: ${oldSocket.isClosed()}`);
      return arm(...args);
    };
    await restartBroker();
    await until(() => transportUp(), 10_000);
    const inLongPause = await until(() => spy.long().length >= 1 && spy.sleeping() === 1, 15_000);
    oldSocket = nc();
    await setupSpaceStreams({ servers: SERVERS, space });
    internals.conn.nativeBound = false;
    widen = true;
    const outcome = await ep.reconnect().then(() => "resolved", (e: Error) => `rejected: ${e.message}`);
    widen = false;
    subs.armMembershipWatch = arm;
    lease.settleDeliveryLeaseWatches = settle;
    await wait(500);
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 20_000);
    check("teardown: the retry was inside its long pause when the rebuild began", inLongPause && outcome === "resolved", { inLongPause, outcome });
    check("teardown: no arm starts on the epoch that the rebuild is tearing down", armsOnTornEpoch.length === 0, { armsOnTornEpoch });
    check("teardown: after the rebuild the watch delivers a later change and the broker holds exactly its consumer", seen && (await consumersOf(space)).length === 1, { seen, consumers: await consumersOf(space) });
    await handle.stop().catch(() => {});
    await ep.stop();
  }

  // A retired consumer whose delete keeps timing out must not stop an arm. The first reconnect retires a consumer with every
  // delete refused; a rebuild then re-arms the watch while the deletes are still refused. The watch must be armed and deliver,
  // the undeleted name must stay in the retired list, and once deletes work a later pass must remove it.
  {
    const space = await newSpace("cleanup");
    const stream = `KV_${membershipBucket(space)}`;
    const control = { refuse: false, missing: false, refused: [] as string[] };
    const { ep, transportUp, nc } = await newEndpoint(space, (conn) => {
      const request = conn.request.bind(conn);
      conn.request = (async (subject: string, ...rest: unknown[]) => {
        if (control.missing && subject.startsWith(`$JS.API.CONSUMER.INFO.${stream}.`)) throw new JetStreamApiError({ code: 404, err_code: JetStreamApiCodes.ConsumerNotFound, description: "consumer not found" });
        if (control.refuse && subject.startsWith(`$JS.API.CONSUMER.DELETE.${stream}.`)) { control.refused.push(subject.split(".").pop() as string); throw new TimeoutError(); }
        return (request as (...a: unknown[]) => Promise<unknown>)(subject, ...rest);
      }) as typeof conn.request;
    });
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    const first = await consumersOf(space);
    control.refuse = true;
    control.missing = true;
    await nc().reconnect();
    await until(() => !transportUp(), 5_000);
    await until(() => transportUp(), 10_000);
    const retiredFirst = await until(() => control.refused.includes(first[0]), 10_000);
    control.missing = false;
    const retiredList = () => ((ep as unknown as { subscriptions: { conn: { membershipFeedWatches: Set<{ retired?: { name: string }[] }> } } }).subscriptions.conn.membershipFeedWatches.values().next().value?.retired ?? []).map((r) => r.name);
    const outcome = await ep.reconnect().then(() => "resolved", (e: Error) => `rejected: ${e.message}`);
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 10_000);
    const keptWhileRefused = retiredList().includes(first[0]);
    control.refuse = false;
    (ep as unknown as { subscriptions: { rearmMembershipWatchesAfterReconnect: () => void } }).subscriptions.rearmMembershipWatchesAfterReconnect();
    const cleaned = await until(() => retiredList().length === 0, 10_000);
    const left = await consumersOf(space);
    check("cleanup: the first reconnect retired a consumer and its delete was refused", first.length === 1 && retiredFirst, { first, refused: control.refused.length });
    check("cleanup: a rebuild with every delete still refused arms the watch and it delivers a later change", outcome === "resolved" && seen, { outcome, seen });
    check("cleanup: the consumer that could not be deleted stays in the retired list while deletes are refused", keptWhileRefused, { retired: retiredList() });
    check("cleanup: once deletes work a later pass deletes it, and the broker holds only the watch's consumer", cleaned && left.length === 1 && !left.includes(first[0]), { cleaned, first, left });
    await handle.stop().catch(() => {});
    await ep.stop();
  }

  // A consumer retired with every delete refused is deleted by the loop itself once deletes work, with no further trigger: a
  // rebuild that arms the watch while retired entries remain asks the loop for another pass.
  {
    const space = await newSpace("selfclean");
    const stream = `KV_${membershipBucket(space)}`;
    const control = { refuse: false, missing: false, refused: [] as string[] };
    const { ep, transportUp, nc } = await newEndpoint(space, (conn) => {
      const request = conn.request.bind(conn);
      conn.request = (async (subject: string, ...rest: unknown[]) => {
        if (control.missing && subject.startsWith(`$JS.API.CONSUMER.INFO.${stream}.`)) throw new JetStreamApiError({ code: 404, err_code: JetStreamApiCodes.ConsumerNotFound, description: "consumer not found" });
        if (control.refuse && subject.startsWith(`$JS.API.CONSUMER.DELETE.${stream}.`)) { control.refused.push(subject.split(".").pop() as string); throw new TimeoutError(); }
        return (request as (...a: unknown[]) => Promise<unknown>)(subject, ...rest);
      }) as typeof conn.request;
    });
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    const first = await consumersOf(space);
    control.refuse = true;
    control.missing = true;
    await nc().reconnect();
    await until(() => !transportUp(), 5_000);
    await until(() => transportUp(), 10_000);
    await until(() => control.refused.includes(first[0]), 10_000);
    control.missing = false;
    await ep.reconnect();
    control.refuse = false;
    const cleaned = await until(() => true, 0) && await (async () => { for (let i = 0; i < 400; i++) { if (!(await consumersOf(space)).includes(first[0])) return true; await wait(100); } return false; })();
    check("selfclean: with no further trigger the loop deletes the consumer once deletes work again", cleaned, { first, left: await consumersOf(space) });
    await handle.stop().catch(() => {});
    await ep.stop();
  }

  // The client library recreates an ordered consumer under a new name after a gap, and tells the endpoint only when the
  // broker has answered the create. A reconnect check that lands in between sees the old name missing on the broker. It must
  // not replace a consumer the library is recreating on the same store: the broker would be left with two consumers.
  {
    const space = await newSpace("recreate");
    const stream = `KV_${membershipBucket(space)}`;
    const gate = { on: false, held: 0, release: () => {} };
    const released = new Promise<void>((resolve) => { gate.release = resolve; });
    const { ep } = await newEndpoint(space, (conn) => {
      const request = conn.request.bind(conn);
      conn.request = (async (subject: string, ...rest: unknown[]) => {
        if (gate.on && subject.startsWith(`$JS.API.CONSUMER.CREATE.${stream}`)) { gate.on = false; gate.held++; await released; }
        return (request as (...a: unknown[]) => Promise<unknown>)(subject, ...rest);
      }) as typeof conn.request;
    });
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    const intents = () => [...(ep as unknown as { conn: { membershipFeedWatches: Set<{ iter?: { reset: () => void } }> } }).conn.membershipFeedWatches];
    gate.on = true;
    intents()[0].iter?.reset();
    const held = await until(() => gate.held > 0, 5_000);
    (ep as unknown as { subscriptions: { rearmMembershipWatchesAfterReconnect: () => void } }).subscriptions.rearmMembershipWatchesAfterReconnect();
    await wait(1_000);
    gate.release();
    await wait(2_000);
    const consumers = await consumersOf(space);
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 10_000);
    check("recreate: the library's recreate was in flight when the reconnect check ran", held, { held: gate.held });
    check("recreate: the check does not replace the consumer the library is recreating, so the broker holds one consumer and one replay was delivered", consumers.length === 1 && replays(rows) === 1, { consumers, replays: replays(rows) });
    check("recreate: the watch delivers a later change", seen, { seen });
    await handle.stop().catch(() => {});
    await ep.stop();
  }

  // The client library recreates an ordered consumer under a serial of 2 or more. Refusing those creates and leaving the
  // watch's own first create alone isolates the library's recreate from the endpoint's arm.
  const refuseRecreates = (stream: string, control: { on: boolean; refused: number }) => (conn: NatsConnection) => {
    const request = conn.request.bind(conn);
    conn.request = (async (subject: string, ...rest: unknown[]) => {
      const m = new RegExp(`^\\$JS\\.API\\.CONSUMER\\.CREATE\\.${stream}\\.oc_[A-Za-z0-9]+_(\\d+)`).exec(subject);
      if (control.on && m && Number(m[1]) >= 2) { control.refused++; throw new Error("create refused"); }
      return (request as (...a: unknown[]) => Promise<unknown>)(subject, ...rest);
    }) as typeof conn.request;
  };

  // The reconnect check and its grace read `name` off the client library's consumer object, through a cast, because the library does
  // not type it. If an update of the library stops exposing it, the check silently goes to the lookup and the grace stops working.
  // This cell reads the field through the shipped watch: after the arm it is the recorded name, and while the library's recreate
  // is refused it is a different string.
  {
    const space = await newSpace("libname");
    const stream = `KV_${membershipBucket(space)}`;
    const control = { on: false, refused: 0 };
    const { ep } = await newEndpoint(space, refuseRecreates(stream, control));
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    type Intent = { consumer?: { name?: unknown; reset?: unknown }; consumerName?: string; iter?: { reset: () => void } };
    const intent = [...(ep as unknown as { conn: { membershipFeedWatches: Set<Intent> } }).conn.membershipFeedWatches][0];
    const afterArm = intent.consumer?.name;
    const recorded = intent.consumerName;
    control.on = true;
    intent.iter?.reset();
    const renamed = await until(() => typeof intent.consumer?.name === "string" && intent.consumer.name !== recorded, 5_000);
    const whileRefused = intent.consumer?.name;
    check("libname: after the arm the client library's consumer object exposes `name` as a string equal to the recorded consumer name", typeof afterArm === "string" && afterArm === recorded, { afterArm, recorded });
    check("libname: while the library's recreate is refused its consumer object's `name` is a string that differs from the recorded name", renamed && typeof whileRefused === "string" && whileRefused !== recorded, { whileRefused, recorded, refused: control.refused });
    control.on = false;
    await handle.stop().catch(() => {});
    await ep.stop();
  }

  // The library gives up after 30 failed creates when nothing was ever received: it ends its status iterator and tells the
  // caller through onClosed. The watch is then not alive. Nothing else triggers a pass here, so the watch must request one
  // itself, and once creates work again it must deliver. Takes the library's own backoff: 65 to 194 s.
  {
    const space = await newSpace("gaveup");
    const stream = `KV_${membershipBucket(space)}`;
    const control = { on: false, refused: 0 };
    const { ep } = await newEndpoint(space, refuseRecreates(stream, control));
    const rows: MembershipChange[] = [];
    const closed: Error[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); }, (err) => { closed.push(err); });
    await until(() => replays(rows) > 0, 5_000);
    const intent = [...(ep as unknown as { conn: { membershipFeedWatches: Set<{ iter?: { reset: () => void } }> } }).conn.membershipFeedWatches][0];
    control.on = true;
    intent.iter?.reset();
    const gaveUp = await until(() => closed.length > 0, 260_000);
    control.on = false;
    await wait(500);
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 20_000);
    check("gaveup: the library refused 30 creates and gave up, which the caller was told", gaveUp && control.refused >= 30, { gaveUp, refused: control.refused, closed: closed.length });
    check("gaveup: the watch is then replaced without any other trigger and delivers a later change", seen && (await consumersOf(space)).length === 1, { seen, consumers: await consumersOf(space) });
    await handle.stop().catch(() => {});
    await ep.stop();
  }

  // A watch that has received a message never makes the library give up: it retries for good. The reconnect check holds off
  // while the library is recreating, for a bounded time, and then replaces the watch.
  {
    const space = await newSpace("bound");
    await putMember(space, memberKey());
    const stream = `KV_${membershipBucket(space)}`;
    const control = { on: false, refused: 0 };
    const { ep, nc } = await newEndpoint(space, refuseRecreates(stream, control));
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    type Subs = { armMembershipWatch: (...a: unknown[]) => Promise<void> };
    const subs = (ep as unknown as { subscriptions: Subs }).subscriptions;
    const arm = subs.armMembershipWatch.bind(subs);
    const armedAt: number[] = [];
    subs.armMembershipWatch = (...args) => { armedAt.push(Date.now()); return arm(...args); };
    const receivedBefore = rows.some((c) => c.type === "member");
    const intent = [...(ep as unknown as { conn: { membershipFeedWatches: Set<{ iter?: { reset: () => void } }> } }).conn.membershipFeedWatches][0];
    control.on = true;
    const resetAt = Date.now();
    intent.iter?.reset();
    await wait(300);
    await nc().reconnect();
    const replacedInTime = await until(() => armedAt.length > 0, 70_000);
    const replacedAfter = armedAt.length > 0 ? armedAt[0] - resetAt : undefined;
    control.on = false;
    await wait(500);
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 20_000);
    subs.armMembershipWatch = arm;
    check("bound: the watch had received a message, so the library never gives up; its recreates kept failing and the check replaced the watch after holding off for 25 to 45 s", receivedBefore && replacedInTime && replacedAfter !== undefined && replacedAfter >= 25_000 && replacedAfter <= 45_000, { replacedInTime, replacedAfter, refused: control.refused });
    check("bound: the replaced watch delivers a later change and the broker holds one consumer", seen && (await consumersOf(space)).length === 1, { seen, consumers: await consumersOf(space) });
    await handle.stop().catch(() => {});
    await ep.stop();
  }

  // The profile that reads the membership store may create and look up its watch consumers but not delete them, so the
  // client library's own delete of the old name is refused. That consumer then stays on the broker under the recorded name
  // while the library, which has already moved its subscription, creates the next one. After the grace the watch must be
  // replaced even though the recorded name is still there, and the loop must be paced while it cannot be.
  {
    const space = await newSpace("keptdead");
    await putMember(space, memberKey());
    const stream = `KV_${membershipBucket(space)}`;
    const control = { on: false, refused: 0 };
    const refuse = refuseRecreates(stream, control);
    const { ep, nc } = await newEndpoint(space, (conn) => {
      refuse(conn);
      const request = conn.request.bind(conn);
      conn.request = (async (subject: string, ...rest: unknown[]) => {
        if (control.on && subject.startsWith(`$JS.API.CONSUMER.DELETE.${stream}.`)) throw new Error("delete refused");
        return (request as (...a: unknown[]) => Promise<unknown>)(subject, ...rest);
      }) as typeof conn.request;
    });
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    const receivedBefore = rows.some((c) => c.type === "member");
    const intent = [...(ep as unknown as { conn: { membershipFeedWatches: Set<{ iter?: { reset: () => void } }> } }).conn.membershipFeedWatches][0];
    const recorded = (await consumersOf(space))[0];
    control.on = true;
    intent.iter?.reset();
    await wait(300);
    await nc().reconnect();
    const holdsRecorded = (await consumersOf(space)).includes(recorded);
    // Passes are counted at the shipped pass entry, over a fixed window that starts when the grace has ended.
    type Subs = { reviveMembershipWatch: (...a: unknown[]) => Promise<void> };
    const subs = (ep as unknown as { subscriptions: Subs }).subscriptions;
    const revive = subs.reviveMembershipWatch.bind(subs);
    const passAt: number[] = [];
    subs.reviveMembershipWatch = (...args) => { passAt.push(Date.now()); return revive(...args); };
    await wait(31_000);
    const before = passAt.length;
    await wait(10_000);
    const passesInWindow = passAt.length - before;
    // The grace has ended, the old name is still there and the library's creates are still refused, so only a replacement
    // made by the endpoint can deliver. (Once creates work again the library recreates the consumer itself, which would
    // heal the watch whatever the endpoint does.)
    const stillThere = (await consumersOf(space)).includes(recorded);
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 15_000);
    const bound = (await consumersOf(space)).length;
    control.on = false;
    subs.reviveMembershipWatch = revive;
    check("keptdead: the watch had received a message and the old consumer is still on the broker under the recorded name", receivedBefore && holdsRecorded && stillThere, { receivedBefore, holdsRecorded, stillThere });
    check("keptdead: with the old name still standing and the library's creates still refused, the watch is replaced within 15 s of the grace and delivers a later change", seen, { seen, refused: control.refused, consumers: bound });
    check("nospin: in the refused state the loop is paced, at most 6 passes in the 10 s after the grace, not hundreds", passesInWindow <= 6, { passesInWindow });
    await handle.stop().catch(() => {});
    await ep.stop();
  }

  // A create that the client library has already sent when the watch is replaced can land on the broker under a new name that
  // nothing records. The replacement deletes the name it recorded, not that one. The broker's own report of that consumer says
  // what is left: it has no subscriber, and it is removed after its inactive threshold.
  {
    const space = await newSpace("late");
    const stream = `KV_${membershipBucket(space)}`;
    const gate = { on: false, held: 0, release: () => {} };
    const released = new Promise<void>((resolve) => { gate.release = resolve; });
    const { ep } = await newEndpoint(space, (conn) => {
      const request = conn.request.bind(conn);
      conn.request = (async (subject: string, ...rest: unknown[]) => {
        const m = new RegExp(`^\\$JS\\.API\\.CONSUMER\\.CREATE\\.${stream}\\.oc_[A-Za-z0-9]+_(\\d+)`).exec(subject);
        if (gate.on && m && Number(m[1]) >= 2) { gate.on = false; gate.held++; await released; }
        return (request as (...a: unknown[]) => Promise<unknown>)(subject, ...rest);
      }) as typeof conn.request;
    });
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    const intent = [...(ep as unknown as { conn: { membershipFeedWatches: Set<{ iter?: { reset: () => void }; consumerName?: string }> } }).conn.membershipFeedWatches][0];
    gate.on = true;
    intent.iter?.reset();
    const held = await until(() => gate.held > 0, 5_000);
    type Subs = { membershipWatchIntact: (...a: unknown[]) => Promise<boolean>; rearmMembershipWatchesAfterReconnect: () => void };
    const subs = (ep as unknown as { subscriptions: Subs }).subscriptions;
    const intact = subs.membershipWatchIntact.bind(subs);
    subs.membershipWatchIntact = async () => { subs.membershipWatchIntact = intact; return false; };
    subs.rearmMembershipWatchesAfterReconnect();
    await wait(1_500);
    const liveName = intent.consumerName;
    gate.release();
    await wait(2_000);
    const jsz = await (await fetch(`http://127.0.0.1:${MON}/jsz?consumers=true&streams=true&accounts=true&config=true`)).json() as
      { account_details?: { stream_detail?: { name: string; consumer_detail?: { name: string; push_bound?: boolean; config?: { inactive_threshold?: number } }[] }[] }[] };
    const mine = (jsz.account_details ?? []).flatMap((a) => a.stream_detail ?? []).filter((st) => st.name === stream).flatMap((st) => st.consumer_detail ?? []);
    const live = mine.filter((c) => c.name === liveName);
    const others = mine.filter((c) => c.name !== liveName);
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 10_000);
    check("late: the create the library had already sent was held while the watch was replaced", held && liveName !== undefined, { held: gate.held, liveName });
    check("late: the live watch's consumer is on the broker with a subscriber, and the watch delivers", live.length === 1 && live[0].push_bound === true && seen, { live, seen });
    check("late: any other consumer has no subscriber and an inactive threshold of 300 s", others.every((c) => c.push_bound !== true && c.config?.inactive_threshold === 300_000_000_000), { others });
    await handle.stop().catch(() => {});
    await ep.stop();
  }

  // The old consumer's callback is muted from the moment the replacement starts, so a change the old consumer would deliver
  // while the replacement is being armed reaches the caller only through the replacement's replay. A change written during
  // the arm must reach the caller exactly once, as an update or in the replay.
  {
    const space = await newSpace("overlap");
    const { ep } = await newEndpoint(space);
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    type Subs = { armMembershipWatch: (...a: unknown[]) => Promise<void>; membershipWatchIntact: (...a: unknown[]) => Promise<boolean>; rearmMembershipWatchesAfterReconnect: () => void };
    const subs = (ep as unknown as { subscriptions: Subs }).subscriptions;
    const arm = subs.armMembershipWatch.bind(subs);
    const intact = subs.membershipWatchIntact.bind(subs);
    const key = memberKey();
    let armsSeen = 0;
    subs.membershipWatchIntact = async (...args) => { subs.membershipWatchIntact = intact; return false; };
    subs.armMembershipWatch = async (...args) => {
      subs.armMembershipWatch = arm;
      armsSeen++;
      await putMember(space, key);
      await wait(700);
      return arm(...args);
    };
    subs.rearmMembershipWatchesAfterReconnect();
    await until(() => armsSeen > 0, 5_000);
    await wait(3_000);
    const updates = rows.filter((c) => c.type === "member" && c.id === key && c.operation === "PUT" && c.update).length;
    const replayed = rows.filter((c) => c.type === "member" && c.id === key && c.operation === "PUT" && !c.update).length;
    check("overlap: the change written while the replacement was being armed reached the caller", updates + replayed >= 1, { updates, replayed });
    check("overlap: that change reached the caller once, as an update or in the replay, not both", updates + replayed === 1, { updates, replayed });
    await handle.stop().catch(() => {});
    await ep.stop();
  }

  // An endpoint with no "error" listener whose rebuild fails while the membership store is absent must still
  // re-arm its watch: an emit must not be able to stop the retry from being armed.
  {
    const space = await newSpace("noerror");
    let conn: NatsConnection | undefined;
    const ep = new CotalEndpoint({
      space, servers: SERVERS, consume: false, watchPresence: false, registerPresence: false,
      card: { name: "no-error-listener", kind: "endpoint" }, onConnection: (nc) => { conn = nc; },
    });
    ep.on("warning", () => {});
    let up = false;
    ep.on("transport", (state) => { up = state.connected; });
    endpoints.push(ep);
    await ep.start();
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); });
    await until(() => replays(rows) > 0, 5_000);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => { uncaught.push(error); };
    process.on("uncaughtException", onUncaught);
    await restartBroker();
    await until(() => up, 10_000);
    let rebuildError: string | undefined;
    await ep.reconnect().catch((e: Error) => { rebuildError = e.message; });
    await wait(500);
    await setupSpaceStreams({ servers: SERVERS, space });
    const key = memberKey();
    await putMember(space, key);
    const seen = await until(() => sawPut(rows, key), 20_000);
    process.off("unhandledRejection", onUnhandled);
    process.off("uncaughtException", onUncaught);
    void conn;
    check("noerror: with no error listener the watch is re-armed after a rebuild that failed with the store absent", seen && (await consumersOf(space)).length === 1, { seen, consumers: await consumersOf(space) });
    check("noerror: the rebuild itself does not fail because the retry could not be armed", rebuildError === undefined, { rebuildError });
    check("noerror: nothing was thrown out of the rebuild or left unhandled", unhandled.length === 0 && uncaught.length === 0, { unhandled: unhandled.map(String), uncaught: uncaught.map(String) });
    await handle.stop();
    await ep.stop();
  }

  console.log(`\nMEMBERSHIP-WATCH-RECONNECT SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed)`);
} catch (e) {
  fail++;
  console.log(`  ✗ FAIL: ${(e as Error).message}`);
} finally {
  await Promise.allSettled(endpoints.map((ep) => ep.stop()));
  await killAndAwaitExit(broker, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}
process.exit(fail === 0 ? 0 : 1);
