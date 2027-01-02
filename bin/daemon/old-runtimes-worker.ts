/** The work of `clearOldRuntimes`, off the serving thread: a copy is a few hundred megabytes in thousands of files. */
import { parentPort, workerData } from "node:worker_threads";
import { removeOldRuntimes } from "./old-runtimes.js";

parentPort!.postMessage(removeOldRuntimes(workerData as { home: string; state: string; installed: string }));
