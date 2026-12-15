/**
 * `cotal history <channel>` with an agent credential reads a busy channel over a slow link.
 *
 * An agent credential reads history through its own lifecycle's `chathist_` grant, so the CLI reads
 * one channel with `channelHistoryPage`. That read used to deliver every retained message on the
 * channel to keep the newest page, 32 messages per round trip, under a ten-second budget. A channel
 * with a few thousand messages could not be read across a 100 ms link, whatever `--limit` said, and
 * the command failed with "history could not be read: The operation was aborted due to timeout".
 * A channel too big to read whole in a second over the measured round trip is now read from its tail.
 *
 * The broker is reached through a proxy that holds every chunk 50 ms in each direction (25 ms for the
 * widening cell, which takes the most steps). The suite
 * counts its own conditions: each channel holds every message posted to it, and a round trip through
 * the proxy takes at least 100 ms while a direct one does not. The proxy also reads the plaintext
 * client stream and counts the `chathist_` consumers each read creates, by the unique description
 * every step's create carries, so a cell says whether the read took the whole-channel path (one
 * create) or the tail path (floor, ceiling, then one or more windows). Its quiet-channel control
 * reads through the same proxy, which shows the link alone does not fail a read.
 *
 * A second, far proxy delivers each chunk a fixed time after it arrived. Every read step creates one
 * consumer that the broker reaps once nothing pulls from it for its inactive threshold plus 100 ms plus
 * up to 900 ms, so each step's consumer has to outlive the round trips between its create and its
 * reads. Across a 700 ms round trip the twenty-message channel is read whole, and across a 300 ms
 * round trip the busy channel is read from its tail. The proxy reads the inactive threshold each create
 * asks for and times the step's first pull against it, so these cells show the pull reached the broker
 * before the broker could reap the step's consumer.
 *
 * `--from` filters the window the CLI has read; it does not narrow the read. The `publisher` option
 * that does narrow it is read here with `channelHistoryPage` itself, as the owner session calls it.
 *
 * Isolation: the CLI child gets a sandboxed HOME / XDG_CONFIG_HOME / TMPDIR / COTAL_HOME, inherited
 * COTAL_* is stripped, and telemetry is off.
 *
 * Run: pnpm smoke:history-slow-link
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect as connectTcp, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { connect } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  CotalEndpoint,
  chatStream,
  chatSubject,
  createSpaceAuth,
  isReachable,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  provisionAgent,
  serverConfig,
  setupSpaceStreams,
  standaloneConnectOpts,
} from "@cotal-ai/core";
import { awaitBrokerReady, createSuite, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal, teardownPathOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}
const { check, finish } = createSuite();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const SENDERS = 8;
const PER_SENDER = 900; // under CHAT's 1000-per-sender limit, so nothing posted is dropped
const BUSY = SENDERS * PER_SENDER;
const QUIET = 20;
const MID = 400; // big enough that reading it whole over the slow link is estimated past a second
const SPARSE_EARLY = 900, FILLER = 30, SPARSE_LATE = 3;
const DELAY_MS = 50;
// The widening cell takes four steps, and each waits for the one before it to be reaped, so it runs on a
// faster link to keep its time well under the budget. 903 posts still put a whole read past a second.
const SPARSE_DELAY_MS = 25;
// The broker reaps a pull consumer at its inactive threshold plus 100 ms plus up to 900 ms. Across a
// 700 ms round trip, two round trips outlast the latest reap of a consumer with a 250 ms threshold.
const FAR_DELAY_MS = 350;
// A tail read takes three steps, each waiting for the one before it to be reaped, so the far tail cell
// runs at a 300 ms round trip.
const FAR_TAIL_DELAY_MS = 150;
const BUDGET_MS = 10_000;
const CHANNELS = ["busy", "quiet", "mid", "sparse", "filler"];

const space = `histslow-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const storeDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(storeDir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(storeDir, "js") }));
const broker = spawn("nats-server", ["-c", join(storeDir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, storeDir);
const home = mkdtempSync(join(tmpdir(), "cotal-history-slow-home-"));
const releaseHome = teardownPathOnSignal(home);
mkdirSync(join(home, ".cotal"), { recursive: true, mode: 0o700 });
mkdirSync(join(home, "xdg"));

const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_") || key === "FORCE_COLOR" || key === "NO_COLOR") delete cleanEnv[key];
const isolatedEnv: NodeJS.ProcessEnv = { ...cleanEnv, HOME: home, USERPROFILE: home, TMPDIR: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off" };

type Envelope = { outcome: string; error?: { code: string; message: string }; result: { items: { text: string }[]; window: { olderRetained: boolean | null } } | null };
type Run = { status: number; ms: number; stdout: string; stderr: string; envelope?: Envelope };
const run = (args: string[]): Promise<Run> =>
  new Promise((resolve) => {
    const started = Date.now();
    execFile(process.execPath, [BIN, ...args], { cwd: home, env: isolatedEnv, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const lines = stdout.split("\n").filter(Boolean);
      const envelope = lines.length === 1 && lines[0]!.startsWith("{") ? (JSON.parse(lines[0]!) as Envelope) : undefined;
      resolve({ status: err && typeof err.code === "number" ? err.code : err ? 1 : 0, ms: Date.now() - started, stdout, stderr, envelope });
    });
  });
const shown = (r: Run) => ({ status: r.status, ms: r.ms, stdout: r.stdout.slice(0, 1200), stderr: r.stderr.slice(0, 400) });
const texts = (r: { envelope?: Envelope }) => (r.envelope?.result?.items ?? []).map((item) => item.text);
const same = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b);
const range = (prefix: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `${prefix}${from + i}`);

/** A proxy that holds every chunk `DELAY_MS` in each direction, in order. With `fixed`, a chunk is
 *  delivered `delayMs` after it arrived, so a burst of chunks takes one delay rather than one per chunk.
 *  It reads the client's plaintext stream for `chathist_` consumer creates and counts them by their
 *  unique description, so a create retried while the name is still taken counts once. For each one it
 *  keeps the inactive threshold the create asked for, when the broker received its latest attempt, and
 *  when the broker received that step's first pull. `onCreate` runs before the chunk that carries a
 *  newly seen create is forwarded, so whatever it awaits lands before that create. `delayMs` applies to
 *  every chunk from the moment it is set. */
