/** What a computer's background service and its hosted Manager do when the computer moves between
 *  published releases with two agents running. Each cell installs one published release from the public
 *  registry with a daemon-hosted Manager and two agents, then takes one or more steps: a
 *  `cotal update --self`, an `npm install -g` of a named release followed by a service restart, or a service
 *  restart alone. After each step it prints what the service, the Manager and the agents look like at 10,
 *  30, 60 and 120 seconds, and when the Manager is not on the expected release it prints what each of three
 *  actions changes. A cell fails only when the rig could not set its case up. Test-only. */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processBirth } from "../../daemon/lifetime.js";
import { check, startRig, type Cell, type Rig } from "./old-release-update.js";

export type Step = { by: "update"; to: string } | { by: "install-restart"; to: string } | { by: "restart"; to: string };

const cotalHome = join(homedir(), ".cotal");
const LOG_MATCH = /blocked|retained|manager-ready|handoff|activation|adopt|probe|exchange|unavailable|predecessor|supervisor|startup|refus|prepare|move|replac/i;
const LOG_SECRET = /token|bearer|authorization|secret|key=/i;
export const fact = (label: string, name: string, value: unknown) => console.log(`  fact ${label} ${name}: ${JSON.stringify(value)}`);

export function parse(text: string): any {
  try { return JSON.parse(text); } catch { /* a notice line before the document */ }
  try { return JSON.parse(text.slice(text.indexOf("{"))); } catch { return null; }
}

export const tail = (text: string, lines: number) => text.split(/\r?\n/).filter(line => line.trim() && !LOG_SECRET.test(line)).slice(-lines).map(line => line.slice(0, 300));

/** The native units that belong to Cotal, as the service manager lists them. Linux only. */
function units(): string[] | string {
  if (process.platform !== "linux") return "not read on this platform";
  const run = spawnSync("systemctl", ["--user", "list-units", "--all", "--no-legend", "--plain", "cotal-*"], { encoding: "utf8" });
  if (run.status !== 0) return `unread: ${run.stderr.trim().slice(0, 200)}`;
  return run.stdout.split("\n").filter(Boolean).map(row => row.trim().split(/\s+/).slice(0, 4).join(" "));
}

function restartService(): { ok: boolean; ms: number; error?: string } {
  const started = Date.now();
  const run = process.platform === "darwin"
    ? spawnSync("launchctl", ["kickstart", "-k", `gui/${process.getuid!()}/ai.cotal.daemon`], { encoding: "utf8", timeout: 150_000 })
    : spawnSync("systemctl", ["--user", "restart", "cotal-daemon.service"], { encoding: "utf8", timeout: 150_000 });
  return { ok: run.status === 0, ms: Date.now() - started, ...(run.status === 0 ? {} : { error: String(run.stderr).trim().slice(0, 300) }) };
}

export function logs(label: string): void {
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: import("node:fs").Dirent[] = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory() && depth < 6) walk(join(dir, entry.name), depth + 1);
      else if (entry.isFile() && (entry.name === "manager.log" || entry.name === "daemon.log")) files.push(join(dir, entry.name));
    }
  };
  walk(join(cotalHome, "daemon"), 0);
  for (const file of files) {
    let lines: string[] = [];
    try { lines = readFileSync(file, "utf8").split(/\r?\n/); } catch { continue; }
    const kept = lines.filter(line => LOG_MATCH.test(line) && !LOG_SECRET.test(line)).slice(-25);
    console.log(`  fact ${label} log ${file.split("/").at(-1)}: ${kept.length} matching line(s)`);
    for (const line of kept) console.log(`    ${line.slice(0, 400)}`);
  }
}

export type Sample = { serviceVersion: string | null; managerAnswers: boolean; managerPid: number | null; managerBirth: string | null };

