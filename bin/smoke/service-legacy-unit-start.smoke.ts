/**
 * A unit installed with a released private-store receipt, started after an update: it must start.
 *
 * Two kinds of arm. The plain arm installs a first release without updating, writes the unit that release's install leaves
 * (ExecStart on the stable package entry, the private home and environment from the product's renderer and writer, a
 * seed made by that entry's own `ext seed`, and the supervisor receipt through the receipt store with today's
 * whole-home digest), then updates and runs `service start`. The retained arm updates once before writing the unit, so
 * ExecStart names the retained release's entry, then updates again and runs `service start`. Each arm reports the
 * start's exit status, outcome, code, its message as a closed word from the product's own sentences, and the retained
 * action and receipt generation it left, whether the unit started, and the private store as closed words (its seed key
 * count and whether today's whole-home fingerprint of it equals the receipt's). A digest of the store itself is not
 * reported: seed folders carry random names and timestamps, so two runs never share one. A separate diagnostic line
 * per arm names the step the reseed ended at, inferred from the store it left (a settled stamp for the target
 * generation means the seed completed), the fingerprint's refusal and bound, and the store's bytes, entries, keys and
 * sets per key against today's bounds. The plain arm then prints why the seed's own prune kept the older set: it reruns
 * the stable entry's `ext seed` in the private home, after every other fact is read, and maps the kept-set note it
 * prints to a closed word. Set counts read version folders only; `sizesRecord` says whether the prune's kept-set size
 * record is present.
 *
 * Five arms (plain, bound, recover, recover-fails, recover-other) start from the same state, so they share one fixture:
 * one install of the first release, one space, one service definition and unit per arm, and one update to the second
 * release. Only the fixture is shared; each arm has its own definition, instance, unit and private home, and its cells
 * are the same as when it had a fixture of its own. The retained arm keeps an install of its own, because it updates
 * before its unit is written. The arms then run in order, and recover-other runs last because its further update
 * changes the shared install for everything after it. If the shared setup fails, its five arms are NOT REACHED with one
 * line naming the phase. The stand-in keys its start state and its call log by unit, so each arm's printed calls are its
 * own unit's; calls that name no unit (show-environment, daemon-reload, systemd-run, busctl) print once for the
 * fixture. Each arm prints its own phases, and the shared fixture prints one line for the shared phases. An arm's private
 * home is removed once its lines are printed, and each fixture once its arms are done; all share one npm cache.
 *
 * A setup or precondition that does not hold is NOT REACHED.
 *
 * Each arm's unit must start after the update, with no retained action and a private store whose
 * fingerprint equals the receipt. The plain arm's started unit must then stop and uninstall, removing its private home
 * and receipt. A third arm writes a plain install whose store already holds enough sets under the unit's key that one
 * more set of the largest size would pass the total bound (fixtures/private-store-bounds.ts, the one place the bounds
 * live), with the receipt fingerprinted by the checkout; its start must refuse before any action exists, with the store
 * unchanged. Its sets are sparse files written by the suite, not seeds. On a checkout whose fingerprint refuses that
 * store, the receipt carries a digest that matches nothing, and today's reseed refuses at its entry fingerprint with the
 * same outcome, so the cell is green on main and guards that the new bound still refuses before any action.
 * Each arm's cause line also prints fingerprintMs, one pass of the checkout's fingerprint over the store, with
 * fingerprintScope=whole when the pass covered the whole store and partial when the fingerprint refused partway;
 * contentHashMs, the suite's own pass over the same store doing the scan's per-file work (lstat, open, 64 KiB reads into
 * one sha256 per file), so a whole-store number exists even where the fingerprint refuses; and startMs, the whole
 * `service start`, which holds the reseed. The reseed alone is not timed. Each arm then prints one `phases` line:
 * milliseconds for each step it ran (install, first update, space, seed or fill, update, start, reading the result,
 * uninstall, interrupted start, further update, second start) and the arm's total.
 *
 * Three recovery arms start from a plain install's unit, update once, and interrupt the first start's reseed for real:
 * the suite starts `service start` itself and records its pid and start token, waits for the seed's crash cursor under
 * the new set, then kills each descendant of that recorded process (walked only from it, through its threads' children
 * lists), deepest first, by its own pid after rereading its start token. No other process is read or signalled, and
 * nothing is signalled by group. A seed process that has left that tree is not looked for: the arm is NOT REACHED. The
 * reseed then ends unknown with its action kept and no settled stamp for the new generation. The
 * recover arm starts again with the same CLI: the unit must start, with no action left and the store matching the
 * receipt. The recover-fails arm plants an entry the walk refuses (a FIFO) in the interrupted target set, after its first
 * GiB in walk order, so the recovery's inspection refuses before the seed runs again: the unit must hold, its action
 * kept, not started, and the store unchanged. The recover-other arm
 * updates once more before starting: a newer CLI does not recover an older generation, so the unit must hold, with its
 * action kept and its store unchanged. Each recovery arm also prints the interrupted store's bytes per connector set and
 * per key against the per-part bound.
 *
 * A systemctl stand-in first on PATH answers `show-environment` with a configuration folder inside the root and `show`
 * for an owned service unit as loaded and enabled. On `start` for an owned unit it runs the unit's own ExecStart, with
 * the unit's WorkingDirectory, its EnvironmentFile and a fresh INVOCATION_ID, as a detached process, records that
 * process's pid and start time in a state file inside the root, and from then on answers `show` with ActiveState active,
 * that MainPID and that InvocationID while the process lives. So the product's own unit entry runs, checks the unit
 * against the stand-in's answer, records its instance and replaces itself with the service, and the start's readiness
 * reads a real process. The suite does not hold that process by handle, because the stand-in that spawned it has exited;
 * it stops it at the end of the arm by its recorded pid, only while the pid's start time still matches. Every other
 * systemctl call is refused, except `stop`, `disable` and `daemon-reload`: `stop` ends the started process by its recorded pid
 * and start time and waits for it to go, `disable` records the unit as disabled, and a unit whose file is gone reads as
 * not found. Stand-ins for systemd-run and busctl log their call and exit non-zero, and each arm prints
 * the count of calls to all three. Output is fixed labels, closed words and counts.
 *
 * A private measurement on a test machine, not a gated suite: it packs three releases, and seeds fetch the connectors'
 * public dependencies from the npm registry. Packing runs the shared fixture, which regenerates the checkout's
 * gitignored bin/seeded-connectors folder outside the suite's root.
 *
 * Run: pnpm exec tsx bin/smoke/service-legacy-unit-start.smoke.ts
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createSuite, emitSentinel, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { connectorSetKey } from "@cotal-ai/workspace";
import { serviceDefinitionStore } from "../../implementations/cli/src/lib/service-definitions.js";
import { processServiceHost, serviceInstanceStore } from "../../implementations/cli/src/lib/service-instances.js";
import { fingerprintPrivateSystemdTree } from "../../implementations/cli/src/lib/service-private-tree.js";
import { reserveStoppedServiceInstance } from "../../implementations/cli/src/lib/service-stopped-allocation.js";
import { serviceSupervisorStore, type ServiceSupervisorRecord } from "../../implementations/cli/src/lib/service-supervision.js";
import { serviceUnitActionFor } from "../../implementations/cli/src/lib/service-unit-action.js";
import { createSystemdPrivateHome, createSystemdSource } from "../../implementations/cli/src/lib/service-systemd-files.js";
import { renderSystemdServiceEnvironment, renderSystemdServiceUnit, systemdServiceUnitName } from "../../implementations/cli/src/lib/service-systemd-unit.js";
import { installedServiceRegistry, packInstalledServiceBuilds } from "./fixtures/installed-service-packages.js";
import { PER_PART, TOTAL } from "./fixtures/private-store-bounds.js";

if (process.platform !== "linux") skipSuite("legacy unit start: the native unit path is Linux only");

type Arm = "plain" | "retained" | "bound" | "recover" | "recover-fails" | "recover-other";
/** The arms of the shared fixture, in the order they run. recover-other is last: its further update changes the shared
 *  install. */
