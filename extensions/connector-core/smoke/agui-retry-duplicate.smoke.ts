/**
 * THE RETRY-DUPLICATE PROBE: the msgID hard gate, and it closes here or not at all.
 *
 * THE THING BEING PROVED. The emitter freezes `{id, E}` at transition 1 and republishes them
 * unchanged after a crash. The design's whole safety argument for that is: on an R1 stream the
 * broker evaluates the SUBJECT EXPECTATION before the dedup cache, so a retry either stores or
 * conflicts, and NEVER comes back `duplicate: true`. If it ever does, the frame under our id was
 * written by somebody else, and folding its `ackSeq` would advance the frontier AND the source
 * cursor past events that were never published — silent loss of real events, with no `seq` gap
 * anywhere for a consumer to notice.
 *
 * **AN ARGUMENT CANNOT CLOSE THIS AND NOTHING HERE TRIES TO.** `smoke:cas-preflight-cluster`
 * already measures the broker-level fact (R1 conflicts, R3 duplicates). What it does not touch is
 * the EMITTER: that when a duplicate ack does arrive, the emitter halts, and the frontier and the
 * source cursor are still where they were — on disk, not in the object that just halted.
 *
 * HOW THE DUPLICATE IS FORCED, because this is the part that has to be real. The JetStream dedup
 * cache is STREAM-WIDE, not per-subject. So a message pre-seeded under our frozen `{msgID}` on a
 * DIFFERENT subject of the same stream leaves our subject's tip untouched — the frozen expectation
 * still holds, the expectation check therefore PASSES, and the dedup check is reached and fires.
 * That is exactly the "a foreign body holds our id" case, produced rather than simulated,
 * and it is the only way to observe a duplicate ack on an R1 stream.
 *
 * THE CONFIGURATION IS IN EVERY CELL NAME, because "it halted" is not a finding without it. The
 * discriminator for the ordering is the stream's REPLICATION FACTOR, not whether a cluster exists,
 * so `standalone-R1` and `cluster-R1` are separate arms and both must show the same behaviour — a
 * suite that only ran one of them would leave the topology framing untested, which is the framing
 * an earlier revision of the design got wrong.
 *
 * THE CONTROL IS THE INVERSE OF THE PREDICATE, not merely a different input. An emitter that halts
 * on EVERY retry passes every halt cell here. So each arm also runs a retry whose id was never
 * seeded, and requires it to ack, fold, and move the frontier — through the same code path.
 *
 * KILL SET, predicted as NAMES before the run, and ALL THREE KILLED:
 *   X1  accept a duplicate ack as success instead of halting
 *       KILLED on `standalone-R1: the frontier is UNCHANGED ON DISK after the halt`. Note which cell
 *       does NOT die: `NOTHING was stored on the event subject` stays green, correctly — the frame
 *       still never reached the wire. The damage is entirely in what gets FOLDED, which is why the
 *       on-disk frontier is the assertion and not the broker's message count.
 *   X2  mint a FRESH id on retry instead of republishing the frozen one
 *       KILLED on `a RETRY under a pre-seeded frozen msgID HALTS the emitter`. This is the cell that
 *       proves the probe is exercising the FROZEN id rather than any id: with a fresh one the seed
 *       is simply not hit and everything succeeds.
 *   X3  halt with the WRONG reason (`cas-loss`) on a duplicate ack
 *       KILLED. A refusal cell has to assert WHICH refusal, or a throw from anywhere else on the
 *       path scores as a pass.
 *
 * WHAT THIS SUITE DOES NOT COVER, said rather than left as a silent hole: the R3 arm. An endpoint
 * cannot even START against a replicated chat stream — `ensureStreams` creates the canonical R1
 * config and the server refuses the mismatch — so reaching R3 needs a delete-and-recreate through a
 * raw JetStream manager, which is not a dependency of this package and should not become one for a
 * test. That case is covered by COMPOSITION rather than here: `smoke:cas-preflight-cluster` drives
 * the shipped check against a real R3 chat stream and proves it REFUSES, and `E1` in
 * `smoke:agui-emitter` proves the emitter runs that check before anything can publish — including
 * before recovery's re-publish. Neither half is sufficient alone and the pair is stated as a pair.
 *
 * THE OTHER REFUSAL A RETRY MEETS (#7513). A frame the broker stored whose ack was lost makes the
 * subject's tip its own sequence, so the retry's frozen expectation is refused with that sequence.
 * The `landed` arms store the frozen frame before recovery and require the retry to settle at that
 * sequence with nothing stored twice: proven by the duplicate window while it is open, and by a read
 * of the channel's newest frame once it has closed. Without that read it halts. A frame that never
 * landed under another writer's tip, and one stored below another writer's tip, still halt.
 *
 * Run: pnpm smoke:agui-retry-duplicate   (needs nats-server on PATH; starts its own brokers)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, nanos } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { CotalEndpoint, chatStream, eventPayloadStream, eventPayloadSubject, isCasLoss, isReachable, mintLifecycleUid, setupSpaceStreams, type Part } from "@cotal-ai/core";
import { aguiFrame, runFinished, runStarted, toolCallResult } from "../src/agui.js";
import { AguiEmitter, AguiEmitterHalted } from "../src/agui-emitter.js";
import { JsonlFileSource } from "../src/durable-source.js";
import { EventWal } from "../src/event-wal.js";
import { ensureEventWalDir } from "../src/agui-wal-path.js";
import { FileSubjectFrontier } from "../src/subject-frontier.js";
import { checkEventStartup } from "../src/event-startup.js";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal, memorySubjectFrontier } from "@cotal-ai/smoke-kit";

let ok = 0,
  fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => {
  if (v) ok++;
  else {
    fail++;
    console.log("  x FAIL:", n, extra ?? "");
  }
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const LIVE_HOST = "broker.cotal.ai";
const OWNER = "local";
const ACTOR = "aaa";
const PRINCIPAL_KEY = `${OWNER}.${ACTOR}`;

const root = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const procs: ChildProcess[] = [];
// One release per broker, and NO store dir attached to any of them. That omission is the whole
// decision, so it is written down rather than left to be inferred.
//
// This suite's own teardown is stronger than the helper's. It kills by pid, WAITS in a bounded
// loop until every proc reports a terminal status, ASSERTS that as a cell, and only then removes
// the tree, because the removal must not race a process still writing into it. The helper's reap
// has no such wait: it kills and removes per entry in set order. So attaching `root` to any one
// entry would let a signalled run delete the tree while later-iterated brokers are still dying,
// reintroducing exactly the race the loop below exists to prevent. There is also no principled
// choice of WHICH entry should carry it, and an arbitrary one is a design smell rather than a
// detail.
//
// The consequence is deliberate: a signalled run kills every broker and LEAVES the tree. That is
// not an oversight, it is the minted token doing its job. Ownership covers the processes; the
// token covers the tree, by making it matchable to a reaper afterwards. Neither covers both, and
// this suite is the one place where paying that price is cheaper than weakening the teardown.
const releases: Array<() => void> = [];

/**
 * Assert on the URL ACTUALLY DIALLED, before anything is dialled.
 *
 * Not on an environment variable, and not once at the top of the file: a manager-hosted seat exports
 * `COTAL_SERVERS=nats://<the live production broker>` into every child process, so a suite that
 * defaults its broker to the environment is pointed at production RIGHT NOW and an env-var check
 * that runs before the default is applied would still pass. Every connection in this file goes
 * through here.
 */
