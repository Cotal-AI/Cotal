/**
 * The Windows adapter for `cotal daemon install`: a scheduled task that runs the daemon as the
 * signed-in user.
 *
 * Task Scheduler is the per-user supervisor Windows ships. The task's logon trigger names this
 * user's SID, so it starts at this user's logon only, and a standard user can register it without
 * elevation. It runs on the user's interactive token at least privilege, so no password is stored
 * and nothing runs as LocalSystem. A time trigger repeats every minute with no end, and the task
 * ignores a start while its instance is running, so a daemon that exits is started again within a
 * minute. The repetition sits on a time trigger, not the logon trigger, because a logon trigger's
 * repetition begins only at a logon after registration: a task installed mid-session would not
 * restart until the next sign-in. The interactive token keeps it from running while the user is
 * signed out. The battery and run-time limits are off, and it runs at normal priority.
 *
 * `schtasks /Create /XML` registers the definition from a file this install first creates in the
 * daemon's own state directory, as UTF-16 with a byte order mark, and records the digest of. The
 * task name carries the user's SID, so two users of one machine never collide. `uninstall` acts
 * only while that file is unchanged and the task registered under its name still runs that file's
 * exact command and arguments. That read asks the Task Scheduler's own scripting interface through a
 * fixed PowerShell script that takes the task name from its environment, because `schtasks /Query /XML`
 * does not reliably state the encoding of what it prints.
 *
 * The desktop package uses its GUI-subsystem launcher to keep Node hidden. An unpackaged CLI
 * uses Node directly and can show a console window. The headless
 * profile, a Windows service under a dedicated service account, is not offered here.
 */
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, join, win32 } from "node:path";
import { writeSecretFileCreateOnly } from "@cotal-ai/core/secret-fs";
import { CommandFailure, readLocalRecordSource } from "@cotal-ai/workspace/local-observation";
import { xmlText } from "./install-xml.js";
import type { DaemonPaths } from "./endpoint.js";
import type { NativePlan, NativeRun, NativeService, UnitReceipt } from "./install.js";
import { leftoverChanged, removing } from "./install-native-run.js";
import { windowsPowerShellModules } from "./windows-powershell-modules.js";

/** A System32 tool, resolved from the Windows directory and never from `PATH`. */
export function system32(...segments: string[]): string {
  return join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", ...segments);
}

const SOURCE_LIMIT = 64 * 1024;

/** `cotal-daemon-<SID>`, or `cotal-daemon-<16 hex>-<SID>` for an explicit daemon home, derived as
 *  its socket directory is. */
export function scheduledTaskName(daemonHome: string | undefined, sid: string): string {
  if (!/^S-1-[0-9]+(?:-[0-9]+)+$/.test(sid)) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the current Windows user has no readable SID; no task name was derived");
  if (daemonHome === undefined) return `cotal-daemon-${sid}`;
  return `cotal-daemon-${createHash("sha256").update(daemonHome).digest("hex").slice(0, 16)}-${sid}`;
}

/** One argument as the Microsoft C runtime splits a command line: quoted when it holds a space or
 *  tab, with the backslashes before the closing quote doubled. A double quote is refused, as no
 *  Windows path holds one, and so is `%`, which Task Scheduler expands with no escape. */
export function windowsArgument(arg: string): string {
  if (!arg || arg.includes('"') || arg.includes("%")) throw new CommandFailure("refused", "UNSUPPORTED", "a task argument is empty or holds a double quote or %, which Task Scheduler would not pass through unchanged; no task was prepared");
  if (!/[ \t]/.test(arg)) return arg;
  return `"${arg}${"\\".repeat(/\\*$/.exec(arg)![0].length)}"`;
}

interface ScheduledTaskInput {
  readonly sid: string;
  readonly argv: readonly string[];
  readonly workingDirectory: string;
}

