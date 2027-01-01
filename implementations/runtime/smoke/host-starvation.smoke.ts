/**
 * A starved host reports ITSELF, and does not kill the run for it (#1508).
 *
 * THE INCIDENT. `run-45bc480e6b8d87988ce4e482d9c1c233` executed `sleep("4m")` and journalled
 * `#5 /sleep#0 failed (L4000)` at load1 118.26. The identical program with the identical sleep,
 * `run-22c6020359ef685feed66fd52ff74afb`, journalled `#5 /sleep#0 ok` at load1 9.08. Nothing in the
 * program changed. What changed was the host.
 *
 * THE MECHANISM, measured on this tree before the repair and re-measured by cell 0 below: a pause's
 * plane reads ride a NATS API request whose client-side deadline is a `setTimeout`. A process that
 * does not return to its event loop cannot run that timer either, so it fires late and rejects with
 * the client's bare `timeout`, with the broker healthy, having answered, the reply unread in the
 * socket. `perform.ts` flattens a thrown non-`EffectError` into `{ code: "L4000",
 * kind: "handler-fault" }`, and the run dies blaming the effect.
 *
 * WHAT THIS SUITE IS FOR, and the shape is deliberately a PAIR:
 *
 *   - the STARVED cell: the loop is genuinely blocked across the wait, and the sleep must COMPLETE.
 *   - the GENUINE cell: a real host fault under the same wait, which must still fail as `L4000`.
 *
 * Either one alone is satisfiable by a band-aid. A fix that swallows every timeout passes the first
 * and fails the second; a fix that changes nothing passes the second and fails the first.
 *
 * THE WITNESS IS NOT A NO-OP. a reviewer found a cell on another lane whose action early-returned
 * on a flag its own fixture set, so it would have gone green against a system that did nothing at
 * all. The witness here is the resolution of the `sleep` promise itself under a loop that was
 * measurably blocked: the cell fails if the sleep rejects, AND fails if the block it depends on did
 * not actually happen (cell 1a grades the starvation itself, against the same observer the
 * implementation reads). A sleep cannot resolve without the plane having been read.
 *
 * Run: pnpm smoke:runtime-host-starvation   (needs nats-server on PATH)
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  isReachable,
  createEndpointStreams,
  openRecordsBucket,
  timerWriterContext,
  timerWriterConsumerConfig,
  timerWriterDurable,
  armCheckpointTimer,
  readCheckpointSettle,
  readCheckpointStatus,
  eptReqStreamName,
  eptStreamName,
  eptSubject,
  recordsBucket,
  chatSubject,
  wfjStreamName,
  EpEnvelopeError,
  EP_UNANSWERED,
} from "@cotal-ai/core";
import { Cancelled, EffectError } from "@cotal-ai/lang";
import { JetStreamError } from "@nats-io/jetstream";
import { NoRespondersError, RequestError, TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { MeshHandler, EpfSettleWatcher } from "../src/index.js";
import { outlastOutages, throughOutages } from "@cotal-ai/core";
import { createRunPauseHost } from "../src/run-pause-host.js";
import { createRunScopeAuthority, RunScopeDenied } from "../src/run-scope-authority.js";
import { createRunWaitHost } from "../src/run-wait-host.js";
import { PauseTimers } from "../src/mesh-pause-timers.js";
import { StepDue, whenServed } from "../src/when-served.js";
import {
  classifyPauseFailure,
  isDeadlineShaped,
  wasStarved,
  loopLagObserver,
  servedDespiteStarvation,
  STARVED_ATTEMPTS,
  type LoopLagObserver,
  type LoopLagWindow,
} from "../src/host-starvation.js";
import * as starvation from "../src/host-starvation.js";
import { pickFreePort } from "./_free-port.js";
import { withDeadline, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

/**
 * `POLL_ATTEMPTS` READ OFF THE NAMESPACE, NOT IMPORTED BY NAME, and this is the difference between
 * a suite that can fail and a suite that cannot run.
 *
 * The bound on late replies is a constant this repair ADDED. A named import of it links at module
 * instantiation, so against a tree without the repair the whole file is a SyntaxError before its
 * first line executes: the run exits non-zero having reached ZERO assertions, which looks like a
 * detection and is a broken import. Measured on that tree: `SyntaxError: The requested module
 * '../src/host-starvation.js' does not provide an export named 'POLL_ATTEMPTS'`, 0 cells run.
 *
 * A namespace import always links, so every cell below executes on both trees and the reds come
 * from the assertions rather than from the loader. The fallback is a SANITY CEILING only: no cell
 * asserts the bound by its value alone, they assert the behaviour (it retried, it ended, under
 * which code), which is what separates the two implementations.
 */
const POLL_ATTEMPTS: number =
  typeof (starvation as { POLL_ATTEMPTS?: unknown }).POLL_ATTEMPTS === "number"
    ? (starvation as unknown as { POLL_ATTEMPTS: number }).POLL_ATTEMPTS
    : STARVED_ATTEMPTS;

const SPACE = "meshstarve";
const EP = "manager";
const IID = "s".repeat(26);
const EPOCH = 2;
const HOLDER = { id: "manager", lifecycleUid: "u_meshstarve" };
const CALLER = { owner: "local", actor: "wf_meshsuite", uid: "b".repeat(26) };

let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; } else { fail++; console.log("  ✗ FAIL:", n, extra ?? ""); } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Block the event loop for real: a synchronous spin, which is what a host under load does to this
 *  process from the outside. Nothing here is simulated: the timers genuinely cannot run. */
const starveLoop = (ms: number): void => {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* the starvation */ }
};

/**
 * Starve the loop ACROSS a window, in rounds, and the shape is the difference between a cell that
 * proves something and a cell that is merely lucky.
 *
 * A spin only produces a client-side timeout if a request was ALREADY IN FLIGHT when the spin
 * began, and the deadline it blocks is that request's own. MEASURED, twice: a single 11s spin, and
 * then rounds separated by a 20ms yield, both completed the sleep with ZERO starvations absorbed,
 * because in each gap the overdue poll timers fired, issued their requests, AND the local broker's
 * replies landed before the next spin. The cell was green with nothing starved. That is why the
 * witness in cell 1 exists.
 *
 * The repair is WHERE the spin runs. Node's loop is phases in order: timers, then poll (where a
 * socket reply is read), then check (`setImmediate`). Spinning from a `setImmediate` scheduled
 * before the yield puts the block in the CHECK phase of the same turn whose TIMERS phase issued the
 * poll requests, after they are on the wire, before their replies can be processed. The spin then
 * outlasts the client's 5s deadline with the request genuinely pending, which is the incident.
 */
const starveInCheckPhase = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(() => {
      starveLoop(ms);
      resolve();
    });
  });

const starveAcross = async (rounds: number, spinMs = 6_000): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    // One macrotask first, so the overdue timers this process owes get to run and issue their
    // reads; the check-phase spin then lands on top of those reads while they are unanswered.
    await new Promise((r) => setTimeout(r, 1));
    await starveInCheckPhase(spinMs);
  }
};

const PORT = await pickFreePort();
const sd = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}meshstarve-`));
const broker = spawn("nats-server", ["-js", "-sd", sd, "-p", String(PORT), "-a", "127.0.0.1"], { stdio: "ignore" });
teardownOnSignal(broker, sd);
const done = () => {
  try { broker.kill("SIGKILL"); } catch { /* already gone */ }
  rmSync(sd, { recursive: true, force: true });
};
process.on("exit", done);

let up = false;
for (let i = 0; i < 60 && !up; i += 1) { up = await isReachable(`nats://127.0.0.1:${PORT}`); if (!up) await wait(100); }
if (!up) throw new Error(`nats-server did not come up on ${PORT}`);