const dial = (servers: string): string => {
  if (servers.includes(LIVE_HOST))
    throw new Error(`refusing to smoke against the live broker: ${servers}`);
  if (!/^nats:\/\/127\.0\.0\.1:\d+$/.test(servers))
    throw new Error(`refusing a broker URL that is not an ephemeral loopback server: ${servers}`);
  return servers;
};

const startStandalone = async (tag: string): Promise<string> => {
  const port = await freePort();
  const conf = join(root, `${tag}.conf`);
  writeFileSync(conf, [`port: ${port}`, `server_name: ${tag}`, `jetstream { store_dir: "${join(root, tag)}" }`].join("\n"));
  const broker = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
  procs.push(broker);
  releases.push(teardownOnSignal(broker));
  const url = `nats://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    if (await isReachable(url)) return url;
    await wait(100);
  }
  throw new Error(`${tag}: broker never became reachable`);
};

const startCluster = async (tag: string): Promise<string> => {
  const ports: number[] = [];
  const routePorts: number[] = [];
  for (let i = 0; i < 3; i++) {
    ports.push(await freePort());
    routePorts.push(await freePort());
  }
  const routes = routePorts.map((p) => `"nats://127.0.0.1:${p}"`).join(",");
  const nodes: Array<{ name: string; broker: ChildProcess; log: string }> = [];
  for (let i = 0; i < 3; i++) {
    const conf = join(root, `${tag}${i}.conf`);
    const log = join(root, `${tag}${i}.log`);
    writeFileSync(conf, [
      `port: ${ports[i]}`,
      `server_name: ${tag}${i}`,
      `log_file: "${log}"`,
      `jetstream { store_dir: "${join(root, `${tag}${i}`)}" }`,
      `cluster { name: ${tag.toUpperCase()}`,
      `  port: ${routePorts[i]}`,
      `  routes: [${routes}] }`,
    ].join("\n"));
    const broker = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
    procs.push(broker);
    releases.push(teardownOnSignal(broker));
    nodes.push({ name: `${tag}${i}`, broker, log });
  }
  const url = `nats://127.0.0.1:${ports[0]}`;
  let up = false;
  for (let i = 0; i < 200 && !up; i++) {
    up = await isReachable(url);
    if (!up) await wait(100);
  }
  if (!up) throw new Error(`${tag}: cluster never became reachable`);

  // Readiness is POLLED, never slept for. A fixed raft-settle delay is a bet on how loaded the box
  // is, and a green that depends on machine load is not a green.
  //
  // It is polled through the SHIPPED endpoint rather than a raw JetStream client, and that is not
  // only about dependencies: `start()` is what the emitter's own arms do, so "ready" here means the
  // exact operation those arms need rather than a proxy for it.
  let ready = false;
  let lastProbe: string | undefined;
  for (let waited = 0; waited < 60_000 && !ready; waited += 500) {
    const probe = new CotalEndpoint({
      space: `ready${randomUUID().slice(0, 8).replace(/-/g, "")}`,
      servers: dial(url),
      card: { name: "readiness", kind: "agent", owner: OWNER, actor: ACTOR, id: ACTOR },
      lifecycleUid: mintLifecycleUid(),
    });
    probe.on("error", () => {});
    try {
      await probe.start();
      await probe.listChannels();
      ready = true;
    } catch (e) {
      lastProbe = e instanceof Error ? e.message : String(e);
      await wait(500);
    } finally {
      await probe.stop().catch(() => {});
    }
  }
  if (!ready) {
    // Say what the probe and each node last reported, so a raft that never elected, a node that
    // exited and a port that was taken read differently in a red run's log (#712).
    const reports = nodes.map(({ name, broker, log }) => {
      const state = broker.exitCode !== null ? `exited ${broker.exitCode}` : broker.signalCode !== null ? `killed by ${broker.signalCode}` : "running";
      const tail = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").slice(-3).map((line) => line.slice(0, 200)).join(" | ") : "no log";
      return `${name} ${state}: ${tail}`;
    });
    throw new Error(`${tag}: JetStream never became usable — the cluster did not form. Last probe: ${lastProbe ?? "none"}. ${reports.join("; ")}`);
  }
  return url;
};

