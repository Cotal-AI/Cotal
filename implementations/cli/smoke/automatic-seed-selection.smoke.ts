import "./update-isolation.js";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { SEEDED_EXTENSIONS, processStartToken } from "@cotal-ai/workspace";

const root = mkdtempSync(join(tmpdir(), "auto-seed-selection-"));
const entry = join(root, "prefix/lib/node_modules/cotal-ai/dist/cotal.js");
mkdirSync(join(entry, ".."), { recursive: true, mode: 0o700 });
writeFileSync(entry, "// installed entry\n");
writeFileSync(join(entry, "../..", "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.166.0", bin: { cotal: "./dist/cotal.js" } }));
const guard = pathToFileURL(join(import.meta.dirname, "../src/seed/manager-guard.ts")).href;
let passed = 0;
const isolated = process.argv.includes("--isolated-retention");
const commandOnly = process.argv.includes("--reconciled-command");
for (const scenario of isolated || commandOnly ? [] : ["selected", "canonical", "invalid", "downgrade"] as const) {
  const home = join(root, scenario);
  mkdirSync(join(home, "config/cotal/seed"), { recursive: true, mode: 0o700 });
  const script = `
import assert from 'node:assert/strict';
import {writeFileSync,readFileSync,readdirSync,existsSync} from 'node:fs';
${scenario === "canonical" ? "" : "import {join,dirname} from 'node:path';"}
import {connectorConfigDir,retainConnectorConfig} from '@cotal-ai/workspace';
${scenario === "canonical" ? "" : `Object.defineProperty(globalThis,Symbol.for('cotal.execution.identity'),{value:Object.freeze({logicalEntry:${JSON.stringify(entry)},loadedEntry:${JSON.stringify(entry)}})});`}
const {assertAutomaticSeedManagers}=await import(${JSON.stringify(guard)});
const canonical=connectorConfigDir();
${scenario === "downgrade" ? `
const metadata=${JSON.stringify(join(entry, "../..", "package.json"))};
const packageJson=JSON.parse(readFileSync(metadata,'utf8'));
writeFileSync(metadata,JSON.stringify({...packageJson,version:'99.0.0'}));
const selected=retainConnectorConfig();
writeFileSync(join(selected,'seed/stamp.json'),JSON.stringify({generation:'99.0.0'}));
writeFileSync(metadata,JSON.stringify({...packageJson,version:'0.166.0'}));
const sets=dirname(dirname(selected));
const before=readFileSync(join(sets,'current.json'));
const names=readdirSync(sets).sort();
process.argv[1]=${JSON.stringify(entry)};
const {runSeed}=await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../src/seed/reconcile.ts")).href)});
await assert.rejects(runSeed({}),error=>/is at generation 99.0.0/.test(error.message)&&error.message.includes(selected)&&error.message.includes('cotal update --self'));
assert.deepEqual(readFileSync(join(sets,'current.json')),before,'refusal preserves the current selection bytes');
assert.deepEqual(readdirSync(sets).sort(),names,'refusal creates and deletes no retained set');
assert.equal(existsSync(join(selected,'seed/stamp.json')),true,'newer state remains available');
` : scenario === "canonical" ? `await assert.rejects(assertAutomaticSeedManagers('0.166.0'), /cannot resolve the cotal entry script/, 'canonical guard must still inspect its installation rather than skip custody');` : `const selected=retainConnectorConfig();assert.notEqual(selected,canonical);${scenario === "invalid" ? `writeFileSync(join(dirname(selected),'selection.json'),JSON.stringify({v:1,entry:'forged',version:'0.166.0',root:selected}));await assert.rejects(assertAutomaticSeedManagers('0.166.0'),/differs/,'invalid selection must not bypass custody');` : `await assertAutomaticSeedManagers('0.166.0');assert.equal(connectorConfigDir(),selected);`}`}
`;
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
  Object.assign(env, { COTAL_HOME: join(home, "cotal"), HOME: home, XDG_CONFIG_HOME: join(home, "config") });
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: join(import.meta.dirname, ".."), env, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, `${scenario}: ${result.stdout}${result.stderr}`);
  passed++;
}

async function waitForProcessEvidence(child: ChildProcess, ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!ready()) {
    assert.equal(child.exitCode, null, "evidence process exited before it was ready");
    assert.ok(Date.now() < deadline, "process evidence did not appear");
    await delay(25);
  }
}

