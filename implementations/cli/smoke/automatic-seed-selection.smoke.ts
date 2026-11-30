import "./update-isolation.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { SEEDED_EXTENSIONS, processStartToken } from "@cotal-ai/workspace";

const root = mkdtempSync(join(tmpdir(), "auto-seed-selection-"));
const entry = join(root, "prefix/lib/node_modules/cotal-ai/dist/cotal.js");
mkdirSync(join(entry, ".."), { recursive: true, mode: 0o700 });
writeFileSync(entry, "// installed entry\n");
writeFileSync(join(entry, "../..", "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.166.0", bin: { cotal: "./dist/cotal.js" } }));
const guard = pathToFileURL(join(import.meta.dirname, "../src/seed/manager-guard.ts")).href;
let passed = 0;
for (const scenario of ["selected", "canonical", "invalid", "downgrade"] as const) {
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

async function checkInstalledSeedCollection(): Promise<void> {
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
  const invoke = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: sandbox, env, encoding: "utf8", timeout: 45_000 });
  const processes: ReturnType<typeof spawn>[] = [];
  async function hold(...argv: string[]) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...argv], { env, stdio: "ignore" });
    processes.push(child);
    await once(child, "spawn");
    return child;
  }
  async function stop(child: ReturnType<typeof spawn>): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    await once(child, "exit");
  }
  try {
    install(cli, version);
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
    const seed = invoke(["ext", "seed"]);
    assert.equal(seed.status, 0, seed.stderr);
    assert.equal(existsSync(idleSet), false, `explicit seed collects the older unmarked set when no local process can use it\n${seed.stdout}${seed.stderr}`);
    assert.ok([heldSet, liveLegacy, unreadableSet, own, separate].every(existsSync), "live, unreadable, current and foreign sets stay");
    assert.match(seed.stderr, /Connector set 0\.0\.4 kept \(1\.\d MiB on disk\): it belongs to a separate installation/);
    const status = invoke(["status", "--json"]);
    assert.equal(status.status, 0, status.stderr);
    const result = JSON.parse(status.stdout).result;
    assert.match(result.hints.join("\n"), /Connector set 0\.0\.3 kept \(1\.\d MiB on disk\): holder or connector state could not be read/);
    assert.equal(manager.exitCode, null, "collection must not stop the foreign process");
    await stop(legacy);
    const retry = invoke(["ext", "seed"]);
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(existsSync(liveLegacy), false, "an explicit seed retries collection once the old process exits");
  } finally {
    for (const child of processes) await stop(child);
    rmSync(sandbox, { recursive: true, force: true });
  }
}

if (process.platform === "linux") {
  await checkInstalledSeedCollection();
  passed++;
}
emitSentinel({ passed, failed: 0 });
