import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRuntime, type RuntimeExecution } from "./runtime/index.js";
import type { ConnectorExecution } from "./execution-connector.js";
import { executorChannel } from "./executor-channel.js";
import { executorConnectorClient, executorConnectors } from "./executor-connectors.js";
import { executorRuntimeClient, executorRuntimes } from "./executor-runtime.js";
import { bindHostedConnectorVersion, executionIdentity } from "@cotal-ai/workspace";

export type HostedExecution = ConnectorExecution & RuntimeExecution;

const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** A Linux hosted Manager starts one executor in its native unit and owns that process for the
 * lifetime of the front. Node's inherited IPC descriptor is the only control route. */
export async function startHostedExecutor(space: string, version: string, log: { stdout: (text: string, end?: boolean) => void; stderr: (text: string, end?: boolean) => void }): Promise<HostedExecution> {
  const identity = executionIdentity();
  if (!identity) throw new Error("Hosted Manager executor requires a verified installed runtime");
  const env = { ...process.env };
  // The execution process has no update-writer capability. The front owns the service identity.
  for (const key of Object.keys(env)) if (/^COTAL_(UPDATE_CLOSURE_|DAEMON_WORKER_|DAEMON_NATIVE_SERVICE$)/.test(key)) delete env[key];
  const child = fork(join(dirname(identity.loadedEntry), "daemon", "manager-executor-entry.js"), [], {
    stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "advanced", execArgv: process.execArgv, env,
  });
  child.stdout!.setEncoding("utf8").on("data", log.stdout).once("end", () => log.stdout("", true));
  child.stderr!.setEncoding("utf8").on("data", log.stderr).once("end", () => log.stderr("", true));
  const channel = executorChannel((frame, done) => { child.send(frame, done); }, () => child.kill("SIGKILL"));
  const runtime = executorRuntimeClient(channel.call, error => console.error(`Manager executor: ${error instanceof Error ? error.message : String(error)}`));
  let ready = false;
  let reportedExit = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const watch = () => {
    watchdog = setTimeout(() => { void channel.call("probe").then(watch, () => child.kill("SIGKILL")); }, 5_000).unref();
  };
  const closed = () => {
    clearTimeout(watchdog);
    channel.close(new Error("The hosted Manager executor exited"));
    if (!ready || reportedExit) return;
    reportedExit = true;
    console.error("The hosted Manager executor stopped answering. The Manager will exit; its native service will supervise the next start.");
    // Existing local PTYs belong to this executor. Without it the front cannot attest an exit
    // or keep serving the old handles. Exit the native unit rather than retry an unknown effect.
    process.exit(1);
  };
  child.once("error", error => channel.close(error));
  child.once("disconnect", closed);
  child.once("exit", closed);
  child.on("message", frame => channel.receive(frame, () => { throw new Error("Manager executor cannot call its front"); }, event => runtime.receive(event as Parameters<typeof runtime.receive>[0])));
  try {
    const boot = await channel.call("boot", space, identity) as { pid: number; version: string; runtime: Parameters<typeof runtime.runtime>[0] };
    if (boot.pid !== child.pid || boot.version !== version) throw new Error("The hosted Manager executor did not confirm its PID and version");
    ready = true;
    watch();
    console.error(`manager execution: front pid ${process.pid} version ${VERSION}; executor pid ${boot.pid} version ${boot.version}`);
    return { ...executorConnectorClient(channel.call), defaultRuntime: runtime.runtime(boot.runtime), loadRuntime: runtime.loadRuntime };
  } catch (error) {
    child.kill("SIGTERM");
    throw new Error(`The hosted Manager executor could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function serveHostedExecutor(): void {
  if (process.platform !== "linux" || !process.connected || !process.send) throw new Error("Missing Linux hosted Manager executor parent");
  const send = process.send.bind(process);
  let runtime: ReturnType<typeof executorRuntimes> | undefined;
  const channel = executorChannel((frame, done) => { send(frame, done); }, error => {
    console.error(error.message);
    process.exit(1);
  });
  const connectors = executorConnectors(VERSION);
  process.once("disconnect", () => {
    try { runtime?.stop(); } finally { process.exit(0); }
  });
  process.on("message", frame => channel.receive(frame, (method, args) => {
    if (method === "boot") {
      const [space, identity] = args;
      if (runtime || typeof space !== "string" || !identity || typeof identity !== "object") throw new Error("Invalid Manager executor boot");
      Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze(identity) });
      const entry = executionIdentity();
      if (!entry) throw new Error("Manager executor has no installed identity");
      process.argv[1] = entry.loadedEntry;
      bindHostedConnectorVersion(VERSION);
      runtime = executorRuntimes(space, VERSION, createRuntime("pty", `cotal-${space}`), channel.event, channel.terminalEvent);
      return { pid: process.pid, version: VERSION, runtime: runtime.facts };
    }
    if (!runtime) throw new Error("Manager executor has not booted");
    return method.startsWith("connector") || method === "retirement-discard" ? connectors(method, args) : runtime.invoke(method, args);
  }, () => { throw new Error("Manager executor parent cannot publish events"); }));
}
