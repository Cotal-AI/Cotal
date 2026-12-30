/** On a real systemd: a service whose program is gone comes back after a self-update too, and a repair that an earlier Cotal left unfinished is
 *  finished once the service that runs is the one it published. In every other case the record stays as it is. */
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { emitSentinel, killAndAwaitExit, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { recordedSystemdArgv } from "../daemon/install-identity.js";
import { serviceRepairFile, sourceDigest, type ServiceRepairIntent } from "../daemon/service-repair.js";
import type { UnitReceipt } from "../daemon/install.js";
import { installedServiceRegistry, packInstalledServiceBuilds } from "./fixtures/installed-service-packages.js";

assert.equal(process.platform, "linux", "this suite requires a Linux systemd user manager");
assert.ok(process.argv.includes("--real-systemd"), "pass --real-systemd in a disposable account with a systemd user manager");
const state = join(homedir(), ".cotal", "daemon");
assert.ok(!existsSync(join(homedir(), ".cotal")), "run it in an account that has no Cotal yet");

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const root = realpathSync(mkdtempSync(join(homedir(), "repair-version-")));
const prefix = join(root, "prefix"), cli = join(prefix, "bin", "cotal"), installed = join(prefix, "lib", "node_modules", "cotal-ai");
for (const folder of [join(prefix, "bin"), join(root, "pack-home")]) mkdirSync(folder, { recursive: true });
const [major, minor, patch] = (JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string }).version.split(".");
const [first, second] = [9101, 9102].map(more => `${major}.${minor}.${Number(patch) + more}`) as [string, string];
const kept = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COTAL_") && !name.startsWith("npm_")));
const env: NodeJS.ProcessEnv = smokeTelemetryEnv({ ...kept, PATH: [join(prefix, "bin"), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), npm_config_prefix: prefix, npm_config_audit: "false", npm_config_fund: "false" });