const SHARED_ARMS = ["plain", "bound", "recover", "recover-fails", "recover-other"] as const;
type SharedArm = typeof SHARED_ARMS[number];
type StartArm = "plain" | "retained";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const { version: checkoutVersion } = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string };
const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(checkoutVersion);
const versions = parts ? [8688, 8689, 8690].map(offset => `${parts[1]}.${parts[2]}.${Number(parts[3]) + offset}`) as [string, string, string] : undefined;
const root = realpathSync(mkdtempSync(join(tmpdir(), "svc-legacy-start-")));
const SPACE = "legacystart";
const STARTS: Record<StartArm, string> = {
  plain: "legacy unit start: a plain install's unit, after an update, starts with its private store matching its receipt",
  retained: "legacy unit start: a retained-entry install's unit, after an update, starts with its private store matching its receipt",
};
const UNINSTALLS = "legacy unit start: the plain arm's started unit stops and uninstalls, removing its private home and receipt";
const BOUNDED = "legacy unit start: a store one largest set short of the total bound refuses its start before any action, unchanged";
const RECOVERS = "legacy unit start: a reseed whose seed was killed mid-write recovers on the next start of the same generation and the unit starts";
const RECOVER_FAILS = "legacy unit start: when that recovery fails, the unit holds with its reseed action kept and does not start";
const RECOVER_OTHER = "legacy unit start: after a further update to another generation, the killed reseed is not recovered: the unit holds, its action kept and its store unchanged";
const ARM_CELLS: Record<Arm, readonly string[]> = {
  plain: [STARTS.plain, UNINSTALLS], retained: [STARTS.retained], bound: [BOUNDED],
  recover: [RECOVERS], "recover-fails": [RECOVER_FAILS], "recover-other": [RECOVER_OTHER],
};
const ALL_CELLS = Object.values(ARM_CELLS).flat();
const OUTCOMES = ["ok", "no-op", "refused", "failed", "partial", "unknown"];
const CODES = ["USAGE_INVALID", "SCHEMA_INVALID", "PERMISSION_DENIED", "TARGET_UNAVAILABLE", "TARGET_NOT_FOUND", "UNSUPPORTED", "CONFLICT",
  "LIFECYCLE_BLOCKED", "OPERATION_UNKNOWN", "OPERATION_PARTIAL", "OPERATION_FAILED", "DEPENDENCY_UNAVAILABLE"];
/** The product's own start and reseed sentences, as closed words. Any other message reads `other`. */
const MESSAGES: Record<string, string> = {
  "the private service reseed did not settle; its exact attempt and store were retained without retry": "reseed-unsettled",
  "the private store changed since its last receipt; it was not overwritten by an automatic reseed": "store-changed",
  "the private store cannot be read as unchanged owned content; no reseed was submitted": "store-unreadable",
  "a native unit attempt is retained; private seeding was not retried": "reseed-attempt-retained",
  "an incomplete installation, removal or native action is retained; the unit was not controlled": "start-attempt-retained",
  "the exact owned unit is not stopped, loaded and unchanged; private seeding did not begin": "reseed-unit-unsettled",
  "the exact unit or private environment differs from its recorded source; no seed was submitted": "reseed-source-differs",
  "the current controller home cannot reproduce the unit's retained private environment": "environment-differs",
  "this stopped unit has no complete same-host private seed provenance for an exact reseed": "no-provenance",
  "the installed private extension store belongs to another CLI generation; update and reseed it while this unit is stopped before native start": "other-generation",
  "the private connector store has no settled stamp for this executable generation; no unit launch was submitted": "no-settled-stamp",
  "the native unit does not have its unchanged loaded and enabled configuration; no action was submitted": "unit-not-exact",
  "the original instance is not settled and stopped under an inactive unit; no duplicate process was requested": "instance-unsettled",
  "the recorded unit file could not be read as unchanged private physical bytes; no native action was submitted": "unit-bytes-differ",
  "the native service start did not settle; its original attempt was retained and the unit action was not retried": "start-unsettled",
  "the owned service process exited before readiness was established": "start-failed",
  "a retained native installation, removal or unit action names this definition; no direct process effect was substituted": "definition-attempt-retained",
  "the unit's private store generation does not match this executable; no process replacement was attempted": "entry-generation-differs",
};
const fixed = (value: unknown, allowed: readonly string[]) => typeof value === "string" && allowed.includes(value) ? value : "other";
const STATES = ["starting", "running", "stopping", "stopped", "failed", "unknown"];
const STORE_CODES = ["TARGET_UNAVAILABLE", "PERMISSION_DENIED", "SCHEMA_INVALID", "CONFLICT", "UNSUPPORTED"];

const suite = createSuite();
let unreached = 0;
const notReached = (label: string, reason: string): void => { console.log(`  NOT REACHED ${label}: ${reason}`); unreached++; };
class Unreached extends Error {}
const need = (condition: unknown, reason: string): void => { if (!condition) throw new Unreached(reason); };

interface Paths { base: string; home: string; prefix: string; standIn: string; managerConfig: string; project: string; callDir: string; stateDir: string; unitDirectory: string; env: NodeJS.ProcessEnv }
/** A unit the suite wrote: its definition (named for its arm), instance, unit name and private home. */
interface Unit { name: string; id: string; unitName: string; privateHome: string }

