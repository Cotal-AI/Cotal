/** A computer that sleeps during `cotal update --self`: the rig of published-service-transition (an installed
 *  service, a daemon-hosted Manager and two stand-in agents), plus two `cotal chat --stdio` sessions started
 *  1.5 s after the update, the way a plugin starts them. Once the update reaches its first long step, every
 *  process this cell started is stopped with SIGSTOP, held, then continued with SIGCONT, as a system sleep
 *  stops them all. The cell prints what each process did after the continue. It fails only when the rig could
 *  not set its case up. Test-only. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processBirth } from "../../daemon/lifetime.js";
import { check, startRig, type Cell, type Rig } from "./old-release-update.js";
import { fact, logs, parse, sample, tail } from "./published-service-transition.js";

/** How long the stopped processes are held: about the stretch the field failure spent before it ended. */
export const SUSPEND_MS = 1_000_000;
/** The update's first long step: the release archive check, printed by every release this rig updates from. */
const FIRST_LONG_STEP = "release archives";
const UPDATE_LIMIT_MS = 1_800_000;

type Run = { child: ChildProcess; out: string; exit?: number | null; signal?: NodeJS.Signals | null; endedAt?: number; ended: Promise<void> };

/** Start one command under the rig's environment, keeping its output and when it ended. */
function start(rig: Rig, argv: string[], stdin: "pipe" | "ignore" = "ignore"): Run {
  const launcher = join(rig.prefix, "bin/cotal");
  const child = spawn(launcher, argv, { cwd: join(rig.root, "project"), env: rig.env, stdio: [stdin, "pipe", "pipe"] });
  const run = { child, out: "" } as Run;
  child.stdout!.on("data", bytes => { run.out += bytes; });
  child.stderr!.on("data", bytes => { run.out += bytes; });
  run.ended = new Promise(done => child.once("close", (exit, signal) => { run.exit = exit; run.signal = signal; run.endedAt = Date.now(); done(); }));
  return run;
}

/** Every descendant of `roots`, read from the process table now, roots included. */
function tree(roots: readonly number[]): number[] {
  const table = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout.split("\n")
    .map(line => line.trim().split(/\s+/).map(Number)).filter(row => row.length === 2 && row.every(Number.isInteger));
  const found = new Set(roots);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, ppid] of table) if (found.has(ppid!) && !found.has(pid!)) { found.add(pid!); grew = true; }
  }
  return [...found];
}

/** The service's main process as its own service manager reports it, for the unit or label the rig installed. */
function servicePid(): number | null {
  const run = process.platform === "darwin"
    ? spawnSync("launchctl", ["print", `gui/${process.getuid!()}/ai.cotal.daemon`], { encoding: "utf8" })
    : spawnSync("systemctl", ["--user", "show", "-p", "MainPID", "--value", "cotal-daemon.service"], { encoding: "utf8" });
  const pid = Number(process.platform === "darwin" ? /^\s*pid = (\d+)$/m.exec(run.stdout)?.[1] : run.stdout.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** The processes a sleep would stop: the update's and the chats' trees, the service's tree (which holds
 *  the Manager), and the agents with their own descendants. Each pid comes from what the rig started. */
function stoppable(rig: Rig, runs: readonly Run[], managerPid: number | null): number[] {
  const roots = [...runs.map(run => run.child.pid), servicePid(), managerPid, ...rig.before.map(seat => seat.pid)]
    .filter((pid): pid is number => typeof pid === "number");
  return tree(roots).filter(pid => pid !== process.pid);
}

function signalAll(pids: readonly number[], signal: NodeJS.Signals): number {
  let sent = 0;
  for (const pid of pids) { try { process.kill(pid, signal); sent++; } catch { /* ended meanwhile */ } }
  return sent;
}

function lastAttemptTiming(): unknown {
  const file = join(homedir(), ".cotal", "update-attempt.json");
  if (!existsSync(file)) return "no update-attempt.json";
  try {
    const timing = JSON.parse(readFileSync(file, "utf8")).lastAttemptTiming as { totalMs?: number; stepsMs?: Record<string, number> } | undefined;
    if (!timing) return "no lastAttemptTiming";
    const charged = Object.values(timing.stepsMs ?? {}).reduce((sum, ms) => sum + ms, 0);
    return { ...timing, unattributedMs: typeof timing.totalMs === "number" ? timing.totalMs - charged : null };
  } catch (error) { return `unreadable: ${(error as Error).message}`; }
}

async function waitFor(run: Run, text: string, limitMs: number): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (!run.out.includes(text) && run.exit === undefined && Date.now() < until) await delay(200);
  return run.out.includes(text);
}

