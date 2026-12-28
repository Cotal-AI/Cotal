// After building, run with pnpm exec tsx implementations/cli/smoke/update-runtime-entry.smoke.ts.
import strictAssert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionsManifest } from "@cotal-ai/workspace";
import { countedAssert, emitSentinel } from "../../../bin/smoke/sentinel.mjs";
import { SEED_BUILTINS } from "../src/seed/paths.js";
import { thirdPartyRoutes } from "./update-runtime-closure.fixture.js";

const currentClosure = /installed package closure is current/;
const integrityOf = (archive: Buffer): string => `sha512-${createHash("sha512").update(archive).digest("base64")}`;

const notServed = (unserved: readonly string[]): string => `the fixture registry does not serve ${unserved.join(", ")}; add it to the closure update-runtime-closure.fixture.ts pins`;

function run(args: string[], cwd: string, env: NodeJS.ProcessEnv, onSpawn?: (child: ReturnType<typeof spawn>) => void): Promise<{ status: number | null; output: string; stdout: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, timeout: 60_000 });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    child.once("error", reject);
    child.once("close", status => resolveRun({ status, output: stdout + stderr, stdout }));
    onSpawn?.(child);
  });
}

export async function repairRuntimeEntry(assert: typeof strictAssert): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "cotal-update-runtime-"));
  const repo = join(import.meta.dirname, "../../..");
  const pkg = "@cotal-ai/tmux";
  const version = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")).version as string;
  const config = join(home, "config");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:cotal_|npm_config_|(?:https?_proxy|all_proxy|proxy|no_proxy)$)/i.test(key)));
  const registryRequests: string[] = [];
  const registry = createServer((request, response) => {
    registryRequests.push(`${request.method} ${request.url} [${request.headers["npm-command"] ?? "no npm-command"}]`);
    const name = decodeURIComponent(request.url ?? "");
    if (closure?.handle(request, response)) return;
    if (name === "/cotal-ai" || name === `/${pkg}`) {
      const packageName = name.slice(1);
      response.setHeader("content-type", request.headers.accept?.includes("install-v1") ? "application/vnd.npm.install-v1+json" : "application/json");
      response.setHeader("vary", "Accept");
      response.end(JSON.stringify({ name: packageName, "dist-tags": { latest: version }, versions: {
        [version]: { name: packageName, version, dist: { tarball: `${origin}/tmux.tgz`, integrity: integrityOf(archive) } },
      } }));
    } else if (name === "/tmux.tgz" && !refuseArchive) {
      response.end(archive);
    } else {
      // npm's update notifier asks for /npm, and the archive route is refused on purpose in one phase. Anything else is a package the
      // fixture should serve.
      if (name !== "/npm" && name !== "/tmux.tgz") unserved.push(name);
      response.writeHead(404).end();
    }
  });
  const unserved: string[] = [];
  let origin: string, archive: Buffer, refuseArchive = false, closure: ReturnType<typeof thirdPartyRoutes> | undefined;
  try {
    const seed = join(config, "cotal", "seed");
    mkdirSync(seed, { recursive: true });
    for (const name of ["authority.json", "authority.bak.json"]) {
      writeFileSync(join(seed, name), JSON.stringify({ everSeeded: SEED_BUILTINS }));
    }
    writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: version }));
    writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: version }));
    Object.assign(env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, "cotal"), XDG_CONFIG_HOME: config,
      APPDATA: config, LOCALAPPDATA: config, XDG_RUNTIME_DIR: home, XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "xdg-cache"), XDG_STATE_HOME: join(home, "state"), npm_config_cache: join(home, "cache"),
      npm_config_userconfig: join(home, "user.npmrc"), npm_config_globalconfig: join(home, "global.npmrc"),
      COTAL_ALLOW_CHECKOUT_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_TELEMETRY: "off" });
    mkdirSync(env.COTAL_HOME!, { mode: 0o700 });
    mkdirSync(join(home, ".cotal"), { mode: 0o700 });
    const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", home, "--cache", join(home, "pack-cache")], {
      cwd: join(repo, "extensions/tmux"), env, encoding: "utf8", shell: process.platform === "win32", timeout: 30_000,
    });
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    archive = readFileSync(join(home, JSON.parse(packed.stdout)[0].filename));
    await new Promise<void>((resolveListen, reject) => registry.once("error", reject).listen(0, "127.0.0.1", resolveListen));
    origin = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
    env.npm_config_registry = origin;
    closure = thirdPartyRoutes(repo, home, () => origin);
    const cliEntry = join(repo, "bin/dist/cotal.js");
    const cli = async (...args: string[]) => {
      const result = await run([cliEntry, ...args], home, { ...env, COTAL_SKIP_CONNECTOR_SEED: "1" });
      assert.deepEqual(unserved, [], notServed(unserved));
      return result;
    };
    // Observe the fixture's empty custody without scanning host processes. The package repair uses the real updater and npm.
    // The updater re-executes this process, node flags included, for its extension verifiers. Given subcommand arguments the
    // script therefore runs the CLI entry, as the real entry would, instead of starting another update.
    const selfUpdate = async () => {
      const result = await selfUpdateRun();
      assert.deepEqual(unserved, [], notServed(unserved));
      return result;
    };
    const selfUpdateRun = () => run(["--input-type=module", "-e", `
      if (process.argv.length > 2) await import(${JSON.stringify(pathToFileURL(cliEntry).href)});
      else {
        const { executeUpdate, updateRuntime } = await import(${JSON.stringify(new URL("../dist/commands/update.js", import.meta.url).href)});
        process.exitCode = await executeUpdate(true, { ...updateRuntime, reportRunningManager: async () => "none" });
      }
    `, cliEntry], home, env);
    const added = await cli("ext", "add", `${pkg}@${version}`);
    assert.equal(added.status, 0, added.output);
    const root = await cli("ext", "root");
    assert.equal(root.status, 0, root.output);
    const entry = join(root.stdout.trim(), "node_modules", pkg, "dist/index.js");
    const original = readFileSync(entry);
    assert.ok(original.length > 0);
    const offlineCli = (...args: string[]) => run([cliEntry, ...args], home, { ...env, COTAL_SKIP_CONNECTOR_SEED: "1", CI: "false" });
    await assertOfflineRuntimeRepair(assert, offlineCli, env, entry, original, registryRequests);
    const brokenImport = 'import { notAnExportOfCore } from "@cotal-ai/core";\nvoid notAnExportOfCore;\n';
    for (const damage of ["missing", "empty", "import"]) {
      if (damage === "missing") renameSync(entry, join(home, "tmux-index.saved"));
      else if (damage === "empty") truncateSync(entry, 0);
      else writeFileSync(entry, brokenImport);
      const broken = await cli("runtimes", "--plain");
      assert.equal(broken.status, 4, broken.output);
      assert.match(broken.output, /tmux\s+installed - load failed/);
      if (damage === "import") assert.match(broken.output, /notAnExportOfCore/);
      refuseArchive = true;
      env.npm_config_cache = join(home, `empty-cache-${damage}`);
      const refused = await selfUpdate();
      assert.equal(refused.status, 1, refused.output);
      assert.match(refused.output, /extension set npm install failed/);
      assert.doesNotMatch(refused.output, currentClosure);
      if (damage === "missing") assert.throws(() => readFileSync(entry), { code: "ENOENT" });
      else assert.equal(readFileSync(entry, "utf8"), damage === "empty" ? "" : brokenImport);
      refuseArchive = false;
      const repaired = await selfUpdate();
      assert.equal(repaired.status, 0, repaired.output);
      assert.doesNotMatch(repaired.output, currentClosure);
      assert.deepEqual(readFileSync(entry), original);
      const runtimes = await cli("runtimes", "--plain");
      assert.equal(runtimes.status, 0, runtimes.output);
      assert.match(runtimes.output, /tmux\s+installed - (?:un)?reachable/);
    }
    if (process.platform === "linux") {
      const repeated = await selfUpdate();
      assert.equal(repeated.status, 0, repeated.output);
      assert.match(repeated.output, currentClosure);
    }
  } finally {
    if (registry.listening) await new Promise<void>(resolveClose => registry.close(() => resolveClose()));
    rmSync(home, { recursive: true, force: true });
  }
  if (process.platform === "linux") await repairPackedOffline(assert, repo, version);
}

