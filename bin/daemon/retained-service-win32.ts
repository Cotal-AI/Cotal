/** The Task Scheduler half of a service move that keeps its hosted Managers. Replacing a task's definition leaves its running instance alone. */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { windowsUserSid } from "@cotal-ai/seat";
import { readLocalRecordSource, win32ProcessBinding } from "@cotal-ai/workspace";
import { daemonServeArgv, type UnitReceipt } from "./install.js";
import { nativeRun } from "./install-native-run.js";
import { renderScheduledTask, scheduledTaskName, scheduledTaskService } from "./install-win32.js";
import { processBirth } from "./lifetime.js";
import type { MoveHost, ServiceProcess } from "./retained-service-host.js";

/** The service closes its work within 90 seconds. */
const END_MS = 95_000;
const task = scheduledTaskService(nativeRun);

/** The installed app's task starts a launcher, so the service can be a child of Task Scheduler's own process. */
function holds(engine: number, owner: ServiceProcess): boolean {
  const birth = processBirth(engine);
  if (!birth) return false;
  if (engine === owner.pid) return birth === owner.birth;
  const tree = win32ProcessBinding().processTree(engine, birth);
  try { return tree.some(row => row.pid === owner.pid && row.token === owner.birth && !row.exited()); }
  finally { for (const row of tree) row.close(); }
}

function assertSource(path: string, sha256: string): void {
  const bytes = readLocalRecordSource(path, 64 * 1024, true);
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("the recorded scheduled task definition changed");
}

/** Start an enabled task with no instance. Its one-minute trigger starts it as well. */
async function start(receipt: UnitReceipt): Promise<void> { task.startEnabled(receipt); }

export const windowsMoveHost: MoveHost = {
  mechanism: "scheduled-task",
  render: (_paths, home) => renderScheduledTask({ sid: windowsUserSid(), argv: daemonServeArgv(home), workingDirectory: homedir() }).text,
  assertRecorded(paths, home, receipt) {
    if (receipt.daemonHome !== home || receipt.unit !== scheduledTaskName(home, windowsUserSid()) || receipt.unitPath !== join(paths.state, "service-task.xml"))
      throw new Error("the recorded scheduled task is not this daemon home's");
    assertSource(receipt.unitPath, receipt.unitSha256);
  },
  assertSource,
  running(receipt, _source, owner) {
    const found = task.inspect(receipt);
    const [engine, ...more] = found.engines ?? [];
    return found.present && found.enabled && engine !== undefined && !more.length && holds(engine, owner) ? { id: String(engine) } : undefined;
  },
  publish: (receipt, known) => task.replace(receipt, known),
  undisturbed(receipt, source, owner, run) { return this.running(receipt, source, owner)?.id === run.id; },
  async end(commit, sent, receipt, owner, run) {
    await commit(sent);
    const deadline = Date.now() + END_MS;
    while (processBirth(owner.pid) === owner.birth || task.inspect(receipt).engines?.includes(Number(run.id))) {
      if (Date.now() >= deadline) return false;
      await delay(250);
    }
    return true;
  },
  start,
  clear: (receipt, known) => task.clear(receipt, known),
  restart: (_paths, _home, receipt) => start(receipt),
  // The registered task is compared with the recorded definition, and the service refuses to start from another one.
  runsRecorded(_paths, _home, receipt, source, owner) { return this.running(receipt, source, owner) !== undefined; },
};