function fixturePaths(fixture: "shared" | "retained"): Paths {
  const base = join(root, fixture), home = join(base, "home"), prefix = join(base, "prefix"), standIn = join(base, "standin");
  const managerConfig = join(base, "manager-config"), project = join(base, "project");
  const env = smokeTelemetryEnv({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !key.startsWith("npm_config_") && !["INVOCATION_ID", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "NODE_OPTIONS"].includes(key))),
    HOME: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(base, "xdg"), XDG_CACHE_HOME: join(base, "cache"),
    XDG_DATA_HOME: join(base, "data"), XDG_STATE_HOME: join(base, "state"), TMPDIR: join(base, "tmp"), NO_COLOR: "1",
    npm_config_userconfig: join(home, "user.npmrc"), npm_config_globalconfig: join(home, "global.npmrc"), npm_config_audit: "false", npm_config_fund: "false", npm_config_prefix: prefix,
    npm_config_cache: join(root, "npm-cache"),
    PATH: `${standIn}:${join(prefix, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
  });
  return { base, home, prefix, standIn, managerConfig, project, callDir: join(base, "calls"), stateDir: join(base, "started"), unitDirectory: join(managerConfig, "systemd", "user"), env };
}

const stateFile = (p: Paths, unitName: string) => join(p.stateDir, `${unitName}.json`);

/** The stand-in user manager, and fail-closed systemd-run and busctl. Each logs its call as `<tool> <args>`. */
function writeStandIns(p: Paths): void {
  const answers = { LoadState: "loaded", ActiveState: "inactive", SubState: "dead", UnitFileState: "enabled", MainPID: "0", InvocationID: "",
    NeedDaemonReload: "no", DropInPaths: "", ExecMainPID: "0", ExecMainCode: "0", ExecMainStatus: "0" };
  writeFileSync(join(p.standIn, "systemctl"), [
    `#!${process.execPath}`,
    "const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), { spawn } = require('node:child_process');",
    "const args = process.argv.slice(2);",
    `const callDir = ${JSON.stringify(p.callDir)}, stateDir = ${JSON.stringify(p.stateDir)}, unitDirectory = ${JSON.stringify(p.unitDirectory)};`,
    "const owned = (unit) => typeof unit === 'string' && /^cotal-[0-9a-f]{64}\\.service$/.test(unit);",
    "fs.appendFileSync(path.join(callDir, (args.find(owned) ?? '_shared') + '.calls'), 'systemctl ' + args.join(' ') + '\\n');",
    `if (args.join(' ') === '--user show-environment') { process.stdout.write(${JSON.stringify(`HOME=${p.home}\nXDG_CONFIG_HOME=${p.managerConfig}\n`)}); process.exit(0); }`,
    "const stateOf = (unit) => path.join(stateDir, unit + '.json'), disabledOf = (unit) => path.join(stateDir, unit + '.disabled');",
    "const startOf = (pid) => { try { const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); return /^[ZXx]$/.test(fields[0]) ? undefined : fields[19]; } catch { return undefined; } };",
    "const readState = (unit) => { try { return JSON.parse(fs.readFileSync(stateOf(unit), 'utf8')); } catch { return undefined; } };",
    // ExecStart and EnvironmentFile values as service-systemd-unit.ts renders them: each argument backslash-escaped, then
    // `%%` for `%`, double-quoted, then `$$` for `$`; so they are undone in the reverse order. Environment values are
    // double-quoted with backslash escapes.
    "const unquote = (text) => text.replace(/\\\\(.)/g, '$1');",
    "function launch(unit) {",
    "  const bytes = fs.readFileSync(path.join(unitDirectory, unit), 'utf8').split('\\n');",
    "  const line = (key) => { const found = bytes.find((row) => row.startsWith(key + '=')); if (found === undefined) process.exit(1); return found.slice(key.length + 1); };",
    "  const argv = [...line('ExecStart').matchAll(/\"((?:[^\"\\\\]|\\\\.)*)\"/g)].map((match) => unquote(match[1].replaceAll('$$', '$').replaceAll('%%', '%')));",
    "  const cwd = line('WorkingDirectory').replaceAll('%%', '%');",
    "  const environmentFile = unquote(line('EnvironmentFile').replaceAll('%%', '%'));",
    "  const env = { HOME: " + JSON.stringify(p.home) + " };",
    "  for (const row of fs.readFileSync(environmentFile, 'utf8').split('\\n')) { const match = /^([A-Z_][A-Z0-9_]*)=\"((?:[^\"\\\\]|\\\\.)*)\"$/.exec(row); if (match) env[match[1]] = unquote(match[2]); }",
    "  const invocation = crypto.randomBytes(16).toString('hex');",
    "  env.INVOCATION_ID = invocation;",
    "  const child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: 'ignore' });",
    "  if (!child.pid) process.exit(1);",
    "  const start = startOf(child.pid);",
    "  const tmp = stateOf(unit) + '.' + process.pid;",
    "  fs.writeFileSync(tmp, JSON.stringify({ unit, pid: child.pid, start, invocation }));",
    "  fs.renameSync(tmp, stateOf(unit));",
    "  child.unref();",
    "  process.exit(start ? 0 : 1);",
    "}",
    "function stop(unit) {",
    "  const state = readState(unit);",
    "  if (!state || state.unit !== unit) process.exit(0);",
    "  if (startOf(state.pid) === state.start) { try { process.kill(state.pid, 'SIGTERM'); } catch {} }",
    "  const until = Date.now() + 10000;",
    "  while (startOf(state.pid) === state.start) { if (Date.now() > until) process.exit(1); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }",
    "  process.exit(0);",
    "}",
    "const verb = args.find((arg) => ['start', 'stop', 'disable', 'daemon-reload'].includes(arg));",
    "if (args[0] === '--user' && verb === 'daemon-reload') process.exit(0);",
    "else if (args[0] === '--user' && (verb === 'start' || verb === 'stop' || verb === 'disable')) {",
    "  const unit = args[args.length - 1]; if (!owned(unit)) process.exit(1);",
    "  if (verb === 'start') launch(unit); else if (verb === 'stop') stop(unit); else { fs.writeFileSync(disabledOf(unit), unit); process.exit(0); }",
    "}",
    "else if (args[0] === '--user' && args[1] === 'show' && owned(args[2])) {",
    "  const unit = args[2];",
    `  const answers = ${JSON.stringify(answers)};`,
    "  answers.Id = unit; answers.FragmentPath = path.join(unitDirectory, unit);",
    "  if (fs.existsSync(disabledOf(unit))) answers.UnitFileState = 'disabled';",
    "  if (!fs.existsSync(answers.FragmentPath)) { answers.LoadState = 'not-found'; answers.UnitFileState = ''; answers.FragmentPath = ''; answers.ActiveState = 'inactive'; answers.SubState = 'dead'; }",
    "  const state = readState(unit);",
    "  if (state && state.unit === unit && answers.LoadState === 'loaded') {",
    "    answers.InvocationID = state.invocation; answers.ExecMainPID = String(state.pid);",
    "    if (startOf(state.pid) === state.start) { answers.ActiveState = 'active'; answers.SubState = 'running'; answers.MainPID = String(state.pid); }",
    "    else { answers.ExecMainCode = '2'; answers.ExecMainStatus = '15'; }",
    "  }",
    "  for (const arg of args) if (arg.startsWith('--property=')) { const name = arg.slice(11); if (!(name in answers)) process.exit(1); process.stdout.write(name + '=' + answers[name] + '\\n'); }",
    "} else process.exit(1);",
    "",
  ].join("\n"));
  chmodSync(join(p.standIn, "systemctl"), 0o700);
  for (const tool of ["systemd-run", "busctl"]) {
    writeFileSync(join(p.standIn, tool), [
      `#!${process.execPath}`,
      `require('node:fs').appendFileSync(${JSON.stringify(join(p.callDir, "_shared.calls"))}, ${JSON.stringify(tool)} + ' ' + process.argv.slice(2).join(' ') + '\\n');`,
      "process.exit(1);",
      "",
    ].join("\n"));
    chmodSync(join(p.standIn, tool), 0o700);
  }
}

/** Calls the stand-ins logged under one name (a unit, or `_shared` for calls that name none), as `<tool>=<count>`. */
function standInCalls(p: Paths, logName: string, tools: readonly string[]): string {
  const log = join(p.callDir, `${logName}.calls`);
  const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  return tools.map(tool => `${tool}=${lines.filter(line => line === tool || line.startsWith(`${tool} `)).length}`).join(" ");
}

/** Stop the process the stand-in started for one unit, only while its pid still has the recorded start time. */
function stopStarted(p: Paths, unitName: string): void {
  let state: { pid?: unknown; start?: unknown } | undefined;
  try { state = JSON.parse(readFileSync(stateFile(p, unitName), "utf8")); } catch { return; }
  if (typeof state?.pid !== "number" || typeof state.start !== "string") return;
  try {
    const stat = readFileSync(`/proc/${state.pid}/stat`, "utf8");
    if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === state.start) process.kill(state.pid, "SIGTERM");
  } catch { /* already gone */ }
}

