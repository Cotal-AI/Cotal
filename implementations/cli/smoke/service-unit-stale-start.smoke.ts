/** Reproduction of released behaviour: a systemd user unit that runs through `cotal update` keeps its
 *  previous private connector set, and when systemd itself starts it again, as a login or a lingering
 *  boot does, it refuses to launch on that stale store and stays down. The cell passes when that
 *  released behaviour is observed and prints what it observed. A change to it is tracked separately.
 *  The suite installs a real unit, so it runs only with --real-systemd in a disposable account with a
 *  lingering user manager. Nothing here touches the network; the private root and the unit are
 *  removed at the end.
 *  Run: pnpm exec tsx implementations/cli/smoke/service-unit-stale-start.smoke.ts --real-systemd
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { recordMesh, removeMesh } from "@cotal-ai/workspace";
import { serviceDefinitionStore } from "../src/lib/service-definitions.js";
import { reserveStoppedServiceInstance } from "../src/lib/service-stopped-allocation.js";
import { serviceSupervisorStore } from "../src/lib/service-supervision.js";
import {
  buildAbsoluteSearchPath,
  classifyVersion,
  type CliRun,
  pickOlderVersion,
  readJsonFile,
  removeBootstrapDirs,
  retentionSetsDir,
  runInstalledCli,
  type SelectionRecord,
  setPackageVersion,
  stageInstalledPrefix,
  writeDeliberateRemovalBootstrap,
} from "./fixtures/installed-prefix.js";

if (process.platform !== "linux") skipSuite("a systemd user unit runs only under a Linux user manager");
if (!process.argv.includes("--real-systemd")) skipSuite("the cell needs a real systemd user unit: pass --real-systemd in a disposable account");

const SPACE = "svc-stale-start-space", NAME = "stale-start";
const CELL = "released: a unit that ran through cotal update and is then started by systemd refuses to launch on its previous connector set";

let passed = 0, failed = 0;
const grade = (ok: boolean, label: string, detail: string) => {
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? "✓" : "✗ FAIL:"} ${label} (${detail})`);
};

const uid = process.getuid!();
const bus = { XDG_RUNTIME_DIR: `/run/user/${uid}`, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus` };
const systemctl = (args: string[]) => spawnSync("systemctl", ["--user", "--no-ask-password", "--no-pager", ...args], { env: { ...process.env, ...bus }, encoding: "utf8", timeout: 30_000 });
const unitState = (unit: string) => (systemctl(["show", unit, "--property=ActiveState", "--value"]).stdout ?? "").trim();
function settle(unit: string, ms: number): string {
  const tick = new Int32Array(new SharedArrayBuffer(4)), deadline = Date.now() + ms;
  for (;;) {
    const state = unitState(unit);
    if (!["activating", "deactivating", "reloading"].includes(state) || Date.now() >= deadline) return state;
    Atomics.wait(tick, 0, 0, 100);
  }
}

const repo = resolve(import.meta.dirname, "../../..");
if (![join(repo, "bin", "dist", "cotal.js"), join(repo, "implementations", "cli", "dist", "index.js")].every((path) => existsSync(path))) {
  grade(false, CELL, "missing-built-cli");
  emitSentinel({ passed, failed });
  process.exit(1);
}

const current = (JSON.parse(readFileSync(join(repo, "bin", "package.json"), "utf8")) as { version: string }).version;
const old = pickOlderVersion(current);
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-stale-start-")));
chmodSync(root, 0o700);
const home = join(root, "home"), cotalHome = join(home, ".cotal"), config = join(root, "config"), work = join(root, "work"), marker = join(root, "launches");
for (const dir of [home, cotalHome, config, work, join(root, "tmp"), join(root, "npm-cache"), join(root, "data"), join(root, "state"), join(root, "cache")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const staged = stageInstalledPrefix(repo, join(root, "prefix"), old);
const env: NodeJS.ProcessEnv = {
  PATH: buildAbsoluteSearchPath(staged.prefixBin), HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: config, ...bus,
  XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"),
  TMPDIR: join(root, "tmp"), npm_config_cache: join(root, "npm-cache"), npm_config_offline: "true",
  npm_config_update_notifier: "false", COTAL_NO_UPDATE_CHECK: "1",
};
const cli = (args: string[]): CliRun => runInstalledCli(staged.cliEntry, args, work, env);
// `cotal service` resolves the space through the mesh registry; the update itself sees none.
const withSpace = <T>(run: () => T): T => {
  recordMesh({ space: SPACE, server: "nats://127.0.0.1:1", root: work, mode: "open", origin: "manual", ts: new Date().toISOString() });
  try { return run(); } finally { removeMesh(SPACE); }
};
const launches = () => existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0;
process.env.COTAL_HOME = cotalHome;
process.env.XDG_CONFIG_HOME = config;

let id = "", unit = "";
try {
  writeDeliberateRemovalBootstrap(config, old);
  const seeded = cli(["ext", "seed"]);
  removeBootstrapDirs(config);
  if (seeded.status !== 0) throw new Error(`operator seed exited ${seeded.status}`);
  const definitions = serviceDefinitionStore(SPACE);
  definitions.commit(NAME, undefined, {
    schemaVersion: 1, space: SPACE, root: work,
    launch: { type: "process", executable: process.execPath, args: ["-e", `require("fs").appendFileSync(${JSON.stringify(marker)}, "launch\\n"); setInterval(() => {}, 1000)`], cwd: work },
    readiness: { type: "process", timeoutMs: 5000 },
  });
  id = reserveStoppedServiceInstance(definitions.read(NAME)!).name;
  const installed = withSpace(() => cli(["service", "install", NAME, "--space", SPACE, "--instance", id, "--json"]));
  if (installed.status !== 0) throw new Error(`install exited ${installed.status}`);
  const receipt = serviceSupervisorStore(SPACE).read(id)!.record.value;
  unit = receipt.unit;
  const started = withSpace(() => cli(["service", "start", NAME, "--space", SPACE, "--instance", id, "--json"]));
  if (started.status !== 0 || launches() !== 1) throw new Error(`first start exited ${started.status} with ${launches()} launches`);

  setPackageVersion(join(staged.installedDir, "package.json"), current);
  setPackageVersion(join(staged.cliPkgDir, "package.json"), current);
  const update = cli(["update"]);
  if (update.status !== 0) throw new Error(`update while the unit ran exited ${update.status}`);
  // Outside Cotal, as a logout, a crash or a reboot ends it.
  systemctl(["stop", unit]);
  settle(unit, 60_000);
  // Started by systemd itself, as a login or a lingering boot starts it.
  systemctl(["start", unit]);
  const state = settle(unit, 15 * 60_000);
  const generation = serviceSupervisorStore(SPACE).read(id)?.record.value.seededGeneration;
  const set = readJsonFile<SelectionRecord>(join(retentionSetsDir(join(receipt.privateHome, "config"), staged.cliEntry), "current.json"))?.version;
  grade(state !== "active" && generation === old && set === old && launches() === 1, CELL,
    `update-exit=0, active-state=${state || "unknown"}, receipt=${classifyVersion(generation, old, current)}, home-set=${classifyVersion(set, old, current)}, launches=${launches()}`);
} catch (error) {
  grade(false, CELL, `setup: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (unit) systemctl(["stop", unit]);
  if (id) {
    const removed = withSpace(() => cli(["service", "uninstall", NAME, "--space", SPACE, "--instance", id, "--yes"]));
    if (removed.status !== 0) grade(false, "cleanup: the unit this suite installed is uninstalled", `exit=${removed.status ?? "null"}`);
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}

console.log(`\nservice-unit-stale-start.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exitCode = failed > 0 ? 1 : 0;
