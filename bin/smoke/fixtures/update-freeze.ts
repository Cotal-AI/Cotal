/** A computer that freezes, or sleeps, while `cotal update --self` from this tree's candidate to candidate+1
 *  is in one of its time-limited steps: every process the rig started is stopped with SIGSTOP when the update
 *  prints the step's first line, held, then continued with SIGCONT. On macOS a Node timer keeps counting
 *  through a system sleep (libuv reads mach_continuous_time), so this is what a sleep does to the update
 *  there. The requirement: the update still finishes without the person running it again. Test-only. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import "@cotal-ai/smoke-kit";
import { processBirth } from "../../daemon/lifetime.js";
import { check, startRig, type Cell, type Rig } from "./old-release-update.js";
import type { Pair } from "./old-release-update-next.js";

const RUN_AGAIN = "Run `cotal update --self` again";
const UPDATE_LIMIT_MS = 1_200_000;

type Run = { child: ChildProcess; out: string; exit?: number | null; signal?: NodeJS.Signals | null; endedAt?: number; ended: Promise<void> };

function start(rig: Rig, argv: string[]): Run {
  const child = spawn(join(rig.prefix, "bin/cotal"), argv, { cwd: join(rig.root, "project"), env: rig.env, stdio: ["ignore", "pipe", "pipe"] });
  const run = { child, out: "" } as Run;
  child.stdout!.on("data", bytes => { run.out += bytes; });
  child.stderr!.on("data", bytes => { run.out += bytes; });
  run.ended = new Promise(done => child.once("close", (exit, signal) => { run.exit = exit; run.signal = signal; run.endedAt = Date.now(); done(); }));
  return run;
}

/** Every descendant of `roots`, read from the process table now, roots included. */
export function tree(roots: readonly number[]): number[] {
  const table = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout.split("\n")
    .map(line => line.trim().split(/\s+/).map(Number)).filter(row => row.length === 2 && row.every(Number.isInteger));
  const found = new Set(roots);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, ppid] of table) if (found.has(ppid!) && !found.has(pid!)) { found.add(pid!); grew = true; }
  }
  return [...found];
}

/** The service's main process as the service manager reports it, for the unit or label the rig installed. */
export function servicePid(): number | null {
  const run = process.platform === "darwin"
    ? spawnSync("launchctl", ["print", `gui/${process.getuid!()}/ai.cotal.daemon`], { encoding: "utf8" })
    : spawnSync("systemctl", ["--user", "show", "-p", "MainPID", "--value", "cotal-daemon.service"], { encoding: "utf8" });
  const pid = Number(process.platform === "darwin" ? /^\s*pid = (\d+)$/m.exec(run.stdout)?.[1] : run.stdout.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

async function managerPid(rig: Rig): Promise<number | null> {
  const status = await rig.cotal("service status before the update", ["daemon", "status", "--json"], { timeout: 45_000 });
  let doc: any = null;
  try { doc = JSON.parse(status.stdout.slice(status.stdout.indexOf("{"))); } catch { /* no document */ }
  const row = ((doc?.result?.managers ?? []) as Array<{ space?: string; pid?: number }>).find(m => m.space === rig.space);
  return typeof row?.pid === "number" ? row.pid : null;
}

function signalAll(pids: readonly number[], signal: NodeJS.Signals): number {
  let sent = 0;
  // Only a recorded process: never 0 (the process group) or a negative pid (a group, or every process with -1).
  for (const pid of pids) { if (!Number.isSafeInteger(pid) || pid <= 0) continue; try { process.kill(pid, signal); sent++; } catch { /* ended meanwhile */ } }
  return sent;
}

/** Whether a descendant of `root` runs with every word of `words` on its command line. Read only from the
 *  update's own process tree, to know that the step's npm call, and so its timers, has started. */
function descendantRuns(root: number, words: readonly string[]): boolean {
  for (const pid of tree([root])) {
    if (pid === root) continue;
    const args = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).stdout;
    if (words.every(word => args.includes(word))) return true;
  }
  return false;
}

async function waitFor(run: Run, text: string, limitMs: number): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (!run.out.includes(text) && run.exit === undefined && Date.now() < until) await delay(100);
  return run.out.includes(text);
}

/** One freeze cell: freeze for `holdMs` once the update has printed `when` and, when given, a process of its
 *  own tree runs with every word `running(target)` names on its command line. npm replaces its own process
 *  title with `npm` and its positional arguments (npm lib/npm.js), so only those words can be matched. */
