/** The installed Linux CLI registers its own systemd user unit and hosts a real Manager. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { systemdUserUnitDirectory } from "../../implementations/cli/src/lib/service-systemd.js";
import { resolveNatsServer } from "../../implementations/cli/src/lib/nats-bin.js";
import { daemonPaths, daemonPathsFor, daemonUnitName } from "../daemon/endpoint.js";
import { managerViaDaemon } from "../daemon/client.js";
import { daemonManagerRoot } from "../daemon/manager-root.js";
import { recordedSystemdArgv } from "../daemon/install-identity.js";
import { recordedManagerInvocation } from "../daemon/manager-unit.js";
import { isLinuxServiceNode, verifyLinuxServiceNode } from "../daemon/service-node.js";
import { legacyStopConsentHint, waitForLegacySeats } from "../daemon/update-watcher-admission.js";
import type { DaemonStatus } from "../daemon/protocol.js";
import { installFixtureSeat } from "./_fixture-seat.mjs";
import { withInstalledServiceSpace } from "./fixtures/installed-service-manager.js";
import { installedServiceRegistry, packInstalledServiceBuilds } from "./fixtures/installed-service-packages.js";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const { version: checkoutVersion } = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string };
const versionParts = /^(\d+)\.(\d+)\.(\d+)$/.exec(checkoutVersion);
assert.ok(versionParts, `expected a numeric checkout version, got ${checkoutVersion}`);
const versions = [7404, 7405].map(offset => `${versionParts[1]}.${versionParts[2]}.${Number(versionParts[3]) + offset}`) as [string, string];
assert.equal(process.platform, "linux", "this smoke requires Linux systemd");
assert.ok(process.getuid!() > 0, "run the smoke as the user whose service is being tested");
assert.ok(process.argv.includes("--real-systemd"), "explicitly pass --real-systemd on a systemd test machine");
const expectRootNode = process.argv.includes("--expect-root-node");
if (expectRootNode) assert.equal(statSync(process.execPath).uid, 0, "hosted CI needs a root-owned Node binary");
const pnpmExecutable = process.env.SMOKE_PNPM_BIN ?? "pnpm";

const runtime = `/run/user/${process.getuid!()}`;
const bus = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
const systemEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), ...bus };
async function systemctl(args: string[], allowAbsent = false): Promise<string> {
  try {
    const result = await exec("/usr/bin/systemctl", ["--user", "--no-ask-password", "--no-pager", ...args], { env: systemEnv, timeout: 100_000 });
    return result.stdout.trim();
  } catch (error) {
    const failure = error as { code?: number; stdout?: string };
    if (allowAbsent && failure.code === 4 && failure.stdout?.trim() === "not-found") return "not-found";
    throw new Error(`systemctl ${args.join(" ")} failed (${failure.code ?? "unknown"})`);
  }
}
const unitDir = systemdUserUnitDirectory(systemEnv);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "fx7404-")));
let cleanupConfirmed = true;
// The refused-copy proof installs a service under the default unit name, so it runs only when asked for, on a runner it can prove disposable.
const proofRun = process.argv.includes("--pnpm-refused-copy-only");
const proof = createSuite();
let proofNotReached = false, proofReported = false, proofFinished = false;
function reportProof(): void {
  if (proofReported) return;
  proofReported = true;
  console.log(`pnpm-refused-copy cells: ${proof.passed()} passed, ${proof.failed()} failed`);
}
/** The one sentinel line of a proof run, printed once however the run ends. */
function finishProof(): void {
  if (proofFinished) return;
  proofFinished = true;
  if (proofNotReached) process.exitCode = 2;
  proof.finish();
}
let proofStage = "pack";
/** Names the step that begins, so the last label before a stop says where it stopped. */
function stage(name: string, track = true): void {
  if (track) proofStage = name;
  console.log(`pnpm-refused-copy stage: ${name}`);
}
/** The outcomes and error codes the product's JSON can carry (packages/workspace/src/output.ts). Any other string is the word "other". */
const OUTCOME_WORDS = ["ok", "no-op", "refused", "unknown", "partial", "failed"] as const;
const ERROR_CODE_WORDS = ["USAGE_INVALID", "SCHEMA_INVALID", "PERMISSION_DENIED", "AUTH_REQUIRED", "TARGET_UNAVAILABLE", "TARGET_NOT_FOUND", "TARGET_AMBIGUOUS",
  "DEPENDENCY_UNAVAILABLE", "UNSUPPORTED", "CONFLICT", "LIFECYCLE_BLOCKED", "OPERATION_UNKNOWN", "OPERATION_PARTIAL", "OPERATION_FAILED"] as const;
/** A value of a reply as one closed word: itself when it is on the list, "missing" when absent, otherwise "other". Never the raw text. */
function closedWord(value: unknown, words: readonly string[]): string {
  if (value === undefined) return "missing";
  return typeof value === "string" && words.includes(value) ? value : "other";
}
/** A failed step of the proof, named by one fixed label. Thrown by `need`, so the stop line says which step, with no value. */
class ProofStep extends Error {
  constructor(readonly label: string) { super(label); }
}
/** The one assertion a labelled step makes: true, or the proof stops on that label and nothing else is said. */
function need(label: string, ok: boolean): asserts ok {
  if (!ok) throw new ProofStep(label);
}
/** Whether two paths name the same physical folder. Both must exist; a path that cannot be resolved is not the same. */
function samePhysicalFolder(left: string, right: string): boolean {
  try { return realpathSync.native(left) === realpathSync.native(right); }
  catch { return false; }
}
/** The refusal the home check gives, built from the two paths this run knows (guidance.ts:79). Compared locally, never printed. */
function homeCheckMessage(shellHome: string, serviceHome: string): string {
  return `this shell resolves the daemon home to ${shellHome}, but the background service resolves it to ${serviceHome}. Nothing was registered.`;
}
/** The native refusal codes an endpoint answer can carry (packages/workspace/src/output.ts:44) and the states a hosted Manager reports. */
const NATIVE_WORDS = ["permission-denied", "unauthenticated", "not-found", "unavailable", "bad-request", "failed-precondition", "unimplemented", "already-exists", "expired"] as const;
const MANAGER_STATE_WORDS = ["starting", "answering", "restarting", "refused", "stopping", "stopped"] as const;
/** The outcomes a native cause can name: whether the refused command ran. */
const CAUSE_OUTCOME_WORDS = ["not-executed", "executed"] as const;
const yesNoWord = (value: boolean): string => value ? "yes" : "no";
/** Whether a command's whole output is one JSON object. For `ext add` this reads "no" for every failure, because that command has no
 *  JSON output at all, so the word separates nothing there; it is kept so the line has the same shape as the spawn's. */
