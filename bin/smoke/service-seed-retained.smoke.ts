/**
 * Where `service install` puts its private connector seed, and whether the seed settles, from a CLI that runs a retained
 * release and from a plain npm install.
 *
 * The connector store is keyed by the logical CLI entry of the process that reads or writes it, the seed stamps its own
 * entry, and the install checks that stamp against the executable it expects. In a plain install those identities are
 * one; from a retained release the install's logical entry is the stable package entry while the program it loaded is
 * the release folder's, so the seed child and the unit start on the stable entry and load the release folder's
 * program. This suite reports each identity separately: which key the seed folder sits under
 * (stable, retained or neither), the root the store resolved to, whether the stamp's writer equals the executable the
 * install expects, and the stamp's generation.
 *
 * Both arms run the packed CLI from a private prefix under the suite's own root, with a systemctl stand-in first on PATH.
 * The stand-in answers `--user show-environment` with a configuration folder inside the root, logs every call and
 * refuses every other call, so no real user manager is reached. Because it refuses reload and enable, an install whose
 * seed settled answers unknown at its reload step with lastConfirmedStep=unit: that unknown is the stand-in's, not the
 * seed's. Each arm proves the stand-in's answer through the child's own PATH and working directory before it installs,
 * and is NOT REACHED otherwise.
 *
 * Both arms assert their own setup and are graded on two cells. The install must get past the seed step with a
 * settled stamp from the expected writer and generation under the stable key, the key the install process reads, in
 * the set whose full path and selection entry and version are the ones the install expects, and must name the later
 * step it reached. The unit the install wrote must start on an entry that reads that same key. A plain install keeps
 * its loaded entry for the seed and the unit, as on main, so the plain arm is the control for both cells.
 *
 * The original seed child's exit, the native result and a real first start are not observed: the stand-in refuses
 * reload and enable, so no unit runs. The unit's key is taken from its ExecStart entry, which systemd runs directly as
 * its own logical entry. Output is fixed labels, closed words and counts.
 *
 * A private measurement on a test machine, not a gated suite: it packs two releases, and each arm's seed fetches the
 * connectors' public dependencies from the npm registry. Packing runs the shared fixture, which regenerates the
 * checkout's gitignored bin/seeded-connectors folder outside the suite's root; that is a known limit of the fixture.
 *
 * Run: pnpm exec tsx bin/smoke/service-seed-retained.smoke.ts
 */
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createSuite, emitSentinel, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { serviceInstances } from "../../implementations/cli/src/lib/service-instances.js";
import { systemdServiceUnitName } from "../../implementations/cli/src/lib/service-systemd-unit.js";
import { installedServiceRegistry, packInstalledServiceBuilds } from "./fixtures/installed-service-packages.js";

if (process.platform !== "linux") skipSuite("service seed retained: the native unit path is Linux only");

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const { version: checkoutVersion } = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string };
const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(checkoutVersion);
const versions = parts ? [8654, 8655].map(offset => `${parts[1]}.${parts[2]}.${Number(parts[3]) + offset}`) as [string, string] : undefined;
const root = realpathSync(mkdtempSync(join(tmpdir(), "svc-seed-retained-")));
const SPACE = "seedretained", NAME = "seeded";

const OUTCOMES = ["ok", "no-op", "refused", "failed", "partial", "unknown"];
const CODES = ["USAGE_INVALID", "SCHEMA_INVALID", "PERMISSION_DENIED", "AUTH_REQUIRED", "TARGET_UNAVAILABLE", "TARGET_NOT_FOUND", "TARGET_AMBIGUOUS",
  "DEPENDENCY_UNAVAILABLE", "UNSUPPORTED", "CONFLICT", "LIFECYCLE_BLOCKED", "OPERATION_UNKNOWN", "OPERATION_FAILED", "OPERATION_PARTIAL"];
const STEPS = ["private-home", "environment", "seed", "unit", "reload", "enable", "receipt"];
/** Last confirmed steps after the seed step: naming one of them proves the install went past it. */
const POST_SEED_STEPS = ["unit", "reload", "enable", "receipt"];
const fixed = (value: unknown, allowed: readonly string[]) => typeof value === "string" && allowed.includes(value) ? value : "other";

