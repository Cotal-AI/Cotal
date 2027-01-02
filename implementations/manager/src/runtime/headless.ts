import { spawn, type ChildProcessByStdio } from "node:child_process";
import { constants } from "node:os";
import type { Readable } from "node:stream";
import { SpawnRefused, type AgentHandle } from "@cotal-ai/core";
import { ConnectorDiagnosticReader, EndingNote, GRACE_MS, preferSeatForOomKill } from "@cotal-ai/seat";
import { markProcessBound, runEnding, type EndingLaunch } from "../seat-ending.js";
import { WindowsSeatStop } from "./windows-stop.js";
import { withOriginalGroup } from "./stopped-processes.js";
import { headlessGroupStop, HeadlessGroupStop } from "./headless-group-stop.js";
import type { PtyWorkScopes } from "./work-scope.js";
import { setTimeout as delay } from "node:timers/promises";

/** How long an exited controller's output may stay open before its exit is reported without it. */
const OUTPUT_GRACE_MS = 1_000;

/** The direct runtime owns one connector controller. On Linux its native child inherits this process
 *  group; on Windows its whole process tree is ended through the handles {@link WindowsSeatStop} holds. */
export function spawnHeadless(name: string, spec: EndingLaunch, cwd: string, scopes?: PtyWorkScopes): AgentHandle {
  const windows = process.platform === "win32";
  if ((!windows && process.platform !== "linux" && process.platform !== "darwin") || spec.confirm !== undefined) {
    throw new SpawnRefused("A headless connector needs the direct runtime and cannot answer terminal prompts.");
  }
  const work = scopes?.prepare(spec, cwd);
  const child = spawn(work?.command ?? spec.command, work?.args ?? spec.args, { cwd: work?.cwd ?? cwd, env: work?.env ?? spec.env ?? {}, detached: !windows, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  if (work) {
    child.once("error", () => {});
    try { work.record(child.pid); }
    catch (error) {
      EndingNote.requested(spec[runEnding], "failed-placement");
      child.kill("SIGKILL");
      throw error;
    }
  }
  const closeWork = work && scopes?.closesOnStop ? () => scopes.close(work.reference) : undefined;
  if (windows && !closeWork) return markProcessBound(windowsHandle(name, child, spec));
  const diagnostic = new ConnectorDiagnosticReader();
  let exit: ReturnType<NonNullable<AgentHandle["exitInfo"]>>;
  const group = child.pid === undefined || process.platform !== "linux" ? undefined : new HeadlessGroupStop(child.pid);
  /** The latest stop. A failed one stays, because the controller's own exit doesn't prove the end of its work. */
  let stopping: Promise<void> | undefined;
  let stopActive = false;
  let stopVerified = false;
  let outputTimer: NodeJS.Timeout | undefined;
  let force: NodeJS.Timeout | undefined;
  /** For a Mac without work containers: ends the group this controller leads, while it still leads it. */
  const killGroup = (): void => {
    if (child.pid === undefined || exit !== undefined) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  child.once("exit", (code, signal) => {
    exit = { code: code ?? undefined, signal: signal ? constants.signals[signal] : undefined, diagnostic: diagnostic.read() };
    clearTimeout(force);
    group?.onExit();
    outputTimer = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, OUTPUT_GRACE_MS);
    outputTimer.unref();
  });
  const exited = new Promise<void>((resolve) => {
    child.once("close", (code, signal) => {
      clearTimeout(outputTimer);
      const last = diagnostic.read();
      if (exit === undefined) exit = { code: code ?? undefined, signal: signal ? constants.signals[signal] : undefined, diagnostic: last };
      else if (last) exit.diagnostic = last;
      resolve();
    });
  });
  child.once("error", () => { exit = { diagnostic: "The headless connector controller could not start." }; });
  child.once("spawn", () => { if (child.pid !== undefined) preferSeatForOomKill(child.pid); });
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.setEncoding("utf8");
    pipe.on("data", (data: string) => diagnostic.push(data));
  }
  return markProcessBound(withOriginalGroup<AgentHandle & { [headlessGroupStop]?: HeadlessGroupStop }>({
    name, kind: "pty", headless: true, pid: child.pid,
    [headlessGroupStop]: group,
    ...(work ? { workReference: work.reference } : {}),
    status: () => exit === undefined || (stopping !== undefined && !stopVerified) ? "running" : "exited",
    exitInfo: () => exit,
    startupOutcome: () => "pending",
    waitForExit: () => stopping ?? exited,
    stop: (opts) => {
      if (!closeWork && !group) {
        if (opts?.graceful === false) { killGroup(); return; }
        if (exit !== undefined || force) return;
        child.kill("SIGTERM");
        force = setTimeout(killGroup, GRACE_MS);
        force.unref();
        return;
      }
      if (closeWork && (stopVerified || stopActive)) return;
      const close = closeWork ? async () => {
        if (opts?.graceful !== false && exit === undefined) await Promise.race([exited, delay(GRACE_MS)]);
        await closeWork();
      } : async () => group!.stop(opts?.graceful !== false, () => { child.kill("SIGTERM"); });
      stopActive = true;
      const attempt = Promise.all([close(), exited]).then(() => { stopVerified = true; });
      stopping = attempt;
      void attempt.catch(() => {}).finally(() => { if (stopping === attempt) stopActive = false; });
    },
    ...NO_TERMINAL,
  }, child.pid));
}

const NO_TERMINAL: Pick<AgentHandle, "interrupt" | "attach"> = {
  interrupt: () => { throw new Error("Use the agent endpoint to interrupt a structured turn."); },
  attach: () => { throw new Error("A structured seat has no terminal to attach."); },
};

/** Windows sends no signal a controller could answer, so a stop gives it the grace after the Manager's
 *  own request on its control socket, then ends every process it started. A controller that ends by
 *  itself can leave some of them behind, and they get the same grace and the same end. Either way the
 *  exit is reported only once each of them is proven gone. */
function windowsHandle(name: string, child: ChildProcessByStdio<null, Readable, Readable>, spec: EndingLaunch): AgentHandle {
  const diagnostic = new ConnectorDiagnosticReader();
  let exit: ReturnType<NonNullable<AgentHandle["exitInfo"]>>;
  const seatStop = new WindowsSeatStop(() => child.pid ?? 0);
  const waiting = new Set<{ resolve(): void; reject(error: unknown): void }>();
  /** The attempt that is under way, or the last one where a stop was asked for. */
  let proof: Promise<void> | undefined;
  let proven = false;
  let stopAsked = false;
  const settle = (failed?: { error: unknown }): void => {
    for (const waiter of waiting) { waiting.delete(waiter); if (failed) waiter.reject(failed.error); else waiter.resolve(); }
  };
  let gone!: () => void;
  const reported = new Promise<void>((resolve) => { gone = resolve; });
  const ended = (code?: number | null, words = diagnostic.read()): void => {
    if (exit !== undefined) return;
    exit = { code: code ?? undefined, ...(words ? { diagnostic: words } : {}) };
    gone();
  };
  const prove = (graceMs: number): Promise<void> => {
    const next = seatStop.stop(graceMs, 9_000, () => reported);
    if (next === proof) return next;
    proof = next;
    void next.then(() => { proven = true; settle(); }, (error: unknown) => {
      if (proof !== next) return;
      // Nobody asked for this end, so nobody tries again: the exit is told, and whoever waits for its proof starts another attempt.
      if (!stopAsked) proof = undefined;
      settle({ error });
    });
    return next;
  };
  child.once("exit", (code) => {
    EndingNote.unasked(spec[runEnding], "unexplained", "windows-seat-root-exit", Date.now());
    seatStop.onProcessExit();
    // A process the controller left behind can hold its output open.
    setTimeout(() => ended(code), OUTPUT_GRACE_MS).unref();
    prove(GRACE_MS);
  });
  child.once("close", (code) => { if (child.pid !== undefined) ended(code); });
  child.once("error", () => {
    if (child.pid !== undefined) return;
    // Nothing started, so there is nothing to prove.
    proven = true;
    seatStop.onProcessExit();
    seatStop.close();
    ended(undefined, "The headless connector controller could not start.");
    settle();
  });
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.setEncoding("utf8");
    pipe.on("data", (data: string) => { seatStop.capture(); diagnostic.push(data); });
  }
  return {
    name, kind: "pty", headless: true, pid: child.pid,
    status: () => exit === undefined || (proof !== undefined && !proven) ? "running" : "exited",
    exitInfo: () => exit,
    startupOutcome: () => "pending",
    waitForExit: () => {
      if (proven) return Promise.resolve();
      if (proof) return proof;
      return exit === undefined ? new Promise<void>((resolve, reject) => { waiting.add({ resolve, reject }); }) : prove(GRACE_MS);
    },
    stop: (opts) => {
      if (proven) return;
      stopAsked = true;
      prove(opts?.graceful === false ? 0 : GRACE_MS);
    },
    ...NO_TERMINAL,
  };
}
