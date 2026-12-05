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
[Console]::WriteLine('COTAL_PROOF_SCRIPT_ENTRY')
[Console]::Error.WriteLine('COTAL_PROOF_SCRIPT_ENTRY')
$ErrorActionPreference='Stop'
function Trace($phase,$data=$null) {
  if ($env:COTAL_TASK_TRACE) {
    $row=@{at=[DateTime]::UtcNow.ToString('o');phase=$phase;role=$env:COTAL_TASK_ROLE;callerPid=$env:COTAL_TASK_CALLER;pid=$PID;data=$data}
    [IO.File]::AppendAllText($env:COTAL_TASK_TRACE,($row|ConvertTo-Json -Compress)+[Environment]::NewLine)
  }
}
Trace 'script-entry'
Trace 'identity' @{session=[Diagnostics.Process]::GetCurrentProcess().SessionId;sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value}
$s=New-Object -ComObject Schedule.Service
Trace 'com-created'
$s.Connect()
Trace 'connected'
$folder=$s.GetFolder('\\')
Trace 'root-folder'
$all=$folder.GetTasks(1)
Trace 'enumerated'
$tasks=@($all | Where-Object {$_.Name -ceq $env:COTAL_TASK_NAME})
Trace 'filtered' @{present=($tasks.Count -ne 0);count=$tasks.Count}
if($tasks.Count -eq 0){Trace 'before-result';'null';exit 0}
if($tasks.Count -ne 1){throw 'Ambiguous Manager task'}
$t=$tasks[0];$d=$t.Definition
Trace 'definition-read'
$sid=[string]$d.Principal.UserId
if($sid -notmatch '^S-1-'){$sid=([Security.Principal.NTAccount]::new($sid)).Translate([Security.Principal.SecurityIdentifier]).Value}
if($d.Actions.Count -ne 1 -or $d.Triggers.Count -ne 0 -or $sid -cne $env:COTAL_TASK_SID -or $d.Principal.LogonType -ne 3 -or $d.Principal.RunLevel -ne 0 -or $d.Settings.RestartCount -ne 0 -or $d.Settings.MultipleInstances -ne 2 -or $d.Settings.ExecutionTimeLimit -ne 'PT0S' -or -not $d.Settings.AllowDemandStart){throw 'Manager task definition changed'}
$a=$d.Actions.Item(1)
if($a.Type -ne 0 -or [string]$a.Path -cne $env:COTAL_TASK_NODE -or [string]$a.Arguments -cne $env:COTAL_TASK_ARGS -or [string]$a.WorkingDirectory -cne $env:COTAL_TASK_CWD){throw 'Manager task action changed'}
Trace 'definition-checked'
$instances=@($t.GetInstances(0) | ForEach-Object {
  $id=[int]$_.EnginePID
  $process=if($id -gt 0){Get-Process -Id $id -ErrorAction SilentlyContinue}
  $session=0
  if($process){$session=[int]$process.SessionId}
  @{pid=$id;invocation=([guid]$_.InstanceGuid).ToString('N');session=$session}
})
Trace 'instances-checked' $instances.Count
switch($env:COTAL_TASK_OP){
  'start' { if(!$t.Enabled -or $instances.Count -ne 0){throw 'Manager task is disabled or already running'} }
  'delete' { if($instances.Count -ne 0 -or $t.State -notin @(1,3)){throw 'Manager task still has custody'}; $folder.DeleteTask($t.Name,0) }
}
Trace 'before-result'
ConvertTo-Json -Compress -InputObject $instances
`;
  const helperEnv = { ...process.env, COTAL_TASK_NAME: task.name, COTAL_TASK_SID: windowsUserSid(), COTAL_TASK_NODE: task.argv[0],
    COTAL_TASK_ARGS: task.argv.slice(1).map(windowsArgument).join(" "), COTAL_TASK_CWD: task.cwd, COTAL_TASK_OP: operation,
    COTAL_TASK_TRACE: traceFile, COTAL_TASK_ROLE: role, COTAL_TASK_CALLER: String(process.pid) };
  const runProbe = (source: string, label: string, closeInput: boolean) => {
    const started = Date.now();
    trace("parent-before-exec", { label, closeInput, envKeys: Object.keys(helperEnv).sort() });
    const pending = exec(system32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")], {
    windowsHide: true, timeout: 20_000, maxBuffer: 16_384,
      env: helperEnv,
    });
    const child = pending.child;
    child.once("spawn", () => trace("child-spawn", { label, pid: child.pid, elapsedMs: Date.now() - started }));
    child.stdout?.on("data", (bytes: Buffer) => trace("child-stdout", { label, elapsedMs: Date.now() - started, bytes: bytes.length, marker: bytes.toString().includes("COTAL_PROOF_SCRIPT_ENTRY") }));
    child.stderr?.on("data", (bytes: Buffer) => trace("child-stderr", { label, elapsedMs: Date.now() - started, bytes: bytes.length, marker: bytes.toString().includes("COTAL_PROOF_SCRIPT_ENTRY") }));
    if (closeInput) child.stdin?.end();
    return pending.then(result => { trace("parent-exit", { label, ok: true, elapsedMs: Date.now() - started }); return result; }, error => {
      trace("parent-exit", { label, ok: false, elapsedMs: Date.now() - started, code: error.code, signal: error.signal, killed: error.killed }); throw error;
    });
  };
  const trivial = "[Console]::WriteLine('COTAL_PROOF_SCRIPT_ENTRY'); [Console]::Error.WriteLine('COTAL_PROOF_SCRIPT_ENTRY')";
  const measure = async (source: string, label: string, closeInput: boolean) => {
    try { await runProbe(source, label, closeInput); } catch { /* Measurement only. */ }
  };
  if (traceFile && operation === "inspect") await measure(trivial, "trivial", false);
  let stdout: string;
  try { stdout = await runManagerTaskHelper(operation, () => runProbe(script, "task", false)); }
  catch (error) {
    if (traceFile && operation === "inspect") {
      await measure(trivial, "trivial-closed-input", true);
      // The last read may outlast the daemon's request deadline; its separate trace survives.
      await measure(script, "task-closed-input", true);
    }
    throw error;
  }
  stdout = stdout.replace(/^COTAL_PROOF_SCRIPT_ENTRY\r?\n/, "");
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
