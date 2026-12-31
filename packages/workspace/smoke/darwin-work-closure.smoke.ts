import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ReadStream } from "node:tty";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { darwinProcessBinding } from "../src/darwin-process.js";
import { close, prepare, probe } from "../dist/darwin-work-closure.js";
import { inspectDarwinCoalitions } from "./darwin-coalition-probe.smoke.js";

const module = new URL("../dist/darwin-work-closure.js", import.meta.url).href;
const alive = (pid: number) => darwinProcessBinding().coalitionIdentity(pid) !== undefined;
const exitOf = (child: ChildProcess) => once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  const end = Date.now() + 8_000;
  while (Date.now() < end) {
    const result = read();
    if (result !== undefined) return result;
    await sleep(20);
  }
  throw new Error(`did not observe ${what}`);
}

async function pidsOf(file: string, count: number): Promise<number[]> {
  return until(() => {
    let entries: number[];
    try { entries = readFileSync(file, "utf8").trim().split("\n").map(Number); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    return entries.length === count && entries.every((pid) => pid > 0) ? entries : undefined;
  }, `${count} processes in ${file}`);
}

const tree = `const fs = require('node:fs'), cp = require('node:child_process');
const [file, role] = process.argv.slice(1);
fs.appendFileSync(file, String(process.pid) + '\\n');
if (!role) cp.spawn(process.execPath, ['-e', process.env.TREE, file, 'child'], {stdio:'ignore'}).unref();
if (role === 'child') {
  cp.spawn(process.execPath, ['-e', process.env.TREE, file, 'grandchild'], {stdio:'ignore'}).unref();
  cp.spawn(process.execPath, ['-e', process.env.TREE, file, 'detached'], {stdio:'ignore', detached:true}).unref();
  if (process.env.ORPHAN) process.exit(0);
}
setTimeout(() => {}, 35000);`;

function killFixture(pid: number, version: number): void {
  if (darwinProcessBinding().coalitionIdentity(pid)?.version === version) darwinProcessBinding().signalIdentity(pid, version, true);
}

async function suite() {
  await inspectDarwinCoalitions();
  const support = probe();
  assert.ok(support.supported, support.supported ? undefined : support.reason);
  const own = darwinProcessBinding().coalitionIdentity(process.pid);
  assert.ok(own && darwinProcessBinding().signalIdentity(process.pid, own.version, false));
  for (const [pid, version] of [[process.pid + 2 ** 32, own.version], [process.pid, own.version + 2 ** 32], [process.pid + 0.5, own.version], [-1, own.version]] as const)
    assert.throws(() => darwinProcessBinding().signalIdentity(pid, version, false), /invalid macOS signal identity/, `${pid} ${version}`);
  const root = mkdtempSync(join(tmpdir(), "darwin-work-closure-"));
  const children: ChildProcess[] = [];
  const fixtures = new Map<number, number>();
  const refs = new Set<string>();
  let count = 0;
  const pass = (name: string) => console.log(`PASS ${++count} ${name}`);
  const recordPath = (id: string, file: string) => join(root, "darwin-work-closure", id, file);
  const track = (processes: number[]) => {
    for (const pid of processes) {
      const version = darwinProcessBinding().coalitionIdentity(pid)?.version;
      if (version) fixtures.set(pid, version);
    }
  };
  const start = (id: string, args: string[], env: NodeJS.ProcessEnv, record = true) => {
    refs.add(id);
    const prepared = prepare({ root, id, command: process.execPath, args, cwd: root, env });
    const child = spawn(prepared.command, prepared.args, { cwd: prepared.cwd, env: prepared.env, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const exited = exitOf(child);
    let stdout = "", stderr = "";
    child.stdout!.on("data", (value: Buffer) => { stdout += value.toString(); });
    child.stderr!.on("data", (value: Buffer) => { stderr += value.toString(); });
    if (record) prepared.record(child.pid);
    return { child, exited, output: () => [stdout, stderr] };
  };
  const end = (id: string) => close({ root, id });
  try {
    const first = join(root, "first"), second = join(root, "second");
    start("tree", ["-e", tree, first], { TREE: tree });
    start("other", ["-e", tree, second], { TREE: tree });
    const group = await pidsOf(first, 4), other = await pidsOf(second, 4);
    track([...group, ...other]);
    assert.ok(group.every(alive) && other.every(alive));
    const unrelated = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    children.push(unrelated);
    assert.ok(unrelated.pid && alive(unrelated.pid));
    // An exited launcher's PID can pass to a process of another user. Its identity must be readable, so that it is told apart.
    assert.ok(darwinProcessBinding().coalitionIdentity(1), "launchd, a process of root, can be identified");
    const coalitionOf = (pid: number) => darwinProcessBinding().coalitionIdentity(pid)!.coalition;
    const [firstCoalition, secondCoalition, unrelatedCoalition] = [group[0]!, other[0]!, unrelated.pid].map(coalitionOf);
    assert.equal(new Set([firstCoalition, secondCoalition, unrelatedCoalition]).size, 3);
    console.log(`resource coalitions: first=${firstCoalition} second=${secondCoalition} unrelated=${unrelatedCoalition}`);
    await end("tree");
    assert.ok(group.every((pid) => !alive(pid)));
    pass("child, grandchild and setsid child ended");
    assert.ok(other.every(alive) && alive(unrelated.pid));
    pass("second run of the same program untouched");

    const orphan = join(root, "orphan");
    start("orphan", ["-e", tree, orphan], { TREE: tree, ORPHAN: "1" });
    const orphanPids = await pidsOf(orphan, 4);
    track(orphanPids);
    await until(() => !alive(orphanPids[1]!) ? true : undefined, "middle process exit");
    assert.ok(alive(orphanPids[2]!) && alive(orphanPids[3]!));
    await end("orphan");
    assert.ok(orphanPids.every((pid) => !alive(pid)));
    pass("children remain findable after the middle process exits");

    const separate = join(root, "separate");
    refs.add("separate");
    const parent = spawn(process.execPath, ["--input-type=module", "-e", `
      import { spawn } from 'node:child_process';
      import { prepare } from ${JSON.stringify(module)};
      const spec = ${JSON.stringify({ root, id: "separate", command: process.execPath, args: ["-e", tree, separate], cwd: root, env: { TREE: tree } })};
      const p = prepare(spec);
      const child = spawn(p.command,p.args,{cwd:p.cwd,env:p.env,stdio:'ignore'});
      p.record(child.pid); child.unref();`], { stdio: "inherit" });
    assert.deepEqual(await exitOf(parent), [0, null]);
    const separatePids = await pidsOf(separate, 4);
    track(separatePids);
    const launcher = JSON.parse(readFileSync(recordPath("separate", "launcher"), "utf8")) as { pid: number; version: number };
    assert.ok(separatePids.every(alive));
    execFileSync(process.execPath, ["--input-type=module", "-e", `import { close } from ${JSON.stringify(module)}; await close(${JSON.stringify({ root, id: "separate" })});`]);
    assert.ok(separatePids.every((pid) => !alive(pid)));
    pass("a different process closes after prepare's caller exited");

    const leaderFile = join(root, "leader");
    start("leader", ["-e", tree, leaderFile], { TREE: tree });
    const leaderPids = await pidsOf(leaderFile, 4);
    track(leaderPids);
    const leader = JSON.parse(readFileSync(recordPath("leader", "launcher"), "utf8")) as typeof launcher;
    killFixture(leader.pid, leader.version);
    await until(() => !alive(leader.pid) ? true : undefined, "launchd job launcher death");
    assert.ok(leaderPids.every(alive));
    // Another process has the launcher's PID by now, as macOS gives an ended process's number out again.
    for (const file of ["identity", "launcher"]) {
      const path = recordPath("leader", file);
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), pid: unrelated.pid }));
    }
    await end("leader");
    assert.ok(leaderPids.every((pid) => !alive(pid)));
    assert.ok(alive(unrelated.pid));
    pass("launchd job launcher died while its work remained, and another process took its PID");

    const early = join(root, "early");
    const soon = start("early", ["-e", tree, early], { TREE: tree });
    await end("early");
    await soon.exited;
    assert.ok(!existsSync(early) || readFileSync(early, "utf8").trim().split("\n").every((pid) => !alive(Number(pid))));
    pass("close right after record ends a relay whose launcher may not have connected yet");

    const interrupted = join(root, "interrupted");
    const waiting = start("interrupted", ["-e", tree, interrupted], { TREE: tree }, false);
    await until(() => waiting.child.pid && alive(waiting.child.pid) ? true : undefined, "unrecorded relay starting");
    await end("interrupted");
    assert.notEqual((await waiting.exited)[0], 0);
    assert.throws(() => readFileSync(interrupted), { code: "ENOENT" });
    assert.throws(() => prepare({ root, id: "interrupted", command: process.execPath, args: ["-e", tree, interrupted], cwd: root }), /EEXIST/);
    const restarted = start("replacement", ["-e", tree, interrupted], { TREE: tree });
    const replacementPids = await pidsOf(interrupted, 4);
    track(replacementPids);
    assert.ok(replacementPids.every(alive));
    await end("replacement");
    assert.ok(replacementPids.every((pid) => !alive(pid)));
    await restarted.exited;
    pass("interruption before record never runs the command");

    await testBadRecords(root, recordPath, end, other, launcher);
    pass("damaged, foreign, other-computer and changed identity records refuse without killing");

    const args = ["-e", `console.log(JSON.stringify([process.cwd(),process.argv.slice(1),process.env.ONLY]));console.error('stderr');process.exitCode=37`, "x y", `a"b'c`];
    const env = { ONLY: "value with 'quotes' and spaces" };
    const expected = spawn(process.execPath, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    const expectedExit = exitOf(expected);
    const out = once(expected.stdout!, "data"), err = once(expected.stderr!, "data");
    const bridged = start("stdio", args, env);
    assert.deepEqual(await bridged.exited, await expectedExit);
    assert.deepEqual(bridged.output(), [String((await out)[0]), String((await err)[0])]);
    pass("exit code, stdout, stderr, cwd, arguments and environment match direct launch");

    refs.add("pty");
    await testTerminal(root);
    pass("terminal colour, resize and Ctrl-C match direct node-pty");
    emitSentinel({ passed: count, failed: 0 });
  } finally {
    for (const id of refs) try { await end(id); } catch { /* release only known fixture PIDs below */ }
    for (const [pid, version] of fixtures) killFixture(pid, version);
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(root, { force: true, recursive: true });
  }
}

