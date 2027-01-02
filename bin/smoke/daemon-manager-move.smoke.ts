/** A kept older Manager moves to the installed version only when it provably hosts nothing. */
import assertBase from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awaitMove, createIdleMover, singleFlight, hostsNothing, movePreflight, moveIdleManager, MOVE_NEXT, MOVE_QUIET_MS, MOVE_REASON, MOVE_WAIT_MS, quietPeriod, readSleepers, type MoverDeps, type MoveSteps, type Occupancy } from "../daemon/manager-move.js";
import { moveNote } from "../daemon/manager-move-note.js";
import { ManagerUnit } from "../daemon/manager-unit.js";
import { refusedBeforeSend } from "./fixtures/move-refusals.js";
import type { Live } from "../daemon/manager.js";

const counted = countedAssert(assertBase);
const assert: typeof assertBase = counted.assert;

// The status read is itself counted in lifecycleInFlight while it runs (serveObservation), so an idle Manager reports exactly 1. Every build that can be a kept Manager counts it.
const impact = (over: Record<string, unknown> = {}) => ({
  agentScope: "manager", maintenance: "active", resumeRequired: false, stopping: false,
  lifecycleInFlight: 1, reservedLaunches: 0, retirementsPending: 0, deprovisioningInFlight: 0, staticReconciliationInFlight: 0,
  agents: [], ...over,
});
const empty = (): Occupancy => ({
  status: async () => ({ ok: true, data: { agentCount: 0, stopImpact: impact() } }),
  inspect: async () => ({ seats: 0, workflowsActive: false }),
  sleepers: () => "none",
});
const refuses = async (name: string, over: Partial<Occupancy>) => {
  assert.equal(await hostsNothing({ ...empty(), ...over }), false, name);
  console.log(`PASS ${name} is occupied or unproven, so no move`);
};
const status = (data: unknown): Occupancy["status"] => async () => ({ ok: true, data });

assert.equal(await hostsNothing(empty()), true, "an empty Manager is proven empty");
console.log("PASS a Manager with no seat, run, pending work or sleeping seat hosts nothing");

await refuses("a running seat in inspect", { inspect: async () => ({ seats: 1, workflowsActive: false }) });
await refuses("a hosted workflow run", { inspect: async () => ({ seats: 0, workflowsActive: true, runId: "run-" + "a".repeat(32) }) });
await refuses("an inspect that rejects", { inspect: async () => { throw new Error("did not confirm"); } });
await refuses("an inspect with no answer (older build or exited child)", { inspect: async () => undefined });
await refuses("a status that is not ok", { status: async () => ({ ok: false }) });
await refuses("a status that rejects", { status: async () => { throw new Error("no session"); } });
await refuses("a status with no stop impact (older build)", { status: status({ agentCount: 0 }) });
await refuses("a status with agents listed", { status: status({ agentCount: 1, stopImpact: impact({ agents: [{ name: "a" }] }) }) });
await refuses("a status agent count above zero", { status: status({ agentCount: 2, stopImpact: impact() }) });
for (const field of ["reservedLaunches", "retirementsPending", "deprovisioningInFlight", "staticReconciliationInFlight"])
  await refuses(`pending work in ${field}`, { status: status({ agentCount: 0, stopImpact: impact({ [field]: 1 }) }) });
for (const value of [0, -1, 1.5, "1", null])
  await refuses(`a lifecycleInFlight of ${JSON.stringify(value)}, which is not the status read alone`, { status: status({ agentCount: 0, stopImpact: impact({ lifecycleInFlight: value }) }) });
await refuses("a second operation in flight besides the status read", { status: status({ agentCount: 0, stopImpact: impact({ lifecycleInFlight: 2 }) }) });
for (const field of ["lifecycleInFlight", "reservedLaunches", "retirementsPending", "deprovisioningInFlight", "staticReconciliationInFlight"]) {
  const partial: Record<string, unknown> = { ...impact() };
  delete partial[field];
  await refuses(`a status that omits ${field}`, { status: status({ agentCount: 0, stopImpact: partial }) });
}
await refuses("a Manager that is preserving", { status: status({ agentCount: 0, stopImpact: impact({ maintenance: "preserving" }) }) });
await refuses("a Manager waiting for a resume", { status: status({ agentCount: 0, stopImpact: impact({ resumeRequired: true }) }) });
await refuses("a Manager that is stopping", { status: status({ agentCount: 0, stopImpact: impact({ stopping: true }) }) });
await refuses("a sleeping seat", { sleepers: () => "some" });
await refuses("sleeping seat records that cannot be read", { sleepers: () => "unreadable" });

