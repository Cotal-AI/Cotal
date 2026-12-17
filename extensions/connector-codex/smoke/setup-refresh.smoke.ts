/** Codex refresh must distinguish no installed plugin from an installed plugin it cannot update. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isReachable, setupSpaceStreams } from "@cotal-ai/core";
import { awaitBrokerReady, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "cotal-codex-refresh-")));
const keys = ["HOME", "USERPROFILE", "CODEX_HOME", "COTAL_HOME", "PATH"] as const;
const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
const brokerEnv = Object.assign(
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  { PATH: before.PATH },
);
const BUILT_CLI = fileURLToPath(new URL("../../../bin/dist/cotal.js", import.meta.url));
const bin = join(ROOT, "empty-bin");
mkdirSync(bin);
process.env.PATH = bin;
let passed = 0;
let failed = 0;

const desktopPaths = {
  linux: "/usr/lib/chatgpt/resources/codex",
  darwin: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
} as const;
const absentPaths = new Set<string>(Object.values(desktopPaths));
const originalStat = fs.statSync;
const statWithoutHostApp: typeof fs.statSync = ((path, opts) =>
  originalStat(typeof path === "string" && absentPaths.has(path) ? join(ROOT, "absent-app", path) : path, opts)) as typeof fs.statSync;
Object.defineProperty(fs, "statSync", { value: statWithoutHostApp });
syncBuiltinESMExports();

/** Redirect only executable probes and launches at the two app paths. No production test override. */
function desktopPreload(folder: string): string {
  const preload = join(folder, "desktop-preload.mjs");
  writeFileSync(preload, `import fs from "node:fs";
import cp from "node:child_process";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
const paths = new Set(${JSON.stringify([...Object.values(desktopPaths), "/usr/lib/chatgpt", "/Applications/ChatGPT.app"])});
const map = file => paths.has(file) ? join(${JSON.stringify(folder)}, file) : file;
for (const method of ["statSync", "lstatSync", "accessSync"]) {
  const original = fs[method];
  fs[method] = (file, ...args) => original(map(file), ...args);
}
for (const method of ["spawnSync", "execFile"]) {
  const original = cp[method];
  cp[method] = (file, ...args) => original(map(file), ...args);
}
syncBuiltinESMExports();
`);
  return preload;
}

function runSetupCase(root: string, platform: keyof typeof desktopPaths | "path" | "missing"): void {
  const cli = fileURLToPath(new URL("../../../bin/dist/cotal.js", import.meta.url));
  const connector = fileURLToPath(new URL("..", import.meta.url));
  const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
  const h = join(root, "home");
  const project = join(root, "project");
  const codexHome = join(root, "codex-home");
  const cotalHome = join(root, "cotal-home");
  const config = join(root, "config");
  const pathBin = join(root, "path");
  const log = join(root, "invocations.jsonl");
  const appRoot = join(root, "app");
  for (const dir of [h, project, codexHome, config, pathBin, appRoot]) mkdirSync(dir, { recursive: true });
  const preload = desktopPreload(appRoot);
  const writeFake = (path: string, tag: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `#!/bin/sh\nFAKE_CODEX_SOURCE=${tag} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
  };
  const native = process.platform === "darwin" ? "darwin" : "linux";
  const bundledPath = desktopPaths[platform === "darwin" || platform === "linux" ? platform : native];
  if (platform !== "missing") writeFake(join(appRoot, bundledPath), "desktop");
  const pathCodex = join(pathBin, "codex");
  if (platform === "path") writeFake(pathCodex, "path");

  const brew = join(root, "homebrew");
  const physical = join(brew, "Cellar/node/1.0/bin/node");
  const alias = join(brew, "bin/node");
  for (const dir of [dirname(physical), dirname(alias)]) mkdirSync(dir, { recursive: true });
  copyFileSync(process.execPath, physical);
  chmodSync(physical, 0o755);
  symlinkSync(physical, alias);
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:COTAL_|CODEX_|XDG_|NODE_OPTIONS$)/.test(name)));
  Object.assign(env, {
    HOME: h, XDG_CONFIG_HOME: config, COTAL_HOME: cotalHome, CODEX_HOME: codexHome,
    COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_ASSIST: "1", DO_NOT_TRACK: "1", NO_COLOR: "1",
    FAKE_CODEX_LOG: log,
  });
  const run = (node: string, args: string[], path: string) => spawnSync(node, ["--import", preload, ...args], {
    env: { ...env, PATH: path }, cwd: h, encoding: "utf8", timeout: 60_000,
  });
  const setupPath = [dirname(alias), pathBin].join(delimiter);
  if (platform !== "path" && platform !== "missing" && platform !== native) {
    // Exercise a foreign platform's app path in a child without changing the host platform in this suite.
    writeFileSync(preload, `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });\n`, { flag: "a" });
    const provider = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const source = `const { codexSetupProvider: p } = await import(${JSON.stringify(provider)});\n` +
      `console.log(await p.connector.run({ cotal: [process.execPath, "cotal.js"] }));`;
    const result = run(alias, ["--input-type=module", "-e", source], pathBin);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.ok(result.stdout.includes(`using Codex from ChatGPT desktop app (${bundledPath})`), result.stdout);
  } else {
    const installPath = [dirname(alias), before.PATH].filter(Boolean).join(delimiter);
    const added = run(alias, [cli, "ext", "add", connector], installPath);
    assert.equal(added.status, 0, `${added.stdout}\n${added.stderr}`);
    const setup = run(alias, [cli, "setup", "--destination", "local", "--harness", "codex", "--project", project, "--space", "desktop-fixture", "--configure-only", "--no-input", "--plain"], setupPath);
    if (platform === "missing") {
      assert.notEqual(setup.status, 0);
      assert.match(`${setup.stdout}\n${setup.stderr}`.replace(/\s+/g, " "), /install the Codex CLI.*install the ChatGPT desktop app/);
      assert.equal(existsSync(log), false);
      assert.equal(existsSync(join(cotalHome, "codex-plugin")), false);
      const provider = fileURLToPath(new URL("../dist/index.js", import.meta.url));
      const check = run(alias, ["--input-type=module", "-e", `import assert from "node:assert/strict";
        const { codexSetupProvider: p } = await import(${JSON.stringify(provider)});
        assert.equal(p.available(), false);
        await assert.rejects(() => p.connector.run({ cotal: [process.execPath, "cotal.js"] }), /Install the Codex CLI.*install the ChatGPT desktop app/);`], pathBin);
      assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
      return;
    }
    assert.equal(setup.status, 0, `${setup.stdout}\n${setup.stderr}`);
    const selected = platform === "path" ? `PATH (${pathCodex})` : `ChatGPT desktop app (${bundledPath})`;
    assert.ok(setup.stdout.replace(/\s+/g, " ").includes(`using Codex from ${selected}`), setup.stdout);
    const plugin = join(cotalHome, "codex-plugin/plugins/cotal");
    const mcp = JSON.parse(readFileSync(join(plugin, ".mcp.json"), "utf8"));
    assert.equal(mcp.mcpServers.cotal.command, alias);
    const cliRecord = JSON.parse(readFileSync(join(plugin, "dist/cli.json"), "utf8"));
    assert.equal(cliRecord.argv[0], alias);
    if (platform !== "path") {
      const status = run(alias, [cli, "status", "--space", "desktop-fixture", "--plain", "--verbose"], setupPath);
      assert.equal(status.status, 0, `${status.stdout}\n${status.stderr}`);
      assert.match(status.stdout, /^\s*codex\b[^\n]*codex not on PATH/m);
      assert.match(status.stdout, /Codex plugin[^\n]*current/);
    }
    const replacement = join(dirname(physical), "node-next");
    renameSync(physical, replacement);
    rmSync(alias);
    symlinkSync(replacement, alias);
    assert.equal(realpathSync(mcp.mcpServers.cotal.command), realpathSync(replacement));
  }
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((entry) => entry.ev === "plugin-route");
  assert.deepEqual([...new Set(calls.map((entry) => entry.source))], [platform === "path" ? "path" : "desktop"]);
  assert.ok(calls.some((entry) => entry.argv.join(" ") === "plugin add cotal@cotal-mesh"));
  assert.ok(calls.some((entry) => entry.argv.join(" ") === "plugin list --marketplace cotal-mesh"));
}

function checkNodeAliases(root: string): void {
  const entry = fileURLToPath(new URL("../../../bin/dist/cotal.js", import.meta.url));
  const helper = fileURLToPath(new URL("../../../implementations/cli/dist/lib/self-exec.js", import.meta.url));
  const nodeDir = join(root, "fnm/versions/node/v26.1.0/bin");
  const node = join(nodeDir, "node");
  const session = join(root, "shell-session");
  const nodebin = join(root, "installer/nodebin");
  const pinned = join(nodebin, "node");
  for (const path of [nodeDir, nodebin]) mkdirSync(path, { recursive: true });
  copyFileSync(process.execPath, node);
  chmodSync(node, 0o755);
  symlinkSync(nodeDir, session);
  symlinkSync(node, pinned);
  const source = `const { connectorArgv } = await import(${JSON.stringify(helper)});
  process.argv[1] = ${JSON.stringify(entry)};
  process.stdout.write(connectorArgv()[0]);`;
  const run = (executable: string, path: string, installer = false) => {
    const result = spawnSync(executable, ["--input-type=module", "-e", source], {
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), PATH: path, COTAL_LAUNCHER: installer ? "1" : "0", npm_config_prefix: join(root, "installer") },
      encoding: "utf8", timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.equal(run(join(session, "node"), session), node, "a per-shell directory alias is not durable");
  assert.equal(run(node, nodeDir), node, "a version manager without an alias keeps the running Node");
  assert.equal(run(node, nodeDir, true), pinned, "the installer-owned alias survives direct update re-exec");
  rmSync(pinned);
  symlinkSync(process.execPath, pinned);
  assert.equal(run(node, nodeDir, true), node, "an alias to a different runtime cannot replace the running Node");
}

const desktopEngine = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const profile = process.env.CODEX_HOME;
const args = process.argv.slice(2);
const config = join(profile, "config.toml");
const command = args.join(" ");
const mode = process.env.FIXTURE_LIST;
const text = readFileSync(config, "utf8");
const market = /^source = "(.*)"$/m.exec(text.split('[marketplaces.cotal-mesh]')[1] ?? '')?.[1];
appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify({ args, profile, cwd: process.cwd() }) + "\\n");
if (command === "plugin marketplace list --json") {
  console.log(JSON.stringify({ marketplaces: market ? [{ name: "cotal-mesh", root: market }] : [] }));
} else if (command.startsWith("plugin marketplace add ")) {
  appendFileSync(config, '\\n[marketplaces.cotal-mesh]\\nsource = "' + args[3] + '"\\n');
} else if (command === "plugin add cotal@cotal-mesh" && market) {
  const manifest = join(market, "plugins/cotal/.codex-plugin/plugin.json");
  const { version } = JSON.parse(readFileSync(manifest, "utf8"));
  appendFileSync(config, '\\n[plugins."cotal@cotal-mesh"]\\nenabled = true\\n');
  appendFileSync(join(profile, "fixture-installed"), version);
} else if (command === "plugin list --marketplace cotal-mesh") {
  if (mode === "hang") setInterval(() => {}, 1000);
  else if (mode === "fail") { console.error("unexpected private output"); process.exitCode = 1; }
  else if (mode === "malformed" || (mode === "unverified-install" && market)) console.log("unrecognized output");
  else if (!market && mode !== "available") console.log('No plugins found in marketplace \`cotal-mesh\`.');
  else {
    const installed = join(profile, "fixture-installed");
    const version = mode === "no-version" || !existsSync(installed) ? "" : readFileSync(installed, "utf8");
    const state = mode === "available" ? "not installed" : text.includes("enabled = false") ? "installed, disabled" : "installed, enabled";
    const cols = (plugin, status, v, source) => [plugin.padEnd(16), status.padEnd(20), v.padEnd(32), source].join("  ");
    console.log('Marketplace \`cotal-mesh\`\\n' + (market ?? profile) + "\\n\\n" + cols("PLUGIN", "STATUS", "VERSION", "SOURCE"));
    console.log(cols("cotal@cotal-mesh", state, version, join(profile, "source with spaces")));
  }
} else { console.error("unexpected command: " + command); process.exitCode = 2; }
`;