/** The task definition this install registers. */
export function renderScheduledTask(input: ScheduledTaskInput): { text: string; bytes: Buffer; sha256: string; command: string; arguments: string } {
  const nativeArgv = [...input.argv];
  const daemon = nativeArgv.indexOf("daemon");
  if (daemon >= 2 && /cotal\.[cm]?js$/i.test(nativeArgv[daemon - 1]!)) nativeArgv[daemon - 1] = win32.join(win32.dirname(nativeArgv[daemon - 1]!), "daemon-native.js");
  const [command, ...rest] = nativeArgv;
  // Windows path rules on every host, so the definition renders the same wherever it is checked.
  if (command === undefined || !win32.isAbsolute(command) || !win32.isAbsolute(input.workingDirectory) || command.includes("%") || input.workingDirectory.includes("%")) throw new CommandFailure("refused", "UNSUPPORTED", "the task needs absolute executable and working paths without %; no task was prepared");
  const args = rest.map(windowsArgument).join(" ");
  const sid = xmlText(input.sid);
  const text = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo><Description>Cotal machine daemon</Description></RegistrationInfo>",
    "  <Triggers>",
    `    <LogonTrigger><Enabled>true</Enabled><UserId>${sid}</UserId></LogonTrigger>`,
    "    <TimeTrigger><Enabled>true</Enabled><StartBoundary>2000-01-01T00:00:00</StartBoundary><Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition></TimeTrigger>",
    "  </Triggers>",
    "  <Principals>",
    `    <Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>`,
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <RestartOnFailure><Interval>PT1M</Interval><Count>255</Count></RestartOnFailure>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Priority>4</Priority>",
    "  </Settings>",
    '  <Actions Context="Author">',
    `    <Exec><Command>${xmlText(command)}</Command><Arguments>${xmlText(args)}</Arguments><WorkingDirectory>${xmlText(input.workingDirectory)}</WorkingDirectory></Exec>`,
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  if (bytes.length > SOURCE_LIMIT) throw new CommandFailure("refused", "USAGE_INVALID", "the task definition exceeds its bounded source size");
  return { text, bytes, sha256: createHash("sha256").update(bytes).digest("hex"), command, arguments: args };
}

/** An element's text in a definition this install wrote, unescaped; `absent` when it is not there. */
function element(text: string, name: string): string {
  const raw = new RegExp(`<${name}>([^<]*)</${name}>`).exec(text)?.[1];
  return raw === undefined ? "absent" : raw.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}

/** What Task Scheduler has registered under one task name in the root folder. */
interface RegisteredTask {
  readonly present: boolean;
  readonly state?: string;
  readonly enabled?: boolean;
  readonly instances?: number;
  /** The process Task Scheduler runs for each instance. */
  readonly engines?: readonly number[];
  readonly actions?: number;
  readonly execute?: string;
  readonly arguments?: string;
  readonly workingDirectory?: string;
  readonly userId?: string;
  readonly logonType?: number;
  readonly runLevel?: number;
}

/** Fixed: the task name arrives only through `COTAL_DAEMON_TASK`, never as script text. It asks for that one task instead of
 *  `Get-ScheduledTask`, whose module alone takes seconds the first time and which reads every task on the computer. Only "file not
 *  found" is an absent task; any other failure is no answer. Task names ignore case, so a task in another case is this one too. */
const READ_TASK = [
  windowsPowerShellModules("Utility"),
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$scheduler = New-Object -ComObject 'Schedule.Service'",
  "$scheduler.Connect()",
  "$root = $scheduler.GetFolder('\\')",
  "try { $task = $root.GetTask($env:COTAL_DAEMON_TASK) } catch { $failure = $_.Exception; while ($failure.InnerException) { $failure = $failure.InnerException }; if ($failure.HResult -ne -2147024894) { throw }; '{\"present\":false}'; exit 0 }",
  "$definition = $task.Definition",
  "$action = $definition.Actions.Item(1)",
  "$principal = $definition.Principal",
  "$principalSid = [string]$principal.UserId",
  "if ($principalSid -notmatch '^S-1-') { $principalSid = ([System.Security.Principal.NTAccount]::new($principalSid)).Translate([System.Security.Principal.SecurityIdentifier]).Value }",
  "$enabled = $null; $instances = $null; $engines = $null",
  "if ($env:COTAL_DAEMON_TASK_INSTANCES -eq '1') { $enabled = [bool]$task.Enabled; $engines = @(foreach ($run in $task.GetInstances(0)) { [int]$run.EnginePID }); $instances = [int]$engines.Count }",
  "$state = @('Unknown', 'Disabled', 'Queued', 'Ready', 'Running')[[int]$task.State]",
  "ConvertTo-Json -Compress -InputObject @{ enabled = $enabled; instances = $instances; engines = $engines; present = $true; state = $state; actions = [int]$definition.Actions.Count; execute = [string]$action.Path; arguments = [string]$action.Arguments; workingDirectory = [string]$action.WorkingDirectory; userId = $principalSid; logonType = [int]$principal.LogonType; runLevel = [int]$principal.RunLevel }",
].join("\n");