const quiet = quietPeriod();
assert.equal(MOVE_QUIET_MS, 60_000);
assert.equal(quiet.observe(true, 0), false);
assert.equal(quiet.observe(true, 59_999), false, "59 seconds of empty ticks does not authorize a move");
assert.equal(quiet.observe(true, 60_000), true, "60 seconds of empty ticks does");
assert.equal(quiet.observe(false, 65_000), false, "a non-empty read resets the period");
assert.equal(quiet.observe(true, 66_000), false);
assert.equal(quiet.observe(true, 125_999), false, "the period restarts after the reset");
assert.equal(quiet.observe(true, 126_000), true);
assert.equal(quiet.observe(false, 127_000), false);
assert.equal(quiet.observe(true, 128_000), false, "a failed read counts as non-empty and also resets");
console.log("PASS the move waits 60 seconds of unbroken empty ticks, and any non-empty or failed read resets the count");

function steps(over: Partial<MoveSteps> = {}) {
  const calls: string[] = [];
  const base: MoveSteps = {
    preflight: async () => { calls.push("preflight"); return undefined; },
    prepare: async () => { calls.push("prepare"); return true; },
    recheck: async () => { calls.push("recheck"); return true; },
    stop: async () => { calls.push("stop"); },
    launch: async () => { calls.push("launch"); },
    abort: async () => { calls.push("abort"); },
  };
  return { calls, steps: { ...base, ...Object.fromEntries(Object.entries(over).map(([key, fn]) => [key, async (...args: unknown[]) => { calls.push(key); return (fn as (...a: unknown[]) => unknown)(...args); }])) } as MoveSteps };
}