const nc = await connect({ servers: `nats://127.0.0.1:${PORT}` });
const js = jetstream(nc);
const jsm = await jetstreamManager(nc);
await createEndpointStreams(jsm, new Kvm(nc), SPACE);
const kv = await openRecordsBucket(nc, SPACE);

// The mediated timer writer as its own loop, exactly as the other mesh suites drive it: the handler
// publishes `.schedule` REQUESTS and arms nothing itself, so a suite that never arms is a suite
// where no deadline ever passes.
await jsm.consumers.add(eptReqStreamName(SPACE), timerWriterConsumerConfig(SPACE, { ackWaitMs: 5_000 }));
const writerC = await js.consumers.get(eptReqStreamName(SPACE), timerWriterDurable(SPACE));
const wctx = await timerWriterContext(nc, SPACE);
const armPending = async (expect: number): Promise<number> => {
  let armed = 0;
  for await (const m of await writerC.fetch({ max_messages: expect, expires: 1_000 })) {
    const r = await armCheckpointTimer(wctx, { subject: m.subject, headers: m.headers, data: m.data });
    if (r.armed) armed += 1;
    m.ack();
  }
  return armed;
};

const ctxOf = (requestId: string) => ({
  requestId,
  attempt: 0,
  signal: { cancelled: false, reason: undefined as string | undefined, onCancel: () => { /* never */ } },
}) as never;

const handlerWith = (lag?: LoopLagObserver, clock: () => number = () => Date.now(), onStarved?: (note: string) => void) =>
  new MeshHandler(
    nc, kv, js, jsm,
    { space: SPACE, endpoint: EP, runId: "r-starve", caller: CALLER, instanceId: IID, epoch: EPOCH, holder: HOLDER, defaultCheckpointTimeout: "1h" },
    new EpfSettleWatcher(jsm, SPACE, 1_000),
    clock,
    undefined,
    lag,
    onStarved,
  );

// ── 0) the mechanism, stated as a measurement rather than as a claim ──────────────────────────
//
// Not decoration: every cell below is about a distinction that only exists if the client's deadline
// really does elapse on a blocked loop while the broker is healthy. If this ever stops reproducing,
// the rest of the suite is grading a defect that is no longer there, and it should say so here.
{
  const ref = { endpoint: EP, token: "c3RhcnZlX21lY2hhbmlzbV8wMDAwMQ" };
  const t0 = Date.now();
  const healthy = await readCheckpointSettle(jsm, SPACE, ref).then(() => "served", (e: Error) => `${e.name}: ${e.message}`);
  c("a plane read on a HEALTHY loop is served promptly", healthy === "served" && Date.now() - t0 < 3_000, `${healthy} in ${Date.now() - t0}ms`);

  const inFlight = readCheckpointSettle(jsm, SPACE, ref).then(() => "served", (e: Error) => e);
  starveLoop(9_000);
  const starved = await inFlight;
  c("the SAME read, with only this process's loop blocked, rejects with the client's bare deadline",
    starved instanceof Error && starved.name === "TimeoutError" && starved.message === "timeout",
    starved instanceof Error ? `${starved.name}: ${starved.message}` : starved);
  const after = await readCheckpointSettle(jsm, SPACE, ref).then(() => "healthy", (e: Error) => `broken: ${e.message}`);
  c("and the broker was healthy on the other side of it: nothing about the plane failed", after === "healthy", after);
  console.log("• 0: the mechanism reproduces: a blocked loop, not a broken plane");
}

// ── 1) THE DEFECT CELL: a sleep whose deadline passes while the loop is blocked COMPLETES ────
//
// The pre-fix control for this cell is the whole point (see mutations/host-starvation.json, and the
// PRE-FIX measurement recorded in the PR): against the tree before the repair this cell is RED,
// because the starved read's `timeout` escapes `settle` and the effect rejects.
{
  console.log("• 1: a starved sleep completes late rather than failing");
  const TOKEN = "c3RhcnZlX3NsZWVwX3Rva2VuXzAwMDE";
  // THE WITNESS, and it is the whole difference between this cell and a vacuous one. "The sleep
  // completed" is ALSO true of a sleep that was never starved, so a cell asserting only that would
  // go green on a run where the loop was never blocked, and green against a tree with no repair in
  // it at all. An absorbed starvation is a thing that HAPPENED, so the cell requires the evidence
  // of it: a notice the wrapper emits only on the path that re-enters a starved operation. The
  // pre-fix tree cannot produce that notice, because the code that emits it is the code being
  // removed.
  const absorbed: string[] = [];
  const handler = handlerWith(undefined, undefined, (note) => absorbed.push(note));
  const sleeping = handler.sleep({ duration: "3s" }, ctxOf(TOKEN)).then(() => "ok" as const, (e: Error) => e);
  await wait(400);
  const st = await readCheckpointStatus(kv, { endpoint: EP, token: TOKEN });
  c("the pause is durable before the starvation begins", st?.value.state === "waiting", st?.value.state);
  const armed = await armPending(4);
  c("and its timer is really armed on the broker, so the deadline will pass for real", armed === 1, armed);

  // THE STARVATION, straddling the deadline: the sleep's own 3s expires inside it, and the plane
  // reads that would have observed it cannot run. Four rounds, for the reason `starveAcross`
  // documents: one spin catches only a read that was already in flight, which is a race.
  await starveAcross(4);

  const out = await withDeadline(sleeping, 60_000, "the starved sleep");
  c("the sleep COMPLETES: a lower-bound wait that was late is not a failed wait",
    out === "ok", out instanceof Error ? `${(out as EffectError).code ?? out.name}: ${out.message}` : out);
  c("and it did NOT fail as L4000, which is the misattribution #1508 is about",
    !(out instanceof EffectError && out.code === "L4000"), out instanceof Error ? out.message : "(completed)");
  const settle = await readCheckpointSettle(jsm, SPACE, { endpoint: EP, token: TOKEN });
  c("the pause really did settle on the plane: the sleep read a fact, it did not skip the wait",
    settle?.settle === "expired", settle?.settle);
  // THE WITNESS. Asserted AFTER the completion cells, so a failure here reads as "it completed but
  // nothing was absorbed" rather than masking the completion result.
  c("and a starvation was actually ABSORBED on the way: the completion is the repair's, not luck",
    absorbed.length > 0, `${absorbed.length} notices`);
  c("the notice names the measurement rather than asserting the conclusion",
    absorbed.some((n) => /event-loop lag \d+ms of a \d+ms window, \d+ of \d+ scheduled ticks/.test(n)),
    absorbed[0]?.slice(0, 200) ?? "(none)");
}

// ── 1a) the starvation the cell above depends on was REAL, measured by the same observer ─────
//
// Without this, cell 1 would go green on a host that was never blocked at all, the exact vacuity
// class reported on #1517. It reads the observer the implementation reads.
{
  const lag = loopLagObserver(50);
  const initialTimer = (lag as unknown as { timer?: NodeJS.Timeout }).timer;
  c("the observer arms an unrefed tick timer on Node",
    initialTimer !== undefined && initialTimer.hasRef() === false);
  const mark = lag.mark();
  starveLoop(2_000);
  await wait(60);
  const rescheduledTimer = (lag as unknown as { timer?: NodeJS.Timeout }).timer;
  c("and each rescheduled tick timer stays unrefed",
    rescheduledTimer !== undefined && rescheduledTimer !== initialTimer && rescheduledTimer.hasRef() === false);
  const w = lag.since(mark);
  lag.stop();
  c("stopping the observer clears its armed tick timer",
    (lag as unknown as { timer?: NodeJS.Timeout }).timer === undefined);
  c("a synchronous block is visible to the observer as lag across the window", w.lagMs >= 1_000, JSON.stringify(w));
  c("and as ticks the window should have contained and did not", w.ticksObserved * 2 < w.ticksExpected, JSON.stringify(w));
  c("so the same evidence the handler acts on says this process was not scheduled", wasStarved(w), JSON.stringify(w));

  const realSetTimeout = globalThis.setTimeout;
  const armedTimers: NodeJS.Timeout[] = [];
  let unrefMissingErr: unknown;
  try {
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const t = realSetTimeout(fn, ms, ...args);
      armedTimers.push(t);
      Object.defineProperty(t, "unref", { value: undefined, configurable: true });
      return t;
    }) as typeof setTimeout;
    try {
      loopLagObserver(50).stop();
    } catch (e) {
      unrefMissingErr = e;
    }
  } finally {
    globalThis.setTimeout = realSetTimeout;
    for (const t of armedTimers) clearTimeout(t);
  }
  c("a timer without unref throws TypeError instead of silently leaving a refed tick armed",
    unrefMissingErr instanceof TypeError, unrefMissingErr);
}

