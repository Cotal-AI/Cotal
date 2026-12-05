import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { executionInventory, executionSha256, protectedExecutionEntry } from "../cotal.js";
import { protectExecutionCopy } from "../execution-copy-modes.js";
import { checkDir, ensureDir } from "./endpoint.js";
import { retainedManagerNode } from "./manager-runtime-node.js";

function nodeRuntimeSource(installedCli: boolean): string {
  const node = process.execPath;
  const store = basename(dirname(dirname(node)));
  if (process.platform !== "linux" || !installedCli || store === "daemon-runtimes" || store === "app-manager-runtimes") {
    protectedExecutionEntry(node);
    return node;
  }
  // Linux prevents writes to the running executable. Use that inode so replacing a
  // package manager's directory entry cannot change the bytes we retain.
  const running = "/proc/self/exe";
  if (!statSync(running).isFile()) throw new Error(`unprotected execution entry: ${node}`);
  return running;
}

/** Verify and retain the runtime off the serving thread. A Manager's lazy imports and the
 * bearer commands it gives seats must keep working even if the installed app disappears. */
function retainAppRuntime(home: string, source: string, storeName = "app-manager-runtimes", installedCli = false): string {
  const inventory = (root: string, installedSource = false) => {
    if (!lstatSync(root).isDirectory()) throw new Error("the Cotal app runtime is not a real directory");
    return JSON.stringify(executionInventory(root, installedSource));
  };
  const expected = inventory(source, true);
  const nodeSource = nodeRuntimeSource(installedCli);
  const nodeHash = executionSha256(readFileSync(nodeSource));
  const store = join(home, "daemon", process.platform === "win32" ? "mr" : storeName);
  // An explicit daemon home already exists, but may not have its runtime parent yet.
  if (process.platform === "linux" && !lstatSync(dirname(store), { throwIfNoEntry: false })) {
    checkDir(home);
    ensureDir(dirname(store));
  } else checkDir(dirname(store));
  if (process.platform === "win32") {
    if (!existsSync(store)) mkSecretDir(store);
    checkDir(store);
  } else ensureDir(store);
  const key = executionSha256(`${nodeHash}\n${expected}`);
  const retained = join(store, process.platform === "win32" ? key.slice(0, 24) : key);
  const verify = (root: string): void => {
    checkDir(root);
    const node = retainedManagerNode(root);
    protectedExecutionEntry(node);
    if (!lstatSync(node).isFile() || executionSha256(readFileSync(node)) !== nodeHash || inventory(join(root, "runtime")) !== expected)
      throw new Error("the retained Cotal app runtime differs from the installed app");
  };
  if (!existsSync(retained)) {
    const staging = mkdtempSync(join(store, ".copy-"));
    try {
      if (process.platform === "win32") mkSecretDir(staging);
      const runtime = join(staging, "runtime");
      cpSync(source, runtime, { recursive: true, verbatimSymlinks: true });
      protectExecutionCopy(runtime, false);
      const node = retainedManagerNode(staging);
      copyFileSync(nodeSource, node);
      chmodSync(node, 0o700);
      verify(staging);
      if (inventory(source, true) !== expected) throw new Error("The installed Cotal runtime changed while it was being retained");
      // A seat may still use this bearer command. Never replace a published copy.
      try { renameSync(staging, retained); }
      catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") && !(process.platform === "win32" && existsSync(retained))) throw error;
        verify(retained);
      }
    } finally { rmSync(staging, { recursive: true, force: true }); }
  } else verify(retained);
  return retained;
}

function retainCliRuntime(home: string, source: string, logicalEntry: string, daemonRuntimeNode?: string): string {
  const retained = retainAppRuntime(home, source, daemonRuntimeNode ? "daemon-runtimes" : undefined, !existsSync(join(source, "desktop-runtime.json")));
  const loadedEntry = join(retained, "runtime", "dist", "cotal.js");
  const launcher = `Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), {value:Object.freeze(${JSON.stringify({ logicalEntry, launchEntry: logicalEntry, loadedEntry, ...(daemonRuntimeNode ? { daemonRuntimeHome: home, daemonRuntimeNode } : { hostedManagerHome: home }) })})});
Object.defineProperty(globalThis, Symbol.for('cotal.execution.started'), {value:true});
process.argv[1] = ${JSON.stringify(loadedEntry)};
await import('./runtime/dist/cotal-program.js');\n`;
  const key = executionSha256(launcher);
  const file = join(retained, `${daemonRuntimeNode ? "daemon" : "manager"}-${process.platform === "win32" ? key.slice(0, 24) : key}.mjs`);
  if (!existsSync(file)) writeSecretFileAtomic(file, launcher);
  protectedExecutionEntry(file);
  if (!lstatSync(file).isFile() || readFileSync(file, "utf8") !== launcher) throw new Error("The retained Manager launcher does not match the installation identity");
  return file;
}

const { home, source, logicalEntry, daemonRuntimeNode } = workerData as { home: string; source: string; logicalEntry?: string; daemonRuntimeNode?: string };
parentPort!.postMessage(logicalEntry ? retainCliRuntime(home, source, logicalEntry, daemonRuntimeNode) : retainAppRuntime(home, source));
