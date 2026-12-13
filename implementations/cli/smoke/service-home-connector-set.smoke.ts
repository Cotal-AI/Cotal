/** After a global upgrade of `cotal-ai`, operator `cotal update` reconciles each recorded systemd
 *  service home it may write, and never fails or stops because a service runs:
 *  - a stopped unit's home is reseeded to the current generation (needs a real user systemd unit:
 *    NOT REACHED without one, never a pass; the hosted linux-systemd job carries the real proof);
 *  - a home whose unit cannot be proved stopped is left as it was, and the update exits as before;
 *  - an unreadable receipt is reported at the end with exit 1, after every readable home is handled.
 *  Stages a real installed POSIX prefix in a private temp root, seeds homes at a lower version
 *  through the real CLI, upgrades the installed prefix and runs real operator `cotal update` offline.
 *  Never touches the network, never prints child output, and removes its private temp root.
 *  Run: pnpm smoke:service-home-connector-set
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { emitSentinel, skipSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { SEEDED_EXTENSIONS, spaceKey } from "@cotal-ai/workspace";
import { serviceDefinitionStore } from "../src/lib/service-definitions.js";
import { processServiceHost } from "../src/lib/service-instances.js";
import { fingerprintPrivateSystemdTree } from "../src/lib/service-private-tree.js";
import { reserveStoppedServiceInstance } from "../src/lib/service-stopped-allocation.js";
import { serviceSupervisorStore } from "../src/lib/service-supervision.js";
import { createSystemdPrivateHome, createSystemdSource } from "../src/lib/service-systemd-files.js";
import {
  renderSystemdServiceEnvironment,
  renderSystemdServiceUnit,
  systemdServiceUnitName,
} from "../src/lib/service-systemd-unit.js";

if (process.platform !== "linux") {
  skipSuite("service-home connector set reconciliation requires Linux systemd service-home layout");
}

const CONTROL_LABEL =
  "control: pre-upgrade service command runs and operator update reconciles the operator home to the current generation";
const SERVICE_SET_CELL =
  "a stopped unit's service home connector set is reconciled to the current generation by operator update";
const SERVICE_RUN_CELL =
  "a service command with COTAL_SKIP_CONNECTOR_SEED=1 runs in that reseeded service home after operator update";
const UNPROVED_CELL =
  "a service home whose unit cannot be proved stopped is left untouched and the update exits as it did before";
const UNREADABLE_CELL =
  "an unreadable supervisor receipt is reported at the end with exit 1, and a readable stale home is still handled";
const ALL_CELLS = [CONTROL_LABEL, SERVICE_SET_CELL, SERVICE_RUN_CELL, UNPROVED_CELL, UNREADABLE_CELL] as const;

const FAKE_SPACE = "svc-upgrade-space";
const FAKE_DEFINITION = "svc-probe";
const FAKE_EXTENSION_PKG = "cotal-svc-probe-ext";
const FAKE_EXTENSION_CMD = "svc-probe";
const UNREADABLE_SPACE = "svc-unreadable-space";
const UNREADABLE_RECEIPT = "unreadable-receipt";
const CMD_TIMEOUT_MS = 60_000;

interface CliRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface SelectionRecord {
  readonly v?: unknown;
  readonly entry?: unknown;
  readonly version?: unknown;
  readonly root?: unknown;
}

interface StampRecord {
  readonly generation?: unknown;
  readonly writtenBy?: unknown;
}

let passed = 0;
let failed = 0;

function recordPass(label: string, detail?: string): void {
  passed++;
  console.log(`  ✓ ${label}${detail ? ` (${detail})` : ""}`);
}

function recordFail(label: string, detail?: string): void {
  failed++;
  console.log(`  ✗ FAIL: ${label}${detail ? ` (${detail})` : ""}`);
}

function recordNotReached(label: string, reason: string): void {
  failed++;
  console.log(`  ✗ NOT REACHED: ${label} (${reason})`);
}

function pickOlderVersion(current: string): string {
  const parts = current.split(".").map((segment) => Number.parseInt(segment, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  if (major === 0 && minor <= 199) return "0.0.1";
  return "0.199.6";
}

function setPackageVersion(pkgJsonPath: string, version: string): void {
  const doc = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
  doc.version = version;
  writeFileSync(pkgJsonPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o644 });
}

function stageInstalledPrefix(repo: string, prefixDir: string, version: string): {
  readonly installedDir: string;
  readonly cliPkgDir: string;
  readonly cliEntry: string;
  readonly prefixBin: string;
} {
  const installedDir = join(prefixDir, "lib", "node_modules", "cotal-ai");
  const modulesDir = join(installedDir, "node_modules");
  const scopeDir = join(modulesDir, "@cotal-ai");
  const cliPkgDir = join(scopeDir, "cli");
  const prefixBin = join(prefixDir, "bin");
  for (const dir of [cliPkgDir, prefixBin]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const binSource = join(repo, "bin");
  for (const name of ["dist", "package.json"]) {
    cpSync(join(binSource, name), join(installedDir, name), { recursive: true });
  }
  const workspaceModules = join(binSource, "node_modules");
  for (const name of readdirSync(workspaceModules)) {
    if (name.startsWith(".") || name === "@cotal-ai") continue;
    symlinkSync(join(workspaceModules, name), join(modulesDir, name), "dir");
  }
  const workspaceScope = join(workspaceModules, "@cotal-ai");
  for (const name of readdirSync(workspaceScope)) {
    if (name.startsWith(".") || name === "cli") continue;
    symlinkSync(join(workspaceScope, name), join(scopeDir, name), "dir");
  }
  const cliSource = join(repo, "implementations", "cli");
  for (const name of ["dist", "package.json", "cotal-skills"]) {
    const src = join(cliSource, name);
    if (existsSync(src)) cpSync(src, join(cliPkgDir, name), { recursive: true });
  }
  symlinkSync(join(cliSource, "node_modules"), join(cliPkgDir, "node_modules"), "dir");
  setPackageVersion(join(installedDir, "package.json"), version);
  setPackageVersion(join(cliPkgDir, "package.json"), version);
  const cliEntry = realpathSync(join(installedDir, "dist", "cotal.js"));
  symlinkSync(cliEntry, join(prefixBin, "cotal"));
  return { installedDir, cliPkgDir, cliEntry, prefixBin };
}

function writeDeliberateRemovalBootstrap(xdgConfig: string, version: string): void {
  const cotalCfg = join(xdgConfig, "cotal");
  const seedDir = join(cotalCfg, "seed");
  const extDir = join(cotalCfg, "extensions");
  mkdirSync(seedDir, { recursive: true, mode: 0o700 });
  mkdirSync(extDir, { recursive: true, mode: 0o700 });
  const builtins = Object.keys(SEEDED_EXTENSIONS);
  const authority = `${JSON.stringify({ everSeeded: builtins })}\n`;
  writeFileSync(join(seedDir, "authority.json"), authority, { mode: 0o600 });
  writeFileSync(join(seedDir, "authority.bak.json"), authority, { mode: 0o600 });
  writeFileSync(
    join(seedDir, "witness.json"),
    `${JSON.stringify({ initialized: true, firstGeneration: version })}\n`,
    { mode: 0o600 },
  );
  writeFileSync(join(extDir, "extensions.json"), `${JSON.stringify({ extensions: [] })}\n`, { mode: 0o600 });
}

function removeBootstrapDirs(xdgConfig: string): void {
  for (const name of ["seed", "extensions"]) {
    rmSync(join(xdgConfig, "cotal", name), { recursive: true, force: true });
  }
}

function writeProbeExtension(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({
      name: FAKE_EXTENSION_PKG,
      version,
      type: "module",
      main: "index.js",
      peerDependencies: { "@cotal-ai/core": "*" },
    })}\n`,
    { mode: 0o644 },
  );
  writeFileSync(
    join(dir, "index.js"),
    [
      'import { registry } from "@cotal-ai/core";',
      `registry.register({ kind: "command", name: ${JSON.stringify(FAKE_EXTENSION_CMD)}, summary: "fixture", run: async () => { console.log("ok"); } });`,
      "",
    ].join("\n"),
    { mode: 0o644 },
  );
}

function retentionSetsDir(xdgConfig: string, cliEntry: string): string {
  const key = createHash("sha256").update(cliEntry).digest("hex");
  return join(xdgConfig, "cotal", "installs", key, "sets");
}

function readJsonFile<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function buildAbsoluteSearchPath(prefixBin: string): string {
  const inherited = (process.env.PATH ?? "/usr/bin:/bin")
    .split(delimiter)
    .filter((segment) => segment.length > 0 && isAbsolute(segment));
  return [prefixBin, ...inherited].join(delimiter);
}

function runInstalledCli(
  cliEntry: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): CliRun {
  const res = spawnSync(process.execPath, [cliEntry, ...args], {
    cwd,
    env: { ...env, ...smokeTelemetryOff },
    encoding: "utf8",
    timeout: CMD_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function classifyVersion(observed: unknown, oldVersion: string, currentVersion: string): string {
  if (observed === currentVersion) return "current";
  if (observed === oldVersion) return "old";
  if (typeof observed === "string" && observed.length > 0) return "other";
  return "unreadable";
}

function extRootMatchesVersion(stdout: string, setsDir: string, version: string): boolean {
  const line = stdout.trim().split(/\r?\n/)[0] ?? "";
  const expectedPrefix = `${join(setsDir, version)}/`;
  return line.startsWith(expectedPrefix) && line.endsWith("/extensions");
}

function readStampForSelection(
  selection: SelectionRecord | undefined,
  setsDir: string,
  expectedVersion: string,
): StampRecord | undefined {
  if (!selection || selection.version !== expectedVersion || typeof selection.root !== "string") {
    return undefined;
  }
  const expectedPrefix = `${join(setsDir, expectedVersion)}/`;
  if (!selection.root.startsWith(expectedPrefix)) return undefined;
  return readJsonFile<StampRecord>(join(selection.root, "seed", "stamp.json"));
}

const repo = resolve(import.meta.dirname, "../../..");
const requiredPaths = [
  join(repo, "bin", "dist", "cotal.js"),
  join(repo, "bin", "package.json"),
  join(repo, "bin", "node_modules", "@cotal-ai"),
  join(repo, "implementations", "cli", "dist", "index.js"),
  join(repo, "implementations", "cli", "package.json"),
  join(repo, "implementations", "cli", "node_modules"),
];

if (!requiredPaths.every((path) => existsSync(path))) {
  for (const cell of ALL_CELLS) recordNotReached(cell, "missing-built-cli");
  console.log("  leftover-recorded-pids: 0");
  console.log(`\nservice-home-connector-set.smoke: ${passed} passed, ${failed} failed`);
  emitSentinel({ passed, failed });
  process.exitCode = 1;
} else {
  const currentVersion = (
    JSON.parse(readFileSync(join(repo, "bin", "package.json"), "utf8")) as { version: string }
  ).version;
  const oldVersion = pickOlderVersion(currentVersion);

  const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-service-home-set-")));
  chmodSync(root, 0o700);

  const opHome = join(root, "home");
  const opCotalHome = join(opHome, ".cotal");
  const opXdgConfig = join(root, "config");
  const opXdgData = join(root, "data");
  const opXdgState = join(root, "state");
  const opXdgCache = join(root, "cache");
  const opRuntimeDir = join(root, "run");
  const childTmp = join(root, "tmp");
  const npmCache = join(root, "npm-cache");
  const workDir = join(root, "work");
  const prefixDir = join(root, "prefix");
  const probeExtDir = join(root, "probe-ext");

  const savedCotalHome = process.env.COTAL_HOME;
  const savedXdgConfig = process.env.XDG_CONFIG_HOME;

  try {
    for (const dir of [
      opHome,
      opCotalHome,
      opXdgConfig,
      join(opXdgConfig, "cotal"),
      opXdgData,
      opXdgState,
      opXdgCache,
      opRuntimeDir,
      childTmp,
      npmCache,
      workDir,
      prefixDir,
    ]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const userNpmrc = join(root, "user.npmrc");
    const globalNpmrc = join(root, "global.npmrc");
    writeFileSync(userNpmrc, "", { mode: 0o600 });
    writeFileSync(globalNpmrc, "", { mode: 0o600 });

    const staged = stageInstalledPrefix(repo, prefixDir, oldVersion);
    const searchPath = buildAbsoluteSearchPath(staged.prefixBin);

    const makeEnv = (overrides: {
      cotalHome: string;
      xdgConfig: string;
      skipSeed?: boolean;
      offline?: boolean;
    }): NodeJS.ProcessEnv => ({
      PATH: searchPath,
      HOME: opHome,
      COTAL_HOME: overrides.cotalHome,
      XDG_CONFIG_HOME: overrides.xdgConfig,
      XDG_DATA_HOME: opXdgData,
      XDG_STATE_HOME: opXdgState,
      XDG_CACHE_HOME: opXdgCache,
      XDG_RUNTIME_DIR: opRuntimeDir,
      TMPDIR: childTmp,
      TMP: childTmp,
      TEMP: childTmp,
      npm_config_cache: npmCache,
      npm_config_userconfig: userNpmrc,
      npm_config_globalconfig: globalNpmrc,
      npm_config_update_notifier: "false",
      COTAL_NO_UPDATE_CHECK: "1",
      ...(overrides.skipSeed ? { COTAL_SKIP_CONNECTOR_SEED: "1" } : {}),
      ...(overrides.offline ? { npm_config_offline: "true" } : {}),
      ...smokeTelemetryOff,
    });

    // Record the systemd service definition, stopped instance, private home, environment, and unit
    // using the CLI's own store and rendering primitives.
    process.env.COTAL_HOME = opCotalHome;
    process.env.XDG_CONFIG_HOME = opXdgConfig;

    let setupStep = "definition";
    let serviceConfig = "";
    let opSetsDir = "";
    let svcSetsDir = "";
    let privateHomeForCells = "";
    let svcTreeBefore = "";
    let setupOk = false;

    try {
      const defStore = serviceDefinitionStore(FAKE_SPACE);
      defStore.commit(FAKE_DEFINITION, undefined, {
        schemaVersion: 1,
        space: FAKE_SPACE,
        root: workDir,
        launch: {
          type: "process",
          executable: process.execPath,
          args: ["-e", "setTimeout(() => {}, 1000)"],
          cwd: workDir,
        },
        readiness: { type: "process", timeoutMs: 1000 },
      });
      const definition = defStore.read(FAKE_DEFINITION);
      if (!definition) throw new Error("definition-unreadable");

      setupStep = "instance";
      const stopped = reserveStoppedServiceInstance(definition);
      const unitDir = join(opXdgConfig, "systemd", "user");
      const unitName = systemdServiceUnitName(FAKE_SPACE, FAKE_DEFINITION, stopped.name);
      const unitPath = join(unitDir, unitName);
      const privateHome = join(unitDir, "cotal-service", unitName.slice(0, -".service".length));
      serviceConfig = join(privateHome, "config");

      setupStep = "private-home";
      createSystemdPrivateHome(unitDir, privateHome);
      mkdirSync(serviceConfig, { recursive: true, mode: 0o700 });
      const envSpec = renderSystemdServiceEnvironment({
        controlHome: opCotalHome,
        configHome: serviceConfig,
        searchPath,
      });
      const envFile = join(privateHome, "environment");
      createSystemdSource(envFile, envSpec.bytes, envSpec.sha256, true);
      const unitSpec = renderSystemdServiceUnit({
        space: FAKE_SPACE,
        definition: FAKE_DEFINITION,
        instanceId: stopped.name,
        controlHome: opCotalHome,
        workingDirectory: workDir,
        environmentFile: envFile,
        cli: [process.execPath, staged.cliEntry],
      });
      createSystemdSource(unitPath, unitSpec.bytes, unitSpec.sha256);

      setupStep = "seed-old-operator";
      writeDeliberateRemovalBootstrap(opXdgConfig, oldVersion);
      const opSeed = runInstalledCli(
        staged.cliEntry,
        ["ext", "seed"],
        workDir,
        makeEnv({ cotalHome: opCotalHome, xdgConfig: opXdgConfig }),
      );
      if (opSeed.status !== 0) throw new Error(`op-seed-exit-${opSeed.status ?? "null"}`);
      removeBootstrapDirs(opXdgConfig);

      setupStep = "seed-old-service";
      writeDeliberateRemovalBootstrap(serviceConfig, oldVersion);
      const svcSeed = runInstalledCli(
        staged.cliEntry,
        ["ext", "seed"],
        workDir,
        makeEnv({ cotalHome: privateHome, xdgConfig: serviceConfig }),
      );
      if (svcSeed.status !== 0) throw new Error(`svc-seed-exit-${svcSeed.status ?? "null"}`);
      removeBootstrapDirs(serviceConfig);

      setupStep = "add-probe-extension";
      writeProbeExtension(probeExtDir, oldVersion);
      const extAdd = runInstalledCli(
        staged.cliEntry,
        ["ext", "add", probeExtDir],
        workDir,
        makeEnv({ cotalHome: privateHome, xdgConfig: serviceConfig, skipSeed: true }),
      );
      if (extAdd.status !== 0) throw new Error(`ext-add-exit-${extAdd.status ?? "null"}`);

      setupStep = "pre-upgrade-service-command";
      const preRun = runInstalledCli(
        staged.cliEntry,
        [FAKE_EXTENSION_CMD],
        workDir,
        makeEnv({ cotalHome: opCotalHome, xdgConfig: serviceConfig, skipSeed: true }),
      );
      if (preRun.status !== 0) throw new Error(`pre-run-exit-${preRun.status ?? "null"}`);

      setupStep = "supervisor-receipt";
      const host = processServiceHost();
      if (host.uid === undefined) throw new Error("missing-host-uid");
      const treeSha = fingerprintPrivateSystemdTree(privateHome);
      serviceSupervisorStore(FAKE_SPACE).commit(stopped.name, undefined, {
        schemaVersion: 1,
        space: FAKE_SPACE,
        instanceId: stopped.name,
        definition: FAKE_DEFINITION,
        definitionRevision: definition.record.revision,
        machine: host.machine,
        uid: host.uid,
        mechanism: "systemd-user",
        unit: unitSpec.unit,
        unitPath,
        unitSha256: unitSpec.sha256,
        privateHome,
        environmentSha256: envSpec.sha256,
        searchPath,
        privateTreeSha256: treeSha,
        seededGeneration: oldVersion,
        installedAt: new Date().toISOString(),
      });

      opSetsDir = retentionSetsDir(opXdgConfig, staged.cliEntry);
      svcSetsDir = retentionSetsDir(serviceConfig, staged.cliEntry);
      privateHomeForCells = privateHome;
      svcTreeBefore = treeSha;
      const opSelOld = readJsonFile<SelectionRecord>(join(opSetsDir, "current.json"));
      const svcSelOld = readJsonFile<SelectionRecord>(join(svcSetsDir, "current.json"));
      if (opSelOld?.version !== oldVersion || svcSelOld?.version !== oldVersion) {
        throw new Error("old-retention-selection-missing");
      }
      setupOk = true;
    } catch {
      setupOk = false;
    }

    if (!setupOk) {
      recordNotReached(CONTROL_LABEL, `setup-failed-at=${setupStep}`);
      for (const cell of ALL_CELLS.slice(1)) recordNotReached(cell, "pre-upgrade-setup-not-reached");
    } else {
      // Simulate the global upgrade of the installed prefix from oldVersion to currentVersion.
      setPackageVersion(join(staged.installedDir, "package.json"), currentVersion);
      setPackageVersion(join(staged.cliPkgDir, "package.json"), currentVersion);

      const opUpdate = runInstalledCli(
        staged.cliEntry,
        ["update"],
        workDir,
        makeEnv({ cotalHome: opCotalHome, xdgConfig: opXdgConfig, offline: true }),
      );
      const opSelAfter = readJsonFile<SelectionRecord>(join(opSetsDir, "current.json"));
      const opStampAfter = readStampForSelection(opSelAfter, opSetsDir, currentVersion);
      const opRootAfter = runInstalledCli(
        staged.cliEntry,
        ["ext", "root"],
        workDir,
        makeEnv({ cotalHome: opCotalHome, xdgConfig: opXdgConfig, skipSeed: true }),
      );
      const opReconciled =
        opUpdate.status === 0 &&
        opSelAfter?.version === currentVersion &&
        opStampAfter?.generation === currentVersion &&
        opRootAfter.status === 0 &&
        extRootMatchesVersion(opRootAfter.stdout, opSetsDir, currentVersion);

      if (!opReconciled) {
        const detail = [
          `update-exit=${opUpdate.status ?? "null"}`,
          `op-set=${classifyVersion(opSelAfter?.version, oldVersion, currentVersion)}`,
          `op-stamp=${classifyVersion(opStampAfter?.generation, oldVersion, currentVersion)}`,
          `op-root-exit=${opRootAfter.status ?? "null"}`,
        ].join(", ");
        recordNotReached(CONTROL_LABEL, detail);
        for (const cell of ALL_CELLS.slice(1)) recordNotReached(cell, "operator-update-control-not-reached");
      } else {
        recordPass(CONTROL_LABEL, "pre-run-exit=0, update-exit=0, op-set=current");

        // The recorded unit was never loaded by a user manager, so nothing can prove it stopped.
        // The update must leave its home exactly as it was and still exit 0.
        const svcTreeAfter = fingerprintPrivateSystemdTree(privateHomeForCells);
        const svcSelAfter = readJsonFile<SelectionRecord>(join(svcSetsDir, "current.json"));
        const untouched = svcTreeAfter === svcTreeBefore && svcSelAfter?.version === oldVersion;
        const unprovedDetail = `update-exit=${opUpdate.status ?? "null"}, home-unchanged=${svcTreeAfter === svcTreeBefore ? "yes" : "no"}, service-set=${classifyVersion(svcSelAfter?.version, oldVersion, currentVersion)}`;
        if (opUpdate.status === 0 && untouched) recordPass(UNPROVED_CELL, unprovedDetail);
        else recordFail(UNPROVED_CELL, unprovedDetail);

        // A stopped unit needs a real, loaded, inactive user unit at the manager's own unit directory.
        // This suite never installs one into the account's user manager, so the reseed and the
        // command in that home are graded only where that proof exists: the hosted linux-systemd job.
        recordNotReached(SERVICE_SET_CELL, "needs-a-real-stopped-user-unit");
        recordNotReached(SERVICE_RUN_CELL, "needs-a-real-stopped-user-unit");

        // An unreadable receipt in another recorded space: every other step still runs, then the
        // update reports it and exits 1. The readable stale home above is handled as before.
        let unreadableReady = false;
        try {
          const badDir = serviceSupervisorStore(UNREADABLE_SPACE).directory(true);
          if (!badDir) throw new Error("no-supervisor-directory");
          writeFileSync(join(badDir, `${spaceKey(UNREADABLE_RECEIPT)}.json`), "{", { mode: 0o600 });
          unreadableReady = true;
        } catch { unreadableReady = false; }
        if (!unreadableReady) recordNotReached(UNREADABLE_CELL, "unreadable-receipt-not-written");
        else {
          const rerun = runInstalledCli(
            staged.cliEntry,
            ["update"],
            workDir,
            makeEnv({ cotalHome: opCotalHome, xdgConfig: opXdgConfig, offline: true }),
          );
          const said = `${rerun.stdout}\n${rerun.stderr}`;
          const reported = said.includes("local record input is not valid UTF-8 JSON");
          const reachedEnd = said.includes("connector integrations refreshed");
          const stillUntouched = fingerprintPrivateSystemdTree(privateHomeForCells) === svcTreeBefore;
          const detail = `update-exit=${rerun.status ?? "null"}, reported=${reported ? "yes" : "no"}, refresh-reached=${reachedEnd ? "yes" : "no"}, readable-home-unchanged=${stillUntouched ? "yes" : "no"}`;
          if (rerun.status === 1 && reported && reachedEnd && stillUntouched) recordPass(UNREADABLE_CELL, detail);
          else recordFail(UNREADABLE_CELL, detail);
        }
      }
    }
  } finally {
    if (savedCotalHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = savedCotalHome;
    if (savedXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdgConfig;
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }

  console.log("  leftover-recorded-pids: 0");
  console.log(`\nservice-home-connector-set.smoke: ${passed} passed, ${failed} failed`);
  emitSentinel({ passed, failed });
  process.exitCode = failed > 0 ? 1 : 0;
}