// ── 1b) the OTHER half of the pause: a starved ARM is absorbed too ───────────────────────────
//
// A pause has two plane operations, and cell 1 only reaches one of them. The mint happens before
// any waiting, so a host already loaded when the step BEGINS starves the arm rather than the
// settle, and that is the ordinary case for the incident in #1508: the wave program's host was
// already at load1 118 when the sleep started. MP12 found this gap by surviving: the arm's
// wrapper could be removed with every other cell still green.
//
// The starvation is driven the same way as cell 1 and the witness is the same: the arm's notice
// names the arming, which no other operation emits.
{
  console.log("• 1b: a sleep whose MINT is starved is absorbed too");
  const TOKEN = "c3RhcnZlX2FybV90b2tlbl8wMDFi";
  const absorbed: string[] = [];
  const handler = handlerWith(undefined, undefined, (note) => absorbed.push(note));
  // THE DURATION OUTLIVES THE BLOCK, and that is a real constraint rather than a convenience. The
  // deadline is computed before the mint, so a sleep whose whole duration elapses while the mint is
  // still starved is a DIFFERENT condition: the plane refuses a deadline already in the past
  // (`failed-precondition`), which is not deadline-shaped and correctly stays a fault. Measured on
  // the way to this line: a 3s sleep under an 18s block failed exactly that way. This cell grades
  // the arm's starvation, so it keeps the deadline live across it.
  const sleeping = handler.sleep({ duration: "25s" }, ctxOf(TOKEN)).then(() => "ok" as const, (e: Error) => e);
  // NO settle time first: the block begins while the mint's own writes are in flight, which is what
  // makes this the arm's starvation rather than a second copy of cell 1.
  await starveAcross(2);
  await armPending(4);
  const out = await withDeadline(sleeping, 60_000, "the arm-starved sleep");
  c("the sleep completes despite its MINT being starved",
    out === "ok", out instanceof Error ? `${(out as EffectError).code ?? out.name}: ${out.message}` : out);
  c("and an arming starvation was absorbed by name, not just a waiting one",
    absorbed.some((n) => n.includes("arming the pause")), absorbed.map((n) => n.slice(0, 40)).join(" | ") || "(none)");
}

// ── 1c) #1619: a LATE PLANE REPLY on a healthy loop is one poll, not the step's failure ───────
//
// THE SECOND INCIDENT, and the one this block exists for. #1508 above is a host that stopped
// running; this is a host that is running fine while ONE plane read's reply arrives after its own
// 5s client deadline. The two produce the identical `TimeoutError: timeout`, which is why they
// share a classifier, and the old one answered `fault` for this half: it required starvation, so a
// deadline on a HEALTHY loop went straight out as the effect's failure and `perform.ts` recorded
// `L4000 handler-fault "timeout"`.
//
// WHY IT SHOWED UP ON LONG STEPS. A parked step polls the plane about once a second for its whole
// duration, so the number of chances to draw one late reply grows with how long it waits. Measured
// on the reporting run: the two asks under 4.5 minutes settled `ok` and the two over 7.5 minutes
// died with this record, with 11+ minutes of their deadline unspent.
//
// THE INJECTION IS ONE REPLY, and everything about that is deliberate. The broker below is real and
// healthy, the pause is durable, its timer is really armed, and exactly one `getMessage` is made to
// answer late — and only AFTER the pause is armed, so this grades the settle poll and is not a
// second copy of cell 1b's arming. A fix that changed nothing leaves the sleep rejecting.
{
  console.log("• 1c: a sleep whose settle poll draws one late reply completes rather than failing");
  const TOKEN = "cG9sbF9sYXRlX3JlcGx5X3Rva2VuMDE";

  // One late reply, armed by the block rather than from the first call: `armed` is what makes this
  // the POLL's deadline and not the mint's.
  let injectArmed = false;
  let injectionsLeft = 1;
  let injected = 0;
  const latePlane = new Proxy(jsm, {
    get(target, prop, receiver) {
      if (prop !== "streams") return Reflect.get(target, prop, receiver);
      const streams = Reflect.get(target, prop, receiver) as typeof jsm.streams;
      return new Proxy(streams, {
        get(s, p, r) {
          if (p !== "getMessage") return Reflect.get(s, p, r);
          return (...args: unknown[]) => {
            if (injectArmed && injectionsLeft > 0) {
              injectionsLeft -= 1;
              injected += 1;
              // The nats client's own deadline, by CLASS and not by message: the same value the
              // socket produces when a reply is late, carrying no JetStream code at all.
              return Promise.reject(new TimeoutError());
            }
            return (Reflect.get(s, p, r) as (...a: unknown[]) => unknown).apply(s, args);
          };
        },
      });
    },
  }) as typeof jsm;

  const absorbed: string[] = [];
  const handler = new MeshHandler(
    nc, kv, js, latePlane,
    { space: SPACE, endpoint: EP, runId: "r-starve", caller: CALLER, instanceId: IID, epoch: EPOCH, holder: HOLDER, defaultCheckpointTimeout: "1h" },
    new EpfSettleWatcher(latePlane, SPACE, 300),
    () => Date.now(),
    undefined,
    undefined,
    (note) => absorbed.push(note),
  );
  const sleeping = handler.sleep({ duration: "3s" }, ctxOf(TOKEN)).then(() => "ok" as const, (e: Error) => e);

  // The pause is durable and its timer is REALLY armed before anything is injected, so a completion
  // below is a settle fact this process read and not a wait that was skipped.
  let durable = false;
  for (let i = 0; i < 100 && !durable; i += 1) {
    durable = (await readCheckpointStatus(kv, { endpoint: EP, token: TOKEN }))?.value.state === "waiting";
    if (!durable) await wait(50);
  }
  c("the pause is durable before the late reply is injected", durable);
  const armed = await armPending(4);
  c("and its timer is really armed on the broker, so the deadline will pass for real", armed === 1, armed);

  injectArmed = true;
  await wait(1_200);
  injectArmed = false;
  c("one plane read really did answer late: the cell measured something", injected === 1, injected);

  const out = await withDeadline(sleeping, 60_000, "the sleep whose poll drew a late reply");
  c("the sleep COMPLETES: one late reply is a property of that request, not of the pause behind it",
    out === "ok", out instanceof Error ? `${(out as EffectError).code ?? out.name}: ${out.message}` : out);
  c("and it did NOT fail as L4000 carrying the client's bare `timeout`, which is the misattribution #1619 is about",
    !(out instanceof Error && out.name === "TimeoutError" && out.message === "timeout"),
    out instanceof Error ? `${out.name}: ${out.message}` : "(completed)");
  const settle = await readCheckpointSettle(jsm, SPACE, { endpoint: EP, token: TOKEN });
  c("the pause really did settle on the plane: the sleep read a fact, it did not skip the wait",
    settle?.settle === "expired", settle?.settle);
  // THE WITNESS, and it is a different sentence from cell 1's on purpose: this notice can only be
  // emitted on the branch that reads a deadline against a RUNNING loop, which the pre-fix tree
  // has no code for at all. Cell 1's notice would go on being emitted by a starved retry.
  c("and the late reply was absorbed by name: the notice says the host WAS scheduling, so the blame is the plane's",
    absorbed.some((n) => n.includes("WAS scheduling the run's process") && n.includes("the plane's reply was late")),
    absorbed.map((n) => n.slice(0, 60)).join(" | ") || "(none)");
}