/** The private store as closed words: its seed key count, and whether today's fingerprint of it equals the receipt's. */
function storeWords(privateHome: string, recorded: string | undefined): string {
  const installs = join(privateHome, "config", "cotal", "installs");
  const keys = (() => { try { return readdirSync(installs).filter(name => /^[0-9a-f]{64}$/.test(name)).length; } catch { return 0; } })();
  let digest: string;
  try { digest = fingerprintPrivateSystemdTree(privateHome) === recorded ? "matches" : "differs"; }
  catch (error) { digest = `refused-${fixed((error as { code?: unknown }).code, STORE_CODES)}`; }
  return `storeKeys=${keys} storeDigest=${digest}`;
}

/** Today's fingerprint refusals, as the bound each names. */
const BOUNDS: ReadonlyArray<[string, string]> = [
  ["the private unit store exceeds its bounded entry census", "entries"],
  ["the private unit store exceeds its bounded byte census", "bytes"],
  ["a private unit store link exceeds its bounded source", "link"],
];
/** The reasons `pruneConnectorSets` and the process check give for keeping an older set, as closed words. The update
 *  gate (lineage, snapshot, recovery record, another installation writer) returns before any per-set reason and prints
 *  no kept line, so it reads `not-run`; those four cannot be told apart from the notes. */
const KEPT_REASONS: ReadonlyArray<[string, string]> = [
  ["an update can still roll back to it", "rollback"],
  ["connector recovery files are present", "durable"],
  ["a seat holder is live or its exit cannot be verified", "durable"],
  ["the connector selection does not match this installation", "durable"],
  ["connector writes or recovery are unfinished", "durable"],
  ["a connector writer is active", "durable"],
  ["a running process reported this version", "process-reported"],
  ["a running process did not report a valid version", "process-reported"],
  ["a running process could still use this set", "process-running"],
  ["local process liveness could not be verified", "process-unreadable"],
  ["the process check did not finish", "process-timeout"],
  ["a Cotal process is running under another account", "process-other-account"],
  ["a running Manager or daemon has no proven connector version", "process-control-unproven"],
  ["holder or connector state could not be read", "unknown"],
];

/** Why the seed's own prune kept the older set under the unit's key. The product's seed child prints its kept-set notes
 *  to a stderr the reseed drops, so this reruns that entry's own `ext seed` in the private home with the product's seed
 *  environment, reads its notes, and maps each note's reason through KEPT_REASONS. It is a test-run seed that can
 *  remove the older set, so it runs after every graded and cause fact is read. `removed` means the older set is gone
 *  after the rerun, `none` that there was no older set, `not-run` that no kept line was printed while the older set
 *  stayed, `unknown` any other reason. */
function keptWords(p: Paths, privateHome: string, entry: string, key: string): string {
  const sets = join(privateHome, "config", "cotal", "installs", key, "sets");
  const versionsBefore = versionSets(sets).length;
  if (versionsBefore < 2) return "keptReason=none";
  const seedEnv: NodeJS.ProcessEnv = smokeTelemetryEnv({ PATH: p.env.PATH, COTAL_HOME: privateHome, XDG_CONFIG_HOME: join(privateHome, "config") });
  for (const name of ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"]) if (p.env[name] !== undefined) seedEnv[name] = p.env[name];
  const rerun = spawnSync(process.execPath, [entry, "ext", "seed"], { env: seedEnv, encoding: "utf8", timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "ignore", "pipe"] });
  const words = new Set<string>();
  for (const line of String(rerun.stderr ?? "").split("\n")) {
    const at = line.indexOf(" kept (");
    if (!line.startsWith("Connector set ") || at < 0) continue;
    const reason = line.slice(line.indexOf("): ", at) + 3);
    words.add(KEPT_REASONS.find(([text]) => reason.startsWith(text))?.[1] ?? "unknown");
  }
  const versionsAfter = versionSets(sets).length;
  const word = words.size ? [...words].sort().join("+") : versionsAfter < versionsBefore ? "removed" : "not-run";
  return `keptReason=${word} rerunExit=${rerun.status === null ? "signal" : rerun.status} setsBefore=${versionsBefore} setsAfter=${versionsAfter}`;
}

/** A connector set's folder name under `installs/<key>/sets`: a version. The same folder also holds the lineage
 *  (`current.json`) and the kept-set size record (`sizes.json`). */
const SET_NAME = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const versionSets = (sets: string): string[] => { try { return readdirSync(sets).filter(name => SET_NAME.test(name)).sort(); } catch { return []; } };

const MARKERS = ["reconcile.cursor.json", "reconcile.recovery.json", "reconcile.child.json", "reconcile.lock"];

/** Entries and regular-file bytes under a path, counted as today's fingerprint counts them: links not followed. */
function measure(path: string): { entries: number; bytes: number } {
  let entries = 0, bytes = 0;
  const walk = (at: string): void => {
    entries++;
    let stat;
    try { stat = lstatSync(at); } catch { return; }
    if (stat.isFile()) bytes += stat.size;
    else if (stat.isDirectory()) for (const name of (() => { try { return readdirSync(at); } catch { return []; } })()) walk(join(at, name));
  };
  walk(path);
  return { entries, bytes };
}

/** The scan's per-file work over a whole store, timed: lstat every entry, and read every regular file in 64 KiB
 *  chunks into its own sha256. Links are not followed. Milliseconds. */
function timeContentHash(home: string): number {
  const began = performance.now(), buffer = Buffer.allocUnsafe(64 * 1024);
  const walk = (at: string): void => {
    const stat = lstatSync(at);
    if (stat.isDirectory()) { for (const name of readdirSync(at).sort()) walk(join(at, name)); return; }
    if (!stat.isFile()) return;
    const fd = openSync(at, "r"), hash = createHash("sha256");
    try { for (let read = readSync(fd, buffer, 0, buffer.length, null); read; read = readSync(fd, buffer, 0, buffer.length, null)) hash.update(buffer.subarray(0, read)); }
    finally { closeSync(fd); }
    hash.digest();
  };
  try { walk(home); } catch { return -1; }
  return Math.round(performance.now() - began);
}

/** Why the reseed ended, read from the store it left: `seed` when no settled stamp for the target generation exists
 *  under any key, `fingerprint` when one does and today's fingerprint refuses, else `other`; the refusal's code and
 *  bound; and the store's numbers against today's bounds. Read after the start, so it is an inference from the end
 *  state, not an observation of the throw. */
