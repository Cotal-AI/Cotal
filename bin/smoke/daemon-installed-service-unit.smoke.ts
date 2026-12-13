/** Smallest hosted diagnostic: an owned service unit installed under one retained release, started
 *  natively with no prior control call and by service start, after two later self-updates and after an
 *  update that rolls back. No fault is injected and no process the suite did not start is signalled. */
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { systemdUserUnitDirectory } from "../../implementations/cli/src/lib/service-systemd.js";
import { systemdServiceUnitName } from "../../implementations/cli/src/lib/service-systemd-unit.js";
import { serviceInstances } from "../../implementations/cli/src/lib/service-instances.js";
import { serviceInstallIntentFor } from "../../implementations/cli/src/lib/service-install-intent.js";
import { serviceSupervisorStore } from "../../implementations/cli/src/lib/service-supervision.js";
import { SEEDED_EXTENSIONS } from "@cotal-ai/workspace";
import { recordedSystemdArgv } from "../daemon/install-identity.js";
import { installedServiceRegistry, packInstalledServiceBuilds } from "./fixtures/installed-service-packages.js";

/** Every failure this suite reports is one of its own fixed labels; no raw error, JSON, path or code is printed. */
class Label extends Error {}
/** A precondition the suite cannot meet, so its cells are not reached; distinct from a failure. */
class NotReached extends Error {}
function need(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Label(label);
}

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const { version: checkoutVersion } = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string };
const versionParts = /^(\d+)\.(\d+)\.(\d+)$/.exec(checkoutVersion);
need(versionParts, "checkout version is not numeric");
// V0 is a plain npm install, V1 the retained release the units are installed under, V2 and V3 two later
// updates, V4 a release whose own reconcile fails so the update restores V3.
const versions = [8612, 8613, 8614, 8615, 8616].map(offset => `${versionParts[1]}.${versionParts[2]}.${Number(versionParts[3]) + offset}`) as [string, string, string, string, string];
need(process.platform === "linux", "this smoke requires Linux systemd");
need(process.getuid!() > 0, "run as the user whose service is being tested");
need(process.argv.includes("--real-systemd"), "pass --real-systemd");
// The user manager must be a fresh disposable one: this suite proves its namespace blank and leaves it blank.
need(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted", "runs only on a fresh hosted runner");

const runtime = `/run/user/${process.getuid!()}`;
const bus = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
const systemEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), ...bus };
/** A failed systemctl call is reported as failed, never as an empty answer. */
async function systemctl(args: string[]): Promise<{ ok: boolean; out: string }> {
  return exec("/usr/bin/systemctl", ["--user", "--no-ask-password", "--no-pager", ...args], { env: systemEnv, timeout: 100_000 })
    .then(({ stdout }) => ({ ok: true, out: stdout.trim() }), () => ({ ok: false, out: "" }));
}
async function systemctlOk(args: string[], label: string): Promise<string> {
  const result = await systemctl(args);
  need(result.ok, label);
  return result.out;
}
const unitDir = systemdUserUnitDirectory(systemEnv);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "fx8612-")));
const username = userInfo().username;
const home = join(scratch, "home"), prefix = join(scratch, "prefix"), bin = join(prefix, "bin"), project = join(scratch, "project");
const cli = join(bin, "cotal");
// Updates run as a person's would, with the user manager reachable, so update-time unit handling is exercised.
const env: NodeJS.ProcessEnv & { COTAL_HOME: string } = { ...smokeTelemetryEnv({ ...bus, PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, USER: username, LOGNAME: username,
  CI: "true", TMPDIR: scratch, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
  XDG_DATA_HOME: join(home, ".local/share"), XDG_STATE_HOME: join(home, ".local/state"),
  npm_config_userconfig: join(home, "user.npmrc"), npm_config_globalconfig: join(home, "global.npmrc"),
  npm_config_audit: "false", npm_config_fund: "false" }), COTAL_HOME: join(home, ".cotal") };

const OWNED_UNIT = /^cotal-[0-9a-f]{64}\.service$/;
const OUTCOMES = ["ok", "no-op", "refused", "failed", "partial", "unknown"];
const CODES = ["USAGE_INVALID", "SCHEMA_INVALID", "PERMISSION_DENIED", "AUTH_REQUIRED", "TARGET_UNAVAILABLE", "TARGET_NOT_FOUND", "TARGET_AMBIGUOUS",
  "DEPENDENCY_UNAVAILABLE", "UNSUPPORTED", "CONFLICT", "LIFECYCLE_BLOCKED", "OPERATION_UNKNOWN", "OPERATION_FAILED", "OPERATION_PARTIAL"];
const INSTALL_STEPS = ["private-home", "environment", "seed", "unit", "reload", "enable", "receipt"];
const POSITIONS = ["planned", "submitted", "acknowledged", "unknown"];
const CHANGED_KINDS = ["stopped-instance-allocation"];
const EXISTING = ["not-found-at-read", "regular-unattributed", "nonregular-unattributed"];
const STATES = ["active", "activating", "deactivating", "inactive", "failed", "reloading"];
const RESULTS = ["success", "exit-code", "signal", "core-dump", "timeout", "resources", "start-limit-hit", "protocol"];
const fixed = (value: unknown, allowed: readonly string[]) => typeof value === "string" && allowed.includes(value) ? value : "other";