// ── 1d) the classifier's new branch, with the refusals that bound it ──────────────────────────
//
// Cell 1c is the behaviour; these are the seam. A deadline shape is now THREE answers rather than
// two, and the two boundaries are what keep the new one from swallowing its neighbours: a
// non-deadline failure on a healthy loop is still a fault, and a deadline on a STARVED loop is
// still starvation and must not be re-diagnosed as a late plane.
{
  console.log("• 1d: a deadline on a running loop is a late reply, and the neighbours are unmoved");
  const timeoutError = new TimeoutError();
  const healthy: LoopLagWindow = { elapsedMs: 10_000, lagMs: 12, ticksExpected: 40, ticksObserved: 40, wallSkewMs: 0 };
  const starvedWindow: LoopLagWindow = { elapsedMs: 10_000, lagMs: 9_000, ticksExpected: 40, ticksObserved: 3, wallSkewMs: 0 };

  c("a client deadline on a loop that was RUNNING is one late reply, not a broken plane",
    classifyPauseFailure(timeoutError, healthy).condition === "transient",
    classifyPauseFailure(timeoutError, healthy).condition);
  c("a non-deadline failure on the same healthy loop is still a fault: lateness does not launder a refusal",
    classifyPauseFailure(new Error("stream not found"), healthy).condition === "fault",
    classifyPauseFailure(new Error("stream not found"), healthy).condition);
  c("and a deadline on a STARVED loop is still starvation, which names the host rather than the plane",
    classifyPauseFailure(timeoutError, starvedWindow).condition === "starved",
    classifyPauseFailure(timeoutError, starvedWindow).condition);
}

// ── 1e) a plane that NEVER answers fails, bounded, under its own code ─────────────────────────
//
// The other half of #1619's repair, and the same shape cell 4 gives starvation: re-reading a pause
// whose plane has genuinely stopped answering must END, not retry forever, and it must say which of
// the two conditions it measured. The loop here is healthy on every attempt, so the verdict is the
// plane's and the code is L4026 rather than L4025.
{
  console.log("• 1e: an unanswerable plane fails, bounded, under L4026");
  const healthyThroughout: LoopLagObserver = {
    mark: () => ({ at: 0, wallAt: 0, lagMs: 0, ticks: 0 }),
    since: () => ({ elapsedMs: 10_000, lagMs: 5, ticksExpected: 40, ticksObserved: 40, wallSkewMs: 0 }),
  };
  let attempts = 0;
  const out = await withDeadline(
    servedDespiteStarvation(
      () => { attempts += 1; return Promise.reject(new TimeoutError()); },
      healthyThroughout,
      "waiting on the pause t",
      () => { /* quiet in the transcript */ },
    ).then(() => "ok" as const, (e: unknown) => e),
    60_000,
    "the unanswerable plane",
  );
  c("it ends rather than re-reading forever", out !== undefined && out !== "ok");
  // THE BEHAVIOUR, not the constant: it RE-READ at all, and it stopped. A tree that treats a late
  // reply as a fault raises on the first attempt, which fails here on `attempts > 1` without
  // needing the bound's name to exist; the ceiling is the other half, that it ended.
  c("after a bounded number of reads, having re-read at all rather than raising on the first",
    attempts > 1 && attempts <= POLL_ATTEMPTS, `${attempts} attempts, ceiling ${POLL_ATTEMPTS}`);
  c("under L4026, which names the PLANE rather than the effect or the host",
    out instanceof EffectError && out.code === "L4026" && out.kind === "pause-unanswered",
    out instanceof EffectError ? `${out.code}/${out.kind}` : String(out));
  c("and it is NOT reported as starvation, which would send the operator to the wrong box",
    !(out instanceof EffectError && out.code === "L4025"),
    out instanceof EffectError ? out.code : String(out));
}

// ── 1f) the two bounds INTERLEAVED, which is the claim the spec makes and nothing measured ────
//
// The change-log row for #1619 says the call is bounded "so neither condition nor any interleaving
// of them retries forever". That is a claim about a sequence no other cell produces: 1e drives a
// plane that is always late and 4 drives a host that is always starved, and each fills one counter
// on its own.
//
// THE MUTATION THIS EXISTS FOR IS NAMED, because writing the obvious one first proved it was the
// wrong one. `unanswered = 0` on each starved attempt SURVIVES: `starved` is never reset either, so
// it still climbs to its own bound and the call still ends. Measured, not argued — MP18 was that
// mutation and went green. What actually hangs is reading the counts as "consecutive OF THIS KIND"
// and clearing the other on every condition change, which is the plausible misreading, and under an
// alternating sequence neither count ever reaches 6. So that is what MP18 mutates now, and the
// assertion below is TERMINATION, which is the only thing that separates the two implementations.
//
// The ceiling is asserted as a sanity bound rather than as the discriminating claim: no mutation
// makes it fail on its own, and a cell should not advertise a guard it does not provide.
{
  console.log("• 1f: alternating starvation and late replies still terminates");
  const STARVED_W: LoopLagWindow = { elapsedMs: 10_000, lagMs: 9_500, ticksExpected: 40, ticksObserved: 1, wallSkewMs: 0 };
  const RUNNING_W: LoopLagWindow = { elapsedMs: 10_000, lagMs: 5, ticksExpected: 40, ticksObserved: 40, wallSkewMs: 0 };
  let attempts = 0;
  // Starved, running, starved, running... the sequence a reset-on-change counter never escapes.
  const alternating: LoopLagObserver = {
    mark: () => ({ at: 0, wallAt: 0, lagMs: 0, ticks: 0 }),
    since: () => ((attempts - 1) % 2 === 0 ? STARVED_W : RUNNING_W),
  };
  const out = await withDeadline(
    servedDespiteStarvation(
      () => { attempts += 1; return Promise.reject(new TimeoutError()); },
      alternating,
      "waiting on the pause t",
      () => { /* quiet in the transcript */ },
    ).then(() => "ok" as const, (e: unknown) => e),
    60_000,
    "the alternating operation",
  );
  c("an alternating sequence ENDS rather than retrying forever, which one shared counter would not",
    out !== undefined && out !== "ok", String(out));
  c("within the two bounds combined, since neither count is ever reset",
    attempts > 0 && attempts <= STARVED_ATTEMPTS + POLL_ATTEMPTS, `${attempts} attempts, ceiling ${STARVED_ATTEMPTS + POLL_ATTEMPTS}`);
  c("failing under whichever condition filled its count first, by name",
    out instanceof EffectError && (out.code === "L4025" || out.code === "L4026"),
    out instanceof EffectError ? `${out.code}/${out.kind}` : String(out));
}

