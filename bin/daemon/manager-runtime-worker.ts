import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { claimGlobalNpmUpdateLock } from "@cotal-ai/workspace";
import { executionInventory, executionRecord, executionSha256, executionStore, protectedExecutionEntry } from "../cotal.js";
import { retainExecutionGeneration } from "../execution-store.js";
import { checkDir, ensureDir } from "./endpoint.js";

/** Verify and retain the runtime off the serving thread. A Manager's lazy imports and the
 * bearer commands it gives seats must keep working even if the installed app disappears. */
function retainAppRuntime(home: string, source: string): string {
  const inventory = (root: string) => {
    if (!lstatSync(root).isDirectory()) throw new Error("the Cotal app runtime is not a real directory");
    return JSON.stringify(executionInventory(root));
  };
  const expected = inventory(source);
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
      cpSync(source, join(staging, "runtime"), { recursive: true, verbatimSymlinks: true });
      const node = join(staging, "cotal-node");
      copyFileSync(process.execPath, node);
      chmodSync(node, 0o700);
      verify(staging);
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
  const installed = dirname(dirname(logicalEntry));
  const expected = JSON.stringify(executionInventory(source));
  const store = executionStore(installed);
  const selected = join(home, "daemon", `manager-runtime-${executionSha256(`${logicalEntry}\n${expected}`)}.json`);
  let generation: string | undefined;
  if (existsSync(selected)) {
    const saved = executionRecord(selected) as { id?: string };
    if (!saved.id || !/^[a-f0-9]{32}$/.test(saved.id)) throw new Error("Invalid retained Manager runtime record");
    generation = join(store, saved.id, "cotal-ai");
    if (JSON.stringify(executionInventory(generation)) !== expected) throw new Error("The retained Manager runtime no longer matches the installed source");
  }
  if (!generation) {
    // Independent Managers pin an owned copy even when the daemon itself loaded a staged release.
    const release = claimGlobalNpmUpdateLock(dirname(installed));
    try {
      const retained = retainExecutionGeneration(installed, source);
      generation = retained.root;
      writeSecretFileAtomic(selected, JSON.stringify({ id: retained.id }));
    } finally { release(); }
  }
  const loadedEntry = join(generation, "dist", "cotal.js");
  const launcher = `Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), {value:Object.freeze(${JSON.stringify({ logicalEntry, launchEntry: logicalEntry, loadedEntry })})});
Object.defineProperty(globalThis, Symbol.for('cotal.execution.started'), {value:true});
process.argv[1] = ${JSON.stringify(loadedEntry)};
await import('./cotal-ai/dist/cotal-program.js');\n`;
  // Keep the entry outside the verified package inventory, alongside inventory.json.
  const file = join(dirname(generation), "manager.mjs");
  if (!existsSync(file)) writeSecretFileAtomic(file, launcher);
  protectedExecutionEntry(file);
  if (!lstatSync(file).isFile() || readFileSync(file, "utf8") !== launcher) throw new Error("The retained Manager launcher does not match the installation identity");
  return file;
}

const { home, source, logicalEntry } = workerData as { home: string; source: string; logicalEntry?: string };
parentPort!.postMessage(logicalEntry ? retainCliRuntime(home, source, logicalEntry) : retainAppRuntime(home, source));