/** Windows refresh pauses the owned task without deleting its installation. */
interface WindowsTaskService extends NativeService {
  recoverReceipt(paths: DaemonPaths, daemonHome: string | undefined, argv: readonly string[]): UnitReceipt | undefined;
  pause(receipt: UnitReceipt): Promise<void>;
  resume(receipt: UnitReceipt): void;
  inspect(receipt: UnitReceipt): { present: boolean; enabled?: boolean; instances?: number; engines?: readonly number[] };
  /** Register the definition on disk over a task that runs one of `known`. A running instance keeps running until it ends by itself. */
  replace(receipt: UnitReceipt, known: readonly string[]): void;
  /** End every instance of a task that runs one of `known`, and leave it disabled. False when one is still running. */
  clear(receipt: UnitReceipt, known: readonly string[]): Promise<boolean>;
  enable(receipt: UnitReceipt): void;
  readonly pendingEnd: boolean;
  /** Start only an enabled idle task, never overriding an operator disable. */
  startEnabled(receipt: UnitReceipt): void;
  start(receipt: UnitReceipt, resume?: boolean, beforeMutation?: () => void, restoreRegistration?: boolean): void;
  prepareStop(receipt: UnitReceipt): void;
  finishStop(receipt: UnitReceipt): Promise<void>;
}

/** Confirm the owned task is disabled. The one-minute trigger cannot launch a new instance after this returns. */
function disableOwned(receipt: UnitReceipt, owned: (receipt: UnitReceipt, requireInstances?: boolean) => RegisteredTask, step: (args: readonly string[]) => void): void {
  const task = owned(receipt, true);
  if (!task.present) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the recorded scheduled task is absent; nothing was stopped");
  if (task.enabled) {
    try { step(["/Change", "/TN", receipt.unit, "/DISABLE"]); }
    catch (error) { throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "automatic start could not be turned off, so the service was not stopped", { remedy: "run `cotal daemon stop` again", native: { code: "STOP_DISABLE_FAILED", detail: { autostart: "unknown" } }, cause: error }); }
  }
  const disabled = owned(receipt, true);
  if (!disabled.present || disabled.enabled !== false) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the owned task did not confirm disabled state; it was not ended", {
    native: { code: "STOP_DISABLE_UNCONFIRMED", detail: { autostart: disabled.enabled === true ? "on" : "unknown" } },
  });
}

/** End a task that is already disabled, and wait until no instance remains. */
async function endOwned(receipt: UnitReceipt, owned: (receipt: UnitReceipt, requireInstances?: boolean) => RegisteredTask, step: (args: readonly string[]) => void, markPending: (pending: boolean) => void): Promise<void> {
  const disabled = owned(receipt, true);
  if (!disabled.present || disabled.enabled !== false) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the owned task is not disabled, so it was not ended", {
    native: { code: "STOP_TASK_NOT_DISABLED", detail: { autostart: disabled.enabled === true ? "on" : "unknown" } },
  });
  if (disabled.instances! > 0) {
    markPending(true);
    step(["/End", "/TN", receipt.unit]);
  }
  let autostart: "on" | "off" | "unknown" = "off";
  for (let attempt = 0; attempt < 3; attempt++) {
    const ended = owned(receipt, true);
    if (!ended.present || ended.enabled !== false) {
      autostart = ended.enabled === true ? "on" : "unknown";
      break;
    }
    if (ended.instances === 0) { markPending(false); return; }
    if (attempt < 2) await delay(250);
  }
  throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "automatic start is already off, and the task still has a running instance. Run `cotal daemon stop` again.", {
    native: { code: "STOP_TASK_END_UNCONFIRMED", detail: { autostart } },
  });
}

/** Restart the recorded Windows task only after the pinned daemon lifetime exits. A person's start
 *  that was not proven ends disabled, and the marker stays because nothing started. */
