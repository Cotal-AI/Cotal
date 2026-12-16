/**
 * The daemon's automatic update tick keeps doing its housekeeping when update-settings.json cannot be read, and
 * an unknown choice grants no registry check and no install.
 *
 * Each arm starts a real `cotal daemon serve` in private homes with a separate daemon home. After it is ready the
 * arm plants a damaged update-attempt.json; the tick repairs that record (keeping its bytes in a backup) only when it
 * reaches the step after the settings read, so a backup appearing is the witness that the rest of the tick ran. It
 * needs no product change. The arm then counts registry checks (calls to a stub npm) and install starts (calls to a
 * stub systemctl other than the environment read, or an update hand-off receipt), and checks the settings file in
 * place. For a choice that is unknown, the arm then writes a valid record with both choices off, plants another
 * damaged attempt, and requires the tick to repair it: operation resumes once a valid choice returns.
 *
 * Arms: no file (documented defaults), a valid v1 record with auto false and notify true, text that is not JSON, a v1
 * record whose auto is not a boolean (notify false), a v1 record with auto true and notify not a boolean, a v2 record,
 * a file this user cannot read, and a complete v1 record that marks both choices unknown (both written false). A record
 * that parses as v1 has each valid boolean honored on its own; anything else grants nothing. Only a known enabled auto
 * or notify permits a registry check, so auto true beside a wrong-typed notify may check and two unknowns may not.
 *
 * Limit: a released daemon's settings write (0.186 and later) drops the unknown marks, after which the file reads as a
 * plain saved false. That false is not graded as the person's choice, and never as permission.
 *
 * Not covered here: install eligibility (a separate daemon home is never eligible to install, so no arm can show an
 * install permitted), the macOS and Windows hand-off runners, and the update notice (it needs a terminal), so "no
 * notice" for an unknown notify is not graded here. Output is
 * fixed labels, closed words and counts; no message text is printed or graded.
 *
 * Not gated yet. Run: pnpm exec tsx bin/smoke/daemon-damaged-update-settings.smoke.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createSuite, emitSentinel, killAndAwaitExit, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") skipSuite("damaged update settings: the daemon tick is exercised on Linux only");

const repo = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(repo, "bin", "dist", "cotal.js");
const root = realpathSync(mkdtempSync(join(tmpdir(), "damaged-update-settings-")));
// The tick runs every 30 seconds from the start of the update controller; two ticks with a margin.
const TWO_TICKS_MS = 70_000;
const DAMAGED_ATTEMPT = "{unreadable";
// A loaded test machine (load 30) can take well past 30 s to bring a daemon up in fresh homes.
const READY_MS = 180_000;

const { check, passed, failed } = createSuite();
let unreached = 0;
const notReached = (label: string, reason: string): void => {
  console.log(`  NOT REACHED ${label}: ${reason}`);
  unreached++;
};

/** What the arm's record lets the tick do: `allowed` permits a registry check, `unknown` requires resumption. */
type Arm = { name: string; contents: string | undefined; unreadable?: true; registry: "allowed" | "none"; unknown: boolean };
const arms: Arm[] = [
  { name: "missing", contents: undefined, registry: "allowed", unknown: false },
  { name: "auto-off-notify-on", contents: '{"v":1,"auto":false,"notify":true}', registry: "allowed", unknown: false },
  { name: "not-json", contents: "{broken", registry: "none", unknown: true },
  { name: "auto-wrong-type", contents: '{"v":1,"auto":"on","notify":false}', registry: "none", unknown: true },
  { name: "auto-on-notify-wrong", contents: '{"v":1,"auto":true,"notify":"x"}', registry: "allowed", unknown: true },
  { name: "future-version", contents: '{"v":2,"auto":true,"notify":true}', registry: "none", unknown: true },
  { name: "unreadable", contents: '{"v":1,"auto":true,"notify":true}', unreadable: true, registry: "none", unknown: true },
  { name: "both-marked", contents: '{"v":1,"auto":false,"notify":false,"unknown":["auto","notify"]}', registry: "none", unknown: false },
];

/** Each arm's folder is a two-character index, so the arm name never lengthens the daemon's socket path. */
const armFolder = (arm: Arm) => `a${arms.indexOf(arm)}`;
/** Startup refusals the suite names; anything else on the serve's stderr is `other`. Only the label is printed. */
const REFUSALS = ["NO_RUNTIME_DIR", "LOCK_HELD", "UNSUPPORTED_PLATFORM"] as const;
const refusalOf = (stderr: string) => REFUSALS.find(code => stderr.includes(code)) ?? (stderr.trim() ? "other" : "none");

function homes(arm: Arm) {
  const base = join(root, armFolder(arm)), home = join(base, "home"), cotalHome = join(base, "cotal"), daemonHome = join(base, "daemon");
  const tools = join(base, "tools"), runtime = join(base, "run");
  for (const dir of [home, cotalHome, daemonHome, tools, runtime, join(base, "xdg"), join(base, "cache"), join(base, "data"), join(base, "state"), join(base, "tmp")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const toolLog = join(base, "tools.log");
  for (const tool of ["npm", "systemctl", "loginctl"]) {
    writeFileSync(join(tools, tool), `#!/bin/sh\nprintf '%s %s\\n' '${tool}' "$*" >> '${toolLog}'\nexit 1\n`);
    chmodSync(join(tools, tool), 0o700);
  }
  const env: NodeJS.ProcessEnv = smokeTelemetryEnv({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !key.startsWith("npm_config_") && !["INVOCATION_ID", "DBUS_SESSION_BUS_ADDRESS", "NODE_OPTIONS"].includes(key))),
    HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: join(base, "xdg"), XDG_CACHE_HOME: join(base, "cache"), XDG_DATA_HOME: join(base, "data"),
    XDG_STATE_HOME: join(base, "state"), XDG_RUNTIME_DIR: runtime, TMPDIR: join(base, "tmp"), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1",
    PATH: `${tools}:${dirname(process.execPath)}:/usr/bin:/bin`,
  });
  return { base, cotalHome, daemonHome, toolLog, env, settings: join(cotalHome, "update-settings.json"), attempt: join(cotalHome, "update-attempt.json") };
}

