import "../../implementations/cli/smoke/update-isolation.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { extensionsManifestPath, SEEDED_EXTENSIONS, UPDATE_HOUR_MS } from "@cotal-ai/workspace";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { automaticUpdates } from "../daemon/auto-update.js";

if (process.platform !== "linux") skipSuite("automatic inventory repair fixture uses an isolated POSIX npm installation");
const root = mkdtempSync(join(tmpdir(), "auto-corrupt-inventory-"));
for (const key of Object.keys(process.env)) if (/^(COTAL_|npm_config_)/i.test(key)) delete process.env[key];
Object.assign(process.env, { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"), COTAL_HOME: join(root, "cotal") });
const home = process.env.COTAL_HOME!;
const version = "1.0.0";
const attemptFile = join(home, "update-attempt.json");
const checkFile = join(home, "update-check.json");
mkdirSync(home, { recursive: true, mode: 0o700 });
const manifest = extensionsManifestPath();
mkdirSync(dirname(manifest), { recursive: true, mode: 0o700 });

async function schedulerTick(failures = 0, paused = false) {
  const now = Date.now();
  writeFileSync(checkFile, JSON.stringify({ v: 1, latest: version, checkedAt: now, attemptedAt: now, firstSeenAt: now - 2 * UPDATE_HOUR_MS }));
  writeFileSync(attemptFile, JSON.stringify({ version, failures, result: "due", next: 0 }));
  let handoffs = 0;
  const reports: string[] = [];
  mock.timers.enable({ apis: ["setInterval"] });
  const updates = automaticUpdates({ version, testDetachedUpdater: true, eligible: () => true,
    prepare: async () => { handoffs++; throw new Error("fixture stops before launching an updater"); },
    abort: async () => {}, report: line => reports.push(line) });
  try {
    mock.timers.tick(30_000);
    const deadline = Date.now() + 10_000;
    if (paused) await updates.close();
    else while (Date.now() < deadline && JSON.parse(readFileSync(attemptFile, "utf8")).next === 0 && !reports.length) await delay(25);
    return { handoffs, status: updates.status(), reports };
  } finally {
    await updates.close();
    mock.timers.reset();
  }
}

writeFileSync(manifest, '{"extensions":[]}', { mode: 0o600 });
const current = await schedulerTick();
assert.equal(current.handoffs, 0);
assert.equal(current.status.lastResult, "up to date", "a readable list with nothing pending stays up to date");

const damaged = '{"extensions":[';
writeFileSync(manifest, damaged, { mode: 0o600 });
const corrupt = await schedulerTick();
assert.equal(corrupt.handoffs, 1, JSON.stringify(corrupt));
assert.notEqual(corrupt.status.lastResult, "up to date");
assert.equal(readFileSync(manifest, "utf8"), damaged);
if (process.getuid && process.getuid() !== 0) {
  chmodSync(manifest, 0);
  const denied = await schedulerTick();
  assert.equal(denied.handoffs, 0);
  assert.match(denied.status.lastResult, /couldn't read its extensions list/);
  chmodSync(manifest, 0o600);
}
const capped = await schedulerTick(2);
assert.equal(capped.handoffs, 0);
assert.equal(capped.status.failures, 2);
assert.equal(capped.status.nextAttempt, undefined);
assert.match(capped.status.lastResult, /failed twice/);
const damagedSchedulerRecord = join(home, "update-recovery.json");
writeFileSync(damagedSchedulerRecord, "{broken", { mode: 0o600 });
const paused = await schedulerTick(0, true);
assert.equal(paused.handoffs, 0);
assert.equal(paused.status.automatic, false);
assert.match(paused.status.lastResult, /Cotal couldn't verify the last update/);
assert.equal(JSON.parse(readFileSync(attemptFile, "utf8")).result, "due");
assert.equal(readFileSync(damagedSchedulerRecord, "utf8"), "{broken");
rmSync(damagedSchedulerRecord);
console.log("PASS a due automatic tick starts nothing while the recovery record is damaged");
rmSync(dirname(manifest), { recursive: true });
writeFileSync(dirname(manifest), "blocked");
const blocked = await schedulerTick();
assert.equal(blocked.handoffs, 0);
assert.match(blocked.status.lastResult, /couldn't read its extensions list/);
console.log("PASS same-version corrupt inventory hands off; permission, blocked directory and capped version do not, and an unreadable list is never up to date");

const repoBin = join(import.meta.dirname, "..");
const installedVersion = JSON.parse(readFileSync(join(repoBin, "package.json"), "utf8")).version as string;
const builtIn = SEEDED_EXTENSIONS.web!.pkg;
const workspace = pathToFileURL(join(repoBin, "node_modules/@cotal-ai/workspace/dist/index.js")).href;
const identity = (entry: string) => `Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), { value: Object.freeze(${JSON.stringify({ logicalEntry: entry, loadedEntry: entry })}) });`;
const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
const envFor = (dir: string) => ({ ...ambient, HOME: dir, USERPROFILE: dir, COTAL_HOME: join(dir, "state"), XDG_CONFIG_HOME: join(dir, "config"), COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1" });

function cli(dir: string, entry: string, env: NodeJS.ProcessEnv, ...words: string[]) {
  const result = spawnSync(process.execPath, [entry, ...words], { cwd: dir, env, encoding: "utf8", timeout: 90_000 });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
}

function snapshot(path: string): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  for (const file of readdirSync(path, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) {
      const name = join(file.parentPath, file.name);
      files[name.slice(path.length + 1)] = readFileSync(name);
    }
  }
  return files;
}

function fixture(name: string, retained: boolean) {
  const dir = join(root, name), env = envFor(dir), prefix = join(dir, "npm");
  const installed = join(prefix, "lib/node_modules/cotal-ai"), dist = join(installed, "dist");
  const entry = retained ? join(dist, "cotal.js") : join(repoBin, "dist/cotal.js");
  for (const path of [env.COTAL_HOME, env.XDG_CONFIG_HOME, join(prefix, "bin"), dist]) mkdirSync(path, { recursive: true, mode: 0o700 });
  if (retained) {
    copyFileSync(join(repoBin, "package.json"), join(installed, "package.json"));
    copyFileSync(join(repoBin, "dist/cotal.js"), entry);
    symlinkSync(entry, join(prefix, "bin/cotal"));
    for (const item of readdirSync(join(repoBin, "dist")).filter(item => item !== "cotal.js")) symlinkSync(join(repoBin, "dist", item), join(dist, item));
    symlinkSync(join(repoBin, "node_modules"), join(installed, "node_modules"));
    symlinkSync(join(repoBin, "scripts"), join(installed, "scripts"));
  }
  let selected = join(env.XDG_CONFIG_HOME, "cotal");
  if (retained) {
    const setup = spawnSync(process.execPath, ["--input-type=module", "-e", `${identity(entry)} const { retainConnectorConfig } = await import(${JSON.stringify(workspace)}); console.log(retainConnectorConfig());`], { env, encoding: "utf8" });
    assert.equal(setup.status, 0, setup.stderr);
    selected = setup.stdout.trim();
  }
  const extensions = join(selected, "extensions"), seed = join(selected, "seed");
  for (const path of [seed, join(extensions, "node_modules/third-party-fixture")]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const inventory = join(extensions, "extensions.json");
  writeFileSync(inventory, damaged);
  writeFileSync(join(extensions, "node_modules/third-party-fixture/package.json"), '{"name":"third-party-fixture","version":"1.0.0"}');
  writeFileSync(join(extensions, "package-lock.json"), '{"name":"cotal-extensions","lockfileVersion":3,"packages":{}}');
  writeFileSync(join(seed, "authority.json"), JSON.stringify({ everSeeded: Object.keys(SEEDED_EXTENSIONS) }));
  writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: installedVersion }));
  writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: installedVersion }));
  if (name === "retained") {
    const installedBuiltIn = join(extensions, "node_modules", builtIn);
    const bundled = join(installed, "seeded-connectors/web");
    const metadata = JSON.stringify({ name: builtIn, version: installedVersion, type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": installedVersion } });
    for (const dir of [installedBuiltIn, bundled]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "package.json"), metadata);
      writeFileSync(join(dir, "index.js"), `import { registry } from '@cotal-ai/core'; registry.register({ kind:'commands', name:'fixture-web', commands:[{name:'fixture-web',summary:'Fixture',run(){}}] });`);
    }
  }
  const npm = join(prefix, "bin/npm"), calls = join(dir, "npm-calls");
  const attempt = join(env.COTAL_HOME, "update-attempt.json");
  const latest = join(dir, "latest");
  writeFileSync(latest, installedVersion);
  writeFileSync(npm, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, args.join(' ') + ${JSON.stringify("\n")});
if (args.includes('view') && args.includes('version')) console.log(JSON.stringify(fs.readFileSync(${JSON.stringify(latest)}, 'utf8')));
else if (args.includes('root')) console.log(${JSON.stringify(join(prefix, "lib/node_modules"))});
else if (args.includes('--version')) console.log('10.9.2');
else if (args[0] === 'install' && args.includes('--install-links')) {
  const path = require('node:path');
  const prefix = args[args.indexOf('--prefix') + 1];
  const source = args.slice(args.indexOf('--install-links') + 1).find((arg) => !arg.startsWith('--'));
  const meta = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  const target = path.join(prefix, 'node_modules', meta.name);
  fs.mkdirSync(path.dirname(target), {recursive:true});
  fs.cpSync(source, target, {recursive:true});
  fs.writeFileSync(path.join(prefix,'package.json'), JSON.stringify({ name:'cotal-extensions', private:true, dependencies:{[meta.name]:'file:'+source} }));
  fs.writeFileSync(path.join(prefix,'package-lock.json'), JSON.stringify({lockfileVersion:3,packages:{'':{dependencies:{[meta.name]:'file:'+source}},['node_modules/'+meta.name]:{version:meta.version}}}));
}
else process.exitCode = 1;
`, { mode: 0o700 });
  Object.assign(env, { PATH: `${dirname(npm)}${delimiter}${process.env.PATH}`, npm_config_prefix: prefix });
  return { dir, entry, env, retained, selected, calls, attempt, latest };
}

const manual = fixture("manual", true);
const beforeManual = snapshot(manual.selected);
const manualResult = cli(manual.dir, manual.entry, manual.env, "update", "--self");
assert.equal(manualResult.status, 1, manualResult.output);
assert.match(manualResult.output, /corrupt extensions manifest.*ext seed --repair/s);
assert.deepEqual(snapshot(manual.selected), beforeManual);
console.log("PASS manual self-update refuses and preserves the damaged inventory");

function automatic(f: ReturnType<typeof fixture>, version = installedVersion, failures = 0) {
  writeFileSync(f.attempt, JSON.stringify({ version, failures, result: "due", next: 0 }));
  return cli(f.dir, f.entry, { ...f.env, COTAL_AUTO_UPDATE: "1" }, "update", "--self");
}

/** Use the real updater with controlled post-repair callbacks, independent of other Managers on the host. */
function automaticWithUpdateFixture(f: ReturnType<typeof fixture>, phase?: "replacement" | "execution") {
  const newer = phase === "replacement";
  const version = newer ? "99.0.0" : installedVersion;
  writeFileSync(f.attempt, JSON.stringify({ version, failures: 0, result: "due", next: 0 }));
  const now = Date.now();
  writeFileSync(join(f.env.COTAL_HOME, "update-check.json"), JSON.stringify({ v: 1, latest: version, firstSeenAt: now - 2 * UPDATE_HOUR_MS, checkedAt: now, attemptedAt: now }));
  const updateModule = pathToFileURL(join(repoBin, "../implementations/cli/dist/commands/update.js")).href;
  const driver = join(f.dir, "update-fixture.mjs");
  writeFileSync(driver, `${identity(f.entry)}
    process.argv[1] = ${JSON.stringify(f.entry)};
    const { update, updateRuntime } = await import(${JSON.stringify(updateModule)});
    const { loadExtensionsManifest } = await import(${JSON.stringify(workspace)});
    const assert = (await import('node:assert/strict')).default;
    const rt = { ...updateRuntime,
      isCurrent() { loadExtensionsManifest(); return true; },
      ${phase === "execution" ? "preflightExecution() { throw new Error('fixture execution preflight failure'); }," : ""}
      ${newer ? `preflightReplacement: async () => {
        assert.ok(loadExtensionsManifest());
        console.log('fixture reached replacement preflight with a readable inventory');
        throw new Error('fixture subsequent update failure');
      },` : ""}
    };
    await update({values:{self:true}, raw:['--self'], positionals:[]}, rt);
  `);
  const result = spawnSync(process.execPath, [driver], { cwd: f.dir, env: { ...f.env, COTAL_AUTO_UPDATE: "1" }, encoding: "utf8", timeout: 90_000 });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
}

function checkCountedRefusals(f: ReturnType<typeof fixture>, reason: RegExp): void {
  const before = snapshot(f.selected);
  const selection = join(dirname(f.selected), "selection.json");
  const selectedBefore = f.retained ? readFileSync(selection) : undefined;
  for (const previous of [0, 1]) {
    const result = automatic(f, installedVersion, previous);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, reason);
    const attempt = JSON.parse(readFileSync(f.attempt, "utf8"));
    assert.equal(attempt.failures, previous + 1);
    assert.equal(attempt.deferred, undefined);
    assert.ok(attempt.next > Date.now() + (previous ? 23 : 0.9) * UPDATE_HOUR_MS);
    assert.deepEqual(snapshot(f.selected), before);
    if (f.retained)
      assert.deepEqual(readFileSync(selection), selectedBefore);
  }
  assert.equal(existsSync(f.calls), false);
}

const unretained = fixture("unretained", false);
const unretainedConfig = unretained.env.XDG_CONFIG_HOME;
const unretainedInventory = join(unretained.selected, "extensions", "extensions.json");
// Old modification times expose even a rewrite that happened to put the same bytes back.
utimesSync(unretainedInventory, new Date(), new Date("2000-01-01T00:00:00Z"));
const metadata = () => Object.fromEntries([unretainedConfig, ...readdirSync(unretainedConfig, { recursive: true, withFileTypes: true })
  .map(entry => join(entry.parentPath, entry.name))].map(path => {
  const { ino, mode, size, mtimeNs, ctimeNs, birthtimeNs } = lstatSync(path, { bigint: true });
  // Reads may advance atime; modification and change time certify that no write was done.
  return [path, { ino, mode, size, mtimeNs, ctimeNs, birthtimeNs }];
}));
const unretainedBytes = snapshot(unretainedConfig);
const unretainedMetadata = metadata();
checkCountedRefusals(unretained, /without a separate connector copy/);
assert.deepEqual(snapshot(unretainedConfig), unretainedBytes);
assert.deepEqual(metadata(), unretainedMetadata);
console.log("PASS no retention: no connector writes or npm; both refusals counted");
console.log("PASS no copy: read-only corruption check leaves the config tree's bytes and file times unchanged");

const failed = fixture("repair-failure", true);
// A newer seed store must not be repaired by this executable, even inside the working copy.
writeFileSync(join(failed.selected, "seed/stamp.json"), '{"generation":"99.0.0"}');
checkCountedRefusals(failed, /does not move it back to an older one/);
console.log("PASS failed copy repair is counted and leaves the original tree untouched");

const linked = fixture("linked-seed", true);
const outsideSeed = join(linked.dir, "outside-seed");
mkdirSync(outsideSeed);
writeFileSync(join(outsideSeed, "keep"), "not part of the working copy");
symlinkSync(outsideSeed, join(linked.selected, "seed", "store"));
checkCountedRefusals(linked, /seed store contains a link/);
assert.deepEqual(snapshot(outsideSeed), { keep: Buffer.from("not part of the working copy") });
console.log("PASS a copied seed-store link cannot redirect repair outside the working copy");

async function repairBesideReader(): Promise<void> {
  const f = fixture("retained", true);
  const before = snapshot(f.selected);
  const reader = spawn(process.execPath, ["--input-type=module", "-e", `${identity(f.entry)}
    const { pinConnectorConfig } = await import(${JSON.stringify(workspace)});
    const fs = await import('node:fs');
    const path = await import('node:path');
    const root = pinConnectorConfig();
    const fd = fs.openSync(path.join(root, 'extensions/extensions.json'), 'r');
    process.send({ root });
    process.on('message', () => process.send({ same: fs.readFileSync(fd, 'utf8') === ${JSON.stringify(damaged)} }));
  `], { env: f.env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const done = once(reader, "exit");
  const read = () => Promise.race([once(reader, "message").then(([message]) => message), done.then(([code]) => assert.fail(`retained reader exited: ${code}`)), delay(10_000, undefined, { ref: false }).then(() => assert.fail("retained reader did not answer"))]);
  try {
    assert.deepEqual(await read(), { root: f.selected });
    const result = automaticWithUpdateFixture(f);
    console.log(result.output);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /connectors reconciled/);
    assert.doesNotMatch(result.output, /No connector reconciliation was run/);
    assert.match(result.output, /quarantined a corrupt extensions manifest.*third-party extensions.*must be `cotal ext add`ed again/);
    const current = JSON.parse(readFileSync(join(dirname(f.selected), "selection.json"), "utf8")).root as string;
    assert.notEqual(current, f.selected);
    const extensions = join(current, "extensions");
    const backups = readdirSync(extensions).filter(name => name.startsWith("extensions.json.corrupt."));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(extensions, backups[0]!), "utf8"), damaged);
    assert.deepEqual(snapshot(f.selected), before);
    reader.send("check");
    assert.deepEqual(await read(), { same: true });
    assert.equal(JSON.parse(readFileSync(f.attempt, "utf8")).result, "connectors reconciled");
    assert.deepEqual(JSON.parse(readFileSync(join(extensions, "extensions.json"), "utf8")).extensions.map((entry: { pkg: string }) => entry.pkg), [builtIn]);
  } finally {
    reader.kill();
    await done;
  }
}

await repairBesideReader();
console.log("PASS retained reader keeps its old bytes while automatic update publishes the repaired inventory");

const newer = fixture("newer", true);
const target = "99.0.0";
writeFileSync(newer.latest, target);
const next = automaticWithUpdateFixture(newer, "replacement");
console.log(next.output);
assert.equal(next.status, 1, next.output);
assert.match(next.output, /quarantined a corrupt extensions manifest/);
assert.match(next.output, /fixture reached replacement preflight with a readable inventory/);
assert.match(next.output, /installed daemon preflight: fixture subsequent update failure/);
const published = JSON.parse(readFileSync(join(dirname(newer.selected), "selection.json"), "utf8")).root as string;
assert.notEqual(published, newer.selected);
const publishedExtensions = join(published, "extensions");
const publishedInventory = JSON.parse(readFileSync(join(publishedExtensions, "extensions.json"), "utf8"));
assert.deepEqual(publishedInventory.extensions, [], "the later update leaves removed built-ins out of the repaired inventory");
for (const { pkg } of Object.values(SEEDED_EXTENSIONS))
  assert.equal(existsSync(join(publishedExtensions, "node_modules", pkg)), false, `${pkg} stays removed on disk`);
const damagedBackups = readdirSync(publishedExtensions).filter(name => name.startsWith("extensions.json.corrupt."));
assert.equal(damagedBackups.length, 1);
assert.deepEqual(readFileSync(join(publishedExtensions, damagedBackups[0]!)), Buffer.from(damaged));
const newerAttempt = JSON.parse(readFileSync(newer.attempt, "utf8"));
assert.equal(newerAttempt.result, "installed daemon preflight refused");
assert.equal(newerAttempt.failures, 0, "the ordinary non-standing update deferral is not a failed repair");
console.log("PASS the subsequent update failure preserves the repaired list, removed built-ins and original quarantine bytes");

const noWitnessReason = /Cotal can't tell which built-in connectors were removed from this computer, so it didn't rebuild the extensions list\. Run `cotal ext seed --repair` to rebuild it yourself\./;
for (const state of ["authority-present", "authority-absent", "invalid-witness"]) {
  const f = fixture(`witness-${state}`, true);
  const seed = join(f.selected, "seed");
  const authority = join(seed, "authority.json");
  if (state === "authority-present") copyFileSync(authority, join(seed, "authority.bak.json"));
  if (state === "authority-absent") rmSync(authority);
  const witness = join(seed, "witness.json");
  if (state === "invalid-witness") writeFileSync(witness, "{");
  else rmSync(witness);
  checkCountedRefusals(f, noWitnessReason);
  console.log(`PASS missing or unreadable witness (${state}) refuses twice with the selection unchanged`);
}

const lostAuthority = fixture("lost-authority", true);
rmSync(join(lostAuthority.selected, "seed/authority.json"));
checkCountedRefusals(lostAuthority, /seed authority is lost and no backup remains/);
console.log("PASS witness without either authority record refuses twice without publishing");

const backupAuthority = fixture("backup-authority", true);
const authority = join(backupAuthority.selected, "seed/authority.json");
copyFileSync(authority, join(backupAuthority.selected, "seed/authority.bak.json"));
rmSync(authority);
const fromBackup = automaticWithUpdateFixture(backupAuthority);
assert.equal(fromBackup.status, 0, fromBackup.output);
const backupRoot = JSON.parse(readFileSync(join(dirname(backupAuthority.selected), "selection.json"), "utf8")).root as string;
assert.notEqual(backupRoot, backupAuthority.selected);
assert.deepEqual(JSON.parse(readFileSync(join(backupRoot, "extensions/extensions.json"), "utf8")).extensions, []);
assert.equal(existsSync(join(backupRoot, "extensions/node_modules", builtIn)), false);
assert.deepEqual(JSON.parse(readFileSync(join(backupRoot, "seed/authority.json"), "utf8")).everSeeded.sort(), Object.keys(SEEDED_EXTENSIONS).sort());
console.log("PASS backed-up authority keeps the removed built-in out of the list and off disk");

const damagedRecovery = fixture("damaged-recovery", true);
const recoveryFile = join(damagedRecovery.env.COTAL_HOME, "update-recovery.json");
writeFileSync(recoveryFile, "{broken", { mode: 0o600 });
const connectorConfig = join(damagedRecovery.env.XDG_CONFIG_HOME, "cotal");
const connectorBytes = snapshot(connectorConfig);
const connectorEntries = readdirSync(connectorConfig, { recursive: true }).sort();
const savedAttempt = Buffer.from(JSON.stringify({ version: installedVersion, failures: 1, result: "due", next: 0 }));
for (const hasAttempt of [false, true]) {
  if (hasAttempt) writeFileSync(damagedRecovery.attempt, savedAttempt);
  const refusal = cli(damagedRecovery.dir, damagedRecovery.entry, { ...damagedRecovery.env, COTAL_AUTO_UPDATE: "1" }, "update", "--self");
  assert.equal(refusal.status, 2, refusal.output);
  assert.match(refusal.output, /Cotal couldn't verify the last update\. The update record is still saved\./);
  assert.match(refusal.output, /Code:\s+LIFECYCLE_BLOCKED/);
  assert.deepEqual(readFileSync(recoveryFile), Buffer.from("{broken"));
  assert.deepEqual(snapshot(connectorConfig), connectorBytes);
  assert.deepEqual(readdirSync(connectorConfig, { recursive: true }).sort(), connectorEntries);
  if (hasAttempt) assert.deepEqual(readFileSync(damagedRecovery.attempt), savedAttempt);
  else assert.equal(existsSync(damagedRecovery.attempt), false);
  assert.equal(existsSync(damagedRecovery.calls), false);
}
console.log("PASS damaged recovery record refuses at the real entry without writing or publishing a copy");

const executionRefusal = fixture("execution-refusal", true);
const afterRepair = automaticWithUpdateFixture(executionRefusal, "execution");
assert.equal(afterRepair.status, 1, afterRepair.output);
assert.match(afterRepair.output, /fixture execution preflight failure; the damaged extensions list was repaired and nothing else was changed/);
assert.doesNotMatch(afterRepair.output, /no changes were made/);
assert.notEqual(JSON.parse(readFileSync(join(dirname(executionRefusal.selected), "selection.json"), "utf8")).root, executionRefusal.selected);
const executionControl = fixture("execution-refusal-valid-inventory", true);
writeFileSync(join(executionControl.selected, "extensions/extensions.json"), '{"extensions":[]}');
const withoutRepair = automaticWithUpdateFixture(executionControl, "execution");
assert.equal(withoutRepair.status, 1, withoutRepair.output);
assert.match(withoutRepair.output, /fixture execution preflight failure; no changes were made/);
assert.equal(JSON.parse(readFileSync(join(dirname(executionControl.selected), "selection.json"), "utf8")).root, executionControl.selected);
console.log("PASS execution preflight refusal says the repair was published");
emitSentinel({ passed: 15, failed: 0 });