async function assertOfflineRuntimeRepair(
  assert: typeof strictAssert, cli: (...args: string[]) => ReturnType<typeof run>,
  env: NodeJS.ProcessEnv, entry: string, original: Buffer, requests: readonly string[],
): Promise<void> {
  const count = requests.length;
  const warmCache = env.npm_config_cache!;
  const notifierStamp = join(warmCache, "..", "_update-notifier-last-checked");
  truncateSync(entry, 0);
  // Keep the package cache warm, but make npm's notifier eligible to check this run.
  rmSync(notifierStamp, { force: true });
  writeFileSync(env.npm_config_userconfig!, "offline=true\n");
  const repaired = await cli("update", "--self");
  assert.equal(repaired.status, 0, repaired.output);
  assert.match(repaired.stdout, /The latest-version check was skipped/);
  assert.doesNotMatch(repaired.output, /Offline extension repair.*did not finish/);
  assert.deepEqual(readFileSync(entry), original);
  const runtimes = await cli("runtimes", "--plain");
  assert.equal(runtimes.status, 0, runtimes.output);
  assert.match(runtimes.output, /tmux\s+installed - (?:un)?reachable/);

  const repeated = await cli("update", "--self");
  assert.equal(repeated.status, 0, repeated.output);
  assert.equal(repeated.output.trim(), "npm is in offline mode. The latest-version check was skipped.");
  assert.deepEqual(requests.slice(count), []);
  rmSync(env.npm_config_userconfig!);

  truncateSync(entry, 0);
  env.npm_config_offline = "true";
  env.npm_config_cache = `${warmCache}-cold`;
  rmSync(notifierStamp, { force: true });
  const missed = await cli("update", "--self");
  assert.equal(missed.status, 0, missed.output);
  assert.match(missed.output, /Offline extension repair for @cotal-ai\/tmux@\S+ did not finish: extension set npm install failed/);
  assert.equal(readFileSync(entry).length, 0);
  assert.deepEqual(requests.slice(count), []);
  writeFileSync(entry, original);
  env.npm_config_cache = warmCache;
  delete env.npm_config_offline;
}