type ProxyStep = { subject: string; thresholdMs: number; createdAt: number; firstPullAt?: number };
type SlowProxy = { port: number; delayMs: number; reset: () => void; creates: (channel: string) => number; steps: (channel: string) => ProxyStep[]; onCreate?: (subject: string) => Promise<void>; close: () => void };
function slowProxy(target: number, fixed = false): Promise<SlowProxy> {
  const sockets = new Set<Socket>();
  const seen = new Map<string, ProxyStep>(); // description -> step
  let text = "";
  const pattern = /PUB \$JS\.API\.CONSUMER\.(?:CREATE\.(\S*chathist_\S*) [\s\S]{0,1200}?"description":"([0-9a-f-]{36})"[\s\S]{0,600}?"inactive_threshold":(\d+)|MSG\.NEXT\.\S*chathist_\S* )/g;
  const scan = async (chunk: Buffer) => {
    const now = Date.now(); // the chunk goes to the broker once this scan returns
    text = (text + chunk.toString("latin1")).slice(-65_536);
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    let consumed = 0;
    const fresh: string[] = [];
    while ((match = pattern.exec(text))) {
      consumed = pattern.lastIndex;
      if (match[1] === undefined) {
        const step = [...seen.values()].at(-1);
        if (step && step.firstPullAt === undefined) step.firstPullAt = now;
        continue;
      }
      const known = seen.get(match[2]!);
      if (known) { known.createdAt = now; continue; } // the latest attempt is the one that succeeded
      seen.set(match[2]!, { subject: match[1], thresholdMs: Number(match[3]) / 1e6, createdAt: now });
      fresh.push(match[1]);
    }
    text = text.slice(consumed);
    for (const subject of fresh) await proxy.onCreate?.(subject);
  };
  const pipe = (from: Socket, to: Socket, inspect: boolean) => {
    let chain = Promise.resolve();
    from.on("data", (chunk: Buffer) => {
      const due = Date.now() + proxy.delayMs;
      chain = chain.then(() => wait(fixed ? Math.max(0, due - Date.now()) : proxy.delayMs))
        .then(() => inspect ? scan(chunk) : undefined).then(() => { if (!to.destroyed) to.write(chunk); });
    });
    from.on("close", () => void chain.then(() => to.destroy()));
    from.on("error", () => to.destroy());
  };
  const server = createServer((client) => {
    const upstream = connectTcp(target, "127.0.0.1");
    for (const socket of [client, upstream]) { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); }
    pipe(client, upstream, true);
    pipe(upstream, client, false);
  });
  const proxy: SlowProxy = {
    port: 0,
    delayMs: DELAY_MS,
    reset: () => { seen.clear(); text = ""; proxy.onCreate = undefined; },
    creates: (channel) => proxy.steps(channel).length,
    steps: (channel) => [...seen.values()].filter((step) => step.subject.endsWith(`.${channel}`)),
    close: () => { for (const socket of sockets) socket.destroy(); server.close(); },
  };
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => { proxy.port = (server.address() as { port: number }).port; resolve(proxy); }));
}

