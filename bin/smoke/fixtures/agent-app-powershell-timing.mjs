// Diagnostic only. Runs fixed read-only commands in a disposable profile.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

if (process.platform !== "win32" || !process.env.SystemRoot) throw new Error("Requires a disposable Windows lab");
const root = mkdtempSync(join(tmpdir(), "cotal-powershell-timing-"));
const dt = (start) => Math.round(performance.now() - start);
const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const native = join(root, "native");
const home = join(root, "profile");
const local = join(home, "AppData", "Local");
const roaming = join(home, "AppData", "Roaming");
for (const path of [native, local, roaming]) mkdirSync(path, { recursive: true });
writeFileSync(join(root, "account-path"), native);
const env = { SystemRoot: process.env.SystemRoot, windir: process.env.SystemRoot, ComSpec: join(process.env.SystemRoot, "System32", "cmd.exe"),
  PATHEXT: ".COM;.EXE;.BAT;.CMD", PATH: native, HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: roaming,
  COTAL_HOME: join(home, ".cotal"), COTAL_WINDOWS_AGENT_APP_SMOKE: root, TEMP: root, TMP: root, DO_NOT_TRACK: "1", COTAL_ALLOW_CHECKOUT_SEED: "1" };
const flags = ["-NoLogo", "-NoProfile", "-NonInteractive"];
const script = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $ErrorActionPreference = 'Stop'; $p = @([Environment]::GetEnvironmentVariable('Path','Machine'), [Environment]::GetEnvironmentVariable('Path','User')) | Where-Object { $_ }; [Console]::Write([Environment]::ExpandEnvironmentVariables(($p -join ';')))";
const args = [...flags, "-Command", script];
const tiny = "[Console]::Write('fixture')";
const encode = value => [...flags, "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(value, "utf16le").toString("base64")];
const fixtureRead = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); [Console]::Write([IO.File]::ReadAllText((Join-Path $env:COTAL_WINDOWS_AGENT_APP_SMOKE 'account-path')))";
const fixtureReadDotNet = fixtureRead.replace("(Join-Path $env:COTAL_WINDOWS_AGENT_APP_SMOKE 'account-path')", "[IO.Path]::Combine($env:COTAL_WINDOWS_AGENT_APP_SMOKE, 'account-path')");
const options = { env, windowsHide: true, detached: false, stdio: ["ignore", "pipe", "pipe"] };

async function measure(label, file, argv, opts, closeInput = false) {
  const start = performance.now();
  const child = spawn(file, argv, opts);
  const times = {};
  let stderr = "", stderrBytes = 0;
  child.once("spawn", () => { times.spawn = dt(start); });
  child.once("exit", () => { times.exit = dt(start); });
  child.stdout?.resume();
  child.stderr?.on("data", chunk => { stderrBytes += chunk.length; if (stderr.length < 4096) stderr += chunk.toString().slice(0, 4096 - stderr.length); });
  if (closeInput) child.stdin?.end();
  const timer = setTimeout(() => { times.timedOut = true; child.kill(); }, 22_000);
  try {
    const [code, signal] = await once(child, "close");
    console.log(JSON.stringify({ label, ...times, close: dt(start), code, signal, stderrBytes,
      fixtureGuard: stderr.includes("Expected a private Windows agent-app fixture") }));
  } catch (error) {
    console.log(JSON.stringify({ label, ...times, close: dt(start), error: error.code ?? "spawn-error" }));
  } finally { clearTimeout(timer); }
}

try {
  for (let n = 1; n <= 3; n++) {
    const start = performance.now();
    const sync = spawnSync(powershell, args, { ...options, timeout: 22_000 });
    console.log(JSON.stringify({ label: `real-read-sync-${n}`, close: dt(start), code: sync.status }));
    await measure(`real-read-async-${n}`, powershell, args, options);
  }
  await measure("cmd-control", env.ComSpec, ["/d", "/c", "exit 0"], options);
  await measure("bare-powershell", powershell, [...flags, "-Command", "exit 0"], options);
  await measure("encoded-async", powershell, encode(tiny), options);
  await measure("stdin-open", powershell, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
  await measure("stdin-ended", powershell, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }, true);
  await measure("no-windows-hide", powershell, args, { ...options, windowsHide: false });
  await measure("detached", powershell, args, { ...options, detached: true });
  await measure("private-cwd", powershell, args, { ...options, cwd: root });
  await measure("inherited-env", powershell, args, { ...options, env: process.env });
  await measure("ignored-output", powershell, args, { ...options, stdio: "ignore" });
  for (const [label, value] of [["fixture-read-join-path", fixtureRead], ["fixture-read-dotnet", fixtureReadDotNet]]) {
    await measure(`${label}-command`, powershell, [...flags, "-Command", value], options);
    await measure(`${label}-encoded`, powershell, encode(value), options);
  }
  const preload = new URL("./daemon-agent-apps-windows.preload.mjs", import.meta.url).href;
  const inertFile = join(root, "empty.mjs");
  writeFileSync(inertFile, "");
  const inert = pathToFileURL(inertFile).href;
  const childOptions = { ...options, cwd: root };
  const inline = (argv, verify = false) => `const {spawn}=require('node:child_process'); const c=spawn(${JSON.stringify(powershell)},${JSON.stringify(argv)},${JSON.stringify(options)}); let out=''; c.stdout.setEncoding('utf8').on('data',chunk=>{if(${verify})out+=chunk;}); c.stderr.resume(); c.once('close',code=>process.exitCode=code===0&&(!${verify}||out===${JSON.stringify(native)})?0:1);`;
  await measure("node-child-no-preload", process.execPath, ["-e", inline(args)], childOptions);
  await measure("node-child-inert-preload", process.execPath, [`--import=${inert}`, "-e", inline(args)], childOptions);
  await measure("node-child-exact-fixture-script-no-preload", process.execPath, ["-e", inline(encode(fixtureRead), true)], childOptions);
  await measure("node-child-fixture-preload-no-spawn", process.execPath, [`--import=${preload}`, "-e", ""], childOptions);
  await measure("node-child-with-fixture-preload", process.execPath, [`--import=${preload}`, "-e", inline(args, true)], childOptions);
  const calls = join(root, "calls");
  const lifetimes = join(root, "lifetimes");
  console.log(JSON.stringify({ label: "fixture-proof", envPassed: childOptions.env.COTAL_WINDOWS_AGENT_APP_SMOKE === root,
    patchedReadRan: existsSync(calls) && readFileSync(calls, "utf8") === "read-path\n",
    patchedChildExited: existsSync(lifetimes) && /^\d+ read-path close=0$/m.test(readFileSync(lifetimes, "utf8")) }));
  const noFixtureEnv = { ...env };
  delete noFixtureEnv.COTAL_WINDOWS_AGENT_APP_SMOKE;
  await measure("node-child-fixture-preload-missing-env", process.execPath, [`--import=${preload}`, "-e", inline(args)], { ...childOptions, env: noFixtureEnv });
  const commandProbe = [...flags, "-Command", "$ErrorActionPreference = 'Stop'; Get-Command Invoke-RestMethod | Out-Null"];
  const cache = join(root, "ModuleAnalysisCache");
  await measure("utility-command-private-env", powershell, commandProbe, options);
  await measure("utility-command-normal-env", powershell, commandProbe, { ...options, env: process.env });
  await measure("utility-command-private-cache-first", powershell, commandProbe, { ...options, env: { ...env, PSModuleAnalysisCachePath: cache } });
  await measure("utility-command-private-cache-repeat", powershell, commandProbe, { ...options, env: { ...env, PSModuleAnalysisCachePath: cache } });
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
