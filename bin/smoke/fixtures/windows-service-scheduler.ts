import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

interface ServiceTask {
  unit: string;
  sid: string;
  execute: string;
  arguments: string;
  workingDirectory: string;
}

interface SchedulerState {
  /** False once the task is deleted. */
  present: boolean;
  enabled: boolean;
  instances: number;
  mutations: string[];
  /** Refuse Run. A function runs first: what happens while the start is under way. */
  failRun?: boolean | (() => void);
  onRun?: () => void;
  /** What Task Scheduler does at End. Without it, End fails the cell. */
  end?: () => void;
  /** Fail one read of the task, the first after this action. */
  failReadAfter?: "/ENABLE" | "/Run";
  failedReads: number;
}

/** Record only the suite's Scheduler calls. Other native operations, including ACL reads, stay real. */
export async function withTaskScheduler<T>(task: ServiceTask, run: (state: SchedulerState) => T | Promise<T>, updater?: string): Promise<T> {
  const originalSpawn = childProcess.spawnSync;
  const originalExec = childProcess.execFileSync;
  const state: SchedulerState = { present: true, enabled: true, instances: 1, mutations: [], failedReads: 0 };
  let updaterPresent = true;
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "", signal: null, pid: 1, output: [] });
  const refused = (stderr: string) => ({ ...ok(), status: 1, stderr });
  childProcess.spawnSync = ((file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    switch (basename(file).toLowerCase()) {
      case basename(process.execPath).toLowerCase(): {
        const name = JSON.parse(args.at(-1)!) as string | null;
        if (name === null) return ok(JSON.stringify({ sid: task.sid }));
        assert.equal(name, task.unit);
        if (state.failReadAfter && state.mutations.at(-1) === state.failReadAfter) {
          state.failReadAfter = undefined;
          state.failedReads++;
          return refused("fixture could not read the task");
        }
        if (!state.present) return ok(JSON.stringify({ present: false }));
        return ok(JSON.stringify({ present: true, enabled: state.enabled, instances: state.instances,
          state: state.instances ? "Running" : state.enabled ? "Ready" : "Disabled",
          actions: 1, execute: task.execute, arguments: task.arguments, workingDirectory: task.workingDirectory,
          userId: task.sid, logonType: 3, runLevel: 0 }));
      }
      case "schtasks.exe": {
        assert.equal(args[1], "/TN");
        assert.equal(args[2], task.unit);
        const action = args[0] === "/Change" ? args[3] : args[0];
        assert.ok(action);
        state.mutations.push(action);
        if (action === "/DISABLE") state.enabled = false;
        else if (action === "/ENABLE") state.enabled = true;
        else if (action === "/Run") {
          if (typeof state.failRun === "function") state.failRun();
          if (state.failRun) return refused("fixture refused the native Run");
          state.instances = 1;
          state.onRun?.();
        }
        else if (action === "/Delete") state.present = false;
        else if (action === "/Create") { state.present = true; state.enabled = true; state.instances = 0; }
        else if (action === "/End" && state.end) state.end();
        else if (action === "/End") throw new Error("fixture kept the old lifetime alive at Task Scheduler End");
        else assert.fail("unexpected daemon task mutation");
        return ok();
      }
      case "taskkill.exe": return Reflect.apply(originalSpawn, childProcess, [file, args, options]);
      default: assert.fail("unexpected native service tool");
    }
  }) as unknown as typeof childProcess.spawnSync;
  childProcess.execFileSync = ((file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    if (basename(file).toLowerCase() !== "powershell.exe" || !options?.env?.COTAL_UPDATE_TASK)
      return Reflect.apply(originalExec, childProcess, [file, args, options]);
    assert.equal(options.env.COTAL_UPDATE_TASK, updater);
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    if (script.includes("$f.DeleteTask(")) updaterPresent = false;
    return JSON.stringify(updaterPresent ? { present: true, enabled: false, instances: 0, state: 1 } : { present: false });
  }) as typeof childProcess.execFileSync;
  syncBuiltinESMExports();
  try { return await run(state); }
  finally {
    childProcess.spawnSync = originalSpawn;
    childProcess.execFileSync = originalExec;
    syncBuiltinESMExports();
  }
}