/** One read of the service, the Manager and the agents. Reads only: status and the agent list. */
export async function sample(rig: Rig, label: string, stage: string, first: { managerPid: number | null; managerBirth: string | null }): Promise<Sample> {
  const status = await rig.cotal(`${stage}: service status`, ["daemon", "status", "--json"], { timeout: 45_000 });
  const service = status.exit === 0 ? parse(status.stdout)?.result : undefined;
  const row = ((service?.managers ?? []) as Array<Record<string, any>>).find(m => m.space === rig.space);
  const ps = await rig.cotal(`${stage}: agent list`, ["ps", "--on", rig.manager, "--space", rig.space, "--json"], { timeout: 45_000 });
  const doc = ps.exit === 0 ? parse(ps.stdout) : parse(ps.stdout) ?? null;
  const items = ps.exit === 0 ? (doc?.result?.items as Array<{ name?: string; pid?: number | null }> | undefined) : undefined;
  const listed = items?.map(item => ({ name: item.name ?? "", pid: item.pid ?? null, start: item.pid ? processBirth(item.pid) ?? null : null }));
  const managerPid = typeof row?.pid === "number" ? row.pid : null;
  const managerBirth = managerPid ? processBirth(managerPid) ?? null : null;
  fact(label, stage, {
    service: service ? { version: service.version ?? null, pid: service.pid ?? null, state: service.state ?? null, notice: service.runtimeNotice ?? null }
      : `no answer (exit ${status.exit}, ${status.elapsedMs} ms): ${tail(status.stdout + status.stderr, 2).join(" | ")}`,
    manager: row ? { state: row.state ?? null, pid: managerPid, birth: managerBirth, version: row.version ?? null, reason: String(row.reason ?? "").slice(0, 240),
      startupFailure: row.startupFailure ?? null, sameProcessAsBefore: managerPid !== null && managerPid === first.managerPid && managerBirth === first.managerBirth,
      keys: Object.keys(row).sort().join(",") } : null,
    agentList: ps.exit === 0 ? { answered: true, ms: ps.elapsedMs, count: listed?.length ?? null, sameAgents: listed ? rig.sameAgents(listed) : null }
      : { answered: false, exit: ps.exit, ms: ps.elapsedMs, error: doc?.error?.code ?? null, said: tail(ps.stdout + ps.stderr, 2).join(" | ") },
    agentProcesses: rig.before.map(seat => ({ name: seat.name, alive: seat.pid !== null && processBirth(seat.pid) === seat.start })),
    firstManagerProcessAlive: first.managerPid !== null && processBirth(first.managerPid) === first.managerBirth,
    units: units(),
  });
  return { serviceVersion: service?.version ?? null, managerAnswers: ps.exit === 0 && Array.isArray(items), managerPid, managerBirth };
}

/** What `cotal daemon setup` for the space answers: the command a person runs to start the hosted Manager. */
async function setup(rig: Rig, label: string, stage: string): Promise<void> {
  const run = await rig.cotal(`${stage}: daemon setup`, ["daemon", "setup", "--space", rig.space, "--json"], { timeout: 120_000 });
  const doc = parse(run.stdout);
  const manager = doc?.result?.manager;
  fact(label, `${stage}: daemon setup`, { exit: run.exit, ms: run.elapsedMs, outcome: doc?.outcome ?? null, error: doc?.error?.code ?? null,
    manager: manager ? { state: manager.state ?? null, pid: manager.pid ?? null, startupFailure: manager.startupFailure ?? null, reason: String(manager.reason ?? "").slice(0, 240), next: String(manager.next ?? "").slice(0, 240) } : null,
    said: doc ? undefined : tail(run.stdout + run.stderr, 3) });
}

async function take(rig: Rig, label: string, step: Step): Promise<void> {
  if (step.by === "update") {
    // A plain `cotal update` on these releases reports and names `cotal update --self` as the next command.
    const run = await rig.cotal("update --self", ["update", "--self"], { timeout: 1_500_000 });
    const version = await rig.cotal("version", ["--version"]);
    fact(label, "`cotal update --self`", { exit: run.exit, ms: run.elapsedMs, installedCli: version.stdout.split(/\r?\n/)[0] ?? null });
    for (const line of tail(run.stdout + run.stderr, 30)) console.log(`    ${line}`);
    return;
  }
  if (step.by === "install-restart") {
    const run = await rig.npm(`install ${step.to}`, ["install", "-g", "--prefix", rig.prefix, `cotal-ai@${step.to}`, "--no-audit", "--no-fund"]);
    const version = await rig.cotal("version", ["--version"]);
    fact(label, `npm install -g cotal-ai@${step.to}`, { exit: run.exit, ms: run.elapsedMs, installedCli: version.stdout.split(/\r?\n/)[0] ?? null });
    // A person who installs a release by hand has a service that still runs the previous one. Give it 30 s
    // to move by itself, then restart it the way the installed-service suite does.
    let moved = false;
    for (let i = 0; i < 6 && !moved; i++) {
      await delay(5_000);
      const status = await rig.cotal("service status after the install", ["daemon", "status", "--json"], { timeout: 45_000 });
      moved = status.exit === 0 && parse(status.stdout)?.result?.version === step.to;
    }
    fact(label, "the service moved to the installed release by itself within 30 s", moved);
    if (!moved) fact(label, "service restart", restartService());
    return;
  }
  fact(label, "service restart", restartService());
}