const { check, passed, failed } = createSuite();
let unreached = 0;
const notReached = (label: string, reason: string): void => {
  console.log(`  NOT REACHED ${label}: ${reason}`);
  unreached++;
};

type Arm = { label: string; home: string; prefix: string; standIn: string; managerConfig: string; callLog: string; project: string; env: NodeJS.ProcessEnv };

function arm(label: string, name: string): Arm {
  const base = join(root, name), home = join(base, "home"), prefix = join(base, "prefix"), standIn = join(base, "standin");
  const managerConfig = join(base, "manager-config"), project = join(base, "project");
  for (const dir of [home, join(home, ".cotal"), prefix, standIn, managerConfig, project, join(base, "xdg"), join(base, "tmp")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = smokeTelemetryEnv({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !key.startsWith("npm_config_") && !["INVOCATION_ID", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "NODE_OPTIONS"].includes(key))),
    HOME: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(base, "xdg"), XDG_CACHE_HOME: join(base, "cache"),
    XDG_DATA_HOME: join(base, "data"), XDG_STATE_HOME: join(base, "state"), TMPDIR: join(base, "tmp"), NO_COLOR: "1",
    npm_config_userconfig: join(home, "user.npmrc"), npm_config_globalconfig: join(home, "global.npmrc"), npm_config_audit: "false", npm_config_fund: "false",
    PATH: `${standIn}:${join(prefix, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
  });
  return { label, home, prefix, standIn, managerConfig, callLog: join(base, "systemctl.calls"), project, env };
}

function writeStandIn(a: Arm): void {
  writeFileSync(join(a.standIn, "systemctl"), [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${a.callLog}'`,
    'if [ "$*" = "--user show-environment" ]; then',
    `  printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\n' '${a.home}' '${a.managerConfig}'`,
    "  exit 0",
    "fi",
    "exit 1",
    "",
  ].join("\n"));
  chmodSync(join(a.standIn, "systemctl"), 0o700);
}

/** The answer the CLI's own unit-directory read will get: the stand-in's, inside this arm's root. */
function standInAnswers(a: Arm): boolean {
  const answer = spawnSync("systemctl", ["--user", "show-environment"], { cwd: a.project, env: a.env, encoding: "utf8", timeout: 10_000 });
  if (answer.status !== 0 || typeof answer.stdout !== "string") return false;
  const config = answer.stdout.split("\n").find(line => line.startsWith("XDG_CONFIG_HOME="))?.slice("XDG_CONFIG_HOME=".length);
  return config === a.managerConfig && realpathSync(config).startsWith(`${root}/`);
}

async function run(a: Arm, args: string[], extra: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string }> {
  return exec(join(a.prefix, "bin", "cotal"), args, { cwd: a.project, env: { ...a.env, ...extra }, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })
    .then(({ stdout }) => ({ code: 0, stdout }), (error: { stdout?: unknown }) => ({ code: 1, stdout: String(error.stdout ?? "") }));
}

async function jsonOutcome(a: Arm, args: string[]): Promise<string> {
  const result = await run(a, [...args, "--json"]);
  try { return fixed((JSON.parse(result.stdout) as { outcome?: unknown }).outcome, OUTCOMES); } catch { return "no-json"; }
}

/** The single retained release this arm's store selects, by id, or undefined. */
function selectedGeneration(a: Arm): string | undefined {
  const store = join(a.prefix, "lib", ".cotal-generations");
  const names = existsSync(store) ? readdirSync(store) : [];
  const active = names.filter(name => /^\.active-[a-f0-9]{64}\.json$/.test(name));
  if (active.length !== 1) return undefined;
  try {
    const id = (JSON.parse(readFileSync(join(store, active[0]!), "utf8")) as { generation?: { id?: unknown } }).generation?.id;
    return typeof id === "string" && /^[a-f0-9]{32}$/.test(id) && names.includes(id) ? id : undefined;
  } catch { return undefined; }
}