// ── 1g) a read that cannot reach the broker says nothing about the plane ──────────────────────
{
  console.log("• 1g: reads made while the broker is out of reach are not counted");
  const healthyThroughout: LoopLagObserver = {
    mark: () => ({ at: 0, wallAt: 0, lagMs: 0, ticks: 0 }),
    since: () => ({ elapsedMs: 10_000, lagMs: 5, ticksExpected: 40, ticksObserved: 40, wallSkewMs: 0 }),
  };
  /** Reads `late` times out, and answers after that. The broker is away for the first `away` of them. */
  const outage = async (away: number, late: number) => {
    let reads = 0;
    const notes: string[] = [];
    const out = await withDeadline(servedDespiteStarvation(
      () => { reads += 1; return reads <= late ? Promise.reject(new TimeoutError()) : Promise.resolve("ok"); },
      healthyThroughout, "waiting on the pause t", (note) => { notes.push(note); }, async () => reads <= away,
    ).catch((e: unknown) => e), 60_000, "the outage");
    return { out, reads, notes };
  };
  const [outlasted, returned] = await Promise.all([outage(POLL_ATTEMPTS + 2, POLL_ATTEMPTS + 2), outage(2, Infinity)]);
  c("a step outlasts more unanswered reads than the bound while the broker is away",
    outlasted.out === "ok" && outlasted.reads === POLL_ATTEMPTS + 3, `${String(outlasted.out)} after ${outlasted.reads} reads`);
  c("and says so once", outlasted.notes.length === 1 && /the broker is out of reach/.test(outlasted.notes[0] ?? ""), outlasted.notes);
  c("a broker that is back and still answers no read fails the step after the bound",
    returned.out instanceof EffectError && returned.out.code === "L4026" && returned.reads === 2 + POLL_ATTEMPTS, `${String(returned.out)} after ${returned.reads} reads`);
}