/** The settings file as it stands: its bytes where they can be read, else its identity, so an unreadable file is checked too. */
function fingerprint(path: string): string {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return "absent";
  let bytes = "";
  try { bytes = readFileSync(path, "latin1"); } catch { bytes = "<unreadable>"; }
  return `${info.ino}:${info.size}:${info.mode}:${info.mtimeMs}:${bytes}`;
}

const attemptBackups = (cotalHome: string) => readdirSync(cotalHome).filter(name => name.startsWith("update-attempt.json.corrupt.")).length;
const toolCalls = (log: string, prefix: string) => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(line => line.startsWith(prefix)) : [];
const installStarts = (h: ReturnType<typeof homes>) => toolCalls(h.toolLog, "systemctl ").filter(line => line !== "systemctl --user show-environment").length
  + (existsSync(join(h.cotalHome, "update-linux.json")) ? 1 : 0);

/** Plant a damaged attempt record and wait until the tick repairs it into a backup, or the wait ends. */
async function repairedWithin(h: ReturnType<typeof homes>, ms: number): Promise<boolean> {
  const before = attemptBackups(h.cotalHome);
  writeFileSync(h.attempt, DAMAGED_ATTEMPT, { mode: 0o600 });
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (attemptBackups(h.cotalHome) > before) return true;
    await delay(500);
  }
  return false;
}

async function runArm(arm: Arm): Promise<void> {
  const label = `${arm.name}: the tick keeps its housekeeping and grants only what the record allows`;
  if (arm.unreadable && process.getuid?.() === 0) return notReached(label, "a file mode cannot hide the file from root");
  const h = homes(arm);
  if (arm.contents !== undefined) writeFileSync(h.settings, arm.contents, { mode: arm.unreadable ? 0o000 : 0o600 });
  if (arm.unreadable) chmodSync(h.settings, 0o000);
  const initial = fingerprint(h.settings);
  let ready = false;
  const started = Date.now();
  const daemon: ChildProcess = spawn(process.execPath, [cli, "daemon", "serve", "--daemon-home", h.daemonHome], { cwd: h.base, env: h.env, stdio: ["ignore", "pipe", "pipe"] });
  daemon.stdout!.on("data", chunk => { if (String(chunk).includes("daemon ready at")) ready = true; });
  let stderr = "";
  daemon.stderr!.on("data", chunk => { if (stderr.length < 65_536) stderr += String(chunk); });
  try {
    while (!ready && daemon.exitCode === null && daemon.signalCode === null && Date.now() - started < READY_MS) await delay(100);
    console.log(`    ${arm.name}: readyWithin=${ready ? Math.ceil((Date.now() - started) / 5000) * 5 : "none"}`);
    if (!ready) {
      const exit = daemon.exitCode !== null ? String(daemon.exitCode) : daemon.signalCode !== null ? "signal" : "running";
      console.log(`    ${arm.name}: exit=${exit} refusal=${refusalOf(stderr)}`);
      return notReached(label, "the daemon did not report ready in its private homes");
    }
    const recovered = await repairedWithin(h, TWO_TICKS_MS);
    const keptDuringTicks = fingerprint(h.settings) === initial;
    const registry = toolCalls(h.toolLog, "npm ").length, installs = installStarts(h);
    let resumed: "yes" | "no" | "n/a" = "n/a";
    if (arm.unknown) {
      if (arm.unreadable) chmodSync(h.settings, 0o600);
      writeFileSync(h.settings, '{"v":1,"auto":false,"notify":false}', { mode: 0o600 });
      resumed = await repairedWithin(h, TWO_TICKS_MS) ? "yes" : "no";
    }
    const alive = daemon.exitCode === null && daemon.signalCode === null ? "yes" : "no";
    const registryAfterResume = toolCalls(h.toolLog, "npm ").length;
    console.log(`    ${arm.name}: housekeepingRan=${recovered ? "yes" : "no"} settingsKept=${keptDuringTicks ? "yes" : "no"} registryChecks=${registry}`
      + ` installStarts=${installs} resumed=${resumed} registryChecksAfterResume=${registryAfterResume - registry} daemonAlive=${alive}`);
    const registryOk = arm.registry === "none" ? registry === 0 : registry >= 1;
    check(label, recovered && keptDuringTicks && registryOk && installs === 0 && resumed !== "no" && registryAfterResume === registry && alive === "yes");
  } finally {
    await killAndAwaitExit(daemon);
    if (arm.unreadable && existsSync(h.settings)) chmodSync(h.settings, 0o600);
  }
}

try {
  if (!existsSync(cli) || root.includes("'")) for (const arm of arms) notReached(`${arm.name}: the tick keeps its housekeeping and grants only what the record allows`, "the built CLI entry is missing or the private root cannot be quoted");
  else for (const arm of arms) await runArm(arm);
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (unreached) console.log(`damaged update settings: ${unreached} cell(s) not reached`);
emitSentinel({ passed: passed(), failed: failed() });
if (failed() || unreached) process.exitCode = 1;
