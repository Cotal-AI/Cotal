import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { windowsUserSid } from "@cotal-ai/seat";
import { system32, windowsArgument } from "./install-win32.js";

const exec = promisify(execFile);

/** Report the helper's actual failure rather than execFile's command-line prefix. */
export async function runManagerTaskHelper(operation: string, run: () => Promise<{ stdout: string }>): Promise<string> {
  try { return (await run()).stdout; }
  catch (error) {
    const failure = error as { code?: string | number; signal?: string; stderr?: string; killed?: boolean };
    const status = failure.code !== undefined ? `exit ${failure.code}` : failure.signal ? `signal ${failure.signal}` : "unknown exit status";
    const detail = failure.stderr?.trim() || (failure.killed ? "The helper did not finish." : "The helper reported no error output.");
    throw new Error(`Windows Manager task ${operation} failed (${status}): ${detail}`);
  }
}

export type ManagerTask = { name: string; argv: string[]; cwd: string };
type Instance = { pid: number; invocation: string; session: number };

/** Check the task definition before any action, including deletion of an inactive task. */
export async function managerTask(task: ManagerTask, operation: "inspect" | "start" | "delete"): Promise<Instance[] | undefined> {
  // Verification-only instrumentation. The disposable proof creates the marker directory.
  const traceDir = join(process.env.LOCALAPPDATA ?? "", "CotalSetup", "manager-task-timing");
  const traceFile = existsSync(traceDir) ? join(traceDir, `${process.pid}-${randomUUID()}.ndjson`) : "";
  const role = process.argv.some(arg => arg.includes("manager-custodian-start-win32")) ? "custodian"
    : process.execArgv.includes("--input-type=module") ? "runner-shell" : "background-service";
  const trace = (phase: string, data: Record<string, unknown> = {}) => {
    if (traceFile) appendFileSync(traceFile, JSON.stringify({ at: new Date().toISOString(), phase, role, callerPid: process.pid, operation, ...data }) + "\n");
  };
  const script = `
$ErrorActionPreference='Stop'
$s=New-Object -ComObject Schedule.Service
$s.Connect()
$folder=$s.GetFolder('\\')
$tasks=@($folder.GetTasks(1) | Where-Object {$_.Name -ceq $env:COTAL_TASK_NAME})
if($tasks.Count -eq 0){'null';exit 0}
if($tasks.Count -ne 1){throw 'Ambiguous Manager task'}
$t=$tasks[0];$d=$t.Definition
$sid=[string]$d.Principal.UserId
if($sid -notmatch '^S-1-'){$sid=([Security.Principal.NTAccount]::new($sid)).Translate([Security.Principal.SecurityIdentifier]).Value}
if($d.Actions.Count -ne 1 -or $d.Triggers.Count -ne 0 -or $sid -cne $env:COTAL_TASK_SID -or $d.Principal.LogonType -ne 3 -or $d.Principal.RunLevel -ne 0 -or $d.Settings.RestartCount -ne 0 -or $d.Settings.MultipleInstances -ne 2 -or $d.Settings.ExecutionTimeLimit -ne 'PT0S' -or -not $d.Settings.AllowDemandStart){throw 'Manager task definition changed'}
$a=$d.Actions.Item(1)
if($a.Type -ne 0 -or [string]$a.Path -cne $env:COTAL_TASK_NODE -or [string]$a.Arguments -cne $env:COTAL_TASK_ARGS -or [string]$a.WorkingDirectory -cne $env:COTAL_TASK_CWD){throw 'Manager task action changed'}
$instances=@($t.GetInstances(0) | ForEach-Object {
  $id=[int]$_.EnginePID
  $process=if($id -gt 0){Get-Process -Id $id -ErrorAction SilentlyContinue}
  $session=0
  if($process){$session=[int]$process.SessionId}
  @{pid=$id;invocation=([guid]$_.InstanceGuid).ToString('N');session=$session}
})
switch($env:COTAL_TASK_OP){
  'start' { if(!$t.Enabled -or $instances.Count -ne 0){throw 'Manager task is disabled or already running'} }
  'delete' { if($instances.Count -ne 0 -or $t.State -notin @(1,3)){throw 'Manager task still has custody'}; $folder.DeleteTask($t.Name,0) }
}
ConvertTo-Json -Compress -InputObject $instances
`;
  const helperEnv = { ...process.env, COTAL_TASK_NAME: task.name, COTAL_TASK_SID: windowsUserSid(), COTAL_TASK_NODE: task.argv[0],
    COTAL_TASK_ARGS: task.argv.slice(1).map(windowsArgument).join(" "), COTAL_TASK_CWD: task.cwd, COTAL_TASK_OP: operation,
    COTAL_TASK_TRACE: traceFile, COTAL_TASK_ROLE: role, COTAL_TASK_CALLER: String(process.pid) };
  const runProbe = (source: string, label: string, probeEnv = helperEnv) => {
    const started = Date.now();
    trace("parent-before-exec", { label, envKeys: Object.keys(probeEnv).sort() });
    const pending = exec(system32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")], {
      windowsHide: true, timeout: 20_000, maxBuffer: 16_384,
      env: probeEnv,
    });
    const child = pending.child;
    child.once("spawn", () => trace("child-spawn", { label, pid: child.pid, elapsedMs: Date.now() - started }));
    child.stdout?.on("data", (bytes: Buffer) => trace("child-stdout", { label, elapsedMs: Date.now() - started, bytes: bytes.length, ...(label === "profile" ? { observation: bytes.toString() } : {}) }));
    child.stderr?.on("data", (bytes: Buffer) => trace("child-stderr", { label, elapsedMs: Date.now() - started, bytes: bytes.length, phases: bytes.toString().match(/COTAL_PROOF_[A-Z_]+/g) ?? [] }));
    return pending.then(result => { trace("parent-exit", { label, ok: true, elapsedMs: Date.now() - started }); return result; }, error => {
      trace("parent-exit", { label, ok: false, elapsedMs: Date.now() - started, code: error.code, signal: error.signal, killed: error.killed }); throw error;
    });
  };
  const measure = async (source: string, label: string, probeEnv = helperEnv) => {
    try { await runProbe(source, label, probeEnv); } catch { /* Measurement only. */ }
  };
  const direct = `
$ErrorActionPreference='Stop'
[Console]::Error.WriteLine('COTAL_PROOF_BEFORE_TYPE')
$type=[Type]::GetTypeFromProgID('Schedule.Service')
[Console]::Error.WriteLine('COTAL_PROOF_BEFORE_ACTIVATE')
$s=[Activator]::CreateInstance($type)
[Console]::Error.WriteLine('COTAL_PROOF_AFTER_ACTIVATE')
$s.Connect()
[Console]::Error.WriteLine('COTAL_PROOF_CONNECTED')
`;
  const profile = `
$id=[Security.Principal.WindowsIdentity]::GetCurrent()
[Console]::WriteLine('user='+$id.Name+' session='+[Diagnostics.Process]::GetCurrentProcess().SessionId)
$whoami=[IO.Path]::Combine($env:SystemRoot,'System32','whoami.exe')
$info=& $whoami /all
foreach($line in $info){if($line -match 'Mandatory Label|INTERACTIVE|BATCH|SERVICE|NETWORK|REMOTE INTERACTIVE'){[Console]::WriteLine(($line -replace 'S-1-[0-9-]+','').Trim())}}
foreach($dir in @($env:USERPROFILE,$env:LOCALAPPDATA)){
  $exists=[IO.Directory]::Exists($dir);$writable=$false
  if($exists){$file=[IO.Path]::Combine($dir,'cotal-proof-'+[Guid]::NewGuid().ToString('N'));try{[IO.File]::WriteAllText($file,'proof');$writable=$true}catch{}finally{if([IO.File]::Exists($file)){[IO.File]::Delete($file)}}}
  [Console]::WriteLine('directory exists='+$exists+' writable='+$writable)
}
`;
  const explicit = `
$ErrorActionPreference='Stop'
$PSModuleAutoLoadingPreference='None'
[Console]::Error.WriteLine('COTAL_PROOF_BEFORE_IMPORT_UTILITY')
Import-Module ([IO.Path]::Combine($PSHOME,'Modules','Microsoft.PowerShell.Utility','Microsoft.PowerShell.Utility.psd1'))
[Console]::Error.WriteLine('COTAL_PROOF_AFTER_IMPORT_UTILITY')
Import-Module ([IO.Path]::Combine($PSHOME,'Modules','Microsoft.PowerShell.Management','Microsoft.PowerShell.Management.psd1'))
[Console]::Error.WriteLine('COTAL_PROOF_AFTER_IMPORT_MANAGEMENT')
` + script;
  let stdout: string;
  try { stdout = await runManagerTaskHelper(operation, () => runProbe(script, "task-original")); }
  catch (error) {
    if (traceFile && operation === "inspect") {
      await measure(direct, "direct-com");
      const builtinEnv = { ...helperEnv, PSModulePath: system32("WindowsPowerShell", "v1.0", "Modules"),
        PSModuleAnalysisCachePath: join(traceDir, "proof-module-cache") };
      await measure(script, "task-builtin-modules", builtinEnv);
      await measure(explicit, "task-explicit-imports", builtinEnv);
      await measure(profile, "profile");
    }
    throw error;
  }
  const rows = JSON.parse(stdout);
  if (rows === null) return;
  if (!Array.isArray(rows) || rows.some(row => !Number.isSafeInteger(row?.pid) || !Number.isSafeInteger(row.session) || !/^[a-f0-9]{32}$/.test(row?.invocation))) throw new Error("Unreadable Manager task instances");
  return rows;
}

export async function registerManagerTask(task: ManagerTask, source: string): Promise<void> {
  await runManagerTaskHelper("register", () => exec(system32("schtasks.exe"), ["/Create", "/TN", task.name, "/XML", source], { windowsHide: true, timeout: 20_000 }));
  if (!await managerTask(task, "start")) throw new Error("Manager task registration was not confirmed");
  await runManagerTaskHelper("launch", () => exec(system32("schtasks.exe"), ["/Run", "/TN", task.name], { windowsHide: true, timeout: 20_000 }));
}