function desktopFixture(root: string, runtime: string) {
  const home = join(root, "home");
  const profile = join(root, "a different profile");
  const ambient = join(root, "ambient-profile");
  const pathBin = join(root, "empty-path");
  for (const dir of [home, profile, pathBin]) mkdirSync(dir, { recursive: true });
  for (const file of [".bash_profile", ".bashrc", ".zshrc"]) writeFileSync(join(home, file), `export PATH=${JSON.stringify(pathBin)}\n`);
  const preload = desktopPreload(root);
  const engine = join(root, desktopPaths[process.platform === "darwin" ? "darwin" : "linux"]);
  mkdirSync(dirname(engine), { recursive: true });
  const runner = join(root, "fake-desktop-engine.mjs");
  writeFileSync(runner, desktopEngine);
  const provider = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const cli = fileURLToPath(new URL("../../../bin/dist/cotal.js", import.meta.url));
  const config = join(profile, "config.toml");
  const calls = join(root, "calls.jsonl");
  const unrelated = '# Keep the comment and spacing.\n[marketplaces.unrelated]\nsource  =  "/fixture/unrelated"\nsource_type = "local"\n';
  writeFileSync(config, unrelated);
  const env = {
    HOME: home, PATH: pathBin, COTAL_HOME: join(root, "cotal"), XDG_CONFIG_HOME: join(root, "xdg"),
    XDG_RUNTIME_DIR: runtime, CODEX_HOME: ambient, FIXTURE_CALLS: calls, DO_NOT_TRACK: "1",
  };
  const run = (args: string[], mode = "", input?: string, patch: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(process.execPath, ["--import", preload, ...args], {
      env: { ...env, FIXTURE_LIST: mode, ...patch }, cwd: home, encoding: "utf8", timeout: 15_000, input,
    });
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`);
    return result.stdout;
  };
  const inspect = (operation: "status" | "connect", mode = "", context: { profile: string } | null = { profile }, patch: NodeJS.ProcessEnv = {}) => {
    const output = run(["--input-type=module", "-e", `const { chatgptDesktop: app } = await import(${JSON.stringify(provider)});
      if (app?.id !== "chatgpt-desktop") throw Error("missing ChatGPT desktop declaration");
      const context = JSON.parse(process.env.FIXTURE_CONTEXT) ?? undefined;
      const input = { cotal: [process.execPath, process.env.FIXTURE_CLI] };
      console.log(JSON.stringify(await (process.env.FIXTURE_ACTION === "status" ? app.status(context) : app.connect(input, context))));`], mode, undefined,
    { FIXTURE_ACTION: operation, FIXTURE_CLI: cli, FIXTURE_CONTEXT: JSON.stringify(context), ...patch });
    return JSON.parse(output);
  };
  const managedRow = () => {
    const frames = run([cli, "daemon", "desktop"], "", '{"op":"agent-apps"}\n').trim().split("\n").map(line => JSON.parse(line));
    assert.equal(frames.at(-1).ok, true, JSON.stringify(frames));
    return frames.at(-1).result.apps.find((row: { name: string }) => row.name === "codex");
  };
  const installEngine = () => writeFileSync(engine, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(runner)} "$@"\n`, { mode: 0o700 });
  return { home, profile, ambient, installEngine, config, calls, unrelated, cotalHome: env.COTAL_HOME, inspect, managedRow };
}

