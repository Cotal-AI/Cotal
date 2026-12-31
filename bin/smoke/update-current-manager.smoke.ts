import "../../implementations/cli/smoke/update-isolation.js";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createRegistry } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { acquireLock } from "@cotal-ai/workspace";
import { daemonPaths } from "../daemon/endpoint.js";
import { holdLifetime } from "../daemon/lifetime.js";
import { systemNode } from "../daemon/service-node.js";

async function reclaimPreviousStages(prefix: string, entry: string, version: string, runUpdate: (...args: string[]) => Promise<string>): Promise<void> {
  const key = createHash("sha256").update(entry).digest("hex");
  const sets = join(prefix, "installs", key, "sets");
  const selected = join(sets, version, "cotal");
  const previous = join(sets, "0.0.0-test", "cotal");
  const foreign = join(prefix, "installs", "f".repeat(64), "sets", "0.0.0-test", "cotal");
  const outside = join(dirname(dirname(prefix)), "outside-config/cotal");
  const linkAlias = join(dirname(dirname(prefix)), "config-alias/cotal");
  const unprotectedAlias = join(dirname(dirname(prefix)), "unprotected-alias/cotal");
  const outsideAlias = join(dirname(dirname(prefix)), "outside-alias/cotal");
  for (const alias of [linkAlias, unprotectedAlias, outsideAlias]) mkdirSync(dirname(alias), { recursive: true, mode: 0o700 });
  symlinkSync(prefix, linkAlias);
  symlinkSync(prefix, unprotectedAlias);
  chmodSync(dirname(unprotectedAlias), 0o777);
  symlinkSync(outside, outsideAlias);
  mkdirSync(selected, { recursive: true, mode: 0o700 });
  renameSync(join(prefix, "seed"), join(selected, "seed"));
  const ordinaryName = ".extensions.stage-Mn5678", stageName = ".extensions.stage-Kl1234.ready";
  const plantStages = (root: string) => {
    const ordinary = join(root, ordinaryName), ready = join(root, stageName);
    mkdirSync(join(ordinary, "config/cotal/extensions"), { recursive: true, mode: 0o700 });
    writeFileSync(join(ordinary, "config/cotal/extensions/package.json"), "{}");
    mkdirSync(ready, { recursive: true, mode: 0o755 });
    writeFileSync(join(ready, "package.json"), "{}");
    return { ordinary, ready };
  };
  for (const root of [previous, prefix, foreign, outside]) {
    const path = join(root, "extensions");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "package.json"), "{}");
    plantStages(root);
  }
  // A plain update removes an older set once it has shown that no process uses it, so this one gets a holder.
  const olderSet = dirname(previous);
  mkdirSync(join(olderSet, "holders"), { mode: 0o700 });
  writeFileSync(join(olderSet, "holders-v1.json"), '{"v":1}\n', { mode: 0o600 });
  writeFileSync(join(olderSet, "holders/seat.json"), JSON.stringify({ v: 1, manager: "local", agent: "seat" }), { mode: 0o600 });
  const collectPaths = (dir: string): string[] => [dir, ...readdirSync(dir).sort().flatMap(name => {
    const child = join(dir, name);
    return lstatSync(child).isDirectory() ? collectPaths(child) : [child];
  })];
  const outsidePaths = collectPaths(outside), foreignPaths = collectPaths(foreign);
  const watchedPaths = [...outsidePaths, ...foreignPaths];
  const nowSec = Math.floor(Date.now() / 1000);
  const resetTimes = () => {
    for (const path of watchedPaths) if (!lstatSync(path).isSymbolicLink()) utimesSync(path, nowSec - 120, nowSec - 60);
  };
  resetTimes();
  const statPaths = (paths: string[], includeDirAtime = true) => paths.map(path => {
    const stat = lstatSync(path, { bigint: true });
    return {
      path, mode: stat.mode, uid: stat.uid, gid: stat.gid, size: stat.size, ino: stat.ino,
      ...(includeDirAtime || !stat.isDirectory() ? { atimeNs: stat.atimeNs } : {}),
      mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs,
    };
  });
  const publishSnapshot = (snapshot: string) => {
    // A connector write publishes a new copy beside the old one and frees the old one, so name the selected copy.
    const recorded = join(sets, "current.json");
    const root = existsSync(recorded) ? JSON.parse(readFileSync(recorded, "utf8")).root as string : selected;
    const data = JSON.stringify({ v: 1, entry, version, root, snapshot });
    for (const path of [join(sets, "current.json"), join(sets, version, "selection.json")]) writeFileSync(path, data, { mode: 0o600 });
  };
  const publish = (root: string) => publishSnapshot(join(root, ".update-snapshot-Kl1234"));
  const current = async () => assert.match(await runUpdate("--self"), /installed package closure is current\. No connector reconciliation was run\./);
  try {
    for (const [label, snapshot] of [
      ["outside config", join(outside, ".update-snapshot-Kl1234")],
      ["dotdot path", `${outside}/../../config/cotal/.update-snapshot-Kl1234`],
      ["foreign installation set", join(foreign, ".update-snapshot-Kl1234")],
      ["unprotected alias chain", join(unprotectedAlias, ".update-snapshot-Kl1234")],
      ["alias to outside folder", join(outsideAlias, ".update-snapshot-Kl1234")],
    ] as const) {
      const beforeSelf = statPaths(watchedPaths);
      publishSnapshot(snapshot);
      await current();
      assert.deepEqual(statPaths(watchedPaths), beforeSelf, `${label} (--self): nothing outside this installation is read, changed or removed`);
      assert.equal(collectPaths(outside).length + collectPaths(foreign).length, watchedPaths.length, `${label} (--self): no entry created outside this installation`);
      for (const root of [previous, prefix, foreign, outside]) {
        assert.ok(existsSync(join(root, ordinaryName)) && existsSync(join(root, stageName)), `${label} (--self): nothing is reclaimed`);
      }
      const beforePlainOutside = statPaths(outsidePaths), beforePlainForeign = statPaths(foreignPaths, false);
      await runUpdate();
      assert.deepEqual(statPaths(outsidePaths), beforePlainOutside, `${label} (plain): nothing outside the config folder is read, changed or removed`);
      assert.deepEqual(statPaths(foreignPaths, false), beforePlainForeign, `${label} (plain): nothing in another installation is read, changed or removed`);
      assert.equal(collectPaths(outside).length + collectPaths(foreign).length, watchedPaths.length, `${label} (plain): no entry created outside this installation`);
      resetTimes();
      for (const root of [previous, prefix, foreign, outside]) {
        assert.ok(existsSync(join(root, ordinaryName)) && existsSync(join(root, stageName)), `${label} (plain): nothing is reclaimed`);
      }
    }
  } finally { chmodSync(dirname(unprotectedAlias), 0o700); }
  const statLink = () => {
    const stat = lstatSync(linkAlias, { bigint: true });
    return { isLink: stat.isSymbolicLink(), target: readlinkSync(linkAlias), mode: stat.mode, uid: stat.uid, gid: stat.gid, ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
  };
  const beforeAliasLink = statLink();
  assert.equal(beforeAliasLink.isLink && beforeAliasLink.target === prefix, true);
  const beforeAliasSelf = statPaths(watchedPaths);
  publishSnapshot(join(linkAlias, ".update-snapshot-Kl1234"));
  await current();
  assert.ok(!existsSync(join(prefix, ordinaryName)) && !existsSync(join(prefix, stageName)), "protected config alias (--self): reclaims top-level legacy stages in the real config folder");
  assert.equal(readFileSync(join(prefix, "extensions", "package.json"), "utf8"), "{}", "protected config alias (--self): keeps installed top-level extensions");
  assert.deepEqual(statLink(), beforeAliasLink, "protected config alias (--self): leaves the symbolic link untouched");
  assert.deepEqual(statPaths(watchedPaths), beforeAliasSelf, "protected config alias (--self): nothing outside the config folder is read, changed or removed");
  assert.equal(collectPaths(outside).length + collectPaths(foreign).length, watchedPaths.length, "protected config alias (--self): no entry created outside this installation");
  assert.ok(existsSync(join(previous, ordinaryName)) && existsSync(join(previous, stageName)), "protected config alias (--self): leaves unselected version sets untouched");
  plantStages(prefix);
  const beforeAliasPlainOutside = statPaths(outsidePaths), beforeAliasPlainForeign = statPaths(foreignPaths, false);
  await runUpdate();
  assert.ok(!existsSync(join(prefix, ordinaryName)) && !existsSync(join(prefix, stageName)), "protected config alias (plain): reclaims top-level legacy stages in the real config folder");
  assert.equal(readFileSync(join(prefix, "extensions", "package.json"), "utf8"), "{}");
  assert.deepEqual(statLink(), beforeAliasLink, "protected config alias (plain): leaves the symbolic link untouched");
  assert.deepEqual(statPaths(outsidePaths), beforeAliasPlainOutside, "protected config alias (plain): nothing outside the config folder is read, changed or removed");
  assert.deepEqual(statPaths(foreignPaths, false), beforeAliasPlainForeign, "protected config alias (plain): nothing in another installation is read, changed or removed");
  assert.equal(collectPaths(outside).length + collectPaths(foreign).length, watchedPaths.length, "protected config alias (plain): no entry created outside this installation");
  assert.ok(existsSync(join(previous, ordinaryName)) && existsSync(join(previous, stageName)), "protected config alias (plain): leaves unselected version sets untouched");
  plantStages(prefix);
  for (const root of [previous, prefix]) {
    const ordinary = join(root, ordinaryName), ready = join(root, stageName);
    assert.ok(existsSync(ordinary) && existsSync(ready), "cleanup does not guess an unselected source");
    publish(root);
    const writer = acquireLock(join(root, ".extensions.lock"), { label: "smoke previous extension writer" });
    try {
      await current();
      assert.ok(existsSync(ordinary) && existsSync(ready), "cleanup leaves previous stages with a live writer");
    } finally { writer.release(); }
    const journal = join(root, ".extensions-promotion.json");
    writeFileSync(journal, "{}", { mode: 0o600 });
    await current();
    assert.ok(existsSync(ordinary) && existsSync(ready), "cleanup leaves previous stages with a promotion journal");
    rmSync(journal);
    await current();
    assert.ok(!existsSync(ordinary) && !existsSync(ready), "current self-update removes previous unpublished stages");
    assert.equal(readFileSync(join(root, "extensions", "package.json"), "utf8"), "{}", "cleanup keeps the previous installed extensions");
    const selectedNow = JSON.parse(readFileSync(join(sets, "current.json"), "utf8")).root as string;
    assert.ok(existsSync(join(selectedNow, "seed/stamp.json")), "cleanup keeps the selected seed inventory");
    plantStages(root);
    await runUpdate();
    assert.ok(!existsSync(ordinary) && !existsSync(ready), "plain update also removes previous unpublished stages");
    assert.equal(readFileSync(join(root, "extensions", "package.json"), "utf8"), "{}");
  }
  const activeRoot = JSON.parse(readFileSync(join(sets, "current.json"), "utf8")).root as string;
  const selectedStages = plantStages(activeRoot);
  publish(activeRoot);
  await runUpdate();
  // An update that writes connectors publishes a new copy (seed and extensions only) and retires the old one whole
  // once nothing holds it. Either way the stage scan must not strip stages from the copy while it is selected.
  const activeAfter = JSON.parse(readFileSync(join(sets, "current.json"), "utf8")).root as string;
  const intact = existsSync(selectedStages.ordinary) && existsSync(selectedStages.ready);
  if (activeAfter === activeRoot) assert.ok(intact, "previous-stage scan skips the active selected root");
  else assert.ok(intact || !existsSync(activeRoot), "a retired copy goes whole, never with only its stages removed");
  rmSync(selectedStages.ordinary, { recursive: true, force: true });
  rmSync(selectedStages.ready, { recursive: true, force: true });
}