/** A unit is enrolled for native actions and deletion only once it is bound to this run's records and bytes. */
type Bound = { name: string; space: string; instanceId: string; machine: string; unit: string; unitPath: string; privateHome: string; home: DirIdentity | undefined; marker: string; nonce: string };
type DirIdentity = { dev: number; ino: number; birth: number };
const bound: Bound[] = [];
const failures: string[] = [];

async function run(file: string, args: string[], childEnv: NodeJS.ProcessEnv, timeout = 300_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return exec(file, args, { cwd: project, env: childEnv, timeout, maxBuffer: 8 * 1024 * 1024 })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error: { stdout?: unknown; stderr?: unknown }) => ({ code: 1, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") }));
}

async function cotalJson(args: string[], childEnv: NodeJS.ProcessEnv = env): Promise<{ outcome: string; code: string }> {
  const result = await run(cli, [...args, "--json"], childEnv);
  let doc: { outcome?: unknown; error?: { code?: unknown } } = {};
  try { doc = JSON.parse(result.stdout || "{}"); } catch { return { outcome: "no-json", code: "none" }; }
  return { outcome: fixed(doc.outcome, OUTCOMES), code: doc.error?.code === undefined ? "none" : fixed(doc.error.code, CODES) };
}

async function version(): Promise<string> {
  return (await run(cli, ["--version"], env, 30_000)).stdout.split(/\r?\n/, 1)[0] ?? "";
}

/** The retained releases present, and the selected one, by id; ids are compared, never printed. */
function releases(): { present: Set<string>; selected: string | undefined } {
  const store = join(prefix, "lib", ".cotal-generations");
  const names = existsSync(store) ? readdirSync(store) : [];
  const active = names.filter(name => /^\.active-[a-f0-9]{64}\.json$/.test(name));
  let selected: string | undefined;
  if (active.length === 1) {
    try { selected = (JSON.parse(readFileSync(join(store, active[0]!), "utf8")) as { generation?: { id?: unknown } }).generation?.id as string | undefined; }
    catch { selected = undefined; }
  }
  return { present: new Set(names.filter(name => /^[a-f0-9]{32}$/.test(name))), selected };
}

async function selfUpdate(label: string, target: string, registry: string): Promise<string> {
  const result = await run(cli, ["update", "--self"], { ...env, npm_config_registry: registry });
  need(result.code === 0, `${label}: update --self did not exit 0`);
  need(result.stdout.includes(`cotal-ai@${target} in use and reconciled`), `${label}: the update did not select a retained release`);
  need(await version() === `cotal-ai ${target}`, `${label}: the selected version differs`);
  const { present, selected } = releases();
  need(selected && present.has(selected), `${label}: no selected retained release`);
  console.log(`${label}: retained release in use, releases present ${present.size}, update path user-manager`);
  return selected;
}

/** V4's own reconcile fails, so the updater restores what was selected before it. */
async function rolledBackUpdate(label: string, failed: string, previous: string, previousId: string, registry: string): Promise<void> {
  const result = await run(cli, ["update", "--self"], { ...env, npm_config_registry: registry });
  const restored = `${result.stdout}\n${result.stderr}`.includes("Restoring verified cotal-ai@");
  const { selected } = releases();
  console.log(`${label}: update exit ${result.code === 0 ? "zero" : "nonzero"}, restored ${restored}, previous release selected ${selected === previousId}`);
  need(result.code !== 0 && restored, `${label}: the update did not publish ${failed} and restore it`);
  need(await version() === `cotal-ai ${previous}` && selected === previousId, `${label}: the restored selection differs`);
}

// Diagnostic only, never rebind proof. If retireSupersededGenerations gains its required scanned-set
// argument, adapt this one line.
const RETIRE_CALL = "retireSupersededGenerations(installed, () => {})";

/** The retirement the machine daemon schedules after start confirmation, run from the selected release. */
async function retire(label: string): Promise<void> {
  const script = `
    import { readdirSync, readFileSync, realpathSync } from "node:fs";
    import { join } from "node:path";
    import { pathToFileURL } from "node:url";
    const prefix = realpathSync(process.argv[1]);
    const installed = join(prefix, "lib", "node_modules", "cotal-ai"), store = join(prefix, "lib", ".cotal-generations");
    const active = readdirSync(store).filter(name => /^\\.active-[a-f0-9]{64}\\.json$/.test(name));
    if (active.length !== 1) process.exit(3);
    const id = JSON.parse(readFileSync(join(store, active[0]), "utf8")).generation.id;
    const { retireSupersededGenerations } = await import(pathToFileURL(join(store, id, "cotal-ai", "dist", "execution-retire.js")).href);
    process.stdout.write(String(${RETIRE_CALL}.length));`;
  const result = await run(process.execPath, ["--input-type=module", "-e", script, prefix], env, 60_000);
  need(result.code === 0 && /^\d+$/.test(result.stdout), `${label}: diagnostic retirement did not report a count`);
  console.log(`${label}: diagnostic retirement removed ${Number(result.stdout)}`);
}

/** The owned units and private homes present in the user manager's namespace. A failed read fails the run. */
async function ownedNamespace(): Promise<{ files: string[]; homes: string[]; loaded: string[] }> {
  const files = existsSync(unitDir) ? readdirSync(unitDir).filter(name => OWNED_UNIT.test(name)) : [];
  const homeRoot = join(unitDir, "cotal-service");
  const homes = existsSync(homeRoot) ? readdirSync(homeRoot) : [];
  const listed = await systemctlOk(["list-units", "--all", "--plain", "--no-legend", "cotal-*.service"], "the user manager did not list its units");
  const loaded = listed.split("\n").map(row => row.trim().split(/\s+/)[0] ?? "").filter(name => OWNED_UNIT.test(name));
  return { files, homes, loaded };
}

async function blank(): Promise<boolean> {
  const { files, homes, loaded } = await ownedNamespace();
  return files.length === 0 && homes.length === 0 && loaded.length === 0;
}

function sha256(path: string): string | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.isSymbolicLink() || info.uid !== process.getuid!()) return undefined;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** This run's receipt, or its retained install intent after a partial install, still names this unit;
 *  `file` says whether the unit file holds the recorded bytes or is absent. Anything else is unverified. */