{
  const run = steps();
  assert.deepEqual(await moveIdleManager(run.steps), { state: "moved" });
  assert.deepEqual(run.calls, ["preflight", "prepare", "recheck", "stop", "launch"], "every check runs before the stop, and the fence is closed before the re-check");
  console.log("PASS the move checks, fences, re-checks, stops, then launches, in that order");
}
{
  const run = steps({ preflight: async () => "Connector @cotal-ai/connector-claude-code@0.1.0 does not match this Cotal app's version 0.2.0." });
  const result = await moveIdleManager(run.steps);
  assert.equal(result.state, "kept");
  assert.match((result as { reason: string }).reason, /does not match this Cotal app's version/);
  assert.deepEqual(run.calls, ["preflight"], "a connector mismatch leaves the old Manager untouched: no fence, no stop");
  console.log("PASS the connector-mismatch guard keeps the old Manager and reports its reason");
}
{
  const run = steps({ preflight: async () => { throw new Error("reconcile failed"); } });
  const result = await moveIdleManager(run.steps);
  assert.equal(result.state, "kept");
  assert.match((result as { reason: string }).reason, /reconcile failed/);
  assert.deepEqual(run.calls, ["preflight"], "a failed pre-flight check leaves the old Manager untouched");
  console.log("PASS a failed check before the stop keeps the old Manager and reports why");
}
{
  const run = steps({ prepare: async () => false });
  const result = await moveIdleManager(run.steps);
  assert.equal(result.state, "kept");
  assert.deepEqual(run.calls, ["preflight", "prepare", "abort"], "a refused fence never reaches the stop and is released");
  console.log("PASS a start admitted before the fence keeps the old Manager and releases the fence");
}
{
  const run = steps({ recheck: async () => false });
  assert.equal((await moveIdleManager(run.steps)).state, "kept");
  assert.deepEqual(run.calls, ["preflight", "prepare", "recheck", "abort"], "work seen under the fence stops the move before the stop");
  console.log("PASS work seen under the fence keeps the old Manager and releases the fence");
}
{
  const run = steps({ recheck: async () => { throw new Error("inspect timed out"); } });
  assert.equal((await moveIdleManager(run.steps)).state, "kept");
  assert.deepEqual(run.calls, ["preflight", "prepare", "recheck", "abort"], "an unreadable re-check is not a license to stop");
  console.log("PASS a re-check that cannot be read keeps the old Manager");
}
{
  const failure = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  const run = steps({ launch: async () => { throw failure; } });
  await assert.rejects(moveIdleManager(run.steps), failure);
  assert.deepEqual(run.calls, ["preflight", "prepare", "recheck", "stop", "launch"], "a launch that throws after the stop, as a full disk does, leaves the move as an error and is never swallowed");
  console.log("PASS a launch step that throws after the stop is raised, not hidden");
}

{
  const mismatch = "Connector @cotal-ai/connector-claude-code@0.1.0 does not match this Cotal app's version 0.2.0.";
  const calls: string[] = [];
  const reconcile = async () => { calls.push("reconcile"); };
  assert.equal(await movePreflight({ repairMismatch: () => Promise.resolve(mismatch), reconcile }), mismatch);
  assert.deepEqual(calls, [], "a mismatched connector set ends the pre-flight before anything else runs");
  assert.equal(await movePreflight({ repairMismatch: () => undefined, reconcile }), undefined);
  assert.deepEqual(calls, ["reconcile"]);
  assert.match(String(await movePreflight({ repairMismatch: () => undefined, reconcile: async () => { throw new Error("replacement connector reconciliation failed (exit 1)"); } })), /reconciliation failed/);
  assert.match(String(await movePreflight({ repairMismatch: () => Promise.resolve(undefined), reconcile: async () => { throw new Error("an update is in progress, retry in a minute"); } })), /update is in progress/);
  console.log("PASS the pre-flight returns the connector mismatch or a failed reconcile as the reason to keep the old Manager");
}

{
  const root = mkdtempSync(join(tmpdir(), "manager-move-"));
  try {
    const dir = join(root, ".cotal", "seat-records", "demo");
    assert.equal(readSleepers(root, "demo"), "unreadable", "no .cotal directory: the root is not the Manager's, so it proves nothing");
    mkdirSync(join(root, ".cotal"), { recursive: true });
    assert.equal(readSleepers(root, "demo"), "none", "a Manager root with no seat records");
    mkdirSync(dir, { recursive: true });
    assert.equal(readSleepers(root, "demo"), "none", "an empty seat records directory");
    writeFileSync(join(dir, "seatA.runtime-ref"), "x");
    assert.equal(readSleepers(root, "demo"), "none", "a runtime reference is not a seat record");
    const record = (state: string) => JSON.stringify({ version: "cotal-seat-record/v2", state, instanceId: "i", crashes: [] });
    writeFileSync(join(dir, "ended.json"), record("ended"));
    assert.equal(readSleepers(root, "demo"), "none", "an ended record hosts nothing");
    writeFileSync(join(dir, "sleeper.json"), record("asleep"));
    assert.equal(readSleepers(root, "demo"), "some", "an asleep seat is occupied");
    writeFileSync(join(dir, "sleeper.json"), record("waking"));
    assert.equal(readSleepers(root, "demo"), "some", "a waking seat is occupied");
    writeFileSync(join(dir, "sleeper.json"), record("live"));
    assert.equal(readSleepers(root, "demo"), "some", "a live record is occupied");
    writeFileSync(join(dir, "sleeper.json"), "{ not json");
    assert.equal(readSleepers(root, "demo"), "unreadable", "a record that cannot be parsed is not proof of emptiness");
    rmSync(join(dir, "sleeper.json"));
    writeFileSync(join(dir, "other.json"), JSON.stringify({ version: "cotal-seat-record/v9", state: "ended" }));
    assert.equal(readSleepers(root, "demo"), "unreadable", "a record of an unknown version is not proof of emptiness");
    console.log("PASS the on-disk seat records read as none only when every record is provably ended");
  } finally { rmSync(root, { recursive: true, force: true }); }
}

/** The mover on a stepped clock, over a unit that answers whatever the cell says and records every call. */
async function fixtureMover(opts: { diskFull?: boolean; launchFails?: boolean; seatsAfterPrepare?: number; refusePrepare?: boolean; mismatch?: string; exitDuring?: "preflight" | "prepare"; turnedOffDuring?: "prepare" | "recheck"; relaunchRunning?: boolean; relaunchTimer?: boolean; stopThrows?: boolean; heldDuringChecks?: boolean; closedDuringChecks?: boolean; holderStopping?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manager-mover-"));
  mkdirSync(join(root, ".cotal"), { recursive: true });
  const intent = join(root, "manager-host.json");
  writeFileSync(intent, "{}");
  let time = 1_000_000;
  let prepared = false;
  const state = { occupied: false, inFlight: 1 };
  const seenFence = { whileStarting: false };
  const failedWith: unknown[] = [];
  let held = false, closed = false;
  const logged: string[] = [];
  const realLog = console.log;
  const movingAt: Record<string, boolean> = {};
  let resumed = 0, scheduled = 0;
  const calls: string[] = [];
  const seen: Record<string, unknown>[] = [];
  const child = new ManagerUnit({ alive: () => true } as never, {} as never, { v: 1, nonce: "n", version: "0.1.0" } as never, { pid: 4242, birth: "b", launch: "l" } as never);
  const live = { view: { space: "demo", state: "answering", restarts: 0, instanceId: "inst" }, stopping: false, failures: 0, child,
    agents: { space: "demo", observedAt: "now", state: "read", agents: [] } } as unknown as Live;
  const deps: MoverDeps = {
    now: () => time, version: "0.2.0", enabled: true, closed: () => closed, held: () => held,
    probe: async () => ({ ok: true, data: state.occupied ? { agentCount: 1, stopImpact: impact({ agents: [{ name: "a" }] }) } : { agentCount: 0, stopImpact: impact({ lifecycleInFlight: state.inFlight }) } }),
    generationCall: async (_child, _attempt, op) => {
      calls.push(op);
      if (live.stopping && live.starting) seenFence.whileStarting = true;
      movingAt[op] = live.moving !== undefined;
      const step = op === "prepare" ? "prepare" : op === "inspect" && prepared ? "recheck" : undefined;
      if (step !== undefined && step === opts.turnedOffDuring && live.child) {
        // The removal of a space: its hosting file goes first, then the Manager is marked as stopping and stopped.
        rmSync(intent);
        live.stopping = true;
        child.release();
        live.child = undefined;
        return undefined;
      }
      if (op === "prepare" && opts.exitDuring === "prepare") { child.release(); live.child = undefined; return undefined; }
      if (op === "prepare") { prepared = true; return opts.refusePrepare ? { seats: 0, workflowsActive: true } : undefined; }
      if (op === "inspect") return { seats: prepared ? opts.seatsAfterPrepare ?? 0 : 0, workflowsActive: false };
      if (op === "abort") prepared = false;
      return undefined;
    },
    attempts: new Map(), retries: { local: () => {}, keep: () => {}, settle: () => {} }, stop: async (l) => { calls.push("stop"); movingAt.stop = l.moving !== undefined; if (opts.stopThrows) throw new Error("the Manager did not confirm exit"); l.child = undefined; l.view = { ...l.view, pid: undefined, reason: "Manager exited cleanly", lastExit: undefined }; },
    launch: async (l) => { calls.push("launch"); movingAt.launch = l.moving !== undefined; seen.push({ ...l.view }); if (opts.diskFull) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); if (opts.launchFails) throw new Error("Could not launch the hosted Manager"); return l.view; },
    failed: (l, error) => { failedWith.push(error); if (opts.diskFull) throw error; return l.view; }, schedule: () => { scheduled++; }, resume: () => { resumed++; }, refresh: async () => ({}), notify: () => {},
    root: () => root, intent: () => intent, mismatch: () => opts.mismatch === undefined ? undefined : Promise.resolve(opts.mismatch),
    prerequisites: async () => {
      // Another operation takes the Manager while the checks run: it sets its own flags for its own stop.
      if (opts.heldDuringChecks) { held = true; live.stopping = opts.holderStopping === true; }
      if (opts.closedDuringChecks) { closed = true; live.stopping = opts.holderStopping === true; }
      if (opts.exitDuring !== "preflight") return;
      // The Manager exits while the checks run, and the daemon's exit handler starts its own relaunch.
      live.child = undefined;
      if (opts.relaunchRunning) live.starting = new Promise(() => {});
      if (opts.relaunchTimer) live.timer = setTimeout(() => {}, 60_000);
    },
    reason: (error) => error instanceof Error ? error.message : String(error),
  };
  // Only the daemon's own lines are captured. Every other line, a cell's PASS line included, still reaches the terminal.
  console.log = (...args: unknown[]) => {
    const line = args.join(" ");
    if (line.startsWith("machine daemon:")) logged.push(line); else realLog(...args);
  };
  const run = createIdleMover(deps);
  return {
    live, state, calls, seen, seenFence, movingAt, failedWith, now: () => time, logged, restarts: () => (live.view as { restarts: number }).restarts, resumed: () => resumed, scheduled: () => scheduled, count: (call: string) => calls.filter(name => name === call).length,
    tick: async (ms = 5000) => { time += ms; await run(live, child, () => true); },
    ticks: async (seconds: number) => { for (let spent = 0; spent < seconds; spent += 5) { time += 5000; await run(live, child, () => true); } },
    done: () => { console.log = realLog; if (live.timer) clearTimeout(live.timer); child.release(); rmSync(root, { recursive: true, force: true }); },
  };
}

{
  const f = await fixtureMover();
  try {
    await f.tick(0);
    await f.ticks(55);
    assert.equal(f.count("stop"), 0, "55 seconds of empty ticks is not enough to move");
    await f.ticks(5);
    assert.deepEqual(f.calls.filter(name => name !== "inspect"), ["prepare", "stop", "launch"], "after the quiet minute: fence, stop, launch");
    console.log("PASS the mover fences, then stops, then launches after one quiet minute");
  } finally { f.done(); }
}
{
  const f = await fixtureMover({ refusePrepare: true });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("prepare"), 1);
    await f.ticks(240);
    assert.equal(f.count("prepare"), 1, "a fence that was refused is not tried again for five minutes, however many quiet minutes pass");
    assert.equal(f.count("stop"), 0, "a refused fence never reaches the stop");
    await f.ticks(60);
    assert.equal(f.count("prepare"), 2, "after five minutes the next quiet tick tries again");
    console.log("PASS a refused fence keeps the Manager and waits five minutes before the next attempt");
  } finally { f.done(); }
}
{
  const f = await fixtureMover({ seatsAfterPrepare: 1 });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("stop"), 0, "work seen under the fence never reaches the stop");
    assert.equal(f.count("abort"), 1, "the fence is released");
    await f.ticks(240);
    assert.equal(f.count("prepare"), 1, "work seen under the fence is not tried again for five minutes");
    console.log("PASS work seen under the fence keeps the Manager, releases the fence and waits five minutes");
  } finally { f.done(); }
}
{
  const f = await fixtureMover({ mismatch: "Connector @cotal-ai/connector-claude-code@0.1.0 does not match this Cotal app's version 0.2.0." });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.match(String(moveNote(f.live, f.now()).next), /does not match this Cotal app's version/, "a blocked move says why while the Manager answers");
    assert.doesNotMatch(String(moveNote(f.live, f.now()).next), /Repair/, "a Manager that answers has nothing for Repair to act on, so the note names no action");
    assert.match(String(moveNote(f.live, f.now()).next), /checks again in 5 minutes/, "the note says it is checked again by itself");
    f.state.occupied = true;
    await f.tick();
    assert.equal(moveNote(f.live, f.now()).next, undefined, "a Manager that took on an agent no longer says it is being checked");
    f.state.occupied = false;
    await f.ticks(300);
    assert.equal(f.count("prepare"), 0, "a connector mismatch never reaches the fence");
    assert.notEqual(moveNote(f.live, f.now()).next, undefined, "the next blocked attempt says why again");
    f.live.agents = { space: "demo", observedAt: "now", state: "read", agents: [{ name: "a" }] } as never;
    await f.tick();
    assert.equal(moveNote(f.live, f.now()).next, undefined, "a Manager that is no longer a candidate says nothing");
    assert.equal(f.count("stop"), 0);
    console.log("PASS the not-moved note is shown only while the Manager is a candidate that was blocked");
  } finally { f.done(); }
}

