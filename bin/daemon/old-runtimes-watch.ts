import { dirname } from "node:path";
import { Worker } from "node:worker_threads";
import { logicalExecutionEntry } from "@cotal-ai/workspace";
import type { DaemonPaths } from "./endpoint.js";
import type { RuntimeCleanUp } from "./old-runtimes.js";

/** Not in the first minutes of a service, when its Managers start and an update may still go back. */
const FIRST_MS = 5 * 60_000, DAILY_MS = 86_400_000, AGAIN_MS = 3_600_000;

/** What a pass did, in one line for the service's log. */
export function cleanUpLine({ removed, kept, stopped }: RuntimeCleanUp): string | undefined {
  if (stopped !== undefined) return `daemon: old copies of Cotal were left as they are: ${stopped}`;
  const stays = kept.map(({ version, reason }) => `${version} (${reason})`).join(", ");
  if (removed.length) return `daemon: removed the old copies of Cotal ${removed.join(", ")}${stays ? `. Kept: ${stays}` : ""}`;
  return kept.length > 1 ? `daemon: no old copy of Cotal could be removed. Kept: ${stays}` : undefined;
}

/** The service keeps a private copy of each version of Cotal that it runs. This removes the ones that nothing uses any more, once a day. On macOS and Windows
 *  only the Managers run from copies, and `version` is the service's own. */
export function clearOldRuntimes(paths: DaemonPaths, home: string, log: (line: string) => void, version?: string): { readonly close: () => void } {
  const entry = logicalExecutionEntry();
  let timer: ReturnType<typeof setTimeout> | undefined, closed = false, said: string | undefined;
  const again = (ms: number) => { if (!closed) timer = setTimeout(() => { void look(dirname(dirname(entry!))); }, ms).unref(); };
  const look = async (installed: string) => {
    const done = await new Promise<RuntimeCleanUp>((resolve, reject) => {
      const worker = new Worker(new URL("./old-runtimes-worker.js", import.meta.url), { workerData: { home, state: paths.state, installed, version }, execArgv: [] });
      worker.unref();
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", code => reject(new Error(`the look at them ended without a result (${code})`)));
    }).catch((error: Error): RuntimeCleanUp => ({ removed: [], kept: [], stopped: error.message }));
    const line = cleanUpLine(done);
    if (line && line !== said) log(line);
    said = line;
    again(done.stopped === undefined ? DAILY_MS : AGAIN_MS);
  };
  if (entry) again(FIRST_MS);
  return { close: () => { closed = true; clearTimeout(timer); } };
}