/** A neutral bracket snapshot for fixtures whose subject is NOT the bracket machine. Named so a
 *  reader can see at a glance which cells are about brackets and which merely need the field. */
const BR = { run: undefined, text: [], reasoning: [], tools: [] };

/** A real frame, so what is frozen on disk is what a real emitter would have frozen. */
const frameBody = (epoch: string): Part[] => [
  aguiFrame({
    threadId: "thread-1",
    runId: "r1",
    epoch,
    seq: 1,
    events: [
      runStarted({ threadId: "thread-1", runId: "r1", timestamp: 1 }),
      runFinished({ threadId: "thread-1", runId: "r1", timestamp: 2 }),
    ],
  }) as unknown as Part,
];

/**
 * One arm: bring up an endpoint, seed (or not) the frozen id, drive recovery's retry, and report
 * what the WAL says ON DISK afterwards.
 */
/**
 * What happened on the event subject before recovery's retry:
 * - `decoy`: a foreign body holds the frozen id on ANOTHER subject (the duplicate-ack halt);
 * - `landed`: the frame itself was stored and its ack was lost (#7513);
 * - `landed-window-closed`: the same, with the broker's duplicate window closed since;
 * - `moved-tip`: the frame never landed, and another writer's frame is the tip;
 * - `landed-below-tip`: the frame was stored, and another writer's frame was stored after it.
 */
type Seed = "none" | "decoy" | "landed" | "landed-window-closed" | "moved-tip" | "landed-below-tip";

/** Set the short window before seeding so its expiry timer never uses the original two minutes.
 *  Then poll with a publish that can only duplicate or refuse until the broker proves id expiry. */