/** One computer: `source` installed fresh, then each step in order. */
export function transitionCell(label: string, source: string, steps: Step[]): Cell {
  const path = [source, ...steps.map(step => `${step.by === "restart" ? "restart on" : step.by === "update" ? "cotal update --self to" : "npm install and restart to"} ${step.to}`)].join(", then ");
  return {
    name: `${label}: published ${path}`,
    skip: process.platform === "win32" ? "the changed code runs under launchd and systemd services" : undefined,
    async run() {
      const rig = await startRig({ source, shape: "npm", label: `tr-${label.toLowerCase()}` });
      try {
        let at = 0;
        for (const step of steps) {
          at++;
          const stepLabel = `${label}${at}`;
          const status = await rig.cotal("service status before the step", ["daemon", "status", "--json"], { timeout: 45_000 });
          const before = ((parse(status.stdout)?.result?.managers ?? []) as Array<Record<string, any>>).find(m => m.space === rig.space);
          const first = { managerPid: typeof before?.pid === "number" ? before.pid as number : null, managerBirth: typeof before?.pid === "number" ? processBirth(before.pid) ?? null : null };
          const start = await sample(rig, stepLabel, "before the step", first);
          check(`${stepLabel}: rig: the Manager answers and both agents run before the step`, start.managerAnswers && first.managerPid !== null, start);
          await take(rig, stepLabel, step);
          const done = Date.now();
          let last: Sample | undefined, previous = "";
          for (const seconds of [10, 30, 60, 120]) {
            await delay(Math.max(0, done + seconds * 1000 - Date.now()));
            last = await sample(rig, stepLabel, `${seconds} s after the step`, first);
            // A restart or a hand install is read until two reads agree; an update is read to the end.
            const now = JSON.stringify(last);
            if (step.by !== "update" && now === previous && last.serviceVersion === step.to) break;
            previous = now;
          }
          const replaced = last!.managerPid !== null && (last!.managerPid !== first.managerPid || last!.managerBirth !== first.managerBirth);
          fact(stepLabel, "summary", { serviceOn: last!.serviceVersion, expected: step.to, managerAnswers: last!.managerAnswers, managerProcessReplaced: replaced });
          logs(stepLabel);
          // What the command a person runs to start the hosted Manager answers now.
          await setup(rig, stepLabel, "action 1");
          await delay(15_000);
          const afterSetup = await sample(rig, stepLabel, "15 s after action 1 (daemon setup)", first);
          // The next two actions end processes, so only the last update of a cell takes them, and only when
          // the Manager is still the process from before the update or does not answer.
          if (step.by !== "update" || at !== steps.length) continue;
          if (afterSetup.managerAnswers && afterSetup.serviceVersion === step.to && afterSetup.managerPid !== first.managerPid) continue;
          fact(stepLabel, "action 2: service restart", restartService());
          await delay(30_000);
          const afterRestart = await sample(rig, stepLabel, "30 s after action 2 (service restart)", first);
          if (afterRestart.managerAnswers && afterRestart.managerPid !== first.managerPid) continue;
          if (process.platform !== "linux") continue;
          const stop = spawnSync("systemctl", ["--user", "stop", "cotal-manager-*.service"], { encoding: "utf8", timeout: 120_000 });
          fact(stepLabel, "action 3: stop the Manager units through the service manager", { exit: stop.status, said: String(stop.stderr).trim().slice(0, 200) });
          await delay(20_000);
          await sample(rig, stepLabel, "20 s after action 3, before any command", first);
          await setup(rig, stepLabel, "after action 3");
          await delay(15_000);
          await sample(rig, stepLabel, "15 s after action 3 and daemon setup", first);
          logs(`${stepLabel} after the actions`);
        }
      } finally { await rig.close(); }
    },
  };
}
