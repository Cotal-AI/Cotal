import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const fixture = process.env.COTAL_WINDOWS_AGENT_APP_SMOKE;
if (process.platform !== "win32" || !fixture) throw new Error("Expected a private Windows agent-app fixture");
const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe").toLowerCase();
const spawn = childProcess.spawn;
const encode = script => Buffer.from(script, "utf16le").toString("base64");
childProcess.spawn = (file, args, options) => {
  if (file.toLowerCase() !== powershell) return spawn(file, args, options);
  const command = args.at(-2) === "-Command" ? args.at(-1) : undefined;
  const encoded = args.at(-2) === "-EncodedCommand" ? Buffer.from(args.at(-1), "base64").toString("utf16le") : undefined;
  let step, script;
  // Keep the fake commands on .NET APIs. The stripped fixture environment has no prebuilt
  // PowerShell module cache, so Join-Path or Write-Output adds module discovery to every launch.
  if (command?.includes("GetEnvironmentVariable('Path','Machine')") && command.includes("GetEnvironmentVariable('Path','User')")) {
    step = "read-path";
    script = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); [Console]::Write([IO.File]::ReadAllText([IO.Path]::Combine($env:COTAL_WINDOWS_AGENT_APP_SMOKE, 'account-path')))";
  } else if (command === "try { irm 'https://claude.ai/install.ps1' | iex } catch { exit 1 }") {
    step = "install-claude";
    script = "& ([IO.Path]::Combine($env:COTAL_WINDOWS_AGENT_APP_SMOKE, 'install-claude.ps1')); exit $LASTEXITCODE";
  } else if (encoded?.includes("Registry]::CurrentUser.CreateSubKey('Environment')")) {
    step = "append-path";
    script = "$file = [IO.Path]::Combine($env:COTAL_WINDOWS_AGENT_APP_SMOKE, 'account-path'); [IO.File]::AppendAllText($file, ';' + $env:COTAL_ADD_PATH)";
  } else {
    // An unexpected asynchronous PowerShell script must not reach the registry or the network.
    throw new Error("Unexpected PowerShell call in agent-app bridge fixture");
  }
  appendFileSync(join(fixture, "calls"), `${step}\n`);
  const child = spawn(file, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encode(script)], options);
  const mark = event => appendFileSync(join(fixture, "lifetimes"), `${Date.now()} ${step} ${event}\n`);
  child.once("spawn", () => mark("spawn"));
  child.once("error", () => mark("error"));
  child.once("exit", (code, signal) => mark(`exit=${code ?? signal ?? "unknown"}`));
  child.once("close", (code, signal) => mark(`close=${code ?? signal ?? "unknown"}`));
  return child;
};
syncBuiltinESMExports();
