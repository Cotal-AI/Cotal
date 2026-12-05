/** The actual OpenAI installer writes the current Windows user's PATH. Run on a disposable runner. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkSecretDir } from "@cotal-ai/core";
import { OFFICIAL_CONNECTORS, resolveOnPath } from "@cotal-ai/workspace";
import { desktopAppBinary } from "../daemon/desktop-agent-apps.js";
import { resolveHarness } from "../../implementations/manager/src/harness-resolution.js";
import { windowsApplicationPath } from "../daemon/desktop-path.js";
import { watchCodexProcesses } from "./codex-windows-process-census.js";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-codex-replace-")));
const daemonHome = join(root, "daemon");
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:(?:COTAL|CODEX)_|OS$)/i.test(key)));
Object.assign(env, {
  HOME: join(root, "profile"), USERPROFILE: join(root, "profile"), COTAL_HOME: join(root, "cotal"),
  XDG_CONFIG_HOME: join(root, "xdg"), APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "localappdata"),
  TEMP: join(root, "temp"), TMP: join(root, "temp"), CODEX_HOME: join(root, "codex"),
  COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1",
});
const bin = join(env.LOCALAPPDATA!, "Programs", "OpenAI", "Codex", "bin");
const extra = join(bin, "unrelated.txt");
const powershell = join(env.SystemRoot ?? env.SYSTEMROOT!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

interface Frame {
  event: string;
  line?: string;
  ok?: boolean;
  result?: { app?: App; apps?: App[] };
  error?: { message?: string; native?: { code: string; detail?: { folder?: string; recovery?: string; output?: string } } };
}
interface App { name: string; state: string; version?: string }

const bridgeDiagnostics = `data:text/javascript,${encodeURIComponent(`
  const resources = () => JSON.stringify(process.getActiveResourcesInfo());
  process.once('beforeExit', () => console.error('[Codex smoke preload] beforeExit', resources()));
  setInterval(() => console.error('[Codex smoke preload] active resources', resources()), 15_000).unref();
`)}`;

async function request(census: Awaited<ReturnType<typeof watchCodexProcesses>>, label: string, replace?: true, inventory = false): Promise<Frame[]> {
  console.log(`[Codex smoke] ${label}: starting bridge`);
  // Service planning validates process.execArgv for the scheduled task. Keep the smoke preload out of it.
  const startedAt = Date.now();
  const child = spawn(process.execPath, [cli, "daemon", "desktop", "--daemon-home", daemonHome], {
    env: { ...env, NODE_OPTIONS: `--import=${bridgeDiagnostics}` }, windowsHide: true, timeout: 180_000,
  });
  const exited = once(child, "exit");
  assert.ok(child.pid, "The Codex installer bridge did not start");
  const checked = census.inspect(label, child.pid, startedAt, exited, replace === true);
  const drained = once(child.stderr, "end");
  child.stdin.end(JSON.stringify(inventory ? { op: "agent-apps" } : { op: "agent-app-install", name: "codex", ...(replace ? { replace } : {}) }) + "\n");
  child.stderr.pipe(process.stderr, { end: false });
  let output = "";
  const collect = async () => {
    for await (const chunk of child.stdout.setEncoding("utf8")) { output += chunk; process.stdout.write(chunk); }
  };
  const [[code, signal]] = await Promise.all([exited, drained, collect(), checked]);
  console.log(`[Codex smoke] ${label}: bridge exited (${signal ?? code})`);
  assert.equal(code, 0, `The Codex installer bridge did not exit successfully (${signal ?? code}):\n${output}`);
  const frames = output.trim().split("\n").map(line => JSON.parse(line) as Frame);
  assert.equal(frames.at(-1)?.event, "result", `The Codex installer request did not return a result within three minutes:\n${output}`);
  if (!inventory) assert.match(frames[0]?.line ?? "", /^Downloading the Codex installer from chatgpt\.com$/);
  const failure = frames.at(-1)?.error;
  assert.ok(!output.includes("download OpenAI’s Codex installer"), `Could not download OpenAI’s Codex installer from https://chatgpt.com/codex/install.ps1: ${failure?.message ?? ""}\n${output}`);
  return frames;
}

/** Use the same command discovery as OpenAI's script, without calling the npm shim. */
async function seedNpmConflict() {
  const prefix = join(root, "npm");
  const version = "0.173.0";
  const run = (script: string, vars: NodeJS.ProcessEnv, inherit = false) => execFileSync(powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(`$ErrorActionPreference = 'Stop'; ${script}`, "utf16le").toString("base64")],
    { windowsHide: true, timeout: 120_000, encoding: "utf8", env: vars, ...(inherit ? { stdio: "inherit" } : {}) });
  run(`& npm.cmd install --global --prefix $env:NPM_CONFIG_PREFIX --no-audit --no-fund @openai/codex@${version}; exit $LASTEXITCODE`,
    { ...env, NPM_CONFIG_PREFIX: prefix, NPM_CONFIG_CACHE: join(root, "npm-cache") }, true);
  env.NPM_CONFIG_PREFIX = prefix;
  env.NPM_CONFIG_CACHE = join(root, "npm-cache");
  const manifest = join(prefix, "node_modules", "@openai", "codex", "package.json");
  assert.equal(JSON.parse(readFileSync(manifest, "utf8")).version, version);
  const shim = join(prefix, "codex.cmd");
  const before = readFileSync(shim, "utf8");
  const putFirst = () => run("$p = [Environment]::GetEnvironmentVariable('Path', 'User'); [Environment]::SetEnvironmentVariable('Path', ($env:CODEX_SMOKE_PREFIX + ';' + $p), 'User')",
    { ...env, CODEX_SMOKE_PREFIX: prefix });
  putFirst();
  const path = await windowsApplicationPath();
  const probeEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH"));
  const selected = run("(Get-Command codex).Source", { ...probeEnv, PATH: `${path.replace(/;+$/, "")};${bin}` }).trim();
  assert.ok(/\\npm\\/i.test(selected) && realpathSync.native(selected).toLowerCase().startsWith(`${realpathSync.native(prefix).toLowerCase()}\\`),
    `The installer would not select the npm Codex: ${selected}`);
  console.log(`[Codex smoke] 3: installer will detect npm-managed Codex ${version} at ${selected}`);
  const verify = () => {
    assert.equal(JSON.parse(readFileSync(manifest, "utf8")).version, version);
    assert.equal(readFileSync(shim, "utf8"), before);
  };
  return { putFirst, verify, prefix };
}