{
  const f = await fixtureMover();
  try {
    f.state.inFlight = 2;
    await f.tick(0);
    await f.ticks(600);
    assert.equal(f.count("prepare"), 0, "a start in flight (one more operation than the status read) never reaches the fence, however long it lasts");
    assert.equal(f.count("stop"), 0);
    f.state.inFlight = 1;
    await f.ticks(55);
    assert.equal(f.count("stop"), 0, "the quiet minute starts again once the start has ended");
    await f.ticks(10);
    assert.equal(f.count("stop"), 1);
    console.log("PASS a start in flight keeps the Manager for ten minutes and restarts the quiet minute when it ends");
  } finally { f.done(); }
}

{
  const f = await fixtureMover();
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("launch"), 1);
    const shown = f.seen[0]!;
    assert.equal(shown.state, "starting", "the move shows the existing starting state while the replacement launches");
    assert.equal(shown.reason, undefined, "a successful move never shows the old Manager's clean exit as the reason beside starting");
    assert.equal((shown as { restarts: number }).restarts, 1, "the restart count says a move happened");
    console.log("PASS the launch step of a move shows starting with no stale exit reason");
  } finally { f.done(); }
}

{
  const f = await fixtureMover({ refusePrepare: true });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("abort"), 1);
    assert.ok(f.resumed() >= 1, "after the mover lets go of its attempt, the daemon recomputes whether a generation operation is pending");
    console.log("PASS the mover tells the daemon to recompute its pending state after it releases the fence");
  } finally { f.done(); }
}
{
  const f = await fixtureMover();
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("stop"), 1);
    assert.ok(f.resumed() >= 1, "after the move drops its attempt for the stopped Manager, the daemon recomputes its pending state");
    console.log("PASS the mover tells the daemon to recompute its pending state after a move");
  } finally { f.done(); }
}