/** The connector-store key for a logical CLI entry, as the CLI computes it for a Linux install. */
const retentionKey = (entry: string) => createHash("sha256").update(entry).digest("hex");

/** Every `seed` folder under a configuration root, the walk's readability, and each folder's path. */
function seedFolders(configRoot: string): { folders: string[]; unreadable: boolean } {
  const folders: string[] = [];
  let unreadable = false;
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try { names = readdirSync(dir); } catch { unreadable = true; return; }
    for (const name of names) {
      const path = join(dir, name);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info?.isDirectory() || info.isSymbolicLink()) continue;
      if (name === "seed") folders.push(path);
      else if (depth < 8) walk(path, depth + 1);
    }
  };
  if (existsSync(configRoot)) walk(configRoot, 0);
  return { folders, unreadable };
}

/** A record file as absent, unreadable, malformed (not a JSON object) or its parsed value. */
function readRecord(path: string): { state: "absent" | "unreadable" | "malformed" } | { state: "present"; value: Record<string, unknown> } {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable" }; }
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? { state: "present", value: value as Record<string, unknown> } : { state: "malformed" };
  } catch { return { state: "malformed" }; }
}

/** A marker's existence as present, absent or unreadable. */
function markerState(path: string): "present" | "absent" | "unreadable" {
  try { lstatSync(path); return "present"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable"; }
}

const ROOT_NAME = /^cotal(?:-[a-f0-9]{16})?$/;

/** The root folder name a connector set selects, read in the product's order (connector-retention.ts currentConfig,
 *  previousConfig, then the legacy global root, then a fresh set's `cotal`): the set's own selection record, the sets
 *  folder's lineage record when it names this set, `global` when a legacy global root exists, else `cotal`. Another
 *  set named by the lineage is `elsewhere`; anything unreadable or malformed is `unresolved`. A record counts only when
 *  it is a v1 record whose entry and version are the ones this install expects and whose root is the full path of a
 *  root folder directly inside this set, as the product's selection reader requires; one that names another
 *  entry, version or path is `foreign`, never a same-name match. The update snapshot an update in progress can select
 *  is outside this suite, which runs no update during an install. */
function selectedRootName(set: string, configRoot: string, expected: { entry: string; version: string }): string {
  const named = (record: Record<string, unknown>, version: string) => {
    if (record.v !== 1 || typeof record.root !== "string" || typeof record.entry !== "string" || typeof record.version !== "string") return "unresolved";
    const name = basename(record.root);
    if (record.entry !== expected.entry || record.version !== version || !ROOT_NAME.test(name) || record.root !== join(set, name)) return "foreign";
    return name;
  };
  const selection = readRecord(join(set, "selection.json"));
  if (selection.state === "present") return named(selection.value, expected.version);
  if (selection.state !== "absent") return "unresolved";
  const lineage = readRecord(join(dirname(set), "current.json"));
  if (lineage.state === "present") return lineage.value.version === basename(set) ? named(lineage.value, basename(set)) : "elsewhere";
  if (lineage.state !== "absent") return "unresolved";
  const global = join(configRoot, "cotal");
  const legacy = ["extensions", "seed"].map(name => markerState(join(global, name)));
  if (legacy.includes("unreadable")) return "unresolved";
  return legacy.includes("present") ? "global" : "cotal";
}

type SeedRow = { key: string; root: string; stamp: string; writer: string; generation: string; markers: boolean; unreadable: boolean; line: string };

/** The four identity witnesses for each seed folder, plus the store's own markers. */
function seedWitnesses(configRoot: string, keys: { stable: string; retained?: string }, expectedWriter: string, generation: string, stableEntry: string): { header: string; unreadable: boolean; rows: SeedRow[] } {
  // The one set this install reads, compared as a full path: the connector store sits in the configuration root's
  // `cotal` folder (globalConfigDir), and the set is installs/<stable key>/sets/<generation> inside it.
  const expectedSet = join(configRoot, "cotal", "installs", keys.stable, "sets", generation);
  const { folders, unreadable } = seedFolders(configRoot);
  const header = `seedFolders=${folders.length} unreadable=${unreadable ? "yes" : "no"}`;
  const rows = folders.map((folder): SeedRow => {
    const segments = folder.slice(configRoot.length + 1).split("/");
    const at = segments.indexOf("installs");
    const key = at >= 0 ? segments[at + 1] : undefined;
    const keyClass = key === keys.stable ? "stable" : keys.retained && key === keys.retained ? "retained" : "neither";
    const version = at >= 0 && segments[at + 2] === "sets" ? segments[at + 3] : undefined;
    // A seed folder lives at <set>/<root name>/seed; the set is installs/<key>/sets/<version>.
    const set = version !== undefined && segments.length === at + 6 && segments[at + 5] === "seed" ? join(configRoot, ...segments.slice(0, at + 4)) : undefined;
    const selected = set ? selectedRootName(set, configRoot, { entry: stableEntry, version: generation }) : undefined;
    const rootClass = at < 0 ? "global" : version !== generation ? "other-set" : selected === undefined || selected === "unresolved" ? "unresolved"
      : selected === "foreign" ? "foreign" : selected === segments[at + 4] && set === expectedSet ? "selected" : "not-selected";
    const record = readRecord(join(folder, "stamp.json"));
    const stamp = record.state === "present" ? record.value : undefined;
    const markers = ["reconcile.cursor.json", "reconcile.recovery.json", "reconcile.child.json", "reconcile.lock"].map(file => markerState(join(folder, file)));
    const writer = stamp ? stamp.writtenBy === expectedWriter ? "expected" : "other" : "none";
    const stampGeneration = stamp ? stamp.generation === generation ? "expected" : "other" : "none";
    const line = `key=${keyClass} root=${rootClass} stamp=${record.state} writer=${writer} generation=${stampGeneration}`
      + ` cursor=${markers[0]} recovery=${markers[1]} childMarker=${markers[2]} lock=${markers[3]}`;
    return { key: keyClass, root: rootClass, stamp: record.state, writer, generation: stampGeneration, markers: markers.includes("present"),
      unreadable: ["unreadable", "malformed"].includes(record.state) || markers.includes("unreadable") || rootClass === "unresolved", line };
  });
  return { header, unreadable, rows };
}

/** The CLI entry the written unit's ExecStart runs: the token before `__service-unit`, unquoted as systemd reads it. */
function unitEntry(unitPath: string): string | undefined {
  let text: string;
  try { text = readFileSync(unitPath, "utf8"); } catch { return undefined; }
  const line = text.split("\n").find(row => row.startsWith("ExecStart="));
  if (!line) return undefined;
  const tokens = [...line.slice("ExecStart=".length).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => match[1]!.replace(/\\(.)/g, "$1").replaceAll("%%", "%").replaceAll("$$", "$"));
  const at = tokens.indexOf("__service-unit");
  return at > 0 ? tokens[at - 1] : undefined;
}

/** One bare install, then the witnesses. The executable the install expects is its own selfArgv entry, which the
 *  bootstrap sets to the selected program's dist/cotal.js. */
async function installArm(a: Arm, generationVersion: string, retainedEntry: string | undefined): Promise<void> {
  const label = `${a.label}: setup held and one install ran`;
  if (!standInAnswers(a)) return notReached(label, "the stand-in user manager did not answer inside the arm's root; no install was run");
  const stableEntry = realpathSync(join(a.prefix, "lib", "node_modules", "cotal-ai", "dist", "cotal.js"));
  const expectedWriter = retainedEntry ?? stableEntry;
  const result = await run(a, ["service", "install", NAME, "--space", SPACE, "--json"]);
  let doc: { outcome?: unknown; error?: { code?: unknown }; target?: { installation?: { step?: unknown } | null }; changed?: { lastConfirmedStep?: unknown }[] } | undefined;
  try { doc = JSON.parse(result.stdout); } catch { doc = undefined; }
  const outcome = doc ? fixed(doc.outcome, OUTCOMES) : "no-json";
  const code = doc?.error?.code === undefined ? "none" : fixed(doc.error.code, CODES);
  const step = doc?.target?.installation?.step === undefined ? "none" : fixed(doc.target.installation.step, STEPS);
  const confirmed = Array.isArray(doc?.changed) ? doc!.changed.map(row => row?.lastConfirmedStep).filter(value => value !== undefined) : [];
  const lastConfirmed = confirmed.length ? confirmed.map(value => value === null ? "null" : fixed(value, STEPS)).join("+") : "none";
  const rows = (() => { try { return serviceInstances(SPACE, NAME); } catch { return []; } })();
  const instance = rows.length === 1 ? rows[0]!.name : undefined;
  const unit = instance ? systemdServiceUnitName(SPACE, NAME, instance) : undefined;
  const privateConfig = unit ? join(a.managerConfig, "systemd", "user", "cotal-service", unit.slice(0, -".service".length), "config") : undefined;
  const effects = existsSync(a.callLog) ? readFileSync(a.callLog, "utf8").split("\n").filter(line => line && line !== "--user show-environment").length : 0;
  console.log(`    ${a.label}: install: outcome=${outcome} code=${code} installationStep=${step} lastConfirmedStep=${lastConfirmed} instances=${rows.length} unitEffects=${effects} entries=${retainedEntry ? "distinct" : "equal"}`);
  console.log(`    ${a.label}: original-child-exit: not observable without a product change`);
  const witnesses = privateConfig ? seedWitnesses(privateConfig, { stable: retentionKey(stableEntry), retained: retainedEntry && retentionKey(retainedEntry) }, expectedWriter, generationVersion, stableEntry) : undefined;
  for (const line of witnesses ? [witnesses.header, ...witnesses.rows.map(row => row.line)] : ["seedFolders=unknown-unit"]) console.log(`    ${a.label}: seed store: ${line}`);
  // Setup only: the install answered in JSON and allocated the one instance whose private store the witnesses read.
  check(label, doc !== undefined && rows.length === 1 && privateConfig !== undefined);
  const unitLabel = `${a.label}: the unit's own entry reads the key its seed stamp is under`;
  const seedLabel = `${a.label}: the install gets past its seed step and finds the stamp under the key it reads`;
  if (!witnesses || !unit) {
    for (const cell of [unitLabel, seedLabel]) notReached(cell, "the install allocated no single instance whose unit and private store could be read");
    return;
  }
  // The install process reads its stamp under the stable key: a settled stamp must be there, with no marker in any folder.
  const settled = witnesses.rows.filter(row => row.key === "stable" && row.root === "selected" && row.stamp === "present" && row.writer === "expected" && row.generation === "expected");
  // The unit's own private check runs in the process systemd starts from ExecStart. Run directly, that file is its own
  // logical entry, so the check reads the key of that entry. Both arms are graded: the plain arm's ExecStart is the stable
  // entry whatever the install's rule, so it is the control. `service start` itself is not reached: the stand-in refuses
  // reload and enable, so no receipt is written and no unit runs.
  const entry = unitEntry(join(a.managerConfig, "systemd", "user", unit));
  if (entry === undefined) notReached(unitLabel, "the install wrote no unit with a readable ExecStart entry");
  else {
    let real: string | undefined;
    try { real = realpathSync(entry); } catch { real = undefined; }
    const unitKey = real === undefined ? "unresolved" : retentionKey(real) === retentionKey(stableEntry) ? "stable" : retainedEntry && retentionKey(real) === retentionKey(retainedEntry) ? "retained" : "neither";
    console.log(`    ${a.label}: unit entry key=${unitKey} settledUnderStable=${settled.length === 1 ? "yes" : "no"}`);
    check(unitLabel, unitKey === "stable" && settled.length === 1);
  }
  // Past the seed step means the install named a later step as its last confirmed one; with the stand-in refusing
  // reload that is `unit`. A missing, null, combined or unlisted value is not a later step.
  const reached = POST_SEED_STEPS.includes(lastConfirmed) ? lastConfirmed : outcome === "ok" ? "receipt" : "none";
  console.log(`    ${a.label}: later step reached: ${reached}`);
  check(seedLabel,
    step !== "seed" && reached !== "none" && settled.length === 1 && !witnesses.unreadable
      && !witnesses.rows.some(row => row.markers || row.unreadable || row.root === "foreign" || row.key === "retained" && row.stamp === "present"));
}

async function npmInstall(a: Arm, registry: string, version: string): Promise<boolean> {
  writeStandIn(a);
  return await exec("npm", ["install", "--global", "--prefix", a.prefix, `--registry=${registry}`, `cotal-ai@${version}`], { cwd: a.project, env: a.env, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 }).then(() => true, () => false);
}

async function prepareSpace(a: Arm, script: string): Promise<boolean> {
  return await jsonOutcome(a, ["space", "create", SPACE, "--root", a.project]) === "ok"
    && await jsonOutcome(a, ["service", "add", NAME, "--space", SPACE, "--exec", script, "--cwd", a.project]) === "ok";
}

const labels = ["plain: setup held and one install ran", "retained: setup held and one install ran"];
class PackingFailed extends Error {}
try {
  if (!versions || root.includes("'")) {
    for (const label of labels) notReached(label, "the checkout version is not numeric or the private root cannot be quoted");
  } else {
    const plain = arm("plain", "plain"), retained = arm("retained", "retained");
    const script = join(root, "service.sh");
    writeFileSync(script, "#!/bin/sh\nexec sleep 1\n");
    chmodSync(script, 0o700);
    const packHome = join(root, "pack-home");
    mkdirSync(packHome, { mode: 0o700 });
    console.log(`Packing ${versions.length} private releases from this checkout`);
    let packs: Awaited<ReturnType<typeof packInstalledServiceBuilds>>;
    try { packs = await packInstalledServiceBuilds(repo, root, { ...plain.env, HOME: packHome }, [...versions]); }
    catch {
      for (const label of labels) notReached(label, "packing the private releases failed");
      throw new PackingFailed();
    }
    // `update --self` follows the registry's latest tag, so the first registry carries only V0.
    const first = await installedServiceRegistry(packs.filter(pack => pack.manifest.version === versions[0]));
    const both = await installedServiceRegistry(packs);
    try {
      for (const a of [plain, retained]) {
        // The suite reads each arm's instance records through the CLI's stores.
        process.env.COTAL_HOME = a.env.COTAL_HOME;
        // The control installs the second release directly, so it has no retained generation; the retained arm reaches
        // the same release through an update.
        const label = `${a.label}: setup held and one install ran`;
        if (!await npmInstall(a, a === plain ? both.url : first.url, a === plain ? versions[1] : versions[0])) { notReached(label, "the plain npm install failed"); continue; }
        let retainedEntry: string | undefined;
        const generationVersion = versions[1];
        if (a === plain && selectedGeneration(a) !== undefined) { notReached(label, "the control has a retained generation"); continue; }
        if (a === retained) {
          const updated = await run(a, ["update", "--self"], { npm_config_registry: both.url });
          const id = selectedGeneration(a);
          if (updated.code !== 0 || !id) { notReached(label, "the update did not select a retained release"); continue; }
          const generation = join(a.prefix, "lib", ".cotal-generations", id);
          const entry = join(generation, "cotal-ai", "dist", "cotal.js");
          if (realpathSync(generation) !== generation || realpathSync(entry) !== entry) { notReached(label, "the retained entry is not its own canonical path"); continue; }
          retainedEntry = entry;
        }
        if (!await prepareSpace(a, script)) { notReached(label, "the space or its service definition could not be prepared"); continue; }
        await installArm(a, generationVersion, retainedEntry);
      }
    } finally { await Promise.all([first.close(), both.close()]); }
  }
} catch (error) {
  if (!(error instanceof PackingFailed)) throw error;
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (unreached) console.log(`service seed retained: ${unreached} cell(s) not reached`);
emitSentinel({ passed: passed(), failed: failed() });
if (failed() || unreached) process.exitCode = 1;
