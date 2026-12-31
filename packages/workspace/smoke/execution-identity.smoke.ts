import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bearerEntryArgv, executionIdentity, logicalExecutionEntry } from "../src/execution-identity.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "execution-identity-")));
const key = Symbol.for("cotal.execution.identity");
const installed = join(root, "prefix/lib/node_modules/cotal-ai");
const loaded = join(root, "prefix/lib/.cotal-generations", "a".repeat(32), "cotal-ai");
const lay = (path: string): void => {
  mkdirSync(join(path, "dist"), { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "./dist/cotal.js" } }));
  writeFileSync(join(path, "dist/cotal.js"), "");
};
const posix = process.platform === "linux" || process.platform === "darwin";
try {
  assert.equal(executionIdentity(), undefined);
  assert.ok(process.execArgv.length, "this suite runs under a loader, so there is a Node flag to pass on or not");
  assert.deepEqual(bearerEntryArgv(), [process.execPath, ...process.execArgv, realpathSync(process.argv[1]!)], "a source checkout keeps its loader and its entry");
  lay(installed);
  lay(loaded);
  const logicalEntry = join(installed, "dist/cotal.js"), loadedEntry = join(loaded, "dist/cotal.js");
  Reflect.set(globalThis, key, Object.freeze({ logicalEntry, loadedEntry }));
  assert.equal(logicalExecutionEntry(), logicalEntry);
  assert.equal(executionIdentity()?.loadedEntry, loadedEntry);
  const renewal = bearerEntryArgv();
  assert.deepEqual(renewal, [process.execPath, logicalEntry], "an installed Cotal names its installed entry and no Node flag");
  if (posix) {
    // The folder that this process works in is gone.
    const before = process.cwd(), away = join(root, "away");
    mkdirSync(away);
    process.chdir(away);
    rmSync(away, { recursive: true });
    try {
      assert.throws(() => process.cwd());
      assert.deepEqual(bearerEntryArgv(), renewal, "the working folder is not read");
    } finally { process.chdir(before); }
    // A hosted Manager runs with the Node and the entry of one private copy, and names both.
    const home = join(root, "home"), store = join(home, "daemon/app-manager-runtimes"), copy = join(store, "b".repeat(64)), runtime = join(copy, "runtime"), node = join(copy, "cotal-node");
    lay(runtime);
    for (const directory of [home, join(home, "daemon"), store, copy]) chmodSync(directory, 0o700);
    copyFileSync(process.execPath, node, constants.COPYFILE_FICLONE);
    chmodSync(node, 0o700);
    const identity = { logicalEntry, launchEntry: logicalEntry, loadedEntry: join(runtime, "dist/cotal.js"), hostedManagerHome: home };
    const child = spawnSync(node, [...process.execArgv, "--input-type=module", "-e", `Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze(${JSON.stringify(identity)}) });
const { bearerEntryArgv } = await import(${JSON.stringify(new URL("../src/execution-identity.ts", import.meta.url).href)});
process.stdout.write(JSON.stringify(bearerEntryArgv()));`], { encoding: "utf8", timeout: 60_000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), [node, identity.loadedEntry], "Node and entry come from the same private copy");
  }
  Reflect.set(globalThis, key, { logicalEntry, loadedEntry });
  assert.throws(executionIdentity, /invalid execution identity/);
  Reflect.set(globalThis, key, Object.freeze({ logicalEntry, loadedEntry: logicalEntry.replace("cotal.js", "other.js") }));
  assert.throws(executionIdentity);
  Reflect.set(globalThis, key, Object.freeze({ logicalEntry: loadedEntry, loadedEntry: logicalEntry }));
  assert.throws(executionIdentity, /outside the owning generation store/);
  rmSync(join(loaded, ".."), { recursive: true });
  assert.ok(!existsSync(loadedEntry) && renewal.every(path => existsSync(path)), "the renewal command outlives the kept version's folder");
  console.log(`execution identity: missing, logical/loaded, unfrozen, undeclared and escaping entries checked; renewal command of a checkout and of an installed Cotal checked${posix ? ", also without a working folder and from a hosted Manager's private copy" : " (NOT REACHED here: without a working folder, from a private copy)"}`);
} finally {
  Reflect.deleteProperty(globalThis, key);
  rmSync(root, { recursive: true, force: true });
}
