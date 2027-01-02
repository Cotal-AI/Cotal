/** CI acceptance for copied-install generation changes and guarded manual update admission. */
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { skipSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { releaseWatcherActivation, waitForLegacySeats } from "../daemon/update-watcher-admission.js";

const args = process.argv.slice(2);
const overlap = args.find(arg => arg.startsWith("--update-service-overlap-"));
const stagedOwnerCase = args.find(arg => arg.startsWith("--staged-owner="))?.slice("--staged-owner=".length);
const stagedOwner = args.includes("--staged-owner-repros") || stagedOwnerCase !== undefined;
if (overlap) console.log(`${overlap}: two synthetic versions from this workspace; no released binaries`);
const connectorsOnly = args.includes("--retained-app-connectors-only");
if (process.platform !== "linux" && !(process.platform === "darwin" && connectorsOnly)) skipSuite("daemon-generation-live: Linux only outside the retained app connector cell");
const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// All copies stay under this suite's private TMPDIR. The invoking lane owns cleanup once no
// process can enter them. Never merge artifact assembly into an existing install.
const root = realpathSync(mkdtempSync(join(tmpdir(), "daemon-generation-ci-")));
const fixture = join(root, "packages");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
if (overlap || stagedOwner) Object.assign(env, smokeTelemetryOff);
if (stagedOwner) Object.assign(env, { npm_config_offline: "true", npm_config_registry: "http://127.0.0.1:1" });
async function run(args: string[], childEnv = env, cpuQuota?: string): Promise<void> {
  const child = cpuQuota
    ? spawn("systemd-run", ["--user", "--scope", "--quiet", "-p", `CPUQuota=${cpuQuota}`, process.execPath, ...args], { cwd: repo, env: childEnv, stdio: "inherit" })
    : spawn(process.execPath, args, { cwd: repo, env: childEnv, stdio: "inherit" });
  const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  if (code !== 0) throw new Error(`generation acceptance subprocess exited ${code}`);
}
/** Use the production launch decision, retention worker and bootstrap to resolve a copied app's connectors. */
async function checkRetainedAppConnectors(): Promise<void> {
  const home = join(root, "connector-home");
  const config = join(root, "connector-config");
  mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
  const workspace = pathToFileURL(join(repo, "packages/workspace/dist/index.js")).href;
  const observe = `const { connectorConfigDir } = await import(${JSON.stringify(workspace)}); console.log(connectorConfigDir());\n`;
  const install = (name: string, version: string): { runtime: string; entry: string; selection: string } => {
    const runtime = join(root, name);
    mkdirSync(join(runtime, "dist"), { recursive: true, mode: 0o700 });
    writeFileSync(join(runtime, "package.json"), JSON.stringify({ name: "cotal-ai", type: "module", version, bin: { cotal: "./dist/cotal.js" } }));
    const entry = join(runtime, "dist", "cotal.js");
    copyFileSync(join(repo, "bin/dist/cotal.js"), entry);
    writeFileSync(join(runtime, "dist", "cotal-program.js"), observe);
    const key = createHash("sha256").update(entry).digest("hex");
    const set = join(config, "cotal", "installs", key, "sets", version);
    const selection = join(set, "cotal");
    mkdirSync(join(selection, "extensions"), { recursive: true, mode: 0o700 });
    writeFileSync(join(selection, "extensions", "extensions.json"), '{"extensions":[]}');
    writeFileSync(join(set, "selection.json"), JSON.stringify({ v: 1, entry, version, root: selection }), { mode: 0o600 });
    return { runtime, entry, selection };
  };
  const old = install("connector-cli", "0.192.0");
  const app = install("connector-app", "0.195.0");
  writeFileSync(join(app.runtime, "desktop-runtime.json"), "{}");
  // Match a packaged app's Node permissions regardless of the CI runner's tool-cache mode.
  const appNode = join(root, "app-node");
  copyFileSync(process.execPath, appNode);
  chmodSync(appNode, 0o700);
  mkdirSync(join(config, "cotal", "extensions"), { mode: 0o700 });
  const invoke = (node: string, entry: string) => {
    const child = spawnSync(node, [entry], { env: { ...env, XDG_CONFIG_HOME: config }, encoding: "utf8", timeout: 15_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.trim();
  };
  assert.equal(invoke(process.execPath, old.entry), old.selection);
  assert.equal(invoke(process.execPath, app.entry), app.selection);
  const { retainedManagerRuntime } = await import("../daemon/manager-runtime-node.js");
  const launch = await retainedManagerRuntime(app.runtime, app.entry, app.entry, process.platform === "darwin", true, async (source, logicalEntry) => {
    const worker = pathToFileURL(join(repo, "bin/dist/daemon/manager-runtime-worker.js")).href;
    const child = spawnSync(appNode, ["--input-type=module", "-e", `
      import { once } from "node:events";
      import { Worker } from "node:worker_threads";
      const [url, data] = process.argv.slice(1);
      const [path] = await once(new Worker(new URL(url), { execArgv: [], workerData: JSON.parse(data) }), "message");
      console.log(path);
    `, worker, JSON.stringify({ home, source, logicalEntry })], { encoding: "utf8", timeout: 30_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.trim();
  });
  assert.ok(launch);
  assert.equal(invoke(launch.node, launch.entry), app.selection, "the retained hosted Manager uses the app's selected connector set");
  console.log("daemon-generation-live: copied app Manager uses the app's own connector set");
  if (process.platform !== "darwin") return;
  // Homebrew's Node.js needs the files around it, so a copy of it doesn't start. A Manager on it runs on Homebrew's fixed path.
  const brew = join(root, "brew"), keg = join(brew, "Cellar", "node", "24.0.0", "bin"), fixed = join(brew, "opt", "node", "bin", "node");
  mkdirSync(keg, { recursive: true }); mkdirSync(join(brew, "opt"));
  copyFileSync(process.execPath, join(keg, "node")); chmodSync(join(keg, "node"), 0o755);
  symlinkSync(join("..", "Cellar", "node", "24.0.0"), join(brew, "opt", "node"));
  const { programCopies } = await import("../daemon/manager-program.js");
  const retain = programCopies(home, pathToFileURL(join(repo, "bin/dist/daemon/manager-runtime-worker.js")));
  const node = process.execPath;
  const kept = async (program: string) => {
    process.execPath = program;
    try { return (await retainedManagerRuntime(old.runtime, old.entry, old.entry, true, false, retain))!; } finally { process.execPath = node; }
  };
  const brewed = await kept(join(keg, "node"));
  assert.equal(brewed.node, fixed);
  assert.equal(existsSync(join(dirname(brewed.entry), "cotal-node")), false, "no copy of Homebrew's Node.js");
  assert.equal(invoke(brewed.node, brewed.entry), old.selection);
  assert.deepEqual(await kept(fixed), brewed, "the service runs on the fixed path, and its Managers keep their files");
  console.log("daemon-generation-live: a Manager on Homebrew's Node.js runs on its fixed path without a copy");
}

if (connectorsOnly) {
  try { await checkRetainedAppConnectors(); }
  finally { rmSync(root, { recursive: true, force: true }); }
  process.exit(0);
}

if (args.length === 0 || args.includes("--runtime-owner-only")) {
  const cases = [
    { name: "installed CLI", node: join(root, "installed", "bin", "node"), installedCli: true, accepts: true },
    { name: "daemon-runtimes", node: join(root, "daemon-runtimes", "generation", "cotal-node"), installedCli: true, accepts: false },
    { name: "app-manager-runtimes", node: join(root, "app-manager-runtimes", "generation", "cotal-node"), installedCli: true, accepts: false },
    { name: "desktop runtime", node: join(root, "desktop", "bin", "node"), installedCli: false, accepts: false },
  ];
  const fixture = mkdtempSync(join(root, "node-owner-"));
  const source = join(fixture, "source"), home = join(fixture, "home");
  try {
    mkdirSync(join(source, "dist"), { recursive: true });
    mkdirSync(home, { mode: 0o700 });
    const logicalEntry = join(source, "dist", "cotal.js");
    writeFileSync(logicalEntry, "", { mode: 0o644 });
    for (const { name, node, installedCli, accepts } of cases) {
      // Simulate only the executable metadata. The worker still runs the real retention guard.
      const preload = `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const node = ${JSON.stringify(node)};
        Object.defineProperty(process, 'execPath', { value: node });
        const { statSync, lstatSync } = fs;
        const foreign = () => Object.assign(statSync('/proc/self/exe'), {
          uid: process.getuid() === 1 ? 2 : 1, mode: 0o100700,
        });
        fs.statSync = (path, ...args) => path === '/proc/self/exe' ? foreign() : statSync(path, ...args);
        fs.lstatSync = (path, ...args) => path === node ? foreign() : lstatSync(path, ...args);
        syncBuiltinESMExports();`;
      const worker = new Worker(join(repo, "bin/dist/daemon/manager-runtime-worker.js"), {
        execArgv: ["--import", `data:text/javascript,${encodeURIComponent(preload)}`],
        workerData: { home, source, logicalEntry: installedCli ? logicalEntry : undefined },
      });
      const result = once(worker, "message");
      if (accepts) {
        const [launcher] = await result;
        assert.equal(statSync(join(home, "daemon")).mode & 0o777, 0o700, "first retention creates a private daemon directory");
        assert.equal(statSync(join(dirname(launcher), "cotal-node")).mode & 0o777, 0o700);
      } else {
        await assert.rejects(result, { message: `unprotected execution entry: ${node}` });
      }
      console.log(`daemon-generation-live: foreign Node owner (${name}) passed`);
    }
    chmodSync(join(home, "daemon"), 0o755);
    const unsafe = new Worker(join(repo, "bin/dist/daemon/manager-runtime-worker.js"), {
      execArgv: [], workerData: { home, source, logicalEntry },
    });
    await assert.rejects(once(unsafe, "message"), /has mode 0755, not 0700/);
    assert.equal(statSync(join(home, "daemon")).mode & 0o777, 0o755, "retention leaves an unsafe existing parent unchanged");
  } finally { rmSync(fixture, { recursive: true, force: true }); }
  if (args.includes("--runtime-owner-only")) process.exit(0);
}
if (args.includes("--published-watcher")) {
  const published = process.env.COTAL_PUBLISHED_WATCHER_PACKAGE;
  assert.ok(published, "point COTAL_PUBLISHED_WATCHER_PACKAGE to a private npm install of cotal-ai@0.192.0");
  assert.equal(JSON.parse(readFileSync(join(published, "package.json"), "utf8")).version, "0.192.0");
  const dist = join(root, "dist"), entry = join(dist, "cotal.js");
  mkdirSync(dist, { mode: 0o700 });
  writeFileSync(entry, 'console.log("cotal-ai 0.192.1");\n');
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.192.1", bin: { cotal: "./dist/cotal.js" } }));
  process.env.COTAL_HOME = join(root, "home");
  mkdirSync(process.env.COTAL_HOME, { mode: 0o700 });
  Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry: entry, loadedEntry: entry, launchEntry: entry }) });
  const { deferredUpdateActivation, recordUpdateActivation } = await import("@cotal-ai/workspace");
  const { watchDaemonGeneration } = await import(pathToFileURL(join(published, "dist/daemon/generation.js")).href) as typeof import("../daemon/generation.js");
  let reason = waitForLegacySeats as string;
  const lateSeat = args.includes("--published-prepare-race");
  if (lateSeat) {
    // Exercise the released IPC decoder with a Manager that becomes busy after inspect.
    const { hostedManagerChildren } = await import(pathToFileURL(join(published, "dist/daemon/manager-children.js")).href);
    class ManagerChannel extends EventEmitter {
      exitCode = null;
      signalCode = null;
      send(frame: { attemptId: string; op: string }) {
        queueMicrotask(() => this.emit("message", { ...frame, kind: "machine-generation-result", seats: 0, ok: frame.op === "inspect" }));
      }
    }
    const { generationCall } = hostedManagerChildren({ home: process.env.COTAL_HOME, notify() {} });
    const channel = new ManagerChannel();
    assert.equal(await generationCall(channel, "first", "inspect"), 0);
    await assert.rejects(generationCall(channel, "second", "prepare"), (error: Error) => {
      reason = `restart preparation was not confirmed: the daemon refused managers-prepare-restart: MANAGER_UNAVAILABLE the daemon could not complete managers-prepare-restart: ${error.message}`;
      return true;
    });
  } else if (args.includes("--published-seat-race")) {
    const { assertHostedGenerationEmpty } = await import(pathToFileURL(join(published, "dist/daemon/manager.js")).href) as typeof import("../daemon/manager.js");
    await assertHostedGenerationEmpty(0, "alpha", "", async () => []);
    // A seat arrives after the census. The released client wraps the actual fence refusal.
    await assert.rejects(assertHostedGenerationEmpty(1, "alpha", "", async () => []), (error: Error) => {
      reason = `restart preparation was not confirmed: the daemon refused managers-prepare-restart: SEATS_ACTIVE ${error.message}`;
      return true;
    });
  }
  recordUpdateActivation(entry, "0.192.1", reason);
  if (lateSeat || args.includes("--published-seat-race")) {
    releaseWatcherActivation(entry, "0.192.2");
    assert.equal(deferredUpdateActivation(entry, "0.192.1"), reason, "a different target cannot release the deferral");
    const unrelated = lateSeat ? `${reason}: extra failure detail` : "restart preparation was not confirmed: the daemon could not answer";
    recordUpdateActivation(entry, "0.192.1", unrelated);
    releaseWatcherActivation(entry, "0.192.1");
    assert.equal(deferredUpdateActivation(entry, "0.192.1"), unrelated, "an unrelated refusal remains deferred");
    recordUpdateActivation(entry, "0.192.1", reason);
  }
  if (args.includes("--resume-published")) {
    process.env.XDG_CONFIG_HOME = join(root, "config");
    const snapshot = join(process.env.XDG_CONFIG_HOME, "cotal", ".update-snapshot-fixture");
    mkdirSync(snapshot, { recursive: true, mode: 0o700 });
    const { claimUpdateClosureAccess } = await import("@cotal-ai/workspace");
    const { updateRuntime } = await import("@cotal-ai/cli/update");
    const { resumePublishedUpdate } = await import("../../implementations/cli/src/lib/update-recovery-state.js");
    const release = claimUpdateClosureAccess();
    try {
      await resumePublishedUpdate({ ...updateRuntime, executionGlobalRoot: () => root, claimGlobalUpdate: () => () => {},
        recoverExecution: journal => ({ entry, journal, verifyPublished: () => true, async preflight() {}, restore() {}, verify() {}, publish() {} }),
        finishDeferredActivation: version => releaseWatcherActivation(entry, version),
      }, { v: 1, previous: "0.192.0", target: "0.192.1", installed: "0.192.1", phase: "verified-ready",
        reason: "fixture updater ended after reconciliation", recordedAt: new Date().toISOString(), execution: join(root, "execution.json"), snapshot,
        admission: { disposition: "deferred", occupied: 1, hostedSpaces: ["alpha"], reason },
      }, [], root);
    } finally { release(); }
  } else releaseWatcherActivation(entry, "0.192.1");
  let occupied = true;
  let inspected = false;
  let activated = false;
  const stop = watchDaemonGeneration("0.192.0", async () => {
    inspected = true;
    if (occupied) throw new Error("waiting for 1 seat");
    activated = true;
  }, console.log);
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 15_000;
    while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(check(), "published watcher did not advance");
  };
  try {
    await until(() => inspected);
    assert.equal(activated, false);
    occupied = false;
    await until(() => activated);
    console.log("daemon-generation-live: published 0.192.0 watcher activated after the last seat finished");
  } finally { stop(); }
  process.exit(0);
}
if (args.length === 0 || args.includes("--runtime-copy-only")) {
  const node = join(root, "node");
  copyFileSync(process.execPath, node);
  chmodSync(node, 0o777);
  const child = spawnSync(node, [join(repo, "node_modules/tsx/dist/cli.mjs"), fileURLToPath(import.meta.url), "--runtime-copy-node"], { stdio: "inherit", timeout: 60_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, "group- and other-writable Node must support private Manager runtime retention");
  if (args.includes("--runtime-copy-only")) {
    try { await checkRetainedAppConnectors(); }
    finally { rmSync(root, { recursive: true, force: true }); }
    process.exit(0);
  }
}
if (args.length === 0 || args.includes("--retain-hosted-repro") || args.includes("--runtime-copy-node")) {
  const home = join(root, "copy-home"), source = join(root, "copy-source");
  mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
  mkdirSync(join(source, "dist"), { recursive: true, mode: 0o755 });
  const logicalEntry = join(source, "dist", "cotal.js");
  writeFileSync(logicalEntry, "", { mode: 0o644 });
  if (args.includes("--runtime-copy-npm-mode")) chmodSync(source, 0o775);
  const mask = process.umask(0o002);
  try {
    const worker = new Worker(join(repo, "bin/dist/daemon/manager-runtime-worker.js"), { execArgv: [], workerData: { home, source, logicalEntry } });
    const [launcher] = await once(worker, "message");
    assert.match(launcher, /manager-[a-f0-9]{64}\.mjs$/);
    const node = join(dirname(launcher), "cotal-node");
    assert.equal(statSync(node).mode & 0o777, 0o700);
    assert.deepEqual(readFileSync(node), readFileSync(process.execPath));
    console.log("daemon-generation-live: protected Manager runtime copy under umask 0002 passed");
  } finally { process.umask(mask); }
  if (args.includes("--runtime-copy-node")) process.exit(0);
}
await run([join(repo, "bin/smoke/build-daemon-upgrade-fixture.mjs"), fixture, "--workspace-source"],
  args.includes("--retained-incompatible-worker") ? { ...env, COTAL_SMOKE_INCOMPATIBLE_WORKER: "1" } : env);
if (stagedOwner) {
  const command = [join(repo, "node_modules/tsx/dist/cli.mjs"), join(repo, "bin/smoke/daemon-update-path.smoke.ts")];
  const failures: unknown[] = [];
  try {
    for (const owner of stagedOwnerCase ? [stagedOwnerCase] : ["app", "cli", "unrecorded", "app-status-unavailable", "app-current-service"]) {
      try { await run([...command, `--staged-owner=${owner}`], { ...env, COTAL_DAEMON_UPGRADE_FIXTURE: fixture }); }
      catch (error) { failures.push(new Error(`${owner}: ${String(error)}`)); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
  if (failures.length) throw new AggregateError(failures, "staged update owner acceptance failed");
  process.exit(0);
}
if (args.includes("--cold-reconcile") || args.includes("--cold-reconcile-quota")) {
  const home = join(root, "cold-home");
  await run(["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import {mkdirSync} from 'node:fs';
    import {pathToFileURL} from 'node:url';
    mkdirSync(process.env.HOME, {recursive:true, mode:0o700});
    const prefix = ${JSON.stringify(join(fixture, "hoisted-fix2-0.151.2"))};
    const entry = prefix + '/dist/cotal.js';
    Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), {
      value: Object.freeze({logicalEntry: entry, launchEntry: entry, loadedEntry: entry}),
    });
    const {reconcileHostedConnectors} = await import(pathToFileURL(prefix + '/dist/daemon/generation.js').href);
    const {loadExtensionsManifest} = await import(pathToFileURL(prefix + '/node_modules/@cotal-ai/workspace/dist/index.js').href);
    const start = Date.now();
    await reconcileHostedConnectors('0.151.2');
    const builtins = loadExtensionsManifest().extensions.filter(entry => entry.source === 'seeded');
    assert.equal(builtins.length, 7);
    assert.ok(builtins.every(entry => entry.version === '0.151.2'));
    const elapsedMs = Date.now()-start;
    if (${process.argv.includes("--cold-reconcile-quota")}) assert.ok(elapsedMs > 120000, 'cold reconciliation must cross the former deadline');
    console.log('cold hosted reconciliation passed', elapsedMs, 'ms, seven current built-ins');
  `], { ...env, HOME: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"), npm_config_cache: join(home, "npm"), COTAL_SKIP_CONNECTOR_SEED: "1" }, args.includes("--cold-reconcile-quota") ? "15%" : undefined);
} else if (args.includes("--retired-app-runtime") || args.includes("--hosted-repair-refusal")) {
  const app = join(root, "Cotal.app", "Contents");
  const runtime = join(app, "Resources", "runtime");
  mkdirSync(dirname(runtime), { recursive: true });
  mkdirSync(join(app, "MacOS"));
  renameSync(join(fixture, "hoisted-fix2-0.151.2"), runtime);
  copyFileSync(process.execPath, join(app, "MacOS", "cotal-node"));
  writeFileSync(join(runtime, "desktop-runtime.json"), "{}\n");
  const command = [join(repo, "node_modules/tsx/dist/cli.mjs"), join(repo, "bin/smoke/daemon-service-connect.smoke.ts"), "--hosting-only"];
  const appEnv = { ...env, COTAL_DAEMON_RETIRED_APP_RUNTIME: runtime };
  if (!args.includes("--hosted-repair-refusal")) await run(command, appEnv);
  await run([...command, "--hosted-repair-refusal"], appEnv);
  console.log("daemon-generation-live: retired app runtime acceptance passed");
  process.exit(0);
} else {
  const directInstall = ["--retain-hosted-repro", "--real-manager-units"];
  const serviceConnectionFlags = ["--retain-hosted-repro", "--retained-service-connection", "--real-manager-units"];
  const cases = args.includes("--legacy-stop-consent-repro")
    ? [["--update-repro", "--deferred-activation-repro", "--legacy-stop-consent-repro"]]
    : args.includes("--service-connection-repros")
    ? [directInstall, [...serviceConnectionFlags, "--retained-self-update"], [...serviceConnectionFlags, "--retained-auto-update"], [...serviceConnectionFlags, "--retained-worker-death"], [...serviceConnectionFlags, "--retained-service-renewal"]]
    : args.includes("--manual-admission-repros")
    ? [["--update-repro", "--manual-admission-race-repro"],
       ["--update-repro", "--manual-admission-race-repro", "--replacement-manager-identity"],
       ["--update-repro", "--manual-admission-race-repro", "--replacement-manager-identity", "--manual-admission-hosting-recovery"],
       ["--update-repro", "--manual-admission-empty-repro"],
       ["--update-repro", "--manual-admission-empty-repro", "--round-three-rollback-private"],
       ["--update-repro", "--manual-admission-empty-repro", "--round-three-rollback-private", "--rollback-wait-bound"],
       ["--update-repro", "--manual-admission-empty-repro", "--rollback-obstruction"]]
    : args.includes("--deferred-activation-repros")
    ? [["--update-repro", "--deferred-activation-repro"], ["--update-repro", "--deferred-activation-repro", "--deferred-activation-empty"],
       ["--update-repro", "--deferred-activation-repro", "--legacy-stop-consent-repro"],
       ["--update-repro", "--deferred-activation-repro", "--workflow-activation-repro"],
       ["--update-repro", "--deferred-activation-repro", "--workflow-activation-repro", "--workflow-activation-without-record"]]
    : args.includes("--manager-update-repros")
    ? [["--update-repro", "--broker-update-repro"], ["--update-repro", "--whole-host-update-repro"],
       ["--update-repro", "--live-broker-update-repro"], ["--update-repro", "--invalid-manager-update-repro"],
       ["--update-repro", "--service-dns-update-repro"], ["--update-repro", "--proxy-update-repro"],
       ["--update-repro", "--live-wss-update-repro"]]
     : args.length === 1 && args.includes("--retain-hosted-repro") ? [directInstall]
      : args.length ? [args] : [["--upgrade-active-repro", "--watcher-seat-repro"]];
  const failures: unknown[] = [];
  for (const flags of cases) {
    try {
      const focused = flags.includes("--retain-hosted-repro") || flags.includes("--occupied-bridge-repro");
      await run([join(repo, "node_modules/tsx/dist/cli.mjs"), join(repo, "bin/smoke/daemon-service-connect.smoke.ts"), "--hosting-only", ...(flags.includes("--update-repro") ? [] : ["--upgrade-repro"]), ...(focused ? ["--skip-default-probe"] : []), ...flags], { ...env, COTAL_DAEMON_UPGRADE_FIXTURE: fixture });
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, "daemon-generation-live acceptance failed");
}
console.log("daemon-generation-live: copied-install generation acceptance passed");
