// Trial, not for merge: how long one look at Cotal's scheduled task takes, as it is and through the Task Scheduler's own interface.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const source = readFileSync("bin/daemon/install-win32.ts", "utf8");
const block = source.slice(source.indexOf("const READ_TASK = [") + "const READ_TASK = ".length, source.indexOf('].join("\\n");', source.indexOf("const READ_TASK = [")) + 1);
const { windowsPowerShellModules } = await import("./bin/daemon/windows-powershell-modules.ts");
const old = new Function("windowsPowerShellModules", `return ${block}`)(windowsPowerShellModules).join("\n");
const fresh = [
  windowsPowerShellModules("Utility"),
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$scheduler = New-Object -ComObject 'Schedule.Service'",
  "$scheduler.Connect()",
  "try { $task = $scheduler.GetFolder('\\').GetTask($env:COTAL_DAEMON_TASK) } catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; if ($e.HResult -eq -2147024894) { '{\"present\":false}'; exit 0 }; throw }",
  "if ($task.Name -cne $env:COTAL_DAEMON_TASK) { '{\"present\":false}'; exit 0 }",
  "$d = $task.Definition; $principal = $d.Principal; $sid = [string]$principal.UserId",
  "if ($sid -notmatch '^S-1-') { $sid = ([System.Security.Principal.NTAccount]::new($sid)).Translate([System.Security.Principal.SecurityIdentifier]).Value }",
  "$enabled = $null; $instances = $null; $engines = $null",
  "if ($env:COTAL_DAEMON_TASK_INSTANCES -eq '1') { $enabled = [bool]$task.Enabled; $engines = @(foreach ($run in $task.GetInstances(0)) { [int]$run.EnginePID }); $instances = [int]$engines.Count }",
  "$action = $d.Actions.Item(1)",
  "$state = @('Unknown','Disabled','Queued','Ready','Running')[[int]$task.State]",
  "ConvertTo-Json -Compress -InputObject @{ enabled = $enabled; instances = $instances; engines = $engines; present = $true; state = $state; actions = [int]$d.Actions.Count; execute = [string]$action.Path; arguments = [string]$action.Arguments; workingDirectory = [string]$action.WorkingDirectory; userId = $sid; logonType = [int]$principal.LogonType; runLevel = [int]$principal.RunLevel }",
].join("\n");
const exe = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
const read = (script, name, instances) => { const from = Date.now(); const r = spawnSync(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true, env: { ...process.env, COTAL_DAEMON_TASK: name, COTAL_DAEMON_TASK_INSTANCES: instances ? "1" : "0" } }); return { ms: Date.now() - from, status: r.status, out: r.stdout.trim(), err: r.stderr.trim().slice(0, 300) }; };
const name = "CotalProbeTask";
const xml = `$a = New-ScheduledTaskAction -Execute 'C:\\Windows\\System32\\cmd.exe' -Argument '/c exit 0' -WorkingDirectory 'C:\\Windows'; $t = New-ScheduledTaskTrigger -Once -At (Get-Date).AddDays(3); Register-ScheduledTask -TaskName '${name}' -Action $a -Trigger $t | Out-Null; (Get-ScheduledTask).Count`;
console.log("tasks on this computer:", spawnSync(exe, ["-NoProfile", "-Command", xml], { encoding: "utf8" }).stdout.trim());
const sort = text => { try { return JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).sort())); } catch { return text; } };
let bad = 0;
for (const [task, instances] of [[name, false], [name, true], ["CotalNoSuchTask", false], [name.toLowerCase(), false]]) {
  const a = [], b = []; let x, y;
  for (let i = 0; i < 5; i++) { x = read(old, task, instances); a.push(x.ms); y = read(fresh, task, instances); b.push(y.ms); }
  const same = x.status === y.status && sort(x.out) === sort(y.out); if (!same) bad++;
  console.log(`${same ? "ok  " : "BAD "} ${task} instances=${instances}: as it is ${a.join(" ")} ms; directly ${b.join(" ")} ms`);
  console.log(`     ${sort(x.out)}\n     ${sort(y.out)} ${y.err}`);
}
const who = Date.now(); spawnSync(`${process.env.SystemRoot}\\System32\\whoami.exe`, ["/user", "/fo", "csv", "/nh"]); console.log(`whoami ${Date.now() - who} ms`);
const none = []; for (let i = 0; i < 5; i++) none.push(read("exit 0", name).ms); console.log(`an empty PowerShell ${none.join(" ")} ms`);
process.exit(bad ? 1 : 0);
