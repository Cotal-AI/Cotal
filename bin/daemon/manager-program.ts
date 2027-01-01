import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { daemonArgv } from "@cotal-ai/cli/self-exec";
import { executionIdentity } from "@cotal-ai/workspace";
import { homebrewNode } from "./homebrew-node.js";
import { retainedManagerRuntime } from "./manager-runtime-node.js";
import type { HostedManager } from "./protocol.js";

/** The program that hosted Managers run: the copy that is kept for them, or this one where none is kept. */
export async function managerProgram(independent: boolean, retain: (source: string, logicalEntry?: string) => Promise<string>): Promise<string[]> {
  const [node, ...argv] = daemonArgv(), entry = argv.pop()!, identity = executionIdentity();
  const source = dirname(dirname(identity?.loadedEntry ?? entry));
  const kept = await retainedManagerRuntime(source, entry, identity?.logicalEntry, independent, existsSync(join(source, "desktop-runtime.json")), retain);
  return [kept?.node ?? node!, ...argv, kept?.entry ?? entry];
}

/** The copy is made in seconds, or in minutes on a slow disk. */
const COPY_LIMIT_MS = 10 * 60_000;

/** Makes and checks the copy of the program in a helper thread, one at a time. When that takes too long, the starts that wait for it fail, and what is
 *  queued behind them goes on. The helper isn't ended: on a slow disk it still gets done, and one that hangs in the file system can't be ended. Until it
 *  has finished, no second one begins beside it. */
export function programCopies(home: string, helper = new URL("./manager-runtime-worker.js", import.meta.url), limit = COPY_LIMIT_MS) {
  let task: Promise<string> | undefined, overdue = false;
  const late = () => new Error("Cotal couldn't get the program that runs your agents ready in time. This computer's disk may be very slow or not answer");
  return (source: string, logicalEntry?: string): Promise<string> => {
    if (task) return task;
    if (overdue) return Promise.reject(late());
    let timer: ReturnType<typeof setTimeout>;
    return task = new Promise<string>((resolve, reject) => {
      const worker = new Worker(helper, { workerData: { home, source, logicalEntry, retainedPnpmRoot: executionIdentity()?.retainedPnpmRoot, fixedNode: homebrewNode(process.execPath) }, execArgv: [] });
      timer = setTimeout(() => { overdue = true; reject(late()); }, limit);
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => { overdue = false; reject(new Error(`desktop Manager runtime worker exited without a result (${code})`)); });
    }).finally(() => { clearTimeout(timer); task = undefined; });
  };
}

/** What a computer's first Manager waits for, done ahead: the connectors and the program. A start that comes meanwhile joins what runs. What
 *  fails here is left to that start, which does it again and says what went wrong. */
export function firstStart(wanted: () => boolean, connectors: () => Promise<void>, program: () => Promise<unknown>) {
  let running: Promise<void> | undefined;
  return {
    running: () => running,
    prepare(): void {
      if (running || !wanted()) return;
      running = connectors().then(async () => { if (wanted()) await program(); }).catch(() => {}).finally(() => { running = undefined; });
    },
  };
}

/** Say in `host.view` what its start waits for, as soon as that takes more than a moment. Mostly it doesn't, and then nothing is said. */
export async function named<T>(host: { view: HostedManager }, kind: "connectors" | "program", work: Promise<T>, changed: () => void): Promise<T> {
  const startedAt = new Date().toISOString();
  const timer = setTimeout(() => { host.view = { ...host.view, startupPhase: { kind, startedAt } }; changed(); }, 1_000);
  try { return await work; }
  finally {
    clearTimeout(timer);
    if (host.view.startupPhase?.kind === kind) { host.view = { ...host.view, startupPhase: undefined }; changed(); }
  }
}
