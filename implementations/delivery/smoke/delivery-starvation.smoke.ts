/**
 * delivery starvation-vs-broker-gone smoke, the live half of #1318.
 *
 * The daemon must exit when the broker is GONE and must NOT exit when its own process was merely
 * prevented from asking. Those two produced the same signal, and on 2026-09-05 the second one cost
 * Plane-3 nine minutes while `nats-server` had been up continuously for 7.3 days. So both are
 * graded here, against a real daemon and a real broker, in one run.
 *
 * HOW THE STARVATION CELL MAKES THE DAEMON UNABLE TO ASK WITHOUT MAKING THE BROKER UNAVAILABLE.
 * SIGSTOP on the daemon process. That is a faithful model of the reported condition rather than a
 * replica of it: the process is on no runqueue, so its 2s interval does not fire, its probes do not
 * complete, and its wall clock advances anyway, which is precisely the state the pre-fix predicate
 * misread. The broker is untouched and is confirmed reachable from THIS process throughout, so
 * anything the daemon concludes about it is a conclusion about itself. A CPU-burn model was
 * considered and rejected: it starves the runner too, so a green result would be indistinguishable
 * from a host that happened to schedule everything anyway.
 *
 * WHAT THIS SUITE REFUSES TO CALL A PASS. Its predecessor observed only `daemonExited`, so a daemon
 * that never started graded its exit cell green, "exited because the broker went away" and "was
 * never running" were the same observation. Every cell here therefore asserts the daemon was ALIVE
 * immediately before the stimulus, and the exit cells additionally require the daemon's own
 * stderr to carry the broker-gone reason. The daemon is spawned with piped stderr for exactly that.
 *
 * Run: pnpm smoke:delivery-starvation   (needs `nats-server` on PATH; auth/JetStream, local-only)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, connect as connectSocket, type AddressInfo, type Socket } from "node:net";

/** Is a thrown error the BROKER refusing to provision this suite, rather than a product failure?
 *
 *  Extracted as a pure function for one reason: the inline version could not be graded, and it was
 *  WRONG. It tested `fail === 0` at a point where the enclosing catch had already run `fail++`, so
 *  the condition was false on every possible path and the diagnostic it guarded was dead code. Two
 *  reviewers found that by reading; no cell could have, because a branch inside a catch that only
 *  fires on a broken environment is not reachable from a passing suite.
 *
 *  Pure and exported-shaped, so cells below can call it with both phases and both messages and
 *  assert all four answers. `cellsGraded` is the count BEFORE the catch's own increment, which is
 *  the ordering the bug got wrong: provisioning happens before any cell is graded, so a nonzero
 *  count means the refusal came from somewhere a product defect could also reach. */
function isProvisioningRefusal(cellsGraded: number, message: string): boolean {
  return cellsGraded === 0 && /insufficient storage resources/i.test(message);
}
import { isReachable, connzRequestSubject, MEMBERSHIP_INBOX_PREFIX, chatStream, inboxStream, FANOUT_DURABLE, INBOX_READER_DURABLE, composeSpaceAuth, createBrokerAuth, createSpaceAccountAuth, idFromCreds, leaseKey, mintCreds, mintMembershipObserverCreds, fanoutDurableConfig, openDeliveryRegistry, serverConfig, newIdentity, setupSpaceStreams, standaloneConnectOpts, type DeliveryLeaseInfo } from "@cotal-ai/core";
import { connect } from "@nats-io/transport-node";
import { AckPolicy, jetstreamManager } from "@nats-io/jetstream";
import { spaceMaterialDir } from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const repoRoot = join(import.meta.dirname, "..", "..", "..");
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, detail?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, detail ?? ""); }
};

/** The daemon's broker-gone window for this run. Short so the suite is fast; the PREDICATE is what
 *  is under test and it does not change with the constant. */
const WINDOW_MS = 2000;
/** Starve for well past the window, so a wall-clock predicate has certainly blown it. */
const STARVE_MS = 8000;
/** Cell D's budget for a cut-off daemon to notice and exit. Stated against the BACKSTOP rather than
 *  borrowed from cell C: D's claim is that a daemon with no obtainable evidence exits on gathered
 *  negatives, well before the hard bound, so the window it is given has to be larger than the bound
 *  it must beat. Sharing C's constant silently coupled a shrinking blackhole to D's deadline. */
const CUT_EXIT_BUDGET_MS = 30_000;
/** Cell C's blackhole: several broker-gone windows, but deliberately INSIDE the hard backstop. The
 *  backstop is absolute and outranks every other signal, so a blackhole run past it would grade the
 *  backstop (cell D does that) rather than the transport evidence cell C exists for. C4b pins it. */
const CHOP_TOTAL_MS = 6_000;
/** Long enough to span at least one lease renew (~half the 30s TTL), so "the revision advanced" is
 *  a statement about a live renew loop rather than about polling luck. */
const LEASE_RENEW_OBSERVE_MS = 18_000;
/** Six 1s scheduling cycles charge about 1500ms at the 250ms sampler interval, within the
 *  4000ms loss window and with room to reconnect. Wall time alone must not decide this burst. */
const DUTY_CYCLE_MS = 6_000;

/** Last few lines of a daemon's output, enough to diagnose a red without printing its whole life. */
const tail = (d: Daemon): string => d.stderr.trimEnd().split("\n").slice(-4).join("\n");
/** The daemon has CONCLUDED it does not own the shard. Every such path ends by exiting to keep the
 *  holder single and says so in this clause, which is why the clause is the marker rather than any
 *  particular description of who took it: the phrasings differ between the pre-fix and post-fix
 *  daemon, and a cell keyed to one of them grades nothing against the other. */
const DECIDED = /exiting so the holder is single/;

const space = `delivery-starve-${randomUUID().slice(0, 8)}`;
// Cell B runs in its OWN space. The delivery lease is per-space with a 30s bucket TTL, so a second
// daemon in the same space would be refused by the single-flight gate for the rest of that TTL and
// would grade "never came up" instead of the coupling under test. A distinct space is the honest
// isolation; sleeping out the TTL would add half a minute to every run to reach the same place.
const spaceB = `delivery-couple-${randomUUID().slice(0, 8)}`;
// Cell C needs a third, for the same reason: its daemon runs concurrently with neither, but the
// lease bucket's 30s TTL outlives cell A's daemon and would refuse it the slot.
const spaceC = `delivery-chop-${randomUUID().slice(0, 8)}`;
// Cell D needs a fourth, for the same lease-bucket reason as B and C.
const spaceD = `delivery-cut-${randomUUID().slice(0, 8)}`;
// Cell E needs a fifth, same lease-bucket reason again.
const spaceE = `delivery-late-${randomUUID().slice(0, 8)}`;
// Cell F needs a sixth: it runs TWO daemons in one space on purpose, which is the point of it.
const spaceF = `delivery-hand-${randomUUID().slice(0, 8)}`;
// ONE broker, TWO accounts under its single operator. Two independently created brokers would be
// two operators, and `serverConfig` refuses to compose trust across them, correctly, and that
// refusal is what pins the shape here rather than a second server on a second port.
const broker = await createBrokerAuth(space);
const accountA = await createSpaceAccountAuth(broker, space);
const accountB = await createSpaceAccountAuth(broker, spaceB);
const accountC = await createSpaceAccountAuth(broker, spaceC);
const accountD = await createSpaceAccountAuth(broker, spaceD);
const accountE = await createSpaceAccountAuth(broker, spaceE);
const accountF = await createSpaceAccountAuth(broker, spaceF);
const auth = composeSpaceAuth(broker, accountA);
const authB = composeSpaceAuth(broker, accountB);
const authC = composeSpaceAuth(broker, accountC);
const authD = composeSpaceAuth(broker, accountD);
const authE = composeSpaceAuth(broker, accountE);
const authF = composeSpaceAuth(broker, accountF);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(broker, [accountA, accountB, accountC, accountD, accountE, accountF], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);
const credsPath = join(dir, "delivery.creds");
const credsPathB = join(dir, "delivery-b.creds");
const credsPathC = join(dir, "delivery-c.creds");
const credsPathD = join(dir, "delivery-d.creds");
const credsPathE = join(dir, "delivery-e.creds");
const credsPathF = join(dir, "delivery-f.creds");

// Cells G and H REUSE earlier cells' spaces rather than adding a seventh and an eighth. That used to
// be forced by a hard resource ceiling — every space's artifact Object Store was created at 4 GiB,
// JetStream RESERVED the whole cap against the server's store the moment the space was provisioned,
// and eight of them exceeded what one test broker could promise, so the suite failed with
// "insufficient storage resources available" before a single cell ran. Artifact and membership stores
// now carry `max_bytes: -1` and reserve nothing, so that empty-space ceiling is gone.
//
// The reuse stays because it was always sound on its own merits, which is the second reason below —
// not because the suite still cannot afford eight spaces. `setupSpaceStreams` is called six times and
// spaceG/spaceH are ALIASES of A's and C's spaces.
//
// Reuse is sound here for the one reason that made separate spaces necessary in the first place.
// The isolation those comments describe is specifically about the 30s lease-bucket TTL refusing the
// slot to a second daemon; that is answered exactly by DELETING the row, which both cells do
// explicitly below, rather than by sleeping out the TTL or by paying for another space. The earlier
// cells' daemons are SIGKILLed before these run, so nothing else in the space is live: G's CONNZ
// count of ctl.delivery subscribers is counting its own two daemons and no one else's.
const spaceG = space;       // cell A's, whose starved daemon is killed at the end of A
const credsPathG = credsPath;
const accountG = accountA;
const spaceH = spaceC;      // cell C's, whose blackholed daemon is killed at the end of C
const credsPathH = credsPathC;
const accountH = accountC;
// The scratch workspace root the daemon runs in, and the $SYS observer cred its startup admission
// requires (`cotal up` provisions this on a live mesh; minted here the way `up` does).
const wsRoot = join(dir, "ws");

type Daemon = {
  proc: ReturnType<typeof spawn>;
  exited: boolean;
  /** `close`, not `exit`. `exit` fires when the process is gone; the pipes can still deliver after
   *  it, so a cell that reads `stderr` on `exited` can miss the daemon's LAST line, which on a
   *  losing daemon is the one saying why it is going. Cells that grade the transcript after a
   *  shutdown wait on this instead. */
  closed: boolean;
  code: number | null;
  stderr: string;
  /** Called synchronously from the stderr data event, see the sink in `spawnDaemon`. */
  onLine?: (chunk: string, d: Daemon) => void;
};
const daemons: Daemon[] = [];

/** Spawn the real daemon with stderr CAPTURED, so an exit can be attributed to its stated reason
 *  rather than merely counted, and DETACHED so it owns a process group.
 *
 *  ONE NODE PROCESS WITH TSX AS A LOADER, the way `cotal up` and `cotal service start delivery` start
 *  the daemon (`daemonArgv`: this node, its loader flags, the CLI entry). NOT THE `tsx` CLI: that
 *  parent relays a signal to the child it spawned and SIGKILLs the child when no acknowledgement
 *  arrives within about 60ms. Under load a daemon that was handling SIGTERM died mid-release, and
 *  the W cells graded the wrapper instead of the daemon.
 *
 *  THE PROCESS GROUP IS LOAD-BEARING, NOT TIDINESS. Every cell signals `kill(-pgid)`, so a stimulus
 *  reaches the daemon and anything it starts, and a cell cannot pass by never applying its
 *  stimulus, which is the worst kind of green. The child's operator surfaces are isolated the way
 *  the other daemon-spawning suites do it: scratch XDG_CONFIG_HOME/COTAL_HOME keep it off the
 *  operator's real seed store and mesh registry, and a scratch workspace root WITH a `.cotal` pins
 *  findCotalRoot's cwd walk, without it the walk climbs out of the repo, adopts a developer's live
 *  workspace, and the daemon's tenancy guard correctly refuses the foreign account before it ever
 *  reaches the code under test. */
