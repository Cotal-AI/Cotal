/**
 * `service install` refuses a PATH it cannot pin before it allocates anything.
 *
 * The unit environment records the invoking PATH, and an empty or relative entry is refused. The
 * refusal must reach the person as itself, with no stopped instance left behind, on the first
 * attempt and on a repeated one.
 *
 * The built CLI runs from a private root with a systemctl stand-in first on its PATH. The stand-in
 * answers `--user show-environment` with a configuration folder inside that root and refuses every
 * other call, so no real user manager or user folder is reachable. Each cell first proves that
 * answer through the child's own PATH and working directory, and is NOT REACHED otherwise. Output
 * is fixed labels, closed outcome and code words, and counts.
 *
 * Run: pnpm smoke:service-install-refusal
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite, emitSentinel, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { serviceInstances } from "../../implementations/cli/src/lib/service-instances.js";

if (process.platform !== "linux") skipSuite("service install refusal: the native unit path is Linux only");

const repo = fileURLToPath(new URL("../../", import.meta.url));
const entry = join(repo, "bin", "dist", "cotal.js");
const root = realpathSync(mkdtempSync(join(tmpdir(), "svc-install-refusal-")));
const home = join(root, "home"), standIn = join(root, "standin"), managerConfig = join(root, "manager-config");
const callLog = join(root, "systemctl.calls");
const SPACE = "installrefusal", NAME = "pinned";

const OUTCOMES = ["ok", "no-op", "refused", "failed", "partial", "unknown"];
const CODES = ["USAGE_INVALID", "SCHEMA_INVALID", "PERMISSION_DENIED", "AUTH_REQUIRED", "TARGET_UNAVAILABLE", "TARGET_NOT_FOUND", "TARGET_AMBIGUOUS",
  "DEPENDENCY_UNAVAILABLE", "UNSUPPORTED", "CONFLICT", "LIFECYCLE_BLOCKED", "OPERATION_UNKNOWN", "OPERATION_FAILED", "OPERATION_PARTIAL"];
const fixed = (value: unknown, allowed: readonly string[]) => typeof value === "string" && allowed.includes(value) ? value : "other";

const env: NodeJS.ProcessEnv = smokeTelemetryEnv({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["INVOCATION_ID", "DBUS_SESSION_BUS_ADDRESS", "NODE_OPTIONS"].includes(key))),
  HOME: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(root, "xdg"), XDG_CACHE_HOME: join(root, "cache"),
  XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: join(root, "run"), TMPDIR: join(root, "tmp"),
  COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1",
  // The stand-in first, then one empty entry, which names the working directory, then absolute entries.
  PATH: `${standIn}::${dirname(process.execPath)}:/usr/bin:/bin`,
});

const { check, passed, failed } = createSuite();
let unreached = 0;
const cell = (label: string, ok: boolean, facts: Record<string, string | number>): void => {
  console.log(`    ${label}: ${Object.entries(facts).map(([key, value]) => `${key}=${value}`).join(" ")}`);
  check(label, ok);
};
const notReached = (label: string, reason: string): void => {
  console.log(`  NOT REACHED ${label}: ${reason}`);
  unreached++;
};

function cotal(args: string[]): { status: number | null; doc: { outcome?: unknown; error?: { code?: unknown; message?: unknown }; result?: unknown } | undefined } {
  const run = spawnSync(process.execPath, [entry, ...args], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
  try { return { status: run.status, doc: JSON.parse(run.stdout || "") }; } catch { return { status: run.status, doc: undefined }; }
}

/** The answer the CLI's own unit-directory read will get: the stand-in's, inside this root. */
function standInAnswers(): boolean {
  const answer = spawnSync("systemctl", ["--user", "show-environment"], { cwd: root, env, encoding: "utf8", timeout: 10_000 });
  if (answer.status !== 0 || typeof answer.stdout !== "string") return false;
  const lines = answer.stdout.split("\n").filter(Boolean);
  const config = lines.find(line => line.startsWith("XDG_CONFIG_HOME="))?.slice("XDG_CONFIG_HOME=".length);
  return config === managerConfig && realpathSync(config).startsWith(`${root}/`);
}