function printsJson(output: unknown): boolean {
  try {
    const parsed: unknown = JSON.parse(String(output ?? "").trim());
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch { return false; }
}
/** The class of the first line a command wrote to stderr, from a closed set. This is the one exception to "a class comes from a typed
 *  condition, never from message text": `ext add` gives no typed condition (no JSON reply, exit 1 for every failure), so the only thing
 *  there is to tell its failures apart is that line. It is read here, matched against fixed patterns, and never printed or returned:
 *  module-not-found (Node could not load a file the generated entry imports), extension-import-failed (the entry threw for another
 *  reason), npm-install-failed, usage, empty, other. */
function stderrClass(output: unknown): string {
  // eslint-disable-next-line no-control-regex
  const first = String(output ?? "").replace(/\u001b\[[0-9;]*m/g, "").split("\n").map(row => row.trim()).find(row => row !== "");
  if (first === undefined) return "empty";
  if (/cannot find (module|package)|ERR_MODULE_NOT_FOUND/i.test(first)) return "module-not-found";
  if (/failed to import/i.test(first)) return "extension-import-failed";
  if (/npm (install failed|error|ERR!)|extension set npm install failed/i.test(first)) return "npm-install-failed";
  if (/\busage\b|unsupported extension spec/i.test(first)) return "usage";
  return "other";
}
/** A failure of one of the fixture seat's two commands, named by the operation, the exit and the closed words of the reply it printed.
 *  The fixture wraps the failure with its output and arguments; they are read here only to pick closed words and are never printed. */
function fixtureStep(op: "ext-add" | "spawn", error: unknown, readyFilePresent?: boolean): ProofStep {
  const seen = (error as { observation?: { code?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown } } | null)?.observation;
  if (seen !== undefined && seen !== null) {
    const exit = typeof seen.code === "number" ? String(seen.code) : seen.signal ? "signal" : "no-exit-code";
    // `ext add` has no --json and no typed reply: all it gives is its exit code, and on a failure one line on stderr. That line is the only
    // thing there is to classify, so for this one command it is sorted into a closed set and never printed.
    if (op === "ext-add") return new ProofStep(`fixture-ext-add-command-exit-${exit}-stdout-json-${yesNoWord(printsJson(seen.stdout))}-stderr-${stderrClass(seen.stderr)}`);
    let doc: { outcome?: unknown; error?: { code?: unknown; cause?: { code?: unknown; outcome?: unknown; detail?: unknown } } } = {};
    try {
      const parsed: unknown = JSON.parse(String(seen.stdout ?? "").trim() || "{}");
      if (typeof parsed === "object" && parsed !== null) doc = parsed as typeof doc;
    } catch { /* a reply that is not JSON compares as missing */ }
    const cause = doc.error?.cause;
    // The cause's outcome says whether the refused command ran at all, and whether it carries a detail is a presence test only:
    // the detail's request and intent are neither read nor printed.
    return new ProofStep(`fixture-${op}-command-exit-${exit}-${closedWord(doc.outcome, OUTCOME_WORDS)}-${closedWord(doc.error?.code, ERROR_CODE_WORDS)}-${closedWord(cause?.code, NATIVE_WORDS)}`
      + `-outcome-${closedWord(cause?.outcome, CAUSE_OUTCOME_WORDS)}-detail-${yesNoWord(cause?.detail !== undefined && cause.detail !== null)}`);
  }
  // The fixture stops before any command when a dependency file of the runtime is in neither layout; it names which one by a fixed label.
  const label = (error as { fixtureLabel?: unknown } | null)?.fixtureLabel;
  if (label === "fixture-core-missing" || label === "fixture-connector-core-missing") return new ProofStep(label);
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "AssertionError") return new ProofStep(`fixture-${op}-assertion${readyFilePresent === undefined ? "" : readyFilePresent ? "-ready-file-present" : "-ready-file-absent"}`);
  return new ProofStep(`fixture-${op}-${name === "SyntaxError" ? "reply-not-json" : "other"}`);
}
/** One of a closed list, plus a number where the failure carries one. Never the message, which can hold a path or a value. */
function proofErrorClass(error: unknown): string {
  if (error instanceof ProofStep) return `step ${error.label}`;
  const failure = (error ?? {}) as { code?: unknown; killed?: unknown; name?: unknown; message?: unknown };
  if (failure.name === "AssertionError" || failure.code === "ERR_ASSERTION") return "assertion";
  if (failure.code === "ENOENT") return "file-missing";
  if (failure.killed === true || failure.code === "ETIMEDOUT") return "command-timeout";
  if (typeof failure.code === "number") return `command-exit-nonzero ${failure.code}`;
  const systemctlFailure = typeof failure.message === "string" ? /^systemctl .* failed \((\d+|unknown)\)$/.exec(failure.message) : null;
  return systemctlFailure ? `systemctl-failed ${systemctlFailure[1]}` : "other";
}
const username = userInfo().username;
const baseEnv = { ...bus, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, USER: username, LOGNAME: username,
  CI: "true", TMPDIR: scratch };

function cellEnvironment(home: string, bin: string, registry: string): NodeJS.ProcessEnv & { COTAL_HOME: string } {
  return { ...smokeTelemetryEnv({ ...baseEnv, HOME: home, PATH: `${bin}:${baseEnv.PATH}`,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"), npm_config_registry: registry,
    npm_config_userconfig: join(home, "user.npmrc"), npm_config_globalconfig: join(home, "global.npmrc"),
    npm_config_audit: "false", npm_config_fund: "false" }), COTAL_HOME: join(home, ".cotal") };
}

const npmPackage = (prefix: string) => join(prefix, "lib", "node_modules", "cotal-ai");

function assertDirectNpmEntry(prefix: string) {
  const runtime = npmPackage(prefix);
  const { bin } = JSON.parse(readFileSync(join(runtime, "package.json"), "utf8")) as { bin: { cotal: string } };
  const link = join(prefix, "bin", "cotal");
  assert.equal(resolve(runtime, bin.cotal), join(runtime, "dist", "cotal.js"));
  assert.equal(resolve(dirname(link), readlinkSync(link)), resolve(runtime, bin.cotal));
  assert.ok(!existsSync(join(runtime, "dist", "cotal-npm")), "npm did not write the optional launcher");
}

async function scriptBlockedUpgrade(registry: string) {
  const home = join(scratch, "npm-scripts-blocked-update"), prefix = join(home, "prefix");
  const bin = join(prefix, "bin"), cli = join(bin, "cotal");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const env = cellEnvironment(home, bin, registry);
  env.XDG_RUNTIME_DIR = join(home, "run");
  delete env.DBUS_SESSION_BUS_ADDRESS;
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  const options = { cwd: home, env: smokeTelemetryEnv(env), timeout: 300_000, maxBuffer: 8 * 1024 * 1024 };
  await exec("npm", ["install", "--global", "--prefix", prefix, "--ignore-scripts", "--registry=https://registry.npmjs.org/", "cotal-ai@0.195.0"], options);
  assertDirectNpmEntry(prefix);
  assert.equal((await exec(cli, ["--version"], options)).stdout.split(/\r?\n/, 1)[0], "cotal-ai 0.195.0");
  const target = versions[1];
  const update = await exec(cli, ["update", "--self"], options);
  assert.ok(update.stdout.includes(`cotal-ai@${target} in use and reconciled`), `script-blocked update did not reconcile: ${update.stdout}`);
  assert.equal((await exec(cli, ["--version"], options)).stdout.split(/\r?\n/, 1)[0], `cotal-ai ${target}`);
  assertDirectNpmEntry(prefix);
  console.log(`PASS script-blocked npm update: cotal-ai@${target} in use and reconciled, direct JS entry retained`);
}

type Cell = "npm" | "pnpm" | "pnpm-supervise-only" | "npm-scripts-blocked" | "pnpm-refused-copy";

async function runCell(label: Cell, registry: string, currentRegistry?: string) {
  const manager = label.startsWith("npm") ? "npm" : "pnpm";
  const superviseOnly = label === "pnpm-supervise-only", scriptsBlocked = label === "npm-scripts-blocked", refusedCopy = label === "pnpm-refused-copy";
  const root = join(scratch, label), home = join(root, "home"), daemonHome = join(root, "daemon");
  const prefix = join(root, "prefix"), bin = join(prefix, "bin");
  for (const dir of [home, daemonHome, bin]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = cellEnvironment(home, bin, registry);
  if (manager === "pnpm") env.PNPM_HOME = prefix;
  // A real install keeps its service in the Cotal home, where `cotal update` looks for it. The other cells use a separate daemon home.
  const explicitHome = refusedCopy ? undefined : daemonHome, machineHome = refusedCopy ? env.COTAL_HOME : daemonHome;
  if (refusedCopy) mkdirSync(machineHome, { mode: 0o700 });
  // A person's shell has no COTAL_HOME. Set to a home the systemd user manager does not resolve, it makes `daemon install` refuse before
  // it registers anything, so the one install of the proof that must get past that check runs on this copy, which leaves it out. HOME stays
  // the isolated one, so the Cotal home is the same folder. Every other command of the proof keeps `env` as it is.
  const installEnv: NodeJS.ProcessEnv = { ...env };
  delete installEnv.COTAL_HOME;
  const cli = join(bin, "cotal"), paths = explicitHome ? daemonPathsFor(explicitHome, env) : daemonPaths(env, machineHome);
  const unit = daemonUnitName(explicitHome);
  const workerTag = createHash("sha256").update(paths.lock).digest("hex").slice(0, 12);
  const source = join(unitDir, unit), override = `${source}.d`;
  let fixtureText: string | undefined;
  const nativeState = () => systemctl(["show", unit, "--property=LoadState", "--value"], true);
  const cotal = async <T>(verb: string, args: string[] = [], startMayStillBePending = false): Promise<T | undefined> => {
    if (refusedCopy) return cotalProof<T>(verb, args, startMayStillBePending, verb === "install" ? installEnv : env);
    const result = await exec(cli, ["daemon", verb, ...(explicitHome ? ["--daemon-home", explicitHome] : []), ...args, "--json"], { cwd: root, env, timeout: 160_000 })
      .then(({ stdout }) => ({ stdout, code: 0 }), error => ({ stdout: String(error.stdout ?? ""), code: error.code as string | number | undefined }));
    const doc = JSON.parse(result.stdout || "{}") as { result: T; outcome?: string; error?: { code?: string; cause?: { code?: string } } };
    if (startMayStillBePending && doc.error?.code === "OPERATION_UNKNOWN" && existsSync(source)) {
      // The client has a shorter deadline than Type=notify. Observe the submitted job without starting it again.
      const deadline = Date.now() + 40_000;
      for (;;) {
        const state = await systemctl(["show", unit, "--property=ActiveState", "--value"]);
        if (state === "active") return;
        assert.ok(state === "activating" && Date.now() < deadline, `${manager} service did not become active (${state})`);
        await delay(500);
      }
    }
    assert.equal(result.code, 0, `${manager} daemon ${verb}: ${doc.error?.code ?? "no result"}/${doc.error?.cause?.code ?? ""}`);
    assert.equal(doc.outcome, "ok", `${manager} daemon ${verb}: ${doc.error?.code ?? "no result"}/${doc.error?.cause?.code ?? ""}`);
    return doc.result;
  };
  /** `cotal daemon <verb>` for the proof: the same call as above, each way it can fail named by a fixed label, no message and no value. */
  async function cotalProof<T>(verb: string, args: string[], startMayStillBePending: boolean, childEnv: NodeJS.ProcessEnv = env): Promise<T | undefined> {
    const result = await exec(cli, ["daemon", verb, ...args, "--json"], { cwd: root, env: childEnv, timeout: 160_000 })
      .then(({ stdout }) => ({ stdout, code: 0 as string | number | undefined }), error => ({ stdout: String(error.stdout ?? ""), code: error.code as string | number | undefined }));
    const exitWord = typeof result.code === "number" ? String(result.code) : "without-exit-code";
    const raw = result.stdout.trim();
    if (raw === "") throw new ProofStep(`${verb}-reply-absent-exit-${exitWord}`);
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new ProofStep(`${verb}-reply-not-json-exit-${exitWord}`); }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ProofStep(`${verb}-reply-not-an-object-exit-${exitWord}`);
    if (Object.keys(parsed).length === 0) throw new ProofStep(`${verb}-reply-empty-object-exit-${exitWord}`);
    const doc = parsed as { result?: T; outcome?: unknown; error?: { code?: unknown } };
    if (startMayStillBePending && doc.error?.code === "OPERATION_UNKNOWN" && existsSync(source)) {
      const deadline = Date.now() + 40_000;
      for (;;) {
        const state = await systemctl(["show", unit, "--property=ActiveState", "--value"]);
        if (state === "active") return;
        need(`${verb}-unit-start-pending-${state === "activating" ? "timed-out" : "not-activating"}`, state === "activating" && Date.now() < deadline);
        await delay(500);
      }
    }
    need(`${verb}-command-exit-${exitWord}-${closedWord(doc.outcome, OUTCOME_WORDS)}-${closedWord(doc.error?.code, ERROR_CODE_WORDS)}`, result.code === 0);
    need(`${verb}-outcome-${closedWord(doc.outcome, OUTCOME_WORDS)}`, doc.outcome === "ok");
    return doc.result;
  }
  /** The reply of one daemon command in the given environment, as the few fields the comparison needs. The message is returned to be compared, never printed. */
  async function cotalReplyOnly(argv: string[], childEnv: NodeJS.ProcessEnv): Promise<{ exit: number | undefined; outcome?: string; code?: string; message?: string }> {
    const result = await exec(cli, argv, { cwd: root, env: childEnv, timeout: 160_000 })
      .then(({ stdout }) => ({ stdout, exit: 0 as number | undefined }), (error: { stdout?: string; code?: unknown }) => ({ stdout: String(error.stdout ?? ""), exit: typeof error.code === "number" ? error.code : undefined }));
    let doc: { outcome?: unknown; error?: { code?: unknown; message?: unknown } } = {};
    try { doc = JSON.parse(result.stdout.trim() || "{}"); } catch { /* an unreadable reply compares as no match */ }
    return { exit: result.exit, ...(typeof doc.outcome === "string" ? { outcome: doc.outcome } : {}),
      ...(typeof doc.error?.code === "string" ? { code: doc.error.code } : {}), ...(typeof doc.error?.message === "string" ? { message: doc.error.message } : {}) };
  }
  /** The home the systemd user manager's environment gives the service, resolved the way the product's home check resolves it
   *  (guidance.ts:105-123 and :180-189): its COTAL_HOME when it has one, otherwise its HOME with ".cotal" under it. Undefined when the
   *  environment cannot be read or resolved with certainty: a name that appears twice, a line with no name, a value written in systemd's
   *  escaped form, a path that is not absolute. The proof stops on undefined and never guesses. */
  async function userManagerServiceHome(): Promise<string | undefined> {
    let out: string;
    try { out = await systemctl(["show-environment"]); } catch { return undefined; }
    const values = new Map<string, string>();
    for (const row of out.split("\n")) {
      if (row === "") continue;
      const at = row.indexOf("=");
      if (at < 1) return undefined;
      const name = row.slice(0, at);
      if (name !== "HOME" && name !== "COTAL_HOME") continue;
      if (values.has(name)) return undefined;
      const value = row.slice(at + 1);
      if (value.startsWith("$'")) return undefined;
      values.set(name, value);
    }
    const absolute = (value: string): boolean => isAbsolute(value) && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value);
    const override = values.get("COTAL_HOME");
    if (override !== undefined) return absolute(override) ? override : undefined;
    const managerHome = values.get("HOME");
    return managerHome !== undefined && absolute(managerHome) ? join(managerHome, ".cotal") : undefined;
  }
  /** The Environment property of this proof's unit, by its exact name, as a map. Values are compared and never printed. */
  async function unitEnvironment(): Promise<Map<string, string>> {
    const raw = await systemctl(["show", unit, "--property=Environment", "--value"]);
    const values = new Map<string, string>();
    for (const word of raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []) {
      const entry = word.replace(/^["']|["']$/g, "");
      const at = entry.indexOf("=");
      if (at > 0) values.set(entry.slice(0, at), entry.slice(at + 1));
    }
    return values;
  }
  async function install(version: string) {
    const flags = manager === "npm" ? ["install", "--global", "--prefix", prefix]
      : ["add", "--global", "--allow-build=cotal-ai", `--config.global-bin-dir=${bin}`, `--config.registry=${registry}`];
    if (refusedCopy) stage("pnpm-install");
    console.log(`${manager} global: installing ${version}`);
    await exec(manager === "pnpm" ? pnpmExecutable : manager, [...flags, ...(scriptsBlocked ? ["--ignore-scripts"] : []), `cotal-ai@${version}`], { cwd: root, env, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 });
    if (refusedCopy) stage("cli-version");
    const installed = await exec(cli, ["--version"], { cwd: root, env, timeout: 30_000 });
    assert.equal(installed.stdout.split(/\r?\n/, 1)[0], `cotal-ai ${version}`);
  }
  /** The proof's status read: what it checks is named step by step, by closed words and numbers only. */
  async function statusProof(version: string, expectWorker: boolean) {
    const status = await cotalProof<DaemonStatus>("status", [], false);
    need("status-reply-empty", status !== undefined);
    need("status-state-not-ready", status.state === "ready");
    need("status-version-differs", status.version === version);
    need("unit-not-active", await systemctl(["is-active", unit]) === "active");
    need("unit-source-differs", await systemctl(["show", unit, "--property=FragmentPath", "--value"]) === source);
    need("unit-main-pid-differs", await systemctl(["show", unit, "--property=MainPID", "--value"]) === String(status.pid));
    if (expectRootNode) {
      let node: string;
      try { node = recordedSystemdArgv(readFileSync(source, "utf8"))[0]!; } catch { throw new ProofStep("service-node-not-recorded"); }
      let recognised = false;
      try { recognised = isLinuxServiceNode(paths.state, node); } catch { throw new ProofStep("service-node-not-readable"); }
      need("service-node-not-recognised", recognised);
      try { verifyLinuxServiceNode(paths.state, node); } catch { throw new ProofStep("service-node-not-verified"); }
      let same = false;
      try { same = createHash("sha256").update(readFileSync(node)).digest("hex") === createHash("sha256").update(readFileSync(process.execPath)).digest("hex"); } catch { throw new ProofStep("service-node-not-readable"); }
      need("service-node-differs-from-system-node", same);
    }
    if (!expectWorker) return status;
    if (/unprotected execution entry/.test(status.runtimeNotice ?? "")) console.error(`${manager}: the service refused an entry of its private runtime copy`);
    need("runtime-notice-present", status.runtimeNotice === undefined);
    need("no-rolling-worker", status.hostedHandoff === true);
    return status.pid;
  }
  async function status(version: string, expectWorker = true) {
    if (refusedCopy) return statusProof(version, expectWorker);
    const status = (await cotal<DaemonStatus>("status"))!;
    assert.equal(status.state, "ready");
    assert.equal(status.version, version);
    assert.equal(await systemctl(["is-active", unit]), "active");
    assert.equal(await systemctl(["show", unit, "--property=FragmentPath", "--value"]), source);
    assert.equal(await systemctl(["show", unit, "--property=MainPID", "--value"]), String(status.pid));
    if (expectRootNode) {
      const node = recordedSystemdArgv(readFileSync(source, "utf8"))[0]!;
      assert.ok(isLinuxServiceNode(paths.state, node));
      verifyLinuxServiceNode(paths.state, node);
      assert.equal(createHash("sha256").update(readFileSync(node)).digest("hex"), createHash("sha256").update(readFileSync(process.execPath)).digest("hex"), "the unit's private Node matches the root-owned Node");
    }
    if (!expectWorker) return status;
    if (refusedCopy) {
      if (/unprotected execution entry/.test(status.runtimeNotice ?? "")) console.error(`${manager}: the service refused an entry of its private runtime copy`);
    } else {
      // A refused entry is named by path only. Print what the guard saw, so a failure names its cause.
      const refused = /unprotected execution entry: (\S+)/.exec(status.runtimeNotice ?? "")?.[1];
      if (refused) {
        const path = lstatSync(refused, { throwIfNoEntry: false }) ? refused : refused.replace(/[.,;:]$/, "");
        const info = lstatSync(path, { throwIfNoEntry: false });
        const kind = !info ? "missing" : info.isSymbolicLink() ? `link to ${readlinkSync(path)}` : info.isDirectory() ? "directory" : "file";
        console.error(`${manager} refused entry ${path}: ${kind}${info ? `, mode ${(info.mode & 0o7777).toString(8)}, uid ${info.uid}` : ""}; this process uid ${process.getuid?.()}, umask ${process.umask().toString(8)}`);
      }
    }
    assert.equal(status.runtimeNotice, undefined);
    assert.equal(status.hostedHandoff, true, `${manager} uses a rolling worker`);
    return status.pid;
  }
  /** The installed CLI, its pnpm virtual store, and the `@clack` folder pnpm can leave writable by every account. */
  function pnpmLayout() {
    const globalRoot = join(prefix, "global", existsSync(join(prefix, "global/v11")) ? "v11" : "5");
    const project = existsSync(join(globalRoot, "node_modules/cotal-ai")) ? globalRoot : join(globalRoot, readdirSync(globalRoot)[0]!);
    const cotalRoot = realpathSync(join(project, "node_modules/cotal-ai"));
    const store = existsSync(join(prefix, "store/v11/links")) ? join(prefix, "store/v11/links") : join(globalRoot, ".pnpm");
    let world: string | undefined;
    const find = (dir: string, depth: number): void => {
      if (world || depth > 6) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name === "@clack") { world = join(dir, entry.name); return; }
        find(join(dir, entry.name), depth + 1);
      }
    };
    find(store, 0);
    return { cotalRoot, store, world };
  }

  /** Why this runner cannot host the proof, or undefined once the default unit, its endpoint and the runner are shown unused. */
  async function unusedByOthers(): Promise<string | undefined> {
    if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") return "the runner is not a disposable hosted one";
    try {
      if (await nativeState() !== "not-found") return "the default service name is already in use";
      if (existsSync(source) || existsSync(override)) return "the default service source already exists";
      if (paths.dir && existsSync(paths.dir)) return "the default service endpoint already exists";
      for (const pattern of ["cotal-daemon*.service", "cotal-manager-*.service"]) {
        if ((await systemctl(["list-units", "--all", "--no-legend", "--plain", pattern])).trim()) return "another Cotal service unit is present";
      }
    } catch { return "the user manager could not be read"; }
    return undefined;
  }

  /** Stops, disables and removes only what this proof installed, each shown to be this run's own: the unit source by its recorded
   *  program path under the scratch folder, the worker and Manager units by their exact names and a started-from argument that is a
   *  path under it, and the override by the one file this run wrote. A step that cannot be confirmed leaves everything in place. */
  async function retireOwned(space: string | undefined): Promise<void> {
    stage("cleanup", false);
    const underScratch = (path: string): boolean => isAbsolute(path) && resolve(path) === path && path.startsWith(`${scratch}${sep}`);
    const sourceIsOurs = (): boolean => {
      try { return lstatSync(source).isFile() && recordedSystemdArgv(readFileSync(source, "utf8")).some(underScratch); }
      catch { return false; }
    };
    const startedFromScratch = (pid: number): boolean => {
      try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).some(underScratch); }
      catch { return false; }
    };
    let left = false;
    try {
      if (await nativeState() !== "not-found") {
        if (existsSync(source) && sourceIsOurs()) await systemctl(["disable", "--now", unit]);
        else left = true;
      }
      const tag = space === undefined ? undefined : createHash("sha256").update(JSON.stringify([machineHome, space])).digest("hex").slice(0, 20);
      for (const prefix of [`cotal-daemon-worker-${workerTag}-`, ...(tag ? [`cotal-manager-${tag}-`] : [])]) {
        // A list that cannot be read is unconfirmed, never an empty answer.
        const rows = await systemctl(["list-units", "--all", "--no-legend", "--plain", `${prefix}*.service`]);
        for (const name of rows.split("\n").map(row => row.trim().split(/\s+/)[0]!).filter(Boolean)) {
          const exact = name.startsWith(prefix) && /^[0-9a-f-]+\.service$/.test(name.slice(prefix.length));
          const pid = exact ? Number(await systemctl(["show", name, "--property=MainPID", "--value"])) : 0;
          if (pid > 0 && startedFromScratch(pid)) await systemctl(["stop", name]);
          else left = true;
        }
      }
      if (!left) {
        if (existsSync(source)) {
          if (sourceIsOurs()) unlinkSync(source); else left = true;
        }
        if (existsSync(override)) {
          const conf = join(override, "fixture.conf");
          for (const entry of readdirSync(override)) {
            const ours = entry === "fixture.conf" && fixtureText !== undefined && lstatSync(conf).isFile() && readFileSync(conf, "utf8") === fixtureText;
            if (ours) unlinkSync(conf); else left = true;
          }
          if (!left) rmdirSync(override);
        }
        if (!left) {
          await systemctl(["daemon-reload"]);
          if (await nativeState() !== "not-found") left = true;
        }
      }
    } catch { left = true; }
    cleanupConfirmed = !left;
    console.log(`pnpm-refused-copy cleanup: ${left ? "not confirmed" : "confirmed"}`);
    if (left) process.exitCode = 1;
  }

  async function refusedCopyCell() {
    const cells = proof;
    const { cotalRoot, store, world } = pnpmLayout();
    if (!world) throw new Error("the proof's folder to open is missing");
    // The existing staging writes only these: the published bootstrap, the generation store beside the package, and
    // the global update lock and child record in the package's node_modules folder.
    const excluded = (path: string) => path === join(cotalRoot, "dist", "cotal.js") || path.startsWith(join(dirname(dirname(cotalRoot)), ".cotal-generations"))
      || (dirname(path) === dirname(cotalRoot) && /^\.cotal-update[.-]/.test(basename(path)));
    const storeSnapshot = () => {
      const rows: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (excluded(path)) continue;
          const info = lstatSync(path);
          rows.push(`${path}:${(info.mode & 0o7777).toString(8)}:${entry.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : entry.isSymbolicLink() ? readlinkSync(path) : "dir"}`);
          if (entry.isDirectory()) walk(path);
        }
      };
      walk(store);
      return rows.sort().join("\n");
    };
    const workerOrigin = async () => {
      const rows = await systemctl(["list-units", "--state=active", "--no-legend", "--plain", `cotal-daemon-worker-${workerTag}-*.service`]);
      const units = rows.split("\n").filter(Boolean).map(row => row.trim().split(/\s+/)[0]!);
      if (units.length === 0) return "none";
      if (units.length > 1) return "ambiguous";
      const pid = Number(await systemctl(["show", units[0]!, "--property=MainPID", "--value"]));
      const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
      const launcher = argv.find(arg => arg.endsWith(".mjs")) ?? "";
      const runtimeDir = launcher ? dirname(launcher) : "";
      const loaded = runtimeDir && existsSync(join(runtimeDir, "runtime", "dist", "cotal.js"));
      return !runtimeDir.startsWith(join(machineHome, "daemon", "daemon-runtimes")) ? "elsewhere" : loaded ? "retained generation" : "pnpm virtual store copy";
    };
    /** Where the worker's native code is mapped from, and whether any link in its runtime resolves outside it. */
    const workerNatives = async () => {
      const rows = await systemctl(["list-units", "--state=active", "--no-legend", "--plain", `cotal-daemon-worker-${workerTag}-*.service`]);
      const units = rows.split("\n").filter(Boolean).map(row => row.trim().split(/\s+/)[0]!);
      if (units.length === 0) return { natives: "none", links: "none" };
      if (units.length > 1) return { natives: "ambiguous", links: "ambiguous" };
      const pid = Number(await systemctl(["show", units[0]!, "--property=MainPID", "--value"]));
      const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
      const runtimeDir = dirname(argv.find(arg => arg.endsWith(".mjs")) ?? "/");
      const mapped = [...new Set(readFileSync(`/proc/${pid}/maps`, "utf8").split("\n").map(line => line.slice(line.indexOf("/"))).filter(path => path.endsWith(".node")))];
      const natives = !mapped.length ? "none" : mapped.every(path => path.startsWith(`${runtimeDir}/`)) ? "runtime only"
        : mapped.some(path => path.startsWith(`${store}/`) || path.startsWith(`${prefix}/`)) ? "pnpm store" : "elsewhere";
      let links = "inside runtime";
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isSymbolicLink()) { if (!realpathSync(path).startsWith(`${runtimeDir}/`)) links = "outside runtime"; }
          else if (entry.isDirectory()) walk(path);
        }
      };
      walk(join(runtimeDir, "runtime"));
      return { natives, links };
    };
    stage("first-status");
    const refused = await status(versions[0], false) as DaemonStatus;
    cells.check("a 0777 store folder refuses the private runtime copy", /Private runtime copy refused/.test(refused.runtimeNotice ?? "") && refused.hostedHandoff !== true);
    cells.check("the refused copy leaves no daemon runtime", !existsSync(join(machineHome, "daemon", "daemon-runtimes")) || readdirSync(join(machineHome, "daemon", "daemon-runtimes")).length === 0);
    cells.check("the refused copy starts no worker", await workerOrigin() === "none");
    stage("space-and-seat");
    // What the service space grants the CLI actor, as this call passes it: the scope words, whether the seat's CLI home is given (which also
    // gives the actor every channel), and nothing read from the machine. It is printed so a refused spawn can be read against it.
    const grantedScope = ["supervise", "spawn"];
    const seatCliHome: string | undefined = machineHome;
    const effectiveScope = seatCliHome === undefined ? grantedScope : [...grantedScope, "run", "role:default"];
    await withInstalledServiceSpace(`fx7695-${label}`, machineHome, root, grantedScope, async name => {
      stage("callback-entry");
      space = name;
      stage("manager-start");
      const hosted = await managerViaDaemon({ paths }, { op: "manager-start", space: name });
      need("manager-start-reply-has-no-space", "space" in hosted);
      need(`manager-start-state-${closedWord(hosted.state, MANAGER_STATE_WORDS)}`, hosted.state === "answering");
      const instance = hosted.instanceId;
      need("manager-start-reply-has-no-pid", typeof hosted.pid === "number" && hosted.pid > 0);
      need("manager-start-reply-has-no-instance", typeof instance === "string" && instance !== "");
      // The fixture seat takes the core and connector-core packages from under the runtime (npm layout) or beside it (pnpm layout).
      // Both forms are looked up here and only whether each exists is printed.
      const yesNo = (found: boolean): string => found ? "yes" : "no";
      const nested = (dependency: string): boolean => existsSync(join(cotalRoot, "node_modules", "@cotal-ai", dependency, "dist", "index.js"));
      const beside = (dependency: string): boolean => existsSync(join(dirname(cotalRoot), "@cotal-ai", dependency, "dist", "index.js"));
      console.log(`fixture-resolution: cli-entry=${yesNo(existsSync(join(cotalRoot, "dist", "cotal.js")))} core-nested=${yesNo(nested("core"))} core-beside=${yesNo(beside("core"))} connector-core-nested=${yesNo(nested("connector-core"))} connector-core-beside=${yesNo(beside("connector-core"))}`);
      stage("fixture-ext-add");
      const seat = await installFixtureSeat({ root, runtime: cotalRoot, node: process.execPath, env, cwd: root, space: name })
        .catch((error: unknown) => { throw fixtureStep("ext-add", error); });
      // With the seat's CLI home the service space adds run, role:default and every channel to the scope words passed above; without it, none.
      console.log(`fixture-grant: scope-has-run=${yesNoWord(effectiveScope.includes("run"))} scope-has-role-default=${yesNoWord(effectiveScope.includes("role:default"))} scope-has-spawn=${yesNoWord(effectiveScope.includes("spawn"))} channels=${seatCliHome === undefined ? "none" : "all"} seat-cli-home=${yesNoWord(seatCliHome !== undefined)}`);
      stage("spawn");
      const agent = await seat.spawn(instance)
        .catch((error: unknown) => { throw fixtureStep("spawn", error, existsSync(join(root, "fixture-seat-ready.json"))); });
      stage("invocation-id");
      const invocation = await systemctl(["show", unit, "--property=InvocationID", "--value"]);
      stage("snapshot");
      const before = storeSnapshot();
      // A registry whose latest release is the installed one: the update has nothing newer to install.
      assert.ok(currentRegistry, "the refused-copy cell needs a registry offering only the installed release");
      stage("first-update");
      const staged = await exec(cli, ["update", "--self"], { cwd: root, env: { ...env, npm_config_registry: currentRegistry }, timeout: 600_000, maxBuffer: 8 * 1024 * 1024 })
        .then(({ stdout, stderr }) => ({ code: 0, text: stdout + stderr }), (error: { code?: number; stdout?: string; stderr?: string }) => ({ code: error.code ?? 1, text: `${error.stdout ?? ""}${error.stderr ?? ""}` }));
      cells.check("the explicit --self succeeds", staged.code === 0);
      cells.check("the explicit --self stages the current version beside the running one", staged.text.includes(`installing cotal-ai@${versions[0]} beside the running version`));
      cells.check("the explicit --self finishes with the version in use and reconciled", staged.text.includes(`cotal-ai@${versions[0]} in use and reconciled`));
      // The staged copy is the running version, so no switch is due: nothing here may send a person to stop agents or wait for them.
      cells.check("the explicit --self does not offer to stop agents to switch the service", !staged.text.includes(legacyStopConsentHint));
      cells.check("the explicit --self does not say the service will switch after the agents finish", !staged.text.includes(waitForLegacySeats));
      // The checks that follow an update find this installation's recorded service and its answering daemon, and say nothing about either.
      cells.check("the explicit --self finds the recorded service", !staged.text.includes("no recorded user service"));
      cells.check("the explicit --self does not report a service of another installation", !staged.text.includes("belongs to another Cotal installation"));
      cells.check("the store keeps its other files, modes and links", storeSnapshot() === before);
      cells.check("the refused folder keeps mode 0777", (lstatSync(world).mode & 0o777) === 0o777);
      cells.check("the update did not restart the service", await systemctl(["show", unit, "--property=InvocationID", "--value"]) === invocation);
      const during = await managerViaDaemon({ paths }, { op: "manager-status", space: name });
      cells.check("the hosted Manager kept its process through the update", "pid" in during && during.pid === hosted.pid);
      cells.check("the seat kept its process through the update", existsSync(`/proc/${agent.pid}`));
      // The person restarts the service; it now selects the retained generation.
      stage("restart");
      await systemctl(["restart", unit]);
      const after = await status(versions[0], false) as DaemonStatus;
      cells.check("after a restart the private runtime is not refused", after.runtimeNotice === undefined);
      cells.check("after a restart the service uses a rolling worker", after.hostedHandoff === true);
      cells.check("after a restart the worker runs from the retained generation", await workerOrigin() === "retained generation");
      const origin = await workerNatives();
      cells.check("after a restart the worker maps its native code only from its runtime", origin.natives === "runtime only");
      cells.check("after a restart no link in the worker runtime resolves outside it", origin.links === "inside runtime");
      const restarted = await managerViaDaemon({ paths }, { op: "manager-start", space: name });
      assert.ok("space" in restarted && restarted.state === "answering" && restarted.pid && restarted.instanceId, "hosted Manager answers after the restart");
      await seat.stop(hosted.instanceId).catch(() => {});
      const session = await seat.spawn(restarted.instanceId);
      // A later upgrade now rolls the worker and keeps the hosted Manager.
      stage("later-upgrade");
      const upgrade = await exec(cli, ["update", "--self"], { cwd: root, env, timeout: 600_000, maxBuffer: 8 * 1024 * 1024 })
        .then(({ stdout }) => ({ code: 0, text: stdout }), (error: { code?: number; stdout?: string }) => ({ code: error.code ?? 1, text: error.stdout ?? "" }));
      cells.check("a later upgrade succeeds", upgrade.code === 0);
      const rolled = await managerViaDaemon({ paths }, { op: "manager-status", space: name });
      cells.check("a later upgrade keeps the hosted Manager", "pid" in rolled && rolled.pid === restarted.pid);
      cells.check("a later upgrade keeps the hosted Manager answering", "state" in rolled && rolled.state === "answering");
      cells.check("a later upgrade keeps the seat's session", existsSync(`/proc/${session.pid}`));
      // status() asserts the version it is given, so an upgrade that did not roll the worker is recorded here, not thrown past the count line.
      const rolledWorker = await status(versions[1], false).then(reply => (reply as DaemonStatus).version === versions[1], () => false);
      cells.check("a later upgrade rolled the worker to the new version", rolledWorker);
      await managerViaDaemon({ paths }, { op: "managers-stop" });
    }, env.COTAL_HOME, seatCliHome);
    reportProof();
  }
  if (refusedCopy) {
    console.log(`${label}: owns planned unit`);
    stage("preconditions");
    const reason = await unusedByOthers();
    if (reason) { proofNotReached = true; console.log(`NOT REACHED pnpm-refused-copy: ${reason}`); console.log("pnpm-refused-copy cleanup: confirmed, nothing was installed"); return; }
  } else {
    console.log(`${label}: owns planned unit ${unit} for ${daemonHome}`);
    assert.equal(await nativeState(), "not-found", "fixture service name is unused");
    assert.ok(!existsSync(source) && !existsSync(override), "fixture service source is unused");
  }
  if (!refusedCopy) await install(versions[0]);
  if (scriptsBlocked) assertDirectNpmEntry(prefix);
  mkdirSync(unitDir, { recursive: true, mode: 0o700 });
  mkdirSync(override, { mode: 0o700 });
  // Scope HOME to this one unit. The user manager may also supervise unrelated services.
  const isolated = Object.entries(smokeTelemetryEnv(env)).filter(([key]) => /^(HOME|TMPDIR|XDG_(CONFIG|CACHE|DATA|STATE)_HOME|DO_NOT_TRACK|COTAL_(HOME|TELEMETRY)|npm_config_)/.test(key));
  let space: string | undefined;
  cleanupConfirmed = false;
  try {
    if (refusedCopy) {
      await install(versions[0]);
      // Open the folder before the service first starts, as pnpm can leave it. A closure without it cannot show the proof.
      stage("layout");
      const { world } = pnpmLayout();
      if (!world) { proofNotReached = true; console.log("NOT REACHED pnpm-refused-copy: the installed closure has no folder to open"); return; }
      chmodSync(world, 0o777);
    }
    fixtureText = `[Service]\n${isolated.map(([key, value]) => `Environment=${JSON.stringify(`${key}=${value}`)}`).join("\n")}\n`;
    writeFileSync(join(override, "fixture.conf"), fixtureText);
    if (refusedCopy) {
      // Before the install: the folders the install and the service will use are the scratch ones, the Cotal home of a shell without
      // COTAL_HOME is the same physical folder as the scratch machineHome, and the daemon's state, lock and socket lie under it.
      stage("home-equality");
      const shellHome = join(home, ".cotal");
      need("cotal-home-same-physical-folder", samePhysicalFolder(shellHome, machineHome));
      // What the command computes without the variable: the same state folder, lock and socket this proof uses to reach the daemon.
      const fromHome = daemonPaths(installEnv, shellHome);
      need("daemon-state-same-as-proof", fromHome.state === paths.state);
      need("daemon-lock-same-as-proof", fromHome.lock === paths.lock);
      need("daemon-socket-same-as-proof", fromHome.socket === paths.socket);
      need("daemon-state-under-cotal-home", paths.state === join(machineHome, "daemon"));
      // The refusal the card measured, asked for without installing anything: the same command in the original configuration, COTAL_HOME
      // set, as a dry run. The home check runs before the dry branch (command.ts:526 before :532) and a dry run writes nothing, so a reply
      // that is anything other than the check's own refusal stops the proof before the one real install. The reply's message is read here
      // and nowhere else, to compare it with the sentence the product builds from the two paths; one yes or no is printed.
      stage("original-configuration");
      const serviceHome = await userManagerServiceHome();
      if (serviceHome === undefined) {
        proofNotReached = true;
        console.log("NOT REACHED pnpm-refused-copy: the user manager's home cannot be resolved with certainty");
        return;
      }
      const original = await cotalReplyOnly(["daemon", "install", "--dry-run", "--json"], env);
      const refused = original.exit === 2 && original.outcome === "refused" && original.code === "CONFLICT";
      const sameSentence = refused && original.message === homeCheckMessage(machineHome, serviceHome);
      console.log(`home-check-message=${sameSentence ? "yes" : "no"}`);
      need("home-check-message", sameSentence);
      // The proof made the override folder and its one file before this step, so what a dry run could have written is the unit source and the receipt.
      need("nothing-registered-by-the-original-install", !existsSync(source) && !existsSync(`${paths.state}/service-unit.json`));
      stage("service-install");
    }
    const installed = await cotal<{ unit: string }>("install", [], true);
    if (refusedCopy) {
      stage("unit-equality");
      need("unit-name-equal", installed === undefined || installed.unit === unit);
      // The unit's effective environment, read from systemd for that one unit by its exact name: HOME and COTAL_HOME are the scratch paths.
      stage("unit-environment");
      const effective = await unitEnvironment();
      need("unit-home-is-scratch-home", effective.get("HOME") === home);
      need("unit-cotal-home-is-scratch-machine-home", effective.get("COTAL_HOME") === machineHome);
      await refusedCopyCell();
      return;
    }
    if (installed) assert.equal(installed.unit, unit);
    const ownerBefore = await status(versions[0]) as number;
    await withInstalledServiceSpace(`fx7404-${label}`, daemonHome, root, superviseOnly ? ["supervise"] : ["supervise", "spawn"], async name => {
      space = name;
      if (superviseOnly) {
        const reply = await managerViaDaemon({ paths }, { op: "manager-start", space: name });
        assert.ok("space" in reply);
        assert.equal(reply.state, "refused", "a supervise-only caller needs a classified refusal, without retries");
        assert.equal(reply.startupFailure, "permission-denied");
        assert.equal(reply.reason, "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.");
        const homeArg = /^[A-Za-z0-9_./-]+$/.test(daemonHome) ? daemonHome : JSON.stringify(daemonHome);
        assert.equal(reply.next, `ask the space owner to grant your CLI actor the spawn scope, then run \`cotal daemon setup --daemon-home ${homeArg} --space ${name}\``);
        return;
      }
      const start = async () => {
        const current = await managerViaDaemon({ paths }, { op: "manager-start", space: name });
        assert.ok("space" in current);
        assert.equal(current.state, "answering", `hosted Manager start: ${current.startupFailure ?? current.state}`);
        const invocation = recordedManagerInvocation(daemonHome, name, paths);
        assert.ok(invocation, "the daemon recorded a systemd Manager invocation");
        assert.equal(await systemctl(["is-active", invocation.unit]), "active");
        assert.ok(current.pid && current.pid > 0);
        assert.equal(await systemctl(["show", invocation.unit, "--property=MainPID", "--value"]), String(current.pid));
        return current;
      };
      const workerPids = async () => {
        const rows = await systemctl(["list-units", "--state=active", "--no-legend", "--plain", `cotal-daemon-worker-${workerTag}-*.service`]);
        const units = rows.split("\n").filter(Boolean).map(row => row.trim().split(/\s+/)[0]!);
        assert.equal(units.length, 1, `${manager} active rolling workers`);
        return Promise.all(units.map(async worker => Number(await systemctl(["show", worker, "--property=MainPID", "--value"]))));
      };
      if (scriptsBlocked) {
        const seat = await installFixtureSeat({ root, runtime: npmPackage(prefix), node: process.execPath, env, cwd: root, space: name });
        const hosted = await start();
        assert.ok(hosted.instanceId);
        try {
          const agent = await seat.spawn(hosted.instanceId);
          assert.ok(agent.pid > 0);
          assertDirectNpmEntry(prefix);
          console.log(`PASS ${label}: CLI ${versions[0]}, native service active, hosted Manager answering, agent joined`);
          await seat.stop(hosted.instanceId);
        } finally { await managerViaDaemon({ paths }, { op: "managers-stop" }); }
        return;
      }
      const before = { owner: ownerBefore, manager: (await start()).pid, workers: await workerPids() };
      console.log(`${manager} ${versions[0]} PIDs: ${JSON.stringify(before)}`);
      await install(versions[1]);
      if (manager === "pnpm") {
        // pnpm can move the CLI to a new physical global-store path; Repair rebinds the installed unit.
        const plan = (await cotal<{ digest: string; steps: { step: string; consent?: string }[] }>("repair"))!;
        assert.equal(plan.steps.find(step => step.step === "service-owner")?.consent, "takeover");
        await cotal("repair", ["--apply", plan.digest, "--yes"]);
      } else {
        await systemctl(["restart", unit]);
      }
      const after = { owner: await status(versions[1]) as number, manager: (await start()).pid, workers: await workerPids() };
      console.log(`${manager} ${versions[1]} PIDs: ${JSON.stringify(after)}`);
      assert.notEqual(before.owner, after.owner, `${manager} daemon owner was replaced`);
      assert.notEqual(before.manager, after.manager, `${manager} Manager was replaced`);
      assert.notEqual(before.workers[0], after.workers[0], `${manager} worker was replaced`);
      await managerViaDaemon({ paths }, { op: "managers-stop" });
    }, env.COTAL_HOME, scriptsBlocked ? env.COTAL_HOME : undefined);
  } catch (error) {
    const journal = await exec("/usr/bin/journalctl", ["--user", "--unit", unit, "--lines", "30", "--no-pager", "--output", "cat"], { env: systemEnv, timeout: 5000 })
      .then(result => result.stdout, () => "");
    if (!refusedCopy && journal.includes(`ENOENT: no such file or directory, lstat '${join(daemonHome, "daemon")}'`)) {
      console.error(`${unit}: the installed service tried to read its missing ${join(daemonHome, "daemon")} directory`);
    }
    const logPath = join(paths.state, "daemon.log");
    if (existsSync(logPath)) {
      const log = readFileSync(logPath, "utf8");
      for (const diagnostic of ["execution inventory link escapes its package", "unprotected execution entry", "ERR_MODULE_NOT_FOUND", "Could not launch the daemon worker", "Could not notify systemd"]) {
        if (log.includes(diagnostic)) console.error(`${manager} daemon log: ${diagnostic}`);
      }
    }
    if (space) {
      const logPath = join(daemonManagerRoot(space, machineHome), "manager.log");
      if (existsSync(logPath)) {
        const log = readFileSync(logPath, "utf8");
        const stages = [...log.matchAll(/manager startup: (requesting remote authority|activating registered instance|binding the service endpoint|reconciling predecessor goals)/g)];
        const last = stages.at(-1)?.[0];
        if (last) console.error(`${manager} Manager last startup stage: ${last}`);
        for (const diagnostic of ["AUTHORIZATION_VIOLATION", "ERR_MODULE_NOT_FOUND", "permission denied", "ECONNREFUSED", "failed-precondition", "ENOTDIR", "ENOENT", "invalid user-auth", "has no sign-in"]) {
          if (log.includes(diagnostic)) console.error(`${manager} Manager log: ${diagnostic}`);
        }
      }
    }
    throw error;
  } finally {
    if (refusedCopy) await retireOwned(space);
    else {
      if (await nativeState() !== "not-found") await systemctl(["disable", "--now", unit]);
      await systemctl(["stop", `cotal-daemon-worker-${workerTag}-*.service`]);
      if (space) {
        const tag = createHash("sha256").update(JSON.stringify([daemonHome, space])).digest("hex").slice(0, 20);
        await systemctl(["stop", `cotal-manager-${tag}-*.service`]);
      }
      rmSync(source, { force: true });
      rmSync(override, { recursive: true, force: true });
      await systemctl(["daemon-reload"]);
      assert.equal(await nativeState(), "not-found");
      if (paths.dir) rmSync(paths.dir, { recursive: true, force: true });
      cleanupConfirmed = true;
    }
  }
  if (!scriptsBlocked && !refusedCopy) console.log(superviseOnly ? `PASS ${label}: readiness refusal names the missing scope`
    : `PASS ${manager} global: systemd active, expected runtime, Manager answering, ${versions.join(" → ")}`);
}