let provisioner: CotalEndpoint | undefined;
let proxy: SlowProxy | undefined;
let far: SlowProxy | undefined;
const endpoints: CotalEndpoint[] = [];
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  const provisionerCreds = await mintCreds(auth, newIdentity(), "provisioner", { expiresInSeconds: 3600 });
  await setupSpaceStreams({ servers, space, creds: provisionerCreds });
  provisioner = new CotalEndpoint({ space, servers, creds: provisionerCreds, card: { name: "history-slow-provisioner", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
  await provisioner.start();
  const agentCreds = async () => {
    const identity = newIdentity();
    const lifecycleUid = mintLifecycleUid();
    const creds = await provisionAgent(provisioner!, auth, identity, { lifecycleUid, subscribe: [], allowSubscribe: CHANNELS, allowPublish: CHANNELS });
    return { identity, lifecycleUid, creds };
  };
  const sender = async (name: string, url = servers) => {
    const { identity, lifecycleUid, creds } = await agentCreds();
    const ep = new CotalEndpoint({ space, servers: url, creds, lifecycleUid, card: { name, id: identity.id, kind: "agent" }, channels: [], consume: false, watchPresence: false, registerPresence: false });
    ep.on("error", () => {});
    await ep.start();
    endpoints.push(ep);
    return ep;
  };
  const post = async (ep: CotalEndpoint, channel: string, bodies: readonly string[]) => {
    for (let n = 0; n < bodies.length; n += 100) await Promise.all(bodies.slice(n, n + 100).map((body) => ep.multicast(body, { channel })));
  };

  // ── fixture: eight senders fill #busy; then #quiet, #mid, and #sparse around a stretch of #filler ──
  const senders: CotalEndpoint[] = [];
  for (let s = 0; s < SENDERS; s++) {
    const ep = await sender(`sender${s}`);
    senders.push(ep);
    await post(ep, "busy", range(`sender${s}-`, 0, PER_SENDER));
  }
  await post(senders[0]!, "quiet", range("quiet-", 0, QUIET));
  await post(senders[1]!, "mid", range("mid-", 0, MID));
  await post(senders[2]!, "sparse", range("sparse-", 0, SPARSE_EARLY));
  await post(senders[3]!, "filler", range("filler-", 0, FILLER));
  await post(senders[2]!, "sparse", range("sparse-late-", 0, SPARSE_LATE));
  const counted = await connect({ servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "observer"), tls: false }) });
  try {
    const jsm = await jetstreamManager(counted);
    const retained = async (channel: string) => {
      const info = await jsm.streams.info(chatStream(space), { subjects_filter: chatSubject(space, "*", "*", channel) });
      return Object.values(info.state.subjects ?? {}).reduce((sum, n) => sum + n, 0);
    };
    const held = { busy: await retained("busy"), quiet: await retained("quiet"), mid: await retained("mid"), sparse: await retained("sparse"), filler: await retained("filler") };
    check("fixture: every channel retains every post", same(Object.values(held).map(String), [BUSY, QUIET, MID, SPARSE_EARLY + SPARSE_LATE, FILLER].map(String)), held);
  } finally {
    await counted.close();
  }

  const reader = await agentCreds();
  const credsFile = join(home, "reader.creds");
  writeFileSync(credsFile, reader.creds, { mode: 0o600 });
  proxy = await slowProxy(port);
  const slow = `nats://127.0.0.1:${proxy.port}`;
  const rtt = async (url: string) => {
    const nc = await connect({ servers: url, ...standaloneConnectOpts({ creds: reader.creds, tls: false }) });
    try { return await nc.rtt(); } finally { await nc.close(); }
  };
  const direct = await rtt(servers), viaProxy = await rtt(slow);
  check(`fixture: a round trip through the proxy takes at least ${2 * DELAY_MS} ms and a direct one under 20 ms`, viaProxy >= 2 * DELAY_MS && direct < 20, { direct, viaProxy });

  const read = async (channel: string, limit: number, via: SlowProxy = proxy!) => {
    via.reset();
    const r = await run(["history", channel, "--creds", credsFile, "--space", space, "--server", `nats://127.0.0.1:${via.port}`, "--limit", String(limit), "--json"]);
    const creates = via.creates(channel), steps = via.steps(channel);
    const pulls = steps.map((s) => `${s.firstPullAt === undefined ? "none" : s.firstPullAt - s.createdAt}/${s.thresholdMs}`).join(" ");
    console.log(`  history ${channel} --limit ${limit} through a link holding each chunk ${via.delayMs} ms each way: ${r.ms} ms, ${creates} consumer create(s), first pull ms after create / threshold ms: ${pulls}`);
    return { ...r, creates, steps };
  };
  const ok = (r: Run) => r.status === 0 && r.envelope?.outcome === "ok";
  // The broker reaps a pull consumer no sooner than its inactive threshold plus 100 ms after its last
  // pull or delivery, and its create counts as one. A first pull that reaches the broker sooner finds it.
  const pulledInTime = (steps: readonly ProxyStep[]) => steps.length > 0 &&
    steps.every((s) => s.firstPullAt !== undefined && s.firstPullAt - s.createdAt < s.thresholdMs + 100);

  const quiet = await read("quiet", 5);
  check("control: the twenty-message channel reads whole through the slow link, with one create", ok(quiet) &&
    same(texts(quiet), range("quiet-", 15, 20)) && quiet.creates === 1 && quiet.ms < BUDGET_MS, { ...shown(quiet), creates: quiet.creates });

  const last = SENDERS - 1;
  const busy = await read("busy", 5);
  check(`history busy --limit 5 reads the newest five of ${BUSY} from the tail through the slow link`, ok(busy) &&
    same(texts(busy), range(`sender${last}-`, PER_SENDER - 5, PER_SENDER)) && busy.envelope?.result?.window.olderRetained === true &&
    busy.creates >= 3 && busy.ms < BUDGET_MS, { ...shown(busy), creates: busy.creates });

  // The publisher read: one sender's posts on #busy, through the same link, as the owner session reads it.
  {
    proxy.reset();
    const ep = new CotalEndpoint({ space, servers: slow, creds: reader.creds, lifecycleUid: reader.lifecycleUid, card: { name: "history-slow-reader", id: reader.identity.id, kind: "agent" }, channels: [], consume: false, watchPresence: false, registerPresence: false });
    ep.on("error", () => {});
    await ep.start();
    endpoints.push(ep);
    proxy.reset();
    const { owner, actor } = senders[3]!.principal;
    const started = Date.now();
    const page = await ep.channelHistoryPage("busy", { limit: 5, publisher: { owner, actor } }).catch((e: unknown) => e as Error);
    const ms = Date.now() - started, creates = proxy.creates("busy");
    console.log(`  channelHistoryPage busy --publisher sender3 through the slow link: ${ms} ms, ${creates} consumer create(s)`);
    check("a publisher read returns that one sender's newest five of its 900 from the tail through the slow link",
      !(page instanceof Error) && same(page.items.map((m) => m.parts.map((p) => (p as { text?: string }).text ?? "").join("")), range("sender3-", PER_SENDER - 5, PER_SENDER)) &&
      page.complete === false && creates >= 3 && ms < BUDGET_MS, page instanceof Error ? { error: page.message, ms, creates } : { items: page.items.length, complete: page.complete, ms, creates });
    await ep.stop();
  }

  proxy.delayMs = SPARSE_DELAY_MS;
  const sparseRtt = await rtt(slow);
  const sparse = await read("sparse", 5);
  proxy.delayMs = DELAY_MS;
  check(`history sparse --limit 5 widens past ${FILLER} posts on another channel and returns the newest five, over a ${2 * SPARSE_DELAY_MS} ms round trip`,
    ok(sparse) && sparseRtt >= 2 * SPARSE_DELAY_MS &&
    same(texts(sparse), [...range("sparse-", SPARSE_EARLY - 2, SPARSE_EARLY), ...range("sparse-late-", 0, SPARSE_LATE)]) &&
    sparse.envelope?.result?.window.olderRetained === true && sparse.creates >= 4 && sparse.ms < BUDGET_MS, { ...shown(sparse), creates: sparse.creates, rtt: sparseRtt });

  const midTail = await read("mid", 5);
  check(`history mid --limit 5 takes the tail path on ${MID} messages`, ok(midTail) && same(texts(midTail), range("mid-", MID - 5, MID)) &&
    midTail.creates >= 3 && midTail.ms < BUDGET_MS, { ...shown(midTail), creates: midTail.creates });
  const midWhole = await read("mid", MID + 100);
  check(`history mid --limit ${MID + 100} reads all ${MID} whole, in order, with one create`, ok(midWhole) && same(texts(midWhole), range("mid-", 0, MID)) &&
    midWhole.envelope?.result?.window.olderRetained === false && midWhole.creates === 1 && midWhole.ms < BUDGET_MS, { ...shown(midWhole), creates: midWhole.creates, items: texts(midWhole).length });

  // A far link, where every step's consumer must outlive the round trips between its create and its
  // reads. The CLI's whole run is slower than the read's budget here, so only the read is bounded.
  far = await slowProxy(port, true);
  far.delayMs = FAR_DELAY_MS;
  const farRtt = await rtt(`nats://127.0.0.1:${far.port}`);
  check(`fixture: a round trip through the far proxy takes at least ${2 * FAR_DELAY_MS} ms`, farRtt >= 2 * FAR_DELAY_MS, { farRtt });
  const farQuiet = await read("quiet", 5, far);
  check(`history quiet --limit 5 reads whole across a ${2 * FAR_DELAY_MS} ms round trip, with one create pulled before the broker could reap it`,
    ok(farQuiet) && same(texts(farQuiet), range("quiet-", 15, 20)) && farQuiet.creates === 1 && pulledInTime(farQuiet.steps),
    { ...shown(farQuiet), creates: farQuiet.creates, steps: farQuiet.steps });
  far.delayMs = FAR_TAIL_DELAY_MS;
  const farTailRtt = await rtt(`nats://127.0.0.1:${far.port}`);
  const farBusy = await read("busy", 5, far);
  check(`history busy --limit 5 reads from the tail across a ${2 * FAR_TAIL_DELAY_MS} ms round trip, every step pulled before the broker could reap it`,
    ok(farBusy) && farTailRtt >= 2 * FAR_TAIL_DELAY_MS && same(texts(farBusy), range(`sender${last}-`, PER_SENDER - 5, PER_SENDER)) &&
    farBusy.creates >= 3 && pulledInTime(farBusy.steps), { ...shown(farBusy), creates: farBusy.creates, rtt: farTailRtt, steps: farBusy.steps });

  // A post that lands after the ceiling is read and before the window's consumer is created.
  {
    let injected: number | undefined;
    const pending = read("busy", 5);
    proxy.onCreate = async (subject) => {
      if (injected !== undefined || !subject.endsWith(".busy") || proxy!.creates("busy") !== 3) return;
      injected = 3;
      await senders[last]!.multicast("late-post", { channel: "busy" });
    };
    const late = await pending;
    check("a post that lands between the ceiling and the window is the newest item of the page", ok(late) && injected === 3 &&
      same(texts(late), [...range(`sender${last}-`, PER_SENDER - 4, PER_SENDER), "late-post"]) && late.creates >= 3 && late.ms < BUDGET_MS,
      { ...shown(late), creates: late.creates, injected });
  }
} finally {
  proxy?.close();
  far?.close();
  for (const ep of endpoints) await ep.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  await killAndAwaitExit(broker);
  releaseBroker();
  releaseHome();
}

finish();
