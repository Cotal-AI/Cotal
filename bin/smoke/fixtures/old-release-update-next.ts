/** Step 1 cells: the update from this tree's candidate to a candidate+1 packed from the same tree, with
 *  two running agents. Nothing can change what an already released parent prints before new code runs,
 *  so these cells start from the first release that carries the change. Test-only.
 *
 *  Each cell also states the requirement, red until Managers move under running agents: the background
 *  service and every hosted Manager run candidate+1 while both agents still run.
 *
 *  The owner's rule, checked on every line the update and `cotal status` print: the update completes
 *  while agents run; no line says it waits for agents or happens once none run, tells the person to
 *  stop agents, restore anything or run the update again, or says it cannot update. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { spaceSegment } from "@cotal-ai/workspace";
import { processBirth } from "../../daemon/lifetime.js";
import { check, promptLine, serviceVersionAfterAgentsEnd, skip, startRig, type Cell, type ExchangeMode, type Rig, type Shape } from "./old-release-update.js";

const repo = join(import.meta.dirname, "../../..");
const windows = process.platform === "win32";

/** Each phrase a line of this change may not contain, with the reason it is refused. */
export const REFUSED_WORDING: ReadonlyArray<readonly [RegExp, string]> = [
  [/wait(?:s|ing)? for (?:the )?(?:running |idle )?(?:agents|seats|managers)/i, "waits for agents"],
  [/once (?:none|no agents?|it has no) /i, "happens once none run"],
  [/after the running agents finish/i, "happens after the agents finish"],
  [/when (?:they are |it is )?idle/i, "happens when idle"],
  [/stop (?:these |the |its |your )?agents|--stop-agents/i, "tells the person to stop agents"],
  [/cannot (?:survive|preserve|update)/i, "says the update cannot happen"],
  [/run `?cotal update[^`]*`? again|then run `?cotal update/i, "tells the person to run the update again"],
  [/\brestore (?:the|that|a|its)\b/i, "tells the person to restore something"],
  [/agents keep running|agents? (?:survived|are safe)/i, "claims the agents are safe without having read them"],
  [/^\s*software update finished\s*$/i, "says the update finished without saying what remains"],
  [/`?kill (?:-\w+ )?\d+`?|\bkill -(?:TERM|KILL|9|15)\b/i, "tells the person to kill a process"],
  [/stop (?:it|the Manager|this Manager) through|stopping it can end/i, "tells the person to stop the Manager that holds their agents"],
];

export function refusedWording(text: string): Array<{ line: string; rule: string }> {
  const found: Array<{ line: string; rule: string }> = [];
  for (const line of text.split(/\r?\n/)) for (const [pattern, rule] of REFUSED_WORDING) if (pattern.test(line)) found.push({ line: line.trim().slice(0, 300), rule });
  return found;
}

/** The candidate and the candidate+1 the Native cell pack job packed from this tree, served as one
 *  registry whose `latest` is the candidate until the cell switches it. */