function verified(unit: Bound): { ok: boolean; file: "recorded" | "absent" } {
  try {
    const receipt = serviceSupervisorStore(unit.space).read(unit.instanceId)?.record.value;
    const intent = receipt ? undefined : serviceInstallIntentFor(unit.space, unit.instanceId)?.record.value;
    const recorded = receipt ?? intent;
    if (!recorded || recorded.instanceId !== unit.instanceId || recorded.machine !== unit.machine || recorded.uid !== process.getuid!() ||
        recorded.unit !== unit.unit || recorded.unitPath !== unit.unitPath || recorded.privateHome !== unit.privateHome) return { ok: false, file: "absent" };
    if (!lstatSync(unit.unitPath, { throwIfNoEntry: false })) return { ok: !receipt, file: "absent" };
    return { ok: sha256(unit.unitPath) === recorded.unitSha256, file: "recorded" };
  } catch { return { ok: false, file: "absent" }; }
}

function requireVerified(unit: Bound): void {
  const check = verified(unit);
  need(check.ok && check.file === "recorded", `${unit.name}: unit source changed or unverifiable before a native action`);
}

/** Bind the unit this run's install created to this run's instance, receipt or retained intent, and file bytes. */
function dirIdentity(path: string): DirIdentity | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info || !info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) return undefined;
  return { dev: info.dev, ino: info.ino, birth: info.birthtimeMs };
}

function bind(name: string, space: string, marker: string, nonce: string): Bound | undefined {
  try {
    const rows = serviceInstances(space, name);
    if (rows.length !== 1) return undefined;
    const instanceId = rows[0]!.name, unit = systemdServiceUnitName(space, name, instanceId);
    const recorded = serviceSupervisorStore(space).read(instanceId)?.record.value ?? serviceInstallIntentFor(space, instanceId)?.record.value;
    if (!recorded) return undefined;
    const privateHome = join(unitDir, "cotal-service", unit.slice(0, -".service".length));
    const candidate = { name, space, instanceId, machine: recorded.machine, unit, unitPath: join(unitDir, unit),
      privateHome, home: dirIdentity(privateHome), marker, nonce };
    return verified(candidate).ok ? candidate : undefined;
  } catch { return undefined; }
}

type Doc = { outcome?: unknown; error?: { code?: unknown; cause?: { code?: unknown } }; target?: { installation?: { step?: unknown; position?: unknown } | null }; changed?: unknown[]; result?: { existing?: unknown } };

async function cotalDoc(args: string[]): Promise<Doc | undefined> {
  const result = await run(cli, [...args, "--json"], env);
  try { return JSON.parse(result.stdout || "") as Doc; } catch { return undefined; }
}