{
  const f = await fixtureMover({ exitDuring: "preflight", relaunchRunning: true });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("prepare"), 0, "a Manager that left while the checks ran is never fenced: the daemon is already launching its replacement");
    assert.equal(f.seenFence.whileStarting, false);
    assert.equal(f.live.stopping, false, "the mover leaves the daemon's own launch alone");
    assert.equal(f.count("stop"), 0);
    console.log("PASS a Manager that exits while the checks run is not fenced and its replacement is not stopped");
  } finally { f.done(); }
}
{
  const f = await fixtureMover({ exitDuring: "prepare" });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("stop"), 0);
    assert.equal(f.live.stopping, false);
    assert.equal(f.scheduled(), 1, "a Manager that exited while the fence was held is relaunched by the daemon's own schedule, once");
    console.log("PASS a Manager that exits inside the fence window is relaunched");
  } finally { f.done(); }
}
for (const turnedOffDuring of ["prepare", "recheck"] as const) {
  const f = await fixtureMover({ turnedOffDuring });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("prepare"), 1);
    assert.equal(f.live.child, undefined);
    assert.equal(f.scheduled(), 0, `no start is scheduled for a space that was turned off during the move's ${turnedOffDuring}`);
    assert.equal(f.live.stopping, true, "the mark of the removal stays");
    assert.equal(f.count("launch"), 0);
    console.log(`PASS a space that is turned off during the move's ${turnedOffDuring} stays off`);
  } finally { f.done(); }
}