export function disableFailedPersonStart(task: { prepareStop(receipt: UnitReceipt): unknown }, receipt: UnitReceipt): boolean {
  try { task.prepareStop(receipt); return true; }
  catch { return false; }
}

/** A pre-start refusal does not own any Scheduler mutation to roll back. */
export function windowsPersonStartFailure(error: unknown, attempted: boolean, rollback: () => boolean, phase = "prepare"): unknown {
  if (!attempted || error instanceof CommandFailure && error.native?.code === "TASK_REGISTRATION_REFUSED") return error;
  const disabled = rollback();
  const native = error instanceof CommandFailure ? error.native : undefined;
  return new CommandFailure("unknown", "OPERATION_UNKNOWN", `Windows daemon restart failed during ${phase}: ${error instanceof Error ? error.message : String(error)}; the start was not proven (a start does not pause the task); the generation fence, source and receipt were retained`, { native, cause: disabled ? "disabled" : "enabled" });
}

function restoreTaskRegistration(receipt: UnitReceipt, owned: (receipt: UnitReceipt, requireInstances?: boolean) => RegisteredTask, step: (args: readonly string[]) => void): void {
  try { step(["/Create", "/TN", receipt.unit, "/XML", receipt.unitPath]); }
  catch (error) {
    let absent = false;
    try { absent = !owned(receipt, true).present; } catch { /* The original outcome remains unknown. */ }
    if (!absent) throw error;
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "Windows refused to add the missing scheduled task back, so the background service was not started. Nothing else was changed.", { native: { code: "TASK_REGISTRATION_REFUSED" }, remedy: "run `cotal daemon start` again" });
  }
}

/** The person's start, stop, and restart of the owned scheduled task. */
function personTaskControls(
  owned: (receipt: UnitReceipt, requireInstances?: boolean) => RegisteredTask,
  step: (args: readonly string[]) => void,
  enable: (receipt: UnitReceipt) => void,
  pending: { current: boolean },
): Pick<WindowsTaskService, "start" | "stop" | "prepareStop" | "finishStop" | "restart"> {
  return {
    start(receipt, resume = false, beforeMutation, restoreRegistration = false) {
      const task = owned(receipt, true);
      if (!task.present && resume && restoreRegistration) {
        beforeMutation?.();
        restoreTaskRegistration(receipt, owned, step);
        const registered = owned(receipt, true);
        if (!registered.present || registered.enabled !== true) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the owned task did not confirm enabled state");
        if (registered.instances === 0) step(["/Run", "/TN", receipt.unit]);
        return;
      }
      if (!task.present) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the recorded scheduled task is absent; no replacement task was created");
      // Only the person's start asks to resume. A plain start never enables a task they stopped.
      // A disabled task that still has an instance is refused either way: ending one is not what a start does.
      if (!task.enabled && !(resume && task.instances === 0)) throw new CommandFailure("refused", "CONFLICT", resume ? "the disabled owned task still has native instances; startup was refused" : "the owned task is disabled; startup did not enable it");
      if (task.instances !== 0) return;
      beforeMutation?.();
      if (resume && !task.enabled) enable(receipt);
      step(["/Run", "/TN", receipt.unit]);
    },
    async stop(receipt) {
      disableOwned(receipt, owned, step);
      await endOwned(receipt, owned, step, (value) => { pending.current = value; });
    },
    /** Disable only. The person's stop asks the daemon to exit before the task is ended. */
    prepareStop(receipt: UnitReceipt) {
      disableOwned(receipt, owned, step);
    },
    async finishStop(receipt: UnitReceipt) {
      await endOwned(receipt, owned, step, (value) => { pending.current = value; });
    },
    // Production restarts must use install.ts restartInstalled, which pins the old
    // listener and confirms its death before resume. This legacy synchronous adapter
    // operation cannot establish daemon lifetime replacement.
    restart(receipt) {
      const task = owned(receipt);
      if (!task.present) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the recorded scheduled task is absent; no replacement task was created");
      if (task.state === "Running") step(["/End", "/TN", receipt.unit]);
      step(["/Run", "/TN", receipt.unit]);
    },
  };
}

/** Whether a registered task runs a definition's exact command. */
function runsDefinition(task: RegisteredTask, text: string): boolean {
  return task.actions === 1 && task.execute === element(text, "Command") && task.arguments === element(text, "Arguments") && task.workingDirectory === element(text, "WorkingDirectory")
    && task.userId === element(text, "UserId") && task.logonType === 3 && task.runLevel === 0;
}