async function testBadRecords(root: string, path: (id: string, file: string) => string, end: (id: string) => Promise<void>, other: number[], dead: { pid: number }) {
  const identityPath = path("other", "identity");
  const original = readFileSync(identityPath, "utf8");
  const identity = JSON.parse(original) as Record<string, unknown>;
  const reservationPath = path("other", "reservation");
  const reservation = readFileSync(reservationPath, "utf8");
  const copied = join(root, "copied");
  mkdirSync(join(copied, "darwin-work-closure"), { recursive: true, mode: 0o700 });
  mkdirSync(join(copied, "darwin-work-closure", "other"), { mode: 0o700 });
  for (const name of ["reservation", "identity", "attempt", "ready", "relay", "launcher"]) {
    cpSync(path("other", name), join(copied, "darwin-work-closure", "other", name));
  }
  await assert.rejects(close({ root: copied, id: "other" }), /copied from another location/);
  assert.ok(other.every(alive));
  try {
    writeFileSync(identityPath, "{");
    await assert.rejects(end("other"), /damaged|unreadable/);
    assert.ok(other.every(alive));
    writeFileSync(identityPath, readFileSync(path("separate", "identity")));
    await assert.rejects(end("other"), /another run/);
    assert.ok(other.every(alive));
    writeFileSync(identityPath, original);
    writeFileSync(reservationPath, JSON.stringify({ ...JSON.parse(reservation), machine: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }));
    await assert.rejects(close({ root, id: "other" }), /different computer/);
    assert.ok(other.every(alive));
    writeFileSync(reservationPath, reservation);
    assert.notEqual(identity.pid, dead.pid);
    writeFileSync(identityPath, JSON.stringify({ ...identity, unique: String(BigInt(String(identity.unique)) + 1n) }));
    if (typeof identity.pid !== "number" || !alive(identity.pid)) throw new Error("the original launcher must still own its PID");
    await assert.rejects(end("other"), /does not match the launcher's record/);
    assert.ok(other.every(alive));
  } finally {
    writeFileSync(reservationPath, reservation);
    writeFileSync(identityPath, original);
  }
}

async function testTerminal(root: string) {
  const pty = createRequire(import.meta.url)("@lydell/node-pty") as typeof import("@lydell/node-pty") & {
    native: {
      open(cols: number, rows: number): { master: number; slave: number; pty: string };
      resize(fd: number, cols: number, rows: number, width: number, height: number): void;
    };
  };
  const code = String.raw`process.stdout.write('\x1b[32m'+process.stdout.columns+'x'+process.stdout.rows+'\x1b[0m\n');
process.stdout.on('resize',()=>console.log(process.stdout.columns+'x'+process.stdout.rows));
process.on('SIGINT',()=>{console.log('interrupted');process.exit(41)});setInterval(()=>{},1000);`;
  const env = { TERM: "xterm-256color" };
  const direct = { command: process.execPath, args: ["-e", code], cwd: root, env };
  const proc = pty.spawn(direct.command, direct.args, { cwd: direct.cwd, env: direct.env, cols: 81, rows: 27 });
  const directExit = new Promise<number>((resolve) => proc.onExit(({ exitCode }) => resolve(exitCode)));
  const directIdentity = darwinProcessBinding().coalitionIdentity(proc.pid);
  let expected: number | null;
  try { expected = await sampleTerminal({ onData: proc.onData.bind(proc), resize: proc.resize.bind(proc), write: proc.write.bind(proc), exited: directExit }); }
  finally { if (directIdentity) killFixture(directIdentity.pid, directIdentity.version); }
  const pair = pty.native.open(81, 27);
  const master = new ReadStream(pair.master);
  master.setEncoding("utf8");
  master.on("error", () => {});
  try {
    const prepared = prepare({ ...direct, root, id: "pty", terminal: pair.pty });
    const child = spawn(prepared.command, prepared.args, { cwd: prepared.cwd, env: prepared.env, stdio: ["ignore", "ignore", "inherit"] });
    const exited = exitOf(child).then(([code]) => code);
    prepared.record(child.pid);
    const observed = await sampleTerminal({
      onData: (handle) => { master.on("data", handle); },
      resize: (cols, rows) => pty.native.resize(pair.master, cols, rows, 0, 0),
      write: (data) => { writeSync(pair.master, data); },
      exited,
    });
    assert.equal(observed, expected);
  } finally {
    master.destroy();
    closeSync(pair.slave);
  }
}

async function sampleTerminal(terminal: {
  onData(listener: (data: string) => void): void;
  resize(cols: number, rows: number): void;
  write(data: string): void;
  exited: Promise<number | null>;
}) {
  let output = "";
  terminal.onData((data) => { output += data; });
  await until(() => output.includes("\x1b[32m81x27\x1b[0m") ? true : undefined, "terminal colour and starting size");
  terminal.resize(101, 34);
  await until(() => output.includes("101x34") ? true : undefined, "terminal resize");
  terminal.write("\x03");
  await until(() => output.includes("interrupted") ? true : undefined, "terminal Ctrl-C");
  return Promise.race([terminal.exited, sleep(3_000).then(() => { throw new Error("terminal did not exit"); })]);
}

if (process.platform !== "darwin") skipSuite("work closure requires macOS and launchd");
await suite();