function causeWords(privateHome: string, target: string): string {
  const installs = join(privateHome, "config", "cotal", "installs");
  const list = (dir: string) => { try { return readdirSync(dir).sort(); } catch { return []; } };
  const keys = list(installs).filter(name => /^[0-9a-f]{64}$/.test(name));
  let settled = false, markers = 0;
  const setsPerKey: number[] = [], sizesRecords: string[] = [];
  for (const key of keys) {
    const sets = versionSets(join(installs, key, "sets"));
    setsPerKey.push(sets.length);
    sizesRecords.push(existsSync(join(installs, key, "sets", "sizes.json")) ? "yes" : "no");
    for (const set of sets) for (const rootName of list(join(installs, key, "sets", set))) {
      const seed = join(installs, key, "sets", set, rootName, "seed");
      const present = MARKERS.filter(name => existsSync(join(seed, name))).length;
      markers += present;
      try {
        const stamp = JSON.parse(readFileSync(join(seed, "stamp.json"), "utf8")) as { generation?: unknown };
        if (stamp.generation === target && present === 0) settled = true;
      } catch { /* no stamp in this set */ }
    }
  }
  let refusal = "accepted";
  const began = performance.now();
  try { fingerprintPrivateSystemdTree(privateHome); }
  catch (error) {
    const code = fixed((error as { code?: unknown }).code, STORE_CODES), message = (error as { message?: unknown }).message;
    refusal = code === "TARGET_UNAVAILABLE" ? `${code}/${BOUNDS.find(([text]) => text === message)?.[1] ?? "other"}` : code;
  }
  const fingerprintMs = Math.round(performance.now() - began);
  const contentHashMs = timeContentHash(privateHome);
  const step = !settled ? "seed" : refusal !== "accepted" ? "fingerprint" : "other";
  const { entries, bytes } = measure(privateHome);
  return `step=${step} refusal=${refusal} targetStamp=${settled ? "settled" : "absent"} markers=${markers} fingerprintMs=${fingerprintMs} fingerprintScope=${refusal === "accepted" ? "whole" : "partial"} contentHashMs=${contentHashMs} bytes=${bytes} byteBound=${PER_PART.bytes}`
    + ` entries=${entries} entryBound=${PER_PART.entries} keys=${keys.length} setsPerKey=${setsPerKey.join("+") || "none"} sizesRecord=${sizesRecords.join("+") || "none"}`;
}

/** The CLI's exit status and stdout. */
async function run(p: Paths, args: string[], extra: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string }> {
  return exec(join(p.prefix, "bin", "cotal"), args, { cwd: p.project, env: { ...p.env, ...extra }, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })
    .then(({ stdout }) => ({ code: 0, stdout }), (error: { code?: unknown; stdout?: unknown }) => ({ code: typeof error.code === "number" ? error.code : -1, stdout: String(error.stdout ?? "") }));
}

/** The single retained generation the prefix's store selects, as its entry path, or undefined. */
function selectedEntry(p: Paths): string | undefined {
  const store = join(p.prefix, "lib", ".cotal-generations");
  const active = existsSync(store) ? readdirSync(store).filter(name => /^\.active-[a-f0-9]{64}\.json$/.test(name)) : [];
  if (active.length !== 1) return undefined;
  try {
    const id = (JSON.parse(readFileSync(join(store, active[0]!), "utf8")) as { generation?: { id?: unknown } }).generation?.id;
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) return undefined;
    const entry = join(store, id, "cotal-ai", "dist", "cotal.js");
    return existsSync(entry) && realpathSync(entry) === entry ? entry : undefined;
  } catch { return undefined; }
}

const stableEntry = (p: Paths) => join(p.prefix, "lib", "node_modules", "cotal-ai", "dist", "cotal.js");

/** Write the unit, private home, seed and receipt an install of generation `generation` leaves for `entry`. `fill`
 *  replaces the entry's own seed when given; the receipt's digest is then the checkout's fingerprint, or a value that
 *  matches no store when the checkout refuses it. */
function writeUnit(p: Paths, name: string, entry: string, generation: string, fill?: (privateHome: string) => void): Unit {
  process.env.COTAL_HOME = p.env.COTAL_HOME;
  const definition = serviceDefinitionStore(SPACE).read(name);
  need(definition && definition.record.value.launch.type === "process", "the service definition could not be read");
  const launch = definition!.record.value.launch as { type: "process"; cwd: string };
  const instance = reserveStoppedServiceInstance(definition!);
  const id = instance.name, unitName = systemdServiceUnitName(SPACE, name, id);
  const unitPath = join(p.unitDirectory, unitName), privateHome = join(p.unitDirectory, "cotal-service", unitName.slice(0, -".service".length));
  const controlHome = p.env.COTAL_HOME!, searchPath = p.env.PATH!, environmentFile = join(privateHome, "environment");
  const unit = renderSystemdServiceUnit({ space: SPACE, definition: name, instanceId: id, controlHome, workingDirectory: launch.cwd, environmentFile, cli: [process.execPath, entry] });
  const environment = renderSystemdServiceEnvironment({ controlHome, configHome: join(privateHome, "config"), searchPath });
  createSystemdPrivateHome(p.unitDirectory, privateHome);
  createSystemdSource(environmentFile, environment.bytes, environment.sha256, true);
  const seedEnv: NodeJS.ProcessEnv = smokeTelemetryEnv({ PATH: searchPath, COTAL_HOME: privateHome, XDG_CONFIG_HOME: join(privateHome, "config") });
  for (const key of ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"]) if (p.env[key] !== undefined) seedEnv[key] = p.env[key];
  if (fill) fill(privateHome);
  else {
    const seed = spawnSync(process.execPath, [entry, "ext", "seed"], { env: seedEnv, timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "ignore", "ignore"] });
    need(seed.status === 0, "the install entry's own seed did not complete");
  }
  createSystemdSource(unitPath, unit.bytes, unit.sha256);
  let privateTreeSha256: string;
  try { privateTreeSha256 = fingerprintPrivateSystemdTree(privateHome); }
  catch (error) { if (!fill) throw error; privateTreeSha256 = "0".repeat(64); }
  const host = processServiceHost();
  need(host.uid !== undefined, "this host has no user id for a receipt");
  const receipt: ServiceSupervisorRecord = { schemaVersion: 1, space: SPACE, definition: name, definitionRevision: definition!.record.revision,
    instanceId: id, machine: host.machine, uid: host.uid!, mechanism: "systemd-user", unit: unit.unit, unitPath, unitSha256: unit.sha256,
    privateHome, environmentSha256: environment.sha256, searchPath, privateTreeSha256,
    seededGeneration: generation, installedAt: new Date().toISOString() };
  need(serviceSupervisorStore(SPACE).commit(id, undefined, receipt), "the supervisor receipt did not publish");
  return { name, id, unitName: unit.unit, privateHome };
}

/** The connector-store key a process started on `entry` reads, as the CLI computes it on Linux. */
const retentionKeyOf = (entry: string) => createHash("sha256").update(entry).digest("hex");

const label = (version: unknown) => version === versions![0] ? "v0" : version === versions![1] ? "v1" : version === versions![2] ? "v2" : "other";

/** What one arm observed: its closed line, and the facts its own cells grade. */
interface ArmResult { line: string; starts: boolean; uninstalled?: string; refusedUnchanged?: boolean }

/** The bound arm's store: sets under the unit's key, each one MiB under the per-part bound, as many as fit inside the
 *  total, so one more set of the same size would pass it. Sparse, so no bytes are written. */
function fillToBound(key: string): (privateHome: string) => void {
  const size = PER_PART.bytes - 1024 * 1024, count = Math.floor(TOTAL.bytes / size);
  return (privateHome) => {
    for (let index = 0; index < count; index++) {
      const set = join(privateHome, "config", "cotal", "installs", key, "sets", `0.0.${index + 1}`, "cotal-0000000000000000");
      mkdirSync(set, { recursive: true, mode: 0o700 });
      const fd = openSync(join(set, "payload.bin"), "w", 0o600);
      try { ftruncateSync(fd, size); } finally { closeSync(fd); }
    }
  };
}

/** Every entry under a home, hashed with its kind, mode, size, times and inode: equal means unchanged. */
function snapshot(home: string): string {
  const digest = createHash("sha256");
  const walk = (at: string, name: string): void => {
    const stat = lstatSync(at);
    digest.update(`${name}\0${stat.mode}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}\0${stat.ino}\n`);
    if (stat.isDirectory()) for (const child of readdirSync(at).sort()) walk(join(at, child), `${name}/${child}`);
  };
  walk(home, ".");
  return digest.digest("hex");
}

