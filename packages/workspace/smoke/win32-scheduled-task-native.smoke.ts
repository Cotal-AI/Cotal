/** One task of the Task Scheduler through the shipped binding, beside the answer of Windows' own scripting interface. Run only on a
 *  Windows runner. Every task here has a name of this run and is deleted at the end. */
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeWin32CreationToken, readWindowsBinding, win32ProcessBinding, windowsBindingHelper, withWindowsUpdateIdentity, type Win32ScheduledTask } from "../src/win32-process.js";

assert.equal(process.platform, "win32", "this suite requires a native Windows runner");
const system = (...path: string[]) => join(process.env.SystemRoot!, "System32", ...path);
const root = mkdtempSync(join(tmpdir(), "win32-task-")), registered: string[] = [];
let checks = 0;
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (!condition) console.error(`FAIL ${name}`, JSON.stringify(detail) ?? "");
  assert.ok(condition, name);
  checks++;
  console.log(`PASS ${name}`);
};
const schtasks = (...args: string[]) => execFileSync(system("schtasks.exe"), args, { stdio: "pipe", windowsHide: true });
const binding = win32ProcessBinding();
const sid = binding.userSid();

/** The same fields through the scripting interface, which shares no code with the binding. The name travels in the environment. */
const SCRIPT = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$scheduler = New-Object -ComObject 'Schedule.Service'; $scheduler.Connect()
$task = $scheduler.GetFolder('\\').GetTask($env:TASK_UNDER_TEST); $definition = $task.Definition; $action = $definition.Actions.Item(1); $user = [string]$definition.Principal.UserId
if ($user -notmatch '^S-1-') { $user = ([System.Security.Principal.NTAccount]::new($user)).Translate([System.Security.Principal.SecurityIdentifier]).Value }
$settings = $definition.Settings
$runs = @(foreach ($run in $task.GetInstances(0)) { @{ pid = [int]$run.EnginePID; id = [string]$run.InstanceGuid; session = [int](Get-Process -Id $run.EnginePID).SessionId } })
ConvertTo-Json -Compress -Depth 4 -InputObject @{ state = @('Unknown', 'Disabled', 'Queued', 'Ready', 'Running')[[int]$task.State]; enabled = [bool]$task.Enabled; instances = [int]$runs.Count; runs = $runs; triggers = [int]$definition.Triggers.Count; restartCount = [int]$settings.RestartCount; multipleInstances = [int]$settings.MultipleInstances; executionTimeLimit = [string]$settings.ExecutionTimeLimit; allowDemandStart = [bool]$settings.AllowDemandStart; actions = [int]$definition.Actions.Count; actionType = [int]$action.Type; execute = [string]$action.Path; arguments = [string]$action.Arguments; workingDirectory = [string]$action.WorkingDirectory; userId = $user; logonType = [int]$definition.Principal.LogonType; runLevel = [int]$definition.Principal.RunLevel }`;
const fields = (task: object): string => JSON.stringify(Object.entries(task).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, value]) => [name, Array.isArray(value) ? value.map(fields) : value]));
const windows = (name: string) => JSON.parse(execFileSync(system("WindowsPowerShell", "v1.0", "powershell.exe"),
  ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(SCRIPT, "utf16le").toString("base64")],
  { encoding: "utf8", windowsHide: true, env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:COTAL_|PSModulePath$)/i.test(key))), TASK_UNDER_TEST: name } }).trim()) as Win32ScheduledTask;

function register(what: string, action: string, actions = action, triggers = "<Triggers />", settings = "<ExecutionTimeLimit>PT5M</ExecutionTimeLimit>"): string {
  const name = `cotal-task-read-${process.pid}-${what}`, file = join(root, `${what}.xml`);
  writeFileSync(file, `\ufeff<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">${triggers}