export function freezeCell(label: string, step: string, when: string, holdMs: number, running?: (target: string) => readonly string[],
  extra: { absent?: string; waitMs?: number } = {}): Cell {
  return {
    name: `${label}: a ${holdMs / 1000} s freeze during ${step} of \`cotal update --self\` from the candidate to candidate+1`,
    skip: process.platform === "win32" ? "SIGSTOP and SIGCONT stand in for a system sleep on Linux and macOS only" : undefined,
    async run(_work, target) {
      const pair = target as unknown as Pair;
      const rig = await startRig({ source: pair.source, shape: "npm", label: `frz-${label.toLowerCase()}`, registry: pair.url });
      const restore = pair.configure(rig.home, pair.url);
      let update: Run | undefined;
      try {
        pair.activateTarget();
        const manager = await managerPid(rig);
        const service = servicePid();
        check(`${label}: rig: the service and the Manager run before the update`, manager !== null && service !== null, { manager, service });
        update = start(rig, ["update", "--self"]);
        const reached = await waitFor(update, when, 600_000);
        const words = running?.(pair.target);
        let started = true;
        if (words) {
          const until = Date.now() + (extra.waitMs ?? 120_000);
          while (!(started = descendantRuns(update.child.pid!, words)) && update.exit === undefined && Date.now() < until) await delay(100);
        }
        const inStep = reached && started && update.exit === undefined;
        check(`${label}: rig: the update printed "${when}"${words ? ` and runs ${words.join(" ")}` : ""} and was still running`,
          inStep, { exit: update.exit, tail: update.out.slice(-1500) });
        // Without the step there is no case: nothing is frozen and no requirement is read.
        if (!inStep) return;
        const roots = [update.child.pid, service, manager, ...rig.before.map(seat => seat.pid)].filter((pid): pid is number => typeof pid === "number");
        const pids = tree(roots).filter(pid => pid !== process.pid);
        const stopped = signalAll(pids, "SIGSTOP");
        await delay(holdMs);
        const continued = signalAll(tree(pids), "SIGCONT");
        const continuedAt = Date.now();
        console.log(`  ${label} freeze: ${JSON.stringify({ processes: pids.length, stopped, continued, heldMs: holdMs })}`);
        await Promise.race([update.ended, delay(UPDATE_LIMIT_MS)]);
        if (update.exit === undefined) update.child.kill("SIGKILL");
        await update.ended;
        const text = update.out;
        console.log(`  ${label} update: ${JSON.stringify({ exit: update.exit, signal: update.signal ?? null, afterContinueMs: update.endedAt! - continuedAt })}`);
        check(`${label}: the update exits 0 after the freeze`, update.exit === 0, { exit: update.exit, signal: update.signal ?? null, tail: text.slice(-1500) });
        check(`${label}: no line tells the person to run the update again`, !text.includes(RUN_AGAIN),
          text.split(/\r?\n/).filter(line => line.includes(RUN_AGAIN)));
        const absent = extra.absent;
        if (absent) check(`${label}: no line says "${absent}"`, !text.includes(absent), text.split(/\r?\n/).filter(line => line.includes(absent)));
        const version = await rig.cotal("version after the update", ["--version"]);
        check(`${label}: cotal --version is ${pair.target}`, version.stdout.startsWith(`cotal-ai ${pair.target}`), version.stdout.slice(0, 300));
        let serviceVersion: string | undefined;
        for (let i = 0; i < 30 && serviceVersion !== pair.target; i++) {
          const status = await rig.cotal("service status after the update", ["daemon", "status", "--json"], { timeout: 45_000 });
          try { serviceVersion = JSON.parse(status.stdout.slice(status.stdout.indexOf("{"))).result?.version; } catch { serviceVersion = undefined; }
          if (serviceVersion !== pair.target) await delay(2_000);
        }
        check(`${label}: the service runs ${pair.target}`, serviceVersion === pair.target, { serviceVersion: serviceVersion ?? null });
        check(`${label}: both agents are alive as the same processes`,
          rig.before.every(seat => seat.pid !== null && processBirth(seat.pid) === seat.start), rig.before);
      } finally {
        if (update && update.exit === undefined) update.child.kill("SIGKILL");
        try { restore(); } finally { await rig.close(); }
      }
    },
  };
}