/** Stop and uninstall the started unit through the CLI, and read what is left. */
async function uninstallWords(p: Paths, unit: Unit): Promise<string> {
  const stopped = await run(p, ["service", "stop", unit.name, "--space", SPACE, "--instance", unit.id, "--yes", "--json"]);
  const removed = await run(p, ["service", "uninstall", unit.name, "--space", SPACE, "--instance", unit.id, "--yes", "--json"]);
  const receipt = (() => { try { return serviceSupervisorStore(SPACE).read(unit.id) ? "kept" : "removed"; } catch { return "unreadable"; } })();
  return `stopExit=${stopped.code} uninstallExit=${removed.code} privateHome=${existsSync(unit.privateHome) ? "kept" : "removed"} receipt=${receipt}`;
}

/** Milliseconds per named phase of one arm, printed once as `<arm> phases <name>=<ms> … totalMs=<ms>`. */
function phaseClock() {
  const began = performance.now(), phases: [string, number][] = [];
  let mark = began;
  return {
    lap(name: string): void { const now = performance.now(); phases.push([name, Math.round(now - mark)]); mark = now; },
    line(label: string): string { return `    legacy unit start: ${label} phases ${phases.map(([name, ms]) => `${name}=${ms}`).join(" ")} totalMs=${Math.round(performance.now() - began)}`; },
  };
}
type PhaseClock = ReturnType<typeof phaseClock>;

