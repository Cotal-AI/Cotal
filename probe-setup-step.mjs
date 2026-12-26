// The setup helper before and after the change, with the variables that the app passes on and with all of them.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const folder = join(process.cwd(), "desktop", "src-tauri", "installers"), ps = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const after = join(folder, "service-task.ps1"), before = join(folder, "service-task-before.ps1");
const keep = ["PATH", "SYSTEMROOT", "WINDIR", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "COMSPEC", "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"];
const all = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
const few = Object.fromEntries(Object.entries(all).filter(([key]) => keep.includes(key.toUpperCase())));
const plus = (...names) => ({ ...few, ...Object.fromEntries(Object.entries(all).filter(([key]) => names.includes(key.toUpperCase()))) });
const time = (script, env, args = ["-File", script, "-Action", "inspect"]) => {
  const from = Date.now(); let said = "";
  try { said = execFileSync(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], { env: { ...env, COTAL_SETUP_ROOT: process.env.LOCALAPPDATA + "\\Cotal", COTAL_SETUP_VERSION: "0.164.9" }, windowsHide: true, encoding: "utf8", timeout: 60_000 }).trim().slice(0, 60); }
  catch (error) { said = `failed ${error.code} ${String(error.stderr).trim().slice(0, 200)}`; }
  return [Date.now() - from, said];
};
const rows = (name, script, env, args, n = 4) => { const runs = Array.from({ length: n }, () => time(script, env, args)); console.log(`${name}: ${runs.map(([ms]) => ms).join(", ")} ms | ${runs[0][1]}`); };
rows("before, few variables", before, few);
rows("after, few variables", after, few);
rows("before, all variables", before, all);
rows("after, all variables", after, all);
for (const names of [["PROGRAMFILES"], ["PROGRAMDATA", "ALLUSERSPROFILE"], ["PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432"], ["COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432"], ["SYSTEMDRIVE"], ["USERNAME", "USERDOMAIN", "COMPUTERNAME"], ["HOMEDRIVE", "HOMEPATH"]])
  rows(`before, few and ${names.join(" ")}`, before, plus(...names), undefined, 2);
const what = "$t=[Diagnostics.Stopwatch]::StartNew(); $env:PSModulePath; $null=Join-Path a b; \"first command after $($t.ElapsedMilliseconds) ms\"";
for (const [name, env] of [["few", few], ["all", all]]) console.log(`${name}: ${execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", what], { env, windowsHide: true, encoding: "utf8", timeout: 90_000 }).trim().replace(/\s+/g, " ")}`);