const seedAndCloseDuplicateWindow = async (url: string, space: string, ep: CotalEndpoint,
  frame: { channel: string; id: string; parts: Part[] }): Promise<number> => {
  const nc = await connect({ servers: dial(url) });
  try {
    const jsm = await jetstreamManager(nc);
    await jsm.streams.update(chatStream(space), { duplicate_window: nanos(100) });
    const { ack: stored } = await ep.multicastExpecting({ ...frame, expectedLastSubjectSeq: 0 });
    const before = await jsm.streams.info(chatStream(space));
    const deadline = performance.now() + 10_000;
    let closed = false;
    while (performance.now() < deadline) {
      try {
        const { ack } = await ep.multicastExpecting({
          channel: frame.channel, id: frame.id, parts: frame.parts,
          expectedLastSubjectSeq: stored.seq,
          expectedLastMsgId: randomUUID(),
        });
        if (!ack.duplicate || ack.seq !== stored.seq)
          throw new Error(`duplicate-window probe returned an unexpected ack: ${JSON.stringify(ack)}`);
      } catch (e) {
        // Only the last-id guard's refusal proves the broker passed dedup without finding our id.
        // A timeout, a moved tip or any other failure is not evidence of expiry.
        if ((e as { code?: number }).code !== 10070) throw e;
        closed = true;
        break;
      }
      await wait(50);
    }
    const after = await jsm.streams.info(chatStream(space));
    if (!closed || after.config.duplicate_window !== nanos(100) ||
      after.state.last_seq !== before.state.last_seq || after.state.messages !== before.state.messages)
      throw new Error(`duplicate window did not close without a stream write: ${JSON.stringify({ closed, before: before.state, after: after.state })}`);
    return stored.seq;
  } finally {
    await nc.close();
  }
};

/** The endpoint of a seat whose read grant does not cover its own event channel. */
const withoutChannelRead = (ep: CotalEndpoint): CotalEndpoint =>
  new Proxy(ep, {
    get(t, k) {
      if (k === "channelHistoryPage") return undefined;
      const v = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });

const arm = async (opts: { config: string; url: string; seed: Seed; read?: boolean }) => {
  const space = `p${randomUUID().slice(0, 8).replace(/-/g, "")}`;
  const dir = join(root, `wal-${space}`);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });
  const walPath = join(dir, "wal.json");
  const srcPath = join(dir, "session.jsonl");
  writeFileSync(srcPath, "");

  const ep = new CotalEndpoint({
    space,
    servers: dial(opts.url),
    card: { name: "probe-agent", kind: "agent", owner: OWNER, actor: ACTOR, id: ACTOR },
    lifecycleUid: mintLifecycleUid(),
  });
  ep.on("error", () => {});
  await ep.start();

  const frozenId = randomUUID();
  const events = `events.${PRINCIPAL_KEY}`;
  const foreign = (E: number) =>
    ep.multicastExpecting({ channel: events, parts: [{ kind: "text", text: "another writer" }], id: randomUUID(), expectedLastSubjectSeq: E });
  try {
    // THE PRE-SEED. A DIFFERENT SUBJECT of the SAME stream, so our subject's tip stays 0 and the
    // frozen expectation still holds — which is what lets the dedup check be reached at all.
    if (opts.seed === "decoy")
      await ep.multicastExpecting({
        channel: "decoy",
        parts: [{ kind: "text", text: "a body this emitter did not write" }],
        id: frozenId,
        expectedLastSubjectSeq: 0,
      });

    const wal = await EventWal.open(walPath, { space, threadId: "thread-1", principal: PRINCIPAL_KEY, subjectMayExist: false });
    // Bound before the first transition, because an unbound log has no expectation to publish.
    // The SAME instance goes to the emitter below, which rebinds it as a no-op.
    const sf = memorySubjectFrontier();
    await wal.bindSubjectFrontier(sf);
    await wal.beginSend({
      id: frozenId,
      E: 0,
      seq: 1,
      sourceCursor: "1:2:0:0000000000000000",
      body: frameBody(wal.epoch),
      brackets: BR,
    });
    const before = wal.frontier;

    // The first publish of the frozen frame, stored by the broker, its ack never recorded: what a
    // connection lost between the publish and its ack leaves behind.
    let landedSeq: number | undefined;
    if (opts.seed === "landed" || opts.seed === "landed-below-tip")
      landedSeq = (await ep.multicastExpecting({ channel: events, parts: frameBody(wal.epoch), id: frozenId, expectedLastSubjectSeq: 0 })).ack.seq;
    if (opts.seed === "landed-below-tip") await foreign(landedSeq!);
    if (opts.seed === "moved-tip") await foreign(0);
    if (opts.seed === "landed-window-closed") landedSeq = await seedAndCloseDuplicateWindow(opts.url, space, ep,
      { channel: events, id: frozenId, parts: frameBody(wal.epoch) });

    // The seat's endpoint, without the channel read when the credential would not hold it.
    const endpoint = opts.read === false ? withoutChannelRead(ep) : ep;

    let started: AguiEmitter<unknown> | undefined;
    let err: Error | undefined;
    try {
      started = await AguiEmitter.start({ endpoint, wal, subjectFrontier: sf,
        source: new JsonlFileSource(srcPath),
        map: () => null,
      });
    } catch (e) {
      err = e as Error;
    }

    // RE-READ FROM DISK. The claim is that nothing was persisted; the object that just halted
    // cannot testify to that, and neither can the one that just succeeded.
    const disk = await EventWal.open(walPath, { space, threadId: "thread-1", principal: PRINCIPAL_KEY, subjectMayExist: true });

    // How many messages the event channel actually holds, ASKED OF THE BROKER rather than inferred
    // from the WAL. "The WAL did not record it" and "the broker does not have it" are different
    // claims, and only the second one rules out a stored-but-unrecorded frame.
    const channels = await ep.listChannels();
    const onSubject = channels.find((x) => x.channel === `events.${PRINCIPAL_KEY}`)?.messages ?? 0;

    return { err, started, before, disk, onSubject, frozenId, landedSeq, tip: sf.tip };
  } finally {
    await ep.stop();
  }
};