// ── 1h) a request that the broker went away under is made again, and only that ────────────────
{
  console.log("• 1h: a request is made again when the broker went away under it");
  type Link = { away: boolean; id: number; closed: boolean };
  const linked = () => {
    const link: Link = { away: false, id: 1, closed: false };
    const nc = {
      isClosed: () => link.closed, rtt: () => link.away ? Promise.reject(new Error("disconnected")) : Promise.resolve(1),
      get info() { return { server_id: `S${link.id}`, client_id: 8 }; },
    } as unknown as NatsConnection;
    return { link, nc };
  };
  /** One attempt that fails with `error`, then one that succeeds, on a connection the case breaks or not. */
  const through = async (error: unknown, during: (link: Link) => void = () => {}, over?: () => boolean) => {
    const { link, nc } = linked();
    let attempts = 0;
    const out = await withDeadline(throughOutages(nc, async () => {
      if (++attempts > 1) return "ok";
      during(link);
      throw error;
    }, over).catch((e: unknown) => e), 20_000, "the outage");
    return { out, attempts };
  };
  const back = (link: { away: boolean; id: number }) => { link.away = false; link.id += 1; };
  const silent = new RequestError("no responders", { cause: new NoRespondersError("$JS.API.INFO") });
  let stopped = false;
  const [held, fault, stopping, returned, starting, closed, dropped] = await Promise.all([
    through(new TimeoutError()),
    through(new Error("refused"), back),
    // The broker's streams end some moments before its connections do.
    through(new JetStreamError("server shutdown"), (link) => { setTimeout(() => { link.away = true; }, 300); setTimeout(() => back(link), 2_500); }),
    through(new TimeoutError(), back),
    // What the JetStream client makes of a broker that answers pings and does not serve its streams yet.
    through(new Error("jetstream is not enabled", { cause: silent }), back),
    through(new TimeoutError(), (link) => { back(link); link.closed = true; }),
    through(new TimeoutError(), (link) => { link.away = true; setTimeout(() => { stopped = true; }, 1_500); }, () => stopped),
  ]);
  c("a request that times out on a connection that held is its own failure", held.out instanceof TimeoutError && held.attempts === 1, held);
  c("so is a refusal, whatever the connection did", (fault.out as Error)?.message === "refused" && fault.attempts === 1, fault);
  c("a read that hears that the broker stops is made again when the broker answers", stopping.out === "ok" && stopping.attempts === 2, stopping);
  c("so is a request whose broker was back before it timed out", returned.out === "ok" && returned.attempts === 2, returned);
  c("and one that finds the broker back without its streams", starting.out === "ok" && starting.attempts === 2, starting);
  c("a connection that is closed for good is not waited for", closed.out instanceof TimeoutError && closed.attempts === 1, closed);
  c("and nobody waits for a broker that is away once the answer is not wanted any more", dropped.out instanceof TimeoutError && dropped.attempts === 1, dropped);

  // A step whose request fails while the broker stays away, or just after it came back.
  const lost = (command: string, outcome: "not-executed" | "unknown") =>
    new EpEnvelopeError(outcome === "unknown" ? "deadline-exceeded" : "unavailable", "no reply", [{ kind: EP_UNANSWERED, endpoint: EP, command, rail: "versioned" }] as never, outcome);
  const refusal = { reply: { ok: false, error: { code: "internal", message: "timeout" } } } as never;
  const unrun = { reply: { ok: false, error: { code: "unavailable", message: "not reconciled yet", outcome: "not-executed" } } } as never;
  const step = async (fail: () => never | Promise<never>, how: { stays?: number; leaves?: number; holds?: boolean; until?: number; cancelAt?: number; accepted?: unknown; host?: string; again?: number }) => {
    const { link, nc } = linked(), started = Date.now(), signal = { cancelled: false, reason: "the race was lost", onCancel: () => {} };
    if (how.cancelAt !== undefined) setTimeout(() => { signal.cancelled = true; }, how.cancelAt);
    if (how.stays) setTimeout(() => back(link), how.stays);
    let calls = 0, lastCall = 0, readAway = false;
    const out = await withDeadline(whenServed(async () => {
      calls += 1;
      lastCall = Date.now() - started;
      // The broker goes away for `leaves` ms under the second request.
      if (calls === 2 && how.leaves) { link.away = true; setTimeout(() => back(link), how.leaves); }
      else if (how.stays) link.away = true;
      else if (!how.holds && calls === 1) back(link);
      return fail();
    }, { nc, own: IID, ...(how.host === undefined ? {} : { host: how.host }), accepted: async () => { readAway ||= link.away; return how.accepted; }, signal, ...(how.until === undefined ? {} : { until: started + how.until }), ...(how.again === undefined ? {} : { refusedUntil: started + how.again }), now: () => Date.now() })
      .catch((e: unknown) => e), 20_000, "the step");
    return { out, calls, lastCall, readAway, ms: Date.now() - started };
  };
  const nobody = lost("turn", "not-executed"), silent2 = lost("turn", "unknown");
  /** A Manager that refuses the first request and then stops serving. */
  const refusesThenLeaves = () => { let asked = 0; return () => { if (asked++ > 0) throw nobody; return refusal; }; };
  const [cancelled, unsure, unsureDue, dueAway, dueRefused, refusedHeld, refusedAway, unreachable, lastWait, refusedThen, placedThen, unknownThen, openThen, openLast, openBack, openOn, openLeft, openAway, openAwayDue] = await Promise.all([
    step(() => { throw nobody; }, { stays: 6_000, cancelAt: 1_500 }),
    step(() => { throw silent2; }, { stays: 6_000, cancelAt: 1_500, accepted: {} }),
    step(() => { throw silent2; }, { stays: 5_500, cancelAt: 1_500, until: 6_900, accepted: {} }),
    step(() => { throw silent2; }, { stays: 6_000, until: 3_000 }),
    step(() => refusal, { until: 4_000 }),
    step(() => refusal, { holds: true, until: -1 }),
    step(() => refusal, { stays: 6_000, until: -1 }),
    step(() => { throw nobody; }, { holds: true, until: 800, host: "another" }),
    step(() => { throw nobody; }, { until: 1_800, cancelAt: 1_300 }),
    step(() => unrun, { stays: 6_000, until: 3_000, cancelAt: 1_500 }),
    step(async () => { await new Promise((r) => setTimeout(r, 700)); throw nobody; }, { holds: true, until: 500, cancelAt: 200, host: "another" }),
    step(() => { throw silent2; }, { stays: 6_000, until: 3_000, cancelAt: 1_500 }),
    step(() => refusal, { stays: 6_000, until: 3_000, cancelAt: 1_500 }),
    step(() => refusal, { until: 1_800, cancelAt: 1_300, accepted: {} }),
    step(() => refusal, { cancelAt: 500, accepted: {} }),
    step(() => refusal, { until: 4_000, accepted: {} }),
    step(refusesThenLeaves(), { cancelAt: 1_500, accepted: {} }),
    step(refusesThenLeaves(), { leaves: 4_000, cancelAt: 1_500, accepted: {} }),
    step(refusesThenLeaves(), { leaves: 6_000, cancelAt: 1_500, until: 3_500, accepted: {} }),
  ]);
  c("a step that nobody received ends as cancelled while the broker is still away", cancelled.out instanceof Cancelled && cancelled.calls === 1 && cancelled.ms < 4_000, cancelled);
  c("one that may have been received is given back when the broker answers, so that its caller can withdraw it", unsure.out === silent2 && unsure.calls === 1 && unsure.ms >= 6_000, unsure);
  c("so is one that is cancelled and nearly due", unsureDue.out === silent2 && unsureDue.calls === 1 && unsureDue.ms >= 5_500, unsureDue);
  c("a step that falls due while the broker is away ends then", dueAway.out instanceof StepDue && dueAway.calls === 1 && dueAway.ms < 4_500, dueAway);
  c("one whose Manager is not back yet is not asked for again past its deadline", dueRefused.out instanceof StepDue && dueRefused.calls > 1 && dueRefused.lastCall < 4_000 && dueRefused.ms < 5_500, dueRefused);
  c("a refusal on a connection that held stays a refusal, also past the deadline", refusedHeld.out === refusal && refusedHeld.calls === 1, refusedHeld);
  c("one that came while the broker went away is the outage's, also past the deadline", refusedAway.out instanceof StepDue && refusedAway.calls === 1, refusedAway);
  c("a placed host that nobody reaches in the last second before the deadline is reported as unreached", unreachable.out === nobody && unreachable.calls === 1, unreachable);
  c("a step that is cancelled while it waits out its last second ends as cancelled", lastWait.out instanceof Cancelled && lastWait.calls === 1, lastWait);
  c("so does one that a Manager refused without running it, when the deadline comes first", refusedThen.out instanceof Cancelled && refusedThen.calls === 1, refusedThen);
  c("and one that a silent placed host never received", placedThen.out instanceof Cancelled && placedThen.calls === 1, placedThen);
  c("one that may have been received ends by its deadline, so that its caller can withdraw it", unknownThen.out instanceof StepDue && unknownThen.calls === 1, unknownThen);
  c("so does one whose refusal does not say whether it ran", openThen.out instanceof StepDue && openThen.calls === 1, openThen);
  c("and one whose refused request is on record, when it is cancelled in its last second", openLast.out instanceof StepDue && openLast.calls === 1, openLast);
  c("with time left, a cancelled step whose refused request is on record is given back to its caller", openBack.out instanceof Error && !(openBack.out instanceof Cancelled) && !(openBack.out instanceof StepDue) && openBack.calls === 1, openBack);
  c("so is one whose Manager then stops serving", openLeft.out === nobody && openLeft.calls === 2, openLeft);
  c("one whose broker goes away as well is given back when the broker answers, and not read before", openAway.out === nobody && openAway.calls === 2 && !openAway.readAway && openAway.ms >= 4_900, openAway);
  c("or ends by its deadline, when that comes first", openAwayDue.out instanceof StepDue && openAwayDue.calls === 2 && !openAwayDue.readAway && openAwayDue.ms < 5_000, openAwayDue);
  c("one that is not cancelled asks its Manager again", openOn.out instanceof StepDue && openOn.calls > 1, openOn);

  // A Manager that says that nothing ran, as while it is still taking over the step's agent.
  const served = { reply: { ok: true } } as never;
  let refused = 0;
  const [taken, neverTaken, atOnce, elsewhere] = await Promise.all([
    step(() => refused++ < 3 ? unrun : served, { holds: true, again: 10_000 }),
    step(() => unrun, { holds: true, again: 1_000 }),
    step(() => unrun, { holds: true }),
    step(() => { throw nobody; }, { holds: true, again: 10_000, host: "another" }),
  ]);
  c("a step is asked for again after a refusal that ran nothing, until its Manager serves it", taken.out === served && taken.calls === 4, taken);
  c("the asking ends with the time that the step gave it", neverTaken.out instanceof StepDue && neverTaken.out.message.endsWith("not reconciled yet") && neverTaken.calls > 2 && neverTaken.ms >= 1_000 && neverTaken.ms < 2_500, neverTaken);
  c("a step that gives it no time gets the refusal at once", atOnce.out === unrun && atOnce.calls === 1, atOnce);
  c("and silence from a placed host is not waited for", elsewhere.out === nobody && elsewhere.calls === 1, elsewhere);

  // A wait pulls once for each look at its cancel and its deadline.
  {
    const { link, nc } = linked();
    let pulls = 0;
    const consumer = {
      info: async () => ({ config: { filter_subject: chatSubject(SPACE, "*", "*", "build") } }),
      fetch: async () => {
        pulls += 1;
        if (pulls === 1) { back(link); throw new JetStreamError("server shutdown"); }
        const messages = (async function* () { yield { subject: chatSubject(SPACE, "local", "someone", "build"), seq: 7, data: new Uint8Array(), headers: undefined, ack: () => {} }; })();
        return Object.assign(messages, { stop: () => {} });
      },
    };
    const waits = createRunWaitHost({ nc, js: { consumers: { get: async () => consumer } }, jsm: {}, space: SPACE } as never,
      { wait: async () => ({ external: { waitChannel: "build" } }) } as never,
      async () => ({ admission: { space: SPACE, runId: "r", ceiling: { subscribe: { allow: { mode: "all" }, deny: [] } } }, revoked: undefined }) as never);
    const first = await withDeadline(waits.fetch("w").catch((e: unknown) => e), 20_000, "the pull"), after = pulls;
    const second = await withDeadline(waits.fetch("w").catch((e: unknown) => e), 20_000, "the next pull") as { sequence: number }[];
    c("a pull whose broker went away brings nothing, and the wait's next one brings the message", Array.isArray(first) && first.length === 0 && after === 1 && pulls === 2 && second[0]?.sequence === 7, { first, after, pulls, second });
  }

  // On the real planes: a record write lands, and its answer is lost with the connection.
  const own = await connect({ servers: `nats://127.0.0.1:${PORT}`, reconnectTimeWait: 100 });
  try {
    const raw = own.request.bind(own);
    let losing = false, lost = 0, replays = 0;
    own.request = async (subject, ...rest) => {
      const replay = new RegExp(`^\\$JS\\.API\\.CONSUMER\\.INFO\\.${wfjStreamName(SPACE)}\\.(.+)$`).exec(subject);
      if (replay && ++replays === 1) {
        await jsm.consumers.delete(wfjStreamName(SPACE), replay[1]!);
        await own.reconnect();
      }
      const answer = await raw(subject, ...rest);
      if (!losing || !subject.startsWith(`$KV.${recordsBucket(SPACE)}.`)) return answer;
      losing = false;
      lost += 1;
      await own.reconnect();
      throw new TimeoutError();
    };
    outlastOutages(own);
    const planes = { nc: own, js: jetstream(own), jsm: await jetstreamManager(own), kv: await openRecordsBucket(own, SPACE), space: SPACE };
    const pauses = createRunPauseHost(planes, { endpoint: EP, instanceId: IID, epoch: EPOCH, holder: HOLDER }, { pause: async () => ({}) } as never);
    const ref = { endpoint: EP, token: "h".repeat(43) }, first = Date.now() + 600_000;
    /** The timer the suite's writer armed for `deadline`. */
    const timer = async (deadline: number) => {
      for (let i = 0; i < 5; i += 1) {
        await armPending(4);
        const message = await jsm.streams.getMessage(eptStreamName(SPACE), { last_by_subj: eptSubject(SPACE, EP, IID, EPOCH, ref.token, "armed") }).catch(() => null);
        const body = message ? JSON.parse(new TextDecoder().decode(message.data)) as { generation: number; deadline: number } : undefined;
        if (body?.deadline === deadline) return body;
      }
      return undefined;
    };
    losing = true;
    const armed = await withDeadline(pauses.arm(ref.token, first).then(() => "armed", (e: unknown) => e), 20_000, "the mint");
    const minted = await readCheckpointStatus(kv, ref);
    c("a pause whose first write lost its answer is minted and armed once", lost === 1 && armed === "armed" && minted?.value.state === "waiting" && minted.value.deadline === first && await timer(first) !== undefined, { lost, armed, minted: minted?.value });
    losing = true;
    const pushed = await withDeadline(pauses.heartbeat(ref.token, first + 60_000).then(() => "pushed", (e: unknown) => e), 20_000, "the push");
    const now = (await readCheckpointStatus(kv, ref))?.value, schedule = await timer(first + 60_000);
    c("a deadline that was pushed out once although its answer was lost is recorded once, and its timer is armed",
      lost === 2 && pushed === "pushed" && now?.deadline === first + 60_000 && now.deadlineGeneration === minted!.value.deadlineGeneration + 1
        && schedule?.generation === now.deadlineGeneration, { lost, pushed, now, schedule });

    // A push of a window that has ended.
    const timers = new PauseTimers({ services: () => ({ pauses }), now: () => Date.now(), lag: () => loopLagObserver(50), onStarved: () => {} } as never);
    const ending = { endpoint: EP, token: "e".repeat(43) };
    await pauses.arm(ending.token, Date.now() + 1_000);
    await wait(1_500);
    const ended = await timers.push(ending, Date.now() + 60_000).then(() => "left to the wait", (e: unknown) => e);
    const refused = await timers.push(ref, Number.MAX_SAFE_INTEGER).then(() => "pushed", (e: unknown) => e);
    c("a push that comes after its window has ended leaves the end to the wait's next look, and any other refusal is raised",
      ended === "left to the wait" && (refused as { code?: string })?.code === "failed-precondition", { ended, refused });

    // The broker keeps the consumer of a journal replay in memory only.
    const authority = createRunScopeAuthority(planes, "r-replayed", { holder: HOLDER.id, epoch: EPOCH, fencingToken: 1, takeoverId: "a".repeat(16) } as never);
    const read = await withDeadline(authority.journal().then(() => "read", (e: unknown) => e), 30_000, "the replay");
    c("a journal read whose consumer went with the broker starts over", replays >= 2 && read instanceof RunScopeDenied, { replays, read: String(read) });
  } finally {
    await own.close();
  }
}

