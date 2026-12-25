import { spawn, type ChildProcessByStdio } from "node:child_process";
import { constants } from "node:os";
import type { Readable } from "node:stream";
import { SpawnRefused, type AgentHandle, type LaunchSpec } from "@cotal-ai/core";
import { ConnectorDiagnosticReader, GRACE_MS, preferSeatForOomKill } from "@cotal-ai/seat";
import { WindowsSeatStop } from "./windows-stop.js";

/** How long an exited controller's output may stay open before its exit is reported without it. */
const OUTPUT_GRACE_MS = 1_000;

/** The direct runtime owns one connector controller. On Linux its native child inherits this process
 *  group; on Windows its whole process tree is ended through the handles {@link WindowsSeatStop} holds. */
export function spawnHeadless(name: string, spec: LaunchSpec, cwd: string): AgentHandle {
  const windows = process.platform === "win32";
  if ((!windows && process.platform !== "linux") || spec.confirm !== undefined) {
    throw new SpawnRefused("A headless connector needs the direct Linux or Windows runtime and cannot answer terminal prompts.");
  }
  const child = spawn(spec.command, spec.args, { cwd, env: spec.env ?? {}, detached: !windows, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  if (windows) return windowsHandle(name, child);
  const diagnostic = new ConnectorDiagnosticReader();
  let exit: ReturnType<NonNullable<AgentHandle["exitInfo"]>>;
  let force: NodeJS.Timeout | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once("close", (code, signal) => {
      clearTimeout(force);
      exit ??= { code: code ?? undefined, signal: signal ? constants.signals[signal] : undefined, diagnostic: diagnostic.read() };
      resolve();
    });
  });
  child.once("error", () => { exit = { diagnostic: "The headless connector controller could not start." }; });
  child.once("spawn", () => { if (child.pid !== undefined) preferSeatForOomKill(child.pid); });
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.setEncoding("utf8");
    pipe.on("data", (data: string) => diagnostic.push(data));
  }
  const kill = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  return {
    name, kind: "pty", headless: true, pid: child.pid,
    status: () => exit === undefined ? "running" : "exited",
    exitInfo: () => exit,
    startupOutcome: () => "pending",
    waitForExit: () => exited,
    stop: (opts) => {
      if (exit !== undefined) return;
      if (opts?.graceful === false) { kill("SIGKILL"); return; }
      if (force) return;
      child.kill("SIGTERM");
      force = setTimeout(() => kill("SIGKILL"), GRACE_MS);
      force.unref();
    },
    ...NO_TERMINAL,
  };
}

const NO_TERMINAL: Pick<AgentHandle, "interrupt" | "attach"> = {
  interrupt: () => { throw new Error("Use the agent endpoint to interrupt a structured turn."); },
  attach: () => { throw new Error("A structured seat has no terminal to attach."); },
};

/** Windows sends no signal a controller could answer, so a stop gives it the grace after the Manager's
 *  own request on its control socket, then ends every process it started. A controller that ends by
 *  itself can leave some of them behind, and they get the same grace and the same end. Either way the
 *  exit is reported only once each of them is proven gone. */
function windowsHandle(name: string, child: ChildProcessByStdio<null, Readable, Readable>): AgentHandle {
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
