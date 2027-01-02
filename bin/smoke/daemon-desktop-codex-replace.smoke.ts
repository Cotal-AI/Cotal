/** The actual OpenAI installer writes the current Windows user's PATH. Run on a disposable runner. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkSecretDir, registry, writeSecretFileCreateOnly, type Connector } from "@cotal-ai/core";
import { ConnectorInventory } from "../../implementations/manager/src/connector-inventory.js";
import { homeCotalDir, OFFICIAL_CONNECTORS, resolveOnPath, win32ProcessBinding, type Win32ProcessPin } from "@cotal-ai/workspace";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { scriptRecordFile } from "../daemon/agent-app-script.js";
import { desktopAppBinary } from "../daemon/desktop-agent-apps.js";
import { resolveHarness } from "../../implementations/manager/src/harness-resolution.js";
import { windowsApplicationPath } from "../daemon/desktop-path.js";
import { daemonPaths, daemonPathsFor } from "../daemon/endpoint.js";
import { windowsManagerHost } from "../daemon/manager-host-win32.js";
import type { ManagerTicket } from "../daemon/manager-host.js";
import { watchCodexProcesses } from "./codex-windows-process-census.js";

if (process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
  skipSuite("The real Codex installer changes the Windows user Path; this smoke requires a disposable GitHub-hosted Windows runner");
}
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
const record = join(env.LOCALAPPDATA!, "Cotal", "codex-selection.json");
const journal = join(dirname(record), "codex-replacement.json");
const powershell = join(env.SystemRoot ?? env.SYSTEMROOT!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

interface Frame {
  event: string;
  line?: string;
  ok?: boolean;
  result?: { app?: App; apps?: App[] };
  error?: { message?: string; native?: { code: string; detail?: { folder?: string; recovery?: string; output?: string } } };
}
interface App { name: string; state: string; version?: string; pendingCodexUpdate?: string; unmanaged?: string; install?: { source: string } }

const bridgeDiagnostics = `data:text/javascript,${encodeURIComponent(`
  const resources = () => JSON.stringify(process.getActiveResourcesInfo());
  process.once('beforeExit', () => console.error('[Codex smoke preload] beforeExit', resources()));
  setInterval(() => console.error('[Codex smoke preload] active resources', resources()), 15_000).unref();
`)}`;

async function request(census: Awaited<ReturnType<typeof watchCodexProcesses>>, label: string, options: { replace?: true; inventory?: true; resume?: true; fault?: string; skipInstaller?: true; completed?: true; separate?: true } = {}): Promise<Frame[]> {
  const { replace, inventory, resume, fault, skipInstaller, completed } = options;
  console.log(`[Codex smoke] ${label}: starting bridge`);
  // Service planning validates process.execArgv for the scheduled task. Keep the smoke preload out of it.
  const startedAt = Date.now();
  const child = spawn(process.execPath, [cli, "daemon", "desktop", "--daemon-home", daemonHome], {
    env: { ...env, NODE_OPTIONS: `--import=${bridgeDiagnostics}${fault ? ` --import=${fault}` : ""}` }, windowsHide: true, timeout: 180_000,
  });
  const exited = once(child, "exit");
  assert.ok(child.pid, "The Codex installer bridge did not start");
  const checked = census.inspect(label, child.pid, startedAt, exited, resume || fault || skipInstaller || options.separate ? "absent" : replace ? "required" : undefined);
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
  if (completed) assert.equal(frames.length, 1, "a completed replay only reports the result");
  else if (resume) assert.equal(frames[0]?.line, "Verifying the updated Codex executable…");
  else if (skipInstaller) assert.equal(frames.length, 1, "refusal must precede installer progress");
  else if (!inventory) assert.match(frames[0]?.line ?? "", /^Downloading the Codex installer from chatgpt\.com$/);
  const failure = frames.at(-1)?.error;
  assert.ok(!output.includes("download OpenAI’s Codex installer"), `Could not download OpenAI’s Codex installer from https://chatgpt.com/codex/install.ps1: ${failure?.message ?? ""}\n${output}`);
  return frames;
}

/** Cotal keeps what ran: OpenAI's script by its digest, and the program it left. */
function verifyScriptRecord(program: string, version: string | undefined) {
  const paths = daemonPathsFor(daemonHome);
  const { recordedAt, scriptSha256, ...record } = JSON.parse(readFileSync(scriptRecordFile(paths, "codex"), "utf8"));
  assert.deepEqual(record, { v: 1, app: "codex", script: "https://chatgpt.com/codex/install.ps1", programSha256: createHash("sha256").update(readFileSync(program)).digest("hex"), version });
  assert.match(scriptSha256, /^[0-9a-f]{64}$/);
  assert.ok(Number.isFinite(Date.parse(recordedAt)));
  assert.deepEqual(readdirSync(join(paths.state, "agent-apps", "scripts")), [], "no folder of a run is left");
  console.log("[Codex smoke] the record names the script and the program");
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
  const { path } = windowsApplicationPath();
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
proof: try {
  mkSecretDir(root);
  mkSecretDir(daemonHome);
  for (const dir of [env.HOME!, env.COTAL_HOME!, env.XDG_CONFIG_HOME!, env.APPDATA!, env.TEMP!, bin]) mkdirSync(dir, { recursive: true });
  // The installer identifies the older layout by its filenames; it does not run these files.
  writeFileSync(join(bin, "codex.exe"), "old Codex fixture");
  writeFileSync(join(bin, "rg.exe"), "old ripgrep fixture");
  census = await watchCodexProcesses(powershell);
  await verifyInstallerJobCloses(census);
  // The list of connectors that an older version left offers installers for Hermes and Jcode. This version knows that no space can start them on Windows.
  const list = join(env.XDG_CONFIG_HOME!, "cotal", "extensions", "extensions.json");
  mkdirSync(dirname(list), { recursive: true });
  writeFileSync(list, JSON.stringify({ extensions: ([["hermes", "uv"], ["jcode", "jcode"]] as const).map(([name, program]) => ({ pkg: OFFICIAL_CONNECTORS[name], version: "0.233.0", source: "seeded", commands: [], provides: [{ kind: "connector", name }],
    connectors: [{ name, requires: [program], eventPlane: true, install: { title: name, maker: name, installers: { win32: { script: "https://example.com/install.ps1", binDir: "%LOCALAPPDATA%\\Probe\\bin" } } } }] })) }));
  const older = (await request(census, "0: an older version's list of connectors", { inventory: true })).at(-1)?.result?.apps;
  assert.deepEqual(older?.map(({ name, unmanaged, install }) => [name, unmanaged, install]), [["hermes", "terminal", undefined], ["jcode", "never", undefined]]);
  rmSync(list);
  const blocked = (await request(census, "1: blocked")).at(-1)!;
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error?.native?.code, "CODEX_REPLACE_REQUIRED", JSON.stringify(blocked));
  assert.equal(blocked.error?.native?.detail?.folder, bin);
  assert.equal(readFileSync(join(bin, "codex.exe"), "utf8"), "old Codex fixture");
  assert.ok(!existsSync(join(env.COTAL_HOME!, "codex-replacement.json")), "a request without replacement approval never writes a journal");
  const unexpectedLine = `Cannot replace older standalone install without confirmation: ${join(root, "somewhere-else")}`;
  const unexpectedFolder = `data:text/javascript,${encodeURIComponent(`
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = child.spawn;
    child.spawn = (file, args, opts) => args.some(arg => arg.includes('Invoke-WebRequest') && arg.includes('chatgpt.com/codex/install.ps1'))
      ? spawn(process.execPath, ['-e', 'console.error(process.argv[1]); process.exitCode = 1;', ${JSON.stringify(unexpectedLine)}], opts)
      : spawn(file, args, opts);
    syncBuiltinESMExports();
  `)}`;
  const mismatch = (await request(census, "installer reports a different folder", { fault: unexpectedFolder })).at(-1);
  assert.equal(mismatch?.error?.native?.code, "CODEX_REPLACE_FAILED");
  assert.equal(mismatch?.error?.native?.detail?.recovery, "check-again");

  if (process.env.CODEX_SMOKE_PRESERVE_FILES === "1") {
    writeFileSync(extra, "keep this file");
    const extraBefore = lstatSync(extra, { bigint: true });
    const refusalFrames = await request(census, "2: unrelated file", { replace: true, separate: true });
    const refused = refusalFrames.at(-1)!;
    assert.equal(readFileSync(extra, "utf8"), "keep this file", "Unrelated file must stay at its original path");
    const extraAfter = lstatSync(extra, { bigint: true });
    assert.equal(extraAfter.mtimeNs, extraBefore.mtimeNs);
    assert.equal(extraAfter.birthtimeNs, extraBefore.birthtimeNs);
    assert.equal(extraAfter.ino, extraBefore.ino);
    assert.equal(refused.ok, true, `Codex update must finish without manual file sorting: ${JSON.stringify(refused)}`);
    assert.match(refused.result?.app?.version ?? "", /^\d+\.\d+\.\d+/);
    const apps = (await request(census, "inventory after preserving unrelated file", { inventory: true })).at(-1)?.result?.apps;
    assert.equal(apps?.find(app => app.name === "codex")?.version, refused.result?.app?.version);
    const selectionFile = join(env.COTAL_HOME!, "codex-selection.json");
    const selected = JSON.parse(readFileSync(selectionFile, "utf8"));
    assert.match(selected.executable, /\\cotal-standalone-[A-Za-z0-9]{6}\\bin\\codex\.exe$/);
    assert.equal(dirname(dirname(dirname(selected.executable))), dirname(bin));
    verifyScriptRecord(selected.executable, refused.result?.app?.version);
    assert.equal(readFileSync(join(bin, "codex.exe"), "utf8"), "old Codex fixture");
    assert.equal(readFileSync(join(bin, "rg.exe"), "utf8"), "old ripgrep fixture");
    const { path: accountPath } = windowsApplicationPath();
    console.log(`[Codex smoke] normal terminal selects ${resolveOnPath("codex", { ...env, PATH: accountPath }) ?? "nothing"}`);
    const replay = await request(census, "repeat separate installation", { replace: true, resume: true, completed: true });
    assert.equal(replay.at(-1)?.result?.app?.version, refused.result?.app?.version);
    assert.equal(JSON.parse(readFileSync(selectionFile, "utf8")).executable, selected.executable);
    console.log("[Codex smoke] Update finished and unrelated file remains in place");
    break proof;
  }

  const approvalJournal = join(env.COTAL_HOME!, "codex-replacement.json");
  const standalone = join(env.CODEX_HOME!, "packages", "standalone");
  mkdirSync(standalone, { recursive: true });
  for (const [label, line, recovery, reason] of [
    ["managed current is non-empty", `Refusing to replace non-empty directory at ${join(standalone, "current")} with a junction.`, undefined, /stopped before completing/],
    ["unrelated sharing violation", `The process cannot access '${join(standalone, "current")}' because it is being used by another process.`, undefined, /stopped before completing/],
    ["sibling sharing violation", `The process cannot access '${bin}.backup.1' because it is being used by another process.`, undefined, /stopped before completing/],
    ["visible folder sharing violation", "The process cannot access the file because it is being used by another process.", undefined, /Close any running Codex/],
    ["visible folder is non-empty", `Refusing to replace non-empty directory at ${bin.toUpperCase()} with a junction.`, "folder", /move them out, then try again/],
  ] as const) {
    const result = (await request(census, label, { replace: true, fault: interruptionPreload("before-swap", "", approvalJournal, line) })).at(-1);
    assert.equal(result?.error?.native?.code, "CODEX_REPLACE_FAILED");
    assert.equal(result?.error?.native?.detail?.recovery, recovery);
    assert.match(result?.error?.message ?? "", reason);
  }
  const failedBeforeSwap = await request(census, "approved fixture fails before swap", {
    replace: true, fault: interruptionPreload("before-swap", "", approvalJournal),
  });
  assert.ok(failedBeforeSwap.some(frame => frame.line === "Replacing the older Codex installation…"));
  const failed = failedBeforeSwap.at(-1);
  assert.equal(failed?.error?.native?.code, "CODEX_REPLACE_FAILED");
  const failureDetail = failed?.error?.native?.detail;
  assert.equal(typeof failureDetail, "string");
  assert.match(String(failureDetail), /Fixture stopped after verifying the approval journal and before swapping/);
  assert.equal(readFileSync(join(bin, "codex.exe"), "utf8"), "old Codex fixture");
  assert.ok(!existsSync(approvalJournal), "a failure after approval and before the swap clears its journal");

  const npm = await seedNpmConflict();
  delete env.COTAL_HOME;
  const frames = await request(census, "3: replacement", { replace: true });
  const done = frames.at(-1)!;
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.ok(frames.some(frame => frame.line === "Replacing the older Codex installation…"));
  assert.ok(frames.some(frame => frame.line === "Keeping your npm-managed Codex installation…"), "The installer asked about npm and Cotal declined removal");
  assert.ok(frames.some(frame => frame.line === "Verifying the updated Codex executable…"));
  assert.equal(done.result?.app?.name, "codex");
  assert.match(done.result?.app?.version ?? "", /^\d+\.\d+\.\d+/);
  assert.ok(lstatSync(bin).isSymbolicLink(), "OpenAI's installer replaced the original folder with its junction");
  assert.ok(existsSync(record), "the desktop bridge wrote the record in the default Windows profile");
  assert.ok(!existsSync(journal), "the verified replacement consumed the approval journal");
  npm.verify();
  verifyScriptRecord(join(bin, "codex.exe"), done.result?.app?.version);
  console.log("[Codex smoke] 3: replacement verified");
  const replay = await request(census, "repeat completed update", { replace: true, resume: true, completed: true });
  assert.equal(replay.at(-1)?.result?.app?.version, done.result?.app?.version);
  assert.notEqual(done.result?.app?.version, "0.173.0", "the fixture's npm and standalone versions must differ");
  npm.putFirst();
  delete process.env.COTAL_HOME;
  Object.assign(process.env, { LOCALAPPDATA: env.LOCALAPPDATA });
  delete process.env.COTAL_CODEX_BIN;
  const { path } = windowsApplicationPath();
  const lookup = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_"))), PATH: path };
  assert.ok(resolveOnPath("codex", lookup)?.toLowerCase().startsWith(`${npm.prefix.toLowerCase()}\\`));
  const codex = join(bin, "codex.exe");
  assert.equal(desktopAppBinary({ name: "codex", pkg: OFFICIAL_CONNECTORS.codex }, "codex"), codex, "sign-in uses the standalone executable");
  assert.equal(resolveHarness("codex", ["codex"], { codex: join(npm.prefix, "codex.cmd") }, lookup).binaries.codex, codex);
  await verifyManagerBootPin(path, codex);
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
  const apps = (await request(census, "4: npm first on Path, standalone selected", { inventory: true })).at(-1)?.result?.apps;
  assert.equal(apps?.find(app => app.name === "codex")?.version, done.result?.app?.version, "inventory reports the standalone Codex version");
  console.log("[Codex smoke] 4: inventory, sign-in resolution and Manager use standalone Codex with npm first on Path");
  verifyUpdateRefresh(path, codex);
  await verifyHostedManagerSelection(path, codex);
  await verifyInterruptedReplacements(census, done.result?.app?.version);
  await verifyReplacementRefusals(census);
} finally {
  await census?.close();
  rmSync(root, { force: true, recursive: true });
}

