import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fchmodSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { lockExclusiveNb } from "@cotal-ai/seat";
import { homeCotalDir, claimUpdateClosureAccess, DamagedWindowsUpdateRecord, installationWriter, readLocalRecordSource, readWindowsUpdatePause, readWindowsUpdateRecord, setWindowsUpdateRecordAside, windowsBootDisposition, windowsUpdateManuallyCleared, WINDOWS_INTERRUPTED_UPDATE, UPDATE_HOUR_MS, win32ProcessBinding } from "@cotal-ai/workspace";
import { daemonStartedByOwnedService } from "./install.js";
import { daemonPaths } from "./endpoint.js";
import { xmlText } from "./install-xml.js";
import { windowsArgument } from "./install-win32.js";
import { readWindowsActivation, saveWindowsActivation } from "./update-windows-result.js";
import { installedGenerationVersion } from "./generation.js";
import { windowsPowerShellModules } from "./windows-powershell-modules.js";
import { handoffDeadline, handoffExpired, UPDATE_HANDOFF_LIMIT_MS, UPDATE_HANDOFF_TIMEOUT, UPDATE_RETRY_SUFFIX, validHandoffLimit, WINDOWS_TASK_NO_LIMIT, windowsTaskLimit } from "./update-handoff-limit.js";
import { handoffAttemptResult } from "./update-handoff-attempt.js";

interface WindowsUpdateReceipt {
  v: 1; nonce: string; name: string; source: string; sha256: string; argv: string[]; bootId: number; failures: number;
  revoked: boolean; env: Record<string, string>; owner?: { pid: number; start: string; bootId: number }; drained?: boolean; done?: boolean;
  limitMs?: number; deadline?: number; timeoutCounted?: boolean;
}
const receiptPath = () => join(homeCotalDir(), "update-windows.json");
const pausePath = () => join(homeCotalDir(), "update-windows-paused.json");
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const system32 = (...parts: string[]) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);
const powershell = (script: string, env: Record<string, string> = {}): string => execFileSync(system32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(windowsPowerShellModules("Utility", "Management", "Security") + script, "utf16le").toString("base64")], { env: { ...process.env, ...env }, timeout: 20_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).replace(/^\uFEFF/, "").trim();