export async function candidatePair() {
  const source = process.env.PACKED_CANDIDATE_DIR, target = process.env.PACKED_CANDIDATE_NEXT_DIR;
  assert(source && target, "the step 1 cells need the candidate and candidate+1 from the Native cell pack job (natives_run)");
  const head = (await import("node:child_process")).spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
  for (const directory of [source, target]) assert.equal(JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")).source, head, "the packed pair comes from this tree");
  const { candidatePairRegistry } = await import(pathToFileURL(join(repo, "scripts/candidate-pair-registry.mjs")).href);
  const { configureCandidateRegistry } = await import(pathToFileURL(join(repo, "scripts/automatic-update-platform-baseline.mjs")).href);
  const pair = await candidatePairRegistry(source, target, "https://registry.npmjs.org/");
  return {
    url: pair.url as string, source: pair.identity.sourceVersion as string, target: pair.identity.targetVersion as string,
    version: `${pair.identity.sourceVersion} -> ${pair.identity.targetVersion}`,
    activateTarget: () => pair.activateTarget(), close: () => pair.close(),
    configure: configureCandidateRegistry as (home: string, url: string) => () => void,
  };
}
export type Pair = Awaited<ReturnType<typeof candidatePair>>;

function jsonLine(text: string): any {
  try { return JSON.parse(text.split(/\r?\n/).find(line => line.startsWith("{")) ?? "null"); } catch { return null; }
}

/** The requirement itself: after the update, the background service and every hosted Manager run the
 *  candidate+1 while both agents still run as the same processes. Each version is the one the running
 *  process reports about itself (the service's own status, each Manager child as the service started it),
 *  and each pid must still be alive. */
async function everythingRunsTarget(rig: Rig, target: string, label: string): Promise<void> {
  const service = await rig.cotal("daemon status for the running versions", ["daemon", "status", "--json"]);
  const daemon = service.exit === 0 ? jsonLine(service.stdout)?.result : undefined;
  const managers = ((daemon?.managers ?? []) as Array<{ space: string; pid?: number; managerVersion?: string; instanceId?: string }>).filter(row => row.pid !== undefined);
  const running = {
    service: daemon ? { pid: daemon.pid, version: daemon.version, alive: typeof daemon.pid === "number" && processBirth(daemon.pid) !== undefined } : null,
    managers: managers.map(row => ({ space: row.space, pid: row.pid, version: row.managerVersion ?? null, alive: processBirth(row.pid!) !== undefined })),
  };
  const agents = rig.sameAgents(await rig.seats("agents beside the running versions"));
  console.log(`  ${label} running versions: ${JSON.stringify({ ...running, agentsSame: agents })}`);
  check(`${label}: the background service and every hosted Manager run ${target} while both agents still run`,
    running.service?.version === target && running.service.alive && managers.length > 0 &&
    running.managers.every(row => row.version === target && row.alive) && agents, running);
}

/** The cotal-ai version a running process loaded, read from the process itself: the package root of the
 *  `dist/cotal.js` or `dist/cotal-program.js` it runs (argv on Linux and macOS). Undefined when it cannot be read. */
export function loadedVersion(pid: number): string | undefined {
  let argv: string[] = [];
  try {
    argv = process.platform === "linux"
      ? readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")
      : (spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "").trim().split(/\s+/);
  } catch { return undefined; }
  const entry = argv.find(arg => /[\\/]dist[\\/]cotal(?:-program)?\.js$/.test(arg));
  if (!entry) return undefined;
  try { return JSON.parse(readFileSync(join(entry, "..", "..", "package.json"), "utf8")).version; } catch { return undefined; }
}

/** Why a seat's connector sets are not read on this platform, or undefined where they are. */
const SETS_UNREAD = windows ? "a process's argv, environment and open files are read on Linux (/proc) and macOS (ps, lsof) only; no Windows read exists here without a new dependency" : undefined;

/** The connector set versions a running process runs from, has open or names, read from the process: its argv,
 *  environment and open files under the connector sets folder (Linux /proc; macOS ps and lsof). A script the process
 *  runs is neither mapped nor held open once loaded, so its path is read from argv. */
export function loadedConnectorSets(pid: number): string[] {
  const sets = join(homedir(), ".config", "cotal", "installs");
  const found = new Set<string>();
  const note = (value: string) => {
    for (const part of value.split(sets).slice(1)) {
      const version = /^[\\/][^\\/]+[\\/]sets[\\/](\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/.exec(part)?.[1];
      if (version) found.add(version);
    }
  };
  try {
    if (process.platform === "linux") {
      for (const value of readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")) note(value);
      for (const value of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) note(value);
      for (const fd of readdirSync(`/proc/${pid}/fd`)) { try { note(readlinkSync(`/proc/${pid}/fd/${fd}`)); } catch { /* closed meanwhile */ } }
      for (const line of readFileSync(`/proc/${pid}/maps`, "utf8").split("\n")) note(line);
    } else {
      note(spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "");
      note(spawnSync("lsof", ["-p", String(pid), "-Fn"], { encoding: "utf8" }).stdout ?? "");
    }
  } catch { /* an unreadable process names no set */ }
  return [...found].sort();
}

/** The owner's requirement after an update that exits 0 with a hosted Manager holding two agents: the Manager that
 *  answers for the space runs the target, each seat's next turn runs with the target connector set, and both agents
 *  are the same incarnations. Read from the running processes and the Manager's own answers. The stand-in seat keeps
 *  no conversation of its own, so "history kept" is read from a real transcript where a harness writes one. */
async function managerAndConnectorsMoved(rig: Rig, target: string, label: string, before: Baseline): Promise<void> {
  const service = jsonLine((await rig.cotal("daemon status for the Manager move", ["daemon", "status", "--json"])).stdout)?.result;
  const row = ((service?.managers ?? []) as Array<{ space: string; pid?: number; instanceId?: string }>).find(m => m.space === rig.space);
  const managerLoaded = row?.pid ? loadedVersion(row.pid) : undefined;
  console.log(`  ${label} Manager answering for the space: ${JSON.stringify({ instanceId: row?.instanceId ?? null, pid: row?.pid ?? null, loaded: managerLoaded ?? null })}`);
  check(`${label}: the Manager answering for ${rig.space} runs ${target}, read from its own process`, managerLoaded === target, { row: row ?? null, loaded: managerLoaded ?? null });
  for (const name of ["research", "research_2"]) {
    const turn = await rig.cotal(`next turn for ${name}`, ["send", "--to", name, "--space", rig.space, `next turn after the update to ${target}`]);
    check(`${label}: rig: a next turn was sent to ${name}`, turn.exit === 0, turn.stdout + turn.stderr);
  }
  await delay(5_000);
  const seats = await rig.seats("agents after their next turn");
  for (const seat of seats) {
    const name = `${label}: ${seat.name}'s next turn runs with the ${target} connector set, read from its process`;
    if (SETS_UNREAD) { skip(name, SETS_UNREAD); continue; }
    const sets = seat.pid ? loadedConnectorSets(seat.pid) : [];
    console.log(`  ${label} ${seat.name} connector sets in use: ${JSON.stringify(sets)}`);
    check(name, sets.length > 0 && sets.every(version => version === target), { seat, sets });
  }
  // Read the same way as before the update: the same process and the same lifecycle, each turn before it delivered.
  const uids = await lifecycleUids(rig, "agent lifecycles after the update");
  check(`${label}: both agents are the same incarnations, read by process and lifecycle, after their turns before the update were sent`,
    before.sent && rig.sameAgents(seats) && before.uids.size === 2 && [...before.uids].every(([name, uid]) => uids.get(name) === uid),
    { sent: before.sent, before: Object.fromEntries(before.uids), after: Object.fromEntries(uids), seats });
}

interface Baseline { sent: boolean; uids: Map<string, string> }

/** Each seat's lifecycle uid, as the Manager's own `ps` row names it. */
async function lifecycleUids(rig: Rig, label: string): Promise<Map<string, string>> {
  const ps = await rig.cotal(label, ["ps", "--on", rig.manager, "--space", rig.space, "--json"]);
  const items = (ps.exit === 0 ? jsonLine(ps.stdout)?.result?.items ?? [] : []) as Array<{ name?: unknown; lifecycleUid?: unknown }>;
  return new Map(items.flatMap(item => typeof item.name === "string" && typeof item.lifecycleUid === "string" && item.lifecycleUid ? [[item.name, item.lifecycleUid] as [string, string]] : []));
}

/** What the cells after the update compare against, read the same way before it: each seat's connector sets and
 *  lifecycle, and a turn sent to each. A read that sees nothing here makes the matching cell after the update prove nothing. */
async function readBaseline(rig: Rig, source: string, label: string): Promise<Baseline> {
  let sent = true;
  for (const name of ["research", "research_2"]) {
    const line = `turn before the update for ${name}`;
    const reply = await rig.cotal(line, ["send", "--to", name, "--space", rig.space, line]);
    check(`${label}: rig: a turn before the update was sent to ${name}`, reply.exit === 0, (reply.stdout + reply.stderr).slice(-400));
    sent &&= reply.exit === 0;
  }
  for (const seat of rig.before) {
    const name = `${label}: rig: before the update ${seat.name} is read running with the ${source} connector set`;
    if (SETS_UNREAD) { skip(name, SETS_UNREAD); continue; }
    const sets = seat.pid ? loadedConnectorSets(seat.pid) : [];
    console.log(`  ${label} ${seat.name} connector sets in use before the update: ${JSON.stringify(sets)}`);
    check(name, sets.length > 0 && sets.every(version => version === source), { seat, sets });
  }
  const uids = await lifecycleUids(rig, "agent lifecycles before the update");
  check(`${label}: rig: before the update both agents' lifecycles are read`, rig.before.every(seat => uids.has(seat.name)), Object.fromEntries(uids));
  return { sent, uids };
}

const LOG_MATCH = /blocked|retained|manager-ready|handoff|activation|adopt|probe|exchange|unavailable/i;
const LOG_SECRET = /token|bearer|authorization|secret|key=/i;

/** The service's reason for a Manager it could not hand over, from the service log and the space's
 *  Manager log. These logs are public on a hosted runner, so only matching lines are printed, and any
 *  line that looks like a credential is dropped. Printed when the service has not moved, or always. */
async function serviceLogTail(rig: Rig, label: string, always = false): Promise<void> {
  if (!always) {
    const status = jsonLine((await rig.cotal("daemon status for the log read", ["daemon", "status", "--json"])).stdout)?.result;
    if (!status?.generation) return;
  }
  const home = windows ? join(process.env.LOCALAPPDATA ?? homedir(), "Cotal") : join(homedir(), ".cotal");
  for (const file of [join(home, "daemon", "daemon.log"), join(home, "daemon", spaceSegment(rig.space), "manager", "manager.log")]) {
    let lines: string[] = [];
    try { lines = readFileSync(file, "utf8").split(/\r?\n/); }
    catch (error) { console.log(`  ${label} log ${file}: unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})`); continue; }
    const kept = lines.filter(line => LOG_MATCH.test(line) && !LOG_SECRET.test(line)).slice(-40);
    console.log(`  ${label} log ${file}: ${kept.length} matching line(s)`);
    for (const line of kept) console.log(`    ${line.slice(0, 400)}`);
  }
}

async function pendingRecord(rig: Rig) {
  const service = await rig.cotal("daemon status", ["daemon", "status", "--json"]);
  const status = await rig.cotal("cotal status", ["status", "--json"]);
  const daemon = service.exit === 0 ? jsonLine(service.stdout)?.result : undefined;
  return { daemon, hints: (status.exit === 0 ? jsonLine(status.stdout)?.result?.hints : undefined) as string[] | undefined, statusExit: status.exit };
}

/** What a person is left with: no recovery record, nothing that says the install needs repair. */
async function noRepairLeft(rig: Rig, label: string) {
  const recoveryFile = join(windows ? join(process.env.LOCALAPPDATA ?? homedir(), "Cotal") : join(homedir(), ".cotal"), "update-recovery.json");
  const version = await rig.cotal("version", ["--version"]);
  const text = version.stdout + version.stderr;
  const repair = text.split(/\r?\n/).filter(line => /needs repair|Reconciliation pending|updates are paused/i.test(line));
  // A cleared record is the file holding `null` (clearUpdateRecovery, packages/workspace/src/updates.ts).
  const recovery: unknown = existsSync(recoveryFile) ? JSON.parse(readFileSync(recoveryFile, "utf8")) : null;
  check(`${label}: no recovery record and no repair line afterwards`, recovery === null && repair.length === 0,
    { recovery, repair, stderr: version.stderr.slice(-800) });
}

/** One step 1 cell: `cotal update --self` from the candidate to candidate+1 with two running agents. */
export function nextCell(shape: Extract<Shape, "checkout" | "npm">, mode: ExchangeMode): Cell {
  const name = `N ${shape} ${mode}: update --self from the candidate to candidate+1 with two running agents`;
  return {
    name,
    async run(_work, target) {
      const pair = target as unknown as Pair;
      const label = `N ${shape} ${mode}`;
      const rig = await startRig({ source: pair.source, shape, label: `next-${shape[0]}-${mode}`, registry: pair.url });
      const restore = pair.configure(rig.home, pair.url);
      try {
        pair.activateTarget();
        const exchange = rig.exchange(mode);
        // A prompt is a failure of its own; it is declined so the cell reads what follows. Windows has no
        // terminal the rig can drive, so there a prompt shows as the update refusing without one.
        // Each agent's conversation and connector sets before the update, read the way the cells after it read them.
        const beforeHistory = await readBaseline(rig, pair.source, label);
        const update = await rig.cotal("cotal update --self", ["update", "--self"], { timeout: 600_000, ...(windows ? {} : { answer: { when: promptLine, with: "n\n", afterMs: 0 } }) });
        const exchanges = exchange.count();
        rig.exchange("answering");
        const text = update.stdout + update.stderr;
        console.log(`  ${label} update: ${JSON.stringify({ exit: update.exit, elapsedMs: update.elapsedMs, exchanges })}`);
        check(`${label}: the update exits 0`, update.exit === 0, { exit: update.exit, tail: text.slice(-1500) });
        if (mode === "answering" && shape === "npm") check(`${label}: a healthy retained Manager is not reported as unverified`, !text.includes("Its mesh status could not be verified."), text.slice(-800));
        if (mode === "stalled" && shape === "npm") {
          // (i) A retained layout writes the new release's connector set only. The set the unread Manager runs
          // from keeps its holders and its pins, and no older set is collected while it is unread.
          const installs = join(windows ? join(process.env.LOCALAPPDATA ?? homedir(), "Cotal") : join(homedir(), ".config", "cotal"), "installs");
          const sets = existsSync(installs) ? readdirSync(installs, { withFileTypes: true }).filter(entry => entry.isDirectory())
            .flatMap(entry => existsSync(join(installs, entry.name, "sets")) ? readdirSync(join(installs, entry.name, "sets")) : []) : [];
          check(`${label}: (i) the old release's connector set is kept beside the new one while the Manager is unread`, sets.includes(pair.source) && sets.includes(pair.target), { sets });
          check(`${label}: (i) no older connector set was collected`, !/removed .*connector set|→ removed operator-global seed store generation/i.test(text), text.slice(-800));
        }
        if (mode === "stalled" && shape === "npm" && !windows) {
          // The service adopted the same Manager unit by local proof while its mesh status got no answer.
          const sentence = `Cotal ${pair.target} is installed and its service is running. Manager ${rig.manager} is running locally. Its mesh status could not be verified.`;
          const service = jsonLine((await rig.cotal("daemon status after the stalled update", ["daemon", "status", "--json"])).stdout)?.result;
          const row = ((service?.managers ?? []) as Array<{ space: string; state?: string; reason?: string; instanceId?: string }>).find(m => m.space === rig.space);
          check(`${label}: the update and daemon status say the Manager runs locally and its mesh status could not be verified`,
            text.includes(sentence) && row?.instanceId === rig.manager && row?.state !== "answering" && (row?.reason ?? "").includes("Its mesh status could not be verified."), { row: row ?? null, tail: text.slice(-800) });
          check(`${label}: no claim that agents are working, survived or how many seats run`,
            !/\bWorking\b|seat\(s\)|agents? (?:survived|are safe|keep running)/i.test(text.split(/\r?\n/).filter(line => line.includes(rig.manager) || line.includes("mesh status")).join("\n")), text.slice(-800));
          check(`${label}: the update did not roll back for the unverified mesh status`, !/Restoring verified cotal-ai@|repair failed|Update stopped/.test(text), text.slice(-800));
        }
        check(`${label}: no prompt`, !text.includes(promptLine), text.slice(-1500));
        check(`${label}: no line refused by the owner's rule`, refusedWording(text).length === 0, refusedWording(text));
        if (mode === "stalled") check(`${label}: the unread Manager is named with the reviewer's sentence, and the exchange address is given`,
          text.split(/\r?\n/).some(line => line.includes(rig.manager) && line.includes(rig.space) && line.includes("custody was not verified. Agent count is unknown.")) && text.includes("/exchange"), text.slice(-1500));
        check(`${label}: one line names ${rig.space} and what the background service does next`,
          text.split(/\r?\n/).some(line => line.includes(rig.space) && line.includes(pair.target) && /background service/i.test(line)), text.slice(-1500));
        check(`${label}: both agents still run as the same processes`, rig.sameAgents(await rig.seats("agents after the update")));
        await everythingRunsTarget(rig, pair.target, label);
        await managerAndConnectorsMoved(rig, pair.target, label, beforeHistory);
        // Which path the service hosts this space on: an independent unit leaves its ticket and process
        // record beside the space; a Manager the service keeps as a plain child leaves neither.
        const unitDir = join(windows ? join(process.env.LOCALAPPDATA ?? homedir(), "Cotal") : join(homedir(), ".cotal"), "daemon", spaceSegment(rig.space));
        console.log(`  ${label} hosting path: ${JSON.stringify({ unitRecord: existsSync(join(unitDir, "manager-unit.json")), processRecord: existsSync(join(unitDir, "manager-unit.json.pid")) })}`);
        const version = await rig.cotal("version after the update", ["--version"]);
        console.log(`  ${label} version: ${version.stdout.split(/\r?\n/)[0]}`);
        // Exit 0 must mean the release was installed. A plain install runs it; a checkout's update installs a
        // separate global copy under npm's prefix and keeps running its own code.
        if (shape === "npm") check(`${label}: cotal --version is ${pair.target}`, version.stdout.startsWith(`cotal-ai ${pair.target}`), version.stdout.slice(0, 300));
        else {
          const global = join(rig.prefix, windows ? "node_modules" : "lib/node_modules", "cotal-ai", "package.json");
          const installed = existsSync(global) ? (JSON.parse(readFileSync(global, "utf8")) as { version?: string }).version : undefined;
          check(`${label}: the update installed ${pair.target} under npm's prefix`, installed === pair.target, { installed: installed ?? null });
        }
        const pending = await pendingRecord(rig);
        const waiting: unknown = pending.daemon?.generation?.waiting;
        console.log(`  ${label} while agents run: ${JSON.stringify({ daemon: pending.daemon ? { version: pending.daemon.version, generation: pending.daemon.generation ?? null } : null, hints: pending.hints })}`);
        // Two versions and nothing else: either the service already runs what is installed, or both
        // versions are shown. A reason or a time is not required, and none is accepted in its place.
        const generation = pending.daemon?.generation as { installed?: string; running?: string } | undefined;
        const sameVersion = pending.daemon?.version === pair.target && generation === undefined;
        check(`${label}: \`daemon status\` shows the installed and running versions`,
          sameVersion || (generation?.installed === pair.target && generation?.running === pending.daemon?.version), { version: pending.daemon?.version ?? null, generation: generation ?? null });
        check(`${label}: \`cotal status\` shows the installed and running versions`,
          sameVersion || (pending.hints ?? []).some(hint => hint.includes(pair.target) && typeof pending.daemon?.version === "string" && hint.includes(pending.daemon.version)), pending.hints);
        const statusText = [typeof waiting === "string" ? waiting : "", ...(pending.hints ?? [])].join("\n");
        check(`${label}: the pending record passes the owner's rule`, refusedWording(statusText).length === 0, refusedWording(statusText));
        if (mode === "stalled") check(`${label}: the service adopted its retained Manager without an exchange answer`,
          !String((pending.daemon?.generation as { waiting?: string } | undefined)?.waiting ?? "").includes("a retained Manager could not be verified"), pending.daemon?.generation ?? null);
        await noRepairLeft(rig, label);
        await serviceLogTail(rig, label);
        const again = await rig.cotal("cotal update --self again", ["update", "--self"], { timeout: 600_000, ...(windows ? {} : { answer: { when: promptLine, with: "n\n", afterMs: 0 } }) });
        const againText = again.stdout + again.stderr;
        check(`${label}: a second update --self exits 0 without a prompt or a refused line`, again.exit === 0 && !againText.includes(promptLine) && refusedWording(againText).length === 0,
          { exit: again.exit, refused: refusedWording(againText), tail: againText.slice(-1200) });
        check(`${label}: both agents still run as the same processes after the second update`, rig.sameAgents(await rig.seats("agents after the second update")));
        if (shape === "checkout") {
          // The checkout's own service runs the checkout's code; whether it switches follows the
          // owner's decision on `update --self` from a source checkout. Recorded, not asserted.
          console.log(`  ${label} service after the second update: ${JSON.stringify((await pendingRecord(rig)).daemon ?? null)}`);
          return;
        }
        const switched = await serviceVersionAfterAgentsEnd(rig, pair.target);
        check(`${label}: once the test ends the agents, the service runs ${pair.target}`, switched === pair.target, { serviceVersion: switched });
        if (switched !== pair.target) await serviceLogTail(rig, `${label} after the agents end`, true);
        const settled = await pendingRecord(rig);
        check(`${label}: no pending record after the switch`, settled.daemon?.generation === undefined && !(settled.hints ?? []).some(hint => typeof waiting === "string" && hint.includes(waiting)),
          { generation: settled.daemon?.generation ?? null, hints: settled.hints });
        await noRepairLeft(rig, `${label} after the switch`);
      } finally {
        try { restore(); } finally { await rig.close(); }
      }
    },
  };
}

/** Every connector set version on disk for any installation, under the account's config folder. */
function installedConnectorSets(): string[] {
  const installs = join(windows ? join(process.env.LOCALAPPDATA ?? homedir(), "Cotal") : join(homedir(), ".config", "cotal"), "installs");
  if (!existsSync(installs)) return [];
  return readdirSync(installs, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .flatMap(entry => existsSync(join(installs, entry.name, "sets")) ? readdirSync(join(installs, entry.name, "sets")) : []);
}

/** The control for accepting the service's own hosted Managers in the local census: a
 *  `__machine-manager` process the hosted census did not read, carrying this home as its session
 *  directory, is named by its pid. What happens today: `update --self` names it on one line, keeps every
 *  connector set it may run from and completes; that Manager keeps the version it loaded. Only Linux lists the process table; macOS and Windows
 *  read recorded Managers (implementations/cli/src/lib/update-managers.ts:211), so a stand-in process
 *  is invisible there and the control would prove nothing. */
export function unreadManagerCell(shape: Extract<Shape, "checkout" | "npm">): Cell {
  const label = `N ${shape} control`;
  return {
    name: `${label}: a __machine-manager process the hosted census did not read is named, and the update completes (today)`,
    skip: process.platform === "linux" ? undefined : "only Linux reads the process table for Managers; the stand-in process is invisible to the recorded census here",
    async run(_work, target) {
      const pair = target as unknown as Pair;
      const rig = await startRig({ source: pair.source, shape, label: `next-${shape[0]}-control`, registry: pair.url });
      const restore = pair.configure(rig.home, pair.url);
      const standIn = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "__machine-manager", "--space", rig.space, "--session-directory", join(rig.home, ".cotal")],
        { cwd: rig.root, env: { PATH: process.env.PATH ?? "" }, stdio: "ignore" });
      try {
        const unread = standIn.pid;
        assert(unread, "the stand-in Manager process started");
        pair.activateTarget();
        const update = await rig.cotal("cotal update --self with an unread Manager process", ["update", "--self"], { timeout: 600_000, answer: { when: promptLine, with: "n\n", afterMs: 0 } });
        const text = update.stdout + update.stderr;
        const service = await rig.cotal("daemon status", ["daemon", "status", "--json"]);
        const hosted = ((jsonLine(service.stdout)?.result?.managers ?? []) as Array<{ pid?: number }>).map(row => row.pid).filter(pid => pid !== undefined);
        // A line names a pid when it carries it as the number after "PID" or "pid", not as part of a longer number.
        const naming = (pid: number) => text.split(/\r?\n/).filter(line => new RegExp(`\\b[Pp][Ii][Dd] ${pid}\\b`).test(line));
        const sets = installedConnectorSets();
        console.log(`  ${label}: ${JSON.stringify({ exit: update.exit, standIn: unread, hosted, naming: naming(unread), sets })}`);
        check(`${label}: today the update completes past an unread Manager process`, update.exit === 0, { exit: update.exit, tail: text.slice(-1200) });
        check(`${label}: exactly one line names the unread Manager process by its pid`, naming(unread).length === 1, naming(unread));
        check(`${label}: no line names a Manager the service hosts that way`, hosted.every(pid => naming(pid).length === 0), Object.fromEntries(hosted.map(pid => [pid, naming(pid)])));
        check(`${label}: the connector set the unread Manager may run from is still on disk`, sets.includes(pair.source), { sets });
        check(`${label}: both agents still run as the same processes`, rig.sameAgents(await rig.seats("agents after the update")));
      } finally {
        standIn.kill("SIGKILL");
        try { restore(); } finally { await rig.close(); }
      }
    },
  };
}
