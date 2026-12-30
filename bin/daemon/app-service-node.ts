import { dirname } from "node:path";
import { Worker } from "node:worker_threads";
import { logicalExecutionEntry } from "@cotal-ai/workspace";
import { packagedApp } from "./app-node.js";
import { queryDaemon } from "./client.js";
import type { DaemonPaths } from "./endpoint.js";
import { daemonServeArgv } from "./install.js";
import type { DaemonStatus } from "./protocol.js";

const SOON = 2_000, LATER = 10 * 60_000;

/**
 * The service of the app from a Linux package starts with a copy of the Node that the package of that day brought. When this worker's version serves, the
 * start line gets the Node that its own package brought, for the next start. It is the step that `cotal update` takes for a service from npm, with the
 * same lock and checks. The service that runs isn't touched. When something is in the way, `notice` says it, and it is tried again later.
 */
export function followAppNode(paths: DaemonPaths, version: string, log: (line: string) => void): { readonly notice: () => string | undefined; readonly close: () => void } {
  const entry = logicalExecutionEntry(), root = entry && dirname(dirname(entry));
  let notice: string | undefined, timer: ReturnType<typeof setTimeout> | undefined, closed = false;
  const again = (ms: number) => { if (!closed) timer = setTimeout(() => { void look(); }, ms).unref(); };
  const work = (service: DaemonStatus) => new Promise<{ changed: boolean; said?: string }>((resolve, reject) => {
    const worker = new Worker(new URL("./app-service-node-worker.js", import.meta.url), { workerData: { root, version, state: paths.state, serve: daemonServeArgv(undefined),
      service: { pid: service.pid, acknowledgement: service.acknowledgement, anyServiceNode: service.anyServiceNode } }, execArgv: [] });
    worker.unref();
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`the check of its Node.js ended without a result (${code})`)));
  });
  const look = async () => {
    // Its answer names the version that serves. As long as that isn't this one, the service may still stay with the version before.
    const reply = await queryDaemon({ paths, timeoutMs: 5_000 }).catch(() => undefined);
    if (closed) return;
    if (!reply?.ok || reply.result.version !== version) return again(SOON);
    const { changed, said } = await work(reply.result).catch((error: Error) => ({ changed: false, said: error.message }));
    const before = notice;
    notice = changed || !said ? undefined : `${said[0]!.toUpperCase()}${said.slice(1)}`;
    if (said && (changed || notice !== before)) log(`daemon: ${said}`);
    if (notice) again(LATER);
  };
  if (root && packagedApp(root)) again(SOON);
  return { notice: () => notice, close: () => { closed = true; clearTimeout(timer); } };
}