let census: Awaited<ReturnType<typeof watchCodexProcesses>> | undefined;
try {
  mkSecretDir(root);
  mkSecretDir(daemonHome);
  for (const dir of [env.HOME!, env.COTAL_HOME!, env.XDG_CONFIG_HOME!, env.APPDATA!, env.TEMP!, bin]) mkdirSync(dir, { recursive: true });
  // The installer identifies the older layout by its filenames; it does not run these files.
  writeFileSync(join(bin, "codex.exe"), "old Codex fixture");
  writeFileSync(join(bin, "rg.exe"), "old ripgrep fixture");
  census = await watchCodexProcesses(powershell);
  const blocked = (await request(census, "1: blocked")).at(-1)!;
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error?.native?.code, "CODEX_REPLACE_REQUIRED", JSON.stringify(blocked));
  assert.equal(blocked.error?.native?.detail?.folder, bin);
  assert.equal(readFileSync(join(bin, "codex.exe"), "utf8"), "old Codex fixture");

  writeFileSync(extra, "keep this file");
  const refused = (await request(census, "2: unrelated file", true)).at(-1)!;
  assert.equal(refused.ok, false);
  assert.equal(refused.error?.native?.code, "CODEX_REPLACE_FAILED", JSON.stringify(refused));
  assert.equal(refused.error?.native?.detail?.recovery, "folder");
  assert.match(refused.error?.native?.detail?.output ?? "", /Refusing to replace non-empty directory/);
  assert.equal(readFileSync(extra, "utf8"), "keep this file");
  rmSync(extra);

  const npm = await seedNpmConflict();
  const frames = await request(census, "3: replacement", true);
  const done = frames.at(-1)!;
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.ok(frames.some(frame => frame.line === "Replacing the older Codex installation…"));
  assert.ok(frames.some(frame => frame.line === "Keeping your npm-managed Codex installation…"), "The installer asked about npm and Cotal declined removal");
  assert.ok(frames.some(frame => frame.line === "Verifying the updated Codex executable…"));
  assert.equal(done.result?.app?.name, "codex");
  assert.match(done.result?.app?.version ?? "", /^\d+\.\d+\.\d+/);
  assert.ok(lstatSync(bin).isSymbolicLink(), "OpenAI's installer replaced the original folder with its junction");
  npm.verify();
  console.log("[Codex smoke] 3: replacement verified");
  assert.notEqual(done.result?.app?.version, "0.173.0", "the fixture's npm and standalone versions must differ");
  npm.putFirst();
  Object.assign(process.env, { COTAL_HOME: env.COTAL_HOME, LOCALAPPDATA: env.LOCALAPPDATA });
  delete process.env.COTAL_CODEX_BIN;
  const path = await windowsApplicationPath();
  const lookup = { ...process.env, PATH: path };
  assert.ok(resolveOnPath("codex", lookup)?.toLowerCase().startsWith(`${npm.prefix.toLowerCase()}\\`));
  const codex = join(bin, "codex.exe");
  assert.equal(desktopAppBinary({ name: "codex", pkg: OFFICIAL_CONNECTORS.codex }, "codex"), codex, "sign-in uses the standalone executable");
  assert.equal(resolveHarness("codex", ["codex"], { codex: join(npm.prefix, "codex.cmd") }, lookup).binaries.codex, codex);
  const connector = new URL("../../extensions/connector-codex/dist/index.js", import.meta.url).href;
  const statusAndLaunch = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const calls = [];
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (file, args, options) => {
      if (args?.[0] === 'plugin') calls.push(file);
      return spawnSync(file, args, options);
    };
    syncBuiltinESMExports();
    const { codexConnector, codexSetupProvider } = await import(${JSON.stringify(connector)});
    const { resolvedWindowsCodex } = await import('@cotal-ai/workspace');
    const selected = resolvedWindowsCodex();
    const launch = codexConnector.buildLaunch({ space: 'smoke', name: 'codex', workspaceRoot: ${JSON.stringify(root)}, ...selected });
    codexSetupProvider.status({ version: '0.0.0', skillsRemedy: '', ...selected });
    assert.equal(launch.env.COTAL_CODEX_RESOLVED_BIN, process.env.CODEX_SMOKE_EXPECTED_EXE);
    assert.ok(calls.length > 0);
    assert.ok(calls.every(file => file === launch.env.COTAL_CODEX_RESOLVED_BIN));
    console.log('[Codex smoke] 4: CLI plugin status and connector launch both use ' + launch.env.COTAL_CODEX_RESOLVED_BIN);
  `;
  execFileSync(process.execPath, ["--input-type=module", "--eval", statusAndLaunch], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), env: { ...env, PATH: path, CODEX_SMOKE_EXPECTED_EXE: codex },
    stdio: "inherit", timeout: 60_000, windowsHide: true,
  });
  const apps = (await request(census, "4: npm first on Path, standalone selected", undefined, true)).at(-1)?.result?.apps;
  assert.equal(apps?.find(app => app.name === "codex")?.version, done.result?.app?.version, "inventory reports the standalone Codex version");
  console.log("[Codex smoke] 4: inventory, sign-in resolution and Manager use standalone Codex with npm first on Path");
  verifyUpdateRefresh(path, codex);
} finally {
  await census?.close();
  rmSync(root, { force: true, recursive: true });
}

/** Run the CLI's update entry point while keeping package reconciliation out of the smoke. */
function verifyUpdateRefresh(path: string, executable: string): void {
  mkdirSync(join(env.CODEX_HOME!, "plugins", "cache", "cotal-mesh", "cotal", "fixture"), { recursive: true });
  const updateModule = new URL("../../implementations/cli/dist/commands/update.js", import.meta.url).href;
  const connector = new URL("../../extensions/connector-codex/dist/index.js", import.meta.url).href;
  const fixture = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    process.argv[1] = ${JSON.stringify(cli)};
    const calls = [];
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (file, args, options) => {
      if (args?.[0] === 'plugin') calls.push(file);
      return spawnSync(file, args, options);
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(connector)});
    const { update, updateRuntime } = await import(${JSON.stringify(updateModule)});
    const runtime = {
      ...updateRuntime, isCurrent: () => false, reconcile: async () => {}, extensions: () => [],
      preflightReplacement: async () => {}, reportRunningManager: async () => undefined,
      refreshClients: async () => [], npm: () => ({ status: 0, stdout: JSON.stringify(updateRuntime.version()), stderr: '' }),
    };
    await update({ raw: [], positionals: [], values: {} }, runtime);
    assert.ok(calls.length > 0, 'cotal update did not run Codex plugin refresh');
    assert.ok(calls.every(file => file === process.env.CODEX_SMOKE_EXPECTED_EXE), JSON.stringify(calls));
    console.log('[Codex smoke] cotal update refreshed the plugin with ' + calls[0]);
  `;
  execFileSync(process.execPath, ["--input-type=module", "--eval", fixture], {
    cwd: root, env: { ...env, PATH: path, CODEX_SMOKE_EXPECTED_EXE: executable },
    stdio: "inherit", timeout: 90_000, windowsHide: true,
  });
}