/** Require physical private state and no broad write authority before reading a custody record. */
function protect(path: string): void {
  const script = ["$ErrorActionPreference='Stop'", "$p=$env:COTAL_UPDATE_FILE", "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value", "while($p){$i=Get-Item -LiteralPath $p -Force; if(($i.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'automatic update state has a reparse point'}; if($p -ceq $env:COTAL_UPDATE_HOME -or $p.StartsWith($env:COTAL_UPDATE_HOME+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)){$a=Get-Acl -LiteralPath $p; foreach($r in $a.Access){$s=$r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value; if($r.AccessControlType -eq 'Allow' -and $s -notin @($sid,'S-1-5-18','S-1-5-32-544') -and ($r.FileSystemRights -band 0xD0116) -ne 0){throw 'automatic update state permits foreign writes'}}}; $parent=[IO.Path]::GetDirectoryName($p); if($parent -eq $p){break}; $p=$parent}"].join("\n");
  powershell(script, { COTAL_UPDATE_FILE: path, COTAL_UPDATE_HOME: homeCotalDir() });
}
function validReceipt(r: WindowsUpdateReceipt): boolean {
  const flag = (value: unknown): boolean => value === undefined || typeof value === "boolean";
  windowsBootDisposition(r.bootId, r.bootId);
  return r.v === 1 && /^[a-f0-9]{32}$/.test(r.nonce) && r.name === `cotal-update-${r.nonce}` && r.source === join(homeCotalDir(), `${r.name}.xml`) && /^[a-f0-9]{64}$/.test(r.sha256)
    && Array.isArray(r.argv) && r.argv.length === 4 && r.argv.every(value => typeof value === "string") && Number.isInteger(r.failures) && r.failures >= 0 && typeof r.revoked === "boolean"
    && !!r.env && typeof r.env === "object" && Object.values(r.env).every(value => typeof value === "string")
    && (!r.owner || Number.isSafeInteger(r.owner.pid) && r.owner.pid > 1 && /^\d+$/.test(r.owner.start) && r.owner.bootId === r.bootId)
    && flag(r.drained) && flag(r.done) && flag(r.timeoutCounted) && validHandoffLimit(r.limitMs, r.deadline);
}
function save(record: WindowsUpdateReceipt): void { writeSecretFileAtomic(receiptPath(), `${JSON.stringify(record)}\n`); }
export function readWindowsUpdate(): WindowsUpdateReceipt | undefined {
  const info = lstatSync(receiptPath(), { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("Windows automatic update receipt is not a physical file");
  if (process.platform === "win32") protect(receiptPath());
  const r = readWindowsUpdateRecord<WindowsUpdateReceipt>(receiptPath(), 64 * 1024, "receipt", validReceipt);
  if (!r) throw new Error("Windows automatic update receipt disappeared");
  return r;
}
/** Whether the update itself is over. Its helper can still run: it waits for the service to end and starts the next one. */
export function windowsUpdateFinished(): boolean {
  const r = readWindowsUpdate();
  return r?.done === true && r.drained === true;
}
function gate(r: WindowsUpdateReceipt): number {
  const path = join(homeCotalDir(), `${r.name}.gate`);
  // LockFileEx needs GENERIC_READ or GENERIC_WRITE. Append-only handles have neither.
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  try { fchmodSync(fd, 0o600); protect(path); if (!lockExclusiveNb(fd)) throw new Error("Windows automatic update helper still has admission custody"); return fd; }
  catch (error) { closeSync(fd); throw error; }
}
/** Runs `then` while no helper of an automatic update can: each keeps its own gate locked from its admission to its end.
 *  False when one still runs or somebody changes the installation now, which may be the update that waits for this service. */
function whileNoUpdateRuns(then: () => void): boolean {
  const held: number[] = [];
  try {
    if (installationWriter()) return false;
    for (const name of readdirSync(homeCotalDir())) {
      if (!/^cotal-update-[a-f0-9]{32}\.gate$/.test(name)) continue;
      const fd = openSync(join(homeCotalDir(), name), constants.O_RDWR);
      held.push(fd);
      if (!lockExclusiveNb(fd)) return false;
    }
    then();
    return true;
  } finally { for (const fd of held) closeSync(fd); }
}
function assertSource(r: WindowsUpdateReceipt): void {
  const present = lstatSync(r.source, { throwIfNoEntry: false });
  if (present) protect(r.source);
  const bytes = present && readLocalRecordSource(r.source, 64 * 1024, true);
  // Without its own task source the receipt belongs to no task any more.
  if (!bytes || digest(bytes) !== r.sha256) throw new DamagedWindowsUpdateRecord(receiptPath(), "task source");
}
const taskPrelude = "$ErrorActionPreference='Stop'; $s=New-Object -ComObject Schedule.Service; $s.Connect(); $f=$s.GetFolder('\\'); $t=@($f.GetTasks(1) | Where-Object {$_.Name -ceq $env:COTAL_UPDATE_TASK}); if($t.Count -gt 1){throw 'ambiguous update task'}; ";
interface Task { present: boolean; state?: number; instances?: number; enabled?: boolean; xml?: string; }
function task(r: WindowsUpdateReceipt, operation: "read" | "disable" | "delete" = "read"): Task {
  assertSource(r);
  const script = taskPrelude + "if($t.Count -eq 0){'{\"present\":false}';exit 0}; $d=$t[0].Definition; $sid=[string]$d.Principal.UserId; if($sid -notmatch '^S-1-'){$sid=([Security.Principal.NTAccount]::new($sid)).Translate([Security.Principal.SecurityIdentifier]).Value}; " +
    "if($d.Actions.Count -ne 1){throw 'automatic update task has extra actions'}; $a=$d.Actions.Item(1); if($a.Type -ne 0 -or [string]$a.Path -cne $env:COTAL_UPDATE_COMMAND -or [string]$a.Arguments -cne $env:COTAL_UPDATE_ARGUMENTS -or [string]$a.WorkingDirectory -cne $env:COTAL_UPDATE_DIRECTORY -or $sid -cne $env:COTAL_UPDATE_SID -or $d.Principal.LogonType -ne 3 -or $d.Principal.RunLevel -ne 0 -or $d.Triggers.Count -ne 0 -or $d.Settings.RestartCount -ne 0 -or $d.Settings.MultipleInstances -ne 2 -or [string]$d.Settings.ExecutionTimeLimit -cne $env:COTAL_UPDATE_LIMIT -or -not $d.Settings.AllowDemandStart){throw 'registered automatic update task differs from receipt'}; " +
    (operation === "disable" ? "$t[0].Enabled=$false; " : operation === "delete" ? "if($t[0].GetInstances(0).Count -ne 0 -or $t[0].State -notin @(1,3)){throw 'update task still has custody'}; $f.DeleteTask($env:COTAL_UPDATE_TASK,0); '{\"present\":false}';exit 0; " : "") +
    "ConvertTo-Json -Compress -InputObject @{present=$true;state=[int]$t[0].State;instances=[int]$t[0].GetInstances(0).Count;enabled=[bool]$t[0].Enabled}";
  const result = JSON.parse(powershell(script, { COTAL_UPDATE_TASK: r.name, COTAL_UPDATE_COMMAND: r.argv[0]!, COTAL_UPDATE_ARGUMENTS: r.argv.slice(1).map(windowsArgument).join(" "), COTAL_UPDATE_DIRECTORY: homeCotalDir(), COTAL_UPDATE_SID: win32ProcessBinding().userSid(),
    // A receipt written before limits existed registered its task with no execution limit.
    COTAL_UPDATE_LIMIT: r.limitMs === undefined ? WINDOWS_TASK_NO_LIMIT : windowsTaskLimit(r.limitMs) })) as Task;
  if (result.present !== false && (result.present !== true || !Number.isInteger(result.state) || !Number.isInteger(result.instances))) throw new Error("Task Scheduler returned unknown automatic custody");
  return result;
}
function ownerAlive(r: WindowsUpdateReceipt): boolean {
  if (!r.owner) return false;
  const token = win32ProcessBinding().creationToken(r.owner.pid);
  if (token !== undefined) {
    if (token !== r.owner.start) return false;
    let pin;
    try {
      pin = win32ProcessBinding().pinProcess(r.owner.pid);
      return pin.token === r.owner.start && !pin.exited();
    } catch (error) {
      if (error instanceof Error && /\(Windows error 87\)/.test(error.message)) return false;
      throw error;
    } finally { pin?.close(); }
  }
  try { process.kill(r.owner.pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
  throw new Error("Windows automatic owner lifetime cannot be read");
}

/** Changes the attempt that status shows and puts the next one an hour out. The service repairs a missing or damaged attempt record by itself. */
function noteAttempt(change: (attempt: { failures: number; result?: unknown; checkRefusal?: unknown }) => object): void {
  const file = join(homeCotalDir(), "update-attempt.json");
  let attempt;
  try { attempt = JSON.parse(readLocalRecordSource(file, 64 * 1024, true)?.toString("utf8") ?? "null"); } catch { return; }
  if (!Number.isSafeInteger(attempt?.failures) || attempt.failures < 0) return;
  writeSecretFileAtomic(file, `${JSON.stringify({ ...attempt, ...change(attempt), next: Date.now() + UPDATE_HOUR_MS })}\n`);
}

/** Keeps the bytes of a damaged record under another name and says which. */
function setAside(path: string): void {
  const result = `A damaged record of the last automatic update was moved aside, to ${basename(setWindowsUpdateRecordAside(path))}.`;
  process.stderr.write(`daemon: ${result}\n`);
  noteAttempt(() => ({ checkRefusal: undefined, result }));
}

type Disposition = "absent" | "pending" | "paused" | "failed" | "completed";

/** Settles the last automatic update. A damaged record never holds the service or later updates up: it is moved aside once no helper runs,
 *  because a helper still writes its records when it ends, and one that hasn't started is refused without its receipt. */
export function cleanWindowsUpdate(): Disposition {
  for (let records = 4; ; records--) {
    try {
      readWindowsUpdatePause(); readWindowsActivation();
      return settleWindowsUpdate();
    } catch (error) {
      if (!(error instanceof DamagedWindowsUpdateRecord) || records === 0) throw error;
      if (!whileNoUpdateRuns(() => setAside(error.path))) return "pending";
    }
  }
}

/** What an update without a receipt left open. Nothing else would end it. */
function endLeftRecords(): Disposition {
  const activation = readWindowsActivation();
  if (activation?.activation !== "pending" && !readWindowsUpdatePause()) return "absent";
  return whileNoUpdateRuns(() => {
    if (activation?.activation === "pending") saveWindowsActivation({ ...activation, target: installedGenerationVersion(), activation: "interrupted", observedAt: Date.now() });
    writeSecretFileAtomic(pausePath(), "null\n");
  }) ? "absent" : "pending";
}

/** A helper that died before its job was empty pauses automatic installation until its own time is over, never manual admission.
 *  Windows ends the programs of a job with the job's last handle, which the helper alone held. */
function settleWindowsUpdate(): Disposition {
  const r = readWindowsUpdate();
  if (!r) return endLeftRecords();
  const bootId = win32ProcessBinding().bootId();
  // From a later start of a computer than this one: the home was copied or the computer restored.
  if (r.bootId > bootId) throw new DamagedWindowsUpdateRecord(receiptPath(), "receipt");
  const boot = windowsBootDisposition(r.bootId, bootId);
  // A live helper is left to the task's own execution limit and observed: past the deadline the
  // attempt settles as a counted failure once the helper is gone.
  const expired = handoffExpired(r.deadline);
  if (boot === "same" && ownerAlive(r)) return "pending";
  const fd = gate(r);
  let releaseUpdate: (() => void) | undefined;
  try {
    const current = readWindowsUpdate();
    if (!current || current.nonce !== r.nonce) throw new Error("Windows update custody changed during cleanup");
    task(current, "disable");
    const cleared = windowsUpdateManuallyCleared(current.nonce);
    // An undrained helper of this boot has not proved its job empty. The attempt stays paused until the deadline
    // and then settles below as a counted failure, under the lock that an updater would still hold.
    const undrained = current.owner !== undefined && !current.drained && boot === "same";
    if (undrained && !cleared && current.deadline !== undefined && !handoffExpired(current.deadline)) {
      writeSecretFileAtomic(pausePath(), `${JSON.stringify({ v: 1, nonce: current.nonce, bootId: current.bootId })}\n`);
      save({ ...current, revoked: true });
      return "paused";
    }
    // Never waits here for an update that waits for this service.
    if (installationWriter()) return "pending";
    releaseUpdate = claimUpdateClosureAccess(true);
    save({ ...current, revoked: true });
    const observed = task(current);
    if (observed.present && (observed.instances !== 0 || ![1, 3].includes(observed.state!))) return "pending";
    if (observed.present) task(current, "delete");
    if (task(current).present) throw new Error("Windows update task removal not confirmed");
    const activation = readWindowsActivation();
    if (activation?.nonce === current.nonce && activation.activation === "pending") {
      const target = cleared ? activation.source : installedGenerationVersion();
      saveWindowsActivation({ ...activation, target, activation: cleared ? "not-needed" : "interrupted", observedAt: Date.now() });
    }
    if (!current.done && !cleared) noteAttempt(attempt => {
      // The helper's own counted result, a refusal or its timeout, is kept: it says why the attempt ended.
      const result = expired && !undrained ? UPDATE_HANDOFF_TIMEOUT
        : attempt.failures > current.failures && typeof attempt.result === "string" && (attempt.result.startsWith("Windows automatic update refused:") || attempt.result === UPDATE_HANDOFF_TIMEOUT)
          ? attempt.result
          : `Windows automatic updater was interrupted${UPDATE_RETRY_SUFFIX}`;
      return { ...handoffAttemptResult(attempt, result, result.startsWith("Windows automatic update refused:")), failures: Math.max(attempt.failures, current.failures + 1) };
    });
    writeSecretFileAtomic(pausePath(), "null\n");
    rmSync(receiptPath()); rmSync(current.source);
    return current.done || cleared ? "completed" : "failed";
  } finally { releaseUpdate?.(); closeSync(fd); }
}

/** The automatic update's one-shot task, bounded by the hand-off limit its receipt records. */
export function renderAutomaticUpdateTask(sid: string, argv: readonly string[], home: string): Buffer {
  return renderWindowsUpdateTask(sid, argv, home, windowsTaskLimit(UPDATE_HANDOFF_LIMIT_MS));
}

/** A demand-only task under the signed-in user. `limit` is required so every caller states whether its task may be stopped for running long. */
export function renderWindowsUpdateTask(sid: string, argv: readonly string[], home: string, limit: string): Buffer {
  if (!/^PT(?:0S|[1-9]\d*M)$/.test(limit)) throw new Error("Windows task execution limit must be PT0S or a whole number of minutes");
  if (!/^S-1-[0-9]+(?:-[0-9]+)+$/.test(sid) || argv.length !== 4 || !/^(?:[A-Za-z]:\\|\\\\)/.test(argv[0]!) || !/^(?:[A-Za-z]:\\|\\\\)/.test(home) || argv.some(value => !value || /[\0\r\n%]/.test(value)) || /[\0\r\n%]/.test(home)) throw new Error("Windows update task needs a valid SID and absolute unchanged arguments");
  const text = `<?xml version="1.0" encoding="UTF-16"?><Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><RegistrationInfo><Description>Cotal one-shot automatic update</Description></RegistrationInfo><Triggers/><Principals><Principal id="Author"><UserId>${xmlText(sid)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>${limit}</ExecutionTimeLimit><AllowStartOnDemand>true</AllowStartOnDemand></Settings><Actions Context="Author"><Exec><Command>${xmlText(argv[0]!)}</Command><Arguments>${xmlText(argv.slice(1).map(windowsArgument).join(" "))}</Arguments><WorkingDirectory>${xmlText(home)}</WorkingDirectory></Exec></Actions></Task>`;
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  if (bytes.length > 64 * 1024) throw new Error("Windows update task source exceeds its byte limit");
  return bytes;
}
/** npm's own entry of the installation that this copy of Cotal belongs to. A version that an update put beside npm's package lies in the store
 *  next to it. The service and its helper read this from their own place, so the receipt keeps the form that every version can read. */
export function windowsInstalledEntry(own: string): string {
  const root = dirname(dirname(realpathSync(own))), generation = dirname(root), store = dirname(generation);
  if (basename(store) !== ".cotal-generations" || !/^[a-f0-9]{32}$/.test(basename(generation))) return own;
  return join(dirname(store), "node_modules", "cotal-ai", "dist", "cotal.js");
}

/** Bind the helper's npm destination to the invoked global package, never the service environment. */
export function windowsAutomaticPrefix(entry: string): string {
  const canonical = realpathSync(entry);
  const root = dirname(dirname(canonical));
  if (existsSync(join(root, "desktop-runtime.json")))
    throw new Error("Windows automatic update cannot run on the desktop app runtime");
  const modules = dirname(root);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const declared = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.cotal;
  if (basename(root) !== "cotal-ai" || basename(modules) !== "node_modules" || pkg.name !== "cotal-ai"
    || typeof declared !== "string" || realpathSync(join(root, declared)) !== canonical
    || canonical !== realpathSync(join(root, "dist", "cotal.js")))
    throw new Error("Windows automatic update cannot identify its installed global CLI prefix");
  return realpathSync(dirname(modules));
}

/** With `restoreOnly` the helper puts back the version that an interrupted update was replacing, and installs nothing new. */
export function startWindowsUpdate(failures: number, restoreOnly = false): void {
  if (existsSync(fileURLToPath(new URL("../../desktop-runtime.json", import.meta.url))))
    throw new Error("Windows automatic update cannot run on the desktop app runtime");
  const prefix = windowsAutomaticPrefix(windowsInstalledEntry(fileURLToPath(new URL("../cotal.js", import.meta.url))));
  if (process.platform !== "win32" || daemonStartedByOwnedService(daemonPaths()).state !== "owned") throw new Error("Windows automatic update does not own its native daemon service");
  if (!["absent", "completed", "failed"].includes(cleanWindowsUpdate())) throw new Error(WINDOWS_INTERRUPTED_UPDATE);
  const nonce = randomBytes(16).toString("hex"), name = `cotal-update-${nonce}`;
  const argv = [process.execPath, fileURLToPath(new URL("./update-windows-runner.js", import.meta.url)), nonce, homeCotalDir()];
  const source = join(homeCotalDir(), `${name}.xml`), bytes = renderAutomaticUpdateTask(win32ProcessBinding().userSid(), argv, homeCotalDir());
  writeSecretFileCreateOnly(source, bytes);
  const keys = ["PATH", "HOME", "COTAL_HOME", "XDG_CONFIG_HOME", "TMPDIR", "npm_config_prefix", "npm_config_registry", "DO_NOT_TRACK", "COTAL_TELEMETRY", "COTAL_SKIP_CONNECTOR_SEED"];
  const env = Object.fromEntries(keys.filter(key => key !== "npm_config_prefix" && process.env[key] !== undefined).map(key => [key, process.env[key]!]));
  env.npm_config_prefix = prefix;
  if (restoreOnly) env.COTAL_UPDATE_WINDOWS_RESTORE_ONLY = "1";
  const limitMs = UPDATE_HANDOFF_LIMIT_MS;
  const r: WindowsUpdateReceipt = { v: 1, nonce, name, source, argv, env, sha256: digest(bytes), failures, bootId: win32ProcessBinding().bootId(), revoked: false, limitMs, deadline: handoffDeadline(limitMs) };
  save(r); assertSource(r);
  const fd = gate(r); closeSync(fd);
  execFileSync(system32("schtasks.exe"), ["/Create", "/TN", name, "/XML", source], { timeout: 20_000, windowsHide: true, stdio: "pipe" });
  if (!task(r).present) throw new Error("Windows updater task registration not confirmed");
  execFileSync(system32("schtasks.exe"), ["/Run", "/TN", name], { timeout: 20_000, windowsHide: true, stdio: "pipe" });
}

export function admitWindowsUpdate(nonce: string): { receipt: WindowsUpdateReceipt; release(): void; complete(done: boolean): void } {
  const r = readWindowsUpdate();
  if (process.platform !== "win32" || !r || nonce !== r.nonce || r.revoked || r.owner || JSON.stringify(process.argv) !== JSON.stringify(r.argv)) throw new Error("Windows automatic helper does not match an unused admission receipt");
  const fd = gate(r);
  try {
    const checked = readWindowsUpdate();
    if (!checked || checked.nonce !== nonce || checked.revoked || checked.owner) throw new Error("Windows automatic helper admission was revoked");
    if (windowsBootDisposition(r.bootId, win32ProcessBinding().bootId()) !== "same" || !task(r).present) throw new Error("Windows automatic helper task or boot changed");
    const start = win32ProcessBinding().creationToken(process.pid);
    if (!start) throw new Error("Windows automatic helper birth is unavailable");
    const owned = { ...r, owner: { pid: process.pid, start, bootId: r.bootId } };
    save(owned);
    return { receipt: owned, release: () => closeSync(fd), complete(done) { save({ ...owned, revoked: true, drained: true, done }); } };
  } catch (error) { closeSync(fd); throw error; }
}