function checkDesktopIntegration(root: string, runtime: string): void {
  const { home, profile, ambient, installEngine, config, calls, unrelated, cotalHome, inspect, managedRow } = desktopFixture(root, runtime);
  // The app root exists without its engine, and then is temporarily moved out of the search path.
  assert.deepEqual(inspect("status"), { state: "unknown", reason: "engine-unavailable" });
  const app = join(root, process.platform === "darwin" ? "/Applications/ChatGPT.app" : "/usr/lib/chatgpt");
  renameSync(app, join(root, "moved-app"));
  assert.deepEqual(inspect("status"), { state: "not-installed" });
  renameSync(join(root, "moved-app"), app);
  installEngine();
  const codexBefore = managedRow();
  assert.deepEqual(codexBefore.missing, ["codex"]);
  assert.equal(codexBefore.state, "missing");
  const unavailable = { state: "unknown", reason: "profile-unavailable" };
  for (const invalid of ["", "relative", config]) {
    assert.deepEqual(inspect("status", "", { profile: invalid }), unavailable);
  }
  for (const decoy of [ambient, join(home, ".codex")]) {
    mkdirSync(decoy);
    writeFileSync(join(decoy, "config.toml"), `${unrelated}\n[marketplaces.cotal-mesh]\nsource = "/fixture/decoy"\n`);
    writeFileSync(join(decoy, "fixture-installed"), "9.9.9+decoy");
  }
  for (const operation of ["status", "connect"] as const) {
    assert.deepEqual(inspect(operation, "", null), unavailable);
    assert.deepEqual(inspect(operation, "", null, { CODEX_HOME: undefined }), unavailable);
  }
  assert.equal(existsSync(calls), false, "unproved profiles must not invoke the engine, even with connected ambient profiles");
  assert.deepEqual(inspect("status"), { state: "not-connected" });
  assert.deepEqual(inspect("status", "available"), { state: "not-connected" });
  assert.deepEqual(inspect("status", "malformed"), { state: "unknown", reason: "listing-unrecognized" });
  assert.deepEqual(inspect("status", "fail"), { state: "unknown", reason: "listing-failed" });
  assert.deepEqual(inspect("status", "hang"), { state: "unknown", reason: "listing-timeout" });
  assert.equal(readFileSync(config, "utf8"), unrelated);
  assert.deepEqual(inspect("connect", "malformed"), { state: "unknown", reason: "listing-unrecognized" });
  assert.equal(existsSync(join(cotalHome, "codex-plugin")), false);
  const connected = inspect("connect");
  const observed = readFileSync(join(profile, "fixture-installed"), "utf8");
  assert.deepEqual(connected, { state: "connected", version: observed });
  assert.deepEqual(inspect("status"), connected);
  assert.deepEqual(inspect("status", "no-version"), { state: "unknown", reason: "listing-unrecognized" });
  writeFileSync(config, readFileSync(config, "utf8").replace("enabled = true", "enabled = false"));
  assert.deepEqual(inspect("status"), { state: "not-connected" });
  assert.deepEqual(readFileSync(config).subarray(0, Buffer.byteLength(unrelated)), Buffer.from(unrelated));
  assert.deepEqual(managedRow(), codexBefore);
  const invocations = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(invocations.every(entry => entry.profile === profile && entry.cwd === profile));
  const filtered = "plugin list --marketplace cotal-mesh";
  assert.deepEqual(invocations.slice(-8).map(entry => entry.args.join(" ")), [
    filtered, "plugin marketplace list --json", `plugin marketplace add ${join(cotalHome, "codex-plugin")}`,
    "plugin add cotal@cotal-mesh", filtered, filtered, filtered, filtered,
  ]);

  const otherProfile = join(root, "another GUI profile");
  mkdirSync(otherProfile);
  writeFileSync(join(otherProfile, "config.toml"), unrelated);
  const otherBin = join(root, "standalone-bin");
  const wrongEngine = join(root, "standalone-invoked");
  mkdirSync(otherBin);
  writeFileSync(join(otherBin, "codex"), `#!/bin/sh\nprintf '%s' invoked > ${JSON.stringify(wrongEngine)}\nexit 1\n`, { mode: 0o700 });
  assert.deepEqual(inspect("connect", "unverified-install", { profile: otherProfile }, { CODEX_HOME: undefined, PATH: otherBin }),
    { state: "unknown", reason: "listing-unrecognized" });
  assert.equal(existsSync(wrongEngine), false);
  assert.equal(existsSync(join(otherProfile, "fixture-installed")), true, "the bundled engine ran setup before the unproved read-back");
}

function checkDesktopFirstUse(root: string, runtime: string): void {
  const { profile, installEngine, calls, cotalHome, inspect, managedRow } = desktopFixture(root, runtime);
  installEngine();
  const before = managedRow();
  assert.deepEqual(before.missing, ["codex"]);
  // A usable bundled engine is visible, but the GUI has not created the selected profile yet.
  assert.deepEqual(inspect("status", "", { profile }), { state: "not-connected" });
  const beforeCalls = readFileSync(calls);
  const firstUse = join(root, "first-use-profile");
  assert.deepEqual(inspect("status", "", { profile: firstUse }), { state: "unknown", reason: "profile-missing" });
  assert.deepEqual(inspect("connect", "", { profile: firstUse }), { state: "unknown", reason: "profile-missing" });
  assert.deepEqual(readFileSync(calls), beforeCalls);
  assert.equal(existsSync(firstUse), false);
  assert.equal(existsSync(join(cotalHome, "codex-plugin")), false);
  assert.deepEqual(managedRow(), before);
}

async function checkWindowsDeclaration(): Promise<void> {
  const provider = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    Object.defineProperty(process, "platform", { value: "win32" });
    const { chatgptDesktop, codexSetupProvider } = await import(${JSON.stringify(provider)});
    assert.equal(chatgptDesktop, undefined);
    assert.deepEqual(codexSetupProvider.requires, ["codex"]);
  `], { encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}`);
}

