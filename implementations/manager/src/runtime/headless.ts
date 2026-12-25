import { spawn } from "node:child_process";
import { constants } from "node:os";
import { SpawnRefused, type AgentHandle, type LaunchSpec } from "@cotal-ai/core";
import { ConnectorDiagnosticReader, GRACE_MS, preferSeatForOomKill } from "@cotal-ai/seat";

/** The direct runtime owns one connector controller. Its native child inherits this process group. */
export function spawnHeadless(name: string, spec: LaunchSpec, cwd: string): AgentHandle {
  if (process.platform !== "linux" || spec.confirm !== undefined) {
    throw new SpawnRefused("A headless connector needs the direct Linux runtime and cannot answer terminal prompts.");
  }
  const child = spawn(spec.command, spec.args, { cwd, env: spec.env ?? {}, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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
    interrupt: () => { throw new Error("Use the agent endpoint to interrupt a structured turn."); },
    attach: () => { throw new Error("A structured seat has no terminal to attach."); },
  };
}
