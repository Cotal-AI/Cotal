/** The time bounds of `daemon-retain-stop`, driven through the op's own state machine with short injected limits.
 *  A commit whose re-check outlasts the service's bound is refused and gives the hold back; a probe whose check
 *  outlasts its bound is answered at once, while the fence stays with the unfinished check until it settles, so a
 *  late answer is aborted exactly once by its own owner; a held handoff with no commit is released when its time
 *  runs out. */
import { readFileSync } from "node:fs";
import * as retainStopModule from "../daemon/retain-stop.js";
import type { DaemonResponse, DaemonStatus } from "../daemon/protocol.js";
import { createSuite } from "./sentinel.mjs";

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
    // The op runs only on Windows; this suite drives it on any host through the injected platform.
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
      probe: (id: string) => connection.handle({ id }),
      commit: (id: string) => connection.handle({ id, commit: true }),
      close: () => { gone = true; connection.closed(); },
    };
  };
  return { calls, open, count: (name: string) => calls.filter(call => call === name).length };
}

const reply = (frames: Frame[], id: string) => frames.find(frame => frame.id === id);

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
  const commitBound = exported.RETAIN_COMMIT_BOUND_MS, probeBound = exported.RETAIN_PROBE_BOUND_MS;
  check("f1-order: the service's commit bound is below setup's 25 s commit wait, and its probe bound below setup's 70 s probe wait",
    timeouts !== undefined && typeof commitBound === "number" && typeof probeBound === "number"
      && commitBound > 0 && commitBound < timeouts.commit && probeBound > 0 && probeBound < timeouts.probe, { timeouts, commitBound, probeBound });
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
  const s = service({ prepare: async () => true, limits: { platform: "linux" } });
  const a = s.open();
  a.probe("p");
  await pause(50);
  const answer = reply(a.frames, "p");
  check("P1: on any platform but Windows the probe is refused HANDOFF_UNAVAILABLE by name, before any check of the Managers",
    answer?.ok === false && answer.error?.code === "HANDOFF_UNAVAILABLE" && /only on Windows/.test(answer.error.message) && s.count("prepare") === 0, { answer, calls: s.calls });
}

finish();