{
  const f = await fixtureMover({ launchFails: true });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("stop"), 1);
    assert.equal(f.count("launch"), 1, "the move launches once");
    assert.equal(f.scheduled(), 1, "a launch that fails after the stop is retried once by the daemon's own schedule");
    assert.equal(f.live.view.state, "restarting", "and shows restarting with the reason, not a refusal");
    assert.match(String(f.live.view.reason), /Could not launch the hosted Manager/);
    assert.equal(f.live.starting, undefined, "the move holds no launch afterwards");
    console.log("PASS a launch that fails after the stop shows restarting and is scheduled once");
  } finally { f.done(); }
}
{
  const f = await fixtureMover({ seatsAfterPrepare: 1 });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("abort"), 1, "a start admitted before the fence is seen as a seat under it, and the fence is released");
    assert.equal(f.live.stopping, false, "the Manager takes requests again");
    assert.equal(f.count("stop"), 0);
    console.log("PASS a start admitted before the fence ends with the fence released and the Manager untouched");
  } finally { f.done(); }
}

{
  const f = await fixtureMover();
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.deepEqual([f.movingAt.prepare, f.movingAt.stop, f.movingAt.launch], [true, true, true], "the move is marked from the fence through the launch, so a start request can wait for it");
    assert.equal(f.live.moving, undefined, "and the mark is gone once the Manager answers again");
    console.log("PASS a move is marked from the fence until the Manager answers");
  } finally { f.done(); }
}
for (const [name, opts, abort] of [["a refused fence", { refusePrepare: true }, true], ["work seen under the fence", { seatsAfterPrepare: 1 }, true], ["a stop that throws", { stopThrows: true }, false], ["a launch that fails", { launchFails: true }, false]] as const) {
  const f = await fixtureMover(opts);
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.movingAt.prepare, true, `${name}: marked at the fence`);
    if (abort) assert.equal(f.movingAt.abort, true, `${name}: still marked while the fence is released, so a waiting start sees the Manager as it ends up`);
    assert.equal(f.live.moving, undefined, `${name}: the mark is cleared`);
  } finally { f.done(); }
}
console.log("PASS the mark is cleared when the fence is refused, work is seen, the stop throws or the launch fails");
{
  const f = await fixtureMover({ mismatch: "Connector @cotal-ai/connector-claude-code@0.1.0 does not match this Cotal app's version 0.2.0." });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.movingAt.prepare, undefined, "a blocked check never fences, so a start request never waits");
    assert.equal(f.live.moving, undefined);
    console.log("PASS a blocked check does not mark the Manager as moving");
  } finally { f.done(); }
}
{
  const f = await fixtureMover();
  try {
    assert.equal(await awaitMove(f.live, 20), true, "a Manager that is not moving needs no wait");
    let release!: () => void;
    f.live.moving = new Promise<void>(resolve => { release = resolve; });
    const waited = awaitMove(f.live, 5000);
    setTimeout(release, 10);
    assert.equal(await waited, true, "a move that ends inside the bound lets the start request go on");
    f.live.moving = new Promise<void>(() => {});
    assert.equal(await awaitMove(f.live, 20), false, "a move that outlasts the bound is reported, not waited for");
    f.live.moving = undefined;
    assert.equal(MOVE_WAIT_MS, 60_000, "the wait stays under the 90 second timer the service owner arms for an admitted start");
    assert.equal(MOVE_REASON, "The Manager is moving to the installed version.");
    assert.equal(MOVE_NEXT, "It starts again by itself. Run the command again if it is not answering in a minute.");
    assert.doesNotMatch(`${MOVE_REASON} ${MOVE_NEXT}`, /restart|—/, "the words tell nobody to restart anything");
    console.log("PASS a start request waits for a move up to 60 seconds, and the words after that say only what is true");
  } finally { f.done(); }
}