function buildEvidenceProcess(sandbox: string): string | undefined {
  const binary = join(sandbox, "liveness");
  const compiled = spawnSync("cc", [join(import.meta.dirname, "fixtures/supervisor-dumpability.c"), "-o", binary], { encoding: "utf8" });
  if ((compiled.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    console.log("File mapping and unreadable process cells need a C compiler");
    return;
  }
  assert.equal(compiled.status, 0, compiled.stderr);
  return binary;
}

async function checkUnreadableProcess(binary: string, env: NodeJS.ProcessEnv, run: () => void): Promise<void> {
  const child = spawn(binary, ["unreadable"], { env, stdio: "ignore" });
  await once(child, "spawn");
  try {
    await waitForProcessEvidence(child, () => {
      try { readFileSync(`/proc/${child.pid}/maps`); return false; }
      catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "EACCES"); return true; }
    });
    run();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  }
}

async function checkOtherUid(env: NodeJS.ProcessEnv, run: () => void): Promise<void> {
  const child = spawn("setpriv", ["--reuid=1", "--regid=1", "--clear-groups", "/bin/bash", "-c", "exec -a /usr/bin/cotal /bin/sleep 120"], { env, stdio: "ignore" });
  await once(child, "spawn");
  try {
    await waitForProcessEvidence(child, () => readFileSync(`/proc/${child.pid}/cmdline`, "utf8").split("\0").includes("/usr/bin/cotal"));
    assert.match(readFileSync(`/proc/${child.pid}/status`, "utf8"), /^Uid:\s+1\s+1\s+1\s+1$/m);
    run();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
  }
}

function isolatedCollection(): number {
  const args = ["--user", "--map-auto", "--map-root-user", "--mount", "--pid", "--fork", "--kill-child"];
  const probe = spawnSync("unshare", [...args, "--mount-proc", "true"], { encoding: "utf8", timeout: 5000 });
  if (probe.status !== 0) {
    console.log(`SKIPPED strict connector reclamation and cross-UID cells: user and PID namespaces unavailable (${probe.error?.message ?? probe.stderr.trim()}); running only the host-dependent checks.`);
    return 0;
  }
  const jail = mkdtempSync(join(tmpdir(), "retention-namespace-"));
  try {
    const repo = realpathSync.native(join(import.meta.dirname, "../../.."));
    const script = join(import.meta.dirname, "fixtures/connector-retention-namespace.sh");
    const result = spawnSync("unshare", [...args, "/bin/bash", script, repo, jail, process.execPath, import.meta.filename], { encoding: "utf8", timeout: 300_000 });
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /Verified removal, cross-UID retention and census deadline/);
    console.log(result.stdout.split("\n").find(line => line.startsWith("Verified removal")));
    const cells = /^COTAL_SMOKE_SENTINEL cells=\d+ passed=(\d+) failed=0$/m.exec(result.stdout);
    assert.ok(cells?.[1]);
    return Number(cells[1]);
  } finally { rmSync(jail, { recursive: true, force: true }); }
}