/** An ended thread left its stored frame unacknowledged before a new thread was launched. */
const endedThread = async (url: string, seed: "landed" | "none" | "moved-tip" | "landed-below-tip" = "landed", read = true) => {
  const space = `p${randomUUID().slice(0, 8).replace(/-/g, "")}`;
  const loc = await ensureEventWalDir({ workspaceRoot: root, space, principal: PRINCIPAL_KEY, threadId: "thread-1" });
  const ep = new CotalEndpoint({ space, servers: dial(url),
    card: { name: "ended-thread", kind: "agent", owner: OWNER, actor: ACTOR, id: ACTOR }, lifecycleUid: mintLifecycleUid() });
  ep.on("error", () => {});
  try {
    await ep.start();
    const sf = await FileSubjectFrontier.open(loc.subjectPath, { space, principal: PRINCIPAL_KEY });
    const old = await EventWal.open(loc.walPath, { space, principal: PRINCIPAL_KEY, threadId: "thread-1", subjectMayExist: false });
    await old.bindSubjectFrontier(sf);
    const id = randomUUID();
    const body = frameBody(old.epoch);
    await old.beginSend({ id, E: 0, seq: 1, sourceCursor: "ended", body, brackets: BR });
    const channel = `events.${PRINCIPAL_KEY}`;
    // Prove expiry while the seeded frame is still the tip. The other arms never stored its id.
    let landed = 0;
    if (seed === "landed" || seed === "landed-below-tip")
      landed = await seedAndCloseDuplicateWindow(url, space, ep, { channel, parts: body, id });
    if (seed === "moved-tip" || seed === "landed-below-tip")
      await ep.multicastExpecting({ channel, parts: [{ kind: "text", text: "another writer" }], id: randomUUID(), expectedLastSubjectSeq: landed });
    const next = await ensureEventWalDir({ workspaceRoot: root, space, principal: PRINCIPAL_KEY, threadId: "thread-2" });
    const wal = await EventWal.open(next.walPath, { space, principal: PRINCIPAL_KEY, threadId: "thread-2", subjectMayExist: false });
    const srcPath = join(next.threadDir, "session.jsonl");
    writeFileSync(srcPath, "");
    let err: Error | undefined;
    let frames = 0;
    try {
      await checkEventStartup(ep, { COTAL_WORKSPACE_ROOT: root });
      const em = await AguiEmitter.start({ endpoint: read ? ep : withoutChannelRead(ep), wal,
        subjectFrontier: await FileSubjectFrontier.open(next.subjectPath, { space, principal: PRINCIPAL_KEY }),
        source: new JsonlFileSource(srcPath),
        map: () => ({ runId: "r2", events: [runStarted({ threadId: "thread-2", runId: "r2", timestamp: 3 }), runFinished({ threadId: "thread-2", runId: "r2", timestamp: 4 })] }),
      });
      await em.pump();
      writeFileSync(srcPath, "{}\n");
      frames = (await em.pump()).frames;
    } catch (e) { err = e as Error; }
    const oldDisk = await EventWal.open(loc.walPath, { space, principal: PRINCIPAL_KEY, threadId: "thread-1", subjectMayExist: true });
    const rows = await ep.listChannels();
    const count = rows.find(row => row.channel === `events.${PRINCIPAL_KEY}`)?.messages ?? 0;
    const result = { error: err?.message, frames, count, landed, oldPending: oldDisk.pending?.state, oldTip: oldDisk.frontier.lastSubjectSeq };
    return { ...result, err };
  } finally {
    await ep.stop().catch(() => {});
    await loc.lock.release();
  }
};

