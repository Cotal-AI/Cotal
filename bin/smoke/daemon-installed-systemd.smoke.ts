/** The installed Linux CLI registers its own systemd user unit and hosts a real Manager. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { systemdUserUnitDirectory } from "../../implementations/cli/src/lib/service-systemd.js";
import { resolveNatsServer } from "../../implementations/cli/src/lib/nats-bin.js";
import { daemonPaths, daemonPathsFor, daemonUnitName, EndpointRefusal } from "../daemon/endpoint.js";
import { managerViaDaemon, queryDaemon } from "../daemon/client.js";
import { isDaemonStatusInterrupted } from "../daemon/update-generation.js";
import { daemonManagerRoot } from "../daemon/manager-root.js";
import { recordedSystemdArgv } from "../daemon/install-identity.js";
import { recordedManagerInvocation } from "../daemon/manager-unit.js";
import { isLinuxServiceNode, verifyLinuxServiceNode } from "../daemon/service-node.js";
import type { DaemonStatus } from "../daemon/protocol.js";
import { installFixtureSeat } from "./_fixture-seat.mjs";
import { withInstalledServiceSpace } from "./fixtures/installed-service-manager.js";
import { installedServiceRegistry, installWakeRollbackRelease, packInstalledServiceBuilds } from "./fixtures/installed-service-packages.js";
import { proveReleasedWorkflowTurn } from "./fixtures/released-workflow-turn.js";
import { proveInstalledWakeRecovery } from "./fixtures/installed-wake-recovery.js";
import { awaitWakeFixture } from "./fixtures/installed-opencode-wake.js";
import { proveInstalledWakeRollback, rollbackCutNotReached } from "./fixtures/installed-wake-rollback.js";
import { installWakeStartupFault } from "./fixtures/installed-wake-start-guard.js";
import { holdInstalledWakeDaemonHome } from "./fixtures/installed-wake-daemon-home.js";
import { installedWakeSeatCleanup } from "./fixtures/installed-wake-seat-cleanup.js";
import { rollbackPhase, rollbackWait } from "./fixtures/wake-rollback-budget.js";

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
const sharedOpenCode = process.argv.includes("--opencode-shared");
const privateOpenCode = process.argv.includes("--opencode-private");
const wakeRollbackBaseline = process.argv.find(arg => arg.startsWith("--wake-rollback-baseline="))?.split("=")[1];
const wakeRecovery = process.argv.includes("--wake-native-recovery");
const wakeRollback = process.argv.find(arg => arg.startsWith("--wake-automatic-rollback="))?.slice("--wake-automatic-rollback=".length);
const rollbackCell = process.argv.find(arg => arg.startsWith("--wake-rollback-cell="))?.split("=")[1] as Parameters<typeof rollbackCutNotReached>[0] | undefined;
const rollbackPrepare = process.argv.includes("--wake-rollback-prepare");
const rollbackForward = process.argv.find(arg => arg.startsWith("--wake-rollback-forward="))?.split("=")[1];
const prepared = join(tmpdir(), "cotal-wake-rollback-prepared");
const measurement = join(prepared, "A-move-ms");
assert.ok(rollbackCell === undefined || rollbackCell === "A" || rollbackCell === "B" || rollbackCell === "C");
assert.equal(wakeRollback !== undefined, rollbackCell !== undefined, "select one rollback cell and its approved predecessor");
assert.ok(rollbackForward === undefined || (rollbackCell === "A" && /^[1-9][0-9]*m$/.test(rollbackForward)), "forward requires A and an approved parked duration in minutes");
assert.ok(!rollbackPrepare || (wakeRollbackBaseline === "0.250.0" && wakeRollback === undefined && !wakeRecovery && !sharedOpenCode && !privateOpenCode));
assert.ok(!(sharedOpenCode && privateOpenCode), "choose one OpenCode host mode");
const testOpenCode = sharedOpenCode || privateOpenCode;
assert.ok(!(testOpenCode && wakeRollbackBaseline !== undefined), "select the wake rollback baseline on its own");
assert.ok(!wakeRecovery || (!testOpenCode && wakeRollbackBaseline === undefined), "select the native wake recovery cell on its own");
assert.ok(wakeRollback === undefined || (wakeRollback === "0.250.0" && !wakeRecovery && !testOpenCode && wakeRollbackBaseline === undefined), "select automatic wake rollback on its own with the approved predecessor version");
if (expectRootNode) assert.equal(statSync(process.execPath).uid, 0, "hosted CI needs a root-owned Node binary");
const pnpmExecutable = process.env.SMOKE_PNPM_BIN ?? "pnpm";

const runtime = `/run/user/${process.getuid!()}`;
const bus = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
const systemEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), ...bus };
async function systemctl(args: string[], allowAbsent = false): Promise<string> {
  try {
    const result = await exec("/usr/bin/systemctl", ["--user", "--no-ask-password", "--no-pager", ...args], { env: systemEnv, timeout: rollbackWait(100_000) });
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
let rollbackProofStarted = false;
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

type Cell = "npm" | "pnpm" | "pnpm-supervise-only" | "npm-scripts-blocked";

async function runCell(label: Cell, registry: string, copiedPrefix?: string) {
  const manager = label.startsWith("npm") ? "npm" : "pnpm";
  const superviseOnly = label === "pnpm-supervise-only", scriptsBlocked = label === "npm-scripts-blocked";
  const root = join(scratch, label), home = wakeRecovery || wakeRollback ? scratch : join(root, "home");
  const prefix = join(root, "prefix"), bin = join(prefix, "bin");
  const env = cellEnvironment(home, bin, registry);
  const explicitHome = wakeRollback === undefined ? join(root, "daemon") : undefined;
  const daemonHome = explicitHome ?? env.COTAL_HOME;
  for (const dir of [home, daemonHome, bin]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (manager === "pnpm") env.PNPM_HOME = prefix;
  if (wakeRollback) env.npm_config_prefix = prefix;
  if (copiedPrefix) {
    await rollbackPhase("copy prepared install", 45, () => {
      cpSync(copiedPrefix, prefix, { recursive: true, verbatimSymlinks: true });
      const cache = join(root, "npm-cache");
      env.npm_config_cache = cache;
      if (wakeRollback) cpSync(join(prepared, "npm-cache"), cache, { recursive: true, verbatimSymlinks: true });
    });
  }
  const cli = join(bin, "cotal"), paths = explicitHome ? daemonPathsFor(explicitHome, env) : daemonPaths(env, daemonHome);
  const baseline = wakeRollback ?? wakeRollbackBaseline ?? versions[0];
  const unit = daemonUnitName(explicitHome);
  const workerTag = createHash("sha256").update(paths.lock).digest("hex").slice(0, 12);
  const source = join(unitDir, unit), override = `${source}.d`;
  const nativeState = () => systemctl(["show", unit, "--property=LoadState", "--value"], true);
  const cotal = async <T>(verb: string, args: string[] = [], startMayStillBePending = false): Promise<T | undefined> => {
    const result = await exec(cli, ["daemon", verb, ...(explicitHome ? ["--daemon-home", explicitHome] : []), ...args, "--json"], { cwd: root, env, timeout: rollbackWait(160_000) })
      .then(({ stdout }) => ({ stdout, code: 0 }), error => ({ stdout: String(error.stdout ?? ""), code: error.code as string | number | undefined }));
    const doc = JSON.parse(result.stdout || "{}") as { result: T; outcome?: string; error?: { code?: string; message?: string; cause?: { code?: string } } };
    if (startMayStillBePending && doc.error?.code === "OPERATION_UNKNOWN" && existsSync(source)) {
      // The client has a shorter deadline than Type=notify. Observe the submitted job without starting it again.
      const deadline = performance.now() + rollbackWait(40_000);
      for (;;) {
        const state = await systemctl(["show", unit, "--property=ActiveState", "--value"]);
        if (state === "active") return;
        const remaining = deadline - performance.now();
        assert.ok(state === "activating" && remaining > 0, `${manager} service did not become active (${state})`);
        await delay(Math.min(500, remaining));
      }
    }
    assert.equal(result.code, 0, `${manager} daemon ${verb}: ${doc.error?.code ?? "no result"}/${doc.error?.cause?.code ?? ""}: ${doc.error?.message ?? ""}`);
    assert.equal(doc.outcome, "ok", `${manager} daemon ${verb}: ${doc.error?.code ?? "no result"}/${doc.error?.cause?.code ?? ""}`);
    return doc.result;
  };
  async function install(version: string) {
    const flags = manager === "npm" ? ["install", "--global", "--prefix", prefix]
      : ["add", "--global", "--allow-build=cotal-ai", `--config.global-bin-dir=${bin}`, `--config.registry=${registry}`];
    console.log(`${manager} global: installing ${version}`);
    await exec(manager === "pnpm" ? pnpmExecutable : manager, [...flags, ...(scriptsBlocked ? ["--ignore-scripts"] : []), `cotal-ai@${version}`], { cwd: root, env, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 });
    const installed = await exec(cli, ["--version"], { cwd: root, env, timeout: 30_000 });
    assert.equal(installed.stdout.split(/\r?\n/, 1)[0], `cotal-ai ${version}`);
  }
  async function status(version: string) {
    const status = (await cotal<DaemonStatus>("status"))!;
    assert.equal(status.state, "ready");
    assert.equal(status.version, version);
    assert.equal(await systemctl(["is-active", unit]), "active");
    assert.equal(await systemctl(["show", unit, "--property=FragmentPath", "--value"]), source);
    assert.equal(await systemctl(["show", unit, "--property=MainPID", "--value"]), String(status.pid));
    if (expectRootNode) {
      const node = recordedSystemdArgv(readFileSync(source, "utf8"))[0]!;
      assert.ok(isLinuxServiceNode(daemonHome, node));
      verifyLinuxServiceNode(daemonHome, node);
      assert.equal(createHash("sha256").update(readFileSync(node)).digest("hex"), createHash("sha256").update(readFileSync(process.execPath)).digest("hex"), "the unit's private Node matches the root-owned Node");
    }
    // A refused entry is named by path only. Print what the guard saw, so a failure names its cause.
    const refused = /unprotected execution entry: (\S+)/.exec(status.runtimeNotice ?? "")?.[1];
    if (refused) {
      const path = lstatSync(refused, { throwIfNoEntry: false }) ? refused : refused.replace(/[.,;:]$/, "");
      const info = lstatSync(path, { throwIfNoEntry: false });
      const kind = !info ? "missing" : info.isSymbolicLink() ? `link to ${readlinkSync(path)}` : info.isDirectory() ? "directory" : "file";
      console.error(`${manager} refused entry ${path}: ${kind}${info ? `, mode ${(info.mode & 0o7777).toString(8)}, uid ${info.uid}` : ""}; this process uid ${process.getuid?.()}, umask ${process.umask().toString(8)}`);
    }
    assert.equal(status.runtimeNotice, undefined);
    assert.equal(status.hostedHandoff, true, `${manager} uses a rolling worker`);
    return status.pid;
  }
  /** pnpm can leave an installed folder open to every account. The status names the command that fixes it. */
  async function openFolder() {
    const argv = recordedSystemdArgv(readFileSync(source, "utf8"));
    const folder = join(dirname(dirname(dirname(realpathSync(argv[argv.indexOf("daemon") - 1]!)))), "@cotal-ai");
    const mode = lstatSync(folder).mode & 0o777;
    assert.ok(lstatSync(folder).isDirectory() && (mode & 0o022) === 0, `expected a protected dependency folder, got mode ${mode.toString(8)}`);
    chmodSync(folder, 0o777);
    await systemctl(["restart", unit]);
    const open = (await cotal<DaemonStatus>("status"))!;
    assert.ok(open.runtimeNotice?.includes(`unprotected execution entry: ${folder}. Other accounts can write to it.`), `the status names the open folder: ${open.runtimeNotice}`);
    const { stdout } = await exec(cli, ["daemon", "status", "--daemon-home", daemonHome], { cwd: root, env, timeout: 60_000 });
    const command = /Run\s+`(chmod [^`]+)`/.exec(stdout)?.[1];
    assert.ok(command, `the status shows the command: ${stdout}`);
    await exec("/bin/sh", ["-c", command]);
    assert.equal(lstatSync(folder).mode & 0o777, 0o755);
    await systemctl(["restart", unit]);
    console.log(`PASS ${label}: the status named the folder others can write to, and its command brought the rolling worker back`);
  }
  console.log(`${label}: owns planned unit ${unit} for ${daemonHome}`);
  assert.equal(await nativeState(), "not-found", "fixture service name is unused");
  assert.ok(!existsSync(source) && !existsSync(override), "fixture service source is unused");
  if (wakeRollback) assert.ok(!existsSync(paths.socket), "the default user daemon socket must be unused on the test machine");
  if (wakeRollbackBaseline === undefined && wakeRollback === undefined) await install(baseline);
  else {
    if (!copiedPrefix) await installWakeRollbackRelease(baseline, root, prefix, env);
    assertDirectNpmEntry(prefix);
    assert.equal((await exec(cli, ["--version"], { cwd: root, env, timeout: rollbackWait(30_000) })).stdout.split(/\r?\n/, 1)[0], `cotal-ai ${baseline}`);
  }
  if (scriptsBlocked) assertDirectNpmEntry(prefix);
  const fault = wakeRollback ? installWakeStartupFault(root, baseline, versions[0]) : undefined;
  if (fault) writeFileSync(join(daemonHome, "update-settings.json"), '{"v":1,"auto":false,"notify":false}\n', { flag: "wx", mode: 0o600 });
  // Scope HOME to this one unit. The user manager may also supervise unrelated services.
  const isolated = Object.entries(smokeTelemetryEnv(env)).filter(([key]) => /^(HOME|TMPDIR|XDG_(CONFIG|CACHE|DATA|STATE)_HOME|DO_NOT_TRACK|COTAL_(HOME|TELEMETRY)|npm_config_)/.test(key));
  if (fault) isolated.push(["NODE_OPTIONS", fault.nodeOptions]);
  let space: string | undefined;
  let releaseDaemonHome: (() => Promise<void>) | undefined;
  let cellFailed = false;
  try {
    const startDaemon = async () => {
      releaseDaemonHome = wakeRollback ? await holdInstalledWakeDaemonHome(daemonHome, systemEnv) : undefined;
      mkdirSync(unitDir, { recursive: true, mode: 0o700 });
      mkdirSync(override, { mode: 0o700 });
      cleanupConfirmed = false;
      writeFileSync(join(override, "fixture.conf"), `[Service]\n${isolated.map(([key, value]) => `Environment=${JSON.stringify(`${key}=${value}`)}`).join("\n")}\n`);
      const installed = await cotal<{ unit: string }>("install", [], true);
      if (installed) assert.equal(installed.unit, unit);
      if (label === "pnpm") await openFolder();
      return await status(baseline);
    };
    const ownerBefore = wakeRollback ? await rollbackPhase("released native setup", 175, startDaemon) : await startDaemon();
    await withInstalledServiceSpace(`fx7404-${label}`, daemonHome, root, superviseOnly ? ["supervise"] : ["supervise", "spawn"], async (name, fixture) => {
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
        const current = await managerViaDaemon({ paths, ...(wakeRollback || rollbackPrepare ? { timeoutMs: rollbackWait(120_000) } : {}) }, { op: "manager-start", space: name });
        assert.ok("space" in current);
        assert.equal(current.state, "answering", `hosted Manager start: ${current.startupFailure ?? current.state}`);
        const invocation = recordedManagerInvocation(daemonHome, name, paths);
        assert.ok(invocation, "the daemon recorded a systemd Manager invocation");
        assert.equal(await systemctl(["is-active", invocation.unit]), "active");
        assert.ok(current.pid && current.pid > 0);
        assert.equal(await systemctl(["show", invocation.unit, "--property=MainPID", "--value"]), String(current.pid));
        return current;
      };
      if (wakeRollbackBaseline !== undefined) {
        const workspace = daemonManagerRoot(name, daemonHome);
        let controlFailed = false;
        try {
          await proveReleasedWorkflowTurn({ home, root, workspace, space: name, env, cli, version: baseline, installedEntry: join(npmPackage(prefix), "dist/cotal.js"), start });
        } catch (error) {
          controlFailed = true;
          throw error;
        } finally {
          try { await managerViaDaemon({ paths, ...(rollbackPrepare ? { timeoutMs: rollbackWait(10_000) } : {}) }, { op: "managers-stop" }); }
          catch (error) {
            if (!controlFailed) throw error;
            console.error("released control: Manager teardown also failed");
          }
        }
        return;
      }
      if (wakeRecovery) {
        const workspace = daemonManagerRoot(name, daemonHome);
        const seats = installedWakeSeatCleanup(workspace, root, name, systemctl);
        try {
          await proveInstalledWakeRecovery({ home, root, workspace, space: name, env, cli, version: baseline, fixture, start, recordLaunch: seats.recordLaunch,
            manager: async () => {
              const reply = await managerViaDaemon({ paths }, { op: "manager-status", space: name });
              return "space" in reply ? reply : undefined;
            },
            inventory: async pid => {
              const reply = await queryDaemon({ paths, timeoutMs: 5000 });
              assert.ok(reply.ok, "the fixture daemon did not return status");
              const { result } = reply;
              assert.ok(result.managers?.some(row => row.space === name && row.pid === pid && row.state === "answering"),
                "the expected Manager is not answering");
              const row = result.agents?.find(row => row.space === name);
              assert.ok(row?.state === "read", "the expected Manager's local custody inventory is unreadable");
              return row.agents;
            },
            signal: async (pid, signal) => {
              const invocation = recordedManagerInvocation(daemonHome, name, paths);
              assert.ok(invocation, "fixture Manager unit is unverified");
              assert.equal(await systemctl(["show", invocation.unit, "--property=MainPID", "--value"]), String(pid));
              await systemctl(["kill", "--kill-who=main", `--signal=${signal}`, invocation.unit]);
            },
          });
        } finally {
          try { await seats.stop(); }
          finally {
            try { await managerViaDaemon({ paths }, { op: "managers-stop" }); }
            finally { await seats.stop(); }
          }
        }
        return;
      }
      if (fault && rollbackCell) {
        const workspace = daemonManagerRoot(name, daemonHome);
        const seats = installedWakeSeatCleanup(workspace, root, name, systemctl);
        const signal = async (target: string, pid: number) => {
          assert.equal(await systemctl(["show", target, "--property=MainPID", "--value"]), String(pid));
          await systemctl(["kill", "--kill-who=main", "--signal=SIGKILL", target]);
        };
        let proofFailed = false;
        try {
          rollbackProofStarted = true;
          await proveInstalledWakeRollback({ home, root, workspace, space: name, env, cli, recordLaunch: seats.recordLaunch,
            cell: rollbackCell, measurement, ...(rollbackForward !== undefined ? { forwardDelay: rollbackForward } : {}),
            installed: npmPackage(prefix), previous: baseline, candidate: versions[0], ownerPid: ownerBefore, fixture, fault, start,
            candidateReference: join(npmPackage(join(prepared, "candidate-reference")), "dist/cotal.js"),
            manager: async () => {
              const reply = await managerViaDaemon({ paths, timeoutMs: rollbackWait(5000) }, { op: "manager-status", space: name });
              return "space" in reply ? reply : undefined;
            },
            waitDaemon: async (version, priorPid, sameOwner) => {
              return await awaitWakeFixture(`systemd daemon ${version} ready`, async () => {
                try {
                  const reply = await queryDaemon({ paths, timeoutMs: rollbackWait(5000) });
                  if (reply.ok && reply.result.state === "ready" && reply.result.version === version && (sameOwner === undefined || (reply.result.pid === priorPid) === sameOwner)) {
                    const answeredAt = performance.now();
                    return await systemctl(["is-active", unit]) === "active" ? answeredAt : undefined;
                  }
                } catch (error) {
                  if (!(error instanceof EndpointRefusal && ["NOT_RUNNING", "PEER_NOT_LOCK_OWNER"].includes(error.code)) && !isDaemonStatusInterrupted(error)) throw error;
                }
              }, 180_000);
            },
            killManager: async pid => {
              const invocation = recordedManagerInvocation(daemonHome, name, paths);
              assert.ok(invocation, "fixture Manager unit is unverified");
              await signal(invocation.unit, pid);
            },
            stopEmptyManager: async pid => {
              const invocation = recordedManagerInvocation(daemonHome, name, paths);
              assert.ok(invocation, "fixture Manager unit is unverified");
              assert.equal(await systemctl(["show", invocation.unit, "--property=MainPID", "--value"]), String(pid));
              await systemctl(["kill", "--kill-who=main", "--signal=SIGTERM", invocation.unit]);
            },
            killOwner: pid => signal(unit, pid),
            inventory: async pid => {
              const reply = await queryDaemon({ paths, timeoutMs: rollbackWait(5000) });
              assert.ok(reply.ok);
              assert.ok(reply.result.managers?.some(row => row.space === name && row.pid === pid && row.state === "answering"));
              const row = reply.result.agents?.find(entry => entry.space === name);
              assert.ok(row?.state === "read", "the expected Manager's custody inventory is unreadable");
              return row.agents;
            },
            onlyManagerUnit: async pid => {
              const recorded = recordedManagerInvocation(daemonHome, name, paths);
              assert.ok(recorded);
              const tag = createHash("sha256").update(JSON.stringify([daemonHome, name])).digest("hex").slice(0, 20);
              const prefix = `cotal-manager-${tag}-`;
              const units = (await systemctl(["list-units", "--state=active,activating,deactivating,reloading", "--no-legend", "--plain", `${prefix}*.service`])).split("\n")
                .filter(Boolean).map(line => line.trim().split(/\s+/, 1)[0]);
              assert.deepEqual(units, [recorded.unit], "another Manager unit appeared while the turn was open");
              assert.equal(await systemctl(["show", recorded.unit, "--property=MainPID", "--value"]), String(pid));
              assert.equal(await systemctl(["show", recorded.unit, "--property=InvocationID", "--value"]), recorded.invocation);
              const jobs = await systemctl(["list-jobs", "--no-legend", "--plain"]);
              assert.ok(!jobs.split("\n").some(line => line.trim().split(/\s+/)[1]?.startsWith(prefix)), "a Manager job appeared while the turn was open");
            },
            stockMoveRecorded: async () => {
              const workers = (await systemctl(["list-units", "--state=active", "--no-legend", "--plain", `cotal-daemon-worker-${workerTag}-*.service`]))
                .split("\n").filter(Boolean).map(line => line.trim().split(/\s+/, 1)[0]);
              if (workers.length !== 1) return false;
              const { stdout } = await exec("/usr/bin/journalctl", ["--user", "--unit", workers[0]!,
                "--output", "cat", "--no-pager"], { env: systemEnv, timeout: rollbackWait(5000) });
              return stdout.split("\n").some(line => line.includes(`machine daemon: hosted Manager move for ${name}. The replacement started.`));
            },
          });
        } catch (error) {
          proofFailed = true;
          throw error;
        } finally {
          try { await rollbackPhase("seat teardown", 100, async () => {
            try { await seats.stop(); }
            finally {
              try { await managerViaDaemon({ paths, timeoutMs: rollbackWait(10_000) }, { op: "managers-stop" }).catch(() => undefined); }
              finally { await seats.stop(); }
            }
          }); } catch (error) {
            if (!proofFailed) throw error;
            console.error("automatic rollback: seat teardown also failed");
          }
        }
        return;
      }
      const workerPids = async () => {
        const rows = await systemctl(["list-units", "--state=active", "--no-legend", "--plain", `cotal-daemon-worker-${workerTag}-*.service`]);
        const units = rows.split("\n").filter(Boolean).map(row => row.trim().split(/\s+/)[0]!);
        assert.equal(units.length, 1, `${manager} active rolling workers`);
        return Promise.all(units.map(async worker => Number(await systemctl(["show", worker, "--property=MainPID", "--value"]))));
      };
      if (testOpenCode) {
        const { startMockProvider } = await import('../../packages/workspace/smoke/live-conformance/mock-provider.js');
        const { resolveControlTarget } = await import('@cotal-ai/workspace');
        const { askManager } = await import('@cotal-ai/workspace/control');
        const { withIdpSessionDir } = await import('@cotal-ai/auth');
        const cwd = join(root, 'assignment'), workspace = daemonManagerRoot(name, daemonHome);
        const directories = sharedOpenCode ? [cwd, join(root, 'second')] : [cwd];
        // Release each tool call only after checking that worker's live Manager identity.
        const pending = new Map<string, (uid?: string) => void>();
        let closing = false;
        const provider = await startMockProvider(['gpt-6.2-sol'], sharedOpenCode ? async r => {
          if (closing || r.toolResult || !r.tools.includes('cotal_orientation') || r.tools.some(t => !t.startsWith('cotal_'))) return;
          const worker = ['alpha', 'bravo'].find(key => r.last.includes(`shared-job-${key}`));
          if (!worker || pending.has(worker)) return;
          const uid = await new Promise<string | undefined>(resolve => pending.set(worker, resolve));
          if (!uid) return;
          return { name: 'cotal_orientation', args: '{}' };
        } : undefined);
        const model = 'mock/gpt-6.2-sol';
        const config = join(home, '.config', 'cotal', 'config.json');
        const binary = realpathSync(join(userInfo().homedir, '.opencode/bin/opencode'));
        const nativePids = () => readdirSync('/proc').filter(p => {
          if (!/^\d+$/.test(p)) return false;
          try { return directories.includes(readlinkSync(`/proc/${p}/cwd`)) && readlinkSync(`/proc/${p}/exe`) === binary; }
          catch (e) { if (['ENOENT','EACCES','EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')) return false; throw e; }
        });
        const native = () => nativePids().length;
        try {
          assert.match((await exec(binary, ['--version'])).stdout.trim(), /^(opencode )?v?2\.4\.3$/);
          // The unit has a disposable HOME. Let its normal installer lookup find the guest binary there.
          const installerBin = join(home, '.opencode', 'bin');
          mkdirSync(installerBin, { recursive: true, mode: 0o700 });
          symlinkSync(binary, join(installerBin, 'opencode'));
          mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
          const settings = {headless:true, model, directories, ...(sharedOpenCode ? {admission:'open'} : {mode:'private'})};
          writeFileSync(config, JSON.stringify({connectors:{opencode:{managerHost:{workspace,space:name,settings}}}}), {flag:'wx',mode:0o600});
          const providerConfig = JSON.stringify({autoupdate:false,model,small_model:model,enabled_providers:['mock'],
            provider:{mock:{npm:'@ai-sdk/openai-compatible',name:'Mock',options:{baseURL:provider.url,apiKey:'fixture-only'},
              models:{'gpt-6.2-sol':{name:'Mock',tool_call:true,limit:{context:65536,output:2048}}}}}});
          for (const dir of directories) {
            mkdirSync(dir, { mode: 0o700 });
            writeFileSync(join(dir,'opencode.json'), providerConfig, {flag:'wx'});
          }
          const file = join(cwd,'result.mjs');
          if (privateOpenCode) writeFileSync(file, 'export const total = 0;\n', {flag:'wx'});
          const hosted = await start();
          const instanceId = hosted.instanceId;
          assert.ok(instanceId && hosted.pid);
          assert.equal(hosted.managerVersion, versions[0]);
          console.log('PASS installed service and pinned Manager unit active');
          const target = await withIdpSessionDir(daemonHome, () => resolveControlTarget({space:name},'control-caller-privileged',instanceId,{onRefusal:'throw',readOnly:true}));
          const call = (op:string, args?:Record<string,unknown>) => askManager({versionSkew:s=>s,roster:async()=>[]},name,target.server,op,args,target.auth,'owner',60_000,{instanceId});
          if (sharedOpenCode) {
            const workers = ['alpha', 'bravo'];
            const server = nativePids();
            assert.equal(server.length, 1, 'one shared server at boot');
            const inventory = async () => {
              const reply = await call('ps');
              assert.ok(reply.ok, `worker inventory refused: ${reply.code ?? 'unknown'}`);
              assert.ok(Array.isArray(reply.data), 'worker inventory unavailable');
              return reply.data as {name:string; lifecycleUid:string; cwd:string}[];
            };
            for (const [i, worker] of workers.entries()) {
              const reply = await call('start', {name:worker, agent:'opencode', cwd:directories[i], model, events:false,
                persona:{prompt:'Disposable arithmetic task.',subscribe:[],allowSubscribe:[],allowPublish:[],capabilities:[]},
                prompt:`shared-job-${worker}`});
              assert.ok(reply.ok, `shared launch refused: ${worker}`);
            }
            for (let i=0; i<240 && pending.size < 2; i++) await delay(125);
            assert.equal(pending.size, 2, 'two native requests');
            const seats = await inventory();
            assert.equal(seats.length, 2);
            assert.equal(new Set(seats.map(s => s.lifecycleUid)).size, 2);
            assert.deepEqual(nativePids(), server);
            console.log('PASS two workers on one original OpenCode 2.4.3 server');
            for (const [i, worker] of workers.entries()) {
              const seat = seats.find(s => s.name === worker);
              assert.ok(seat?.lifecycleUid && seat.cwd === directories[i], 'worker directory or lifecycle mismatch');
              pending.get(worker)!(seat.lifecycleUid);
              const output = `lifecycle UID: ${seat.lifecycleUid}`;
              const results = () => provider.requests().filter(r => r.toolResult && r.last.includes(`shared-job-${worker}`));
              for (let j=0; j<240 && !results().length; j++) await delay(125);
              assert.equal(results().length, 1, `tool result count: ${worker}`);
              assert.ok(results()[0]!.text.includes(output), `wrong worker identity: ${worker}`);
              assert.deepEqual(nativePids(), server);
              const stopped = await call('stop', {name:worker, graceful:true});
              assert.ok(stopped.ok && (stopped.data as {stopped?:boolean})?.stopped, 'shared stop unconfirmed');
              const remaining = await inventory();
              assert.deepEqual(remaining.map(s => s.name), workers.slice(i+1));
              if (i===0) assert.equal(remaining[0]?.lifecycleUid, seats.find(s => s.name === 'bravo')?.lifecycleUid);
              assert.deepEqual(nativePids(), server);
            }
            for (const worker of workers) {
              const calls = provider.requests().filter(r => r.last.includes(`shared-job-${worker}`));
              assert.equal(calls.filter(r => !r.toolResult).length, 1);
              assert.equal(calls.filter(r => r.toolResult).length, 1);
              assert.ok(calls.every(r => !r.text.includes(`shared-job-${worker === 'alpha' ? 'bravo' : 'alpha'}`)));
              assert.ok(!calls[0]!.tools.some(t => ['read','write','edit','patch','bash','shell'].includes(t)));
            }
            console.log('PASS two isolated results, second after first worker stopped');
            return;
          }
          const patchText = '*** Begin Patch\n*** Update File: result.mjs\n@@\n-export const total = 0;\n+export const total = 221;\n*** End Patch';
          const launched = await call('start',{name:'alpha',agent:'opencode',cwd,model,events:false,
            persona:{prompt:'Disposable module task.',subscribe:[],allowSubscribe:[],allowPublish:[],capabilities:[]},
            prompt:`module-check\nTOOL:patch:${JSON.stringify({patchText})}\n`});
          if (!launched.ok) console.log('SPAWN refused',['model','permission','scope','unavailable','connector','binary','directory','persona','role','incompatible','not found','trusted','denied'].filter(s=>launched.error?.toLowerCase().includes(s)).join(','));
          assert.ok(launched.ok, 'worker launch refused');
          for (let i=0;i<240 && readFileSync(file,'utf8')!=='export const total = 221;\n';i++) await delay(125);
          assert.equal(readFileSync(file,'utf8'),'export const total = 221;\n');
          assert.equal(provider.requests().filter(r=>!r.toolResult && r.last.includes('module-check') && r.tools.includes('patch')).length,1);
          assert.equal(native(),1);
          console.log('PASS one native OpenCode 2.4.3 process and one verified module edit');
          const stopped = await call('stop',{name:'alpha',graceful:true});
          assert.ok(stopped.ok && (stopped.data as {stopped?:boolean})?.stopped, 'worker stop unconfirmed');
          // Check native exit before Manager teardown, independently of the stop acknowledgement.
          const stopDeadline = Date.now() + 30_000;
          while (native() > 0 && Date.now() < stopDeadline) await delay(125);
          assert.equal(native(), 0, 'OpenCode remained after the worker stop');
          assert.ok(existsSync(`/proc/${hosted.pid}`), 'Manager exited before the worker stop check');
          console.log('PASS native worker stopped');
        } finally {
          closing = true;
          for (const release of pending.values()) release();
          try {
            await managerViaDaemon({paths},{op:'managers-stop'});
            if (sharedOpenCode) {
              for (let i=0; i<240 && native() > 0; i++) await delay(125);
              assert.equal(native(), 0, 'shared host remained after Manager shutdown');
              console.log('PASS no shared host after Manager shutdown');
            }
          } finally { await provider.close(); }
        }
        return;
      }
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
        const moveHere = async () => {
          const plan = (await cotal<{ digest: string; steps: { step: string; consent?: string; keepsAgents?: true }[] }>("repair"))!;
          const takeover = plan.steps.find(step => step.step === "service-owner");
          assert.equal(takeover?.consent, "takeover", `Repair's plan: ${JSON.stringify(plan.steps)}`);
          // This unit has a systemd override, so the plan must be the one that can run: it stops the Manager and says so.
          assert.equal(takeover?.keepsAgents, undefined, "a service with a systemd override can't be moved in place");
          await cotal("repair", ["--apply", plan.digest, "--yes"]);
        };
        // The service checks for an update about half a minute after it starts. Repair then changes nothing and asks to try again.
        for (let tries = 0; ; tries++) {
          try { await moveHere(); break; }
          catch (error) {
            if (tries === 5 || !String(error).includes("Wait for it to finish, then try again.")) throw error;
            console.log(`pnpm Repair, try ${tries + 1}: the service is busy`);
            await delay(1000);
          }
        }
      } else {
        await systemctl(["restart", unit]);
      }
      const after = { owner: await status(versions[1]), manager: (await start()).pid, workers: await workerPids() };
      console.log(`${manager} ${versions[1]} PIDs: ${JSON.stringify(after)}`);
      assert.notEqual(before.owner, after.owner, `${manager} daemon owner was replaced`);
      assert.notEqual(before.manager, after.manager, `${manager} Manager was replaced`);
      assert.notEqual(before.workers[0], after.workers[0], `${manager} worker was replaced`);
      await managerViaDaemon({ paths }, { op: "managers-stop" });
    }, env.COTAL_HOME, scriptsBlocked || testOpenCode || wakeRecovery || wakeRollback || wakeRollbackBaseline !== undefined ? env.COTAL_HOME : undefined, wakeRecovery || wakeRollback !== undefined);
  } catch (error) {
    cellFailed = true;
    const journal = await exec("/usr/bin/journalctl", ["--user", "--unit", unit, "--lines", "30", "--no-pager", "--output", "cat"], { env: systemEnv, timeout: 5000 })
      .then(result => result.stdout, () => "");
    if (journal.includes(`ENOENT: no such file or directory, lstat '${join(daemonHome, "daemon")}'`)) {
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
      const logPath = join(daemonManagerRoot(space, daemonHome), "manager.log");
      if (existsSync(logPath)) {
        const log = readFileSync(logPath, "utf8");
        const stages = [...log.matchAll(/manager startup: (requesting remote authority|activating registered instance|binding the service endpoint|reconciling predecessor goals)/g)];
        const last = stages.at(-1)?.[0];
        if (last) console.error(`${manager} Manager last startup stage: ${last}`);
        for (const diagnostic of ["AUTHORIZATION_VIOLATION", "ERR_MODULE_NOT_FOUND", "permission denied", "ECONNREFUSED", "failed-precondition", "ENOTDIR", "ENOENT", "invalid user-auth", "has no sign-in", "opencode harness needs opencode on PATH", "managerHost requires", "does not provide managerHost"]) {
          if (log.includes(diagnostic)) console.error(`${manager} Manager log: ${diagnostic}`);
        }
      }
    }
    throw error;
  } finally {
    const cleanupNative = async () => {
      if (!cleanupConfirmed) {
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
        if (explicitHome && paths.dir) rmSync(paths.dir, { recursive: true, force: true });
      }
    };
    try {
      try {
        if (wakeRollback) await rollbackPhase("native teardown", 120, cleanupNative);
        else await cleanupNative();
      } finally {
        await releaseDaemonHome?.();
      }
      cleanupConfirmed = true;
    } catch (error) {
      if (!cellFailed) throw error;
      console.error("automatic rollback: native teardown also failed");
    }
  }
  if (testOpenCode || wakeRecovery || wakeRollback !== undefined || wakeRollbackBaseline !== undefined) console.log('PASS isolated service removed');
  else if (!scriptsBlocked) console.log(superviseOnly ? `PASS ${label}: readiness refusal names the missing scope`
    : `PASS ${manager} global: systemd active, expected runtime, Manager answering, ${versions.join(" → ")}`);
}

