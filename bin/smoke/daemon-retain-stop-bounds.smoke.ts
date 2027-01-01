/** The time bounds of `daemon-retain-stop`, driven through the op's own state machine with short injected limits.
 *  A commit whose re-check outlasts the service's bound is refused and gives the hold back; a probe whose check
 *  outlasts its bound is answered at once, while the fence stays with the unfinished check until it settles, so a
 *  late answer is aborted exactly once by its own owner; a held handoff with no commit is released when its time
 *  runs out. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as retainStopModule from "../daemon/retain-stop.js";
import type { DaemonResponse, DaemonStatus } from "../daemon/protocol.js";
import { createSuite } from "./sentinel.mjs";
import { retainAdmission, retainedStopActivity, RetainStopBusy } from "../daemon/retain-admission.js";

const { check, finish } = createSuite();
const { createRetainStop } = retainStopModule;
// Read by name, so a bound that does not exist yet fails its own cell and not the suite.
const exported = retainStopModule as unknown as Record<string, unknown>;

type Deps = Parameters<typeof createRetainStop>[0];
type Frame = { id?: string | null; ok?: boolean; error?: { code: string; message: string } };
const status = (): DaemonStatus => ({ state: "ready", protocol: 1, pid: process.pid, version: "0.0.0-bounds", startedAt: "2026-12-20T00:00:00.000Z", uptimeMs: 0 });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

/** One service-side op with recording deps. `limits` are the injected bounds the fix adds. */
function service(opts: { prepare: () => Promise<boolean>; verify?: () => Promise<boolean>; observe?: () => Promise<{ state: "owned" }>; limits: Record<string, unknown> }) {
  const calls: string[] = [];
  const deps = {
    prepare: async () => { calls.push("prepare"); return opts.prepare(); },
    verify: async () => { calls.push("verify"); return opts.verify ? opts.verify() : true; },
    abort: () => { calls.push("abort"); },
    close: async () => { calls.push("close"); },
    // The op refuses without seat callbacks; these only record.
    holdSeats: async () => { calls.push("hold-seats"); },
    releaseSeats: async () => { calls.push("release-seats"); },
    status, refused: () => {}, log: () => {},
    // This suite drives the op on any host through the injected platform.
    platform: "win32",
    ...opts.limits,
  } as Deps;
  const op = createRetainStop(deps);
  const open = () => {
    const frames: Frame[] = [];
    let gone = false;
    const connection = op.connection({}, opts.observe ?? (async () => ({ state: "owned" as const })), () => gone, async (frame: DaemonResponse) => { frames.push(frame as unknown as Frame); });
    return {
      frames,
      probe: (id: string, holdChanges?: true) => connection.handle({ id, ...(holdChanges ? { holdChanges } : {}) }),
      commit: (id: string) => connection.handle({ id, commit: true }),
      close: () => { gone = true; connection.closed(); },
    };
  };
  return { calls, open, closing: () => op.closing(), count: (name: string) => calls.filter(call => call === name).length };
}

const reply = (frames: Frame[], id: string) => frames.find(frame => frame.id === id);

if (process.platform !== "linux") console.log("  SKIP native ownership import: Linux only");
else {
  const home = mkdtempSync(join(tmpdir(), "retain-ownership-"));
  try {
    mkdirSync(join(home, "daemon"), { mode: 0o700 });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "NODE_OPTIONS"));
    const entry = new URL("../dist/cotal.js", import.meta.url);
    const install = new URL("../dist/daemon/install.js", import.meta.url);
    const probe = join(home, "ownership.mjs");
    writeFileSync(probe, `
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { Worker } from "node:worker_threads";
      const entry = ${JSON.stringify(fileURLToPath(entry))};
      const identity = { logicalEntry: entry, loadedEntry: entry };
      Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze(identity) });
      process.env.COTAL_DAEMON_NATIVE_SERVICE = "1";
      process.env.COTAL_HOME = ${JSON.stringify(home)};
      const { observeDaemonOwnedService } = await import(${JSON.stringify(install.href)});
      const observed = await observeDaemonOwnedService(${JSON.stringify({ state: join(home, "daemon"), lock: join(home, "daemon", "daemon.lock"), socket: join(home, "daemon.sock") })});
      assert.deepEqual(observed, { state: "unknown", reason: "observation-failed" });
      const worker = new Worker(\`
        const { workerData } = require("node:worker_threads");
        Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze(workerData.identity) });
        process.argv[1] = workerData.entry;
        import(workerData.url);
      \`, { eval: true, execArgv: [], workerData: { identity, entry, url: ${JSON.stringify(entry.href)} } });
      await assert.rejects(once(worker, "exit"), /Cannot redefine property: Symbol\\(cotal\\.execution\\.identity\\)/);
    `, { mode: 0o600 });
    const child = spawnSync(process.execPath, [probe], { env: { ...env, HOME: home }, encoding: "utf8", timeout: 15_000 });
    check("native ownership loads without bootstrapping the CLI inside its worker", child.status === 0, child.stderr || child.error?.message);
  } finally { rmSync(home, { recursive: true, force: true }); }
}