try {
  assert.ok(!/[\n\r"\\%]/.test(scratch), "use a scratch directory with no systemd quoting characters");
  const broker = process.env.NATS_SERVER_BIN ?? (await resolveNatsServer()).path;
  const tools = join(scratch, "tools");
  mkdirSync(tools);
  // The broker fixture uses PATH, while the shipped CLI resolves its normal runtime separately.
  symlinkSync(broker, join(tools, "nats-server"));
  process.env.PATH = `${tools}:${baseEnv.PATH}`;
  const packEnv = { ...baseEnv, HOME: join(scratch, "pack-home") };
  mkdirSync(packEnv.HOME, { mode: 0o700 });
  if (proofRun) stage("pack");
  console.log("Packing both private service builds from this checkout");
  const packs = await packInstalledServiceBuilds(repo, scratch, packEnv, [...versions]);
  const registry = await installedServiceRegistry(packs);
  const currentRegistry = proofRun ? await installedServiceRegistry(packs.filter(pack => pack.manifest.version === versions[0])) : undefined;
  try {
    const failures: unknown[] = [];
    const cells: Cell[] = proofRun ? ["pnpm-refused-copy"] : process.argv.includes("--script-blocked-only") ? ["npm-scripts-blocked"] : ["npm", "pnpm", "pnpm-supervise-only", "npm-scripts-blocked"];
    for (const label of cells) {
      try {
        await runCell(label, registry.url, currentRegistry?.url);
        if (label === "npm-scripts-blocked") await scriptBlockedUpgrade(registry.url);
      }
      catch (error) {
        // The proof prints fixed labels only: an assertion, a command or an aggregate can carry values and paths.
        if (label === "pnpm-refused-copy") {
          console.error(`pnpm-refused-copy: stopped in stage ${proofStage}: ${proofErrorClass(error)}`);
          if (!proofReported) { proof.check("the proof ran to its count line", false); reportProof(); }
          else process.exitCode = 1;
        } else failures.push(error);
        if (!cleanupConfirmed) break;
      }
    }
    if (proofRun) finishProof();
    if (failures.length) throw new AggregateError(failures, "installed Linux service smoke failed");
  } finally { await registry.close(); await currentRegistry?.close(); }
} catch (error) {
  if (!proofRun) throw error;
  console.error(`pnpm-refused-copy: the proof could not be set up or finished in stage ${proofStage}: ${proofErrorClass(error)}`);
  process.exitCode = 2;
  finishProof();
} finally {
  if (cleanupConfirmed) rmSync(scratch, { recursive: true, force: true });
  else console.error(proofRun ? "pnpm-refused-copy: the proof's folder was retained" : `Native cleanup was not confirmed; fixture retained at ${scratch}`);
}
