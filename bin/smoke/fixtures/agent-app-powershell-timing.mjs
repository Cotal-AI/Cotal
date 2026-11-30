// Diagnostic only. Runs fixed read-only commands in a disposable profile.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";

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
const encoded = [...flags, "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(tiny, "utf16le").toString("base64")];
const options = { env, windowsHide: true, detached: false, stdio: ["ignore", "pipe", "pipe"] };

async function measure(label, file, argv, opts, closeInput = false) {
  const start = performance.now();
  const child = spawn(file, argv, opts);
  const times = {};
  child.once("spawn", () => { times.spawn = dt(start); });
  child.once("exit", () => { times.exit = dt(start); });
  child.stdout?.resume();
  child.stderr?.resume();
  if (closeInput) child.stdin?.end();
  const timer = setTimeout(() => { times.timedOut = true; child.kill(); }, 22_000);
  try {
    const [code, signal] = await once(child, "close");
    console.log(JSON.stringify({ label, ...times, close: dt(start), code, signal }));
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
  await measure("encoded-async", powershell, encoded, options);
  await measure("stdin-open", powershell, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
  await measure("stdin-ended", powershell, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }, true);
  await measure("no-windows-hide", powershell, args, { ...options, windowsHide: false });
  await measure("detached", powershell, args, { ...options, detached: true });
  await measure("private-cwd", powershell, args, { ...options, cwd: root });
  await measure("inherited-env", powershell, args, { ...options, env: process.env });
  await measure("ignored-output", powershell, args, { ...options, stdio: "ignore" });
  const preload = new URL("./daemon-agent-apps-windows.preload.mjs", import.meta.url).href;
  const inline = `const {spawn}=require('node:child_process'); const c=spawn(${JSON.stringify(powershell)},${JSON.stringify(args)},${JSON.stringify(options)}); c.stdout.resume(); c.stderr.resume(); c.once('exit',code=>process.exitCode=code??1);`;
  await measure("node-child-no-preload", process.execPath, ["-e", inline], { ...options, cwd: root });
  await measure("node-child-with-fixture-preload", process.execPath, [`--import=${preload}`, "-e", inline], { ...options, cwd: root });
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