{
  type Request = Parameters<typeof retainedStopActivity>[0];
  const reads = ["status", "status-watch", "spaces", "service-status", "service-disconnect-review", "logout-review", "agent-app-versions", "agent-apps", "name"] as const;
  const writes = [{ op: "spaces", refresh: true }, { op: "agent-apps", refresh: true }, { op: "name", name: "changed" }, { op: "daemon-stop", commit: true }];
  check("the shared Linux handover classification lets reads through and fences refreshes and stop",
    reads.every(op => retainedStopActivity({ op } as Request) === null) && writes.every(req => retainedStopActivity(req as Request) !== null));
}

for (const [op, words] of [["login-start", "signing in"], ["register", "registering a space"], ["space-intent", "changing a space connection"],
  ["service-disconnect", "disconnecting a space"], ["connectors-repair", "repairing connectors"], ["agent-app-install", "installing an agent app"], ["update-check", "checking for updates"]] as const) {
  const admission = retainAdmission();
  const work = deferred<void>();
  let releases = 0;
  const s = service({ prepare: async () => true, limits: { platform: "linux", async holdChanges() {
    admission.hold();
    return async () => { releases++; admission.release(); };
  } } });
  const request = { op, id: "work" } as Parameters<typeof admission.track>[0];
  let replies = 0;
  const connection = { write: async () => {}, replyTask() { replies++; } } as unknown as Parameters<typeof admission.track>[1];
  admission.track(request, connection, (_request, accepted) => {
    if (op === "login-start") accepted.background!(work.promise);
    else accepted.replyTask(work.promise);
  });
  if (op === "login-start") check("a tracked device sign-in does not register a finite reply on the connection", replies === 0);
  const busy = s.open();
  busy.probe("busy");
  await pause(15);
  const response = reply(busy.frames, "busy");
  check(`Linux refuses while ${op} is accepted`, response?.error?.code === "HANDOFF_BUSY" && response.error.message.includes(words) && s.count("prepare") === 0, response);
  work.resolve();
  await pause(15);
  const available = s.open();
  available.probe("available");
  await pause(15);
  let admitted = false;
  admission.track(request, connection, () => { admitted = true; });
  available.close();
  await pause(15);
  let reopened = false;
  admission.track(request, connection, () => { reopened = true; });
  check(`Linux ${op} control holds then reopens admission`, reply(available.frames, "available")?.ok === true && !admitted && reopened && releases === 1 && s.count("close") === 0, { releases, admitted, reopened });
}

{
  const s = service({ prepare: async () => true, limits: { platform: "linux", holdChanges: async () => { throw new RetainStopBusy("working on an update"); } } });
  const a = s.open();
  a.probe("updater");
  await pause(15);
  check("Linux refuses a busy automatic updater", reply(a.frames, "updater")?.error?.code === "HANDOFF_BUSY" && s.count("hold-seats") === 0, a.frames);
}

{
  const s = service({ prepare: async () => true, verify: () => new Promise<boolean>(() => {}), limits: { commitBoundMs: 50 } });
  const a = s.open();
  a.probe("p");
  await pause(20);
  a.commit("c");
  await pause(200);
  const answer = reply(a.frames, "c");
  check("f1-commit: a commit whose re-check outlasts the service's bound is refused, says the check did not finish in N seconds, releases the hold and does not close",
    answer?.ok === false && answer.error?.code === "HANDOFF_CHANGED" && /did not finish in \d+ seconds?/.test(answer.error.message)
      && !/changed/.test(answer.error.message) && s.count("abort") === 1 && s.count("close") === 0, { answer, calls: s.calls });
}

