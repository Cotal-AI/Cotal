/** The whole computer pauses while a command waits for the background service's reply. The service is stopped first, so it can
 *  accept and answer nothing; `cotal daemon status --json` is started and connects into the listen backlog, writes its request and
 *  waits; then it is stopped too and both are held past the command's 20 s reply limit, and continued, the command first. With a
 *  wall-clock limit the command's overdue timeout fires before the service can answer; counting only the time the command ran, the
 *  answer arrives well inside the limit. Processes are the ones the rig recorded: the service's main process as its service manager
 *  reports it, with its process tree, and the command the cell started. Test-only. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import "@cotal-ai/smoke-kit";
import { check, startRig, type Cell, type Rig } from "./old-release-update.js";
import type { Pair } from "./old-release-update-next.js";
import { servicePid, tree } from "./update-freeze.js";

const REPLY_TIMEOUT = "timed out waiting for the daemon's reply";
const HOLD_MS = 40_000;
/** How long the command may take to start and connect before the case is not reached. */
const CONNECT_WAIT_MS = 30_000;
/** After the connection shows, the command's connect callback, its peer checks and its request run in the same turn of its event
 *  loop; this much idle time lets them run before it is stopped, so it is stopped inside its reply wait. */
const SETTLE_MS = 300;

type Run = { child: ChildProcess; out(): string; exit?: number | null; signal?: NodeJS.Signals | null; ended: Promise<void> };

/** Start the command with its output in a file of the rig's own folder and no pipes: Node gives a child's pipes as connected Unix
 *  socket pairs (libuv uv_socketpair), so with pipes the command would hold two connected Unix sockets from its first instant. */
function start(rig: Rig, argv: string[]): Run {
  const path = join(rig.root, `reply-freeze-${Date.now()}.out`);
  const fd = openSync(path, "w", 0o600);
  let child: ChildProcess;
  try { child = spawn(join(rig.prefix, "bin/cotal"), argv, { cwd: join(rig.root, "project"), env: rig.env, stdio: ["ignore", fd, fd] }); }
  finally { closeSync(fd); }
  const run = { child, out: () => { try { return readFileSync(path, "utf8"); } catch { return ""; } } } as Run;
  run.ended = new Promise(done => child.once("close", (exit, signal) => { run.exit = exit; run.signal = signal; done(); }));
  return run;
}

function signalAll(pids: readonly number[], signal: NodeJS.Signals): number {
  let sent = 0;
  // Only a recorded process: never 0 (the process group) or a negative pid (a group, or every process with -1).
  for (const pid of pids) { if (!Number.isSafeInteger(pid) || pid <= 0) continue; try { process.kill(pid, signal); sent++; } catch { /* ended meanwhile */ } }
  return sent;
}

/** The connected Unix stream sockets `pid` holds, read for that pid only: Linux `ss -x -p` rows in state ESTAB that name the pid;
 *  macOS `lsof -a -p <pid> -U` rows. A client row names no path on either system (the path is on the listener's side). The command
 *  is started with no pipes, so it holds none at first sight, and the one that appears is its connection to the service. */
function unixConnections(pid: number): string[] {
  if (process.platform === "linux")
    return (spawnSync("ss", ["-x", "-p"], { encoding: "utf8" }).stdout ?? "").split("\n").filter(row => /\bESTAB\b/.test(row) && row.includes(`pid=${pid},`));
  return (spawnSync("lsof", ["-a", "-p", String(pid), "-U"], { encoding: "utf8" }).stdout ?? "").split("\n").slice(1).filter(Boolean);
}

function jsonResult(text: string): unknown {
  try { return JSON.parse(text.slice(text.indexOf("{"))).result ?? null; } catch { return null; }
}

export function replyFreezeCell(label: string): Cell {
  return {
    name: `${label}: a ${HOLD_MS / 1000} s pause of the whole computer while \`cotal daemon status\` waits for the background service's reply`,
    skip: process.platform === "win32" ? "SIGSTOP and SIGCONT stand in for a system sleep on Linux and macOS only" : undefined,
    async run(_work, target) {
      const pair = target as unknown as Pair;
      const rig = await startRig({ source: pair.source, shape: "npm", label: `frz-${label.toLowerCase()}`, registry: pair.url });
      const restore = pair.configure(rig.home, pair.url);
      let status: Run | undefined;
      let held: number[] = [];
      try {
        const service = servicePid();
        check(`${label}: rig: the service runs before the pause`, service !== null, { service });
        if (service === null) return;
        held = tree([service]).filter(pid => pid !== process.pid);
        const stoppedService = signalAll(held, "SIGSTOP");
        status = start(rig, ["daemon", "status", "--json"]);
        const startedAt = Date.now();
        const pid = status.child.pid;
        const baseline = pid === undefined ? -1 : unixConnections(pid).length;
        let connections: string[] = [];
        while (pid !== undefined && status.exit === undefined && (connections = unixConnections(pid)).length <= baseline && Date.now() - startedAt < CONNECT_WAIT_MS) await delay(50);
        if (connections.length > baseline) await delay(SETTLE_MS);
        const reached = pid !== undefined && baseline === 0 && connections.length > baseline && status.exit === undefined;
        if (reached && pid !== undefined) signalAll([pid], "SIGSTOP");
        const gapMs = Date.now() - startedAt;
        console.log(`  ${label} pause: ${JSON.stringify({ serviceProcesses: held.length, stoppedService, reached, startToStopMs: gapMs, baseline, connectionsAtStop: connections.length, exitedBefore: status.exit ?? null })}`);
        check(`${label}: rig: the command was connected to the service and waiting when it was stopped`, reached && pid !== undefined,
          { reached, baseline, connectionsAtStop: connections.length, exit: status.exit ?? null, startToStopMs: gapMs, out: status.out().slice(-800) });
        // Without a pending wait there is no case: nothing more is held and no requirement is read.
        if (!reached || pid === undefined) return;
        await delay(HOLD_MS);
        signalAll([pid], "SIGCONT");
        signalAll(tree(held), "SIGCONT");
        held = [];
        await Promise.race([status.ended, delay(120_000)]);
        if (status.exit === undefined) status.child.kill("SIGKILL");
        await status.ended;
        const out = status.out();
        const result = jsonResult(out);
        console.log(`  ${label} status: ${JSON.stringify({ exit: status.exit, signal: status.signal ?? null, answered: result !== null })}`);
        check(`${label}: \`cotal daemon status --json\` exits 0 with the service's answer after the pause`, status.exit === 0 && result !== null,
          { exit: status.exit, signal: status.signal ?? null, out: out.slice(-800) });
        check(`${label}: no line says "${REPLY_TIMEOUT}"`, !out.includes(REPLY_TIMEOUT),
          out.split(/\r?\n/).filter(line => line.includes(REPLY_TIMEOUT)));
      } finally {
        if (held.length) signalAll(tree(held), "SIGCONT");
        const left = status?.exit === undefined ? status?.child.pid : undefined;
        if (left !== undefined) { signalAll([left], "SIGCONT"); signalAll([left], "SIGKILL"); }
        try { restore(); } finally { await rig.close(); }
      }
    },
  };
}
