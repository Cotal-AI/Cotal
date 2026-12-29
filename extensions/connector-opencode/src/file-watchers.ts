import { Worker } from "node:worker_threads";

/** For an OpenCode 2.x server that only answers one read: it has no use for noticing file changes. */
export const NO_FILE_WATCHER = { OPENCODE_FILEWATCHER_DISABLE: "1" } as const;
export const FILE_WATCHERS_USED_UP = "Linux has no file watcher left for OpenCode on this computer. Your running agents and programs hold all that fs.inotify.max_user_instances allows. Stop some you no longer need, or raise that limit, then start the agent again";

const PROBE = `try { require("node:fs").watch("/").close(); }
catch (error) { require("node:worker_threads").parentPort.postMessage(error.code); }`;

/** Whether Linux refuses this user another inotify instance. OpenCode 2.x then waits for its first file watcher for good and
 *  answers nothing (measured on 2.6.7). Asked in a thread of its own, because Node keeps the instance it got for as long as the
 *  thread that asked runs. */
export async function fileWatchersUsedUp(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const probe = new Worker(PROBE, { eval: true });
  const refused = await new Promise<unknown>((resolve, reject) => {
    probe.once("message", resolve);
    probe.once("error", reject);
    probe.once("exit", () => resolve(undefined));
  });
  return refused === "EMFILE";
}