if (process.platform !== "linux") {
  console.log("current installed closure fast path is Linux-only");
} else {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cm-")));
  const repo = join(import.meta.dirname, "../..");
  const installed = join(root, "prefix/lib/node_modules/cotal-ai");
  cpSync(join(repo, "bin/dist"), join(installed, "dist"), { recursive: true });
  cpSync(join(repo, "bin/package.json"), join(installed, "package.json"));
  const entry = realpathSync.native(join(installed, "dist/cotal.js"));
  mkdirSync(join(root, "prefix/bin"));
  symlinkSync(entry, join(root, "prefix/bin/cotal"));
  const version = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version as string;
  const seedCurrent = (config: string) => {
    const seed = join(config, "cotal/seed");
    mkdirSync(seed, { recursive: true, mode: 0o700 });
    for (const file of ["authority.json", "authority.bak.json"]) writeFileSync(join(seed, file), JSON.stringify({ everSeeded: ["claude", "opencode", "codex", "hermes", "jcode", "pi", "web"] }));
    writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: version }));
    writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: version }));
  };
  const installerOnly = process.argv.includes("--installer-restart");
  try {
    for (const checkout of installerOnly ? [] : [false, true]) {
      const home = join(root, String(checkout));
      mkdirSync(home, { mode: 0o700 });
      mkdirSync(join(home, ".cotal"), { mode: 0o700 });
      const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, COTAL_HOME: join(home, "cotal"), XDG_CONFIG_HOME: join(home, "config"), COTAL_SKIP_CONNECTOR_SEED: "1" };
      delete env.XDG_RUNTIME_DIR;
      const script = `
process.argv[1] = ${JSON.stringify(entry)};
const { registry } = await import(${JSON.stringify(pathToFileURL(join(repo, "packages/core/dist/index.js")).href)});
await import(${JSON.stringify(pathToFileURL(join(repo, "implementations/cli/dist/index.js")).href)});
const { updateRuntime } = await import(${JSON.stringify(pathToFileURL(join(repo, "implementations/cli/dist/commands/update.js")).href)});
Object.defineProperty(globalThis, Symbol.for('cotal.execution.started'), { value: true });
Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), { value: Object.freeze({ logicalEntry: ${JSON.stringify(entry)}, loadedEntry: ${JSON.stringify(entry)} }) });
let legacyReads = 0;
Object.assign(updateRuntime, {
  checkout: () => ${checkout}, isCurrent: () => true, version: () => '0.164.18',
  npm: () => ({ status: 0, stdout: '"0.164.18"', stderr: '' }),
  preflightReplacement: async () => {},
  reportRunningManager: async () => { legacyReads++; return 'legacy'; },
});
await import(${JSON.stringify(pathToFileURL(join(repo, "bin/dist/daemon/update-entry.js")).href)});
await registry.resolve('command', 'update').run({ raw: ['--self'], positionals: [], values: { self: true } });
console.log('LEGACY_READS=' + legacyReads);
`;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: home, env, encoding: "utf8", timeout: 30_000 });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /LEGACY_READS=0/, "a current package closure does not read Manager custody");
      assert.doesNotMatch(result.stdout, /later update will require stopping/i);
    }
    if (!installerOnly) console.log("current package closure: installed CLI and checkout skip Manager custody");

    // Exercise the public installed entry against a real standalone stack and local daemon.
    const payload = spawnSync(process.execPath, [join(repo, "bin/scripts/copy-seeded-connectors.mjs")], { cwd: repo, encoding: "utf8" });
    assert.equal(payload.status, 0, payload.stdout + payload.stderr);
    cpSync(join(repo, "bin/seeded-connectors"), join(installed, "seeded-connectors"), { recursive: true });
    symlinkSync(join(repo, "bin/node_modules"), join(installed, "node_modules"));
    const home = join(root, "live"), project = join(home, "demo");
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
      HOME: home, COTAL_HOME: join(home, "cotal"), XDG_CONFIG_HOME: join(home, "config"),
      XDG_RUNTIME_DIR: join(root, "rt"), COTAL_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1",
    };
    for (const path of [project, env.COTAL_HOME!, env.XDG_CONFIG_HOME!, env.XDG_RUNTIME_DIR!]) mkdirSync(path, { recursive: true, mode: 0o700 });
    const anchor = recordSmokeSandbox({ root: project, cotalHome: env.COTAL_HOME!, xdgConfigHome: env.XDG_CONFIG_HOME! });
    const cli = (...args: string[]) => {
      const options = { cwd: project, env, encoding: "utf8" as const, timeout: 120_000 };
      assertSmokeSandboxDown(anchor, args, options);
      return spawnSync(process.execPath, [entry, ...args], options);
    };
    let daemon: ChildProcess | undefined;
    let daemonExit: Promise<number | null> | undefined;
    let stackStarted = false;
    if (!installerOnly) try {
      const create = cli("space", "create", "demo", "--root", ".");
      assert.equal(create.status, 0, create.stdout + create.stderr);
      const up = cli("up", "--open", "--detach", "--space", "demo", "--server", `nats://127.0.0.1:${await freePort()}`);
      assert.equal(up.status, 0, up.stdout + up.stderr);
      stackStarted = true;
      assert.match(up.stdout, /Controller stack started/);
      const before = cli("update");
      assert.equal(before.status, 0, before.stdout + before.stderr);
      assert.doesNotMatch(before.stdout, /Manager .* (?:keeps|comes after)/, "a Manager that has the installed version is not named");
      const initial = cli("ps", "--json");
      assert.equal(initial.status, 0, initial.stdout + initial.stderr);
      const managerBefore = cli("manager", "status", "--json");
      assert.equal(managerBefore.status, 0, managerBefore.stdout + managerBefore.stderr);
      daemon = spawn(process.execPath, [entry, "daemon", "serve"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
      daemonExit = new Promise(resolve => daemon!.once("exit", resolve));
      let daemonOutput = "";
      daemon.stdout!.on("data", chunk => { daemonOutput += chunk; });
      daemon.stderr!.on("data", chunk => { daemonOutput += chunk; });
      const deadline = Date.now() + 30_000;
      while (!daemonOutput.includes("daemon ready at")) {
        assert.equal(daemon.exitCode, null, daemonOutput);
        assert.ok(Date.now() < deadline, daemonOutput);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const status = cli("daemon", "status", "--json");
      assert.equal(status.status, 0, status.stdout + status.stderr);
      assert.deepEqual(JSON.parse(status.stdout).result.managers ?? [], [], "daemon hosts no Managers");
      const after = cli("update");
      assert.equal(after.status, 0, after.stdout + after.stderr);
      assert.doesNotMatch(after.stdout, /Manager .* (?:keeps|comes after)/, "a Manager that has the installed version is not named");
      assert.match(after.stdout, /connectors reconciled/);
      assert.doesNotMatch(after.stdout + after.stderr, /legacy manager custody|Cannot determine this Manager/);
      const final = cli("ps", "--json");
      assert.equal(final.status, 0, final.stdout + final.stderr);
      const initialManagers = JSON.parse(initial.stdout).result.managers;
      assert.equal(initialManagers.length, 1, "one standalone Manager is running");
      assert.ok(initialManagers[0].instanceId);
      assert.deepEqual(JSON.parse(final.stdout).result.managers.map((manager: { instanceId: string }) => manager.instanceId), initialManagers.map((manager: { instanceId: string }) => manager.instanceId), "reconciliation does not restart the standalone Manager");
      assert.equal(daemon.exitCode, null, "reconciliation leaves the foreground daemon running");
      console.log("standalone update: succeeds with and without a reachable daemon, without restarting the Manager");

      const otherPrefix = join(root, "other"), other = join(otherPrefix, "lib/node_modules/cotal-ai");
      cpSync(join(installed, "dist"), join(other, "dist"), { recursive: true });
      cpSync(join(installed, "package.json"), join(other, "package.json"));
      symlinkSync(join(repo, "bin/node_modules"), join(other, "node_modules"));
      mkdirSync(join(otherPrefix, "bin"));
      symlinkSync(join(other, "dist/cotal.js"), join(otherPrefix, "bin/cotal"));
      const otherHome = join(root, "other-home"), config = join(otherHome, "config");
      // The other installation previously removed its built-ins and needs no reconciliation.
      seedCurrent(config);
      const registry = createRegistry((_request, response) => response.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: version }, versions: { [version]: { name: "cotal-ai", version } } })));
      await new Promise<void>(resolve => registry.listen(0, "127.0.0.1", resolve));
      const updateAt = async (cliEntry: string, cwd: string, updateEnv: NodeJS.ProcessEnv, ...args: string[]) => {
        const child = spawn(process.execPath, [cliEntry, "update", ...args], {
          cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000,
          env: { ...updateEnv, npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}` },
        });
        let output = "";
        child.stdout.on("data", data => { output += String(data); });
        child.stderr.on("data", data => { output += String(data); });
        const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
        assert.equal(code, 0, output);
        return output;
      };
      const updateOther = (cwd: string, updateEnv: NodeJS.ProcessEnv, ...args: string[]) => updateAt(join(other, "dist/cotal.js"), cwd, updateEnv, ...args);
      try {
        const cleanEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("COTAL_")));
        // A Manager answering in another Cotal home cannot attest its version to this update.
        const sharedSets = join(env.XDG_CONFIG_HOME!, "cotal/installs", createHash("sha256").update(entry).digest("hex"), "sets");
        const olderVersion = "0.0.0-other-home", olderSet = join(sharedSets, olderVersion);
        const olderRoot = join(olderSet, "cotal");
        for (const dir of [olderRoot, join(olderSet, "holders")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(olderSet, "holders-v1.json"), '{"v":1}\n', { mode: 0o600 });
        writeFileSync(join(olderSet, "selection.json"), JSON.stringify({ v: 1, entry, version: olderVersion, root: olderRoot }), { mode: 0o600 });
        const selected = JSON.parse(readFileSync(join(sharedSets, "current.json"), "utf8")).root as string;
        writeFileSync(join(selected, "seed/stamp.json"), JSON.stringify({ generation: "0.0.0" }));
        const otherOutput = await updateAt(entry, otherHome, { ...env, COTAL_HOME: join(otherHome, "state") });
        assert.match(otherOutput, /its root is not registered in this home/);
        assert.match(otherOutput, /connectors reconciled/);
        assert.match(otherOutput, /Connector set 0\.0\.0-other-home kept: a running process did not report a valid version\./);
        assert.doesNotMatch(otherOutput, /Run `(?:pnpm )?cotal ext seed`/i);
        assert.ok(existsSync(olderRoot), "same-installation Manager in another home keeps sets that could be its generation");
        console.log("another home on the same installation keeps the live Manager's possible connector sets");

        const runUpdate = (home: string, ...args: string[]) => updateOther(home, { ...cleanEnv, HOME: home, COTAL_HOME: join(home, "state"),
          XDG_CONFIG_HOME: join(home, "config"), XDG_RUNTIME_DIR: join(home, "runtime"), TMPDIR: home }, ...args);
        // Keep the live Manager's launch entry unavailable, as during a concurrent npm replacement.
        renameSync(entry, `${entry}.reinstall`);
        try {
          const currentUpdate = () => runUpdate(otherHome, "--self");
          const prefix = join(config, "cotal");
          const stage = join(prefix, ".extensions.stage-Ab1234");
          const copied = join(stage, "config/cotal/extensions");
          mkdirSync(copied, { recursive: true, mode: 0o700 });
          writeFileSync(join(copied, "package.json"), "{}");
          const ready = [join(prefix, ".extensions.stage-Ef9012.ready"), join(prefix, ".extensions.stage-Gh3456.ready")];
          const outside = join(otherHome, "keep");
          mkdirSync(outside, { mode: 0o700 });
          writeFileSync(join(outside, "marker"), "keep");
          for (const [index, path] of ready.entries()) {
            const wrapper = join(path.slice(0, -".ready".length), "config/cotal/extensions");
            mkdirSync(dirname(wrapper), { recursive: true, mode: 0o700 });
            cpSync(copied, wrapper, { recursive: true });
            chmodSync(wrapper, index === 0 ? 0o700 : 0o755);
            renameSync(wrapper, path);
            symlinkSync(outside, join(path, "external"));
          }
          const link = join(prefix, ".extensions.stage-Cd5678");
          symlinkSync(join(prefix, "seed"), link);
          symlinkSync(outside, `${link}.ready`);
          const writable = join(prefix, ".extensions.stage-Ij7890.ready");
          mkdirSync(writable);
          chmodSync(writable, 0o777);
          const writer = acquireLock(join(prefix, ".extensions.lock"), { label: "smoke extension writer" });
          try {
            assert.match(await currentUpdate(), /installed package closure is current\. No connector reconciliation was run\./);
            assert.equal(readFileSync(join(copied, "package.json"), "utf8"), "{}");
            for (const path of ready) assert.equal(readFileSync(join(path, "package.json"), "utf8"), "{}");
          } finally { writer.release(); }
          assert.match(await currentUpdate(), /installed package closure is current\. No connector reconciliation was run\./);
          assert.ok(!existsSync(stage), "current self-update removes an unpublished stage once the writer is gone");
          for (const path of ready) {
            assert.ok(!existsSync(path), "current self-update removes unpublished ready copies");
            assert.ok(!existsSync(path.slice(0, -".ready".length)), "current self-update removes empty stage wrappers");
          }
          assert.ok(existsSync(link) && existsSync(`${link}.ready`), "cleanup leaves similarly named links alone");
          assert.ok(existsSync(writable), "cleanup leaves a directory other accounts can write alone");
          assert.equal(readFileSync(join(outside, "marker"), "utf8"), "keep", "cleanup does not follow nested links");
          assert.ok(existsSync(join(prefix, "seed/stamp.json")), "cleanup leaves the selected inventory alone");
        } finally { renameSync(`${entry}.reinstall`, entry); }
        const retainedHome = join(root, "retained-home"), retainedConfig = join(retainedHome, "config");
        seedCurrent(retainedConfig);
        await reclaimPreviousStages(join(retainedConfig, "cotal"), realpathSync.native(join(other, "dist/cotal.js")), version,
          (...args) => runUpdate(retainedHome, ...args));

        // The installer adds another prefix in the same home, while the selected stack still uses the old one.
        // No connectors are installed in this prefix. A missing stamp still requires reconciliation.
        seedCurrent(env.XDG_CONFIG_HOME!);
        rmSync(join(env.XDG_CONFIG_HOME!, "cotal/seed/stamp.json"));
        const self = await updateOther(project, env, "--self");
        assert.match(self, /connectors reconciled/, self);
        const plain = await updateOther(project, { ...env, COTAL_INSTALL_RECONCILE: "1" });
        assert.match(plain, /connectors reconciled/, plain);
        assert.doesNotMatch(self + plain, /legacy manager custody|manual cold update/);
      } finally { await new Promise<void>((resolve, reject) => registry.close(error => error ? reject(error) : resolve())); }
      const foreignChildArgs = [join(other, "dist/cotal.js"), "update"];
      for (const mode of [
        { COTAL_INSTALL_RECONCILE: "1" },
        {},
        { COTAL_UPDATE_PARENT: String(process.pid), COTAL_UPDATE_TARGET_VERSION: version },
      ]) {
        const result = spawnSync(process.execPath, foreignChildArgs, {
          cwd: otherHome, encoding: "utf8", timeout: 120_000,
          env: { ...env, HOME: otherHome, COTAL_HOME: join(otherHome, "state"), XDG_CONFIG_HOME: config, TMPDIR: otherHome, ...mode },
        });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /connector integrations refreshed/);
      }
      const daemonAfterChild = cli("daemon", "status", "--json");
      assert.equal(daemonAfterChild.status, 0, daemonAfterChild.stdout + daemonAfterChild.stderr);
      assert.equal(JSON.parse(daemonAfterChild.stdout).result.pid, JSON.parse(status.stdout).result.pid);
      console.log("installed update child reconciles without a daemon in its home and leaves the foreign daemon running");

      const unchanged = cli("ps", "--json");
      assert.equal(unchanged.status, 0, unchanged.stdout + unchanged.stderr);
      assert.deepEqual(JSON.parse(unchanged.stdout).result.managers.map((manager: { instanceId: string }) => manager.instanceId), initialManagers.map((manager: { instanceId: string }) => manager.instanceId), "updates from the other prefix leave the selected Manager answering");
      const managerAfter = cli("manager", "status", "--json");
      assert.equal(managerAfter.status, 0, managerAfter.stdout + managerAfter.stderr);
      const beforeStatus = JSON.parse(managerBefore.stdout).result, afterStatus = JSON.parse(managerAfter.stdout).result;
      assert.equal(afterStatus.observedProcess, "running");
      assert.ok(beforeStatus.pid);
      assert.equal(afterStatus.pid, beforeStatus.pid, "updates do not replace the selected Manager process");
      assert.deepEqual(afterStatus.nativeEndpoint, beforeStatus.nativeEndpoint, "updates do not replace its native lifecycle");
      assert.equal(daemon.exitCode, null, "the other installation's updates leave the foreground daemon running");
      console.log("separate installation: updates leave the selected Manager and foreground daemon running");

      const sets = join(env.XDG_CONFIG_HOME!, "cotal", "installs", createHash("sha256").update(entry).digest("hex"), "sets");
      const selection = join(sets, version, "selection.json");
      const current = join(sets, "current.json");
      let saved = readFileSync(selection), savedCurrent = readFileSync(current);
      const unknown = '{"v":2,"futureSelection":true}\n';
      writeFileSync(selection, unknown);
      try {
        const shown = cli("--version");
        assert.equal(shown.status, 0, shown.stdout + shown.stderr);
        assert.equal(shown.stdout.split("\n", 1)[0], `cotal-ai ${version}`);
        const status = cli("status");
        assert.match(status.stdout, /This machine/);
        assert.match(status.stderr, /connector retention selection.*unreadable/);
        const connectors = cli("ext", "list");
        assert.equal(connectors.status, 1, connectors.stdout + connectors.stderr);
        assert.match(connectors.stderr, /connector retention selection.*unreadable.*cotal ext seed --repair/);
        const down = cli("down", "--yes");
        assert.equal(down.status, 0, down.stdout + down.stderr);
        stackStarted = false;
        if (down.stdout.includes("Controller stack stopped")) {
          for (const name of ["manager", "broker"]) assert.match(down.stdout, new RegExp(`^  ${name}\\s+\\S+\\s+stopped$`, "m"));
        } else {
          assert.match(down.stdout, /stopped manager/);
          assert.match(down.stdout, /stopped delivery daemon/);
          assert.match(down.stdout, /stopped nats-server/);
        }
        assert.equal(readFileSync(selection, "utf8"), unknown);
        // Leave one trusted pointer at a time. Repair must keep the existing connector graph.
        for (const record of [selection, current]) {
          writeFileSync(record, unknown, { mode: 0o600 });
          chmodSync(record, 0o400);
          const repaired = cli("ext", "seed", "--repair");
          assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
          const folder = dirname(record), name = record.slice(folder.length + 1);
          const backups = readdirSync(folder).filter(file => file.startsWith(`${name}.corrupt.`));
          assert.equal(backups.length, 1);
          const backup = join(folder, backups[0]!);
          assert.equal(readFileSync(backup, "utf8"), unknown);
          assert.equal(statSync(backup).mode & 0o777, 0o400);
          // Repair writes on a new copy beside the selected one and switches to it, so the record names a copy in
          // this set with the connector graph, and both pointers agree.
          const repairedRoot = JSON.parse(readFileSync(record, "utf8")).root as string;
          assert.equal(dirname(repairedRoot), join(sets, version));
          assert.ok(existsSync(join(repairedRoot, "extensions", "extensions.json")), repairedRoot);
          assert.equal(JSON.parse(readFileSync(selection, "utf8")).root, JSON.parse(readFileSync(current, "utf8")).root);
          const after = cli("status");
          assert.match(after.stdout, /This machine/);
          assert.doesNotMatch(after.stderr, /connector retention selection.*unreadable/);
        }
        console.log("connector selection repair: kept unreadable bytes and mode and restored clean status without replacing the graph");
        saved = readFileSync(selection); savedCurrent = readFileSync(current);

        const registry = createRegistry((_request, response) => response.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: version }, versions: { [version]: { name: "cotal-ai", version } } })));
        await new Promise<void>(resolve => registry.listen(0, "127.0.0.1", resolve));
        const selfUpdate = async () => {
          const update = spawn(process.execPath, [entry, "update", "--self"], {
            cwd: project, timeout: 30_000,
            env: { ...env, npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}` },
          });
          let output = "";
          update.stdout.on("data", data => { output += data; });
          update.stderr.on("data", data => { output += data; });
          const code = await new Promise<number | null>((resolve, reject) => { update.once("error", reject); update.once("close", resolve); });
          return { code, output };
        };
        try {
          const damaged = "{\n";
          const root = JSON.parse(saved.toString()).root;
          const manifest = join(root, "extensions", "extensions.json");
          const inventory = readFileSync(manifest);
          writeFileSync(selection, unknown);
          writeFileSync(current, JSON.stringify({ ...JSON.parse(savedCurrent.toString()), root: project }));
          try {
            const refused = await selfUpdate();
            assert.equal(refused.code, 0, refused.output);
            assert.match(refused.output, /connector retention selection.*unreadable.*cotal ext seed --repair/);
            assert.match(refused.output, /invalid previous connector retention selection/);
            assert.match(refused.output, /No newer CLI version\. No connector reconciliation was run\./);
            assert.match(refused.output, /Registry latest:/);
            assert.equal(readFileSync(selection, "utf8"), unknown);
          } finally { writeFileSync(current, savedCurrent); }
          console.log("unknown connector selection: installed version, status, self-update and down remain available");

          writeFileSync(selection, damaged);
          writeFileSync(manifest, damaged);
          try {
            const refused = await selfUpdate();
            assert.equal(refused.code, 0, refused.output);
            assert.match(refused.output, /connector retention selection.*unreadable.*cotal ext seed --repair/);
            assert.match(refused.output, /corrupt extensions manifest/);
            assert.match(refused.output, /No newer CLI version\. No connector reconciliation was run\./);
            assert.match(refused.output, /Registry latest:/);
          } finally { writeFileSync(manifest, inventory); }

          writeFileSync(selection, damaged);
          const repaired = await selfUpdate();
          assert.equal(repaired.code, 0, repaired.output);
          assert.match(repaired.output, /^No newer CLI version\.$/m);
          const backup = /^Set aside unreadable connector selection: (.+)$/m.exec(repaired.output)?.[1];
          assert.ok(backup, repaired.output);
          const path = JSON.parse(backup) as string;
          assert.ok(path.startsWith(`${selection}.corrupt.`), path);
          assert.equal(readFileSync(path, "utf8"), damaged);
          assert.equal(JSON.parse(readFileSync(selection, "utf8")).root, root);
          const listed = cli("ext", "list");
          assert.equal(listed.status, 0, listed.stdout + listed.stderr);
          assert.match(listed.stdout, /@cotal-ai\/connector-jcode/);
          const repeated = await selfUpdate();
          assert.equal(repeated.code, 0, repeated.output);
          assert.match(repeated.output, /Registry latest:/);
          assert.doesNotMatch(repeated.output, /Set aside unreadable connector selection/);
          console.log("current self-update: verifies the repaired connector selection and preserves the damaged record");

          if (process.getuid?.() !== 0) {
            const modules = dirname(installed);
            const staging = join(dirname(modules), ".cotal-generations", ".installing-R0ctrl");
            mkdirSync(staging, { recursive: true, mode: 0o700 });
            writeFileSync(join(staging, "partial"), "partial npm staging\n");
            chmodSync(modules, 0o500);
            try {
              const update = await selfUpdate();
              assert.equal(update.code, 0, update.output);
              assert.equal(statSync(modules).mode & 0o777, 0o700);
              assert.equal(existsSync(staging), false, "the first self-update removes abandoned staging");
              assert.doesNotMatch(update.output, /execution store cleanup:/);
            } finally { chmodSync(modules, 0o700); }
            console.log("current self-update: repairs read-only npm modules before removing abandoned staging");
          }
        } finally { await new Promise<void>((resolve, reject) => registry.close(error => error ? reject(error) : resolve())); }
      } finally {
        for (const [path, bytes] of [[selection, saved], [current, savedCurrent]] as const) {
          chmodSync(path, 0o600);
          writeFileSync(path, bytes);
        }
      }
    } finally {
      const down = stackStarted ? cli("down", "--yes") : undefined;
      if (daemon?.exitCode === null) { daemon.kill("SIGTERM"); await daemonExit; }
      if (down) assert.equal(down.status, 0, down.stdout + down.stderr);
    }

    const registry = createRegistry((_request, response) => response.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: version }, versions: { [version]: { name: "cotal-ai", version } } })));
    await new Promise<void>(resolve => registry.listen(0, "127.0.0.1", resolve));
    try {
      const native = join(root, "native"), config = join(home, "installer-config");
      // This home previously removed its built-ins. Reconciliation should keep them removed.
      seedCurrent(config);
      const unit = "cotal-daemon.service", unitPath = join(config, "systemd/user", unit);
      const unitSource = `[Service]\nExecStart="${process.execPath}" "${entry}" daemon serve\nRestart=always\n`;
      mkdirSync(native, { mode: 0o700 });
      mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
      writeFileSync(join(native, "systemctl"), `#!/bin/sh\n[ "$*" = '--user show-environment' ] || exit 99\nprintf '%s\\n' 'XDG_CONFIG_HOME=${config}'\n`, { mode: 0o700 });
      writeFileSync(unitPath, unitSource, { mode: 0o600 });
      const reconcileEnv = { ...env, XDG_CONFIG_HOME: config, PATH: `${native}:${env.PATH}`, COTAL_INSTALL_RECONCILE: "1",
        npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}` };
      const paths = daemonPaths(reconcileEnv, env.COTAL_HOME!);
      for (const dir of [paths.dir!, paths.state]) mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(paths.state, "service-unit.json"), JSON.stringify({ v: 1, unit, unitPath,
        unitSha256: createHash("sha256").update(unitSource).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });

      // Two reads after continuity are best effort. One is for the service's own copy of its Node, unless the system
      // looks after that Node. The other is for connector set collection. Interrupt each required read.
      const optional = systemNode(process.execPath) ? 1 : 2;
      for (const [dropAt, phase] of [[1, "admission"], [2, "continuity"], [3 + optional, "post-update status"], [4 + optional, "readiness"]] as const) {
        const lock = holdLifetime(paths.lock);
        const requests: string[] = [];
        const server = createServer(socket => {
          socket.setEncoding("utf8");
          let line = "";
          socket.on("data", (chunk: string) => {
            line += chunk;
            if (!line.includes("\n")) return;
            const { id, op } = JSON.parse(line) as { id: string; op: string };
            if (requests.push(op) === dropAt) socket.end();
            else socket.end(JSON.stringify({ v: 1, id, ok: true, result: { pid: process.pid, state: "ready", protocol: 1, version, managers: [] } }) + "\n");
          });
        });
        await new Promise<void>(resolve => server.listen(paths.socket, resolve));
        chmodSync(paths.socket, 0o600);
        try {
          const child = spawn(process.execPath, [entry, "update"], { cwd: project, env: reconcileEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
          let output = "";
          child.stdout.on("data", data => { output += String(data); });
          child.stderr.on("data", data => { output += String(data); });
          const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
          assert.equal(code, 0, `${phase}: ${output}`);
          assert.match(output, /connectors reconciled/);
          assert.deepEqual(requests, Array(5 + optional).fill("status"), `${phase}: retry status without requesting another restart`);
          console.log(`installer reconciliation retries interrupted daemon ${phase}`);
        } finally {
          await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
          lock.release();
        }
      }
    } finally { await new Promise<void>((resolve, reject) => registry.close(error => error ? reject(error) : resolve())); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