<Principals><Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>${settings}</Settings>
<Actions Context="Author">${actions}</Actions></Task>`, "utf16le");
  schtasks("/Create", "/TN", name, "/XML", file);
  registered.push(name);
  return name;
}
const program = (command: string, args: string, folder: string) => `<Exec><Command>${command}</Command><Arguments>${args}</Arguments><WorkingDirectory>${folder}</WorkingDirectory></Exec>`;
const throws = (work: () => unknown): string => { try { work(); return ""; } catch (error) { return (error as Error).message; } };

try {
  check("T1 a name that no task has is no task", binding.scheduledTask(`cotal-task-read-${process.pid}-none`) === undefined);
  check("T2 a call without a name is refused", /naming the task/.test(throws(() => binding.scheduledTask(""))) && /naming the task/.test(throws(() => (binding.scheduledTask as () => unknown)())));

  const node = process.execPath, waiting = `-e &quot;setInterval(() =&gt; {}, 1000)&quot; &quot;a b&quot; \u00e4\u6587`;
  const name = register("program", program(node, waiting, root)), idle = binding.scheduledTask(name)!;
  check("T3 a registered program is read as it was registered", idle.state === "Ready" && idle.enabled && idle.instances === 0 && idle.runs.length === 0 && idle.actions === 1 && idle.actionType === 0 && idle.triggers === 0
    && idle.execute === node && idle.arguments === `-e "setInterval(() => {}, 1000)" "a b" \u00e4\u6587` && idle.workingDirectory === root && idle.userId === sid && idle.logonType === 3 && idle.runLevel === 0 && idle.executionTimeLimit === "PT5M" && idle.multipleInstances === 2 && idle.restartCount === 0 && idle.allowDemandStart, idle);
  check("T4 Windows' own interface answers the same", fields(idle) === fields(windows(name)), windows(name));
  check("T5 a name in another case is the same task", fields(binding.scheduledTask(name.toUpperCase())!) === fields(idle));
  for (const [what, path] of [["a folder before it", `\\${name}`], ["a folder before it, the other way", `/${name}`], ["more after a zero character", `${name}\0more`]] as const)
    check(`T5 the name of a task with ${what} is no name`, throws(() => binding.scheduledTask(path)) === "Task Scheduler: naming the task failed (HRESULT 0x80070057)", throws(() => binding.scheduledTask(path)));

  schtasks("/Run", "/TN", name);
  let running = binding.scheduledTask(name)!;
  for (const end = Date.now() + 20_000; running.instances === 0 && Date.now() < end; running = binding.scheduledTask(name)!) await new Promise((resolve) => setTimeout(resolve, 100));
  check("T6 a running one names the process of its instance", running.state === "Running" && running.instances === 1 && running.runs.length === 1 && binding.creationToken(running.runs[0]!.pid) !== undefined && running.runs[0]!.session > 0, running);
  check("T7 Windows' own interface answers the same for it", fields(running) === fields(windows(name)), windows(name));
  schtasks("/Change", "/TN", name, "/DISABLE");
  const disabled = binding.scheduledTask(name)!;
  check("T8 one that was turned off while it runs is off and still has its instance", !disabled.enabled && disabled.instances === 1 && fields(disabled) === fields(windows(name)), disabled);
  schtasks("/End", "/TN", name);

  const two = binding.scheduledTask(register("two", program(node, "one", root), program(node, "one", root) + program(node, "two", root)))!;
  check("T9 a second action is counted, and the first one is read", two.actions === 2 && two.arguments === "one", two);
  const set = binding.scheduledTask(register("settings", program(node, "one", root), program(node, "one", root), "<Triggers><LogonTrigger /><BootTrigger /></Triggers>",
    "<MultipleInstancesPolicy>Queue</MultipleInstancesPolicy><AllowStartOnDemand>false</AllowStartOnDemand><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"))!;
  check("T10 its triggers and settings are read", set.triggers === 2 && set.multipleInstances === 1 && !set.allowDemandStart && set.restartCount === 3 && set.executionTimeLimit === "PT0S" && fields(set) === fields(windows(registered.at(-1)!)), set);
  const none = binding.scheduledTask(register("handler", "<ComHandler><ClassId>{00000000-0000-0000-0000-000000000001}</ClassId></ComHandler>"))!;
  check("T11 an action that is no program has no command", none.actions === 1 && none.actionType === 5 && none.execute === "" && none.arguments === "" && none.workingDirectory === "", none);

  const brief = register("brief", program(node, "-e 0", root));
  const failed: string[] = [];
  let looks = 0, seen = false, ended = 0;
  for (let round = 0; round < 40; round++) {
    schtasks("/Run", "/TN", brief);
    for (const end = Date.now() + 750; Date.now() < end; looks++) {
      const error = throws(() => {
        const task = binding.scheduledTask(brief);
        assert.ok(task, "the task was not found");
        if (task.instances > 0) seen = true;
        else if (seen) { seen = false; ended++; }
      });
      if (error) failed.push(error);
    }
  }
  check("T15 every look answers while instances of the task start and end", looks >= 40 && failed.length === 0, { looks, failed: failed.slice(0, 5) });
  check("T16 looks saw an instance run, and later ones saw it gone", ended > 0, { looks, ended });
  console.log(JSON.stringify({ looks, ended, failed: failed.length }));

  const [helper, args, env] = windowsBindingHelper((native, task: string) => [native.userSid(), native.scheduledTask(task)], name);
  const started = performance.now(), asked = spawnSync(helper, args, { encoding: "utf8", windowsHide: true, env }), helperMs = Math.round(performance.now() - started);
  const whoami = execFileSync(system("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }).trim();
  const [helperSid, helperTask] = JSON.parse(asked.stdout) as [string, Win32ScheduledTask];
  check("T12 a helper process reads the same task, and the same account as whoami names", helperSid === sid && whoami.endsWith(`"${sid}"`) && fields(helperTask) === fields(binding.scheduledTask(name)!), asked);
  // Options for Node that keep any other program of it from starting, spelled as Windows also accepts them.
  const options = process.env.NODE_OPTIONS;
  delete process.env.NODE_OPTIONS;
  process.env.Node_Options = `--require=${join(root, "missing.cjs")}`;
  try {
    const [node, call, clean] = windowsBindingHelper((native, task: string) => native.scheduledTask(task), name);
    const without = spawnSync(node, call, { encoding: "utf8", windowsHide: true, env: clean });
    check("T13 a helper doesn't take over this process's options for Node", spawnSync(node, call, { windowsHide: true }).status !== 0 && without.status === 0 && fields(JSON.parse(without.stdout) as Win32ScheduledTask) === fields(binding.scheduledTask(name)!), without);
    check("T14 nor do those of an update", withWindowsUpdateIdentity(() => readWindowsBinding((native) => native.userSid(), null)) === sid && withWindowsUpdateIdentity(() => nativeWin32CreationToken(process.pid)) === binding.creationToken(process.pid));
  } finally {
    delete process.env.Node_Options;
    if (options !== undefined) process.env.NODE_OPTIONS = options;
  }
  const before = performance.now();
  windows(name);
  console.log(JSON.stringify({ helperMs, powershellMs: Math.round(performance.now() - before) }));
  console.log(`WINDOWS TASK READ OK (${checks} checks; ${process.arch}, ${process.version})`);
} finally {
  for (const name of registered) { spawnSync(system("schtasks.exe"), ["/End", "/TN", name], { windowsHide: true }); spawnSync(system("schtasks.exe"), ["/Delete", "/TN", name, "/F"], { windowsHide: true }); }
  rmSync(root, { recursive: true, force: true });
}