async function payloadRecovery(url: string, mode: "landed" | "different-body" | "moved-tip") {
  const space = `p${randomUUID().slice(0, 8)}`;
  await setupSpaceStreams({ servers: dial(url), space });
  const loc = await ensureEventWalDir({ workspaceRoot: root, space, principal: PRINCIPAL_KEY, threadId: "thread-1" });
  const ep = new CotalEndpoint({
    space, servers: dial(url), lifecycleUid: mintLifecycleUid(),
    card: { name: "payload-retry", kind: "agent", owner: OWNER, actor: ACTOR, id: ACTOR },
  });
  ep.on("error", () => {});
  const nc = await connect({ servers: dial(url) });
  try {
    await ep.start();
    const stream = eventPayloadStream(space);
    const jsm = await jetstreamManager(nc);
    await jsm.streams.update(stream, { duplicate_window: nanos(100) });
    const walOptions = { space, threadId: "thread-1", principal: PRINCIPAL_KEY, subjectMayExist: false };
    const frontier = await FileSubjectFrontier.open(loc.subjectPath, { space, principal: PRINCIPAL_KEY });
    const wal = await EventWal.open(loc.walPath, walOptions);
    await wal.bindSubjectFrontier(frontier);
    const payload = (content: string): Part[] => [aguiFrame({ threadId: "thread-1", runId: "r1", epoch: wal.epoch, seq: 1,
      events: [toolCallResult({ messageId: "result", toolCallId: "tool", content, timestamp: 2 })],
    }) as unknown as Part];
    const id = randomUUID(), body = payload("frozen result");
    await wal.beginSend({ id: randomUUID(), E: 0, seq: 1, sourceCursor: "frozen-cursor",
      body: frameBody(wal.epoch), brackets: BR, payload: { id, E: 0, body } });
    const { ack } = await ep.publishEventPayload({ id, parts: mode === "different-body" ? payload("other result") : body, expectedLastSubjectSeq: 0 });
    const subject = eventPayloadSubject(space, OWNER, ACTOR);
    const js = jetstream(nc);
    const deadline = performance.now() + 10_000;
    for (;;) {
      try {
        const proof = await js.publish(subject, "{}", { msgID: id, expect: { lastSubjectSequence: ack.seq, lastMsgID: randomUUID() } });
        if (!proof.duplicate || proof.seq !== ack.seq) throw new Error("unexpected payload expiry probe result");
      } catch (e) {
        if ((e as { code?: number }).code !== 10070) throw e;
        break;
      }
      if (performance.now() >= deadline) throw new Error("payload duplicate window did not expire");
      await wait(50);
    }
    if (mode === "moved-tip")
      await ep.publishEventPayload({ id: randomUUID(), parts: payload("later result"), expectedLastSubjectSeq: ack.seq });
    const reopened = await EventWal.open(loc.walPath, walOptions);
    const src = join(loc.threadDir, "session.jsonl");
    writeFileSync(src, "");
    const error = await AguiEmitter.start({ endpoint: ep, wal: reopened, subjectFrontier: frontier,
      source: new JsonlFileSource(src), map: () => null }).then(() => undefined, (e: unknown) => e);
    const disk = await EventWal.open(loc.walPath, walOptions);
    const publicRows = await ep.channelHistoryPage(`events.${PRINCIPAL_KEY}`, { limit: 1 });
    const retained = (await jsm.streams.info(stream)).state.messages;
    if (mode === "landed") {
      c("payload retry after expiry settles the stored sibling and publishes the public frame once",
        error === undefined && disk.pending === null && disk.frontier.sourceCursor === "frozen-cursor" && publicRows.items[0]?.id === wal.pending?.id && retained === 1,
        { error, frontier: disk.frontier, retained, publicRows });
    } else {
      c(`payload retry with ${mode} preserves the pending WAL without publishing`,
        isCasLoss(error) && disk.pending?.payload?.id === id && disk.pending.payload.ackSeq === undefined && disk.frontier.seq === 0 &&
          publicRows.items.length === 0 && retained === (mode === "moved-tip" ? 2 : 1),
        { error, frontier: disk.frontier, retained, publicRows });
    }
  } finally {
    await ep.stop();
    await nc.close();
    await loc.lock.release();
  }
}