function stagePackedCli(assert: typeof strictAssert, repo: string, home: string, env: NodeJS.ProcessEnv): string {
  const packed = spawnSync(process.execPath, [join(repo, "bin/scripts/copy-seeded-connectors.mjs")], { cwd: repo, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(packed.status, 0, packed.stdout + packed.stderr);
  const installed = join(home, "prefix/lib/node_modules/cotal-ai");
  const modules = join(installed, "node_modules");
  const scope = join(modules, "@cotal-ai");
  const cliPkg = join(scope, "cli");
  mkdirSync(cliPkg, { recursive: true });
  for (const name of ["dist", "package.json", "seeded-connectors"]) cpSync(join(repo, "bin", name), join(installed, name), { recursive: true });
  const workspaceModules = join(repo, "bin/node_modules");
  for (const [src, dest] of [[workspaceModules, modules], [join(workspaceModules, "@cotal-ai"), scope]]) {
    for (const name of readdirSync(src!)) if (!name.startsWith(".") && name !== "@cotal-ai" && name !== "cli")
      symlinkSync(join(src!, name), join(dest!, name), "dir");
  }
  const cliSource = join(repo, "implementations/cli");
  for (const name of ["dist", "package.json", "cotal-skills"])
    cpSync(join(cliSource, name), join(cliPkg, name), { recursive: true });
  symlinkSync(join(cliSource, "node_modules"), join(cliPkg, "node_modules"), "dir");
  const entry = join(installed, "dist/cotal.js");
  const bin = join(home, "prefix/bin");
  mkdirSync(bin);
  symlinkSync(entry, join(bin, "cotal"));
  env.PATH = `${bin}:${env.PATH ?? ""}`;
  return entry;
}

function filesWithTimes(root: string): Array<[string, number, number]> {
  return readdirSync(root, { recursive: true, encoding: "utf8" }).sort().flatMap(name => {
    const stat = lstatSync(join(root, name));
    return stat.isDirectory() ? [] : [[name, stat.size, stat.mtimeMs]];
  });
}

async function repairPackedOffline(assert: typeof strictAssert, repo: string, version: string): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "cotal-offline-packed-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:cotal_|claude_|claudecode|npm_config_|node_compile_cache|(?:https?_proxy|all_proxy|proxy|no_proxy)$)/i.test(key)));
  const config = join(home, "config");
  const tools = join(home, "tools");
  const cache = join(home, "npm-cache");
  const log = join(home, "npm.jsonl");
  const waiting = join(home, "npm-waiting");
  const resume = join(home, "npm-resume");
  const pkg = "@cotal-ai/tmux";
  const archiveResponse = (res: import("node:http").ServerResponse): void => { res.end(archive); };
  const unserved: string[] = [];
  let closure: ReturnType<typeof thirdPartyRoutes> | undefined;
  const registry = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? "");
    if (closure?.handle(req, res)) return;
    if (path === "/tmux.tgz") return archiveResponse(res);
    if (path !== `/${pkg}`) { if (path !== "/npm") unserved.push(path); res.writeHead(404).end(); return; }
    res.setHeader("content-type", req.headers.accept?.includes("install-v1") ? "application/vnd.npm.install-v1+json" : "application/json");
    res.setHeader("vary", "Accept");
    res.end(JSON.stringify({ name: pkg, "dist-tags": { latest: version }, versions: {
      [version]: { name: pkg, version, dist: { tarball: `${origin}/tmux.tgz`, integrity: integrityOf(archive) } },
    } }));
  });
  let archive: Buffer, origin: string;
  try {
    Object.assign(env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, "cotal"), XDG_CONFIG_HOME: config,
      XDG_RUNTIME_DIR: join(home, "runtime"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "xdg-cache"),
      TMPDIR: join(home, "tmp"), DO_NOT_TRACK: "1", npm_config_cache: cache, npm_config_update_notifier: "false",
      npm_config_fetch_retries: "0", npm_config_userconfig: join(home, "user.npmrc"), npm_config_globalconfig: join(home, "global.npmrc") });
    for (const dir of [env.COTAL_HOME!, config, env.XDG_RUNTIME_DIR!, env.TMPDIR!, tools]) mkdirSync(dir, { mode: 0o700 });
    const cliEntry = stagePackedCli(assert, repo, home, env);
    const cli = async (...args: string[]) => {
      const result = await run([cliEntry, ...args], home, env);
      assert.deepEqual(unserved, [], notServed(unserved));
      return result;
    };
    const success = async (...args: string[]) => {
      const result = await cli(...args);
      assert.equal(result.status, 0, result.output);
      return result;
    };
    const npm = spawnSync("/bin/sh", ["-c", "command -v npm"], { env, encoding: "utf8" });
    assert.equal(npm.status, 0, npm.stderr);
    const packed = spawnSync(npm.stdout.trim(), ["pack", "--ignore-scripts", "--json", "--pack-destination", home, "--cache", join(home, "pack-cache")], {
      cwd: join(repo, "extensions/tmux"), env, encoding: "utf8", timeout: 30_000,
    });
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    archive = readFileSync(join(home, JSON.parse(packed.stdout)[0].filename));
    await new Promise<void>((listen, reject) => registry.once("error", reject).listen(0, "127.0.0.1", listen));
    origin = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
    env.npm_config_registry = origin;
    closure = thirdPartyRoutes(repo, home, () => origin);
    // The seed installs the built-in connectors' own dependencies, so it reads this registry too, not the public one.
    const seeded = await success("ext", "seed");
    assert.match(seeded.output, /7 built-ins reconciled/);
    await success("ext", "add", `${pkg}@latest`);
    await new Promise<void>(close => registry.close(() => close()));
    env.npm_config_offline = "true";
    // Each write publishes a new connector copy, so these paths read the selected copy whenever they are used.
    const rootOf = async () => (await success("ext", "root")).stdout.trim();
    let root = await rootOf();
    const follow = async () => { root = await rootOf(); };
    const modules = () => join(root, "node_modules");
    const claude = () => join(modules(), "@cotal-ai/connector-claude-code");
    const tmux = () => join(modules(), pkg, "dist/index.js");
    const manifestPath = () => join(root, "extensions.json");
    const manifest = (): ExtensionsManifest => JSON.parse(readFileSync(manifestPath(), "utf8"));
    const recordedSpec = () => manifest().extensions.find(entry => entry.pkg === pkg)?.spec;
    const exact = `${pkg}@${version}`;
    assert.equal(recordedSpec(), `${pkg}@latest`);
    const original = readFileSync(tmux());
    const local = join(home, "saved-extension");
    mkdirSync(local);
    writeFileSync(join(local, "package.json"), JSON.stringify({ name: "saved-extension", version: "1.0.0", type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" } }));
    writeFileSync(join(local, "index.js"), 'import { registry } from "@cotal-ai/core"; registry.register({ kind: "command", name: "saved-extension", summary: "Local fixture", run() {} });');
    await success("ext", "add", local);
    await follow();
    const marker = () => join(modules(), "saved-extension/marker");
    const peer = () => join(modules(), "saved-extension/node_modules/@cotal-ai/core");
    writeFileSync(marker(), "keep me");
    const peerTarget = readlinkSync(peer());
    writeFileSync(log, "");
    writeFileSync(join(tools, "npm"), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === 'install' && fs.existsSync(${JSON.stringify(waiting)})) {
  fs.writeFileSync(${JSON.stringify(waiting)}, 'ready');
  const end = Date.now() + 10000;
  while (!fs.existsSync(${JSON.stringify(resume)}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
const result = require('node:child_process').spawnSync(${JSON.stringify(npm.stdout.trim())}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
    env.PATH = `${tools}:${env.PATH ?? ""}`;
    const installs = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as string[]).filter(args => args[0] === "install");
    const update = async () => { const result = await success("update", "--self"); await follow(); return result; };
    const docs = ["docs-bundle.bin", "docs-index.bin"];
    for (const file of docs) assert.ok(!existsSync(join(dirname(cliEntry), "../seeded-connectors/claude/dist", file)));
    rmSync(claude(), { recursive: true });
    truncateSync(tmux(), 0);
    const repaired = await update();
    assert.doesNotMatch(repaired.output, /Offline extension repair.*did not finish/);
    assert.deepEqual(readFileSync(tmux()), original);
    assert.equal(recordedSpec(), exact);
    for (const file of docs) assert.ok(readFileSync(join(claude(), "dist", file)).length > 0);
    assert.equal(readFileSync(marker(), "utf8"), "keep me");
    assert.equal(readlinkSync(peer()), peerTarget);
    assert.match((await success("runtimes", "--plain")).output, /tmux\s+installed - (?:un)?reachable/);
    const operands = installs().map(args => args.slice(args.indexOf("--update-notifier=false") + 1, args.indexOf("--prefix")));
    assert.deepEqual(operands[0], [join(dirname(root), "seed/store", version, "claude")]);
    assert.equal(operands[1]?.length, 1);
    assert.match(operands[1]![0]!, /[\\/]archive-[^\\/]+[\\/]cotal-ai-tmux-.*\.tgz$/);
    const before = filesWithTimes(config);
    const healthy = await update();
    assert.equal(healthy.output.trim(), "npm is in offline mode. The latest-version check was skipped.");
    assert.deepEqual(filesWithTimes(config), before);
    assert.equal(installs().length, 2);
    if (process.getuid?.() !== 0) {
      const prepared = join(env.COTAL_HOME!, "prepared");
      mkdirSync(prepared, { recursive: true });
      const record = join(prepared, `space.${Buffer.from("offline-admission").toString("hex")}.json`);
      writeFileSync(record, "{}", { mode: 0o000 });
      try {
        assert.throws(() => readFileSync(record), { code: "EACCES" });
        // The preceding repair pinned tmux, so this update has work in both repair paths.
        rmSync(claude(), { recursive: true });
        truncateSync(tmux(), 0);
        const combined = await update();
        const admissions = combined.stdout.match(/leaving its records and processes untouched, continuity not checked/g) ?? [];
        assert.equal(admissions.length, 1, combined.output);
        assert.deepEqual(readFileSync(tmux()), original);
        assert.ok(existsSync(join(claude(), "dist/index.js")), combined.output);
      } finally { chmodSync(record, 0o600); rmSync(record); }
    }
    for (const spec of [undefined, `${pkg}@^${version}`]) {
      const entries = manifest().extensions.map(entry => entry.pkg === pkg ? { ...entry, spec } : entry);
      writeFileSync(manifestPath(), JSON.stringify({ extensions: entries }));
      assert.equal(recordedSpec(), spec);
      truncateSync(tmux(), 0);
      const result = await update();
      assert.doesNotMatch(result.output, /Offline extension repair.*did not finish/);
      assert.deepEqual(readFileSync(tmux()), original);
      assert.equal(recordedSpec(), exact);
    }
    await assertIndependentOfflineRepairs(assert, { root: () => root, follow, claude, update, env, waiting, resume, home, cliEntry });
  } finally {
    if (registry.listening) await new Promise<void>(close => registry.close(() => close()));
    rmSync(home, { recursive: true, force: true });
  }
}

async function assertIndependentOfflineRepairs(assert: typeof strictAssert, fixture: {
  root: () => string; follow: () => Promise<void>; claude: () => string; update: () => ReturnType<typeof run>; env: NodeJS.ProcessEnv;
  waiting: string; resume: string; home: string; cliEntry: string;
}): Promise<void> {
  const { root, follow, claude, update, env, waiting, resume, home, cliEntry } = fixture;
  const jcodePkg = "@cotal-ai/connector-jcode", piPkg = "@cotal-ai/pi";
  const jcode = () => join(root(), "node_modules", jcodePkg), pi = () => join(root(), "node_modules", piPkg);
  const cli = (...args: string[]) => run([cliEntry, ...args], home, env);
  const tools = join(home, "tools");
  writeFileSync(join(tools, "claude"), `#!${process.execPath}
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('2.1.295 (Claude Code)');
if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'list') console.log('[]');
if (args[0] === 'plugin' && args[1] === 'list') console.log(JSON.stringify(['cotal', 'cotal-skills'].map(name => ({
  id: name + '@cotal-mesh', scope: 'user', enabled: true, readFromFolder: join(process.env.COTAL_HOME, 'claude-plugin', name),
}))));
if (args[0] === 'mcp' && args[1] === 'add') {
  const [command, ...argv] = args.slice(args.indexOf('--') + 1);
  require('node:fs').writeFileSync(join(process.env.HOME, '.claude.json'), JSON.stringify({ mcpServers: { cotal: { command, args: argv } } }), { mode: 0o600 });
}
`, { mode: 0o700 });
  const project = join(home, "project");
  mkdirSync(project);
  const setup = await cli("setup", "--destination", "local", "--harness", "claude", "--project", project, "--space", "repair", "--configure-only", "--no-input");
  assert.equal(setup.status, 0, setup.output);
  await follow();
  for (const file of ["docs-bundle.bin", "docs-index.bin"])
    assert.deepEqual(readFileSync(join(env.COTAL_HOME!, "claude-plugin/cotal/dist", file)), readFileSync(join(claude(), "dist", file)));

  truncateSync(join(claude(), "dist/index.js"), 0);
  writeFileSync(waiting, "wait");
  let child: ReturnType<typeof spawn> | undefined;
  const interrupted = run([cliEntry, "update", "--self"], home, env, proc => { child = proc; });
  try {
    for (let i = 0; i < 400 && readFileSync(waiting, "utf8") !== "ready"; i++)
      await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(readFileSync(waiting, "utf8"), "ready");
    assert.ok(child?.kill("SIGINT"));
    await new Promise(resolve => setTimeout(resolve, 100));
  } finally { writeFileSync(resume, "resume"); }
  const result = await interrupted;
  assert.equal(result.status, 130, result.output);
  const retry = await cli("update", "--self");
  assert.equal(retry.status, 0, retry.output);
  assert.doesNotMatch(retry.output, /Offline extension repair.*did not finish/);
  await follow();
  assert.ok(readFileSync(join(claude(), "dist/index.js")).length > 0);

  const inventory: ExtensionsManifest = JSON.parse(readFileSync(join(root(), "extensions.json"), "utf8"));
  const packages = inventory.extensions.map(entry => entry.pkg);
  assert.ok(packages.includes(jcodePkg) && packages.indexOf(jcodePkg) < packages.indexOf(piPkg), packages.join(", "));
  rmSync(jcode(), { recursive: true });
  // Its shipped copy asks for a package that npm's cache doesn't hold.
  const shipped = join(dirname(cliEntry), "../seeded-connectors/jcode/package.json");
  writeFileSync(shipped, JSON.stringify({ ...JSON.parse(readFileSync(shipped, "utf8")), dependencies: { semver: "7.8.6" } }));
  rmSync(pi(), { recursive: true });
  env.npm_config_cache = join(home, "empty-cache");
  const partial = await update();
  const failures = partial.output.split("\n").filter(line => line.includes("Offline extension repair"));
  assert.equal(failures.length, 1, partial.output);
  assert.match(failures[0]!, /for @cotal-ai\/connector-jcode@\S+ did not finish:.*ENOTCACHED.*ext seed --repair/);
  const piEntry = join(pi(), "dist/index.js");
  assert.ok(existsSync(piEntry) && readFileSync(piEntry).length > 0, partial.output);
  assert.ok(!existsSync(jcode()));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const counted = countedAssert(strictAssert);
  await repairRuntimeEntry(counted.assert as typeof strictAssert);
  emitSentinel({ passed: counted.cells(), failed: 0 });
}