/** Close the only job handle while the real installer console is live. */
async function verifyInstallerJobCloses(census: Awaited<ReturnType<typeof watchCodexProcesses>>) {
  const log = join(root, "closed-installer-job.log");
  writeFileSync(log, "");
  const workspace = new URL("../../packages/workspace/dist/index.js", import.meta.url).href;
  const daemon = pathToFileURL(join(dirname(cli), "daemon", "desktop.js")).href;
  const endpoint = pathToFileURL(join(dirname(cli), "daemon", "endpoint.js")).href;
  const entry = join(root, "installer-job-bridge.mjs");
  const bridge = `
    import { Readable } from 'node:stream';
    import { runDesktopBridge } from ${JSON.stringify(daemon)};
    import { daemonPathsFor } from ${JSON.stringify(endpoint)};
    import { readFileSync } from 'node:fs';
    const version = JSON.parse(readFileSync(${JSON.stringify(join(dirname(dirname(cli)), "package.json"))}, 'utf8')).version;
    const home = ${JSON.stringify(daemonHome)};
    process.argv[1] = ${JSON.stringify(cli)};
    await runDesktopBridge({version, resolveTarget: () => ({paths: daemonPathsFor(home), home}),
      input: Readable.from(['{"op":"agent-app-install","name":"codex","replace":true}\\n'])});
  `;
  writeFileSync(entry, bridge);
  const owner = `
    import { win32ProcessBinding, windowsCommandLine, windowsEnvironmentBlock } from ${JSON.stringify(workspace)};
    const job = win32ProcessBinding();
    const args = [${JSON.stringify(entry)}];
    const child = job.launch({ application: process.execPath, commandLine: windowsCommandLine(process.execPath, args),
      cwd: process.cwd(), environment: windowsEnvironmentBlock(process.env), log: ${JSON.stringify(log)} });
    if (!job.inJob(child.pid)) throw new Error('Bridge is outside the installer job');
    console.log(child.pid);
    process.stdin.resume();
  `;
  const startedAt = Date.now();
  const child = spawn(process.execPath, ["--input-type=module", "-e", owner], {
    env: { ...env, NODE_OPTIONS: "" }, windowsHide: true, timeout: 180_000, stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  let bridgePin: Win32ProcessPin | undefined;
  try {
    const [chunk] = await Promise.race([once(child.stdout!, "data"), exited.then(([code]) => { throw new Error(`Installer job owner exited early (${code})`); })]);
    const pid = Number(String(chunk).trim());
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    bridgePin = win32ProcessBinding().pinProcess(pid);
    let closed = false;
    await census.inspect("installer job closed mid-run", pid, startedAt, exited, "required", () => {
      if (closed) return;
      closed = true;
      child.stdin!.end(); // The owner exits, closing the only job handle.
    }, () => bridgePin?.exited() === true);
    assert.equal(closed, true, "OpenConsole was live before the job handle closed");
    assert.equal((await exited)[0], 0);
    assert.ok(bridgePin.exited(), "Closing the job terminated the bridge");
    const output = readFileSync(log, "utf8");
    assert.match(output, /Starting OpenAI’s installer/);
    assert.doesNotMatch(output, /"event":"result"/, "the job closed before the bridge completed naturally");
    assert.ok(!existsSync(join(env.COTAL_HOME!, "codex-replacement.json")), "the job closed before approval was journaled");
    assert.doesNotMatch(output, /Replacing the older Codex installation/, "the job closed before approval");
    assert.equal(readFileSync(join(bin, "codex.exe"), "utf8"), "old Codex fixture");
  } finally {
    bridgePin?.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

/** A selected Codex at boot must not become an ordinary pinned Path executable on refresh. */
async function verifyManagerBootPin(path: string, executable: string) {
  registry.register({ kind: "connector", name: "codex", requires: ["codex"], buildLaunch: () => ({ command: "codex", args: [] }) } as Connector);
  const previous = process.env.PATH;
  process.env.PATH = path;
  const saved = readFileSync(record);
  try {
    const inventory = new ConnectorInventory(
      { execution: "runtime", installedExtensions: false, expectedConnectorGeneration: "" },
      { seatLaunch: { classSpawnEnabled: () => true }, harnessResolution: { forgetCatalog: () => {} } } as unknown as ConstructorParameters<typeof ConnectorInventory>[1],
      () => undefined,
    );
    const selected = () => inventory.connectorStatuses.find(row => row.agent === "codex")?.binaries.codex;
    await inventory.inspectConnectorsAtBoot();
    assert.equal(selected(), executable);
    rmSync(record);
    await inventory.refreshConnectors("codex");
    assert.match(selected() ?? "", /\\npm\\codex\.cmd$/i, "boot selection did not pin the standalone path after the record was removed");
    writeFileSync(record, saved);
    await inventory.refreshConnectors("codex");
    assert.equal(selected(), executable, "a restored verified selection supersedes the Path pin");
    console.log("[Codex smoke] Manager inventory boot and refresh preserve the Codex pin rule");
  } finally {
    writeFileSync(record, saved);
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
}

async function verifyReplacementRefusals(census: Awaited<ReturnType<typeof watchCodexProcesses>>) {
  const fault = `data:text/javascript,${encodeURIComponent(`
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = child.spawn;
    child.spawn = (file, args, opts) => {
      if (args.some(arg => arg.includes("GetEnvironmentVariable('Path','Machine')"))) throw new Error('Unexpected account PATH read');
      return spawn(file, args, opts);
    };
    syncBuiltinESMExports();
  `)}`;
  rmSync(record);
  assert.ok(!existsSync(journal), "successful verification consumes the consent journal");
  const alreadyLinked = (await request(census, "managed junction without consent journal", { replace: true, skipInstaller: true, fault })).at(-1);
  assert.equal(alreadyLinked?.error?.native?.detail?.recovery, "check-again");
  assert.ok(!existsSync(record), "the existing junction cannot create a selection without consent");
  rmSync(bin);
  const missing = (await request(census, "missing location", { replace: true, skipInstaller: true, fault })).at(-1);
  assert.equal(missing?.error?.native?.detail?.recovery, "check-again");
  const other = join(root, "unrelated");
  mkdirSync(other);
  writeFileSync(join(other, "codex.exe"), "not the standalone release");
  symlinkSync(other, bin, "junction");
  const unrelated = (await request(census, "unrelated junction", { replace: true, skipInstaller: true, fault })).at(-1);
  assert.equal(unrelated?.error?.native?.detail?.recovery, "check-again");
  assert.equal(readFileSync(join(bin, "codex.exe"), "utf8"), "not the standalone release");
  assert.ok(!existsSync(record));
}

/** Run the Manager's resolver in a separate process launched by the Windows Manager custodian. */
async function verifyHostedManagerSelection(path: string, executable: string) {
  const home = homeCotalDir();
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;
  const nonce = randomBytes(16).toString("hex");
  const space = "codex-selection-smoke";
  const host = windowsManagerHost;
  const ticket: ManagerTicket = { v: 1, nonce, version };
  const where = host.location(home, space, daemonPaths(env, home), ticket);
  mkSecretDir(join(home, "daemon"));
  mkSecretDir(dirname(where.file));
  const entry = join(dirname(cli), `codex-selection-${nonce}.js`);
  const receipt = join(root, "manager-codex-selection.json");
  const resolver = new URL("../../implementations/manager/dist/harness-resolution.js", import.meta.url).href;
  writeFileSync(entry, `
    import { writeFileSync, renameSync } from 'node:fs';
    import { homeCotalDir, resolveOnPath } from '@cotal-ai/workspace';
    import { resolveHarness } from ${JSON.stringify(resolver)};
    const receipt = ${JSON.stringify(receipt)};
    const lookup = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('COTAL_'))), PATH: ${JSON.stringify(path)} };
    writeFileSync(receipt + '.tmp', JSON.stringify({ home: homeCotalDir(), onPath: resolveOnPath('codex', lookup), selected: resolveHarness('codex', ['codex'], undefined, lookup).binaries.codex }));
    renameSync(receipt + '.tmp', receipt);
  `, { flag: "wx" });
  try {
    const managerEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH"));
    const launch = { node: process.execPath, args: [entry, "--space", space, "--session-directory", home], root, env: managerEnv };
    ticket.native = await host.prepareLaunch(where, launch);
    writeSecretFileCreateOnly(where.file, JSON.stringify(ticket));
    await host.launch(where, launch, ticket);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && (!existsSync(receipt) && !existsSync(`${where.file}.failure`) || !await host.inactive(where, ticket))) await delay(250);
    assert.ok(await host.inactive(where, ticket), "the Manager selection probe did not exit");
    const log = `${where.file}.startup.log`;
    assert.ok(existsSync(receipt), existsSync(log) ? readFileSync(log, "utf8") : "the Manager task did not start");
    const observed = JSON.parse(readFileSync(receipt, "utf8"));
    assert.equal(observed.home, dirname(record));
    assert.match(observed.onPath, /\\npm\\codex\.cmd$/i);
    assert.equal(observed.selected, executable, "the hosted Manager reads the desktop bridge's profile record");
    console.log(`[Codex smoke] Hosted Manager read the desktop selection from ${home}`);
  } finally {
    try { if (ticket.native) await host.reap(where, ticket); }
    finally { rmSync(entry); }
  }
}

/** Use the real installed release, with a controllable console at the three interruption points. */
async function verifyInterruptedReplacements(census: Awaited<ReturnType<typeof watchCodexProcesses>>, version: string | undefined) {
  const link = readlinkSync(bin);
  for (const [fault, reason] of [
    ["version", /couldn’t verify/],
    ["stop", /couldn’t confirm that OpenAI’s installer stopped/],
    ["question", /asked a question it could not approve/],
  ] as const) {
    rmSync(record);
    rmSync(bin);
    mkdirSync(bin);
    writeFileSync(join(bin, "codex.exe"), "old Codex fixture");
    writeFileSync(join(bin, "rg.exe"), "old ripgrep fixture");
    const interrupted = (await request(census, `interrupted after swap: ${fault}`, { replace: true, fault: interruptionPreload(fault, link) })).at(-1);
    assert.equal(interrupted?.error?.native?.code, "CODEX_REPLACE_FAILED");
    if (fault === "question") assert.equal(interrupted?.error?.native?.detail?.recovery, "check-again");
    assert.match(interrupted?.error?.message ?? "", reason);
    assert.ok(lstatSync(bin).isSymbolicLink(), "the interruption happened after the swap");
    assert.ok(!existsSync(record), "a failed update did not publish the record");
    const approval = JSON.parse(readFileSync(journal, "utf8"));
    assert.equal(approval.folder, bin);
    assert.ok(Number.isFinite(Date.parse(approval.time)));
    assert.match(approval.runId, /^[0-9a-f-]{36}$/);
    assert.equal(approval.root, realpathSync.native(join(env.CODEX_HOME!, "packages", "standalone")));
    const codexHome = env.CODEX_HOME;
    let retry;
    try {
      env.CODEX_HOME = join(root, "different-codex-home");
      const reopened = (await request(census, `inventory after interruption: ${fault}`, { inventory: true })).at(-1)?.result?.apps;
      assert.equal(reopened?.find(app => app.name === "codex")?.pendingCodexUpdate, bin);
      retry = await request(census, `finish without reinstalling: ${fault}`, {
        replace: true, resume: true, ...(fault === "version" ? { fault: delayedVersionPreload() } : {}),
      });
    } finally { env.CODEX_HOME = codexHome; }
    assert.equal(retry.at(-1)?.ok, true, JSON.stringify(retry.at(-1)));
    assert.equal(retry.at(-1)?.result?.app?.version, version);
    assert.equal(JSON.parse(readFileSync(record, "utf8")).executable, join(bin, "codex.exe"));
    assert.ok(!existsSync(journal), "the successful retry consumed the journal");
    assert.equal(readlinkSync(bin), link);
  }
}

function delayedVersionPreload(): string {
  return `data:text/javascript,${encodeURIComponent(`
  import child from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  const spawn = child.spawn;
  const delayed = ${JSON.stringify(`
    setTimeout(() => {
      const { status } = require('node:child_process').spawnSync(process.argv[1], ['--version'], { stdio: 'inherit', windowsHide: true });
      process.exitCode = status ?? 1;
    }, 11_000);
  `)};
  child.spawn = (file, args, opts) => file.toLowerCase().endsWith('codex.exe') && args[0] === '--version'
    ? spawn(process.execPath, ['-e', delayed, file], opts) : spawn(file, args, opts);
  syncBuiltinESMExports();
  `)}`;
}

function interruptionPreload(fault: string, link: string, approvalJournal = journal, failure = "Fixture stopped after verifying the approval journal and before swapping."): string {
  // Keep the bridge, prompt parser, timeout and record writer real. Control only its child processes.
  return `data:text/javascript,${encodeURIComponent(`
    import child from 'node:child_process';
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    import { readFileSync, rmSync, symlinkSync } from 'node:fs';
    const dir = ${JSON.stringify(bin)};
    const fault = ${JSON.stringify(fault)};
    const pty = createRequire(${JSON.stringify(cli)})('@lydell/node-pty');
    let data, exit;
    pty.spawn = () => ({
      pid: 123,
      _agent: { inSocket: { destroy() {} }, _conoutSocketWorker: { dispose() {} } },
      kill() {},
      onData(callback) { data = callback; },
      onExit(callback) {
        exit = (exitCode = 0) => callback({ exitCode });
        setImmediate(() => data('==> We found an older Codex install at ' + dir + '\\r\\nReplace it with the current Codex setup now? [y/N]: '));
        return { dispose() {} };
      },
      write(answer) {
        if (answer !== 'y\\r') throw new Error('Unexpected console answer');
        const approval = JSON.parse(readFileSync(${JSON.stringify(approvalJournal)}, 'utf8'));
        if (approval.folder !== dir || !approval.runId) throw new Error('Approval was sent before journaling');
        if (fault === 'before-swap') {
          setImmediate(() => {
            data('y\\r\\n' + ${JSON.stringify(failure)} + '\\r\\n');
            exit(1);
          });
          return;
        }
        rmSync(dir, { recursive: true });
        symlinkSync(${JSON.stringify(link)}, dir, 'junction');
        setImmediate(() => {
          if (fault === 'version') exit();
          else if (fault === 'stop') data('y\\r\\nCodex CLI 0.174.0 installed successfully.\\r\\nStart Codex now? [y/N]: ');
          else data('y\\r\\nContinue with a different Codex installation? ');
        });
      },
    });
    const execFile = child.execFile;
    child.execFile = (file, args, opts, callback) => {
      if (!file.toLowerCase().endsWith('taskkill.exe')) return execFile(file, args, opts, callback);
      setImmediate(() => { callback(null); if (fault !== 'stop') exit(); });
    };
    const spawn = child.spawn;
    child.spawn = (file, args, opts) => fault === 'version' && file.toLowerCase().endsWith('codex.exe') && args[0] === '--version'
      ? spawn(process.execPath, ['-e', 'process.exitCode = 1'], opts) : spawn(file, args, opts);
    syncBuiltinESMExports();
  `)}`;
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
