import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { windowsUserSid } from "@cotal-ai/seat";
import { windowsBindingHelper, type Win32ScheduledTask } from "@cotal-ai/workspace/local-observation";
import { readTask, system32, windowsArgument } from "./install-win32.js";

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

type Look = "inspect" | "start" | "disable" | "delete";
type Found = { present?: boolean; failure?: string } & Win32ScheduledTask;
type Helper = (program: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<{ stdout: string }>;

/** Look at the task and refuse one that isn't registered as this launch wrote it. `start` also needs one that can start, `disable` one that
 *  ended, and `delete` one that ended and can't start again. Without a task of this name there is no answer. */
export async function managerTask(task: ManagerTask, operation: Look, read: Helper = helper): Promise<Instance[] | undefined> {
  const refuse = (why: string) => new Error(`Windows Manager task ${operation} failed: ${why}`);
  const answer = await runManagerTaskHelper(operation, () => read(...windowsBindingHelper(readTask, task.name)));
  let found: Found | undefined;
  try { found = JSON.parse(answer) as Found; } catch { found = undefined; }
  if (found?.present === false) return;
  if (found?.present !== true) throw refuse(found?.failure ?? "Task Scheduler gave no usable answer");
  if (found.actions !== 1 || found.triggers !== 0 || found.userId !== windowsUserSid() || found.logonType !== 3 || found.runLevel !== 0 || found.restartCount !== 0 ||
      found.multipleInstances !== 2 || found.executionTimeLimit !== "PT0S" || found.allowDemandStart !== true) throw refuse("Manager task definition changed");
  if (found.actionType !== 0 || found.execute !== task.argv[0] || found.arguments !== task.argv.slice(1).map(windowsArgument).join(" ") || found.workingDirectory !== task.cwd)
    throw refuse("Manager task action changed");
  if (!Array.isArray(found.runs) || found.runs.some(run => !Number.isSafeInteger(run?.pid) || !Number.isSafeInteger(run.session) || !/^\{?[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}\}?$/i.test(run.id)))
    throw refuse("Unreadable Manager task instances");
  if (operation === "start" && (found.enabled !== true || found.runs.length)) throw refuse("Manager task is disabled or already running");
  if (operation === "disable" && (found.runs.length || !["Disabled", "Ready"].includes(found.state)) || operation === "delete" && (found.runs.length || found.state !== "Disabled"))
    throw refuse("Manager task still has custody");
  return found.runs.map(({ pid, id, session }) => ({ pid, invocation: id.replace(/[{}-]/g, "").toLowerCase(), session }));
}

const helper: Helper = (program, args, env) => exec(program, args, { windowsHide: true, timeout: 20_000, maxBuffer: 256 * 1024, env });
const schtasks = (operation: string, ...args: string[]) => runManagerTaskHelper(operation, () => helper(system32("schtasks.exe"), args));

export async function registerManagerTask(task: ManagerTask, source: string): Promise<void> {
  await schtasks("register", "/Create", "/TN", task.name, "/XML", source);
  if (!await managerTask(task, "start")) throw new Error("Manager task registration was not confirmed");
  await schtasks("launch", "/Run", "/TN", task.name);
}

/** Delete the task of a Manager that ended. It is turned off before the look that allows this, so nothing can start in between. */
export async function deleteManagerTask(task: ManagerTask): Promise<void> {
  if (!await managerTask(task, "disable")) return;
  await schtasks("disable", "/Change", "/TN", task.name, "/DISABLE");
  if (await managerTask(task, "delete")) await schtasks("delete", "/Delete", "/TN", task.name, "/F");
  if (await managerTask(task, "inspect")) throw new Error("Manager task removal was not confirmed");
}