/** A command line split as `windowsArgument` joined it. Undefined for one it would not have written. */
function windowsArguments(text: string): string[] | undefined {
  const args = (text.match(/"[^"]*"|[^ \t"]+/g) ?? []).map((part) => part.startsWith('"') ? part.slice(1, -1).replace(/\\+$/, (run) => run.slice(run.length / 2)) : part);
  try { return args.map(windowsArgument).join(" ") === text ? args : undefined; }
  catch { return undefined; }
}

/** Whether a task runs, as this user and for this daemon home, one of the two commands `daemonServeArgv` and `renderScheduledTask`
 *  generate, whichever copy of Cotal they name: the app's launcher, or Node with the service entry. */
function runsCotalService(task: RegisteredTask, sid: string, daemonHome: string | undefined): boolean {
  if (task.actions !== 1 || task.userId !== sid || task.logonType !== 3 || task.runLevel !== 0) return false;
  const program = task.execute ?? "", args = windowsArguments(task.arguments ?? "");
  if (!args || !win32.isAbsolute(program) || !win32.isAbsolute(task.workingDirectory ?? "")) return false;
  const app = win32.basename(program).toLowerCase() === "cotal-desktop.exe";
  const serve = [...(app ? ["--daemon"] : ["daemon", "serve"]), ...(daemonHome === undefined ? [] : ["--daemon-home", daemonHome])];
  const lead = args.slice(0, -serve.length), entry = lead.at(-1) ?? "";
  if (JSON.stringify(args.slice(lead.length)) !== JSON.stringify(serve)) return false;
  return app ? lead.length === 0 : win32.isAbsolute(entry) && win32.basename(entry).toLowerCase() === "daemon-native.js" && lead.slice(0, -1).every((flag) => /^--[A-Za-z][A-Za-z0-9-]*(?:=[^\s"]*)?$/.test(flag));
}

/** What a definition file registers, in the terms of a registered task. Undefined for one that is not Cotal's own. */
function definedTask(text: string): RegisteredTask | undefined {
  const users = new Set([...text.matchAll(/<UserId>([^<]*)<\/UserId>/g)].map((match) => match[1]));
  if (users.size !== 1 || text.split("<Actions").length !== 2 || !text.includes("<RegistrationInfo><Description>Cotal machine daemon</Description></RegistrationInfo>")
    || !/<Actions Context="Author">\s*<Exec><Command>[^<]*<\/Command><Arguments>[^<]*<\/Arguments><WorkingDirectory>[^<]*<\/WorkingDirectory><\/Exec>\s*<\/Actions>/.test(text)) return undefined;
  return { present: true, actions: 1, execute: element(text, "Command"), arguments: element(text, "Arguments"), workingDirectory: element(text, "WorkingDirectory"), userId: element(text, "UserId"),
    ...(element(text, "LogonType") === "InteractiveToken" ? { logonType: 3 } : {}), ...(element(text, "RunLevel") === "LeastPrivilege" ? { runLevel: 0 } : {}) };
}

interface FoundTask { readonly digest?: string; readonly task: RegisteredTask; readonly seen: string }

/** What an earlier Cotal left under this task's name when no record describes it. A task or a definition that is not Cotal's own
 *  refuses. The task goes on being registered after its folder is deleted, so its program may be gone. */
function foundTask(unit: string, unitPath: string, sid: string, daemonHome: string | undefined, registered: () => RegisteredTask): FoundTask | undefined {
  let file;
  try { file = lstatSync(unitPath, { throwIfNoEntry: false }); }
  catch { throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `${unitPath} could not be inspected; no absent task definition was inferred`); }
  const source = file?.isFile() ? readLocalRecordSource(unitPath, SOURCE_LIMIT, true) : undefined;
  const defined = source && source[0] === 0xff && source[1] === 0xfe ? definedTask(source.subarray(2).toString("utf16le")) : undefined;
  if (file && !(defined && runsCotalService(defined, sid, daemonHome))) throw new CommandFailure("refused", "CONFLICT", `${unitPath} already exists and does not define Cotal's background service for this user and daemon home; it was left alone`);
  const task = registered();
  if (task.present && !runsCotalService(task, sid, daemonHome)) throw new CommandFailure("refused", "CONFLICT", `a task named ${unit} is already registered and does not run Cotal's background service for this user and daemon home; it was left alone`);
  if (!source && !task.present) return undefined;
  const digest = source && createHash("sha256").update(source).digest("hex");
  return { ...(digest ? { digest } : {}), task, seen: JSON.stringify([digest ?? null, task.present ? [task.execute, task.arguments, task.workingDirectory] : null]) };
}

/** The definition on disk, refused unless it is the one the receipt names. */
function recordedDefinition(receipt: UnitReceipt, sid: string): string {
  // A receipt names only the task and definition this daemon home and user derive, so it can
  // never steer a delete at another task.
  if (receipt.unit !== scheduledTaskName(receipt.daemonHome, sid) || basename(receipt.unitPath) !== "service-task.xml") throw new CommandFailure("refused", "CONFLICT", `the recorded task ${receipt.unit} is not this daemon's task; nothing was removed`);
  const bytes = readLocalRecordSource(receipt.unitPath, SOURCE_LIMIT, true);
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== receipt.unitSha256 || bytes[0] !== 0xff || bytes[1] !== 0xfe) throw new CommandFailure("refused", "CONFLICT", `${receipt.unitPath} is not the task definition this daemon installed; nothing was removed`);
  return bytes.subarray(2).toString("utf16le");
}

/** End a task and delete its registration. */
function deregister(step: (args: readonly string[]) => void, unit: string, task: RegisteredTask): void {
  if (!task.present) return;
  // Disabled first, so its one-minute repetition cannot start it between the end and the delete.
  step(["/Change", "/TN", unit, "/DISABLE"]);
  if (task.state === "Running") step(["/End", "/TN", unit]);
  step(["/Delete", "/TN", unit, "/F"]);
}

/** Change a task between the two definitions a move recorded. */
function moveTaskControls(
  registered: (name: string, requireInstances?: boolean) => RegisteredTask,
  recorded: (receipt: UnitReceipt) => string,
  owned: (receipt: UnitReceipt, requireInstances?: boolean) => RegisteredTask,
  step: (args: readonly string[]) => void,
): Pick<WindowsTaskService, "replace" | "clear"> {
  const current = (receipt: UnitReceipt, known: readonly string[]): RegisteredTask => {
    const task = registered(receipt.unit, true);
    if (!task.present || !known.some(text => runsDefinition(task, text))) throw new CommandFailure("refused", "CONFLICT", `the task registered as ${receipt.unit} runs neither definition this move recorded; it was not replaced`);
    return task;
  };
  return {
    replace(receipt, known) {
      recorded(receipt);
      current(receipt, known);
      step(["/Create", "/F", "/TN", receipt.unit, "/XML", receipt.unitPath]);
      if (!owned(receipt, true).enabled) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the replaced task did not confirm its new definition");
    },
    async clear(receipt, known) {
      if (current(receipt, known).instances === 0) return true;
      // Disabled first, so its one-minute trigger cannot start another instance.
      step(["/Change", "/TN", receipt.unit, "/DISABLE"]);
      step(["/End", "/TN", receipt.unit]);
      for (let attempt = 0; attempt < 10; attempt++) {
        if (current(receipt, known).instances === 0) return true;
        await delay(500);
      }
      return false;
    },
  };
}

export function scheduledTaskService(run: NativeRun): WindowsTaskService {
  const sid = (): string => {
    const out = run(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"]);
    const value = out.status === 0 ? out.stdout.trim().split(",").pop()?.replace(/^"|"$/g, "").trim() : undefined;
    if (!value || !/^S-1-[0-9]+(?:-[0-9]+)+$/.test(value)) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `whoami did not name the current user's SID (${out.detail}); nothing was changed`);
    return value;
  };
  const registered = (name: string, requireInstances = false, timeoutMs?: number): RegisteredTask => {
    const out = run(system32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(READ_TASK, "utf16le").toString("base64")], { ...process.env, COTAL_DAEMON_TASK: name, COTAL_DAEMON_TASK_INSTANCES: requireInstances ? "1" : "0" }, timeoutMs);
    let o: unknown;
    try { o = out.status === 0 ? JSON.parse(out.stdout.replace(/^\uFEFF/, "").trim()) : undefined; } catch { o = undefined; }
    const r = o && typeof o === "object" ? o as Record<string, unknown> : undefined;
    if (r?.present === false) return { present: false };
    if (r?.present !== true || typeof r.state !== "string" || typeof r.actions !== "number" || typeof r.execute !== "string" || typeof r.arguments !== "string" || typeof r.workingDirectory !== "string" || typeof r.userId !== "string" || typeof r.logonType !== "number" || typeof r.runLevel !== "number") throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `Task Scheduler did not answer for ${name} (${out.detail}); nothing was changed`);
    if (requireInstances && (typeof r.enabled !== "boolean" || !Number.isSafeInteger(r.instances) || (r.instances as number) < 0)) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "Task Scheduler did not confirm enabled state and running instances; nothing was inferred");
    const engines = Array.isArray(r.engines) && r.engines.every(pid => Number.isSafeInteger(pid) && pid > 0) ? r.engines as number[] : undefined;
    return { present: true, enabled: r.enabled as boolean | undefined, instances: r.instances as number | undefined, ...(engines ? { engines } : {}), state: r.state, actions: r.actions, execute: r.execute, arguments: r.arguments, workingDirectory: r.workingDirectory, userId: r.userId, logonType: r.logonType, runLevel: r.runLevel };
  };
  const step = (args: readonly string[]): void => {
    const result = run(system32("schtasks.exe"), args);
    if (result.status !== 0) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `schtasks ${args.join(" ")} did not confirm completion (${result.detail}); it was not retried`, { remedy: "inspect the task in Task Scheduler, then remove it with \`cotal daemon uninstall\`" });
  };
  const recorded = (receipt: UnitReceipt): string => recordedDefinition(receipt, sid());
  /** The registered task, refused unless it runs the recorded definition's exact command. */
  const owned = (receipt: UnitReceipt, requireInstances = false): RegisteredTask => {
    const text = recorded(receipt), task = registered(receipt.unit, requireInstances);
    if (task.present && !runsDefinition(task, text))
      throw new CommandFailure("refused", "CONFLICT", `the task registered as ${receipt.unit} no longer runs the command this daemon installed; nothing was removed`);
    return task;
  };
  const pending = { current: false };
  const enable = (receipt: UnitReceipt): void => {
    if (pending.current) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "native End completion is unresolved; the task was left disabled");
    const task = owned(receipt, true);
    if (!task.present) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the owned task is absent; nothing was enabled");
    if (!task.enabled) step(["/Change", "/TN", receipt.unit, "/ENABLE"]);
    const enabled = owned(receipt, true);
    if (!enabled.present || enabled.enabled !== true) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the owned task did not confirm enabled state");
  };
  return {
    mechanism: "scheduled-task",
    recoverReceipt(paths, daemonHome, argv) {
      const user = sid();
      const unitPath = join(paths.state, "service-task.xml");
      const file = lstatSync(unitPath, { throwIfNoEntry: false });
      if (!file?.isFile()) return undefined;
      const { sha256 } = renderScheduledTask({ sid: user, argv, workingDirectory: homedir() });
      const receipt: UnitReceipt = { v: 1, mechanism: "scheduled-task", unit: scheduledTaskName(daemonHome, user), unitPath, unitSha256: sha256, installedAt: file.birthtime.toISOString(), ...(daemonHome !== undefined ? { daemonHome } : {}) };
      if (!owned(receipt).present) return undefined;
      const source = readLocalRecordSource(unitPath, SOURCE_LIMIT, true);
      if (!source || createHash("sha256").update(source).digest("hex") !== sha256) throw new CommandFailure("refused", "CONFLICT", "The background service definition changed during inspection. Nothing was changed.");
      return receipt;
    },
    stopped(receipt) {
      const task = owned(receipt, true);
      return !task.present || (task.instances === 0 && (task.state === "Ready" || task.state === "Disabled"));
    },
    get pendingEnd() { return pending.current; },
    inspect(receipt) {
      const task = owned(receipt, true);
      if (task.present && task.instances === 0) pending.current = false;
      return task;
    },
    enable,
    async pause(receipt) {
      const task = owned(receipt, true);
      if (!task.present || !task.enabled) throw new CommandFailure("refused", "CONFLICT", "the owned scheduled task is absent or disabled; refresh was refused");
      step(["/Change", "/TN", receipt.unit, "/DISABLE"]);
      const disabled = owned(receipt, true);
      if (!disabled.present || disabled.enabled !== false) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the owned task did not confirm disabled state");
      if (disabled.instances! > 0) {
        owned(receipt, true);
        pending.current = true;
        step(["/End", "/TN", receipt.unit]);
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const ended = owned(receipt, true);
        if (!ended.present || ended.enabled !== false) break;
        if (ended.instances === 0) { pending.current = false; return; }
        if (attempt < 2) await delay(250);
      }
      throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the owned task did not confirm no running instances after End");
    },
    resume(receipt) {
      const task = owned(receipt, true);
      if (!task.present || task.enabled !== false || task.instances !== 0) throw new CommandFailure("refused", "CONFLICT", "the paused owned task changed before resume");
      step(["/Change", "/TN", receipt.unit, "/ENABLE"]);
      const enabled = owned(receipt, true);
      if (!enabled.present || enabled.enabled !== true) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the owned task did not confirm enabled state");
      if (enabled.instances === 0) step(["/Run", "/TN", receipt.unit]);
    },
    plan(paths, daemonHome, argv): NativePlan {
      const user = sid();
      const unit = scheduledTaskName(daemonHome, user);
      const unitPath = join(paths.state, "service-task.xml");
      const { text, bytes, sha256 } = renderScheduledTask({ sid: user, argv, workingDirectory: homedir() });
      // The first PowerShell launch can be slow. Wait for the read before publishing a definition.
      const found = foundTask(unit, unitPath, user, daemonHome, () => registered(unit, false, 60_000));
      const same = found?.digest === sha256 && (!found.task.present || runsDefinition(found.task, text));
      return { mechanism: "scheduled-task", unit, unitPath, bytes, sha256, ...(found ? { leftover: { same, seen: found.seen } } : {}), user: userInfo().username,
        restart: `every ${element(text, "Interval")} unless running (${element(text, "MultipleInstancesPolicy")})`, wantedBy: `logon of ${element(text, "UserId")}` };
    },
    publish(plan) {
      writeSecretFileCreateOnly(plan.unitPath, plan.bytes);
      const written = readLocalRecordSource(plan.unitPath, SOURCE_LIMIT, true);
      if (!written || createHash("sha256").update(written).digest("hex") !== plan.sha256) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the published task definition could not be verified against its exact recorded digest; no task was registered");
    },
    register(plan) {
      step(["/Create", "/TN", plan.unit, "/XML", plan.unitPath]);
      step(["/Run", "/TN", plan.unit]);
    },
    finishInstall(receipt) {
      const task = owned(receipt, true);
      if (!task.present) this.register(receipt);
      else if (task.enabled && task.instances === 0) this.start(receipt);
    },
    check(receipt) {
      owned(receipt);
    },
    isEnabled(receipt) {
      const task = owned(receipt, true);
      if (!task.present || typeof task.enabled !== "boolean") throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the owned task did not confirm whether automatic start is on; nothing was inferred");
      return task.enabled;
    },
    startEnabled(receipt) {
      const task = owned(receipt, true);
      if (!task.present || task.enabled !== true) throw new CommandFailure("refused", "CONFLICT", "the owned task is absent or disabled; update did not enable it");
      if (task.instances === 0) step(["/Run", "/TN", receipt.unit]);
    },
    ...personTaskControls(owned, step, enable, pending),
    ...moveTaskControls(registered, recorded, owned, step),
    remove(receipt, preserveSource = false) {
      deregister(step, receipt.unit, owned(receipt));
      if (!preserveSource) rmSync(receipt.unitPath, { force: true });
    },
    removeLeftover({ unit, unitPath, leftover }, daemonHome) {
      const find = () => foundTask(unit, unitPath, sid(), daemonHome, () => registered(unit));
      const found = find();
      if (!found || found.seen !== leftover?.seen) throw leftoverChanged();
      removing(unit, unitPath, () => {
        deregister(step, unit, found.task);
        const rest = find();
        if (rest?.task.present || rest && rest.digest !== found.digest) throw leftoverChanged();
        rmSync(unitPath, { force: true });
      });
    },
  };
}