async function checkRunningPersonalServer(root: string, cache: string, refresh: () => string | Promise<string>): Promise<void> {
  const [version] = readdirSync(cache);
  const recordRoot = join(process.env.COTAL_HOME!, "app-identities");
  const space = "codex-refresh";
  const port = await freePort();
  const servers = `nats://127.0.0.1:${port}`;
  const store = mkdtempSync(join(root, SMOKE_BROKER_TOKEN));
  const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", store], {
    stdio: "ignore", env: brokerEnv,
  });
  const unregister = teardownOnSignal(broker, store);
  const impersonator = join(root, "codex");
  copyFileSync(process.execPath, impersonator);
  chmodSync(impersonator, 0o755);
  const project = join(root, "project");
  mkdirSync(join(project, ".cotal/agents"), { recursive: true });
  writeFileSync(join(project, ".cotal/agents/default.md"), "---\nname: default\nrole: default\nsubscribe: [general]\n---\n\nA personal conversation.\n");
  const appServer = join(root, "app-server.cjs");
  writeFileSync(appServer, `
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'thread/read' ? { thread: { id: params.threadId, cwd: ${JSON.stringify(project)} } }
    : method === 'thread/queue/list' ? { data: [] } : {};
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});`);
  // The fake Codex image is Node. Give it an absolute script and record the plugin server's cwd.
  const observedCwd = join(root, "server-cwd");
  const preload = join(root, "queue-fixture.mjs");
  writeFileSync(preload, `
import cp from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawn;
cp.spawn = (bin, args, options) => {
  if (bin === ${JSON.stringify(impersonator)} && args[0] === 'app-server') {
    writeFileSync(${JSON.stringify(observedCwd)}, process.cwd());
    return spawn(bin, [${JSON.stringify(appServer)}], options);
  }
  return spawn(bin, args, options);
};
syncBuiltinESMExports();`);
  const relay = join(root, "relay.cjs");
  writeFileSync(relay, `
const { spawn } = require('node:child_process');
const child = spawn(${JSON.stringify(process.execPath)}, ['--import', ${JSON.stringify(preload)}, './dist/personal.js'], { cwd: process.argv[2], stdio: ['pipe', 'inherit', 'inherit'] });
process.stdin.pipe(child.stdin);
child.on('exit', (code) => process.exit(code ?? 1));`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !key.startsWith("COTAL_"))) as Record<string, string>;
  Object.assign(env, { COTAL_HOME: process.env.COTAL_HOME!, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1" });
  const personal = new Client({ name: "codex-refresh-smoke", version: "1" });
  const transport = new StdioClientTransport({ command: impersonator, args: [relay, join(cache, version!)], cwd: root, env });
  const records = () => readdirSync(recordRoot).filter((entry) => entry.startsWith("cotal-app-identity-"));
  const call = async (name: string, args: Record<string, string>) => {
    const result = await personal.callTool({ name, arguments: args, _meta: { threadId: "refresh-thread" } }, undefined, { timeout: 45_000 });
    const output = JSON.stringify(result.content);
    assert.ok(!result.isError, `${name}: ${output}`);
    return output;
  };
  try {
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    await setupSpaceStreams({ servers, space });
    const add = spawnSync(process.execPath, [BUILT_CLI, "meshes", "add", space, "--mode", "open", "--server", servers, "--root", project], {
      cwd: project, env, encoding: "utf8", timeout: 20_000,
    });
    assert.equal(add.status, 0, `${add.error ?? ""}\n${add.stdout}\n${add.stderr}`);
    await personal.connect(transport, { timeout: 10_000 });
    const connected = await call("cotal_connect", { name: "codex-refresh", space });
    const id = /connection_id: ([\w-]+)/.exec(connected)?.[1];
    assert.ok(id, connected);
    assert.equal(records().length, 1);
    const report = await refresh();
    const upgraded = readdirSync(cache);
    assert.equal(upgraded.length, 1, report);
    assert.notEqual(upgraded[0], version, report);
    const disconnected = await call("cotal_disconnect", { connection_id: id });
    assert.ok(disconnected.includes(`Disconnected ${id}.`), disconnected);
    assert.deepEqual(records(), [], "disconnect removes the original identity record");
    assert.equal(readFileSync(observedCwd, "utf8"), process.env.CODEX_HOME, "the personal server uses the Codex home after startup");
    const reconnected = await call("cotal_connect", { name: "codex-refresh", space });
    const next = /connection_id: ([\w-]+)/.exec(reconnected)?.[1];
    assert.ok(next, reconnected);
    const docs = await call("cotal_docs", { connection_id: next, query: "Codex" });
    assert.match(docs, /top matches for/, docs);
    await call("cotal_disconnect", { connection_id: next });
  } finally {
    await personal.close();
    await killAndAwaitExit(broker);
    unregister();
  }
}

try {
  assert.ok(statSync(BUILT_CLI, { throwIfNoEntry: false })?.isFile(),
    "The Codex setup refresh smoke needs bin/dist/cotal.js. Run `pnpm build` first.");
  if (process.platform !== "win32") {
    const nats = spawnSync("nats-server", ["--version"], { env: brokerEnv, encoding: "utf8", timeout: 10_000 });
    assert.equal(nats.status, 0, `The live Codex setup refresh smoke needs nats-server on PATH: ${nats.error ?? nats.stderr}`);
  }
  const { codexSetupProvider } = await import("../src/setup.js");
  const refresh = () => codexSetupProvider.refresh!.run({ cotal: [process.execPath, join(ROOT, "cotal.js")] });
  const fixture = (name: string) => {
    const root = join(ROOT, name);
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.COTAL_HOME = join(root, "cotal");
    delete process.env.CODEX_HOME;
    return { root, home, codex: join(home, ".codex") };
  };
  const cache = (home: string) => join(home, "plugins", "cache", "cotal-mesh", "cotal");
  const check = async (name: string, run: () => Promise<void>) => {
    try { await run(); passed++; console.log(`  ✓ ${name}`); }
    catch (error) { failed++; console.error(`  ✗ ${name}: ${(error as Error).message}`); }
  };

  if (process.platform !== "win32") {
    for (const platform of ["linux", "darwin", "path", "missing"] as const) {
      await check(`personal plugin setup route: ${platform}`, async () => runSetupCase(join(ROOT, `route-${platform}`), platform));
    }
    await check("plugin Node aliases must target the running runtime and survive their launcher", async () => checkNodeAliases(join(ROOT, "node-aliases")));
    for (const [name, run] of [
      ["ChatGPT desktop uses the host profile and leaves the managed Codex row unchanged", checkDesktopIntegration],
      ["ChatGPT desktop first use leaves a missing host profile untouched", checkDesktopFirstUse],
    ] as const) await check(name, async () => {
      const runtime = mkdtempSync(process.platform === "linux" ? "/tmp/cotal-cx-" : join(tmpdir(), "cotal-cx-"));
      try { run(mkdtempSync(join(ROOT, "chatgpt-desktop-")), runtime); }
      finally { rmSync(runtime, { recursive: true, force: true }); }
    });
  }
  await check("the ChatGPT desktop declaration is absent on Windows", checkWindowsDeclaration);

  await check("a host with no Codex installation needs no executable", async () => {
    fixture("absent");
    assert.equal(await refresh(), "not installed");
    assert.equal(existsSync(join(process.env.COTAL_HOME!, "codex-plugin", ".setup.lock")), false);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const market = join(process.env.COTAL_HOME!, "codex-plugin");
      mkdirSync(market, { recursive: true, mode: 0o700 });
      chmodSync(market, 0o500);
      try {
        assert.equal(await refresh(), "not installed");
        assert.deepEqual(readdirSync(market), []);
      } finally {
        chmodSync(market, 0o700);
      }
    }
  });
  await check("an empty custom Codex home needs no executable", async () => {
    const f = fixture("empty-home");
    process.env.CODEX_HOME = join(f.root, "custom-codex");
    mkdirSync(process.env.CODEX_HOME);
    assert.equal(await refresh(), "not installed");
  });
  await check("an empty plugin cache needs no executable", async () => {
    const f = fixture("empty-cache");
    mkdirSync(cache(f.codex), { recursive: true });
    assert.equal(await refresh(), "not installed");
  });
  await check("configuration alone does not install a plugin", async () => {
    const f = fixture("config-only");
    mkdirSync(f.codex);
    writeFileSync(join(f.codex, "config.toml"), '[plugins."cotal@cotal-mesh"]\nenabled = true\n');
    assert.equal(await refresh(), "not installed");
  });
  await check("a removed Codex host leaves its populated cache dormant", async () => {
    const f = fixture("installed");
    mkdirSync(join(cache(f.codex), "0.1.0"), { recursive: true });
    assert.equal(await refresh(), "Codex not installed; cached plugin left unchanged");
    assert.equal(existsSync(join(cache(f.codex), "0.1.0")), true);
    assert.equal(existsSync(join(process.env.COTAL_HOME!, "codex-plugin", "plugins")), false);
  });
  await check("a removed host leaves its disabled cached plugin dormant", async () => {
    const f = fixture("disabled");
    mkdirSync(join(cache(f.codex), "0.1.0"), { recursive: true });
    writeFileSync(join(f.codex, "config.toml"), '[plugins."cotal@cotal-mesh"]\nenabled = false\n');
    assert.equal(await refresh(), "Codex not installed; cached plugin left unchanged");
  });
  await check("an unreadable cache shape refuses instead of appearing absent", async () => {
    const f = fixture("invalid-cache");
    mkdirSync(join(f.codex, "plugins", "cache", "cotal-mesh"), { recursive: true });
    writeFileSync(cache(f.codex), "not a directory");
    await assert.rejects(async () => refresh(), /Codex plugin cache could not be read/);
  });
  await check("an installed but non-executable Codex still refuses refresh", async () => {
    const f = fixture("permission-denied");
    mkdirSync(join(cache(f.codex), "0.1.0"), { recursive: true });
    writeFileSync(join(bin, "codex"), "not executable", { mode: 0o600 });
    try { await assert.rejects(async () => refresh(), /Codex executable is not usable|codex plugin list --marketplace cotal-mesh could not run/); }
    finally { rmSync(join(bin, "codex")); }
  });
  await check("CODEX_HOME selects the native cache instead of the default home", async () => {
    const f = fixture("override");
    mkdirSync(join(cache(f.codex), "0.1.0"), { recursive: true });
    process.env.CODEX_HOME = join(f.root, "custom-codex");
    mkdirSync(process.env.CODEX_HOME);
    assert.equal(await refresh(), "not installed");
    mkdirSync(join(cache(process.env.CODEX_HOME), "0.1.0"), { recursive: true });
    assert.equal(await refresh(), "Codex not installed; cached plugin left unchanged");
  });
  await check("read-only Codex config keeps its bytes and mode while the cache moves to the new digest", async () => {
    const f = fixture("read-only-current");
    process.env.CODEX_HOME = f.codex;
    const market = join(process.env.COTAL_HOME!, "codex-plugin");
    const priorMarket = join(f.root, "previous-marketplace");
    mkdirSync(priorMarket);
    const calls = join(f.root, "calls");
    const config = join(f.codex, "config.toml");
    const disabledConfig = '[plugins."cotal@cotal-mesh"]\nenabled = false\n';
    mkdirSync(cache(f.codex), { recursive: true });
    writeFileSync(config, disabledConfig);
    writeFileSync(join(bin, "codex"), `#!${process.execPath}
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
const config = ${JSON.stringify(config)};
const market = ${JSON.stringify(market)};
const cacheRoot = ${JSON.stringify(cache(f.codex))};
const args = process.argv.slice(2).join(" ");
appendFileSync(${JSON.stringify(calls)}, args + "\\n");
if (args === "plugin list --marketplace cotal-mesh") {
  const versions = readdirSync(cacheRoot).sort();
  if (versions.length) console.log("cotal@cotal-mesh  installed, disabled  " + versions.at(-1));
} else if (args === "plugin marketplace list") {
  console.log("cotal-mesh");
} else if (args === "plugin marketplace list --json") {
  const moved = readFileSync(config, "utf8").includes("# previous marketplace");
  console.log(JSON.stringify({ marketplaces: [{ name: "cotal-mesh", root: moved ? ${JSON.stringify(priorMarket)} : market }] }));
} else if (args === "plugin marketplace remove cotal-mesh") {
  // The fixture models the config edit in the subsequent marketplace add.
} else if (args === "plugin marketplace add " + market) {
  writeFileSync(config, readFileSync(config, "utf8").replace("# previous marketplace\\n", ""));
} else if (args === "plugin add cotal@cotal-mesh") {
  const plugin = readFileSync(${JSON.stringify(join(process.env.COTAL_HOME!, "codex-plugin/plugins/cotal/.codex-plugin/plugin.json"))}, "utf8");
  const cache = ${JSON.stringify(cache(f.codex))} + "/" + JSON.parse(plugin).version;
  mkdirSync(cache + "/.codex-plugin", { recursive: true });
  writeFileSync(cache + "/.codex-plugin/plugin.json", plugin);
  writeFileSync(cache + "/.mcp.json", "{}");
  writeFileSync(config + ".tmp", readFileSync(config, "utf8").replace("# stale\\n", ""), { mode: 0o600 });
  renameSync(config + ".tmp", config);
} else {
  console.error("Unexpected Codex command: " + args);
  process.exit(1);
}
`, { mode: 0o755 });
    try {
      const cotal = [process.execPath, join(ROOT, "cotal.js")];
      const written: string[] = [];
      const setup = () => codexSetupProvider.connector!.run({ cotal, wrote: (_, path) => written.push(path) });
      writeFileSync(config, `# stale\n${disabledConfig}`);
      await setup();
      const manifest = join(market, "plugins/cotal/.codex-plugin/plugin.json");
      const materializedVersion = () => (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
      const version = materializedVersion();
      assert.ok(written.includes(config), "the native config content change must be reported");
      assert.ok(written.includes(join(process.env.COTAL_HOME!, "codex-plugin/plugins/cotal/.mcp.json")));
      for (const path of [".codex-plugin/plugin.json", ".mcp.json"]) {
        assert.ok(written.includes(join(cache(f.codex), version, path)), `the cached ${path} write must be reported`);
      }
      written.length = 0;
      await setup();
      assert.deepEqual(written, [], "identical marketplace, config and cache rewrites must not be reported");
      const cachedMcp = join(cache(f.codex), version, ".mcp.json");
      rmSync(cachedMcp);
      const marketplaceMcp = join(process.env.COTAL_HOME!, "codex-plugin/plugins/cotal/.mcp.json");
      writeFileSync(marketplaceMcp, "{}");
      await setup();
      assert.deepEqual(written, [marketplaceMcp, cachedMcp], "repair reports only the changed and recreated files");
      assert.deepEqual(codexSetupProvider.status!({ version: version.split("+")[0]!, skillsRemedy: "" }), [
        { action: "connector", label: "Codex plugin", state: "off", text: "disabled" },
      ]);
      assert.equal(readFileSync(config, "utf8"), disabledConfig);
      chmodSync(config, 0o444);
      writeFileSync(calls, "");
      const changed = { cotal: [process.execPath, join(ROOT, "different-cotal.js")] };
      const currentRefresh = await codexSetupProvider.refresh!.run(changed);
      assert.match(currentRefresh, /remains disabled/);
      assert.doesNotMatch(currentRefresh, /read-only/);
      const current = materializedVersion();
      assert.notEqual(current, version);
      assert.equal(existsSync(join(cache(f.codex), version)), false);
      assert.deepEqual(readFileSync(join(cache(f.codex), current, ".codex-plugin/plugin.json")), readFileSync(manifest));
      assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
        "plugin list --marketplace cotal-mesh", "plugin marketplace list --json", "plugin list --marketplace cotal-mesh",
      ]);
      assert.equal(statSync(config).mode & 0o777, 0o444);
      assert.equal(readFileSync(config, "utf8"), disabledConfig);

      chmodSync(config, 0o600);
      const outdatedConfig = `# previous marketplace\n${disabledConfig}`;
      writeFileSync(config, outdatedConfig);
      chmodSync(config, 0o444);
      const deferred = await codexSetupProvider.refresh!.run({ cotal });
      assert.match(deferred, /remains disabled/);
      assert.deepEqual(readFileSync(join(cache(f.codex), version, ".codex-plugin/plugin.json")), readFileSync(manifest));
      assert.ok(deferred.includes(config));
      assert.match(deferred, /run `cotal update`/);
      const status = () => codexSetupProvider.status!({ version: version.split("+")[0]!, skillsRemedy: "" })[0]!;
      assert.equal(status().state, "warn");
      assert.ok(status().text.includes(config));
      assert.equal(statSync(config).mode & 0o777, 0o444);
      assert.equal(readFileSync(config, "utf8"), outdatedConfig);
      chmodSync(config, 0o600);
      const repaired = await codexSetupProvider.refresh!.run({ cotal });
      assert.equal(readFileSync(config, "utf8"), disabledConfig);
      assert.doesNotMatch(repaired, /read-only/);
      assert.equal(status().state, "off");
      assert.ok(!status().text.includes(config));
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        chmodSync(cache(f.codex), 0o500);
        const protectedCache = await codexSetupProvider.refresh!.run(changed);
        assert.ok(protectedCache.includes(cache(f.codex)));
        assert.match(protectedCache, /read-only.*run `cotal update`/);
        assert.ok(existsSync(join(cache(f.codex), version, ".codex-plugin/plugin.json")));
        chmodSync(cache(f.codex), 0o700);
        for (const mode of [0o500, 0o600] as const) {
          chmodSync(market, mode);
          for (const input of [{ cotal }, changed]) {
            const protectedMarket = await codexSetupProvider.refresh!.run(input);
            assert.equal(
              protectedMarket,
              `Codex plugin refresh deferred because ${market} is read-only. cotal@cotal-mesh remains at ${version}. Make that directory writable and searchable, then run \`cotal update\`.`,
            );
            assert.equal(statSync(market).mode & 0o777, mode);
          }
          await assert.rejects(
            async () => codexSetupProvider.connector!.run({ cotal }),
            new Error(`${market} is read-only. Make that directory writable and searchable, then run \`cotal setup\`.`),
          );
          chmodSync(market, 0o700);
          assert.equal(existsSync(join(market, ".setup.lock")), false);
        }

        const marketLock = join(market, ".setup.lock");
        writeFileSync(marketLock, "{}", { mode: 0o400 });
        const setupOverLock = await codexSetupProvider.connector!.run({ cotal });
        assert.equal(setupOverLock, `cotal@cotal-mesh ${version} using Codex from PATH (${join(bin, "codex")})`);
        assert.equal(existsSync(marketLock), false);

        writeFileSync(marketLock, "{}", { mode: 0o400 });
        const refreshOverLock = await codexSetupProvider.refresh!.run(changed);
        assert.doesNotMatch(refreshOverLock, /deferred/);
        assert.match(refreshOverLock, /remains disabled/);
        assert.equal(existsSync(marketLock), false);
        rmSync(join(cache(f.codex), current), { recursive: true, force: true });
        await codexSetupProvider.connector!.run({ cotal });

        const marketBackup = join(f.root, "market-backup");
        renameSync(market, marketBackup);
        const missingTarget = join(f.root, "missing-codex-marketplace");
        symlinkSync(missingTarget, market);
        try {
          assert.equal(
            await codexSetupProvider.refresh!.run(changed),
            `Codex plugin refresh deferred because ${market} is a symbolic link to a missing target (${missingTarget}). cotal@cotal-mesh remains at ${version}. Restore the link's target or replace the broken link, then run \`cotal update\`.`,
          );
          await assert.rejects(
            async () => codexSetupProvider.connector!.run({ cotal }),
            new Error(`${market} is a symbolic link to a missing target (${missingTarget}). Restore the link's target or replace the broken link, then run \`cotal setup\`.`),
          );
        } finally {
          rmSync(market, { force: true });
        }
        symlinkSync(market, market);
        try {
          assert.equal(
            await codexSetupProvider.refresh!.run(changed),
            `Codex plugin refresh deferred because ${market} is a symbolic-link loop. cotal@cotal-mesh remains at ${version}. Replace the broken link with a writable and searchable directory, then run \`cotal update\`.`,
          );
          await assert.rejects(
            async () => codexSetupProvider.connector!.run({ cotal }),
            new Error(`${market} is a symbolic-link loop. Replace the broken link with a writable and searchable directory, then run \`cotal setup\`.`),
          );
        } finally {
          rmSync(market, { force: true });
        }
        writeFileSync(market, "not a directory\n", { mode: 0o644 });
        const blockedMode = statSync(market).mode;
        const callsBeforeBlock = readFileSync(calls);
        try {
          assert.equal(await codexSetupProvider.refresh!.run(changed),
            `Codex plugin refresh deferred because ${market} is not a directory. Move that entry aside to an unused path, then run \`cotal update\` again.`);
          await assert.rejects(async () => codexSetupProvider.connector!.run({ cotal }),
            new Error(`${market} is not a directory. Move that entry aside to an unused path, then run \`cotal setup\` again.`));
          assert.equal(readFileSync(market, "utf8"), "not a directory\n");
          assert.equal(statSync(market).mode, blockedMode);
          assert.deepEqual(readFileSync(calls), callsBeforeBlock);
        } finally {
          rmSync(market, { force: true });
          renameSync(marketBackup, market);
        }
      }
    } finally {
      for (const dir of [f.codex, cache(f.codex), market]) if (existsSync(dir)) chmodSync(dir, 0o700);
      rmSync(join(bin, "codex"));
    }
  });
  await check("setup replaces a cotal-mesh marketplace added from another source", async () => {
    const f = fixture("foreign-marketplace");
    // `codex plugin marketplace add Cotal-AI/Cotal` registers this repository's Claude Code
    // marketplace as cotal-mesh, and `codex plugin add cotal@cotal-mesh` installs from it.
    const foreign = join(f.codex, ".tmp/marketplaces/cotal-mesh");
    mkdirSync(join(foreign, "plugins/cotal/.codex-plugin"), { recursive: true });
    writeFileSync(join(foreign, "plugins/cotal/.codex-plugin/plugin.json"), '{"name":"cotal","version":"0.1.0"}\n');
    mkdirSync(join(cache(f.codex), "0.1.0"), { recursive: true });
    const registration = join(f.root, "registration");
    writeFileSync(registration, foreign);
    const calls = join(f.root, "calls");
    // Modeled on Codex 0.172.0: it refuses another source while the registered root exists, and a
    // plugin add replaces the cached versions.
    writeFileSync(join(bin, "codex"), `#!${process.execPath}
import { appendFileSync, cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
const registration = ${JSON.stringify(registration)};
const cacheRoot = ${JSON.stringify(cache(f.codex))};
const args = process.argv.slice(2);
const command = args.join(" ");
const registered = readFileSync(registration, "utf8");
appendFileSync(${JSON.stringify(calls)}, command + "\\n");
if (command === "plugin marketplace list") {
  if (registered) console.log("MARKETPLACE  ROOT\\ncotal-mesh   " + registered);
} else if (command === "plugin marketplace list --json") {
  console.log(JSON.stringify({ marketplaces: registered ? [{ name: "cotal-mesh", root: registered }] : [] }));
} else if (command === "plugin marketplace remove cotal-mesh" && registered) {
  writeFileSync(registration, "");
} else if (command.startsWith("plugin marketplace add ")) {
  if (registered && registered !== args[3] && existsSync(registered)) {
    console.error("Error: marketplace 'cotal-mesh' is already added from a different source; remove it before adding this source");
    process.exit(1);
  }
  writeFileSync(registration, args[3]);
} else if (command === "plugin add cotal@cotal-mesh" && registered) {
  const plugin = registered + "/plugins/cotal";
  const { version } = JSON.parse(readFileSync(plugin + "/.codex-plugin/plugin.json", "utf8"));
  rmSync(cacheRoot, { recursive: true, force: true });
  cpSync(plugin, cacheRoot + "/" + version, { recursive: true });
} else if (command === "plugin list --marketplace cotal-mesh") {
  const versions = existsSync(cacheRoot) ? readdirSync(cacheRoot).sort() : [];
  if (versions.length) console.log("cotal@cotal-mesh  installed, enabled  " + versions.at(-1));
} else {
  console.error("Unexpected Codex command: " + command);
  process.exit(1);
}
`, { mode: 0o755 });
    try {
      await codexSetupProvider.connector!.run({ cotal: [process.execPath, join(ROOT, "cotal.js")] });
      const market = join(process.env.COTAL_HOME!, "codex-plugin");
      const { version } = JSON.parse(readFileSync(join(market, "plugins/cotal/.codex-plugin/plugin.json"), "utf8")) as { version: string };
      assert.equal(readFileSync(registration, "utf8"), market);
      assert.deepEqual(readdirSync(cache(f.codex)), [version]);
      const ran = readFileSync(calls, "utf8").split("\n");
      assert.ok(ran.indexOf("plugin marketplace remove cotal-mesh") < ran.indexOf(`plugin marketplace add ${market}`), ran.join("\n"));
    } finally {
      rmSync(join(bin, "codex"));
    }
  });
  if (process.platform !== "win32") await check("a personal server from the previous plugin version retires its identity after refresh", async () => {
    const f = fixture("running-personal");
    process.env.CODEX_HOME = f.codex;
    mkdirSync(f.codex);
    const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
    writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
    try {
      await codexSetupProvider.connector!.run({ cotal: [process.execPath, BUILT_CLI] });
      await checkRunningPersonalServer(f.root, cache(f.codex), () =>
        codexSetupProvider.refresh!.run({ cotal: [process.execPath, "--no-warnings", BUILT_CLI] }));
    } finally {
      rmSync(join(bin, "codex"));
    }
  });
  if (process.platform !== "win32") {
    process.env.PATH = before.PATH;
    const codex = (...args: string[]) => spawnSync("codex", args, { encoding: "utf8", timeout: 60_000 });
    const list = () => codex("plugin", "list", "--marketplace", "cotal-mesh");
    if (codex("--version").status === 0) await check("native Codex keeps a read-only marketplace or cache and refreshes after write access returns", async () => {
      const f = fixture("native");
      const cotal = [process.execPath, join(ROOT, "cotal.js")];
      await codexSetupProvider.connector!.run({ cotal });
      const config = join(f.codex, "config.toml");
      chmodSync(config, 0o444);
      const original = readFileSync(config);
      const inode = statSync(config).ino;
      const beforeRefresh = list();
      assert.equal(beforeRefresh.status, 0, beforeRefresh.stderr);
      const changed = [process.execPath, join(ROOT, "updated-cotal.js")];
      const marketDir = join(process.env.COTAL_HOME!, "codex-plugin");
      const cacheDir = cache(f.codex);
      const [oldVersion] = readdirSync(cacheDir);
      assert.ok(oldVersion);
      chmodSync(config, 0o600);
      chmodSync(marketDir, 0o500);
      try {
        const deferredMarket = await codexSetupProvider.refresh!.run({ cotal: changed });
        assert.equal(
          deferredMarket,
          `Codex plugin refresh deferred because ${marketDir} is read-only. cotal@cotal-mesh remains at ${oldVersion}. Make that directory writable and searchable, then run \`cotal update\`.`,
        );
        assert.equal(statSync(marketDir).mode & 0o777, 0o500);
        assert.equal(existsSync(join(marketDir, ".setup.lock")), false);
        assert.deepEqual(readdirSync(cacheDir), [oldVersion]);
      } finally {
        chmodSync(marketDir, 0o700);
      }
      chmodSync(marketDir, 0o600);
      try {
        const deferredUnsearchable = await codexSetupProvider.refresh!.run({ cotal: changed });
        assert.equal(
          deferredUnsearchable,
          `Codex plugin refresh deferred because ${marketDir} is read-only. Make that directory writable and searchable, then run \`cotal update\`.`,
        );
        assert.equal(statSync(marketDir).mode & 0o777, 0o600);
        assert.deepEqual(readdirSync(cacheDir), [oldVersion]);
      } finally {
        chmodSync(marketDir, 0o700);
      }
      chmodSync(cacheDir, 0o500);
      try {
        const deferred = await codexSetupProvider.refresh!.run({ cotal: changed });
        assert.ok(deferred.includes(`cotal@cotal-mesh remains at ${oldVersion}`), deferred);
        assert.equal(statSync(cacheDir).mode & 0o777, 0o500);
        assert.deepEqual(readdirSync(cacheDir), [oldVersion]);
        assert.equal(list().stdout, beforeRefresh.stdout);
        assert.deepEqual(readFileSync(config), original);
      } finally {
        chmodSync(cacheDir, 0o700);
      }
      chmodSync(config, 0o444);
      await codexSetupProvider.refresh!.run({ cotal: changed });
      const afterRefresh = list();
      assert.equal(afterRefresh.status, 0, afterRefresh.stderr);
      const manifest = join(process.env.COTAL_HOME!, "codex-plugin/plugins/cotal/.codex-plugin/plugin.json");
      const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
      assert.ok(afterRefresh.stdout.includes(version), afterRefresh.stdout);
      assert.ok(!beforeRefresh.stdout.includes(version), beforeRefresh.stdout);

      const installedMcp = join(cacheDir, version, ".mcp.json");
      const expectedMcp = readFileSync(installedMcp);
      const currentInode = statSync(installedMcp).ino;
      await codexSetupProvider.refresh!.run({ cotal: changed });
      assert.equal(statSync(installedMcp).ino, currentInode, "a healthy current cache is not replaced");
      renameSync(installedMcp, join(f.root, "original-mcp.json"));
      const incomplete = list();
      assert.equal(incomplete.status, 0);
      assert.ok(incomplete.stdout.includes(version), "Codex still lists the version without its MCP config");
      chmodSync(cacheDir, 0o500);
      try {
        assert.match(await codexSetupProvider.refresh!.run({ cotal: changed }), /refresh deferred.*read-only/);
        assert.equal(existsSync(installedMcp), false);
        assert.equal(statSync(cacheDir).mode & 0o777, 0o500);
      } finally {
        chmodSync(cacheDir, 0o700);
      }
      await codexSetupProvider.refresh!.run({ cotal: changed });
      assert.deepEqual(readFileSync(installedMcp), expectedMcp, "repair restores the current plugin's MCP config");
      const installedServer = join(cacheDir, version, "dist/personal.js");
      const expectedServer = readFileSync(installedServer);
      writeFileSync(installedServer, "// incomplete cache fixture\n");
      await codexSetupProvider.refresh!.run({ cotal: changed });
      assert.deepEqual(readFileSync(installedServer), expectedServer, "repair restores the current plugin's server");
      assert.deepEqual(readFileSync(config), original);
      assert.equal(statSync(config).ino, inode);
      assert.equal(statSync(config).mode & 0o777, 0o444);
    });
    if (codex("--version").status === 0) await check("native Codex setup replaces a cotal-mesh marketplace added from another source", async () => {
      const f = fixture("native-foreign");
      const foreign = join(f.root, "other-cotal-mesh");
      mkdirSync(join(foreign, ".agents/plugins"), { recursive: true });
      mkdirSync(join(foreign, "plugins/cotal/.codex-plugin"), { recursive: true });
      writeFileSync(join(foreign, ".agents/plugins/marketplace.json"), `${JSON.stringify({
        name: "cotal-mesh",
        plugins: [{ name: "cotal", source: { source: "local", path: "./plugins/cotal" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" }],
      })}\n`);
      writeFileSync(join(foreign, "plugins/cotal/.codex-plugin/plugin.json"), '{"name":"cotal","version":"0.1.0"}\n');
      for (const args of [["plugin", "marketplace", "add", foreign], ["plugin", "add", "cotal@cotal-mesh"]]) {
        const ran = codex(...args);
        assert.equal(ran.status, 0, ran.stderr);
      }
      await codexSetupProvider.connector!.run({ cotal: [process.execPath, join(ROOT, "cotal.js")] });
      const market = join(process.env.COTAL_HOME!, "codex-plugin");
      const { version } = JSON.parse(readFileSync(join(market, "plugins/cotal/.codex-plugin/plugin.json"), "utf8")) as { version: string };
      const listed = list();
      assert.equal(listed.status, 0, listed.stderr);
      assert.ok(listed.stdout.split("\n").some((line) => /^cotal@cotal-mesh\s+installed, enabled\s+/.test(line) && line.includes(version)), listed.stdout);
      const markets = codex("plugin", "marketplace", "list", "--json");
      const { marketplaces } = JSON.parse(markets.stdout) as { marketplaces: { name: string; root: string }[] };
      assert.equal(realpathSync(marketplaces.find((entry) => entry.name === "cotal-mesh")!.root), realpathSync(market));
      assert.ok(existsSync(join(foreign, ".agents/plugins/marketplace.json")), "a local directory the old registration named stays in place");
    });
    if (codex("--version").status === 0) for (const enabled of [true, false]) {
      await check(`native Codex repoints a moved marketplace and keeps the plugin ${enabled ? "enabled" : "disabled"}`, async () => {
        const f = fixture(`native-moved-${enabled}`);
        const cotal = [process.execPath, join(ROOT, "cotal.js")];
        await codexSetupProvider.connector!.run({ cotal });
        const original = join(process.env.COTAL_HOME!, "codex-plugin");
        const unrelated = join(f.root, "other-marketplace");
        mkdirSync(join(unrelated, ".agents/plugins"), { recursive: true });
        writeFileSync(join(unrelated, ".agents/plugins/marketplace.json"), '{"name":"other-marketplace","plugins":[]}\n');
        const added = codex("plugin", "marketplace", "add", unrelated);
        assert.equal(added.status, 0, added.stderr);
        const config = join(f.codex, "config.toml");
        if (!enabled) writeFileSync(config, readFileSync(config, "utf8").replace("enabled = true", "enabled = false"));
        const originalConfig = readFileSync(config, "utf8");
        process.env.COTAL_HOME = join(f.root, "new home's files");
        mkdirSync(process.env.COTAL_HOME);
        const replacement = join(process.env.COTAL_HOME, "codex-plugin");
        const missing = join(f.root, "not the Cotal marketplace");
        renameSync(original, missing);

        const broken = list();
        assert.notEqual(broken.status, 0);
        assert.match(broken.stderr, /marketplace root does not contain a supported manifest/);
        assert.match(await refresh(), /Restore the Cotal marketplace/);
        assert.equal(readFileSync(config, "utf8"), originalConfig);
        renameSync(missing, replacement);

        const changed = [process.execPath, join(ROOT, "updated-cotal.js")];
        chmodSync(replacement, 0o500);
        try {
          const beforeDeferredBytes = readFileSync(config);
          const beforeDeferredInode = statSync(config).ino;
          const deferredMoved = await codexSetupProvider.refresh!.run({ cotal: changed });
          assert.equal(
            deferredMoved,
            `Codex marketplace cotal-mesh could not be refreshed. Restore the Cotal marketplace at ${original}, then run \`cotal update\`.`,
          );
          assert.deepEqual(readFileSync(config), beforeDeferredBytes);
          assert.equal(statSync(config).ino, beforeDeferredInode);
        } finally {
          chmodSync(replacement, 0o700);
        }
        chmodSync(config, 0o444);
        assert.match(await codexSetupProvider.refresh!.run({ cotal: changed }), /read-only/);
        assert.equal(statSync(config).mode & 0o777, 0o444);
        assert.equal(readFileSync(config, "utf8"), originalConfig);
        chmodSync(config, 0o600);
        await codexSetupProvider.refresh!.run({ cotal: changed });

        const listed = list();
        assert.equal(listed.status, 0, listed.stderr);
        assert.match(listed.stdout, new RegExp(`^cotal@cotal-mesh\\s+installed, ${enabled ? "enabled" : "disabled"}\\s+`, "m"));
        assert.equal(readFileSync(config, "utf8"), originalConfig.replace(original, replacement));
        assert.equal(existsSync(original), false);
        const manifest = join(replacement, "plugins/cotal/.codex-plugin/plugin.json");
        const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
        assert.ok(listed.stdout.includes(version), listed.stdout);
        assert.deepEqual(readFileSync(join(cache(f.codex), version, ".codex-plugin/plugin.json")), readFileSync(manifest));
      });
    }
  }
} finally {
  Object.defineProperty(fs, "statSync", { value: originalStat });
  syncBuiltinESMExports();
  for (const key of keys) {
    if (before[key] === undefined) delete process.env[key];
    else process.env[key] = before[key];
  }
  rmSync(ROOT, { recursive: true, force: true });
}
console.log(`codex setup refresh smoke: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