/** One computer on `source`, updated with `cotal update --self` while it sleeps for {@link SUSPEND_MS}. */
export function suspendCell(label: string, source: string, to: string): Cell {
  return {
    name: `${label}: a computer that sleeps during \`cotal update --self\` from published ${source} to ${to}`,
    skip: process.platform === "win32" ? "SIGSTOP and SIGCONT stand in for a system sleep on Linux and macOS only" : undefined,
    async run() {
      const rig = await startRig({ source, shape: "npm", label: `sus-${label.toLowerCase()}` });
      const runs: Run[] = [];
      try {
        const status = await rig.cotal("service status before the update", ["daemon", "status", "--json"], { timeout: 45_000 });
        const row = ((parse(status.stdout)?.result?.managers ?? []) as Array<Record<string, any>>).find(m => m.space === rig.space);
        const first = { managerPid: typeof row?.pid === "number" ? row.pid as number : null, managerBirth: typeof row?.pid === "number" ? processBirth(row.pid) ?? null : null };
        const before = await sample(rig, label, "before the update", first);
        check(`${label}: rig: the Manager answers and both agents run before the update`, before.managerAnswers && first.managerPid !== null && servicePid() !== null, { before, service: servicePid() });

        const started = Date.now();
        const update = start(rig, ["update", "--self"]);
        runs.push(update);
        await delay(1_500);
        for (const name of ["sleeper_a", "sleeper_b"]) runs.push(start(rig, ["chat", "--stdio", "--name", name, "--space", rig.space], "pipe"));
        const chats = runs.slice(1);

        const reached = await waitFor(update, FIRST_LONG_STEP, 600_000);
        check(`${label}: rig: the update reached its first long step before the stop`, reached && update.exit === undefined, { exit: update.exit, tail: tail(update.out, 10) });
        const stoppedAt = Date.now();
        const pids = stoppable(rig, runs, first.managerPid);
        const stopped = signalAll(pids, "SIGSTOP");
        fact(label, "stop", { afterUpdateStartMs: stoppedAt - started, processes: pids.length, stopped });
        await delay(SUSPEND_MS);
        const continuedAt = Date.now();
        // Continue every process the stop reached, and any that a stopped parent started meanwhile.
        const continued = signalAll(tree(pids), "SIGCONT");
        fact(label, "continue", { heldMs: continuedAt - stoppedAt, continued });

        await Promise.race([update.ended, delay(UPDATE_LIMIT_MS)]);
        if (update.exit === undefined) update.child.kill("SIGKILL");
        await update.ended;
        fact(label, "`cotal update --self`", { exit: update.exit, signal: update.signal ?? null, totalMs: update.endedAt! - started,
          afterContinueMs: update.endedAt! - continuedAt });
        for (const line of tail(update.out, 20)) console.log(`    ${line}`);
        fact(label, "update-attempt.json lastAttemptTiming", lastAttemptTiming());

        await Promise.race([Promise.all(chats.map(chat => chat.ended)), delay(60_000)]);
        for (const [index, chat] of chats.entries()) {
          const ended = chat.exit !== undefined;
          const doc = parse(chat.out);
          fact(label, `chat ${index + 1}`, ended
            ? { exit: chat.exit, signal: chat.signal ?? null, afterContinueMs: chat.endedAt! - continuedAt, endedBeforeUpdateMs: update.endedAt! - chat.endedAt!,
              code: doc?.error?.code ?? null, said: tail(chat.out, 3) }
            : { stillRunningMsAfterContinue: Date.now() - continuedAt, said: tail(chat.out, 3) });
          if (!ended) { chat.child.stdin?.end(); chat.child.kill("SIGTERM"); }
        }

        const version = await rig.cotal("version after the update", ["--version"]);
        fact(label, "installed CLI", version.stdout.split(/\r?\n/)[0] ?? null);
        await sample(rig, label, "after the update", first);
        fact(label, "agents alive", rig.before.map(seat => ({ name: seat.name, alive: seat.pid !== null && processBirth(seat.pid) === seat.start })));
        logs(label);
      } finally {
        for (const run of runs) if (run.exit === undefined) run.child.kill("SIGKILL");
        await rig.close();
      }
    },
  };
}