for (const [name, opts] of [["held", { heldDuringChecks: true, holderStopping: true }], ["closed", { closedDuringChecks: true, holderStopping: true }]] as const) {
  const f = await fixtureMover(opts);
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("prepare"), 0, `${name} when the fence is reached: nothing is fenced`);
    assert.equal(f.count("abort"), 0, `${name}: no release frame is sent for a fence that was never closed`);
    assert.equal(f.logged.filter(line => /did not confirm the end of its move check/.test(line)).length, 0, `${name}: no log line about a release that never happened`);
    assert.equal(f.live.stopping, true, `${name}: the flag the other operation set for its own stop is left alone`);
    assert.equal(f.scheduled(), 0, `${name}: the mover schedules nothing`);
  } finally { f.done(); }
}
console.log("PASS a move that finds the Manager held or closed at the fence sends nothing and touches no flag of the other operation");
{
  const f = await fixtureMover({ exitDuring: "preflight", relaunchTimer: true });
  try {
    await f.tick(0);
    const before = f.restarts();
    await f.ticks(60);
    assert.equal(f.count("abort"), 0, "a Manager that left while the checks ran gets no release frame");
    assert.equal(f.scheduled(), 0, "the daemon's own relaunch timer is already pending, so the mover schedules no second one");
    assert.equal(f.restarts(), before, "the mover counts no restart of its own");
    console.log("PASS a Manager that left during the checks with its relaunch pending is not relaunched twice");
  } finally { f.done(); }
}

{
  const f = await fixtureMover({ diskFull: true });
  try {
    await f.tick(0);
    await f.ticks(60);
    assert.equal(f.count("stop"), 1);
    assert.equal(f.count("launch"), 1, "a full disk is not tried a second time by the move");
    assert.equal(f.failedWith.length, 1, "the daemon's own handling of a failed launch ran once, with the error");
    assert.equal(f.live.stopping, false, "the Manager is not left fenced");
    assert.equal(f.live.moving, undefined, "the mark is cleared, so a start request stops waiting");
    assert.equal(f.live.starting, undefined, "the move holds no launch afterwards");
    assert.equal(f.scheduled(), 0, "the move schedules nothing of its own: the daemon's handling does");
    // The view stays "starting" after the failed launch, so later ticks return at the candidate check whatever the wait is: read the wait itself.
    assert.ok(f.live.moveRetryAt !== undefined && f.live.moveRetryAt >= f.now() + 299_000 && f.live.moveRetryAt <= f.now() + 300_000, "the five-minute wait is set from the moment the launch failed");
    console.log("PASS a full disk at the launch ends the move with the fence released, the mark cleared and five minutes of waiting");
  } finally { f.done(); }
}