function spawnDaemon(inSpace: string, creds: string, via: string = SERVERS, extraEnv: NodeJS.ProcessEnv = {}): Daemon {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("COTAL_")) delete env[k];
  env.XDG_CONFIG_HOME = join(dir, "xdg");
  env.COTAL_HOME = join(dir, "cotal-home");
  env.COTAL_SKIP_CONNECTOR_SEED = "1";
  env.COTAL_DELIVERY_BROKER_GONE_MS = String(WINDOW_MS);
  Object.assign(env, extraEnv);
  const proc = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), join(repoRoot, "bin", "cotal.ts"), "deliver", "--space", inSpace, "--server", via, "--creds", creds],
    { cwd: wsRoot, stdio: ["ignore", "pipe", "pipe"], detached: true, env },
  );
  const d: Daemon = { proc, exited: false, closed: false, code: null, stderr: "" };
  // FREEZE-ON-SIGHT, AND ITS LIMIT. `onLine` runs INSIDE the stderr data event, before this process
  // returns to its own event loop, which is earlier than any timer poll could manage. It is still
  // only best effort: being early in the PARENT says nothing about the CHILD, which has been running
  // since it wrote those bytes, so a daemon can already have printed its next line before this
  // handler is reached at all (measured at 3 of 8 and 6 of 8 by two reviewers). The cell that used
  // to depend on winning that race has been deleted; what remains is used for context, never to pass.
  const sink = (b: Buffer) => {
    const text = b.toString();
    d.stderr += text;
    if (d.onLine) d.onLine(text, d);
  };
  proc.stdout?.on("data", sink);
  proc.stderr?.on("data", sink);
  proc.on("exit", (code) => { d.exited = true; d.code = code; });
  proc.on("close", () => { d.closed = true; });
  daemons.push(d);
  return d;
}

/** Signal the daemon's whole process GROUP. Throws rather than swallowing when the daemon is still
 *  alive: a stimulus that silently did not land would make a cell grade a daemon that was never
 *  subjected to it. An already-exited daemon is not a failed stimulus, so that case is a no-op. */
function signalGroup(d: Daemon, signal: NodeJS.Signals): void {
  if (d.exited) return;
  if (d.proc.pid === undefined) throw new Error(`cannot signal ${signal}: the daemon has no pid`);
  try {
    process.kill(-d.proc.pid, signal);
  } catch (e) {
    // ESRCH means it exited between the check above and this call, which is a race rather than a
    // failure to deliver. Anything else is a real problem and must not be hidden.
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}

function stopDaemons(): void {
  for (const d of daemons) {
    try { if (!d.exited) { signalGroup(d, "SIGCONT"); signalGroup(d, "SIGKILL"); } } catch { /* gone */ }
  }
}

// Detached groups outlive the suite's own group. Stop them before the broker helper removes
// their state and re-raises handled signals. One-shot listeners preserve that signal exit.
process.prependOnceListener("exit", stopDaemons);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.prependOnceListener(sig, stopDaemons);
}

/** Wait for the daemon to be SERVING, not merely spawned: its own readiness line. Returns false on
 *  timeout, and the caller fails the cell rather than proceeding against a daemon that never came
 *  up, which is how the predecessor suite graded a corpse green. */
async function untilUp(d: Daemon, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (d.exited) return false;
    if (d.stderr.includes("$SYS sweeps bound to")) {
      // The sweeps line is printed after admission and before the lease is claimed; give the bind
      // that follows it a moment, then confirm the process is still there.
      await wait(3000);
      return !d.exited;
    }
    await wait(200);
  }
  return false;
}

/** Every wording the daemon uses to conclude that the shard is no longer its own, and the reason
 *  this is one constant rather than a literal at each site. There are four exits, and they do not
 *  share a sentence: the renew arbitration says the lease `is held by` someone, its re-acquire
 *  failure and the watch's own say another daemon `has taken shard N`, and the lease-watch
 *  arbitration #1834 added says it `read the key as held by` someone. A cell matching only `is held
 *  by` went on reading -1 against a daemon that had said it plainly in the watch's words, because
 *  #1834 moved which of the four a losing daemon reaches first. Adding a fifth wording without
 *  adding it here reproduces that, so the cost of the constant is the point of it. */
const CONCLUDED_LOST = /taken shard|(?:is|as) held by/;

async function untilExit(d: Daemon, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // WAIT FOR THE PIPES, NOT THE PROCESS. Returning on `exited` hands the caller a transcript that
    // is still missing whatever the daemon wrote just before it went, and a losing daemon's last
    // line is exactly the one naming who took its shard. `close` is the event that means the stderr
    // this cell is about to read is all of it.
    if (d.closed) return true;
    await wait(250);
  }
  return d.exited;
}

type Proxy = ReturnType<typeof startFreshConnectBlackholeProxy>;
const proxies: Proxy[] = [];

/**
 * A TCP proxy in front of the broker that can be switched to blackhole NEW connections only.
 *
 * THE ASYMMETRY IS THE ENTIRE POINT. Already-established sockets keep flowing, so the daemon's
 * standing connection, the one it actually serves on, is untouched and it goes on renewing its
 * lease. New connections are ACCEPTED and then never forwarded, so they hang: a SYN that completes
 * and a handshake that never does. That is what a client which cannot get scheduled looks like from
 * the inside, and it is what the triage for #1318 built to reproduce the daemon's exit on a live
 * broker. Accepting-then-hanging rather than refusing matters: a refusal would be an immediate,
 * honest `false` about the address, which is a DIFFERENT condition and the one that should exit.
 */
function startFreshConnectBlackholeProxy(): {
  listening: Promise<number>;
  close: () => void;
  blackholeNew: boolean;
  restore: () => void;
  dropEstablished: () => void;
  readonly established: number;
  readonly blackholed: number;
} {
  const held: Socket[] = [];
  const forwarded: Socket[] = [];
  let established = 0;
  let blackholed = 0;
  const state = { blackholeNew: false };
  const pending = new Set<Socket>();
  const forward = (client: Socket): void => {
    const upstream = connectSocket({ host: "127.0.0.1", port: PORT });
    established += 1;
    held.push(client, upstream);
    forwarded.push(client, upstream);
    client.pipe(upstream);
    upstream.pipe(client);
    const drop = () => { try { client.destroy(); } catch { /* gone */ } try { upstream.destroy(); } catch { /* gone */ } };
    client.on("error", drop);
    upstream.on("error", drop);
    client.on("close", drop);
    upstream.on("close", drop);
  };
  const server = createServer((client: Socket) => {
    if (state.blackholeNew) {
      blackholed += 1;
      held.push(client);
      pending.add(client);
      client.on("close", () => pending.delete(client));
      client.on("error", () => { /* the client's deadline may end the attempt */ });
      return;
    }
    forward(client);
  });
  const listening = new Promise<number>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => res((server.address() as AddressInfo).port));
  });
  const handle = {
    listening,
    close: () => {
      for (const s of held) { try { s.destroy(); } catch { /* gone */ } }
      try { server.close(); } catch { /* gone */ }
    },
    get blackholeNew() { return state.blackholeNew; },
    set blackholeNew(v: boolean) { state.blackholeNew = v; },
    restore: () => {
      state.blackholeNew = false;
      for (const client of pending) if (!client.destroyed) forward(client);
      pending.clear();
    },
    /** Cut every socket that is currently carrying traffic, so the daemon's TRANSPORT goes down
     *  rather than merely its side-probes failing. Combined with `blackholeNew` this is the state
     *  in which the daemon has no standing evidence left and cannot obtain any: the honest
     *  "unreachable by every means available to me" that SHOULD end it. */
    dropEstablished: () => { for (const s of forwarded.splice(0)) { try { s.destroy(); } catch { /* gone */ } } },
    get established() { return established; },
    get blackholed() { return blackholed; },
  };
  proxies.push(handle);
  return handle;
}

/** Remove this shard's lease row on a connection of the suite's OWN, so cell F can stage a handover
 *  the way an operator-driven replacement does: the row goes, and the next daemon wins the create.
 *  Done from outside rather than by stopping the holder, because the holder must stay RUNNING, the
 *  whole question is what its shutdown does to a row it no longer owns. */
async function deleteLease(inSpace: string, credsFile: string): Promise<void> {
  const creds = readFileSync(credsFile, "utf8");
  const nc = await connect({
    servers: SERVERS,
    ...standaloneConnectOpts({ creds, tls: false }),
    inboxPrefix: `_INBOX_${idFromCreds(creds)}`,
    maxReconnectAttempts: 0,
  });
  try { await (await openDeliveryRegistry(nc, inSpace)).delete(leaseKey(0)); }
  finally { try { await nc.drain(); } catch { /* already gone */ } }
}

/** Read a shard-0 delivery lease straight from the broker, on a connection of this suite's own.
 *  Asking the BROKER rather than the daemon is the point: a daemon reporting on its own liveness is
 *  the thing under test, so the evidence has to come from the other side of the wire. */
/** How many PULL REQUESTS the shard's two Plane-3 durables currently have parked on the broker.
 *
 *  THIS IS THE OBSERVABLE THAT MAKES "STOPPED SERVING" A FACT RATHER THAN A CLAIM. A daemon
 *  consuming a durable keeps pull requests outstanding against it continuously; that count lives on
 *  the BROKER, in `consumers.info().num_waiting`, so it is not the daemon's own self-report and a
 *  daemon that logged "quiesced" while still consuming cannot satisfy it. When the consume loop is
 *  stopped the parked pulls drain to zero and stay there.
 *
 *  Read with the DELIVERY cred (the same one the daemons use) because consumer info is account
 *  state, not $SYS state, no observer cred is needed to ask. */
async function pendingPulls(inSpace: string, credsFile: string): Promise<{ fanout: number; reader: number } | undefined> {
  const creds = readFileSync(credsFile, "utf8");
  const nc = await connect({
    servers: SERVERS,
    ...standaloneConnectOpts({ creds, tls: false }),
    inboxPrefix: `_INBOX_${idFromCreds(creds)}`,
    maxReconnectAttempts: 0,
  });
  try {
    const jsm = await jetstreamManager(nc);
    const fanout = await jsm.consumers.info(chatStream(inSpace), FANOUT_DURABLE);
    const reader = await jsm.consumers.info(inboxStream(inSpace), INBOX_READER_DURABLE);
    return { fanout: fanout.num_waiting, reader: reader.num_waiting };
  } catch { return undefined; }
  finally { try { await nc.drain(); } catch { /* already gone */ } }
}

/** A REUSABLE $SYS observer: one connection, many CONNZ rounds.
 *
 *  Opening a fresh connection per reading costs 20-40ms, and cell G has to resolve a window that is
 *  only a few hundred milliseconds wide, the interval between the loser unbinding and the loser
 *  exiting. Measured, the per-call version managed five readings across an entire arbitration and
 *  could not see the transition at all. Holding the connection open makes a round a few
 *  milliseconds, which is what makes the observation possible rather than merely intended. */
