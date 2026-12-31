/** One private runtime copy per version on Linux, and no copy depends on another. Old ones go when nothing uses them. Runs the built retention worker. A helper that never answers holds
 *  nothing back for good; a stand-in helper shows that. */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, join, relative } from "node:path";
import { Worker } from "node:worker_threads";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { connectorSetKey } from "@cotal-ai/workspace";
import { executionDescriptorPath, executionInventory } from "../cotal.js";
import { programCopies } from "../daemon/manager-program.js";
import { cleanUpLine } from "../daemon/old-runtimes-watch.js";
import { lookAtRuntimes, removeOldRuntimes, runningPrograms, type OldRuntimes, type Programs } from "../daemon/old-runtimes.js";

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

  // Five versions of an app, each installed for ten days. The service runs the last one.
  process.env.XDG_CONFIG_HOME = join(root, "config");
  const DAY = 86_400_000, now = Date.now(), oldHome = join(root, "old-home"), app = packageFolder("updated", true), state = join(oldHome, "daemon"), copiesOf = join(state, "daemon-runtimes");
  mkdirSync(oldHome, { mode: 0o700 });
  const named = (version: string, folder = app) => writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" } }));
  const install = async (version: string, daysAgo: number) => {
    named(version);
    const launcher = await retain(oldHome, app, true), at = (now - daysAgo * DAY) / 1000;
    for (const path of [node(launcher), dirname(launcher)]) utimesSync(path, at, at);
    return launcher;
  };
  const byVersion: Record<string, string> = {};
  for (const [at, version] of ["1.0.0", "2.0.0", "3.0.0", "4.0.0", "5.0.0"].entries()) byVersion[version] = await install(version, 60 - 10 * at);
  const key = (version: string) => basename(dirname(byVersion[version]!)), id = (version: string) => `daemon-runtimes/${key(version)}`;
  const nothing: Programs = { used: new Set(), chats: [] };
  const place = { home: oldHome, state, installed: app, node: node(byVersion["5.0.0"]!), now, programs: () => nothing, units: () => [] as string[], setups: () => [] as string[] };
  const why = (more: Partial<OldRuntimes> = {}) => Object.fromEntries([...lookAtRuntimes({ ...place, ...more })].map(([copy, reason]) => [copy.version ?? copy.key, reason]));
  const usual = { "1.0.0": undefined, "2.0.0": undefined, "3.0.0": undefined, "4.0.0": "it is the version before", "5.0.0": "the background service runs it" };
  assert.deepEqual(why(), usual);
  passed("a copy without any use can go; the one that runs and the version before stay");

  const note = join(root, "note.json"), record = join(state, "record.json"), set = join(root, "config", "cotal", "installs", connectorSetKey(join(app, "dist", "cotal.js")), "sets", "2.0.0");
  const alone = (reason: string, more?: Partial<OldRuntimes>) => assert.deepEqual(why(more), { ...usual, "2.0.0": reason });
  writeFileSync(note, JSON.stringify({ command: join(dirname(byVersion["2.0.0"]!), "cotal-node") }));
  alone("a program uses it", { programs: () => ({ ...nothing, used: new Set([id("2.0.0")]) }) });
  alone("a start line or an app's setup names it", { units: () => [note] });
  alone("a start line or an app's setup names it", { setups: () => [note, join(root, "absent.json")] });
  writeFileSync(record, readFileSync(note));
  alone("a start line or an app's setup names it");
  rmSync(record);
  alone("a chat from the time when it was installed is still open", { programs: () => ({ ...nothing, chats: [now - 45 * DAY] }) });
  mkdirSync(set, { recursive: true, mode: 0o700 });
  alone("a Manager or an agent started under it still runs, or its end could not be shown");
  rmSync(join(root, "config"), { recursive: true });
  named("2.0.0"); // The service still runs 5.0.0, which is the version before now.
  assert.deepEqual(why(), { ...usual, "2.0.0": "it is installed, or an update can go back to it", "4.0.0": undefined });
  named("5.0.0");
  assert.equal(why({ now: now - 35 * DAY })["2.0.0"], "it was replaced less than 7 days ago");
  assert.equal(why({ now: now - 35 * DAY })["1.0.0"], undefined);
  passed("each use alone keeps a copy");

  const damaged = join(dirname(byVersion["2.0.0"]!), "runtime", "package.json"), whole = readFileSync(damaged);
  writeFileSync(damaged, "{");
  assert.deepEqual(why(), { "1.0.0": undefined, "3.0.0": undefined, "4.0.0": usual["4.0.0"], "5.0.0": usual["5.0.0"], [key("2.0.0")]: "its version could not be read" });
  writeFileSync(damaged, whole);
  chmodSync(note, 0);
  assert.throws(() => why({ setups: () => [note] }), { message: `${note} could not be read` });
  const stopped = removeOldRuntimes({ ...place, setups: () => [note] });
  assert.deepEqual(stopped, { removed: [], kept: [], stopped: `${note} could not be read` });
  chmodSync(note, 0o600);
  passed("a copy whose version can't be read stays, and an unreadable setup keeps them all");

  // An installation by npm can go back to the version that its own record names.
  const npmRoot = "prefix/lib/node_modules/cotal-ai";
  mkdirSync(join(root, "prefix/lib/node_modules"), { recursive: true, mode: 0o755 });
  const byNpm = packageFolder(npmRoot, false);
  named("5.0.0", byNpm);
  assert.deepEqual(why({ installed: byNpm }), usual);
  mkdirSync(join(root, "prefix/lib/.cotal-generations"), { mode: 0o755 });
  const descriptor = executionDescriptorPath(byNpm);
  writeFileSync(descriptor, JSON.stringify({ v: 1, generation: { id: "a", version: "5.0.0" }, previous: { id: "b", version: "2.0.0" } }), { mode: 0o600 });
  assert.deepEqual(why({ installed: byNpm }), { ...usual, "2.0.0": "it is installed, or an update can go back to it", "4.0.0": undefined });
  named("1.0.0", byNpm); // The package folder keeps the version of the first installation.
  assert.deepEqual(why({ installed: byNpm }), { ...usual, "2.0.0": "it is installed, or an update can go back to it", "4.0.0": undefined });
  writeFileSync(descriptor, JSON.stringify({ v: 1, generation: { id: "a", version: "5.0.0" } }));
  assert.deepEqual(why({ installed: byNpm }), { ...usual, "1.0.0": "it is installed, or an update can go back to it", "4.0.0": undefined });
  writeFileSync(descriptor, "{");
  assert.throws(() => why({ installed: byNpm }), { message: "the installed version, or the one that an update can go back to, could not be read" });
  passed("the version that an update can go back to stays, and an unreadable record keeps them all");

  // A made-up /proc. The files of a program that can't be looked at have no mode.
  const proc = join(root, "proc"), me = process.getuid!(), boot = Math.floor((now - 100 * DAY) / 1000);
  const program = (pid: number, comm: string, { uid = me, cmdline = "", exe = "/usr/bin/other", closed = false } = {}) => {
    const folder = join(proc, String(pid));
    mkdirSync(folder, { recursive: true });
    const write = (file: string, text: string) => { writeFileSync(join(folder, file), text); if (closed) chmodSync(join(folder, file), 0); };
    symlinkSync(exe, join(folder, "exe")); symlinkSync("/", join(folder, "cwd"));
    for (const file of ["maps", "environ"]) write(file, "");
    write("cmdline", cmdline);
    writeFileSync(join(folder, "comm"), `${comm}\n`);
    writeFileSync(join(folder, "status"), `Name:\t${comm}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    writeFileSync(join(folder, "stat"), `${pid} (${comm}) S ${Array.from({ length: 18 }, () => "0").join(" ")} ${55 * 86_400 * 100} 0`);
  };
  mkdirSync(proc); writeFileSync(join(proc, "stat"), `cpu 0\nbtime ${boot}\n`);
  program(10, "ssh-agent", { closed: true });
  program(11, "bash", { cmdline: `/x/${id("1.0.0")}/cotal-node\0/x` });
  program(12, "node", { exe: `/x/daemon-runtimes/.aside-${key("3.0.0")}/cotal-node` });
  program(13, "claude");
  program(14, "MainThread", { uid: me + 1, closed: true, cmdline: id("4.0.0") });
  assert.deepEqual(runningPrograms(proc), { used: new Set([id("1.0.0"), id("3.0.0")]), chats: [(boot + 55 * 86_400) * 1000] });
  program(15, "MainThread", { closed: true });
  assert.equal(runningPrograms(proc).unread, "MainThread");
  assert.deepEqual(removeOldRuntimes({ ...place, programs: () => runningPrograms(proc) }), { removed: [], kept: [], stopped: "the program MainThread could not be looked at" });
  assert.equal(readdirSync(copiesOf).length, 5);
  passed("a program that can't be looked at keeps every copy only when it may be Cotal's");

  const untouched = files(copiesOf);
  let looks = 0;
  assert.deepEqual(removeOldRuntimes({ ...place, programs: () => ++looks === 1 ? nothing : { ...nothing, used: new Set(["1.0.0", "2.0.0", "3.0.0"].map(id)) } }).removed, []);
  assert.equal(looks, 2);
  assert.deepEqual(files(copiesOf), untouched);
  looks = 0;
  assert.throws(() => removeOldRuntimes({ ...place, programs: () => { if (++looks === 2) throw new Error("fixture"); return nothing; } }), /^Error: fixture$/);
  assert.deepEqual(files(copiesOf), untouched);
  writeFileSync(join(state, "service-repair.json"), "{}");
  assert.equal(removeOldRuntimes(place).stopped, "an update or a repair is not finished");
  rmSync(join(state, "service-repair.json"));
  assert.deepEqual(files(copiesOf), untouched);
  passed("a copy that gets used just then comes back unchanged, and an unfinished repair keeps them all");

  // Something lies where the last copy of a pass would be set aside: the ones before it come back at once.
  const obstacle = join(copiesOf, `.aside-${key("3.0.0")}`);
  assert.throws(() => removeOldRuntimes({ ...place, programs: () => { mkdirSync(join(obstacle, "x"), { recursive: true }); return nothing; } }), { syscall: "rename" });
  rmSync(obstacle, { recursive: true });
  assert.deepEqual(files(copiesOf), untouched);
  passed("a pass that can't set the last copy aside puts the others back");

  // The programs of this machine are read from here on. One of them runs from the first version.
  const busy = await start(byVersion["1.0.0"]!);
  try {
    renameSync(join(copiesOf, key("2.0.0")), join(copiesOf, `.gone-${key("2.0.0")}`)); // Cut off while it was being deleted, and after it was set aside.
    rmSync(join(copiesOf, `.gone-${key("2.0.0")}`, "runtime"), { recursive: true });
    renameSync(join(copiesOf, key("3.0.0")), join(copiesOf, `.aside-${key("3.0.0")}`));
    const { programs: _, ...real } = place, done = removeOldRuntimes(real);
    assert.deepEqual(done.removed, ["3.0.0"]);
    assert.deepEqual(done.kept, [{ version: "1.0.0", reason: "a program uses it" }, { version: "4.0.0", reason: usual["4.0.0"] }, { version: "5.0.0", reason: usual["5.0.0"] }]);
    assert.deepEqual(readdirSync(copiesOf).sort(), ["1.0.0", "4.0.0", "5.0.0"].map(key).sort());
    assert.deepEqual(await busy.load(), ["first service", "first, loaded later"]);
    assert.match(cleanUpLine(done)!, /^daemon: removed the old copies of Cotal 3\.0\.0\. Kept: 1\.0\.0 \(a program uses it\), 4\.0\.0 /);
  } finally { busy.child.kill("SIGKILL"); }
  passed("one pass removes what nothing uses, finishes one that was cut off, and leaves a running program alone");

  const again = await install("2.0.0", 0);
  assert.equal(again, byVersion["2.0.0"]);
  assert.equal(prints(again), "first service");
  passed("a version that comes back makes its copy again");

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
  assert.equal(checks, 20);
  console.log("daemon-runtime-copies: 20 checks passed");
} finally { rmSync(root, { recursive: true, force: true }); }