{
  const helper = readFileSync(new URL("../../desktop/src-tauri/installers/service-update.mjs", import.meta.url), "utf8");
  const timeouts = /\? 70_000 : 25_000\)/.exec(helper) ? { probe: 70_000, commit: 25_000 } : undefined;
  const commitBound = exported.RETAIN_COMMIT_BOUND_MS, probeBound = exported.RETAIN_PROBE_BOUND_MS, stopBound = exported.STOP_PROBE_BOUND_MS;
  check("f1-order: the service's commit bound is below setup's 25 s commit wait, and its probe bound below setup's 70 s probe wait",
    timeouts !== undefined && typeof commitBound === "number" && typeof probeBound === "number"
      && commitBound > 0 && commitBound < timeouts.commit && probeBound > 0 && probeBound < timeouts.probe, { timeouts, commitBound, probeBound });
  const look = Number(/reason: "observation-timeout" \}\), (\d+)_000\)/.exec(readFileSync(new URL("../daemon/install.ts", import.meta.url), "utf8"))?.[1]) * 1000;
  check("f1-order: an ordinary stop's probe gets the whole of one look, and is answered before setup stops waiting",
    timeouts !== undefined && typeof stopBound === "number" && look > 0 && stopBound > look && stopBound < timeouts.probe, { timeouts, look, stopBound });
}

{
  const late = deferred<boolean>();
  const s = service({ prepare: () => late.promise, limits: { probeBoundMs: 50 } });
  const a = s.open(), b = s.open();
  a.probe("p1");
  await pause(150);
  const answered = reply(a.frames, "p1");
  const abortsBefore = s.count("abort");
  b.probe("p2");
  await pause(50);
  const second = reply(b.frames, "p2");
  late.resolve(true);
  await pause(50);
  check("f1-probe-true-late: a probe past its bound is refused at once, and the check that answers true later is aborted exactly once, after it answers",
    answered?.ok === false && abortsBefore === 0 && s.count("abort") === 1, { answered, abortsBefore, calls: s.calls });
  check("f1-probe-second: a probe while an earlier check is still running is refused, saying an earlier check has not finished",
    second?.ok === false && /earlier check has not finished/.test(second.error?.message ?? "") && s.count("prepare") === 1, { second, calls: s.calls });
}

{
  const late = deferred<boolean>();
  const s = service({ prepare: () => late.promise, limits: { probeBoundMs: 50 } });
  const a = s.open();
  a.probe("p");
  await pause(150);
  const answered = reply(a.frames, "p");
  late.resolve(false);
  await pause(50);
  check("f1-probe-false-late: a probe past its bound is refused at once, and a check that later answers false adds no abort of its own",
    answered?.ok === false && s.count("abort") === 0, { answered, calls: s.calls });
}

{
  const s = service({ prepare: async () => true, limits: { holdMs: 50 } });
  const a = s.open();
  a.probe("p");
  await pause(150);
  const released = s.count("abort");
  a.commit("c");
  await pause(50);
  const answer = reply(a.frames, "c");
  check("f3a: a held handoff with no commit is released when its time runs out, and a later commit is refused HANDOFF_NOT_HELD",
    reply(a.frames, "p")?.ok === true && released === 1 && answer?.ok === false && answer.error?.code === "HANDOFF_NOT_HELD" && s.count("close") === 0, { answer, calls: s.calls });
}

{
  const late = deferred<boolean>();
  const s = service({ prepare: () => late.promise, limits: {} });
  const a = s.open();
  a.probe("p");
  await pause(20);
  a.close();
  late.resolve(true);
  await pause(50);
  check("f3b: a connection that closes while its check is still running gives the handoff back exactly once, after the check answers",
    s.count("abort") === 1 && !a.frames.some(frame => frame.ok === true) && s.count("close") === 0, { frames: a.frames, calls: s.calls });
}

{
  const s = service({ prepare: async () => true, observe: () => new Promise(() => {}), limits: { probeBoundMs: 50 } });
  const a = s.open();
  a.probe("p");
  await pause(100);
  const answer = reply(a.frames, "p");
  check("o1: a launch-provenance read that outlasts the probe's bound is refused DEPENDENCY_UNAVAILABLE at the bound, and no check of the Managers starts",
    answer?.ok === false && answer.error?.code === "DEPENDENCY_UNAVAILABLE"
      && /launch provenance did not finish in \d+ seconds?; it was not stopped/.test(answer.error.message) && s.count("prepare") === 0, { answer, calls: s.calls });
}

{
  const s = service({ prepare: () => new Promise(() => {}), observe: () => pause(30).then(() => ({ state: "owned" as const })), limits: { probeBoundMs: 60 } });
  const a = s.open();
  a.probe("p");
  await pause(80);
  const answer = reply(a.frames, "p");
  check("o2: the probe's bound covers the provenance read and the check together, so a slow read leaves the check only the rest of it",
    answer?.ok === false && s.count("prepare") === 1, { answer, calls: s.calls });
}