async function openObserver(inSpace: string): Promise<{
  /** How many LIVE CONNECTIONS in the account hold a `ctl.delivery` SERVICE subscription, or
   *  `undefined` if the question itself failed. */
  controlSubs: (accountId: string) => Promise<number | undefined>;
  close: () => Promise<void>;
}> {
  const creds = readFileSync(join(spaceMaterialDir(wsRoot, inSpace), "membership-observer.creds"), "utf8");
  const nc = await connect({
    servers: SERVERS,
    ...standaloneConnectOpts({ creds, tls: false }),
    inboxPrefix: MEMBERSHIP_INBOX_PREFIX,
    maxReconnectAttempts: 0,
  });
  return {
    controlSubs: async (accountId: string) => {
      try {
        const inbox = `${MEMBERSHIP_INBOX_PREFIX}.starve.${randomUUID().slice(0, 8)}`;
        const sub = nc.subscribe(inbox, { max: 1 });
        // `subscriptions: true` is what returns `subscriptions_list`, and `accountId` must be the
        // ACCOUNT public key. Both were measured against a live nats-server rather than assumed:
        // `subs: true` returns a page with no lists at all, and a wrong account id is published to
        // `$SYS.REQ.ACCOUNT.undefined.CONNZ` and refused outright. Each silently reads as "zero
        // daemons bound", which would make an upper-bound cell pass vacuously.
        nc.publish(connzRequestSubject(accountId), new TextEncoder().encode(JSON.stringify({ subscriptions: true, auth: true, limit: 512 })), { reply: inbox });
        let bound = 0;
        let sawAnyList = false;
        const got = await Promise.race([
          (async () => { for await (const m of sub) return m.json<{ data?: { connections?: Array<{ subscriptions_list?: string[] }> } }>(); return undefined; })(),
          wait(3000).then(() => undefined),
        ]);
        try { sub.unsubscribe(); } catch { /* done */ }
        if (!got) return undefined;
        for (const c of got.data?.connections ?? []) {
          if (c.subscriptions_list !== undefined) sawAnyList = true;
          // The SERVICE subscription, not a reply subject: the daemon subscribes the wildcard caller
          // slots `…ctl.delivery.*.*`, while a reply sub carries `.reply.` further down the subject.
          if ((c.subscriptions_list ?? []).some((x) => /\.ctl\.delivery\.\*\.\*$/.test(x))) bound += 1;
        }
        // A reply with NO subscription lists anywhere is a FAILED question, never "nothing is bound"
        //, the same unknown-is-not-a-negative rule the daemon itself is graded on.
        return sawAnyList ? bound : undefined;
      } catch { return undefined; }
    },
    close: async () => { try { await nc.drain(); } catch { /* already gone */ } },
  };
}

async function readLease(inSpace: string, credsFile: string): Promise<{ info: DeliveryLeaseInfo; revision: number } | undefined> {
  const creds = readFileSync(credsFile, "utf8");
  const nc = await connect({
    servers: SERVERS,
    ...standaloneConnectOpts({ creds, tls: false }),
    inboxPrefix: `_INBOX_${idFromCreds(creds)}`,
    maxReconnectAttempts: 0,
  });
  try {
    const e = await (await openDeliveryRegistry(nc, inSpace)).get(leaseKey(0));
    if (!e || e.operation === "DEL" || e.operation === "PURGE") return undefined;
    return { info: e.json<DeliveryLeaseInfo>(), revision: e.revision };
  } finally {
    try { await nc.drain(); } catch { /* already gone */ }
  }
}