function checkCensusDeadline(entry: string, sandbox: string, env: NodeJS.ProcessEnv, old: string): void {
  const preload = join(sandbox, "census-clock.mjs");
  writeFileSync(preload, `
    const now = performance.now.bind(performance);
    let samples = 0;
    Object.defineProperty(performance, 'now', { value: () => now() +
      (new Error().stack.includes('connectorProcessHolds') && ++samples > 1 ? 30_001 : 0) });
  `);
  const result = spawnSync(process.execPath, ["--import", preload, entry, "ext", "seed"], { cwd: sandbox, env, encoding: "utf8", timeout: 45_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(old), "an incomplete census keeps the otherwise reclaimable set");
  assert.match(result.stderr, /Connector set 0\.0\.10 kept .* the process check did not finish within 30 s \(\d+ processes\)\. Run `(?:pnpm )?cotal ext seed` again when the system is less busy\./);
}

async function checkInstalledSeedCollection(only?: "command" | "inventory"): Promise<void> {
  const repo = join(import.meta.dirname, "../../..");
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "seed-collection-")));
  const home = join(sandbox, "home"), config = join(home, "config"), run = join(home, "run");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  Object.assign(env, { HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: run, COTAL_HOME: join(home, ".cotal"), DO_NOT_TRACK: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_CONNECTOR_SEED: "1" });
  mkdirSync(run, { recursive: true, mode: 0o700 });
  const installedEntry = (label: string) => join(sandbox, label, "lib/node_modules/cotal-ai/dist/cotal.js");
  const cli = installedEntry("current"), foreign = installedEntry("foreign");
  const meta = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8"));
  const version = meta.version as string;
  const [oldest, held, unreadable, other, olderLive] = ["0.0.1", "0.0.2", "0.0.3", "0.0.4", "0.0.5"];
  const json = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  function install(entry: string, version: string): void {
    const pkg = dirname(dirname(entry));
    mkdirSync(pkg, { recursive: true, mode: 0o700 });
    json(join(pkg, "package.json"), { ...meta, version });
    symlinkSync(join(repo, "bin/node_modules"), join(pkg, "node_modules"), "dir");
    cpSync(join(repo, "bin/dist"), dirname(entry), { recursive: true });
  }
  function retained(entry: string, version: string, selected = false): string {
    const key = createHash("sha256").update(entry).digest("hex");
    const sets = join(config, "cotal/installs", key, "sets"), path = join(sets, version);
    const root = join(path, "cotal"), seed = join(root, "seed");
    mkdirSync(seed, { recursive: true, mode: 0o700 });
    json(join(seed, "authority.json"), { everSeeded: Object.keys(SEEDED_EXTENSIONS) });
    json(join(seed, "witness.json"), { initialized: true, firstGeneration: version });
    writeFileSync(join(seed, "payload"), Buffer.alloc(1024 * 1024, 1));
    // An older stamp takes the reconciler past its fast path without requiring npm.
    json(join(seed, "stamp.json"), { generation: selected && entry === cli ? unreadable : version });
    json(join(path, "selection.json"), { v: 1, entry, version, root });
    if (selected) json(join(sets, "current.json"), { v: 1, entry, version, root });
    return path;
  }
  const invoke = (args: string[], automatic = false) => spawnSync(process.execPath, [cli, ...args], { cwd: sandbox,
    env: { ...env, COTAL_SKIP_CONNECTOR_SEED: automatic ? undefined : "1" }, encoding: "utf8", timeout: 45_000 });
  function checkReconciledCommand(): void {
    const name = "reconciled-command-probe";
    const prior = join(retained(cli, oldest, true), "cotal");
    json(join(prior, "seed", "authority.bak.json"), { everSeeded: Object.keys(SEEDED_EXTENSIONS) });
    const pkg = join(prior, "extensions", "node_modules", name);
    mkdirSync(pkg, { recursive: true, mode: 0o700 });
    json(join(pkg, "package.json"), { name, version: "1.0.0", type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" } });
    writeFileSync(join(pkg, "index.js"), `import { registry } from '@cotal-ai/core';
      registry.register({ kind: 'connector', name: '${name}', requires: [], buildLaunch: () => ({ command: 'true', args: [] }) },
        { kind: 'command', name: '${name}', summary: 'fixture', flags: [{ name: 'value', type: 'string' }], run(args) { console.log('provider ran: ' + args.values.value); } });`);
    json(join(prior, "extensions", "extensions.json"), { extensions: [{ pkg: name, version: "1.0.0", spec: name, commands: [{ name, summary: "fixture" }], provides: [{ kind: "connector", name }, { kind: "command", name }] }] });
    const first = invoke([name, "--value", "first-invocation"], true);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(first.stdout.trim(), "provider ran: first-invocation");
    assert.doesNotMatch(first.stderr, /the built-in wins/);
    assert.ok(existsSync(join(dirname(dirname(prior)), version, "selection.json")));
    passed++;
  }
  function checkInventoryAndPin(): void {
    const name = "connector-selection-probe";
    const pkg = join(sandbox, name);
    mkdirSync(pkg, { mode: 0o700 });
    json(join(pkg, "package.json"), { name, version: "1.0.0", type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" } });
    writeFileSync(join(pkg, "index.js"), `import {registry} from '@cotal-ai/core'; registry.register({kind:'command',name:'${name}',summary:'fixture',run(){console.log('provider ran');}});`);
    const clean = join(sandbox, "inventory-config");
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: sandbox, env: { ...env, XDG_CONFIG_HOME: clean }, encoding: "utf8", timeout: 45_000 });
    const added = run("ext", "add", pkg);
    assert.equal(added.status, 0, added.stderr);
    const root = run("ext", "root").stdout.trim();
    const set = dirname(dirname(root));
    const fresh = run(name);
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.match(fresh.stdout, /provider ran/);
    const predecessor = join(sandbox, "predecessor-config");
    const priorSet = join(predecessor, "cotal", "installs", basename(dirname(dirname(set))), "sets", "0.0.1");
    const priorConfig = join(priorSet, "cotal");
    mkdirSync(priorSet, { recursive: true, mode: 0o700 });
    cpSync(dirname(root), priorConfig, { recursive: true, verbatimSymlinks: true });
    chmodSync(priorConfig, 0o700);
    const seed = join(priorConfig, "seed");
    mkdirSync(seed, { recursive: true, mode: 0o700 });
    json(join(seed, "authority.json"), { everSeeded: Object.keys(SEEDED_EXTENSIONS) });
    json(join(seed, "authority.bak.json"), { everSeeded: Object.keys(SEEDED_EXTENSIONS) });
    json(join(seed, "witness.json"), { initialized: true, firstGeneration: "0.0.1" });
    json(join(seed, "stamp.json"), { generation: "0.0.1" });
    json(join(dirname(priorSet), "current.json"), { v: 1, entry: cli, version: "0.0.1", root: priorConfig });
    const prior = (args: string[], automatic = false) => spawnSync(process.execPath, [cli, ...args], { cwd: sandbox, env: { ...env, XDG_CONFIG_HOME: predecessor, COTAL_SKIP_CONNECTOR_SEED: automatic ? undefined : "1" }, encoding: "utf8", timeout: 45_000 });
    const priorList = prior(["ext", "list", "--json"]);
    assert.match(priorList.stdout, /from 0\.0\.1; reconciliation to .* pending/, priorList.stderr);
    const migrated = prior([name], true);
    assert.equal(migrated.status, 0, migrated.stdout + migrated.stderr);
    assert.match(migrated.stdout, /provider ran/);
    assert.doesNotMatch(prior(["ext", "list", "--json"]).stdout, /reconciliation to .* pending/);
    json(join(set, "selection.json"), { v: 1, entry: cli, version, root: dirname(root) });
    rmSync(join(set, "holders"), { recursive: true, force: true });
    writeFileSync(join(set, "holders"), "blocked");
    const blocked = run(name);
    assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
    assert.ok(blocked.stderr.includes(join(set, "holders")), blocked.stderr);
    assert.doesNotMatch(blocked.stdout, /provider ran/);
    const manifest = JSON.parse(readFileSync(join(root, "extensions.json"), "utf8"));
    const legacy = join(sandbox, "legacy-config");
    mkdirSync(join(legacy, "cotal", "extensions"), { recursive: true, mode: 0o700 });
    json(join(legacy, "cotal", "extensions", "extensions.json"), manifest);
    const fallback = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: sandbox, env: { ...env, XDG_CONFIG_HOME: legacy }, encoding: "utf8", timeout: 45_000 });
    for (const args of [["ext", "list", "--json"], ["status", "--json"]]) {
      const read = fallback(...args);
      assert.match(read.stdout, /legacy shared inventory/);
      assert.ok(read.stdout.includes(`reconciliation to ${version} pending`));
    }
    const refused = fallback(name);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /legacy shared connector inventory.*ext seed --repair/);
    assert.doesNotMatch(refused.stdout, /provider ran/);
    passed++;
  }
  async function checkIsolatedCollection(): Promise<void> {
    const otherUidSet = retained(cli, "0.0.10");
    await checkOtherUid(env, () => {
      const result = invoke(["ext", "seed"]);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(existsSync(otherUidSet));
      assert.match(result.stderr, /Connector set 0\.0\.10 kept .* a Cotal process is running under another account/);
    });
    checkCensusDeadline(cli, sandbox, env, otherUidSet);
    const procFixture = join(import.meta.dirname, "fixtures/connector-retention-proc.mjs");
    const after = spawnSync(process.execPath, ["--import", procFixture, cli, "ext", "seed"], { cwd: sandbox, env, encoding: "utf8", timeout: 45_000 });
    assert.equal(after.status, 0, after.stderr);
    assert.equal(existsSync(otherUidSet), false, `remove the idle set after the other-UID process exits, even with 520 additional kernel threads: ${after.stderr}`);
    passed += 3;
    console.log("Verified removal, cross-UID retention and census deadline");
  }
  function keptHint(result: ReturnType<typeof invoke>, version: string, reason: string | RegExp): void {
    assert.equal(result.status, 0, result.stderr);
    const hints = JSON.parse(result.stdout).result.hints as string[];
    assert.ok(hints.some(hint => hint.startsWith(`Connector set ${version} kept (`) && (typeof reason === "string" ? hint.includes(reason) : reason.test(hint))), hints.join("\n"));
  }
  /** A kept set's reason, from the per-set lines `cotal ext seed` prints. */
  function keptLine(output: string, version: string, reason: string | RegExp): void {
    const line = output.split("\n").find(row => row.startsWith(`Connector set ${version} kept (`));
    assert.ok(line && (typeof reason === "string" ? line.includes(reason) : reason.test(line)), output);
  }
  function reclaimedOrUnknown(path: string, seed: ReturnType<typeof invoke>): void {
    assert.equal(seed.status, 0, seed.stderr);
    if (isolated) assert.equal(existsSync(path), false, `${basename(path)} must be reclaimed`);
    else if (existsSync(path)) keptLine(seed.stderr, basename(path), /local process liveness could not be verified|the process check did not finish within|a Cotal process is running under another account/);
  }
  const processes: ReturnType<typeof spawn>[] = [];
  async function hold(...argv: string[]) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...argv], { env, stdio: "ignore" });
    processes.push(child);
    await once(child, "spawn");
    return child;
  }
  async function stop(child: ReturnType<typeof spawn>, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill(signal);
    await once(child, "exit");
  }
  try {
    install(cli, version);
    if (only === "command") { checkReconciledCommand(); return; }
    if (!isolated) checkInventoryAndPin();
    if (only === "inventory") return;
    install(foreign, other);
    const idleSet = retained(cli, oldest), heldSet = retained(cli, held), unreadableSet = retained(cli, unreadable);
    const own = retained(cli, version, true), separate = retained(foreign, other, true);
    const liveLegacy = retained(cli, olderLive);
    mkdirSync(join(heldSet, "holders"), { mode: 0o700 });
    json(join(heldSet, "holders-v1.json"), { v: 1 });
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    json(join(heldSet, "holders/seat.json"), { v: 1, manager: "local", agent: "seat", custody: { pid: process.pid, start: processStartToken(process.pid), boot } });
    mkdirSync(join(unreadableSet, "holders"), { mode: 0o700 });
    json(join(unreadableSet, "holders-v1.json"), { v: 1 });
    writeFileSync(join(unreadableSet, "holders/seat.json"), "{", { mode: 0o600 });
    // A live process with a canonical foreign entry does not answer this installation.
    const manager = await hold(foreign, "supervise");
    const legacy = await hold(join(liveLegacy, "cotal/seed/payload"));
    const fdSet = retained(cli, "0.0.6"), cwdSet = retained(cli, "0.0.7"), mapSet = retained(cli, "0.0.9");
    for (const set of [fdSet, cwdSet, mapSet]) {
      mkdirSync(join(set, "holders"), { mode: 0o700 });
      json(join(set, "holders-v1.json"), { v: 1 });
    }
    const file = join(fdSet, "cotal/seed/payload");
    const fdHolder = spawn(process.execPath, ["-e", 'process.stdin.once("data", path => { require("node:fs").openSync(path.toString(), "r"); console.log("ready"); }); setInterval(() => {}, 1000);'], { env, stdio: ["pipe", "pipe", "inherit"] });
    processes.push(fdHolder);
    fdHolder.stdin!.end(file);
    await once(fdHolder.stdout!, "data");
    const cwdHolder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env, cwd: join(cwdSet, "cotal"), stdio: "ignore" });
    processes.push(cwdHolder);
    await once(cwdHolder, "spawn");
    const binary = buildEvidenceProcess(sandbox);
    let mapHolder: ChildProcess | undefined;
    if (binary) {
      mapHolder = spawn(binary, ["map"], { env, stdio: ["pipe", "pipe", "inherit"] });
      processes.push(mapHolder);
      const path = join(mapSet, "cotal/seed/payload");
      mapHolder.stdin!.end(`${path}\n`);
      await waitForProcessEvidence(mapHolder, () => !!mapHolder?.pid && readFileSync(`/proc/${mapHolder.pid}/maps`, "utf8").includes(path));
    }
    const automatic = invoke(["ext", "remove", "@fixture/absent"], true);
    assert.equal(automatic.status, 0, automatic.stdout + automatic.stderr);
    // The seed writes a new copy beside the old one and selects it, so read the stamp from the selected copy.
    const selectedRoot = JSON.parse(readFileSync(join(own, "selection.json"), "utf8")).root as string;
    assert.equal(dirname(selectedRoot), own, "the selected connector copy stays inside this installation's set");
    assert.equal(JSON.parse(readFileSync(join(selectedRoot, "seed/stamp.json"), "utf8")).generation, version);
    if (isolated) assert.equal(existsSync(idleSet), false, "the automatic seed reclaims an idle set on a quiet machine");
    assert.ok([fdSet, cwdSet].every(existsSync), "automatic seed keeps the marked sets open in a process or in use as its working directory");
    const afterAutomatic = invoke(["ext", "seed"]);
    reclaimedOrUnknown(idleSet, afterAutomatic);
    for (const version of ["0.0.6", "0.0.7"]) keptLine(afterAutomatic.stderr, version, "a running process could still use this set");
    if (mapHolder) {
      assert.ok(existsSync(mapSet), "automatic seed keeps the set with a mapped file");
      keptLine(afterAutomatic.stderr, "0.0.9", "a running process could still use this set");
      await stop(mapHolder, "SIGKILL");
      passed++;
    }
    await stop(fdHolder);
    await stop(cwdHolder);
    if (isolated) await checkIsolatedCollection();
    const unknownSet = retained(cli, "0.0.8");
    mkdirSync(join(unknownSet, "holders"), { mode: 0o700 });
    json(join(unknownSet, "holders-v1.json"), { v: 1 });
    if (binary) await checkUnreadableProcess(binary, env, () => {
      const seed = invoke(["ext", "seed"]);
      assert.equal(seed.status, 0, seed.stderr);
      assert.equal(existsSync(unknownSet), true, "an unreadable live process protects a marked set");
      assert.match(seed.stderr, /Connector set 0\.0\.8 kept .* local process liveness could not be verified/);
      const status = invoke(["status", "--json"]);
      assert.equal(status.status, 0, status.stderr);
      const hints = (JSON.parse(status.stdout).result.hints as string[]).join("\n");
      assert.match(hints, /^\d+ older connector sets use (?:at least )?\d+\.\d (?:MiB|GiB) on disk\. Run `(?:pnpm )?cotal ext seed` to remove the ones nothing uses\.$/m);
      assert.doesNotMatch(hints, /Connector set 0\.0\.8 kept/, "status reports this installation's sets in one line");
      passed++;
    });
    const seed = invoke(["ext", "seed"]);
    assert.equal(seed.status, 0, seed.stderr);
    assert.ok([heldSet, liveLegacy, unreadableSet, own, separate].every(existsSync), "live, unreadable, current and foreign sets stay");
    assert.match(seed.stderr, /Connector set 0\.0\.4 kept \((?:1\.\d MiB on disk|size unavailable)\): it belongs to a separate installation/);
    for (const set of [fdSet, cwdSet, mapSet, unknownSet]) reclaimedOrUnknown(set, seed);
    // A holder that can't be parsed counts as one whose exit can't be verified, so its set is kept for its holder.
    keptLine(seed.stderr, unreadable, /\((?:1\.\d MiB on disk|size unavailable)\): a seat holder is live or its exit cannot be verified\./);
    assert.equal(manager.exitCode, null, "collection must not stop the foreign process");
    await stop(legacy);
    const retry = invoke(["ext", "seed"]);
    assert.equal(retry.status, 0, retry.stderr);
    reclaimedOrUnknown(liveLegacy, retry);
    const payloads = join(separate, "cotal/extra");
    mkdirSync(payloads);
    for (let i = 0; i < 5001; i++) writeFileSync(join(payloads, String(i)), "");
    keptHint(invoke(["status", "--json"]), other!, "(size unavailable): it belongs to a separate installation");
    passed++;
  } finally {
    for (const child of processes) await stop(child, "SIGKILL");
    rmSync(sandbox, { recursive: true, force: true });
  }
}

if (process.platform === "linux" && commandOnly) {
  await checkInstalledSeedCollection("command");
} else if (process.platform === "linux") {
  const cells = isolated ? 0 : isolatedCollection();
  if (cells) {
    passed += cells;
    await checkInstalledSeedCollection("inventory");
  } else {
    await checkInstalledSeedCollection();
    passed++;
  }
  if (!isolated) await checkInstalledSeedCollection("command");
}
emitSentinel({ passed, failed: 0 });