{
  const s = service({ prepare: async () => true, observe: () => pause(100).then(() => ({ state: "owned" as const })), limits: { probeBoundMs: 50 } });
  const a = s.open();
  a.probe("p");
  await pause(200);
  check("o3: a provenance read that finishes after the probe was answered never starts the check of the Managers",
    reply(a.frames, "p")?.ok === false && s.count("prepare") === 0 && s.count("abort") === 0, { frames: a.frames, calls: s.calls });
}

{
  const s = service({ prepare: async () => true, limits: { platform: "darwin" } });
  const a = s.open();
  a.probe("p");
  await pause(50);
  const answer = reply(a.frames, "p");
  check("P1: macOS refuses HANDOFF_UNAVAILABLE before checking the Managers when the service can't hold changes",
    answer?.ok === false && answer.error?.code === "HANDOFF_UNAVAILABLE" && /cannot hold changes/.test(answer.error.message) && s.count("prepare") === 0, { answer, calls: s.calls });
}

for (const stopped of [true, false]) {
  let changes = "free";
  const s = service({ prepare: async () => true, limits: { platform: "darwin", holdMs: 500, holdChanges: async () => { changes = "held"; return async () => { changes = "free"; }; } } });
  const a = s.open();
  a.probe("p");
  await pause(50);
  const verified = s.count("verify");
  a.commit("c");
  await pause(1000);
  check(`P2: a macOS commit checks the Managers again, leaves the service running and keeps the hold past its time (${stopped ? "then stopped by launchd" : "then the requester leaves"})`,
    reply(a.frames, "p")?.ok === true && reply(a.frames, "c")?.ok === true && s.count("verify") === verified + 1 && changes === "held" && s.count("close") === 0 && s.count("release-seats") === 0 && s.count("abort") === 0, { frames: a.frames, calls: s.calls, changes });
  if (stopped) s.closing();
  a.close();
  await pause(50);
  if (stopped) check("P3: a stop that keeps the Managers commits the hold, so the closing connection gives no seat back",
    s.count("release-seats") === 0 && s.count("abort") === 0 && changes === "held", { calls: s.calls, changes });
  else check("P3 control: without a stop, the closing connection gives everything back",
    s.count("release-seats") === 1 && s.count("abort") === 1 && changes === "free", { calls: s.calls, changes });
}

{
  let changes = "free";
  const s = service({ prepare: async () => true, limits: { platform: "darwin", holdMs: 50, holdChanges: async () => { changes = "held"; return async () => { changes = "free"; }; } } });
  const a = s.open();
  a.probe("p");
  await pause(200);
  const free = changes;
  a.commit("c");
  await pause(50);
  const commit = reply(a.frames, "c");
  check("P4: a macOS hold that ran out takes changes again, and its late commit is refused HANDOFF_NOT_HELD",
    reply(a.frames, "p")?.ok === true && free === "free" && commit?.ok === false && commit.error?.code === "HANDOFF_NOT_HELD" && changes === "free" && s.count("close") === 0, { frames: a.frames, calls: s.calls, changes });
}

for (const asked of [true, false]) {
  let changes = "free";
  const s = service({ prepare: async () => true, limits: { platform: "win32", holdChanges: async () => { changes = "held"; return async () => { changes = "free"; }; } } });
  const a = s.open(), b = s.open();
  a.probe("p", asked || undefined);
  await pause(50);
  b.probe("q", asked || undefined);
  await pause(50);
  const second = reply(b.frames, "q")?.error?.code, checks = s.count("verify");
  if (asked) check("P5: on Windows a requester that asks for it holds changes too, checks the Managers again and makes another one wait",
    reply(a.frames, "p")?.ok === true && changes === "held" && checks === 1 && second === "HANDOFF_BUSY", { frames: a.frames, second, calls: s.calls, changes });
  else check("P5 control: on Windows setup's request leaves changes alone",
    reply(a.frames, "p")?.ok === true && changes === "free" && checks === 0 && second === "HANDOFF_UNAVAILABLE", { frames: a.frames, second, calls: s.calls, changes });
  a.commit("c");
  await pause(50);
  check(`P6: a commit on Windows closes the service with every hold kept (${asked ? "with" : "without"} changes held)`,
    reply(a.frames, "c")?.ok === true && s.count("close") === 1 && s.count("release-seats") === 0 && changes === (asked ? "held" : "free"), { frames: a.frames, calls: s.calls, changes });
}

finish();