/** The definition's instance records, read from the private store the CLI writes. */
function instanceCount(): number | "unreadable" {
  try { return serviceInstances(SPACE, NAME).length; } catch { return "unreadable"; }
}

/** systemctl calls other than the directory read, from the call log's line `from` on. */
function unitEffects(from: number): number {
  if (!existsSync(callLog)) return 0;
  return readFileSync(callLog, "utf8").split("\n").filter(Boolean).slice(from).filter(line => line !== "--user show-environment").length;
}

function loggedCalls(): number {
  return existsSync(callLog) ? readFileSync(callLog, "utf8").split("\n").filter(Boolean).length : 0;
}

function unitFiles(): number {
  const directory = join(managerConfig, "systemd", "user");
  return existsSync(directory) ? readdirSync(directory).length : 0;
}

function installCell(label: string): void {
  if (!standInAnswers()) return notReached(label, "the stand-in user manager did not answer inside the private root; no install was run");
  const before = loggedCalls();
  const result = cotal(["service", "install", NAME, "--space", SPACE, "--json"]);
  const effects = unitEffects(before);
  const outcome = result.doc ? fixed(result.doc.outcome, OUTCOMES) : "no-json";
  const code = result.doc?.error?.code === undefined ? "none" : fixed(result.doc.error.code, CODES);
  const message = result.doc?.error?.message;
  const pathMessage = typeof message === "string" && message.includes("relative or empty entries were not inherited") ? "yes" : "no";
  const instances = instanceCount(), files = unitFiles();
  cell(label, outcome === "refused" && code === "USAGE_INVALID" && pathMessage === "yes" && instances === 0 && effects === 0 && files === 0,
    { outcome, code, pathMessage, instances, unitEffects: effects, unitFiles: files });
}

try {
  // The suite reads its own instance records through the CLI's stores.
  process.env.COTAL_HOME = env.COTAL_HOME;
  for (const dir of [home, join(home, ".cotal"), standIn, managerConfig, join(root, "xdg"), join(root, "run"), join(root, "tmp")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(standIn, "systemctl"), [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${callLog}'`,
    'if [ "$*" = "--user show-environment" ]; then',
    `  printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\n' '${home}' '${managerConfig}'`,
    "  exit 0",
    "fi",
    "exit 1",
    "",
  ].join("\n"));
  chmodSync(join(standIn, "systemctl"), 0o700);
  const script = join(root, "service.sh");
  writeFileSync(script, "#!/bin/sh\nexec sleep 1\n");
  chmodSync(script, 0o700);

  if (!existsSync(entry) || root.includes("'")) {
    // The stand-in is a shell script that names paths in single quotes.
    notReached("first install with an empty PATH entry", "the built CLI entry is missing or the private root cannot be quoted");
    notReached("second install with an empty PATH entry", "the built CLI entry is missing or the private root cannot be quoted");
  } else if (fixed(cotal(["space", "create", SPACE, "--root", root, "--json"]).doc?.outcome, OUTCOMES) !== "ok"
    || fixed(cotal(["service", "add", NAME, "--space", SPACE, "--exec", script, "--cwd", root, "--json"]).doc?.outcome, OUTCOMES) !== "ok") {
    notReached("first install with an empty PATH entry", "the space or its service definition could not be prepared");
    notReached("second install with an empty PATH entry", "the space or its service definition could not be prepared");
  } else {
    installCell("first install with an empty PATH entry refuses as itself and allocates nothing");
    installCell("second install with an empty PATH entry refuses the same way and still allocates nothing");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (unreached) console.log(`service install refusal: ${unreached} cell(s) not reached`);
emitSentinel({ passed: passed(), failed: failed() });
if (failed() || unreached) process.exitCode = 1;
