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
 *  own request on its control socket, then ends every process it started. A stop is over only once
 *  each of them is proven gone, as for a terminal seat. */
function windowsHandle(name: string, child: ChildProcessByStdio<null, Readable, Readable>): AgentHandle {
  const diagnostic = new ConnectorDiagnosticReader();
  let exit: ReturnType<NonNullable<AgentHandle["exitInfo"]>>;
  const seatStop = new WindowsSeatStop(() => child.pid ?? 0);
  const waiting = new Set<{ resolve(): void; reject(error: unknown): void }>();
  let proof: Promise<void> | undefined;
  let proven = false;
  const settle = (failed?: { error: unknown }): void => {
    for (const waiter of waiting) { waiting.delete(waiter); if (failed) waiter.reject(failed.error); else waiter.resolve(); }
  };
  const ended = (code?: number | null, words = diagnostic.read()): void => {
    if (exit !== undefined) return;
    exit = { code: code ?? undefined, ...(words ? { diagnostic: words } : {}) };
    if (!proof) { seatStop.close(); settle(); }
  };
  const gone = new Promise<void>((resolve) => {
    child.once("exit", (code) => {
      seatStop.onProcessExit();
      resolve();
      // A process the controller left behind can hold its output open.
      setTimeout(() => ended(code), OUTPUT_GRACE_MS).unref();
    });
    child.once("close", (code) => { resolve(); ended(code); });
    child.once("error", () => { seatStop.onProcessExit(); resolve(); ended(undefined, "The headless connector controller could not start."); });
  });
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.setEncoding("utf8");
    pipe.on("data", (data: string) => { seatStop.capture(); diagnostic.push(data); });
  }
  return {
    name, kind: "pty", headless: true, pid: child.pid,
    status: () => exit === undefined || (proof && !proven) ? "running" : "exited",
    exitInfo: () => exit,
    startupOutcome: () => "pending",
    waitForExit: () => {
      if (proven || (exit !== undefined && !proof)) return Promise.resolve();
      return proof ?? new Promise<void>((resolve, reject) => { waiting.add({ resolve, reject }); });
    },
    stop: (opts) => {
      if (proven || (exit !== undefined && !proof)) return;
      const next = seatStop.stop(opts?.graceful === false ? 0 : GRACE_MS, 9_000, () => gone);
      if (next === proof) return;
      proof = next;
      void next.then(() => { proven = true; settle(); }, (error: unknown) => { if (proof === next) settle({ error }); });
    },
    ...NO_TERMINAL,
  };
}
