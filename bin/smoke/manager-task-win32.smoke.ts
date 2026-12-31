/** The scheduled task of a hosted agent host in the real Task Scheduler: what the service accepts, what it refuses, and how it deletes one. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { windowsUserSid } from "@cotal-ai/seat";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { system32 } from "../daemon/install-win32.js";
import { processBirth } from "../daemon/lifetime.js";
import { deleteManagerTask, managerTask, registerManagerTask, type ManagerTask } from "../daemon/manager-host-win32-task.js";
import { WINDOWS_TASK_NO_LIMIT } from "../daemon/update-handoff-limit.js";
import { renderWindowsUpdateTask } from "../daemon/update-windows.js";

if (process.platform !== "win32") skipSuite("Windows' Task Scheduler is required");
if (process.env.GITHUB_ACTIONS !== "true") skipSuite("it registers tasks, so it needs a computer that is thrown away afterwards");

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cotal-manager-task-"))), made: string[] = [];
const { check, finish } = createSuite();
const schtasks = (...args: string[]) => spawnSync(system32("schtasks.exe"), args, { encoding: "utf8", windowsHide: true });
const known = (task: ManagerTask) => schtasks("/Query", "/TN", task.name).status === 0;
const refusal = (work: Promise<unknown>) => work.then(() => "", (error: Error) => error.message);
/** Windows PowerShell's own reading of the running instances. */
const windows = (task: ManagerTask) => JSON.parse(execFileSync(system32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
  `$s=New-Object -ComObject Schedule.Service;$s.Connect();ConvertTo-Json -Compress -InputObject @($s.GetFolder('\\').GetTask('${task.name}').GetInstances(0)|ForEach-Object{@{pid=[int]$_.EnginePID;invocation=([guid]$_.InstanceGuid).ToString('N');session=[int](Get-Process -Id $_.EnginePID).SessionId}})`],
  { encoding: "utf8", windowsHide: true })) as { pid: number; invocation: string; session: number }[];

/** The XML that a launch writes for this task. */
const written = (task: ManagerTask) => renderWindowsUpdateTask(windowsUserSid(), task.argv, task.cwd, WINDOWS_TASK_NO_LIMIT).toString("utf16le");
/** A task of this run and the file with its XML, which this can change. */
function described(what: string, change?: (xml: string) => string): { task: ManagerTask; source: string } {
  const task = { name: `cotal-manager-look-${process.pid}-${what}`, argv: [process.execPath, "-e", "setInterval(() => {}, 1000)", "a part with spaces, 'marks' & <signs>"], cwd: root };
  const source = join(root, `${what}.xml`), xml = change ? change(written(task)) : written(task);
  if (change && xml === written(task)) throw new Error(`${what} changes nothing in the task`);
  writeFileSync(source, Buffer.from(xml, "utf16le"));
  made.push(task.name);
  return { task, source };
}

try {
  const { task, source } = described("whole");
  check("a task that nobody registered has no answer, and there is nothing to delete", await managerTask(task, "inspect") === undefined && await deleteManagerTask(task) === undefined);

  await registerManagerTask(task, source);
  let runs = await managerTask(task, "inspect");
  for (const end = Date.now() + 20_000; !runs?.length && Date.now() < end; runs = await managerTask(task, "inspect")) await delay(100);
  check("a registered one runs, and its instance is told as Windows tells it", runs?.length === 1 && runs[0]!.session > 0 && JSON.stringify(Object.entries(runs[0]!).sort()) === JSON.stringify(Object.entries(windows(task)[0]!).sort()), { runs, windows: windows(task) });
  const birth = processBirth(runs![0]!.pid);
  check("one that runs is not deleted", /still has custody/.test(await refusal(deleteManagerTask(task))) && known(task) && birth !== undefined && processBirth(runs![0]!.pid) === birth);
  check("and not started a second time", /disabled or already running/.test(await refusal(managerTask(task, "start"))));

  const options = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require=${join(root, "missing.cjs")}`;
  try {
    check("options for Node that keep a program from starting don't reach a look", spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).status !== 0 && (await managerTask(task, "inspect"))?.length === 1);
  } finally { if (options === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = options; }

  schtasks("/End", "/TN", task.name);
  for (const end = Date.now() + 20_000; (await managerTask(task, "inspect"))?.length && Date.now() < end;) await delay(100);
  check("one that ended can start again", (await managerTask(task, "start"))?.length === 0);
  check("a look that allows the deletion needs it turned off first", /still has custody/.test(await refusal(managerTask(task, "delete"))));
  schtasks("/Change", "/TN", task.name, "/DISABLE");
  schtasks("/Run", "/TN", task.name);
  await delay(1000);
  check("one that is turned off starts no instance", (await managerTask(task, "delete"))?.length === 0 && /disabled or already running/.test(await refusal(managerTask(task, "start"))));
  await deleteManagerTask(task);
  check("one that ended is deleted", !known(task) && await managerTask(task, "inspect") === undefined);

  const changes: Record<string, [RegExp, (xml: string) => string]> = {
    trigger: [/definition changed/, xml => xml.replace("<Triggers/>", "<Triggers><LogonTrigger/></Triggers>")],
    logon: [/definition changed/, xml => xml.replace("InteractiveToken", "S4U")],
    level: [/definition changed/, xml => xml.replace("LeastPrivilege", "HighestAvailable")],
    policy: [/definition changed/, xml => xml.replace("IgnoreNew", "Parallel")],
    limit: [/definition changed/, xml => xml.replace("PT0S", "PT5M")],
    demand: [/definition changed/, xml => xml.replace("<AllowStartOnDemand>true", "<AllowStartOnDemand>false")],
    restarts: [/definition changed/, xml => xml.replace("</Settings>", "<RestartOnFailure><Interval>PT1M</Interval><Count>1</Count></RestartOnFailure></Settings>")],
    second: [/definition changed/, xml => xml.replace("</Actions>", "<Exec><Command>C:\\Windows\\System32\\where.exe</Command></Exec></Actions>")],
    command: [/action changed/, xml => xml.replace(/<Command>[^<]*/, "<Command>C:\\Windows\\System32\\where.exe")],
    words: [/action changed/, xml => xml.replace("</Arguments>", " more</Arguments>")],
    folder: [/action changed/, xml => xml.replace(/<WorkingDirectory>[^<]*/, "<WorkingDirectory>C:\\Windows")],
  };
  for (const [what, [why, change]] of Object.entries(changes)) {
    const other = described(what, change);
    const answer = schtasks("/Create", "/TN", other.task.name, "/XML", other.source);
    const said = [await refusal(managerTask(other.task, "inspect")), await refusal(deleteManagerTask(other.task))];
    check(`a task with another ${what} is neither used nor deleted`, answer.status === 0 && said.every(each => why.test(each)) && known(other.task), { answer, said });
  }

  const answers: Record<string, string> = { "no answer": "", "an answer without a task": "{}", "a failure": '{"failure":"Access is denied."}', "an empty value": "null" };
  for (const [what, stdout] of Object.entries(answers)) check(`${what} is never "absent"`, await refusal(managerTask(task, "inspect", async () => ({ stdout }))) !== "");
  check("a look that takes too long is refused", /did not finish/.test(await refusal(managerTask(task, "inspect", async () => { throw Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM", stderr: "" }); }))));
} finally {
  for (const name of made) { schtasks("/End", "/TN", name); schtasks("/Delete", "/TN", name, "/F"); }
  await delay(500);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
finish();