{
  const id = "dt2h0i42mtow90wbhhm86dvzujuc2j1";
  const connect = `✗ could not connect to manager instance ${id}: the broker refused all 4 attempts, so nothing was sent to the manager - the space's auth service logs why it refused this connection`;
  const exchange = `✗ signed in, but the exchange for actor "cli" (view "manager-caller") was refused: manager instance ${id} is not registered`;
  assert.equal(refusedBeforeSend(connect), true, "the connection the broker refuses is a refusal before a send");
  assert.equal(refusedBeforeSend(exchange), true, "the exchange the auth service refuses is a refusal before a send");
  assert.equal(refusedBeforeSend(exchange.replace("✗ ", "")), true, "the exchange text without its leading mark is the same refusal");
  assert.equal(refusedBeforeSend("unavailable: manager is in preserving mode: it is being replaced or stopped, and takes no new requests until that is done"), false, "a typed fence refusal is a reply, not a thrown refusal, and is not matched here");
  assert.equal(refusedBeforeSend(exchange.replace("is not registered", "is not open")), false, "another gate verdict is not a gap and must fail the cell");
  assert.equal(refusedBeforeSend(exchange.replace("not registered", "not this owner's")), false, "a Manager that is not this owner's must fail the cell");
  assert.equal(refusedBeforeSend(exchange.replace('view "manager-caller"', 'view "admin"')), false, "another view must fail the cell");
  assert.equal(refusedBeforeSend(connect.replace("so nothing was sent to the manager", "so it was sent")), false, "a connection that may have sent something must fail the cell");
  assert.equal(refusedBeforeSend("deadline-exceeded: no reply from manager instance within 10000ms"), false, "a request that went out and timed out is outcome unknown and must fail the cell");
  assert.equal(refusedBeforeSend("ECONNRESET"), false, "an unrelated throw must fail the cell");
  console.log("PASS the three refusals before a send match, and no other text does");
}

{
  const flight = {} as Pick<Live, "statusFlight">;
  const child = {};
  let sent = 0;
  let release!: (value: string) => void;
  const send = () => { sent++; return new Promise<string>(resolve => { release = resolve; }); };
  const first = singleFlight(flight, child, "inst", send);
  const second = singleFlight(flight, child, "inst", send);
  assert.equal(sent, 1, "two callers at once send exactly one request");
  release("answer");
  assert.deepEqual(await Promise.all([first, second]), ["answer", "answer"], "both callers get the same result");
  assert.equal(flight.statusFlight, undefined, "the entry ends when the request settles");
  const third = singleFlight(flight, child, "inst", send);
  assert.equal(sent, 2, "a call after the first settled sends a new request");
  release("again");
  assert.equal(await third, "again");

  const failing = singleFlight(flight, child, "inst", () => Promise.reject(new Error("the Manager did not answer")));
  const joined = singleFlight(flight, child, "inst", send);
  assert.equal(sent, 2, "a caller joining a request that is going to fail sends nothing");
  await assert.rejects(failing, /did not answer/);
  await assert.rejects(joined, /did not answer/, "a rejected request rejects every caller that joined it");
  assert.equal(flight.statusFlight, undefined, "a rejected request clears the entry");

  let hold!: (value: string) => void;
  const slow = singleFlight(flight, child, "inst", () => new Promise<string>(resolve => { hold = resolve; }));
  const elsewhere = singleFlight(flight, {}, "inst", async () => "other child");
  assert.equal(await elsewhere, "other child", "a request for another child is not joined to this one");
  const otherInstance = singleFlight(flight, child, "inst-2", async () => "other instance");
  assert.equal(await otherInstance, "other instance", "a request for another instance is not joined to this one");
  hold("slow");
  assert.equal(await slow, "slow");
  assert.equal(flight.statusFlight, undefined, "the entry of a request that finished after another began is not left behind");
  console.log("PASS one status request at a time to one Manager: callers join it, it ends when it settles, a failure reaches every joiner");
}
emitSentinel({ passed: counted.cells(), failed: 0 });
