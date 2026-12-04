import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { executionInventory, executionSha256, protectedExecutionEntry } from "../cotal.js";
import { protectExecutionCopy } from "../execution-copy-modes.js";
import { checkDir, ensureDir } from "./endpoint.js";

/** Verify and retain the runtime off the serving thread. A Manager's lazy imports and the
 * bearer commands it gives seats must keep working even if the installed app disappears. */
function retainAppRuntime(home: string, source: string): string {
  const inventory = (root: string, installedSource = false) => {
    if (!lstatSync(root).isDirectory()) throw new Error("the Cotal app runtime is not a real directory");
    return JSON.stringify(executionInventory(root, installedSource));
  };
  const expected = inventory(source, true);
  protectedExecutionEntry(process.execPath);
  const nodeHash = executionSha256(readFileSync(process.execPath));
  const store = join(home, "daemon", "app-manager-runtimes");
  checkDir(dirname(store));
  ensureDir(store);
  const retained = join(store, executionSha256(`${nodeHash}\n${expected}`));
  const verify = (root: string): void => {
    checkDir(root);
    const node = join(root, "cotal-node");
    protectedExecutionEntry(node);
    if (!lstatSync(node).isFile() || executionSha256(readFileSync(node)) !== nodeHash || inventory(join(root, "runtime")) !== expected)
      throw new Error("the retained Cotal app runtime differs from the installed app");
  };
  if (!existsSync(retained)) {
    const staging = mkdtempSync(join(store, ".copy-"));
    try {
      const runtime = join(staging, "runtime");
      cpSync(source, runtime, { recursive: true, verbatimSymlinks: true });
      protectExecutionCopy(runtime, false);
      const node = join(staging, "cotal-node");
      copyFileSync(process.execPath, node);
      chmodSync(node, 0o700);
      verify(staging);
      if (inventory(source, true) !== expected) throw new Error("The installed Cotal runtime changed while it was being retained");
      // A seat may still use this bearer command. Never replace a published copy.
      try { renameSync(staging, retained); }
      catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        verify(retained);
      }
    } finally { rmSync(staging, { recursive: true, force: true }); }
  } else verify(retained);
  return retained;
}

function retainCliRuntime(home: string, source: string, logicalEntry: string): string {
  const retained = retainAppRuntime(home, source);
  const loadedEntry = join(retained, "runtime", "dist", "cotal.js");
  const launcher = `Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), {value:Object.freeze(${JSON.stringify({ logicalEntry, launchEntry: logicalEntry, loadedEntry, hostedManagerHome: home })})});
Object.defineProperty(globalThis, Symbol.for('cotal.execution.started'), {value:true});
process.argv[1] = ${JSON.stringify(loadedEntry)};
await import('./runtime/dist/cotal-program.js');\n`;
  const file = join(retained, `manager-${executionSha256(launcher)}.mjs`);
  if (!existsSync(file)) writeSecretFileAtomic(file, launcher);
  protectedExecutionEntry(file);
  if (!lstatSync(file).isFile() || readFileSync(file, "utf8") !== launcher) throw new Error("The retained Manager launcher does not match the installation identity");
  return file;
}

const { home, source, logicalEntry } = workerData as { home: string; source: string; logicalEntry?: string };
parentPort!.postMessage(logicalEntry ? retainCliRuntime(home, source, logicalEntry) : retainAppRuntime(home, source));