async function prepareRollback() {
  mkdirSync(prepared, { mode: 0o700 });
  const cache = join(prepared, "npm-cache");
  const prefix = join(prepared, "release");
  const packEnv = { ...baseEnv, HOME: join(prepared, "pack-home"), npm_config_cache: cache };
  mkdirSync(packEnv.HOME, { mode: 0o700 });
  const packs = await rollbackPhase("candidate packing", 240, () => packInstalledServiceBuilds(repo, prepared, packEnv, [versions[0]]));
  await rollbackPhase("released archive and install", 360, () => installWakeRollbackRelease("0.250.0", prepared, prefix, packEnv));
  assertDirectNpmEntry(prefix);
  const registry = await installedServiceRegistry(packs, "0.250.0");
  try {
    await rollbackPhase("candidate reference install", 180, async () => {
      await exec("npm", ["install", "--global", "--prefix", join(prepared, "candidate-reference"), "--ignore-scripts", `--registry=${registry.url}`, `cotal-ai@${versions[0]}`], { env: packEnv, timeout: rollbackWait(180_000) });
      assertDirectNpmEntry(join(prepared, "candidate-reference"));
    });
  } finally { await registry.close(); }
  await rollbackPhase("released control and native cleanup", 540, () => runCell("npm", "https://registry.npmjs.org/", prefix));
  writeFileSync(join(prepared, "packs.json"), JSON.stringify({ version: versions[0], packs }), { flag: "wx", mode: 0o600 });
  console.log("PASS automatic rollback preparation: verified 0.250.0 served one real turn; both versions prepared");
}

