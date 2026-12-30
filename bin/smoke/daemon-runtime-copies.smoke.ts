/** One private runtime copy per version on Linux, and no copy depends on another. Runs the built retention worker. A helper that never answers holds
 *  nothing back for good; a stand-in helper shows that. */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, relative } from "node:path";
import { Worker } from "node:worker_threads";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { executionInventory } from "../cotal.js";
import { programCopies } from "../daemon/manager-program.js";

if (process.platform !== "linux") skipSuite("daemon runtime copies: Linux retention required");
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "drc-")));
const identity = new URL("../../packages/workspace/dist/execution-identity.js", import.meta.url).href;
let checks = 0;
const passed = (name: string) => { checks++; console.log(`daemon-runtime-copies: ${name} passed`); };

async function retain(home: string, source: string, service: boolean, preload?: string, appVersion?: string): Promise<string> {
  const worker = new Worker(new URL("../dist/daemon/manager-runtime-worker.js", import.meta.url), {
    execArgv: preload ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`] : [],
    workerData: { home, source, logicalEntry: join(source, "dist", "cotal.js"), ...(service ? { daemonRuntimeNode: process.execPath } : {}), ...(appVersion ? { appVersion } : {}) },
  });
  const [launcher] = await once(worker, "message") as [string];
  return launcher;
}

/** Every file of a copy with its inode, mode, change time and content. */
function files(copy: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      const info = lstatSync(path);
      found[relative(copy, path)] = [info.ino, info.mode.toString(8), info.nlink, info.mtimeMs, info.ctimeMs, createHash("sha256").update(readFileSync(path)).digest("hex")].join(" ");
    }
  };
  walk(copy);
  return found;
}

function packageFolder(name: string, desktop: boolean): string {
  const source = join(root, name);
  for (const folder of ["dist", "lib"]) mkdirSync(join(source, folder), { recursive: true, mode: 0o755 });
  const write = (path: string, text: string) => { writeFileSync(join(source, path), text); chmodSync(join(source, path), 0o644); };
  write("package.json", JSON.stringify({ name: "cotal-ai", version: "1.0.0", type: "module", bin: { cotal: "./dist/cotal.js" } }));
  write("dist/cotal.js", "");
  write("dist/cotal-program.js", `import { executionIdentity } from ${JSON.stringify(identity)};
import { version } from "../lib/version.js";
const running = executionIdentity();
console.log(version, running.hostedManagerHome ? "Manager" : running.daemonRuntimeHome ? "service" : "neither");
if (process.argv.includes("--wait")) process.stdin.once("data", async () => { console.log((await import("../lib/later.js")).later); process.exit(0); });
`);
  write("lib/version.js", `export const version = "first";\n`);
  write("lib/later.js", `export const later = "first, loaded later";\n`);
  if (desktop) write("desktop-runtime.json", "{}");
  return source;
}

const node = (launcher: string) => join(dirname(launcher), "cotal-node");
/** Every folder and file of a copy, and the folders above it, with who may use it. */
function protection(home: string, copy: string): string[] {
  const rows: string[] = [];
  const row = (path: string) => { const info = lstatSync(path); rows.push([relative(home, path), info.uid, (info.mode & 0o777).toString(8), info.isDirectory() ? "folder" : info.nlink].join(" ")); return info.isDirectory(); };
  const walk = (path: string) => { if (row(path)) for (const name of readdirSync(path).sort()) walk(join(path, name)); };
  for (const path of [home, join(home, "daemon"), dirname(copy)]) row(path);
  walk(copy);
  return rows;
}
function prints(launcher: string): string {
  const child = spawnSync(node(launcher), [launcher], { encoding: "utf8", timeout: 30_000 });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.trim();
}

/** A service or Manager that keeps running from its copy until it is asked to load another file of it. */
async function start(launcher: string): Promise<{ child: ChildProcess; load: () => Promise<string[]> }> {
  const child = spawn(node(launcher), [launcher, "--wait"], { stdio: ["pipe", "pipe", "inherit"] }), lines: string[] = [];
  child.stdout!.setEncoding("utf8").on("data", (text: string) => { lines.push(text.trim()); });
  await once(child.stdout!, "data");
  return { child, load: async () => { child.stdin!.write("load\n"); const [code] = await once(child, "close"); assert.equal(code, 0); return lines; } };
}

try {
  const home = join(root, "home"), store = join(home, "daemon", "daemon-runtimes");
  mkdirSync(home, { mode: 0o700 });
  const source = packageFolder("app", true);
  const service = await retain(home, source, true), first = dirname(service);
  const manager = await retain(home, source, false);
  assert.equal(dirname(manager), first);
  assert.deepEqual(readdirSync(join(home, "daemon")), ["daemon-runtimes"]);
  assert.equal(readdirSync(store).length, 1);
  assert.equal(prints(service), "first service");
  assert.equal(prints(manager), "first Manager");
  passed("the service and its Managers run from one copy of their version");
  assert.equal(await retain(home, source, true, undefined, "1.0.0"), service);
  passed("another version of an app that isn't the installed package runs on the Node of the service");

  // The same version in another home, with its Manager first.
  const otherHome = join(root, "other-home");
  mkdirSync(otherHome, { mode: 0o700 });
  const managerFirst = await retain(otherHome, source, false), made = files(dirname(managerFirst));
  const serviceSecond = await retain(otherHome, source, true), other = dirname(serviceSecond);
  assert.equal(dirname(managerFirst), other);
  assert.equal(relative(otherHome, other), relative(home, first));
  for (const [name, row] of Object.entries(made)) assert.equal(files(other)[name], row, name);
  assert.equal(prints(managerFirst), "first Manager");
  assert.equal(prints(serviceSecond), "first service");
  passed("the first one makes the copy and the second one uses it, in either order");

  const inventory = executionInventory(source, true);
  assert.equal(inventory.length, 6);
  for (const copy of [first, other]) assert.deepEqual(executionInventory(join(copy, "runtime")), inventory);
  const launchers = /(daemon|manager)-[a-f0-9]{64}\.mjs/;
  const [ours, theirs] = [protection(home, first), protection(otherHome, other)].map(rows => rows.map(row => row.replace(launchers, "$1.mjs")).sort());
  assert.deepEqual(ours, theirs);
  assert.ok(ours!.every(row => row.split(" ")[1] === String(process.getuid!())), "another account owns part of the copy");
  assert.equal(ours!.filter(row => / 700 folder$/.test(row)).length >= 4, true);
  assert.ok(ours!.every(row => (Number.parseInt(row.split(" ")[2]!, 8) & 0o022) === 0 && /^(?:folder|1)$/.test(row.split(" ")[3]!)), "another account can write to the copy, or a file has a second name");
  for (const folder of [first, store, join(home, "daemon")]) {
    chmodSync(folder, 0o750);
    try { for (const launcher of [service, manager]) assert.match(spawnSync(node(launcher), [launcher], { encoding: "utf8", timeout: 30_000 }).stderr, /outside the owning generation store/); }
    finally { chmodSync(folder, 0o700); }
  }
  passed("both orders give the same verified files and protection, and neither one starts from a folder others can read");

  for (const [stays, restarts, name] of [[manager, service, "service"], [service, manager, "Manager"]] as const) {
    const still = await start(stays);
    try {
      const before = files(first);
      assert.equal(await retain(home, source, restarts === service), restarts);
      assert.equal(prints(restarts), `first ${name}`);
      const again = await start(restarts);
      assert.deepEqual(await again.load(), [`first ${name}`, "first, loaded later"]);
      assert.deepEqual(files(first), before);
      assert.equal(still.child.exitCode, null);
      assert.deepEqual((await still.load())[1], "first, loaded later");
    } finally { still.child.kill("SIGKILL"); }
  }
  assert.equal(readdirSync(store).length, 1);
  passed("the service and a Manager each restart while the other still runs from the copy");

  const running = await start(service);
  try {
    const before = files(first);
    writeFileSync(join(source, "lib/version.js"), `export const version = "second";\n`);
    writeFileSync(join(source, "lib/later.js"), `export const later = "second, loaded later";\n`);

    // Publication fails after the staged files were written to and had their modes changed.
    await assert.rejects(retain(home, source, true, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
      const { renameSync } = fs;
      fs.renameSync = (from, to) => {
        if (!/daemon-runtimes\\/[a-f0-9]{64}$/.test(to)) return renameSync(from, to);
        for (const name of ["runtime/lib/later.js", "runtime/package.json", "cotal-node"]) { fs.chmodSync(from + "/" + name, 0o600); fs.writeFileSync(from + "/" + name, "changed while staged"); }
        throw new Error("fixture publication failure");
      };
      syncBuiltinESMExports();`), /fixture publication failure/);
    assert.deepEqual(readdirSync(store), [relative(store, first)]);
    assert.deepEqual(files(first), before);
    passed("a publication that fails leaves the running copy and nothing else");

    const next = await retain(home, source, true), second = dirname(next);
    assert.notEqual(second, first);
    const inodes = new Set(Object.values(files(first)).map(row => row.split(" ")[0]));
    for (const [name, row] of Object.entries(files(second))) assert.ok(!inodes.has(row.split(" ")[0]), name);
    assert.equal(prints(next), "second service");
    for (const name of Object.keys(files(second))) { chmodSync(join(second, name), 0o600); writeFileSync(join(second, name), "changed after publication"); }
    assert.deepEqual(files(first), before);
    passed("no write or mode change in a later copy reaches the running copy");

    assert.deepEqual(await running.load(), ["first service", "first, loaded later"]);
    assert.equal(prints(manager), "first Manager");
    passed("the earlier version still runs and loads its own files");
  } finally { running.child.kill("SIGKILL"); }

  const npmHome = join(root, "npm-home"), npm = packageFolder("npm", false);
  mkdirSync(npmHome, { mode: 0o700 });
  const npmService = await retain(npmHome, npm, true), npmManager = await retain(npmHome, npm, false);
  assert.equal(dirname(npmManager), dirname(npmService));
  assert.ok(!existsSync(join(npmHome, "daemon", "app-manager-runtimes")));
  assert.equal(lstatSync(node(npmService)).nlink, 1);
  assert.equal(prints(npmManager), "first Manager");
  passed("an npm installation keeps one copy per version too");

  // A stand-in helper: it notes each start, then answers, or hangs in the file system, where no thread can be ended.
  const helper = join(root, "helper.mjs"), begun = join(root, "begun"), pipe = join(root, "pipe");
  writeFileSync(helper, `import { appendFileSync, readFileSync } from "node:fs"; import { parentPort, workerData } from "node:worker_threads";
appendFileSync(${JSON.stringify(begun)}, workerData.source + "\\n"); if (workerData.source === "hangs") readFileSync(${JSON.stringify(pipe)}); parentPort.postMessage(workerData.source);
`);
  execFileSync("mkfifo", [pipe]);
  const starts = () => readFileSync(begun, "utf8").trim().split("\n"), said = /^Cotal couldn't get the program that runs your agents ready in time\. /;
  const copy = programCopies(root, pathToFileURL(helper), 1_500);
  assert.equal(await copy("first"), "first");
  assert.equal(await copy("second"), "second");
  const waiting = await Promise.allSettled([copy("hangs"), copy("another space")]);
  assert.ok(waiting.every(one => one.status === "rejected" && said.test((one.reason as Error).message)), JSON.stringify(waiting));
  passed("a helper that doesn't answer ends the starts that wait for it");

  await assert.rejects(copy("again"), { message: said });
  assert.deepEqual(starts(), ["first", "second", "hangs"]);
  closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
  await delay(1_000);
  assert.equal(await copy("later"), "later");
  passed("no second helper begins beside it, and once it has finished the next start works");
  assert.equal(checks, 11);
  console.log("daemon-runtime-copies: 11 checks passed");
} finally { rmSync(root, { recursive: true, force: true }); }
