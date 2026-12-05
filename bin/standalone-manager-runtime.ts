import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { oneLine } from "@cotal-ai/core";
import { execCurrentProcess } from "@cotal-ai/seat";
import { acquireLockAsync, assertCotalHomeWriteProtection, holdStandaloneRuntime, homeCotalDir, MANAGER_SERVICE_READINESS_MS, pinConnectorConfig, STANDALONE_MANAGER_COPY_PROGRESS, type ExecutionIdentity } from "@cotal-ai/workspace";
import { retainedManagerRuntime } from "./daemon/manager-runtime-node.js";
import { cleanStandaloneCopies, standaloneRuntimeStore } from "./standalone-runtime-cleanup.js";

export function pinStandaloneConnectors(): string | undefined {
  try { pinConnectorConfig(); }
  catch (error) { return `The Manager could not keep its connector copy: ${oneLine(error instanceof Error ? error.message : String(error)).slice(0, 500)}`; }
}

/** Contained npm layouts use the same copier as independently hosted Managers. */
export async function retainStandaloneManager(identity: ExecutionIdentity | undefined): Promise<string | undefined> {
  if (process.platform !== "linux" || !identity || identity.hostedManagerHome || identity.daemonRuntimeHome) return;
  if (!identity.logicalEntry.endsWith("/lib/node_modules/cotal-ai/dist/cotal.js")) return;
  const source = dirname(dirname(identity.loadedEntry));
  try {
    if (existsSync(join(source, "desktop-runtime.json"))) return;
    const runtime = await retainedManagerRuntime(source, identity.loadedEntry, identity.logicalEntry, true, false, async () => {
      assertCotalHomeWriteProtection();
      const home = realpathSync(homeCotalDir());
      const store = standaloneRuntimeStore(home);
      // Leave half of the stock background readiness window for verification and initialization.
      const lock = await acquireLockAsync(join(store, ".standalone.lock"), { label: "standalone Manager runtime preparation", waitMs: MANAGER_SERVICE_READINESS_MS / 2 });
      try {
        const entry = await new Promise<string>((resolve, reject) => {
          const worker = new Worker(new URL("./daemon/manager-runtime-worker.js", import.meta.url), {
            workerData: { home, source, logicalEntry: identity.logicalEntry, standalone: true }, execArgv: [],
          });
          worker.on("message", message => {
            if (message?.copying === true) console.error(STANDALONE_MANAGER_COPY_PROGRESS);
            else resolve(message);
          });
          worker.once("error", reject);
          worker.once("exit", code => reject(new Error(`runtime preparation exited ${code}`)));
        });
        holdStandaloneRuntime(dirname(entry), "manager", process.pid);
        cleanStandaloneCopies(store);
        return entry;
      } finally { lock.release(); }
    });
    // Older update censuses match the canonical entry in kernel argv. The private launcher
    // consumes this coordinate before handing the arguments to the Manager CLI.
    if (runtime) execCurrentProcess([runtime.node, ...process.execArgv, runtime.entry, identity.logicalEntry, ...process.argv.slice(2)]);
  } catch (error) {
    const reason = oneLine(error instanceof Error ? error.message : String(error)).slice(0, 500);
    return `Manager is starting from the installation because its private runtime could not be prepared: ${reason}`;
  }
}