try {
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`auth nats-server did not come up on ${PORT}`);
  const mgrCreds = await mintCreds(auth, newIdentity(), "provisioner");
  const mgrCredsB = await mintCreds(authB, newIdentity(), "provisioner");
  const mgrCredsC = await mintCreds(authC, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: mgrCreds });
  await setupSpaceStreams({ servers: SERVERS, space: spaceB, creds: mgrCredsB });
  await setupSpaceStreams({ servers: SERVERS, space: spaceC, creds: mgrCredsC });
  const mgrCredsD = await mintCreds(authD, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space: spaceD, creds: mgrCredsD });
  const mgrCredsE = await mintCreds(authE, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space: spaceE, creds: mgrCredsE });
  const mgrCredsF = await mintCreds(authF, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space: spaceF, creds: mgrCredsF });
  writeFileSync(credsPath, await mintCreds(auth, newIdentity(), "delivery"), { mode: 0o600 });
  writeFileSync(credsPathB, await mintCreds(authB, newIdentity(), "delivery"), { mode: 0o600 });
  writeFileSync(credsPathC, await mintCreds(authC, newIdentity(), "delivery"), { mode: 0o600 });
  writeFileSync(credsPathD, await mintCreds(authD, newIdentity(), "delivery"), { mode: 0o600 });
  writeFileSync(credsPathE, await mintCreds(authE, newIdentity(), "delivery"), { mode: 0o600 });
  writeFileSync(credsPathF, await mintCreds(authF, newIdentity(), "delivery"), { mode: 0o600 });
  mkdirSync(join(wsRoot, ".cotal"), { recursive: true });
  for (const [s, a] of [[space, auth], [spaceB, authB], [spaceC, authC], [spaceD, authD], [spaceE, authE], [spaceF, authF]] as const) {
    mkdirSync(spaceMaterialDir(wsRoot, s), { recursive: true });
    writeFileSync(
      join(spaceMaterialDir(wsRoot, s), "membership-observer.creds"),
      await mintMembershipObserverCreds(a, newIdentity()),
      { mode: 0o600 },
    );
  }

  // ── A. STARVATION: the daemon cannot ask, and the broker is demonstrably fine ───────────────────
  console.log("\nA. the daemon's own process is starved while the broker stays up");
  const starved = spawnDaemon(space, credsPath);
  const starvedUp = await untilUp(starved);
  check("A1 the daemon comes up and is serving against a live broker", starvedUp, tail(starved));
  if (!starvedUp) throw new Error("the starvation cell needs a daemon that was running; it never came up");

  // Take it off the runqueue entirely. Its interval cannot fire, its probes cannot complete, and
  // its wall clock runs on regardless, the exact state the pre-fix predicate read as a dead server.

  signalGroup(starved, "SIGSTOP");
  const stoppedAt = Date.now();
  await wait(STARVE_MS);
  // The broker is not merely assumed alive: it is probed from THIS process, mid-starvation, so the
  // cell below cannot be satisfied by a broker that quietly went away.
  check("A2 the broker is reachable from this process throughout the starvation", await isReachable(SERVERS));
  check("A3 the starvation lasted well past the daemon's broker-gone window",
    Date.now() - stoppedAt > WINDOW_MS * 2, { starvedMs: Date.now() - stoppedAt, windowMs: WINDOW_MS });

  signalGroup(starved, "SIGCONT");

  // Now let it run. The first interval it gets is the one the pre-fix code exited from: the window
  // is already blown, and the probe that finally runs is the likeliest to fail. It must instead
  // conclude that IT was starved, report degraded, and keep serving.
  await wait(6000);
  check("A4 the daemon did NOT exit after being starved past its window with the broker alive",
    !starved.exited, { exited: starved.exited, code: starved.code, tail: tail(starved) });
  check("A5 and it is still alive after a further settle, not exiting late",
    !(await untilExit(starved, 4000)), tail(starved));
  // The daemon must also RECOVER rather than sit in a degraded state forever: positive evidence
  // clears it, which is what "report degraded and recover" means.
  check("A6 the daemon never printed a broker-gone exit line",
    !starved.stderr.includes("exiting (coupled to the broker)"), tail(starved));
  // NOT MERELY UN-EXITED, STILL SERVING. "The process is alive" is also true of a daemon wedged
  // in a reconnect loop with its lease long expired, which would be a different defect wearing this
  // cell's green. So the lease is read from the broker: it must still be HELD BY THIS DAEMON and
  // still be advancing, which only a daemon whose renew loop survived the stall can produce.
  const first = await readLease(space, credsPath);
  check("A7 the starved daemon still holds a live, ready lease after the stall",
    first !== undefined && first.info.ready === true, first);
  await wait(LEASE_RENEW_OBSERVE_MS);
  const second = await readLease(space, credsPath);
  check("A8 and it is still RENEWING that lease, the revision advances and the holder is unchanged",
    first !== undefined && second !== undefined
      && second.revision > first.revision
      && second.info.holder === first.info.holder,
    { first, second });

  signalGroup(starved, "SIGKILL");
  await untilExit(starved, 5000);

  // ── C. THE DISCRIMINATING SHAPE: probes that COMPLETE and say no, from a live broker ────────────
  //
  // Cell A freezes the daemon outright, which stops its probes from completing at all. Measured:
  // the pre-fix tree SURVIVES that, because the first probe after the resume succeeds and refreshes
  // the window before the predicate is next consulted. A cell that both trees pass grades nothing,
  // so it is kept for what it does prove (the daemon survives a stall and goes on renewing) and the
  // discrimination is done here.
  //
  // Preserve established sockets and blackhole only new connections. Resident PING/PONGs keep
  // proving the healthy transport without authenticated side-dials or a false degraded state.
  // No loss timer should run while that connection stays healthy. D cuts the resident transport
  // as well, so it independently grades real disconnection and the exit bound.
  console.log("\nC. new connections are blackholed while the daemon's established socket keeps working");
  const proxy = startFreshConnectBlackholeProxy();
  const proxyPort = await proxy.listening;
  const chopped = spawnDaemon(spaceC, credsPathC, `nats://127.0.0.1:${proxyPort}`);
  const choppedUp = await untilUp(chopped);
  check("C1 the daemon comes up and is serving through the proxy", choppedUp, tail(chopped));
  if (!choppedUp) throw new Error("the blackhole cell needs a daemon that was running; it never came up");
  const establishedBefore = proxy.established;
  check("C2 it established at least one real connection before the blackhole began", establishedBefore > 0, establishedBefore);
  // From here, every NEW connection to the proxy hangs. The established ones are untouched.
  proxy.blackholeNew = true;
  const choppedStart = Date.now();
  let brokerStayedUp = true;
  let exitedDuringBlackhole = false;
  while (Date.now() - choppedStart < CHOP_TOTAL_MS) {
    await wait(1000);
    // The BROKER is probed directly, bypassing the proxy, so "the daemon saw failures" can never be
    // satisfied by a broker that quietly stopped answering.
    if (!(await isReachable(SERVERS))) brokerStayedUp = false;
    // Do NOT break on an exit. The remaining cells are the ones that report it, and leaving the loop
    // early would additionally red C4 on a duration the daemon's own exit cut short, a second,
    // misleading failure attached to the same event.
    if (chopped.exited) exitedDuringBlackhole = true;
  }
  check("C3 the broker answered this process directly throughout", brokerStayedUp);
  check("C4 the blackhole lasted several multiples of the daemon's broker-gone window",
    Date.now() - choppedStart > WINDOW_MS * 2, { ranMs: Date.now() - choppedStart, windowMs: WINDOW_MS });
  // ...and stayed INSIDE the hard backstop, so what is being graded is the transport evidence rather
  // than the bound. A cell that silently drifted past the backstop would grade the wrong thing and
  // still look green for the wrong reason.
  check("C4b and stayed inside the hard backstop, so this cell grades the transport, not the bound",
    Date.now() - choppedStart < WINDOW_MS * 4, { ranMs: Date.now() - choppedStart, backstopMs: WINDOW_MS * 4 });
  check("C5 healthy interval makes zero additional broker connections",
    proxy.blackholed === 0, { blackholed: proxy.blackholed, established: proxy.established });
  check("C6 the daemon did NOT exit while it could not complete a fresh handshake",
    !exitedDuringBlackhole && !chopped.exited,
    { exited: chopped.exited, code: chopped.code, tail: tail(chopped) });
  check("C7 and it never claimed the broker was gone",
    !chopped.stderr.includes("exiting (coupled to the broker)"), tail(chopped));
  check("C8 healthy daemon does not report false degraded state",
    !/DEGRADED/.test(chopped.stderr), tail(chopped));
  // Still SERVING, from the broker's own record rather than the daemon's word for it.
  const cLease = await readLease(spaceC, credsPathC);
  check("C9 it still holds a live, ready lease on the far side of the wire",
    cLease !== undefined && cLease.info.ready === true, cLease);
  signalGroup(chopped, "SIGKILL");
  await untilExit(chopped, 5000);

  // ── D. THE REFUSING CASE FOR C: transport DOWN with the same failing probes, which MUST exit ────
  //
  // CELL C ALONE IS NOT ENOUGH, AND THE MUTATION RECORD IS WHAT SAID SO. Deleting the per-probe
  // lateness signal entirely left C green: C's daemon keeps its standing socket, so the open
  // transport alone carries the verdict there and the signal is never load-bearing. A cell that
  // greens on a broken implementation grades nothing about it, so the signal needed a case where it
  // is the only evidence in play. This is that case, and it is also the refusing side of the
  // guarantee: the blackhole is exactly C's, but every established socket is CUT as well. The
  // daemon now holds no standing evidence and can obtain none, it is not starved, it is genuinely
  // cut off from that address by every means available to it, so the honest answer is to exit.
  //
  // C and D therefore pin the distinction from both sides. Same failing side-probes, same live
  // server, opposite required outcomes, and the ONLY difference between them is the evidence the
  // daemon holds about its own connection. That difference is the entire claim of this repair.
  console.log("\nD. the transport is cut AND new connections are blackholed, no evidence is obtainable");
  const cutProxy = startFreshConnectBlackholeProxy();
  const cutPort = await cutProxy.listening;
  const cut = spawnDaemon(spaceD, credsPathD, `nats://127.0.0.1:${cutPort}`);
  const cutUp = await untilUp(cut);
  check("D1 the daemon comes up and is serving through the proxy", cutUp, tail(cut));
  if (!cutUp) throw new Error("the cut-off cell needs a daemon that was running; it never came up");
  check("D2 it established at least one real connection before the cut", cutProxy.established > 0, cutProxy.established);
  // Blackhole FIRST, then cut. The reverse order leaves a gap in which the client reconnects
  // straight through the proxy, and the cell would grade a daemon that was never cut off at all.
  cutProxy.blackholeNew = true;
  cutProxy.dropEstablished();
  const cutAt = Date.now();
  const exitedCut = await untilExit(cut, CUT_EXIT_BUDGET_MS);
  check("D3 the daemon EXITS once its transport is down and it still cannot reach the broker", exitedCut, tail(cut));
  check("D4 and the exit names the broker-gone reason rather than being any exit at all",
    cut.stderr.includes("exiting (coupled to the broker)"), tail(cut));
  // The prompt exit is the POINT of the coupling. A repair that keeps the exit but defers it for
  // minutes has traded the defect for a quieter version of itself, so the latency is graded too ,
  // and graded against the BACKSTOP, because the claim is that gathered negatives end this daemon
  // before the hard bound has to. An exit that only ever arrived at the backstop would mean the
  // evidence path is unreachable, which is the failure a reviewer measured in two other shapes.
  const cutExitMs = Date.now() - cutAt;
  check("D5 and it exited on gathered evidence, before the hard backstop had to end it",
    cutExitMs < WINDOW_MS * 4, { cutExitMs, backstopMs: WINDOW_MS * 4 });
  cutProxy.close();

  // ── E. A BOUNDED SCHEDULING BURST, followed by prolonged transport loss ───────────────────────
  //
  // Cut the resident socket and blackhole reconnects. During six 10%-duty cycles the process's
  // measured scheduling credit keeps unstarved loss below the window, despite longer wall time.
  // Then restore the wire and prove serving resumes. A second, prolonged loss must still fence
  // the daemon: scheduling credit cannot excuse disconnection indefinitely.
  console.log("\nE. bounded scheduling credit preserves recovery but does not excuse prolonged loss");
  const lateProxy = startFreshConnectBlackholeProxy();
  const latePort = await lateProxy.listening;
  const burstWindowMs = WINDOW_MS * 2;
  const late = spawnDaemon(spaceE, credsPathE, `nats://127.0.0.1:${latePort}`, {
    COTAL_DELIVERY_BROKER_GONE_MS: String(burstWindowMs),
    COTAL_DELIVERY_BROKER_GONE_BACKSTOP_MS: String(DUTY_CYCLE_MS * 4),
  });
  const lateUp = await untilUp(late);
  check("E1 the daemon comes up and is serving through the proxy", lateUp, tail(late));
  if (!lateUp) throw new Error("the late-probe cell needs a daemon that was running; it never came up");
  lateProxy.blackholeNew = true;
  lateProxy.dropEstablished();
  // ~10% duty cycle: the native health callback gets a short runnable slice each second.
  const dutyStart = Date.now();
  const dutyUntil = dutyStart + DUTY_CYCLE_MS;
  while (Date.now() < dutyUntil && !late.exited) {
    signalGroup(late, "SIGSTOP");
    await wait(900);
    signalGroup(late, "SIGCONT");
    await wait(100);
  }
  if (!late.exited) signalGroup(late, "SIGCONT");
  const dutyElapsed = Date.now() - dutyStart;
  check("E2 the duty cycle exceeds the daemon's wall-clock loss window",
    dutyElapsed > burstWindowMs, { dutyElapsed, window: burstWindowMs });
  check("E3 the broker answered this process directly throughout", await isReachable(SERVERS));
  check("E4 the daemon's reconnects were blackholed while it was descheduled",
    lateProxy.blackholed > 0, { blackholed: lateProxy.blackholed });
  check("E5 the bounded scheduling burst does not cause a premature exit", !late.exited, tail(late));
  check("E6 and it never claimed the broker was gone",
    !late.stderr.includes("exiting (coupled to the broker)"), tail(late));
  // It must also RECOVER: a daemon that survives by going permanently quiet has not distinguished
  // anything, it has just stopped reacting. Unblackhole and it should reconnect and serve.
  const recoveryRevision = (await readLease(spaceE, credsPathE))?.revision;
  lateProxy.restore(); // release pending handshakes too, rather than leaving existing dials blackholed
  let eLease: Awaited<ReturnType<typeof readLease>>;
  const recoveryUntil = Date.now() + LEASE_RENEW_OBSERVE_MS;
  while (!late.exited && Date.now() < recoveryUntil) {
    eLease = await readLease(spaceE, credsPathE);
    if (recoveryRevision !== undefined && eLease?.info.ready && eLease.revision > recoveryRevision) break;
    await wait(100);
  }
  check("E7 recovered live daemon advances its ready lease after the wire returns",
    !late.exited && recoveryRevision !== undefined && eLease !== undefined && eLease.info.ready === true && eLease.revision > recoveryRevision,
    { recoveryRevision, eLease, tail: tail(late) });
  check("E8 prolonged loss starts with the recovered daemon still alive", !late.exited, tail(late));
  lateProxy.blackholeNew = true;
  lateProxy.dropEstablished();
  const prolongedStart = Date.now();
  while (Date.now() - prolongedStart < 20_000 && !late.exited) {
    signalGroup(late, "SIGSTOP");
    await wait(900);
    signalGroup(late, "SIGCONT");
    await wait(100);
  }
  if (!late.exited) signalGroup(late, "SIGCONT");
  check("E9 the independent broker remains reachable during prolonged scoped loss", await isReachable(SERVERS));
  check("E10 prolonged disconnected duty cycling still fences within its bound", late.exited,
    { elapsed: Date.now() - prolongedStart, tail: tail(late) });
  check("E11 prolonged scoped loss reports broker unavailability", late.stderr.includes("exiting (coupled to the broker)"), tail(late));
  signalGroup(late, "SIGKILL");
  await untilExit(late, 5000);
  lateProxy.close();

  // ── F. THE HANDOVER: a departing daemon must not delete its REPLACEMENT's lease ─────────────────
  //
  // THIS CELL EXISTS BECAUSE A REVIEWER FOUND THE HOLE, and it is the refusing case for the exit
  // this whole issue is about. Every takeover path ends in `shutdown(1)`, and shutdown released the
  // lease, with an unconditional KV delete, which removes whatever row is present rather than the
  // row this process owned. By the time a daemon exits BECAUSE another daemon took the shard, the
  // row is the replacement's. So the old daemon's polite release deleted the new holder's lease and
  // left the shard with nobody serving it: a cleaner, quieter version of exactly the outage #1318
  // is about, reachable through the lease path instead of the broker-watch path.
  //
  // The repair makes release a compare-and-swap on the revision this endpoint last owned, and drops
  // the revision on the takeover paths so a departing daemon offers nothing to release. Graded here
  // end to end rather than on `leaseAction` alone: the pure decision was always correct, and the
  // damage happened downstream of it, which is precisely why a pure cell could not see it.
  console.log("\nF. a daemon that loses the shard must not delete the winner's lease on its way out");
  const holder = spawnDaemon(spaceF, credsPathF);
  const holderUp = await untilUp(holder);
  check("F1 the first daemon comes up and holds the shard", holderUp, tail(holder));
  if (!holderUp) throw new Error("the handover cell needs a daemon that was running; it never came up");
  const beforeHandover = await readLease(spaceF, credsPathF);
  check("F2 its lease is live and ready before the handover", beforeHandover?.info.ready === true, beforeHandover);

  // Take the shard away from underneath it, exactly as an operator-driven replacement does: delete
  // the row, then let a SECOND daemon win the atomic create. The first daemon re-reads, finds the
  // shard held by someone else, and goes.
  // FREEZE THE HOLDER ACROSS THE HANDOVER, the same way cell G stages its own and for the same
  // reason. The delete reaches a running holder as a lease-watch event, and since #1834 it acts on
  // that event rather than at its next renew tick: it goes quiet, re-checks, wins the atomic create
  // back at the next revision and resumes serving, all while the replacement is still starting a
  // process. The replacement then LOSES the create and exits, so there is no loser at all, and F4,
  // F7 and F8 go on reading the holder's own row and pass while the claim this section exists for is
  // never exercised once. SIGSTOP removes the race without faking the scenario: the operator's
  // delete lands, the replacement wins it, and the holder wakes into exactly the state under test, a
  // live process that still believes it owns a shard somebody else now holds.
  signalGroup(holder, "SIGSTOP");
  await deleteLease(spaceF, credsPathF);
  const winner = spawnDaemon(spaceF, credsPathF);
  const winnerUp = await untilUp(winner);
  signalGroup(holder, "SIGCONT");
  check("F3 a replacement daemon acquires the shard", winnerUp, tail(winner));
  const winnerLease = await readLease(spaceF, credsPathF);
  check("F4 the replacement's lease is live and ready", winnerLease?.info.ready === true, winnerLease);

  // The loser must now exit on its own. That is the single-holder guarantee, and it is preserved.
  const loserExited = await untilExit(holder, 45_000);
  check("F5 the displaced daemon exits so the holder is single", loserExited, tail(holder));
  check("F6 and it says the shard is held by another daemon rather than claiming a broker loss",
    CONCLUDED_LOST.test(holder.stderr) && !holder.stderr.includes("exiting (coupled to the broker)"), tail(holder));

  // THE CELL. Read the lease from the BROKER after the loser has finished shutting down. Its
  // shutdown path runs asynchronously after the exit, so settle past it before reading.
  await wait(4000);
  const afterHandover = await readLease(spaceF, credsPathF);
  check("F7 the replacement STILL holds a live, ready lease after the loser finished exiting",
    afterHandover?.info.ready === true, { afterHandover, winnerLease });
  check("F8 and it is the same holder the replacement acquired, not a third row",
    afterHandover !== undefined && winnerLease !== undefined && afterHandover.info.holder === winnerLease.info.holder,
    { after: afterHandover?.info.holder, winner: winnerLease?.info.holder });
  signalGroup(winner, "SIGKILL");
  await untilExit(winner, 5000);

  // ── G. THE ARBITRATION WINDOW: the loser must stop SERVING before it stops RUNNING ──────────────
  //
  // A REVIEWER'S FINDING, AND A REGRESSION THIS BRANCH INTRODUCED. Cell F proves the lease ROW
  // survives a handover. It says nothing about what the losing daemon was still DOING while the
  // handover was in progress, and this branch widened exactly that. Pre-fix, a failed renew went
  // straight to shutdown: wrong, because starvation produced failed renews, but it did mean the
  // daemon stopped serving immediately. Post-fix the daemon treats a failed renew as a question and
  // re-reads the key, and across that read, and across the atomic create that may follow it, it
  // was still consuming the fan-out durable, still running the inbox reader, and still answering
  // ctl.delivery. A replacement that won the shard in that window shared the durables with it.
  //
  // A CAS KEEPS ONE ROW; IT DOES NOT KEEP ONE SERVER. So the availability bug was traded for a
  // correctness one, which is not a trade worth making, and that is what this cell refuses.
  //
  // WHAT IS OBSERVED, and why it is not the daemon's self-report. `num_waiting` on each durable is
  // the broker's own count of parked pull requests. A consuming daemon keeps them outstanding; a
  // stopped consume loop drains them to zero. And `ctl.delivery` is probed by actually sending a
  // request and seeing whether anything replies. A daemon that logged "quiesced" while still bound
  // fails both.
  console.log("\nG. the losing daemon stops serving the shard before the winner starts");
  // Clear the previous cell's expired-but-not-yet-TTL'd row so the incumbent can claim the slot now.
  await deleteLease(spaceG, credsPathG);
  const incumbent = spawnDaemon(spaceG, credsPathG);
  const incumbentUp = await untilUp(incumbent);
  check("G1 the incumbent daemon comes up and holds the shard", incumbentUp, tail(incumbent));
  if (!incumbentUp) throw new Error("the arbitration cell needs a daemon that was running; it never came up");
  // ALIVE AND SERVING IMMEDIATELY BEFORE THE STIMULUS, the positive control. Without this, "the
  // loser held no bindings" is satisfied by a daemon that never bound any.
  const servingBefore = await pendingPulls(spaceG, credsPathG);
  check("G2 it is SERVING before anything happens: both durables have parked pulls on the broker",
    servingBefore !== undefined && servingBefore.fanout > 0 && servingBefore.reader > 0, servingBefore);
  const obsG = await openObserver(spaceG);
  const boundBefore = await obsG.controlSubs(accountG.account.pub);
  check("G3 and EXACTLY ONE connection holds the ctl.delivery service subscription",
    boundBefore === 1, boundBefore);

  // HAND THE SHARD OVER DETERMINISTICALLY. Cell F takes the row away and races a fresh daemon
  // against the incumbent's next renew, which works there because F only needs the handover to
  // happen at all. It is not good enough here: this cell grades the incumbent's behaviour DURING
  // the arbitration, so the incumbent must actually lose, and on its first run it did not, it
  // noticed the empty key and re-acquired before the replacement finished booting, which is the
  // correct behaviour (it is cell H) but the wrong scenario. That is a real race, not a flake, and
  // leaving it in would make this cell grade whichever daemon happened to be scheduled first.
  //
  // SIGSTOP pins the order without faking anything: the incumbent is off the runqueue while the row
  // is removed and the replacement wins the create, then SIGCONT wakes it into precisely the state
  // under test, a live process that still believes it owns a shard somebody else now holds. It is
  // also the incident's own condition, which is the point of the whole issue.
  signalGroup(incumbent, "SIGSTOP");
  await deleteLease(spaceG, credsPathG);
  const replacement = spawnDaemon(spaceG, credsPathG);
  const replacementUp = await untilUp(replacement);
  // OBSERVE THE OVERLAP WHILE IT IS HELD STILL. The replacement is bound and ready; the incumbent is
  // frozen and still bound. That is the two-responder state, and it is stationary because one of the
  // two processes cannot run, so it is read here, deliberately, rather than chased later.
  const boundDuringOverlap = await obsG.controlSubs(accountG.account.pub);
  // SAMPLE FROM THE WAKE, NOT FROM THE ANNOUNCEMENT, which is why this state is declared up here
  // rather than beside the cells that read it. The sampler used to start after the quiesce line had
  // been read, which left two lease reads, a `check` and a 20ms poll loop between SIGCONT and the
  // first reading. A loser that quiesced, concluded and exited inside that gap left the sampler with
  // nothing: on 2026-09-30 shard 2 reddened with `G6 { exited: true }`, `G7 { answeredSubs: 0 }` and
  // `G7d { peakBound: 0, loserExited: true }`, three failures off one missed window, against a
  // daemon whose own transcript (G5b, G8 and G9 all green) showed it had behaved correctly.
  //
  // Starting at the wake removes the gap and weakens nothing. Every reading is still taken with the
  // loser alive, since the loop's own condition is `!incumbent.exited`, and the 2 -> 1 transition is
  // now caught as it happens instead of looked for after the fact. This is the same move as G5b
  // coming off `froze` and G7e being deleted, applied to the three cells that were left silently
  // depending on the freeze landing.
  let sawLoserAlive = false;
  let sawOverlap = false;
  let overlapEndedAlive = false;
  let overlapEndedUndecided = false;
  let overlapReturned = false;
  let peakBound = 0;
  let answeredSubs = 0;
  let aliveSamples = 0;
  let froze = false;
  // The freeze is set before the wake: a loser can go quiet and exit within the lease read that follows it, and a hook
  // set after that read never stops it. Then no reading shows how the overlap ends.
  incumbent.onLine = (_chunk, d) => {
    // BEST EFFORT, AND THAT IS ALL. The text here used to claim that because this handler is
    // synchronous inside the parent's data event, "SIGSTOP lands before this process yields, so the
    // daemon cannot get another slice". THAT IS FALSE, and it is the reasoning that made the race
    // look impossible: synchronous in the PARENT says nothing about the CHILD, which has been
    // running freely since it wrote those bytes. A pipe read is not an execution fence. Measured by
    // two reviewers on the real suite and on an isolated primitive: the child had already decided in
    // 3 of 8 and 6 of 8 trials respectively. Nothing asserts on `froze` any more, so losing this
    // race now costs only the sampled context line below.
    if (froze || !d.stderr.includes("stopped serving shard")) return;
    signalGroup(d, "SIGSTOP");
    froze = true;
  };
  // Wake it only once the replacement is READY. Sol's boundary is stated exactly this way: the
  // replacement is already serving before the loser's create is refused.
  signalGroup(incumbent, "SIGCONT");
  const sampler = sampleArbitration();
  check("G4 the replacement acquires the shard and becomes ready", replacementUp, tail(replacement));
  const replacementLease = await readLease(spaceG, credsPathG);
  check("G5 the replacement's lease is live and ready, the winner is SERVING",
    replacementLease?.info.ready === true, replacementLease);

  // THE CELL, and the claim needs stating precisely, because the obvious one is not true.
  //
  // AN OVERLAP EXISTS AND CANNOT BE ABOLISHED. The instant the replacement binds, the frozen
  // incumbent is still bound, it is off the runqueue and cannot act, which is the whole condition
  // #1318 is about. A cell demanding "never two responders" would be demanding that a descheduled
  // process do something, and the only way to pass it would be to weaken the stimulus.
  //
  // WHAT IS ACTUALLY UNDER TEST IS HOW THE OVERLAP ENDS. Pre-fix, a failed renew went straight to
  // shutdown, so the overlap ended when the process DIED. Post-fix the daemon quiesces first, so it
  // must end while the loser is still ALIVE and then stay ended across the ownership read and the
  // refused create. That difference is the fix, it is observable, and it is what these cells grade:
  // the overlap must resolve to exactly one responder BEFORE the loser exits, and must not come
  // back afterwards. A daemon that only stopped serving by exiting fails G7d; a daemon that
  // re-armed mid-arbitration fails G7f.
  // (the sampler's state is declared above SIGCONT, because the sampler now starts there.)

  // FREEZE THE LOSER WHEN IT SAYS IT WENT QUIET (set above SIGCONT), and sample at leisure. This narrows the window;
  // it does NOT close it, and the comment here used to claim that it did.
  //
  // WHAT THIS HOOK CANNOT DO, corrected after a CI red and confirmed by a reviewer's 8-trial control
  // (stderr-triggered stop: the child had already decided in 3 of 8; an IPC-fenced leg: 0 of 8).
  // A PIPE DATA EVENT IS NOT AN EXECUTION FENCE. By the time this process is scheduled to handle the
  // quiesce bytes, the child may already have run on and printed its verdict, and SIGSTOP after the
  // fact does not unspeak it. The old text here asserted that the signal "lands before this process
  // yields, so the daemon cannot get another slice". That is false about a different process on a
  // loaded box, and it was the reasoning behind a cell that reddened on CI for the wrong reason.
  //
  // The freeze is still worth keeping: when it does win it holds the quiesced state still and makes
  // the sampled reading below meaningful. But nothing PASSES on it any more. G8/G9 grade the
  // ordering the daemon itself recorded, which no scheduler can alter.
  //
  // SIGSTOP, WHEN IT DOES LAND, changes nothing about what the daemon DID. Its subscriptions are
  // already gone or already there; freezing a process does not unbind it, and the broker's answer is
  // about the connection, not about whether the process is scheduled. What it buys is an arbitrarily
  // long interval in which the state is held still instead of chased.
  // Wait for the ANNOUNCEMENT, not for our own freeze to land. Waiting on `froze` alone burned the
  // full 30s deadline whenever the hook lost the race, which is the case this suite now tolerates.
  const quiesceSeen = Date.now() + 30_000;
  while (Date.now() < quiesceSeen && !incumbent.exited && !froze
         && !incumbent.stderr.includes("stopped serving shard")) await wait(20);
  incumbent.onLine = undefined;
  // G5b grades that the loser ANNOUNCED going quiet, which is the precondition for everything below.
  // It used to assert `froze`, i.e. that this process won the race to SIGSTOP it. That is the same
  // coin flip as the old G7e: losing the race does not mean the daemon failed to quiesce, only that
  // we read its bytes late. The announcement is in the transcript either way, so grade that.
  check("G5b the loser announced going quiet, so there is a quiesced state to inspect at all",
    incumbent.stderr.includes("stopped serving shard"), { froze, tail: tail(incumbent) });

  await sampler;
  if (froze) signalGroup(incumbent, "SIGCONT");

  // 60s rather than 25s because this now starts at the wake, and the announcement wait above is
  // itself allowed 30s. The loop still ends the moment the loser exits or three consistent readings
  // of the resolved state are in, so the deadline binds only when the loser never resolves, and in
  // that case G5b, G8 and G9 are the cells that fail.
  async function sampleArbitration(): Promise<void> {
  const arbDeadline = Date.now() + 60_000;
  while (Date.now() < arbDeadline && !incumbent.exited) {
    sawLoserAlive = true;
    aliveSamples += 1;
    // Bracket the reading anyway: a frozen process prints nothing, so these agree, but if the
    // freeze ever failed to land this still refuses to score a reading the daemon had outrun.
    // THE OWNERSHIP-DECISION MARKER, and it is deliberately not a list of the current wording.
    // A REVIEWER FINDING: this used to test /taken shard|is held by/, which are the two phrasings
    // THIS implementation happens to use. The pre-fix daemon announced the same decision as
    // "lost the lease (...) - exiting so the holder is single", which matches NEITHER, so the cell
    // was enforcing post-fix vocabulary rather than a state, and any future rewording would make it
    // grade nothing while still passing. Every path that concludes the shard is not ours ends by
    // exiting to keep the holder single, and says so in that clause - at the merge base as well as
    // here - so that clause is the durable fact rather than the current phrasing.
    const decidedBefore = DECIDED.test(incumbent.stderr);
    const subs = await obsG.controlSubs(accountG.account.pub);
    const decidedAfter = DECIDED.test(incumbent.stderr);
    if (subs !== undefined) {
      answeredSubs += 1;
      peakBound = Math.max(peakBound, subs);
      if (subs > 1) {
        sawOverlap = true;
        // Coming BACK after it had resolved would mean the daemon re-armed without proving
        // ownership, the exact thing `mayServeOn` refuses. Distinct from never resolving.
        if (overlapEndedAlive) overlapReturned = true;
      } else if (subs === 1) {
        // ALIVE IS NOT ENOUGH, and this is the distinction the first version of the cell missed.
        // `shutdown()` unbinds through `ep.stop()` and only then exits, so there is a window in
        // which a SHUTTING-DOWN daemon is unbound and still running, which means "the overlap
        // ended while the loser was alive" is satisfied by the pre-fix behaviour too, and a mutation
        // that disabled quiescing entirely still passed. Measured, not reasoned about.
        //
        // So the loser must additionally not have DECIDED anything yet. Quiescing happens BEFORE the
        // ownership question is answered; unbinding via shutdown can only happen after.
        overlapEndedAlive = true;
        if (!decidedBefore && !decidedAfter) overlapEndedUndecided = true;
      }
    }
    // Three consistent readings of the held state is enough; it is frozen, not evolving.
    if ((overlapEndedUndecided || froze && overlapEndedAlive) && answeredSubs >= 3) break;
    await wait(100);
  }
  }
  // Sampled once, after the quiesced window, rather than inside the hot loop: each `pendingPulls`
  // opens its own connection, and paying that per iteration made the sampler slower than the window
  // it was trying to resolve (measured: five readings across an entire arbitration).
  const peakPulls = await pendingPulls(spaceG, credsPathG);

  check("G6 the loser was still RUNNING during the arbitration, the window this cell grades exists",
    sawLoserAlive, { exited: incumbent.exited, aliveSamples, answeredSubs });
  check("G7 the responder count was actually readable throughout, the observable is not vacuous",
    answeredSubs > 0, { answeredSubs });
  check("G7b the overlap this cell is about genuinely occurred: two daemons were bound at once",
    boundDuringOverlap === 2, { boundDuringOverlap, peakBound, answeredSubs, sawOverlap });
  check("G7c and never more than two, no third party is involved in this measurement",
    peakBound <= 2 && (boundDuringOverlap ?? 0) <= 2, { peakBound, boundDuringOverlap });
  // THE DISCRIMINATING ASSERTION. Pre-fix this is only reachable by dying.
  check("G7d the overlap ENDED while the loser was still alive, not by the loser exiting",
    overlapEndedAlive, { peakBound, answeredSubs, loserExited: incumbent.exited });
  // THE DISCRIMINATING ASSERTION. Unbinding inside `shutdown()` also happens while the process is
  // alive, so G7d alone is satisfied by the pre-fix behaviour, verified by disabling the quiesce
  // call and watching every G cell stay green. What only the repair can do is stop serving BEFORE
  // the ownership question has been answered at all, and G8/G9 below grade exactly that on the
  // daemon's own transcript rather than on a sampled instant.
  // G7e IS GONE, AND THE REASON MATTERS MORE THAN THE DELETION.
  //
  // It asked: at the instant the responder count fell to 1, had the daemon printed its ownership
  // verdict yet? Answering that requires OUR READER to be scheduled between the daemon's two
  // announcements, and it is not always: CI job 103789248360 reddened here with a tail showing the
  // daemon had already decided. The SIGSTOP hook cannot prevent that, because it fires on a data
  // event and the data event is itself the thing that arrived late; freezing a process after it has
  // spoken does not unspeak it. A reviewer measured the race directly: stderr-triggered stop let the
  // child decide first in 3 of 8 trials, an IPC-fenced leg in 0 of 8.
  //
  // MY FIRST REPAIR WAS TO REGRADE IT ON THE TRANSCRIPT ORDERING - quiesce line before verdict line,
  // a fact fixed before this process reads a byte, so no scheduling luck can alter it. That is the
  // right instrument, AND G9 TWENTY LINES BELOW ALREADY IS IT. I had written a second copy of a cell
  // this suite already had, which would have been two names for one measurement and one more thing
  // to keep in step. So the honest fix is a deletion: G8 and G9 carry the claim, on the durable
  // evidence, and they always did.
  //
  // The sampled reading is kept as REPORTED CONTEXT below. When this process wins the race it is a
  // genuinely stronger statement (the overlap ended while the daemon was still undecided); when it
  // loses it says nothing at all. A cell whose truth depends on which process the scheduler favoured
  // grades nothing, so it asserts nothing and is printed for whoever reads a future failure here.
  console.log(`    · sampled-undecided reading: ${overlapEndedUndecided} (context only: races the daemon's own output; G8/G9 carry this claim on the transcript)`);
  check("G7f and serving never resumed during the arbitration, no re-arm without proof",
    !overlapReturned, { overlapReturned });
  // REQUIRES A READING. `peakPulls === undefined` means the sampler could not get an answer off the
  // broker, and scoring that as a pass would be the unknown-is-a-negative rule this whole suite
  // exists to refuse - applied to the suite instead of to the daemon. The daemon is not allowed to
  // treat "I could not ask" as "nothing is there", and neither is its test. A genuinely unobtainable
  // reading should fail this cell loudly and be investigated, not absorbed.
  check("G7g and once it is over, the fan-out durable carries one daemon's pulls again",
    peakPulls !== undefined && servingBefore !== undefined && peakPulls.fanout <= servingBefore.fanout,
    { peakPulls, baseline: servingBefore });
  // Said in the loser's own words too: it must announce going quiet, and it must do so BEFORE it
  // announces losing the shard. An implementation that quiesced only inside shutdown would exit
  // just as cleanly and still have served through the whole arbitration.
  const quiesceAt = incumbent.stderr.indexOf("stopped serving shard");
  check("G8 the loser announced that it stopped serving", quiesceAt >= 0, tail(incumbent));
  // WAIT FOR THE SECOND LINE INSTEAD OF SAMPLING FOR IT. Since #1834 the quiesce fires on the
  // lease-watch event rather than at the next renew tick, so the gap between going quiet and
  // concluding the shard is gone is wide enough that an instant read lands inside it and reports
  // lostAt: -1 against a daemon that goes on to say it perfectly well a moment later. The ORDER is
  // this cell's claim; when the second line arrives is not. That the quiesce happened while the
  // daemon was still running, rather than on its way out, is G7d's claim and is graded there.
  const lostBy = Date.now() + 45_000;
  let lostAt = incumbent.stderr.search(CONCLUDED_LOST);
  while (lostAt < 0 && Date.now() < lostBy) {
    await wait(200);
    lostAt = incumbent.stderr.search(CONCLUDED_LOST);
  }
  check("G9 and it stopped serving BEFORE it concluded it had lost the shard, not as part of exiting",
    quiesceAt >= 0 && lostAt >= 0 && quiesceAt < lostAt, { quiesceAt, lostAt });
  const loserGone = await untilExit(incumbent, 45_000);
  check("G10 the loser then exits so the holder is single", loserGone, tail(incumbent));
  // And the winner is unharmed by any of it: still holding, still serving, still answering.
  await wait(4000);
  const afterArb = await readLease(spaceG, credsPathG);
  check("G11 the winner still holds a live, ready lease afterwards",
    afterArb?.info.ready === true && afterArb?.info.holder === replacementLease?.info.holder, { afterArb, replacementLease });
  const boundAfter = await obsG.controlSubs(accountG.account.pub);
  check("G12 and exactly one connection serves ctl.delivery afterwards, the winner's, alone",
    boundAfter === 1, boundAfter);
  await obsG.close();
  signalGroup(replacement, "SIGKILL");
  await untilExit(replacement, 5000);

  // ── H. QUIESCING MUST BE RECOVERABLE, or it is just a slower outage ─────────────────────────────
  //
  // THE ANTI-BAND-AID CELL, and the refusing case for cell G's accepting branch. Going quiet on a
  // failed renew is only a repair if the daemon comes BACK when the question is answered in its
  // favour. A daemon that quiesced and stayed quiet would pass every cell in G, it holds no
  // bindings, it splits no durable, while delivering nothing, which is #1318's outage with better
  // manners. So: make the renew fail with NOBODY else in the race, and require the daemon to go
  // quiet, re-acquire, and SERVE AGAIN, under its own power and with no second process involved.
  console.log("\nH. a daemon that went quiet on a failed renew comes back when it re-proves ownership");
  await deleteLease(spaceH, credsPathH);
  const solo = spawnDaemon(spaceH, credsPathH);
  const soloUp = await untilUp(solo);
  check("H1 the solo daemon comes up and holds the shard", soloUp, tail(solo));
  if (!soloUp) throw new Error("the recovery cell needs a daemon that was running; it never came up");
  const soloBefore = await pendingPulls(spaceH, credsPathH);
  check("H2 it is serving: both durables have parked pulls", 
    soloBefore !== undefined && soloBefore.fanout > 0 && soloBefore.reader > 0, soloBefore);

  // Delete the row out from under it and leave the slot EMPTY. This is the measured incident's own
  // shape, `wrong last sequence: 0`, a key that expired with nobody else holding it, reproduced
  // without starving anything. The next renew fails, the daemon quiesces, re-reads, finds the key
  // gone, and its atomic create is uncontested.
  await deleteLease(spaceH, credsPathH);
  const resumedBy = Date.now() + 45_000;
  let resumed = false;
  while (Date.now() < resumedBy && !solo.exited) {
    if (/serving shard \d+ again/.test(solo.stderr)) { resumed = true; break; }
    await wait(500);
  }
  check("H3 the daemon did NOT exit when its lease vanished with no rival, the #1318 case", !solo.exited, tail(solo));
  check("H4 it announced going quiet while it checked", solo.stderr.includes("stopped serving shard"), tail(solo));
  check("H5 and it announced serving again, under its own power", resumed, tail(solo));
  check("H6 the re-arm is attributed to the evidence that permitted it, not merely to time passing",
    // `again[,]? ` rather than `again `: the separator after the phrase is punctuation that a style
    // pass can legitimately change, and `.*` does not cross it. When the em dash here became a comma
    // this regex stopped matching while the cell kept passing for an unrelated reason, so the
    // attribution it exists to grade was no longer being checked at all.
    /serving shard \d+ again[,]? .*(won the atomic create|still its own|renewed its lease)/.test(solo.stderr), tail(solo));
  // PROVEN ON THE BROKER, not from the daemon's log: it holds the lease again and is consuming again.
  const soloLease = await readLease(spaceH, credsPathH);
  check("H7 it holds a live, ready lease again", soloLease?.info.ready === true, soloLease);
  const soloAfter = await pendingPulls(spaceH, credsPathH);
  check("H8 and both durables have parked pulls again, it is genuinely serving, not merely alive",
    soloAfter !== undefined && soloAfter.fanout > 0 && soloAfter.reader > 0, { soloAfter, soloBefore });
  const obsH = await openObserver(spaceH);
  const boundAgain = await obsH.controlSubs(accountH.account.pub);
  await obsH.close();
  check("H9 and its ctl.delivery service subscription is bound again",
    boundAgain === 1, boundAgain);
  signalGroup(solo, "SIGKILL");
  await untilExit(solo, 5000);

  // ── R. THE SURVIVABLE RENEW FAILURE: the daemon must recognise its OWN row ──────────────────────
  //
  // The `held` reading is the one that says "your renew failed and the shard is STILL YOURS", the
  // only survivable verdict in the whole re-read. Cells F and G stage a real takeover (`taken`) and
  // cell H deletes the row (`gone`), so nothing above drives the re-read to `held`, and a comparison
  // that could never return it would pass every one of them. That is exactly the hole this cell
  // fills: it was a live defect (the row carries the principal dot-form `local.U…` while the
  // comparison used the bare nkey `U…`), and its symptom is this suite's own subject, the daemon
  // read its own row, failed to recognise itself, exited naming ITSELF as the thief, and left the
  // shard with a not-ready row and no process.
  //
  // THE STIMULUS MOVES THE REVISION WHILE KEEPING THE HOLDER BYTE-IDENTICAL: the row's own bytes are
  // read and written straight back. That is precisely the "renew whose write landed but whose reply
  // was lost" case, the daemon's cached revision goes stale, its next CAS is refused, and it must
  // re-read. One daemon, no rival anywhere in the space, so a takeover verdict cannot be true.
  console.log("\nR. a renew fails while the row is still ours (the survivable case)");
  await deleteLease(spaceH, credsPathH); // H's killed daemon left a row behind; clear the slot
  const own = spawnDaemon(spaceH, credsPathH);
  const ownUp = await untilUp(own);
  check("R1 the daemon comes up and holds the shard", ownUp, tail(own));
  if (!ownUp) throw new Error("the own-row cell needs a daemon that was running; it never came up");
  const beforeBump = await readLease(spaceH, credsPathH);
  // Write the row's OWN BYTES back, so only the sequence moves. Done on a connection of the suite's
  // own, the way deleteLease stages cell F's handover.
  const bumpCreds = readFileSync(credsPathH, "utf8");
  const bumpNc = await connect({
    servers: SERVERS, ...standaloneConnectOpts({ creds: bumpCreds, tls: false }),
    inboxPrefix: `_INBOX_${idFromCreds(bumpCreds)}`, maxReconnectAttempts: 0,
  });
  let afterBump: { info: DeliveryLeaseInfo; revision: number } | undefined;
  try {
    const kv = await openDeliveryRegistry(bumpNc, spaceH);
    const e = await kv.get(leaseKey(0));
    if (!e) throw new Error("the own-row cell needs the daemon's lease row; it was not there");
    await kv.put(leaseKey(0), e.value); // same bytes, new revision
    afterBump = await readLease(spaceH, credsPathH);
  } finally { try { await bumpNc.drain(); } catch { /* already gone */ } }
  check("R2 the revision moved", afterBump !== undefined && beforeBump !== undefined
    && afterBump.revision > beforeBump.revision, { before: beforeBump?.revision, after: afterBump?.revision });
  // THE PRECONDITION THAT MAKES THE REST MEAN ANYTHING. If the holder bytes had changed, a `taken`
  // verdict would be CORRECT and R5 would be grading the wrong thing.
  check("R3 and the holder is byte-identical, the row is STILL this daemon's",
    afterBump !== undefined && beforeBump !== undefined && afterBump.info.holder === beforeBump.info.holder,
    { before: beforeBump?.info.holder, after: afterBump?.info.holder });
  // Give the renew ticker time to fail its CAS, re-read, and act on what it read.
  let ownResumed = false;
  for (let i = 0; i < 60; i++) {
    if (/serving shard \d+ again/.test(own.stderr)) { ownResumed = true; break; }
    if (own.exited) break;
    await wait(500);
  }
  check("R4 it must NOT claim another daemon took the shard", !/is held by/.test(own.stderr), tail(own));
  check("R5 and it must still be ALIVE", !own.exited, tail(own));
  check("R6 and it must have RESUMED serving, attributed to the row still being its own",
    ownResumed && /serving shard \d+ again[,]? .*still its own/.test(own.stderr), tail(own));
  // PROVEN ON THE BROKER. The daemon's log says it resumed; the durables say whether it did.
  const ownPulls = await pendingPulls(spaceH, credsPathH);
  check("R7 and both durables have parked pulls, genuinely serving, not merely alive",
    ownPulls !== undefined && ownPulls.fanout > 0 && ownPulls.reader > 0, ownPulls);
  // THE REFUSING HALF, and the reason the ownership test is not just a principal comparison. Cells
  // F and G already run two daemons from ONE creds file, because that is what the product does: the
  // daemon's cred is a file on disk that every restart re-reads, so a replacement authenticates as
  // the same nkey and writes the SAME `holder`. A test on the principal alone would therefore let a
  // displaced daemon read its SUCCESSOR's row as its own. Staged here directly: the row is replaced
  // with one carrying this daemon's exact holder string but another run's incarnation, which is
  // byte-for-byte what a successor writes.
  signalGroup(own, "SIGKILL");   // the R1-R7 daemon is done; its successor gets the shard alone
  await untilExit(own, 5000);
  await deleteLease(spaceH, credsPathH);
  const succCreds = readFileSync(credsPathH, "utf8");
  const succNc = await connect({
    servers: SERVERS, ...standaloneConnectOpts({ creds: succCreds, tls: false }),
    inboxPrefix: `_INBOX_${idFromCreds(succCreds)}`, maxReconnectAttempts: 0,
  });
  const own2 = spawnDaemon(spaceH, credsPathH);
  const own2Up = await untilUp(own2);
  check("R8 a daemon is up and holding the shard again", own2Up, tail(own2));
  try {
    const kv = await openDeliveryRegistry(succNc, spaceH);
    const e = await kv.get(leaseKey(0));
    if (!e) throw new Error("the successor cell needs the daemon's lease row; it was not there");
    const mine = e.json<DeliveryLeaseInfo>();
    // Same holder, different run, exactly a restarted daemon's row.
    await kv.put(leaseKey(0), new TextEncoder().encode(JSON.stringify({ ...mine, incarnation: randomUUID() })));
  } finally { try { await succNc.drain(); } catch { /* already gone */ } }
  let succDecided = false;
  for (let i = 0; i < 60; i++) {
    if (/is held by/.test(own2.stderr) || own2.exited) { succDecided = true; break; }
    await wait(500);
  }
  check("R9 a row with OUR holder but another run's incarnation is NOT adopted as our own",
    succDecided, tail(own2));
  signalGroup(own2, "SIGKILL");
  await untilExit(own2, 5000);

  // ── W. AN ORDINARY STOP DURING START-UP MUST NOT STRAND THE SHARD ────────────────────
  //
  // Every other cell stops a daemon with SIGKILL, which is honest for a crash and says nothing about
  // the ordinary case: an operator stops the daemon and starts another. That case reaches this
  // issue's outage with no starvation and no broker fault at all.
  //
  // The daemon CAS-creates its lease row early in start-up, then binds Plane-3, flips the row ready,
  // and starts the membership feed and the timer writer - and its signal handlers used to be
  // registered only after ALL of that. In the window between the create and that registration,
  // SIGTERM takes Node's DEFAULT action: immediate death, no release, the row claiming the shard for
  // the rest of the 30s bucket TTL with no process behind it. The next daemon is refused outright.
  //
  // THE STIMULUS HAS TO HIT THAT WINDOW, AND POLLING CANNOT. An earlier version of this cell polled
  // the row with `readLease` and signalled on the readiness edge, and it passed against the unfixed
  // daemon, i.e. it graded nothing. Instrumenting it said why, and the number is the whole point:
  // `readLease` opens a fresh NATS connection per call, so a "1ms" loop actually polls every 32ms,
  // and the FIRST sighting of the row was already `ready:true` - the window had opened and closed
  // between two polls. So this cell does not poll. It holds a KV WATCH open before the daemon starts
  // and signals on the PUSHED create, which is the earliest instant the row exists anywhere.
  console.log("\nW. an ordinary stop in the start-up window");
  await deleteLease(spaceH, credsPathH);
  const wCreds = readFileSync(credsPathH, "utf8");
  const wNc = await connect({
    servers: SERVERS,
    ...standaloneConnectOpts({ creds: wCreds, tls: false }),
    inboxPrefix: `_INBOX_${idFromCreds(wCreds)}`,
    maxReconnectAttempts: 0,
  });
  let edge: Daemon | undefined;
  let edgeSignalled = false;
  let edgeReadyAtSignal: boolean | undefined;
  let edgePolls = 0;
  try {
    // ONE connection, reused. A KV watch would be the natural way to take the pushed create, but the
    // daemon's cred is granted kv.get and NOT consumer-create, and so is the space provisioner's -
    // both were tried and both were refused by the broker with a Permissions Violation on
    // $JS.API.CONSUMER.CREATE. So this polls, but it polls down the SAME connection: the earlier
    // version called `readLease`, which dials a fresh NATS connection per call, and that is the
    // 32ms-per-poll figure that made it miss the window entirely.
    const wKv = await openDeliveryRegistry(wNc, spaceH);
    edge = spawnDaemon(spaceH, credsPathH);
    for (let i = 0; i < 300_000; i++) {
      if (edge.exited) break;
      const e = await wKv.get(leaseKey(0));
      edgePolls++;
      if (e && e.operation !== "DEL" && e.operation !== "PURGE") {
        // THE WINDOW, caught at its opening edge: the row exists, so the CAS-create has returned.
        edgeReadyAtSignal = e.json<DeliveryLeaseInfo>().ready === true;
        signalGroup(edge, "SIGTERM");
        edgeSignalled = true;
        break;
      }
    }
  } finally {
    try { await wNc.drain(); } catch { /* already gone */ }
  }
  check("W1 the lease row was created, so the signal landed inside the start-up window", edgeSignalled, tail(edge!));
  // WHICH edge was caught, recorded rather than assumed. The claim above is about the window that
  // opens at the CREATE; if the push that won the race were already `ready:true` this cell would be
  // testing the later, easier instant, and the reader deserves to see which one it was.
  check("W2 and it was caught at the create, before the row was ever marked ready", edgeReadyAtSignal === false, edgeReadyAtSignal);
  check("W3 and the daemon exited", await untilExit(edge!, 15_000), tail(edge!));
  // THE CLAIM, off the BROKER rather than the daemon's log: an ordinary stop gives the shard back.
  const edgeRow = await readLease(spaceH, credsPathH);
  check("W4 the lease row is GONE, not stranded for the bucket TTL", edgeRow === undefined, edgeRow);
  // THE CONSEQUENCE an operator actually meets, through the REAL acquire path of a REAL daemon.
  const afterEdge = spawnDaemon(spaceH, credsPathH);
  const afterEdgeUp = await untilUp(afterEdge);
  check("W5 a real replacement daemon comes up on that shard", afterEdgeUp, tail(afterEdge));
  check("W6 and it was never refused a live lease", !/a live lease already exists/.test(afterEdge.stderr), tail(afterEdge));
  const afterEdgeRow = await readLease(spaceH, credsPathH);
  check("W7 and it holds a live, ready lease of its own", afterEdgeRow?.info.ready === true, afterEdgeRow);
  signalGroup(afterEdge, "SIGKILL");
  await untilExit(afterEdge, 5000);

  // ── X. A START-UP FAILURE THE CALLER CATCHES MUST STILL GIVE THE SHARD BACK ──────────────
  //
  // A REVIEWER FINDING, and it disproved a claim this suite was already making. The W cells above
  // grade an ordinary SIGTERM in the start-up window, and the daemon's process-level guards
  // (`uncaughtException` / `unhandledRejection`) were supposed to cover the other door: a start-up
  // that FAILS after the shard is already ours. They do not, on the path that actually ships.
  // `runCli` awaits the command inside its OWN try/catch, so a rejection out of start-up is a
  // HANDLED error: the CLI prints one line, exits 1, and `unhandledRejection` never fires. The shard
  // stays claimed for the rest of the bucket TTL and the next `cotal up` is refused.
  //
  // THE STIMULUS IS A REAL BROKER-SIDE CONFLICT, not an injected throw: the fan-out durable is
  // re-created with an incompatible `ack_policy` before the daemon starts, so `startPlane3` rejects
  // against a live broker at a point PAST the lease acquire. That is the same technique the lease
  // suite's Q cells use, and it means this cell exercises a failure the product can actually meet
  // rather than one the test invented.
  console.log("\nX. a start-up failure the CLI catches, after the shard is already ours");
  await deleteLease(spaceH, credsPathH);
  const xCreds = readFileSync(credsPathH, "utf8");
  const xNc = await connect({
    servers: SERVERS,
    ...standaloneConnectOpts({ creds: xCreds, tls: false }),
    inboxPrefix: `_INBOX_${idFromCreds(xCreds)}`,
    maxReconnectAttempts: 0,
  });
  let xFanoutBroken = false;
  try {
    const xJsm = await jetstreamManager(xNc);
    await xJsm.consumers.delete(chatStream(spaceH), FANOUT_DURABLE).catch(() => {});
    await xJsm.consumers.add(chatStream(spaceH), {
      ...fanoutDurableConfig(spaceH), ack_policy: AckPolicy.None, durable_name: FANOUT_DURABLE,
    });
    xFanoutBroken = true;
  } catch { /* graded below */ } finally {
    try { await xNc.drain(); } catch { /* already gone */ }
  }
  check("X1 the fan-out durable was re-created incompatibly, so start-up WILL fail at the broker", xFanoutBroken);
  const xd = spawnDaemon(spaceH, credsPathH);
  const xExited = await untilExit(xd, 30_000);
  check("X2 the daemon exits rather than serving against a durable it could not bind", xExited, tail(xd));
  // THE FAULT STAYS A FAULT. A release that quietly turned a start-up failure into a clean stop
  // would trade this issue's outage for a silent one, so the exit code is graded, not just the exit.
  check("X3 and it exits NON-ZERO, so cleaning up the lease did not swallow the failure", xd.code !== 0, xd.code);
  // THE CLAIM, read off the BROKER rather than the daemon's log.
  const xRow = await readLease(spaceH, credsPathH);
  check("X4 the lease row is GONE, a caught start-up rejection still released the shard", xRow === undefined, xRow);
  // Repair the durable so the replacement has a broker it can actually bind against: the question
  // here is whether the SHARD was given back, not whether the conflict is permanent.
  const xFixNc = await connect({
    servers: SERVERS,
    ...standaloneConnectOpts({ creds: xCreds, tls: false }),
    inboxPrefix: `_INBOX_${idFromCreds(xCreds)}`,
    maxReconnectAttempts: 0,
  });
  try {
    const xJsm2 = await jetstreamManager(xFixNc);
    await xJsm2.consumers.delete(chatStream(spaceH), FANOUT_DURABLE).catch(() => {});
  } finally {
    try { await xFixNc.drain(); } catch { /* already gone */ }
  }
  // THE CONSEQUENCE an operator meets, through the REAL acquire path of a REAL daemon.
  const afterX = spawnDaemon(spaceH, credsPathH);
  const afterXUp = await untilUp(afterX);
  check("X5 a real replacement daemon comes up on that shard", afterXUp, tail(afterX));
  check("X6 and it was never refused a live lease", !/a live lease already exists/.test(afterX.stderr), tail(afterX));
  signalGroup(afterX, "SIGKILL");
  await untilExit(afterX, 5000);

  // ── V. A STOP THAT LANDS WHILE THE CONNECTION REDIALS MUST STILL GIVE THE SHARD BACK ─────────
  //
  // `cotal up` starts the manager right after the daemon, and the manager's boot renewal moves the
  // daemon's connection onto the renewed credential with a deliberate reconnect. nats.js holds a
  // redial until 2s after the previous dial, and the daemon dialled moments before, so for about a
  // second it has no connection. A request written then is never answered. A SIGTERM there sent its
  // release into that gap, and the 2s hard exit ended the process with the row still on the broker:
  // `cotal down` refused, and the next `up` waited out the TTL.
  //
  // THE STIMULUS IS THE SAME THROTTLE, made through the proxy instead of a renewal: cut the daemon's
  // sockets, let them redial, and cut them again. The second redial waits out nats.js's reconnect
  // wait, and the signal lands inside it. The daemon runs at the shipped broker-gone window, so the
  // redial wait it is given is the shipped one.
  console.log("\nV. an ordinary stop while the connection redials");
  await deleteLease(spaceH, credsPathH);
  const vProxy = startFreshConnectBlackholeProxy();
  const vd = spawnDaemon(spaceH, credsPathH, `nats://127.0.0.1:${await vProxy.listening}`, { COTAL_DELIVERY_BROKER_GONE_MS: "15000" });
  check("V1 the daemon is up through the proxy", await untilUp(vd), tail(vd));
  const vFirst = vProxy.established;
  vProxy.dropEstablished();
  for (let i = 0; i < 100 && vProxy.established === vFirst; i++) await wait(20);
  vProxy.dropEstablished();
  const vSecond = vProxy.established;
  await wait(150);
  const vHeld = vProxy.established === vSecond && !vd.exited;
  signalGroup(vd, "SIGTERM");
  check("V2 the signal landed while the daemon's redial was held", vSecond > vFirst && vHeld, { vFirst, vSecond, now: vProxy.established });
  check("V3 the daemon exited 0", await untilExit(vd, 15_000) && vd.code === 0, { code: vd.code, tail: tail(vd) });
  check("V4 it redialed before it exited", vProxy.established > vSecond, { vSecond, now: vProxy.established });
  // THE CLAIM, off the BROKER rather than the daemon's log.
  const vRow = await readLease(spaceH, credsPathH);
  check("V5 the lease row is GONE, released once the connection was back", vRow === undefined, vRow);
  const afterV = spawnDaemon(spaceH, credsPathH);
  check("V6 a real replacement daemon comes up on that shard, never refused a live lease",
    await untilUp(afterV) && !/a live lease already exists/.test(afterV.stderr), tail(afterV));
  signalGroup(afterV, "SIGKILL");
  await untilExit(afterV, 5000);
  vProxy.close();

  // ── B. BROKER GONE: the real thing still ends the daemon ────────────────────────────────────────
  console.log("\nB. the broker is actually killed");
  const coupled = spawnDaemon(spaceB, credsPathB);
  const coupledUp = await untilUp(coupled);
  check("B1 the daemon comes up and is serving against a live broker", coupledUp, tail(coupled));
  if (!coupledUp) throw new Error("the broker-gone cell needs a daemon that was running; it never came up");
  // ALIVE IMMEDIATELY BEFORE THE STIMULUS. Asserted here rather than inferred from B1, so "it exited
  // because the broker went away" can never be satisfied by "it was already dead".
  check("B2 the daemon is alive immediately before the broker is killed", !coupled.exited);
  srv.kill("SIGKILL");
  check("B3 the daemon EXITS on its own when the broker is gone (coupled to the broker)",
    await untilExit(coupled, 30_000), tail(coupled));
  // And for the RIGHT reason: an exit is not a verdict until it says why.
  check("B4 and the exit names the broker-gone reason rather than being any exit at all",
    coupled.stderr.includes("exiting (coupled to the broker)"), tail(coupled));
  check("B5 the exit code is non-zero", coupled.code !== 0, coupled.code);

  // 71 -> 80: cells R1-R9 (the survivable renew failure, which drives the re-read to `held`, and
  // the successor row that must NOT be adopted as our own).
  // 80 -> 87: cells W1-W7 (an ordinary stop inside the start-up window must give the shard back).
  // 87 -> 93: cells X1-X6 (a start-up failure the CALLER catches must give the shard back too).
  // V1-V6: a stop while the connection redials must give the shard back too.
  // ── P. THE SUITE'S OWN ENVIRONMENT DISCRIMINATOR ────────────────────────────────────────────────
  // Graded because it SHIPPED BROKEN: the condition was evaluated after the catch had incremented
  // the failure counter, so it was false on every path and the diagnostic beneath it could never
  // print. It failed in the worst possible place too - only when the environment is already broken,
  // which is exactly when the reader has least context and most needs the explanation.
  //
  // The four cells are the full truth table, because the defect was a TRUE case that could not
  // occur rather than a wrong answer to any single input.
  console.log("\nP. the suite's own provisioning-refusal discriminator");
  check("P1 a storage refusal BEFORE any cell is graded is an environment report",
    isProvisioningRefusal(0, "nats: insufficient storage resources available") === true);
  // THE CELL THAT WOULD HAVE CAUGHT THE SHIPPED BUG. Under the broken ordering the count was already
  // 1 by the time this was asked, so P1's case reported false and this one looked identical.
  check("P2 REFUSING CASE: the same message AFTER a cell has been graded is NOT environmental",
    isProvisioningRefusal(1, "nats: insufficient storage resources available") === false);
  check("P3 an unrelated failure during provisioning is not laundered as an environment problem",
    isProvisioningRefusal(0, "delivery: the lease row is GONE") === false);
  check("P4 and an unrelated failure mid-run is not either",
    isProvisioningRefusal(1, "delivery: the lease row is GONE") === false);
  // P5 grades the WIRING rather than the predicate: the value handed to the discriminator must be
  // the count as it stood when the throw happened, not after the handler's own increment. This is
  // the exact arithmetic that was wrong, expressed the way the catch block computes it.
  {
    let pass_ = 0, fail_ = 0;                       // nothing graded yet: a provisioning throw
    const gradedBeforeThrow_ = pass_ + fail_;
    fail_++;                                        // the catch's increment, as it really runs
    check("P5 the discriminator is asked with the count from BEFORE the catch's own increment",
      isProvisioningRefusal(gradedBeforeThrow_, "insufficient storage resources") === true &&
      isProvisioningRefusal(pass_ + fail_, "insufficient storage resources") === false,
      { gradedBeforeThrow: gradedBeforeThrow_, afterIncrement: pass_ + fail_ });
  }

  // 93 -> 98: P1-P5. The discriminator shipped unreachable and no cell noticed, because a branch
  // that only fires on a broken environment is never walked by a passing suite. It is a pure
  // function now precisely so it can be walked without one.
  // E8-E11 retain the prolonged-loss case after the bounded scheduling-burst control.
  const EXPECTED_CELLS = 107;
  check(`every cell ran (${EXPECTED_CELLS} before this sentinel)`, pass + fail === EXPECTED_CELLS, pass + fail);

  console.log(`\nDELIVERY-STARVATION SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed)`);
  if (fail) process.exitCode = 1;
} catch (e) {
  // CAPTURED BEFORE THE INCREMENT, and that ordering is the whole correctness of the guard below.
  // The first version tested `fail === 0` AFTER `fail++` had already run, so it was false on every
  // possible path and the diagnostic could never print - a guard that reads as careful and grades
  // nothing. Found by a reviewer; the control is that this boolean is computed while the counters
  // still describe the state the THROW happened in, not the state the handler created.
  // CAPTURED BEFORE THE INCREMENT, and that ordering is the whole correctness of the guard. The
  // first version tested the counters AFTER `fail++` had already run, so it could never be true.
  const gradedBeforeThrow = pass + fail;
  fail++;
  // A PROVISIONING REFUSAL IS AN ENVIRONMENT REPORT, NOT A VERDICT ON THE DAEMON. The refusal this
  // guard was built for was the artifact store's 4 GiB cap: JetStream reserved every space's whole cap
  // against the server's store the moment the space was provisioned, so six spaces demanded about 24.4
  // GiB before a cell ran and a small or busy filesystem refused the suite outright. It arrived as a
  // bare "insufficient storage resources available" with no cell and nothing naming the cause, and it
  // read exactly like a product failure: a CI mutation baseline was refused on it while the same
  // commit passed 94/0 locally, and the first hypothesis on both sides was that the daemon had
  // regressed. It had not.
  //
  // That reservation is GONE — the artifact store now carries `max_bytes: -1` — so this suite's
  // provisioning demand is 384 MiB of reservation rather than 24.4 GiB, and the refusal it names
  // should no longer be reachable on any plausible filesystem. The guard stays because the broker can
  // still refuse for a genuinely full store, and because "the environment refused before any cell
  // ran" is the one diagnosis a reader cannot make from a bare broker string.
  const why = (e as Error).message;
  // GATED ON THE PROVISIONING PHASE, not on the message alone. A reviewer pointed out that matching
  // the broker's storage string ANYWHERE would relabel a genuine product failure as an environment
  // one: the delivery path can refuse a write for storage reasons too, and sending a reviewer to
  // check their disk over a real defect is a worse outcome than the bare string this replaced.
  // `pass === 0` is the discriminator that costs nothing and cannot be wrong in the dangerous
  // direction: provisioning happens before the first cell runs, so if any cell has already been
  // graded the refusal is NOT the provisioning refusal, whatever it says.
  if (isProvisioningRefusal(gradedBeforeThrow, why)) {
    console.error(`  ✗ the BROKER refused to provision this suite's spaces: ${why}`);
    console.error(`     This is the test environment, not the daemon. This suite provisions SIX spaces (cells`);
    console.error(`     G and H alias earlier ones rather than adding more). Membership and artifact stores reserve`);
    console.error(`     NOTHING (max_bytes -1), so a refusal here means the store is genuinely out of room rather`);
    console.error(`     than promised away to empty per-space caps.`);
    console.error(`     The broker's JetStream directory is under TMPDIR, currently ${tmpdir()}.`);
    console.error(`     Point TMPDIR at a filesystem with room to spare (and NOT under the workstation root,`);
    console.error(`     which the daemon's own root walk would then pick up) and re-run before reading this`);
    console.error(`     as a defect.`);
  } else {
    console.error("  ✗ scenario threw:", why);
  }
  process.exitCode = 1;
} finally {
  stopDaemons();
  // Held sockets keep the event loop alive, so a suite that fails mid-cell would otherwise hang
  // until its CI timeout rather than reporting the red it already has.
  for (const p of proxies) { try { p.close(); } catch { /* gone */ } }
  try { srv.kill("SIGKILL"); } catch { /* gone */ }
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}