try {
  for (const [config, boot] of [
    ["standalone-R1", startStandalone],
    ["cluster-R1", startCluster],
  ] as const) {
    let url: string;
    try {
      url = await boot(config.replace(/[^a-z0-9]/gi, ""));
    } catch (e) {
      c(`${config}: the broker came up`, false, String(e));
      continue;
    }
    c(`${config}: the broker came up on an ephemeral loopback port`, true);

    if (config === "standalone-R1") {
      for (const mode of ["landed", "different-body", "moved-tip"] as const) {
        try { await payloadRecovery(url, mode); }
        catch (error) { c(`payload retry ${mode} ran`, false, error); }
      }
    }

    try {
      const r = await endedThread(url);
      c(`${config}: a new thread settles its ended sibling before its first publish`, r.err === undefined && r.frames === 1 && r.oldPending === undefined && r.oldTip === r.landed, r);
      c(`${config}: ended-thread recovery stores the old frame once and the new frame once`, r.count === 2, r);
    } catch (e) {
      c(`${config}: the ended-thread arm ran`, false, String(e));
    }
    try {
      const r = await endedThread(url, "none");
      c(`${config}: an ended thread's frame that never landed is published before the new thread`, r.err === undefined && r.frames === 1 && r.oldPending === undefined && r.oldTip > 0 && r.count === 2, r);
    } catch (e) {
      c(`${config}: the unlanded ended-thread arm ran`, false, String(e));
    }
    for (const seed of ["moved-tip", "landed-below-tip"] as const) {
      try {
        const r = await endedThread(url, seed);
        c(`${config}: ended-thread ${seed} refuses without changing either frame`, r.err instanceof AguiEmitterHalted && r.err.reason === "cas-loss" && r.frames === 0 && r.oldPending === "sent_unacked" && r.oldTip === 0 && r.count === (seed === "moved-tip" ? 1 : 2), r);
      } catch (e) {
        c(`${config}: the ${seed} ended-thread arm ran`, false, String(e));
      }
    }
    try {
      const r = await endedThread(url, "landed", false);
      c(`${config}: ended-thread recovery without an expired frame read still fails closed`, r.err instanceof AguiEmitterHalted && r.err.reason === "cas-loss" && r.frames === 0 && r.count === 1 && r.oldPending === "sent_unacked", r);
    } catch (e) {
      c(`${config}: the no-read ended-thread arm ran`, false, String(e));
    }

    // ── THE PROBE: a pre-seeded frozen id, driven through recovery's retry ────────────────────
    try {
      const r = await arm({ config, url, seed: "decoy" });
      c(
        `${config}: a RETRY under a pre-seeded frozen msgID HALTS the emitter`,
        r.err instanceof AguiEmitterHalted && r.err.reason === "duplicate-ack",
        r.err?.message ?? "no throw",
      );
      c(
        `${config}: the halt names the SINGLE-REPLICA RETRY RULE and the RETRY path, not a foreign first publish`,
        r.err instanceof AguiEmitterHalted && /RETRY/.test(r.err.message) && /SINGLE-REPLICA RETRY RULE/.test(r.err.message),
        r.err?.message ?? "no throw",
      );
      c(
        `${config}: the frontier is UNCHANGED ON DISK after the halt`,
        r.disk.frontier.seq === r.before.seq &&
          r.disk.frontier.lastSubjectSeq === r.before.lastSubjectSeq &&
          r.disk.frontier.lastSubjectSeq === 0,
        { before: r.before, onDisk: r.disk.frontier },
      );
      c(
        `${config}: the SOURCE CURSOR is UNCHANGED ON DISK after the halt`,
        r.disk.frontier.sourceCursor === r.before.sourceCursor,
        { before: r.before.sourceCursor, onDisk: r.disk.frontier.sourceCursor },
      );
      c(
        `${config}: the frame is still pending and still sent_unacked, with the SAME frozen id`,
        r.disk.pending?.state === "sent_unacked" && r.disk.pending.id === r.frozenId && r.disk.pending.E === 0,
        r.disk.pending,
      );
      // The strongest statement available: our subject never received the frame. Not "the WAL did
      // not record it" — the broker does not have it.
      c(`${config}: NOTHING was stored on the event subject`, r.onSubject === 0, r.onSubject);
    } catch (e) {
      c(`${config}: the seeded arm ran`, false, String(e));
    }

    // ── THE CONTROL: the INVERSE of the predicate under test ──────────────────────────────────
    //    An emitter that halted on every retry would pass every cell above. This is the same code
    //    path with the ONLY difference being that no foreign body holds the id.
    try {
      const r = await arm({ config, url, seed: "none" });
      c(
        `${config}: CONTROL — the same retry with an UNSEEDED id acks, folds and moves the frontier`,
        r.err === undefined && r.disk.pending === null && r.disk.frontier.seq === 1 && r.disk.frontier.lastSubjectSeq > 0,
        { err: r.err?.message, frontier: r.disk.frontier },
      );
      c(
        `${config}: CONTROL — the frame really did reach the event subject`,
        r.onSubject === 1,
        r.onSubject,
      );
    } catch (e) {
      c(`${config}: the control arm ran`, false, String(e));
    }

    // ── #7513: THE FRAME LANDED AND ITS ACK WAS LOST ───────────────────────────────────────────
    //    The retry's frozen expectation is refused with the frame's own sequence. It settles there
    //    only on proof that the frame at the tip is this frame, and nothing is stored twice.
    const settledAt = (r: Awaited<ReturnType<typeof arm>>) =>
      r.err === undefined && r.disk.pending === null && r.disk.frontier.seq === 1 &&
      r.landedSeq !== undefined && r.disk.frontier.lastSubjectSeq === r.landedSeq && r.tip === r.landedSeq;
    const haltedOn = (r: Awaited<ReturnType<typeof arm>>) =>
      r.err instanceof AguiEmitterHalted && r.err.reason === "cas-loss" &&
      r.disk.pending?.state === "sent_unacked" && r.disk.pending.id === r.frozenId && r.disk.frontier.seq === 0;
    try {
      const r = await arm({ config, url, seed: "landed", read: false });
      c(`${config}: a retry of a frame the stream STORED with its ack lost settles at that frame's sequence`, settledAt(r), { err: r.err?.message, landed: r.landedSeq, frontier: r.disk.frontier, tip: r.tip });
      c(`${config}: settling it stored nothing more on the event subject`, r.onSubject === 1, r.onSubject);
    } catch (e) {
      c(`${config}: the landed arm ran`, false, String(e));
    }
    try {
      const r = await arm({ config, url, seed: "landed-window-closed", read: false });
      c(`${config}: once the duplicate window has closed, a credential that cannot read the channel HALTS on cas-loss`, haltedOn(r), { err: r.err?.message, pending: r.disk.pending });
      c(`${config}: that halt stored nothing more on the event subject`, r.onSubject === 1, r.onSubject);
    } catch (e) {
      c(`${config}: the closed-window arm ran`, false, String(e));
    }
    try {
      const r = await arm({ config, url, seed: "landed-window-closed" });
      c(`${config}: once the duplicate window has closed, a credential that reads its event channel settles the frame`, settledAt(r), { err: r.err?.message, landed: r.landedSeq, frontier: r.disk.frontier, tip: r.tip });
      c(`${config}: settling it by the read stored nothing more on the event subject`, r.onSubject === 1, r.onSubject);
    } catch (e) {
      c(`${config}: the closed-window read arm ran`, false, String(e));
    }
    try {
      const r = await arm({ config, url, seed: "moved-tip" });
      c(`${config}: a frame that never landed, under a tip another writer moved, still HALTS on cas-loss`, haltedOn(r), { err: r.err?.message, pending: r.disk.pending });
      c(`${config}: that halt published nothing on top of the other writer's tip`, r.onSubject === 1, r.onSubject);
    } catch (e) {
      c(`${config}: the moved-tip arm ran`, false, String(e));
    }
    try {
      const r = await arm({ config, url, seed: "landed-below-tip" });
      c(`${config}: a frame stored BELOW another writer's tip still HALTS on cas-loss`, haltedOn(r), { err: r.err?.message, pending: r.disk.pending });
      c(`${config}: that halt stored nothing more on the event subject`, r.onSubject === 2, r.onSubject);
    } catch (e) {
      c(`${config}: the below-tip arm ran`, false, String(e));
    }
  }
} finally {
  // Kill by pid and VERIFY the kill before the scratch dir goes, or the removal races a process
  // still writing into it.
  for (const p of procs) p.kill("SIGKILL");
  for (let i = 0; i < 100; i++) {
    if (procs.every((p) => p.exitCode !== null || p.signalCode !== null)) break;
    await wait(50);
  }
  const alive = procs.filter((p) => p.exitCode === null && p.signalCode === null).length;
  c("teardown: every broker this suite started is dead before its scratch dir is removed", alive === 0, alive);
  rmSync(root, { recursive: true, force: true });
  // Last, after the verified kill and the removal above have both finished.
  for (const release of releases) release();
}

console.log(`agui-retry-duplicate smoke: ${ok} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