/** A fixture's install of the first release, its stand-ins, its space and the service script. */
async function installFixture(p: Paths, registries: { url: string }[], clock: PhaseClock): Promise<string> {
  for (const dir of [p.home, join(p.home, ".cotal"), p.prefix, p.standIn, p.managerConfig, p.project, p.callDir, p.stateDir, join(p.base, "xdg"), join(p.base, "tmp")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeStandIns(p);
  const script = join(p.base, "service.sh");
  writeFileSync(script, "#!/bin/sh\nexec sleep 120\n");
  chmodSync(script, 0o700);
  const installed = await exec("npm", ["install", "--global", "--prefix", p.prefix, `--registry=${registries[0]!.url}`, `cotal-ai@${versions![0]}`], { cwd: p.project, env: p.env, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 }).then(() => true, () => false);
  need(installed, "install: the first npm install failed");
  clock.lap("installMs");
  return script;
}

/** One arm's definition (named for the arm) and unit, written as the release before the update left them. */
async function addUnit(p: Paths, arm: Arm, script: string, entry: string, generation: string, clock: PhaseClock): Promise<Unit> {
  const added = await run(p, ["service", "add", arm, "--space", SPACE, "--exec", script, "--cwd", p.project, "--json"]);
  need(added.code === 0, `space: the ${arm} service definition could not be added`);
  const fill = arm === "bound" ? fillToBound(retentionKeyOf(realpathSync(stableEntry(p)))) : undefined;
  let unit: Unit;
  try { unit = writeUnit(p, arm, entry, generation, fill); }
  catch (error) { throw new Unreached(`seed: ${error instanceof Unreached ? error.message : `the ${arm} unit could not be written through the product's own writers`}`); }
  clock.lap(arm === "bound" ? `${arm}FillMs` : `${arm}SeedMs`);
  return unit;
}

/** The shared fixture: one install of the first release, one space, a unit per shared arm, and one update to the second
 *  release. A failure names the phase it stopped in. */
async function setupShared(registries: { url: string }[], clock: PhaseClock): Promise<{ p: Paths; units: Record<SharedArm, Unit> }> {
  const p = fixturePaths("shared");
  const script = await installFixture(p, registries, clock);
  need((await run(p, ["space", "create", SPACE, "--root", p.project, "--json"])).code === 0, "space: the space could not be created");
  clock.lap("spaceMs");
  const entry = realpathSync(stableEntry(p));
  const units = {} as Record<SharedArm, Unit>;
  for (const arm of SHARED_ARMS) units[arm] = await addUnit(p, arm, script, entry, versions![0], clock);
  need((await run(p, ["update", "--self"], { npm_config_registry: registries[1]!.url })).code === 0, "update: the update before the starts did not complete");
  clock.lap("updateMs");
  return { p, units };
}

/** The retained arm's own fixture: it updates once before its unit is written, so the unit names a retained release. */
async function setupRetained(registries: { url: string }[], clock: PhaseClock): Promise<{ p: Paths; unit: Unit }> {
  const p = fixturePaths("retained");
  const script = await installFixture(p, registries, clock);
  need((await run(p, ["update", "--self"], { npm_config_registry: registries[1]!.url })).code === 0, "update: the first update did not complete");
  const retained = selectedEntry(p);
  need(retained, "update: the first update did not select a retained release");
  clock.lap("firstUpdateMs");
  need((await run(p, ["space", "create", SPACE, "--root", p.project, "--json"])).code === 0, "space: the space could not be created");
  clock.lap("spaceMs");
  const unit = await addUnit(p, "retained", script, retained!, versions![1], clock);
  need((await run(p, ["update", "--self"], { npm_config_registry: registries[2]!.url })).code === 0, "update: the update before the start did not complete");
  clock.lap("updateMs");
  return { p, unit };
}

/** The closed observation of one finished `service start`. */
function observe(p: Paths, unit: Unit, started: { code: number; stdout: string }) {
  let doc: { outcome?: unknown; error?: { code?: unknown; message?: unknown } } | undefined;
  try { doc = JSON.parse(started.stdout); } catch { doc = undefined; }
  const message = typeof doc?.error?.message === "string" ? MESSAGES[doc.error.message] ?? "other" : "none";
  const receipt = serviceSupervisorStore(SPACE).read(unit.id)?.record.value;
  const action = (() => { try { return serviceUnitActionFor(SPACE, unit.id)?.record.value; } catch { return "unreadable" as const; } })();
  const actionWords = action === "unreadable" ? "unreadable" : action ? `${fixed(action.operation, ["start", "stop", "reseed"])}/${fixed(action.position, ["planned", "submitted", "acknowledged", "unknown"])}` : "none";
  const instance = (() => { try { return serviceInstanceStore(SPACE).read(unit.id)?.record.value; } catch { return undefined; } })();
  const launched = existsSync(stateFile(p, unit.unitName));
  const startedWord = launched && instance?.state === "running" ? "yes" : "no";
  const store = storeWords(unit.privateHome, receipt?.privateTreeSha256);
  const line = `exit=${started.code} outcome=${doc ? fixed(doc.outcome, OUTCOMES) : "no-json"} code=${doc?.error?.code === undefined ? "none" : fixed(doc.error.code, CODES)}`
    + ` message=${message} action=${actionWords} receipt=${label(receipt?.seededGeneration)} started=${startedWord}`
    + ` launched=${launched ? "yes" : "no"} instance=${instance ? fixed(instance.state, STATES) : "none"} ${store}`;
  return { line, doc, message, actionWords, startedWord, starts: started.code === 0 && startedWord === "yes" && actionWords === "none" && store.endsWith("storeDigest=matches") };
}

/** One arm's start and what it grades, timed under its own name. `next` is the generation the start reseeds to, and
 *  `furtherRegistry` serves the generation after it. */
async function runArm(arm: Arm, p: Paths, unit: Unit, next: number, furtherRegistry: string): Promise<ArmResult> {
  const clock = phaseClock();
  try { return arm === "recover" || arm === "recover-fails" || arm === "recover-other" ? await runRecoverArm(arm, p, unit, next, clock, furtherRegistry) : await runStartArm(arm, p, unit, next, clock); }
  finally { console.log(clock.line(arm)); }
}

async function runStartArm(arm: Arm, p: Paths, unit: Unit, next: number, clock: PhaseClock): Promise<ArmResult> {
  const before = arm === "bound" ? snapshot(unit.privateHome) : undefined;
  const began = performance.now();
  const started = await run(p, ["service", "start", unit.name, "--space", SPACE, "--json"]);
  const startMs = Math.round(performance.now() - began);
  clock.lap("startMs");
  const { line, doc, message, actionWords, starts } = observe(p, unit, started);
  console.log(`    legacy unit start: ${arm} calls ${standInCalls(p, unit.unitName, ["systemctl"])}`);
  console.log(`    legacy unit start: ${arm} cause ${causeWords(unit.privateHome, versions![next]!)} startMs=${startMs}`);
  if (arm === "bound") {
    const unchanged = snapshot(unit.privateHome) === before;
    console.log(`    legacy unit start: bound store=${unchanged ? "unchanged" : "changed"}`);
    return { line, starts, refusedUnchanged: started.code === 2 && doc?.error?.code === "CONFLICT" && message === "store-unreadable" && actionWords === "none" && unchanged };
  }
  // The prune rerun can remove a set, which would change the store an uninstall checks, so a started unit is
  // uninstalled instead, and the rerun runs only for a start that failed.
  let uninstalled: string | undefined;
  clock.lap("readMs");
  if (arm === "plain" && starts) {
    uninstalled = await uninstallWords(p, unit);
    clock.lap("uninstallMs");
    console.log(`    legacy unit start: plain uninstall ${uninstalled}`);
  } else if (arm === "plain") console.log(`    legacy unit start: ${arm} prune ${keptWords(p, unit.privateHome, stableEntry(p), retentionKeyOf(realpathSync(stableEntry(p))))}`);
  stopStarted(p, unit.unitName);
  return { line, starts, uninstalled };
}

/** A process's start token (field 22 of /proc/<pid>/stat), or undefined once it is gone or a zombie. */
function startToken(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return /^[ZXx]$/.test(fields[0] ?? "") ? undefined : fields[19];
  } catch { return undefined; }
}

/** The descendants of one recorded process, deepest first, each with its start token read now. Walked only from that
 *  pid, through each of its threads' children lists; no other process is read. */
function descendants(root: { pid: number; start: string }): { pid: number; start: string }[] {
  if (startToken(root.pid) !== root.start) return [];
  const found: { pid: number; start: string; depth: number }[] = [];
  const walk = (pid: number, depth: number): void => {
    let tids: string[];
    try { tids = readdirSync(`/proc/${pid}/task`); } catch { return; }
    for (const tid of tids) {
      let children: string[];
      try { children = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").split(" ").filter(Boolean); } catch { continue; }
      for (const child of children.map(Number)) {
        const start = startToken(child);
        if (start === undefined || found.some(row => row.pid === child)) continue;
        found.push({ pid: child, start, depth });
        walk(child, depth + 1);
      }
    }
  };
  walk(root.pid, 0);
  return found.sort((a, b) => b.depth - a.depth).map(({ pid, start }) => ({ pid, start }));
}

/** The private store's regular-file bytes per connector set and per key, as `<key index>:<set>=<bytes>` and
 *  `key<index>=<bytes>`, keys and sets in sorted order, plus everything else as `outside=<bytes>`. Links not followed. */
function bytesPerSet(privateHome: string): string {
  const installs = join(privateHome, "config", "cotal", "installs");
  const list = (dir: string) => { try { return readdirSync(dir).sort(); } catch { return []; } };
  const keys = list(installs).filter(name => /^[0-9a-f]{64}$/.test(name));
  const parts: string[] = [];
  let inKeys = 0;
  keys.forEach((key, index) => {
    let keyBytes = 0;
    for (const set of versionSets(join(installs, key, "sets"))) {
      const { bytes } = measure(join(installs, key, "sets", set));
      keyBytes += bytes;
      parts.push(`set${index}:${set === versions![0] ? "v0" : set === versions![1] ? "v1" : set === versions![2] ? "v2" : "other"}=${bytes}`);
    }
    const whole = measure(join(installs, key)).bytes;
    inKeys += whole;
    parts.push(`key${index}=${whole}`, `key${index}OutsideSets=${whole - keyBytes}`);
  });
  parts.push(`outside=${measure(privateHome).bytes - inKeys}`);
  return parts.join(" ");
}

/** Whether the seed's crash cursor exists under the target generation's set, under any key. */
function cursorPresent(privateHome: string, generation: string): boolean {
  const installs = join(privateHome, "config", "cotal", "installs");
  const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
  return list(installs).some(key => list(join(installs, key, "sets", generation)).some(rootName => existsSync(join(installs, key, "sets", generation, rootName, "seed", "reconcile.cursor.json"))));
}

/** Run `service start` from the suite, record its pid and start token, and once the seed's crash cursor is written
 *  kill every descendant of that recorded process, deepest first, each by its own pid after its start token is read
 *  again. The start itself is not signalled, so it settles its reseed as unknown. A descendant that has left the tree
 *  is not looked for; `none` means the cursor appeared with no descendant to stop. Returns once the start has exited. */
async function interruptedStart(p: Paths, unit: Unit, generation: string): Promise<{ killed: number; tree: "stopped" | "none" | "cursor-absent" }> {
  const child = spawn(join(p.prefix, "bin", "cotal"), ["service", "start", unit.name, "--space", SPACE, "--json"], { cwd: p.project, env: p.env, stdio: "ignore" });
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const pid = child.pid, start = pid === undefined ? undefined : startToken(pid);
  let killed = 0, tree: "stopped" | "none" | "cursor-absent" = "cursor-absent";
  const until = Date.now() + 10 * 60_000;
  while (pid !== undefined && start !== undefined && Date.now() < until && child.exitCode === null && child.signalCode === null) {
    if (cursorPresent(unit.privateHome, generation)) {
      const below = descendants({ pid, start });
      tree = below.length ? "stopped" : "none";
      for (const row of below) {
        if (row.pid <= 1 || startToken(row.pid) !== row.start) continue;
        try { process.kill(row.pid, "SIGKILL"); killed++; } catch { /* exited between the read and the signal */ }
      }
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  // The start is waited for until the same deadline, then let go: an unref'd child no longer holds the suite open.
  const settled = await Promise.race([exited.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), Math.max(0, until - Date.now())).unref())]);
  if (!settled) { child.unref(); throw new Unreached("the interrupted start did not exit before its deadline"); }
  return { killed, tree };
}

/** A recovery arm: interrupt the first start's reseed, then start again as the arm says. */
async function runRecoverArm(arm: "recover" | "recover-fails" | "recover-other", p: Paths, unit: Unit, next: number, clock: PhaseClock, furtherRegistry: string): Promise<ArmResult> {
  const { killed, tree } = await interruptedStart(p, unit, versions![next]!);
  clock.lap("interruptedStartMs");
  const left = observe(p, unit, { code: -1, stdout: "" });
  console.log(`    legacy unit start: ${arm} interrupted tree=${tree} killed=${killed} action=${left.actionWords} ${causeWords(unit.privateHome, versions![next]!)}`);
  console.log(`    legacy unit start: ${arm} interrupted bytes ${bytesPerSet(unit.privateHome)} perPartBound=${PER_PART.bytes}`);
  // The key a recovery names comes from the shared function over the entry the seed ran on; the seed's own folder for the
  // target generation must be that key.
  const seedKeys = readdirSync(join(unit.privateHome, "config", "cotal", "installs")).filter(name => existsSync(join(unit.privateHome, "config", "cotal", "installs", name, "sets", versions![next]!)));
  console.log(`    legacy unit start: ${arm} interrupted targetKey=${seedKeys.length === 1 && seedKeys[0] === connectorSetKey(realpathSync(stableEntry(p))) ? "matches" : `differs-${seedKeys.length}`}`);
  need(tree !== "none", "the seed's processes were not under the start the suite ran");
  need(tree === "stopped" && killed > 0 && left.actionWords === "reseed/unknown", "the first start's reseed could not be interrupted partway");
  need(causeWords(unit.privateHome, versions![next]!).includes("targetStamp=absent"), "the interrupted seed left a settled stamp");
  clock.lap("readMs");
  if (arm === "recover-other") {
    need((await run(p, ["update", "--self"], { npm_config_registry: furtherRegistry })).code === 0, "the further update did not complete");
    clock.lap("furtherUpdateMs");
  }
  if (arm === "recover-fails") {
    // `z-fifo` sorts after the set's `cotal-<hex>` root, so the walk reaches it after the set's first GiB.
    const fifo = spawnSync("mkfifo", ["-m", "600", join(unit.privateHome, "config", "cotal", "installs", connectorSetKey(realpathSync(stableEntry(p))), "sets", versions![next]!, "z-fifo")]);
    need(fifo.status === 0, "the refused entry could not be planted in the target set");
  }
  const before = snapshot(unit.privateHome);
  const started = await run(p, ["service", "start", unit.name, "--space", SPACE, "--json"]);
  clock.lap("secondStartMs");
  const seen = observe(p, unit, started);
  const unchanged = snapshot(unit.privateHome) === before;
  console.log(`    legacy unit start: ${arm} calls ${standInCalls(p, unit.unitName, ["systemctl"])}`);
  console.log(`    legacy unit start: ${arm} second store=${unchanged ? "unchanged" : "changed"}`);
  stopStarted(p, unit.unitName);
  // A failed recovery must be the reseed's own decision, not the definition-wide gate in front of every start. Another
  // generation's reseed is refused by that gate, which is the product's answer for it.
  const holds = seen.startedWord === "no" && seen.actionWords === "reseed/unknown" && (arm === "recover-other" || seen.message !== "definition-attempt-retained");
  return { line: seen.line, starts: arm === "recover" ? seen.starts : holds && unchanged };
}

class PackingFailed extends Error {}

const fixtureClocks = new Map<string, PhaseClock>();
/** The clock of one fixture's shared phases, printed once when its arms are done. */
const phaseClockFor = (fixture: string): PhaseClock => fixtureClocks.get(fixture) ?? fixtureClocks.set(fixture, phaseClock()).get(fixture)!;

/** Set up one fixture, then run its arms in order and grade each. A setup that fails leaves every one of its arms NOT
 *  REACHED with the one phase it stopped in. Each arm's private home goes once its lines are read, and the fixture once
 *  its arms are done. */
async function runFixture(fixture: "shared" | "retained", arms: readonly Arm[], setup: () => Promise<{ p: Paths; units: Partial<Record<Arm, Unit>>; next: number }>, registries: { url: string }[]): Promise<void> {
  let built: Awaited<ReturnType<typeof setup>>;
  try { built = await setup(); }
  catch (error) {
    if (!(error instanceof Unreached)) throw error;
    console.log(`  NOT REACHED ${fixture} fixture: ${error.message}`);
    for (const arm of arms) for (const label of ARM_CELLS[arm]) notReached(label, `the ${fixture} fixture's setup stopped in ${error.message.split(":")[0]}`);
    rmSync(fixturePaths(fixture).base, { recursive: true, force: true });
    return;
  } finally { console.log(phaseClockFor(fixture).line(`${fixture}-fixture`)); }
  const { p, units, next } = built;
  try {
    for (const arm of arms) {
      const unit = units[arm]!;
      let result: ArmResult;
      try { result = await runArm(arm, p, unit, next, registries[next + 1]?.url ?? registries[next]!.url); }
      catch (error) {
        if (!(error instanceof Unreached)) throw error;
        for (const label of ARM_CELLS[arm]) notReached(label, error.message);
        continue;
      }
      finally { stopStarted(p, unit.unitName); rmSync(unit.privateHome, { recursive: true, force: true }); }
      console.log(`    legacy unit start: ${arm} ${result.line}`);
      if (arm === "bound") { suite.check(BOUNDED, result.refusedUnchanged === true); continue; }
      if (arm === "recover" || arm === "recover-fails" || arm === "recover-other") { suite.check(ARM_CELLS[arm][0]!, result.starts); continue; }
      suite.check(STARTS[arm as StartArm], result.starts);
      if (arm === "plain") suite.check(UNINSTALLS, result.uninstalled === "stopExit=0 uninstallExit=0 privateHome=removed receipt=removed");
    }
    console.log(`    legacy unit start: ${fixture}-fixture calls ${standInCalls(p, "_shared", ["systemctl", "systemd-run", "busctl"])}`);
  } finally { rmSync(p.base, { recursive: true, force: true }); }
}

try {
  if (!versions || root.includes("'")) for (const label of ALL_CELLS) notReached(label, "the checkout version is not numeric or the private root cannot be quoted");
  else {
    const packHome = join(root, "pack-home");
    mkdirSync(packHome, { mode: 0o700 });
    console.log(`Packing ${versions.length} private releases from this checkout`);
    let packs: Awaited<ReturnType<typeof packInstalledServiceBuilds>>;
    const packEnv: NodeJS.ProcessEnv = { ...process.env, HOME: packHome };
    for (const key of Object.keys(packEnv)) if (key.startsWith("COTAL_")) delete packEnv[key];
    try { packs = await packInstalledServiceBuilds(repo, root, packEnv, [...versions]); }
    catch { for (const label of ALL_CELLS) notReached(label, "packing the private releases failed"); throw new PackingFailed(); }
    // `update --self` follows the registry's latest tag, so each registry carries the releases up to the one it offers.
    const registries = await Promise.all(versions.map((_, index) => installedServiceRegistry(packs.filter(pack => versions.indexOf(pack.manifest.version) <= index))));
    try {
      await runFixture("retained", ["retained"], () => setupRetained(registries, phaseClockFor("retained")).then(({ p, unit }) => ({ p, units: { retained: unit } as Partial<Record<Arm, Unit>>, next: 2 })), registries);
      await runFixture("shared", SHARED_ARMS, () => setupShared(registries, phaseClockFor("shared")).then(({ p, units }) => ({ p, units: units as Partial<Record<Arm, Unit>>, next: 1 })), registries);
    } finally { await Promise.all(registries.map(registry => registry.close())); }
  }
} catch (error) {
  if (!(error instanceof PackingFailed)) throw error;
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (unreached) console.log(`legacy unit start: ${unreached} cell(s) not reached`);
emitSentinel({ passed: suite.passed(), failed: suite.failed() });
if (suite.failed() || unreached) process.exitCode = 1;