/** Closed facts about an install that did not finish. Every value is an allowlisted word, "none" or "other". */
async function installDiagnostics(name: string, space: string, doc: Doc | undefined): Promise<void> {
  const installation = doc?.target?.installation;
  const changed = Array.isArray(doc?.changed) ? doc!.changed : [];
  const kinds = changed.map(row => fixed((row as { kind?: unknown })?.kind, CHANGED_KINDS));
  const confirmed = changed.map(row => (row as { lastConfirmedStep?: unknown })?.lastConfirmedStep).filter(step => step !== undefined);
  console.log(`${name}: install diagnostic: outcome=${fixed(doc?.outcome, OUTCOMES)} code=${doc?.error?.code === undefined ? "none" : fixed(doc.error.code, CODES)}`
    + ` cause=${doc?.error?.cause?.code === undefined ? "none" : fixed(doc.error.cause.code, CODES)}`
    + ` installationStep=${installation?.step === undefined ? "none" : fixed(installation.step, INSTALL_STEPS)}`
    + ` installationPosition=${installation?.position === undefined ? "none" : fixed(installation.position, POSITIONS)}`
    + ` changed=${kinds.length ? kinds.join("+") : "none"} lastConfirmedStep=${confirmed.length ? confirmed.map(step => step === null ? "null" : fixed(step, INSTALL_STEPS)).join("+") : "none"}`);
  let rows: ReturnType<typeof serviceInstances> = [];
  try { rows = serviceInstances(space, name); } catch { rows = []; }
  const instance = rows.length === 1 ? rows[0]! : undefined;
  let intent = "none", receipt = "none";
  if (instance) {
    try { const value = serviceInstallIntentFor(space, instance.name)?.record.value; intent = value ? `${fixed(value.step, INSTALL_STEPS)}/${fixed(value.position, POSITIONS)}` : "none"; } catch { intent = "unreadable"; }
    try { receipt = serviceSupervisorStore(space).read(instance.name) ? "present" : "none"; } catch { receipt = "unreadable"; }
  }
  // The same read-only inspection the install runs first, on the allocated instance, so its own refusal code is visible.
  const preview = instance ? await cotalDoc(["service", "install", name, "--space", space, "--instance", instance.name, "--dry-run"]) : undefined;
  const entries = (env.PATH ?? "").split(":");
  console.log(`${name}: install diagnostic: instances=${rows.length > 1 ? "many" : rows.length} intent=${intent} receipt=${receipt}`
    + ` preview=${preview ? fixed(preview.outcome, OUTCOMES) : "not-run"} previewCode=${preview?.error?.code === undefined ? "none" : fixed(preview.error.code, CODES)}`
    + ` previewExisting=${preview?.result?.existing === undefined ? "none" : fixed(preview.result.existing, EXISTING)}`
    + ` pathAbsolute=${entries.every(entry => entry.startsWith("/")) ? "yes" : "no"} pathLength=${(env.PATH ?? "").length > 4096 ? "over-4096" : "within-4096"}`
    + ` unitDirectory=${existsSync(unitDir) ? "present" : "absent"} serviceRoot=${existsSync(join(unitDir, "cotal-service")) ? "present" : "absent"}`);
}


const NPM_CODES = ["E404", "ETARGET", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ETIMEDOUT", "EACCES", "ENOENT", "EINTEGRITY"];
const SEED_NAMES = Object.keys(SEEDED_EXTENSIONS);
// Copied from assertReleasedSeedWriter in implementations/cli/src/seed/paths.ts, which exports no constant for it.
// Edit both together; the replay reports only whether the refusal's fixed text appeared.
const SEED_WRITER_REFUSAL = "this would migrate the machine-wide store and can take an installed cotal down";

/** The one `seed` folder under a connector configuration root, searched no deeper than the retained layout needs.
 *  Zero, several or an unreadable folder on the way is unresolved, not proof of absence. */
function seedFolder(configRoot: string): string | undefined {
  const found: string[] = [];
  let unreadable = false;
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try { names = readdirSync(dir); } catch { unreadable = true; return; }
    for (const name of names) {
      const path = join(dir, name);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info?.isDirectory() || info.isSymbolicLink()) continue;
      if (name === "seed") found.push(path);
      else if (depth < 6) walk(path, depth + 1);
    }
  };
  walk(configRoot, 0);
  return found.length === 1 && !unreadable ? found[0] : undefined;
}

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

/** Closed facts about a private seed store after its seed stopped. */
function seedStoreFacts(configRoot: string, loadedEntry: string | undefined): string {
  const seed = seedFolder(configRoot);
  if (!seed) return "seedFolder=unresolved";
  const stamp = readJson(join(seed, "stamp.json")) as { generation?: unknown; writtenBy?: unknown } | undefined;
  const cursor = readJson(join(seed, "reconcile.cursor.json")) as { package?: unknown; phase?: unknown; failed?: unknown } | undefined;
  const manifest = readJson(join(dirname(seed), "extensions", "extensions.json")) as { extensions?: { pkg?: unknown }[] } | undefined;
  const builtins = new Set(Object.values(SEEDED_EXTENSIONS).map(row => row.pkg));
  const present = (name: string) => existsSync(join(seed, name)) ? "present" : "absent";
  return `stamp=${stamp ? "present" : "absent"} stampGeneration=${stamp ? stamp.generation === versions[1] ? "matches-v1" : "other" : "none"}`
    + ` stampWriter=${stamp ? loadedEntry && stamp.writtenBy === loadedEntry ? "loaded-entry" : "other" : "none"}`
    + ` cursor=${cursor ? fixed(cursor.phase, ["copy", "add"]) : "none"} cursorPackage=${cursor ? fixed(cursor.package, SEED_NAMES) : "none"} cursorFailed=${cursor ? cursor.failed === undefined ? "no" : "yes" : "none"}`
    + ` childMarker=${present("reconcile.child.json")} recovery=${present("reconcile.recovery.json")} lock=${present("reconcile.lock")}`
    + ` extensionsRecorded=${Array.isArray(manifest?.extensions) ? manifest!.extensions.length : "unreadable"}`
    + ` builtinsRecorded=${Array.isArray(manifest?.extensions) ? manifest!.extensions.filter(row => typeof row.pkg === "string" && builtins.has(row.pkg)).length : "unreadable"}`;
}