let passed = 0, failed = 0;
const check = (name: string, ok: boolean, seen?: unknown): void => {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || seen === undefined ? "" : `: ${JSON.stringify(seen).slice(0, 600)}`}`);
};
async function cotal(...args: string[]): Promise<{ code: unknown; out: string; doc: { result?: { version?: string; pid?: number }; error?: { message?: string } } }> {
  const run = await exec(cli, args, { cwd: root, env, timeout: 400_000, maxBuffer: 8 * 1024 * 1024 }).then(done => ({ code: 0 as unknown, ...done }), error => ({ code: error.code as unknown, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") }));
  let doc = {};
  try { doc = JSON.parse(run.stdout); } catch {}
  return { code: run.code, out: run.stdout + run.stderr, doc };
}
const status = () => cotal("daemon", "status", "--json");
const systemctl = async (...args: string[]) => (await exec("systemctl", ["--user", ...args], { timeout: 100_000 })).stdout.trim();
async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
  for (const end = Date.now() + 180_000; !await ready();) {
    if (Date.now() >= end) assert.fail(`gave up on: ${what}\n${(await status()).out}`);
    await delay(1000);
  }
}
const record = serviceRepairFile(state);
const receipt = () => JSON.parse(readFileSync(join(state, "service-unit.json"), "utf8")) as UnitReceipt;

/** What a repair leaves when it published its service and never saw it confirmed. Before, the service started with a Node that is gone. */
function leave(change: Partial<ServiceRepairIntent> = {}): string {
  const now = receipt(), nextSource = readFileSync(now.unitPath, "utf8"), argv = recordedSystemdArgv(nextSource);
  const previousSource = nextSource.replace(argv[0]!, join(root, "a-node-that-is-gone"));
  const intent: ServiceRepairIntent = { v: 1, receipt: { ...now, unitSha256: sourceDigest(previousSource) }, previousSource, nextSource, enabled: true, argv, version: first, hostedSpaces: [], phase: "published", ...change };
  writeFileSync(record, `${JSON.stringify(intent)}\n`, { mode: 0o600 });
  return readFileSync(record, "utf8");
}
async function refused(name: string, left: string, wanted: string): Promise<void> {
  const answer = await status();
  check(`${name}: the repair is refused`, answer.code === 2 && !!answer.doc.error?.message?.includes(wanted), [answer.code, answer.doc.error?.message]);
  check(`${name}: its record stays as it is`, existsSync(record) && readFileSync(record, "utf8") === left);
}

let served: { url: string; close(): Promise<void> } | undefined, stray: ChildProcess | undefined;
try {
  const packs = await packInstalledServiceBuilds(repo, root, { ...env, PATH: process.env.PATH, HOME: join(root, "pack-home") }, [first, second]);
  served = await installedServiceRegistry(packs);
  env.npm_config_registry = served.url;
  await exec("npm", ["install", "--global", `cotal-ai@${first}`], { cwd: root, env, timeout: 300_000 });
  const setUp = await cotal("daemon", "install", "--json");
  assert.equal(setUp.code, 0, setUp.out);
  await until("the service of the first version", async () => (await status()).doc.result?.version === first);
  const updated = await cotal("update", "--self");
  assert.equal(updated.code, 0, updated.out);
  await until("the service of the second version", async () => (await status()).doc.result?.version === second);
  check("after a self-update the package folder still names the version before", JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version === first);

  // As a version before 0.198.0 set it up: the service starts with a Node of the person's, and that one goes.
  const { unit, unitPath } = receipt(), source = readFileSync(unitPath, "utf8"), own = recordedSystemdArgv(source)[0]!, node = join(root, "their-node");
  assert.equal(dirname(own), join(state, "service-node"), "the service starts with its own Node");
  copyFileSync(process.execPath, node);
  const older = source.replace(`"${own}"`, `"${node}"`);
  await systemctl("stop", unit);
  writeFileSync(unitPath, older);
  writeFileSync(join(state, "service-unit.json"), `${JSON.stringify({ ...receipt(), unitSha256: sourceDigest(older) })}\n`, { mode: 0o600 });
  await systemctl("daemon-reload");
  await systemctl("start", unit);
  await until("the service with the person's Node", async () => (await status()).doc.result?.version === second);
  assert.equal(recordedSystemdArgv(readFileSync(unitPath, "utf8"))[0], node, "the service still starts with the person's Node");
  await systemctl("stop", unit);
  rmSync(node);
  const repaired = await status();
  check("the service whose program was gone runs again, with the updated version", repaired.code === 0 && repaired.doc.result?.version === second, [repaired.code, repaired.doc]);
  check("and its repair is finished", !existsSync(record));
  check("and from then on it starts with its own Node", recordedSystemdArgv(readFileSync(unitPath, "utf8"))[0] === own);

  for (const [name, version] of [["the version of the package folder", first], ["a version that is not here now", "0.1.0"], ["the version that runs", second]] as const) {
    const before = (await status()).doc.result?.pid;
    leave({ version });
    const answer = await status();
    check(`a repair left with ${name} is finished`, answer.code === 0 && !existsSync(record), [answer.code, answer.doc]);
    check(`a repair left with ${name}: the service went on`, before !== undefined && answer.doc.result?.pid === before, [before, answer.doc.result?.pid]);
  }

  const argv = recordedSystemdArgv(readFileSync(unitPath, "utf8"));
  await refused("another installation's command", leave({ argv: argv.map(part => part.replace(prefix, `${prefix}-two`)) }), "must finish from its recorded Cotal installation");

  const left = leave(), unchanged = readFileSync(unitPath, "utf8");
  writeFileSync(unitPath, `${unchanged}# changed by hand\n`);
  await refused("a unit file that somebody changed", left, "source changed outside repair");
  writeFileSync(unitPath, unchanged);
  await systemctl("daemon-reload");

  const running = Number(await systemctl("show", unit, "--property=MainPID", "--value"));
  const silent = leave();
  process.kill(running, "SIGSTOP");
  try { await refused("a service that doesn't answer", silent, "the recorded daemon program is missing"); }
  finally { process.kill(running, "SIGCONT"); }
  rmSync(record);
  await until("the service answers again", async () => (await status()).code === 0);

  await systemctl("stop", unit);
  stray = spawn(cli, ["daemon", "serve"], { cwd: root, env, stdio: "ignore" });
  await until("a service that systemd didn't start", async () => (await status()).code === 0);
  await refused("a service that systemd didn't start", leave(), "not the recorded native job");
  await killAndAwaitExit(stray, "SIGTERM");
  stray = undefined;

  const resumed = await status();
  check("the same record with the service stopped: the repair goes on and starts it", resumed.code === 0 && resumed.doc.result?.version === second && !existsSync(record), [resumed.code, resumed.doc]);
  await exec("npm", ["install", "--global", `cotal-ai@${first}`], { cwd: root, env, timeout: 300_000 });
  leave();
  const other = await status();
  check("a service that still runs another version than the one installed now: the repair is finished", other.code === 0 && !existsSync(record), [other.code, other.doc]);
  await until("the service changes to the installed version by itself", async () => (await status()).doc.result?.version === first);

  for (const args of [["stop", "--yes"], ["start"], ["uninstall", "--yes"]]) {
    const done = await cotal("daemon", ...args);
    if (args[0] === "start") await until("the service after its start", async () => (await status()).code === 0);
    check(`cotal daemon ${args[0]} works afterwards`, done.code === 0, done.out);
  }
} finally {
  if (stray) await killAndAwaitExit(stray, "SIGTERM");
  if (existsSync(join(state, "service-unit.json"))) {
    // A unit file that stays refuses every later installation in this account.
    const { unit, unitPath } = receipt(), removed = await cotal("daemon", "uninstall", "--yes");
    if (removed.code !== 0) {
      console.log(`the service is still set up, remove ${unitPath} before the next run: ${removed.out}`);
      await systemctl("disable", "--now", unit).catch(() => "");
    }
  }
  await served?.close();
  rmSync(root, { recursive: true, force: true });
}
emitSentinel({ passed, failed });
if (failed) process.exit(1);
