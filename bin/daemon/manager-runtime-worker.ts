import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { executionInventory, executionSha256, protectedExecutionEntry } from "../cotal.js";
import { protectExecutionCopy } from "../execution-copy-modes.js";
import { appNode } from "./app-node.js";
import { checkDir, ensureDir } from "./endpoint.js";
import { homebrewNode } from "./homebrew-node.js";
import { retainedManagerNode } from "./manager-runtime-node.js";
import { cloneTree, copyPnpmRuntime, pnpmRuntimeRoot, readPnpmRuntime } from "./pnpm-runtime.js";

function nodeRuntimeSource(source: string, installedCli: boolean, appVersion?: string): string {
  // Another version of the app runs on the Node that its own package brought, not on the one of the version before.
  const brought = appVersion === undefined ? undefined : appNode(source, appVersion);
  if (brought) return brought.path;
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

function pnpmInventory(root: string): string {
  return JSON.stringify(executionInventory(root).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function pnpmKey(nodeHash: string, root: string, source: string, inventory: string): string {
  return executionSha256(`${nodeHash}\n${relative(root, source)}\n${inventory}`);
}

/** Verify and retain the runtime off the serving thread. A Manager's lazy imports and the
 * bearer commands it gives seats must keep working even if the installed app disappears.
 * With `fixedNode` they run on Homebrew's own Node.js, which needs the files around it, so no copy of it is made. */
function retainAppRuntime(home: string, source: string, storeName = "app-manager-runtimes", installedCli = false, pnpmRoot?: string, appVersion?: string, fixedNode?: string): string {
  const inventory = (root: string, installedSource = false) => {
    if (!lstatSync(root).isDirectory()) throw new Error("the Cotal app runtime is not a real directory");
    return pnpmRoot ? pnpmInventory(root) : JSON.stringify(executionInventory(root, installedSource));
  };
  const pnpm = pnpmRoot ? readPnpmRuntime(pnpmRoot, source) : undefined;
  const expected = pnpm?.inventory ?? inventory(source, true);
  const nodeSource = fixedNode === undefined ? nodeRuntimeSource(source, installedCli, appVersion) : undefined;
  const nodeHash = executionSha256(nodeSource === undefined ? fixedNode! : readFileSync(nodeSource));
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
  const key = pnpmRoot ? pnpmKey(nodeHash, pnpmRoot, source, expected) : executionSha256(`${nodeHash}\n${expected}`);
  const retained = join(store, process.platform === "win32" ? key.slice(0, 24) : key);
  const verify = (root: string): void => {
    checkDir(root);
    const node = retainedManagerNode(root);
    if (nodeSource !== undefined) protectedExecutionEntry(node);
    const right = nodeSource === undefined ? homebrewNode(fixedNode!) === fixedNode : lstatSync(node).isFile() && executionSha256(readFileSync(node)) === nodeHash;
    if (!right || inventory(join(root, "runtime")) !== expected)
      throw new Error("the retained Cotal app runtime differs from the installed app");
  };
  if (!existsSync(retained)) {
    const staging = mkdtempSync(join(store, ".copy-"));
    try {
      if (process.platform === "win32") mkSecretDir(staging);
      const runtime = join(staging, "runtime");
      if (pnpmRoot && pnpm) copyPnpmRuntime(pnpmRoot, runtime, pnpm.instances);
      else cloneTree(source, runtime);
      protectExecutionCopy(runtime, false);
      if (nodeSource !== undefined) {
        const node = retainedManagerNode(staging);
        copyFileSync(nodeSource, node, constants.COPYFILE_FICLONE);
        chmodSync(node, 0o700);
      }
      verify(staging);
      if ((pnpmRoot ? readPnpmRuntime(pnpmRoot, source).inventory : inventory(source, true)) !== expected)
        throw new Error("The installed Cotal runtime changed while it was being retained");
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

function reusePnpmRuntime(root: string, source: string): string {
  const retained = dirname(root), node = retainedManagerNode(retained);
  checkDir(dirname(retained));
  checkDir(retained);
  checkDir(root);
  protectedExecutionEntry(node);
  if (!lstatSync(node).isFile() || pnpmKey(executionSha256(readFileSync(node)), root, source, pnpmInventory(root)) !== basename(retained))
    throw new Error("the retained pnpm runtime differs from its verified inventory");
  return retained;
}

function retainCliRuntime(home: string, source: string, logicalEntry: string, daemonRuntimeNode?: string, retainedPnpmRoot?: string, appVersion?: string, fixedNode?: string): string {
  const pnpmRoot = retainedPnpmRoot ?? pnpmRuntimeRoot(source);
  // A Linux service and its Managers run the same version from the same copy.
  const store = daemonRuntimeNode || process.platform === "linux" ? "daemon-runtimes" : "app-manager-runtimes";
  // The native owner already prepared the initial worker's store. Reverify the private
  // tree against its content address without rediscovering or copying the same closure.
  const retained = retainedPnpmRoot && dirname(dirname(retainedPnpmRoot)) === join(home, "daemon", store)
    ? reusePnpmRuntime(retainedPnpmRoot, source) : retainAppRuntime(home, source, store, !existsSync(join(source, "desktop-runtime.json")), pnpmRoot, appVersion, fixedNode);
  const runtime = join(retained, "runtime");
  const loadedEntry = join(runtime, pnpmRoot ? relative(pnpmRoot, source) : "", "dist", "cotal.js");
  const program = relative(retained, join(dirname(loadedEntry), "cotal-program.js")).split(sep).map(encodeURIComponent).join("/");
  const launcher = `Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), {value:Object.freeze(${JSON.stringify({ logicalEntry, launchEntry: logicalEntry, loadedEntry, ...(pnpmRoot ? { retainedPnpmRoot: runtime } : {}), ...(daemonRuntimeNode ? { daemonRuntimeHome: home, daemonRuntimeNode } : { hostedManagerHome: home }) })})});
Object.defineProperty(globalThis, Symbol.for('cotal.execution.started'), {value:true});
process.argv[1] = ${JSON.stringify(loadedEntry)};
await import(${pnpmRoot ? JSON.stringify(`./${program}`) : "'./runtime/dist/cotal-program.js'"});\n`;
  const key = executionSha256(launcher);
  const file = join(retained, `${daemonRuntimeNode ? "daemon" : "manager"}-${process.platform === "win32" ? key.slice(0, 24) : key}.mjs`);
  if (!existsSync(file)) writeSecretFileAtomic(file, launcher);
  protectedExecutionEntry(file);
  if (!lstatSync(file).isFile() || readFileSync(file, "utf8") !== launcher) throw new Error("The retained Manager launcher does not match the installation identity");
  return file;
}

const { home, source, logicalEntry, daemonRuntimeNode, retainedPnpmRoot, appVersion, fixedNode } = workerData as {
  home: string; source: string; logicalEntry?: string; daemonRuntimeNode?: string; retainedPnpmRoot?: string; appVersion?: string; fixedNode?: string;
};
parentPort!.postMessage(logicalEntry ? retainCliRuntime(home, source, logicalEntry, daemonRuntimeNode, retainedPnpmRoot, appVersion, fixedNode) : retainAppRuntime(home, source));