async function preparedRollbackCell() {
  const { version, packs } = JSON.parse(readFileSync(join(prepared, "packs.json"), "utf8")) as {
    version: string; packs: Parameters<typeof installedServiceRegistry>[0];
  };
  assert.equal(version, versions[0], "the prepared candidate must match this checkout's fixture version");
  const registry = await installedServiceRegistry(packs, "0.250.0");
  try { await runCell("npm", registry.url, join(prepared, "release")); }
  finally { await registry.close(); }
}

let smokeFailed = false;
try {
  assert.ok(!/[\n\r"\\%]/.test(scratch), "use a scratch directory with no systemd quoting characters");
  const broker = process.env.NATS_SERVER_BIN ?? (await resolveNatsServer()).path;
  const tools = join(scratch, "tools");
  mkdirSync(tools);
  // The broker fixture uses PATH, while the shipped CLI resolves its normal runtime separately.
  symlinkSync(broker, join(tools, "nats-server"));
  process.env.PATH = `${tools}:${baseEnv.PATH}`;
  if (rollbackPrepare) {
    await rollbackPhase("preparation step", 1320, prepareRollback);
  } else if (wakeRollback) {
    const run = () => preparedRollbackCell();
    if (rollbackForward) await run();
    else await rollbackPhase(`rollback cell ${rollbackCell}`, rollbackCell === "B" ? 1445 : 1400, run);
  } else if (wakeRollbackBaseline !== undefined) {
    await runCell("npm", "https://registry.npmjs.org/");
  } else {
    const packEnv = { ...baseEnv, HOME: join(scratch, "pack-home") };
    mkdirSync(packEnv.HOME, { mode: 0o700 });
    console.log("Packing private service builds from this checkout");
    const packs = await packInstalledServiceBuilds(repo, scratch, packEnv, testOpenCode || wakeRecovery || wakeRollback ? [versions[0]] : [...versions]);
    const registry = await installedServiceRegistry(packs, wakeRollback);
    try {
      const failures: unknown[] = [];
      const cells: Cell[] = testOpenCode || wakeRecovery || wakeRollback ? ["npm"] : process.argv.includes("--script-blocked-only") ? ["npm-scripts-blocked"] : ["npm", "pnpm", "pnpm-supervise-only", "npm-scripts-blocked"];
      for (const label of cells) {
        try {
          await runCell(label, registry.url);
          if (label === "npm-scripts-blocked") await scriptBlockedUpgrade(registry.url);
        }
        catch (error) {
          failures.push(error);
          if (!cleanupConfirmed) break;
        }
      }
      if (failures.length) throw new AggregateError(failures, "installed Linux service smoke failed");
    } finally { await registry.close(); }
  }
} catch (error) {
  smokeFailed = true;
  if (rollbackCell && !rollbackProofStarted) console.error(rollbackCutNotReached(rollbackCell));
  throw error;
} finally {
  try {
    if (cleanupConfirmed) rmSync(scratch, { recursive: true, force: true });
    else console.error(`Native cleanup was not confirmed; fixture retained at ${scratch}`);
  } finally {
    if (wakeRollback) {
      const environment = await rollbackPhase("final user-manager check", 5, () => systemctl(["show-environment"])).catch(() => undefined);
      const count = environment?.split("\n").filter(line => line.startsWith("COTAL_HOME=")).length;
      console.log(`rollback user-manager COTAL_HOME lines=${count ?? "unreadable"}`);
      if (count !== 0 && !smokeFailed) process.exitCode = 1;
      if (count === 0 && !smokeFailed && cleanupConfirmed && rollbackCell === "A" && !rollbackForward)
        renameSync(`${measurement}.pending`, measurement);
    }
  }
}