// ── 2) THE PAIRED CELL: a genuine host fault under the same wait still fails as L4000 ────────
//
// A repair that simply swallowed every timeout would pass cell 1 and fail here. The fault is real
// and not deadline-shaped: the plane refuses the read outright.
{
  console.log("• 2: a genuine fault still fails as L4000, by name");
  const TOKEN = "c3RhcnZlX2ZhdWx0X3Rva2VuXzAwMDI";
  // A REAL refusal from the plane, reached through the handler's own path: the settle watcher
  // raises the way a broken plane raises, which is what the handler's dispatch sees.
  const boom = new Error("the endpoint's fact stream is gone");
  const faulted = new MeshHandler(
    nc, kv, js, jsm,
    { space: SPACE, endpoint: EP, runId: "r-starve", caller: CALLER, instanceId: IID, epoch: EPOCH, holder: HOLDER, defaultCheckpointTimeout: "1h" },
    { awaitSettle: () => Promise.reject(boom) },
    () => Date.now(),
    undefined,
    loopLagObserver(50),
  );
  const out = await withDeadline(faulted.sleep({ duration: "3s" }, ctxOf(TOKEN)).then(() => "ok" as const, (e: Error) => e), 30_000, "the faulting sleep");
  c("the effect FAILS: a broken plane is not something to retry past", out instanceof Error, String(out));
  c("and it fails with its own error, which the interpreter records as L4000 handler-fault",
    out instanceof Error && !(out instanceof EffectError && out.code === "L4025") && out.message.includes("fact stream is gone"),
    out instanceof Error ? out.message : String(out));
}

// ── 3) the classifier's branches, each with a REFUSING case that differs only in context ─────
//
// Two predicates: `isDeadlineShaped` accepts the client's own `TimeoutError` and refuses every
// other shape that shares its name (A1); `wasStarved` accepts a window that is both laggy
// and tick-short (A3). Each has a refusal that differs from its acceptance in exactly one thing.
{
  console.log("• 3: one refusing case per accepting branch");
  const timeoutError = new TimeoutError();
  const renamed = Object.assign(new Error("renamed"), { name: "TimeoutError" });
  const abortSignal = AbortSignal.timeout(5);
  await wait(30);

  // A1 accept / refuse: same name, different class. The name is what the old code matched, so a
  // refusal that differs ONLY by class is the one that matters.
  c("A1 accepts the client's own deadline class", isDeadlineShaped(timeoutError));
  c("A1 refuses an error carrying the identical message from another class",
    !isDeadlineShaped(Object.assign(new Error("timeout"), { name: "EpEnvelopeError" })));
  c("A1 refuses an error renamed TimeoutError that is not the client's class", !isDeadlineShaped(renamed));
  c("A1 refuses AbortSignal.timeout's DOMException, which is also named TimeoutError",
    !isDeadlineShaped(abortSignal.reason));

  // A request the client builds around a deadline does not exist: the pinned client rejects the
  // TimeoutError itself. A hand-built RequestError carrying one is therefore not a deadline.
  c("A1 refuses a RequestError whose cause is a TimeoutError, which the client never raises",
    !isDeadlineShaped(new RequestError("request", { cause: timeoutError })));
  c("A1 refuses the same wrapper caused by no-responders, which is a plane fault",
    !isDeadlineShaped(new RequestError("request", { cause: new NoRespondersError("probe") })));

  // A3 accept / refuse: the starved window, then four windows each failing one condition.
  const starvedWindow: LoopLagWindow = { elapsedMs: 10_000, lagMs: 9_000, ticksExpected: 40, ticksObserved: 3, wallSkewMs: 0 };
  c("A3 accepts a window that is both laggy and short of its ticks", wasStarved(starvedWindow));
  c("A3 refuses a window whose lag is under the floor", !wasStarved({ ...starvedWindow, lagMs: 400, elapsedMs: 900, ticksExpected: 3, ticksObserved: 0 }));
  c("A3 refuses lag that is real but a small share of a long window",
    !wasStarved({ elapsedMs: 240_000, lagMs: 2_000, ticksExpected: 960, ticksObserved: 8, wallSkewMs: 0 }));
  // THE CLOCK-JUMP REFUSAL, and the reason the tick count exists: every tick ran, so the loop was
  // fine and the wall clock moved. Lag alone would call this starvation.
  c("A3 refuses a window with large lag whose ticks all ran: a clock that jumped, not a loop that stopped",
    !wasStarved({ elapsedMs: 10_000, lagMs: 9_000, ticksExpected: 40, ticksObserved: 40, wallSkewMs: 0 }));
  c("A3 refuses a window too short to have contained a tick at all",
    !wasStarved({ elapsedMs: 30, lagMs: 30_000, ticksExpected: 0, ticksObserved: 0, wallSkewMs: 0 }));

  // And the composition: the classifier needs BOTH, so each half alone is a fault.
  c("the classifier calls it starved only when the shape AND the evidence agree",
    classifyPauseFailure(timeoutError, starvedWindow).condition === "starved");
  c("a deadline on a loop that was RUNNING is not starvation: the host has nothing to answer for",
    classifyPauseFailure(timeoutError, { elapsedMs: 10_000, lagMs: 12, ticksExpected: 40, ticksObserved: 40, wallSkewMs: 0 }).condition === "transient");
  c("a non-deadline failure on a starved loop is still a fault: starvation does not launder it",
    classifyPauseFailure(new Error("stream not found"), starvedWindow).condition === "fault");
}