/** The first retained release's id, observed by the update that selected it. */
let firstGeneration: string | undefined;

/** The first retained release's own CLI entry, which the install's seed child runs: only while that release is still the
 *  one selected and present, and only when the release folder and the entry are their own canonical paths, the entry a
 *  regular file owned by this user. The scratch root is canonical, so no link may stand anywhere on either path. */
function loadedEntry(): { entry: string } | { reason: string } {
  const { present, selected } = releases();
  if (!firstGeneration || selected !== firstGeneration || !present.has(firstGeneration)) return { reason: "selection-mismatch" };
  const generation = join(prefix, "lib", ".cotal-generations", firstGeneration);
  const entry = join(generation, "cotal-ai", "dist", "cotal.js");
  try {
    const info = lstatSync(entry);
    if (realpathSync(generation) !== generation || realpathSync(entry) !== entry || !info.isFile() || info.uid !== process.getuid!()) return { reason: "entry-not-canonical" };
    return { entry };
  } catch { return { reason: "entry-unreadable" }; }
}

/** Replay the install's private seed child once, in a scratch home under this run's own root, never the unit's. */
function replaySeed(entry: string): string {
  const scratchHome = mkdtempSync(join(scratch, "seed-replay-"));
  chmodSync(scratchHome, 0o700);
  const childEnv: NodeJS.ProcessEnv = { PATH: env.PATH, COTAL_HOME: scratchHome, XDG_CONFIG_HOME: join(scratchHome, "config") };
  for (const key of ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"]) if (env[key] !== undefined) childEnv[key] = env[key];
  const result = spawnSync(process.execPath, [entry, "ext", "seed"], { cwd: project, env: childEnv, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  const stdout = String(result.stdout ?? ""), stderr = String(result.stderr ?? "");
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  // npm gives no typed reply through this child, so its error code is matched from the line npm prints; only allowlisted codes are reported.
  const npmCode = /^npm (?:error|ERR!) code (\S+)/m.exec(stderr)?.[1];
  const band = (text: string) => Buffer.byteLength(text) > 128 * 1024 ? "over-128k" : "under-128k";
  const facts = `exit=${result.signal ? "signal" : result.status === 0 ? "zero" : "nonzero"} signal=${result.signal ? fixed(result.signal, ["SIGTERM", "SIGKILL"]) : "none"}`
    + ` timedOut=${timedOut ? "yes" : "no"} stdoutBand=${band(stdout)} stderrBand=${band(stderr)}`
    + ` npmCode=${npmCode === undefined ? "none" : fixed(npmCode, NPM_CODES)} writer=${stderr.includes(SEED_WRITER_REFUSAL) ? "refused" : "not-observed"}`
    + ` ${seedStoreFacts(join(scratchHome, "config"), entry)}`;
  rmSync(scratchHome, { recursive: true, force: true });
  return facts;
}

/** Why the install's seed step did not settle: the enrolled unit's own store as it stands, and one replay of its child.
 *  A replay that shares the npm cache can succeed where the original did not; it is a hint, not the original outcome. */
function seedDiagnostics(name: string, unit: Bound | undefined, doc: Doc | undefined, elapsedMs: number): void {
  const installation = doc?.target?.installation;
  console.log(`${name}: install timing: elapsed=${elapsedMs < 60_000 ? "under-60s" : elapsedMs < 540_000 ? "60s-9m" : "over-9m"}`);
  if (installation?.step !== "seed" || installation.position !== "unknown") return;
  const home = unit && bound.includes(unit) && verified(unit).ok && originalHome(unit) ? unit.privateHome : undefined;
  if (!home) {
    console.log(`${name}: seed store: unbound`);
    console.log(`${name}: seed replay: not-run reason=unbound`);
    return;
  }
  const located = loadedEntry();
  const entry = "entry" in located ? located.entry : undefined;
  console.log(`${name}: seed store: ${seedStoreFacts(join(home, "config"), entry)}`);
  console.log(`${name}: seed replay: ${entry ? replaySeed(entry) : `not-run reason=${"reason" in located ? located.reason : "none"}`}`);
}

async function install(name: string, space: string, script: string): Promise<Bound> {
  const marker = join(project, `${name}.ready`), nonce = randomUUID();
  need((await cotalJson(["service", "add", name, "--space", space, "--exec", `${script} ${nonce} ${marker}`, "--cwd", project])).outcome === "ok", `${name}: service add`);
  // The install records this PATH into the unit and refuses a non-absolute entry, so a PATH it cannot pin is not this suite's subject.
  const entries = (env.PATH ?? "").split(":");
  const absolute = entries.every(entry => entry.startsWith("/"));
  console.log(`child-path: absolute=${absolute ? "yes" : "no"} length=${(env.PATH ?? "").length > 4096 ? "over" : "within-4096"} entries=${entries.length}`);
  if (!absolute) throw new NotReached("the child PATH has an entry that is not absolute; no install was attempted");
  const before = await ownedNamespace();
  const started = Date.now();
  const doc = await cotalDoc(["service", "install", name, "--space", space]);
  const elapsedMs = Date.now() - started;
  const installed = { outcome: doc ? fixed(doc.outcome, OUTCOMES) : "no-json" };
  const unit = bind(name, space, marker, nonce);
  // Only a unit that was absent before this install and is bound to this run is enrolled, before anything else can throw.
  if (unit && !before.files.includes(unit.unit) && !before.homes.includes(unit.unit.slice(0, -".service".length)) && !before.loaded.includes(unit.unit)) bound.push(unit);
  if (installed.outcome !== "ok") {
    try {
      await installDiagnostics(name, space, doc);
      seedDiagnostics(name, unit, doc, elapsedMs);
    } catch { console.log(`${name}: install diagnostic: interrupted`); }
  }
  need(installed.outcome === "ok", `${name}: service install outcome ${installed.outcome}`);
  need(unit && bound.at(-1) === unit && unit.home, `${name}: the installed unit is not bound to this run`);
  await requireNative(unit);
  return unit;
}

/** The user manager loads this exact unit file, with no drop-in or other override. */
async function native(unit: Bound): Promise<{ loadState: string; fragment: string; dropIns: string; active: string; fileState: string }> {
  const out = await systemctlOk(["show", unit.unit, "--property=LoadState", "--property=FragmentPath", "--property=DropInPaths", "--property=ActiveState", "--property=UnitFileState"],
    `${unit.name}: the user manager did not report the unit`);
  const values = new Map(out.split("\n").map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const));
  return { loadState: values.get("LoadState") ?? "", fragment: values.get("FragmentPath") ?? "", dropIns: values.get("DropInPaths") ?? "", active: values.get("ActiveState") ?? "", fileState: values.get("UnitFileState") ?? "" };
}

/** Verify receipt, exact source, loaded fragment and absence of overrides before an effect on the unit. */
async function requireNative(unit: Bound): Promise<void> {
  requireVerified(unit);
  const state = await native(unit);
  need(state.loadState === "loaded" && state.fragment === unit.unitPath && state.dropIns === "", `${unit.name}: the loaded unit is not this run's exact file without overrides`);
}

async function show(unit: Bound, property: string): Promise<string> {
  return systemctlOk(["show", unit.unit, `--property=${property}`, "--value"], `${unit.name}: the user manager did not report the unit`);
}

/** The unit entry replaced itself with this fixture, in a fresh invocation, and the fixture wrote this attempt's marker. */
async function started(unit: Bound, priorInvocation: string): Promise<{ active: boolean; state: string; result: string }> {
  const deadline = Date.now() + 20_000;
  let state = "other";
  while (Date.now() < deadline) {
    state = fixed(await show(unit, "ActiveState"), STATES);
    const invocation = await show(unit, "InvocationID"), pid = await show(unit, "MainPID");
    let marker = "";
    try { marker = readFileSync(unit.marker, "utf8").trim(); } catch { /* not written yet */ }
    if (state === "active" && /^[0-9a-f]{32}$/.test(invocation) && invocation !== priorInvocation && Number(pid) > 0 && marker === `${unit.nonce} ${pid}`)
      return { active: true, state, result: "success" };
    if (state === "failed" || state === "inactive" && invocation !== priorInvocation && invocation !== "") break;
    await delay(250);
  }
  return { active: false, state, result: fixed(await show(unit, "Result"), RESULTS) };
}

async function nativeStart(unit: Bound): Promise<{ request: string; active: boolean; state: string; result: string }> {
  await requireNative(unit);
  const prior = await show(unit, "InvocationID");
  rmSync(unit.marker, { force: true });
  const request = (await systemctl(["start", unit.unit])).ok ? "accepted" : "refused";
  return { request, ...await started(unit, prior) };
}

async function controlStart(unit: Bound): Promise<{ outcome: string; code: string; active: boolean; state: string; result: string }> {
  await requireNative(unit);
  const prior = await show(unit, "InvocationID");
  rmSync(unit.marker, { force: true });
  const reply = await cotalJson(["service", "start", unit.name, "--space", unit.space]);
  return { ...reply, ...await started(unit, prior) };
}

/** Stop through the controller, so the instance record settles, then make sure the unit is down.
 *  Each effect is preceded by a fresh source and native check; the unit must end inactive. */
async function stop(unit: Bound): Promise<void> {
  await requireNative(unit);
  if ((await native(unit)).active === "active") await cotalJson(["service", "stop", unit.name, "--space", unit.space, "--yes"]);
  await requireNative(unit);
  await systemctlOk(["stop", unit.unit], `${unit.name}: native stop failed`);
  await requireNative(unit);
  if ((await native(unit)).active === "failed") await systemctlOk(["reset-failed", unit.unit], `${unit.name}: reset-failed failed`);
  need((await native(unit)).active === "inactive", `${unit.name}: the unit is not inactive after stop`);
}

function cell(label: string, ok: boolean, facts: Record<string, string | number | boolean>): void {
  console.log(`${ok ? "PASS" : "RED"} ${label}: ${Object.entries(facts).map(([key, value]) => `${key}=${value}`).join(" ")}`);
  if (!ok) failures.push(label);
}

async function nativeCell(unit: Bound, when: string): Promise<void> {
  const started = await nativeStart(unit);
  cell(`${unit.name}: native start ${when}, no prior control call`, started.request === "accepted" && started.active,
    { entry: entryKind(unit).kind, present: entryKind(unit).present, request: started.request, state: started.state, result: started.result });
  await stop(unit);
}

async function controlCell(unit: Bound, when: string): Promise<void> {
  const control = await controlStart(unit);
  cell(`${unit.name}: service start ${when}`, control.outcome === "ok" && control.active,
    { outcome: control.outcome, code: control.code, state: control.state, result: control.result });
  await stop(unit);
}

function entryKind(unit: Bound): { kind: string; present: boolean } {
  const argv = recordedSystemdArgv(readFileSync(unit.unitPath, "utf8"));
  const at = argv.indexOf("__service-unit");
  const script = at > 0 ? argv[at - 1]! : "";
  const roots = [prefix, realpathSync(prefix)];
  const kind = roots.some(root => script.startsWith(join(root, "lib", ".cotal-generations") + "/")) ? "release-folder"
    : roots.some(root => script === join(root, "lib", "node_modules", "cotal-ai", "dist", "cotal.js")) ? "stable-entry"
    : script === cli ? "bin-link" : "other";
  return { kind, present: script !== "" && existsSync(script) };
}

/** The private home is the directory this run's install created, unchanged in identity. */
function originalHome(unit: Bound): boolean {
  const now = dirIdentity(unit.privateHome);
  return !!now && !!unit.home && now.dev === unit.home.dev && now.ino === unit.home.ino && now.birth === unit.home.birth;
}

/** Remove one bound unit. Every effect follows a fresh check of receipt, exact source, loaded fragment and
 *  overrides; deletion follows proof that the unit is stopped and disabled, or not loaded at all, and that
 *  the private home is the original directory. Any failed or unproven step stops this unit's cleanup. */
async function removeUnit(unit: Bound): Promise<boolean> {
  const source = verified(unit);
  if (!source.ok) return false;
  if (source.file === "recorded") {
    for (const step of [["stop", unit.unit], ["reset-failed", unit.unit], ["disable", unit.unit]]) {
      const state = await native(unit);
      if (!verified(unit).ok || state.loadState !== "loaded" || state.fragment !== unit.unitPath || state.dropIns !== "") return false;
      if (step[0] === "reset-failed" && state.active !== "failed") continue;
      if (!(await systemctl(step)).ok) return false;
    }
    const settled = await native(unit);
    if (settled.active !== "inactive" || settled.fileState !== "disabled" || settled.fragment !== unit.unitPath || settled.dropIns !== "") return false;
  } else {
    // A partial install without its unit file: delete nothing until the user manager proves no such unit is loaded.
    const state = await native(unit);
    if (state.loadState !== "not-found" || state.fragment !== "" || state.active !== "inactive") return false;
  }
  const again = verified(unit);
  if (!again.ok || again.file !== source.file) return false;
  if (lstatSync(unit.privateHome, { throwIfNoEntry: false })) {
    if (!originalHome(unit)) return false;
    rmSync(unit.privateHome, { recursive: true });
  }
  if (source.file === "recorded") {
    if (!verified(unit).ok) return false;
    rmSync(unit.unitPath);
  }
  return true;
}

/** Cleanup succeeds only when every bound unit was removed under verification and the namespace is blank again. */
async function cleanup(): Promise<boolean> {
  let safe = true;
  for (const unit of bound) safe = await removeUnit(unit).catch(() => false) && safe;
  if (!(await systemctl(["daemon-reload"])).ok) return false;
  for (const unit of bound) {
    const gone = await systemctl(["show", unit.unit, "--property=LoadState", "--value"]);
    if (!gone.ok || gone.out !== "not-found") safe = false;
  }
  return safe && await blank().catch(() => false);
}

type Pack = Awaited<ReturnType<typeof packInstalledServiceBuilds>>[number];

/** The same release with one seeded connector's build removed, so its own reconcile fails after publication. */
async function tornRelease(pack: Pack): Promise<Pack> {
  const dir = join(scratch, "torn");
  mkdirSync(dir, { mode: 0o700 });
  await exec("tar", ["-xzf", pack.archive, "-C", dir]);
  const seeded = join(dir, "package", "seeded-connectors");
  const victim = readdirSync(seeded).find(name => existsSync(join(seeded, name, "dist")));
  need(victim, "the release to roll back has no seeded connector build to remove");
  rmSync(join(seeded, victim, "dist"), { recursive: true });
  const archive = join(scratch, "torn.tgz");
  await exec("tar", ["-I", "gzip -1", "-cf", archive, "-C", dir, "package"]);
  return { manifest: pack.manifest, archive, integrity: `sha512-${createHash("sha512").update(readFileSync(archive)).digest("base64")}` };
}

async function scenario(registries: string[], space: string, script: string): Promise<void> {
  const [r0, r1, r2, r3, r4] = registries as [string, string, string, string, string];
  const npm = await run("npm", ["install", "--global", "--prefix", prefix, `--registry=${r0}`, `cotal-ai@${versions[0]}`], env);
  need(npm.code === 0 && await version() === `cotal-ai ${versions[0]}`, "plain npm install of V0");
  const v1 = await selfUpdate("first update", versions[1], r1);
  firstGeneration = v1;
  need((await cotalJson(["space", "create", space, "--root", project])).outcome === "ok", "space create");
  const plain = await install("unit-native-only", space, script);
  const controlled = await install("unit-controlled", space, script);
  for (const unit of [plain, controlled]) console.log(`${unit.name}: bound to this run, entry ${entryKind(unit).kind}, present ${entryKind(unit).present}`);
  for (const unit of [plain, controlled]) {
    await nativeCell(unit, "before any update");
    await controlCell(unit, "before any update");
  }

  await selfUpdate("second update", versions[2], r2);
  await retire("after the second update");
  console.log(`after the second update: V1 release present ${releases().present.has(v1)}`);
  await nativeCell(plain, "after one update");
  await controlCell(controlled, "after one update");
  await nativeCell(controlled, "after one update and a service start");

  const v3 = await selfUpdate("third update", versions[3], r3);
  await retire("after the third update");
  console.log(`after the third update: V1 release retired ${!releases().present.has(v1)}`);
  await nativeCell(plain, "after two updates");
  await controlCell(controlled, "after two updates");

  await rolledBackUpdate("fourth update", versions[4], versions[3], v3, r4);
  for (const unit of [plain, controlled]) await nativeCell(unit, "after a rolled-back update");
}

let cleanupConfirmed = false, failure: string | undefined, unreached: string | undefined;
try {
  need(!/[\s"\\%$]/.test(scratch), "scratch directory has systemd quoting characters");
  need(await blank(), "the user manager's owned-unit namespace is not blank before the run");
  for (const dir of [home, bin, project]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The private seed child of `service install` keeps HOME but not DO_NOT_TRACK, so the settings file carries the opt-out.
  mkdirSync(env.COTAL_HOME, { recursive: true, mode: 0o700 });
  writeFileSync(join(env.COTAL_HOME, "telemetry.json"), `${JSON.stringify({ v: 1, level: "off", installId: randomUUID(), createdAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  // The suite reads its own service records through the CLI's stores.
  process.env.COTAL_HOME = env.COTAL_HOME;
  const script = join(project, "service.sh");
  writeFileSync(script, '#!/bin/sh\nprintf \'%s %s\\n\' "$1" "$$" > "$2.tmp" && mv "$2.tmp" "$2"\nexec sleep 600\n');
  chmodSync(script, 0o700);
  const packEnv = { ...env, HOME: join(scratch, "pack-home") };
  mkdirSync(packEnv.HOME, { mode: 0o700 });
  console.log(`Packing ${versions.length} private releases from this checkout`);
  const packs = await packInstalledServiceBuilds(repo, scratch, packEnv, [...versions]).catch(() => { throw new Label("packing the releases failed"); });
  const v4 = packs.findIndex(pack => pack.manifest.name === "cotal-ai" && pack.manifest.version === versions[4]);
  need(v4 >= 0, "the release to roll back was not packed");
  packs[v4] = await tornRelease(packs[v4]!);
  // `update --self` follows the registry's latest tag, so each step gets a registry whose latest is that step's target.
  const registries = await Promise.all(versions.map((_, index) => installedServiceRegistry(packs.filter(pack => versions.slice(0, index + 1).includes(pack.manifest.version)))));
  try { await scenario(registries.map(registry => registry.url), `fx8612${randomUUID().slice(0, 8)}`, script); }
  finally { await Promise.all(registries.map(registry => registry.close())); }
} catch (error) {
  if (error instanceof NotReached) unreached = error.message;
  else failure = error instanceof Label ? error.message : "unexpected failure";
} finally {
  cleanupConfirmed = await cleanup().catch(() => false);
  console.log(`cleanup: bound units ${bound.length}, namespace blank again ${cleanupConfirmed}`);
  if (cleanupConfirmed) rmSync(scratch, { recursive: true, force: true });
  else console.error("Native cleanup was not confirmed; fixture retained");
}
if (unreached) console.log(`NOT REACHED owned service unit cells: ${unreached}`);
if (failure) console.error(`FAIL ${failure}`);
if (!cleanupConfirmed) console.error("FAIL cleanup not confirmed");
if (failures.length) console.error(`FAIL owned service unit after updates: ${failures.length} red cell(s)`);
if (unreached || failure || !cleanupConfirmed || failures.length) process.exit(1);
console.log("PASS owned service units start natively and by service start after two updates and a rolled-back update");