// ── 3b) the clock steps, driven through a REAL observer rather than a hand-built window ──────
//
// Cell 3's A3 windows are literals, and a literal proves the predicate and nothing about whether
// the observer can produce it. A reviewer measured that the hand-built clock-jump window
// {10000, 9000, 40, 40} is in fact UNREACHABLE from the real observer, since lag only accrues on ticks
// that RAN, so forty of forty ticks running while accumulating nine seconds of lateness is
// self-contradictory, and that the case it was named for behaved the opposite way in reality:
// with the window measured on the wall clock, a forward step inflated `elapsedMs` and therefore
// `ticksExpected` from the SAME reading that inflates `lagMs`, so a healthy loop read as STARVED.
// Measured before the repair: +10s over a 1.2s window gave {elapsed 11201, lag 10003, expected 44,
// observed 4}, classified `starved`.
//
// So these cells drive the real `TickLoopLag` under a steppable clock. They are the cells that
// would have caught it, and they are the reason the window is now monotonic.
{
  console.log("• 3b: a stepped clock, through the real observer");
  let offset = 0;
  // ONE host clock, stepped as a real host steps: BOTH readings come from it, and it is the
  // implementation that decides which one a window is measured on. That is what makes these cells
  // falsifiable: point the window at `wall` and they go red.
  const host = {
    monotonic: () => performance.now(),
    wall: () => Date.now() + offset,
  };

  // THE CONTROL FIRST, and it is load-bearing: if the probe cannot say "not starved" for a healthy
  // loop, every refusal below is vacuous and would hold for a broken observer too.
  {
    offset = 0;
    const lag = loopLagObserver(50, host);
    const mark = lag.mark();
    await wait(600);
    const w = lag.since(mark);
    lag.stop();
    c("3b control: a healthy loop with no step is refused", !wasStarved(w), JSON.stringify(w));
  }

  // FORWARD: the wall clock jumps ahead while the loop runs perfectly. The window must not grow
  // with it, so the ticks are all present and the lag is not real.
  {
    offset = 0;
    const lag = loopLagObserver(50, host);
    const mark = lag.mark();
    await wait(300);
    offset += 10_000;
    await wait(300);
    const w = lag.since(mark);
    lag.stop();
    c("a forward clock step on a healthy loop is NOT starvation, measured through the real observer",
      !wasStarved(w), JSON.stringify(w));
    // THE STEP REALLY HAPPENED, and without this the refusal above is vacuous: a cell that stepped
    // nothing would refuse too, and would refuse just as confidently against a wall-clock window.
    c("and the step is visible in the skew while the window did not move with it",
      w.wallSkewMs > 9_000 && w.elapsedMs < 2_000, JSON.stringify(w));
    c("and the classifier agrees: a stepped clock buys a real deadline none of STARVATION's retries",
      classifyPauseFailure(new TimeoutError(), w).condition !== "starved",
      JSON.stringify(w));
  }

  // BACKWARD, and this is the direction that matters for #1508: an NTP correction during a genuine
  // block must not ERASE the starvation and hand the run back its original misattribution.
  {
    offset = 0;
    const lag = loopLagObserver(50, host);
    const mark = lag.mark();
    starveLoop(2_000);
    offset -= 4_000;
    await wait(60);
    const w = lag.since(mark);
    lag.stop();
    c("a backward clock step during a REAL block does not hide the starvation",
      wasStarved(w), JSON.stringify(w));
    c("and that step really happened: the skew is negative while the window kept its own length",
      w.wallSkewMs < -3_000 && w.elapsedMs > 1_500, JSON.stringify(w));
    c("so the sleep is still absorbed rather than failing, which is the defect returning under NTP",
      classifyPauseFailure(new TimeoutError(), w).condition === "starved",
      JSON.stringify(w));
  }
}

// ── 4) a caller that truly cannot be served FAILS, and says what it measured ──────────────────
//
// The other half of the guarantee: a run must not hang forever on a host that never recovers. The
// operation starves on every attempt, and the bound turns that into a named failure.
{
  console.log("• 4: an unservable caller fails, bounded, under its own code");
  const alwaysStarved: LoopLagObserver = {
    mark: () => ({ at: 0, wallAt: 0, lagMs: 0, ticks: 0 }),
    since: () => ({ elapsedMs: 10_000, lagMs: 9_500, ticksExpected: 40, ticksObserved: 1, wallSkewMs: 0 }),
  };
  let attempts = 0;
  const out = await withDeadline(
    servedDespiteStarvation(
      () => { attempts += 1; return Promise.reject(new TimeoutError()); },
      alwaysStarved,
      "waiting on the pause t",
      () => { /* quiet in the transcript */ },
    ).then(() => "ok" as const, (e: unknown) => e),
    30_000,
    "the unservable operation",
  );
  c("it ends rather than retrying forever", out !== undefined && out !== "ok");
  c("after a bounded number of attempts", attempts === STARVED_ATTEMPTS, attempts);
  c("under L4025, which names the HOST rather than the effect",
    out instanceof EffectError && out.code === "L4025" && out.kind === "host-starved",
    out instanceof EffectError ? `${out.code}/${out.kind}` : String(out));
  c("carrying the measurement, so the operator reads why rather than guessing",
    out instanceof EffectError && /event-loop lag \d+ms of a \d+ms window, 1 of 40 scheduled ticks/.test(out.message),
    out instanceof Error ? out.message.slice(0, 160) : String(out));

  // And the counterpart: a fault is raised on the FIRST attempt, with no retry at all.
  let faultAttempts = 0;
  const fault = await servedDespiteStarvation(
    () => { faultAttempts += 1; return Promise.reject(new Error("stream not found")); },
    alwaysStarved,
    "waiting on the pause t",
    () => { /* quiet */ },
  ).then(() => "ok" as const, (e: unknown) => e);
  c("a genuine fault is raised on the first attempt, unretried and unwrapped",
    faultAttempts === 1 && fault instanceof Error && fault.message === "stream not found", `${faultAttempts} ${String(fault)}`);
}

// The tally banner the shard's sentinel parser reads, in the spelling every other runtime mesh
// suite prints: a suite that returns 0 having run no cells is the same false green as an empty
// chain, so the count is part of the output and not just the exit status.
console.log(`host-starvation.smoke: ${ok} passed, ${fail} failed`);
done();

// A reported count is a LIVENESS check; a PINNED count is a coverage check. Reporting `41 passed`
// catches a suite that ran nothing, but it cannot catch a suite that quietly runs LESS than it
// did: delete one executed cell and `41 passed, 0 failed` becomes `40 passed, 0 failed`, which is
// still green and still reads like success. Measured, not assumed: removing the genuine-fault cell
// from this file produced exactly that, a passing run one cell lighter. An assertion silently
// stops being paid for the moment nobody counts it, which is the same way a displaced mutation
// anchor stops grading without anything going red.
const EXPECTED_CELLS = 102;
const ran = ok + fail;
if (ran !== EXPECTED_CELLS) {
  console.error(
    `ACCOUNTING BROKEN: ran ${ran} cells, expected ${EXPECTED_CELLS}. A cell was added or removed `
      + `without updating EXPECTED_CELLS. If the change was intentional, update the constant in the `
      + `same commit so the new total is reviewed rather than inherited.`,
  );
  process.exit(1);
}
process.exit(fail === 0 ? 0 : 1);
