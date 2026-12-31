import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { close, prepare, probe } from "../src/win32-work-closure.js";
import { buildCmdCommandLine, resolveComspec } from "../src/win-cmd.js";
import { win32ProcessBinding } from "../src/win32-process.js";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

const fixture = fileURLToPath(new URL("./fixtures/win32-work-closure.mjs", import.meta.url));
const built = new URL("../dist/win32-work-closure.js", import.meta.url).href;
const children: ChildProcess[] = [];
const pins: { pid: number; token: string }[] = [];
const jobs: { root: string; id: string }[] = [];
let passed = 0;
const PASS = (name: string) => { passed++; console.log(`PASS ${name}`); };

async function until<T>(read: () => T | undefined, what: string, waitMs = 15_000): Promise<T> {
  const deadline = Date.now() + waitMs;
  do {
    const value = read();
    if (value !== undefined) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`waiting for ${what} timed out`);
}

const start = (command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, windowsVerbatimArguments = false, keepInput = false) => {
  const child = spawn(command, args, { cwd, env, windowsVerbatimArguments, windowsHide: true, stdio: [keepInput ? "pipe" : "ignore", "pipe", "pipe"] });
  child.stdin?.on("error", () => {});
  children.push(child);
  let stdout = "", stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (value: string) => { stdout += value; });
  child.stderr!.setEncoding("utf8").on("data", (value: string) => { stderr += value; });
  const ended = once(child, "close").then(([code]) => ({ code: code as number | null, stdout, stderr }));
  void ended.catch(() => {});
  return { child, ended, error: () => stderr };
};

function reference(root: string) {
  const ref = { root, id: `work-${randomBytes(16).toString("hex")}` };
  jobs.push(ref);
  return ref;
}
const files = (ref: { root: string; id: string }) => join(ref.root, "work-closure", ref.id);
const read = (file: string): Record<string, unknown> => JSON.parse(readFileSync(file, "utf8"));
// A run may start inside a managed agent, whose connection must not reach the fixtures.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const env = { ...process.env, WORK_TEST_MARK: 'value with "quotes"', NODE_OPTIONS: "--no-warnings" };

function pin(pid: number): void {
  const token = win32ProcessBinding().creationToken(pid);
  if (token) pins.push({ pid, token });
}

function live(pid: number, token?: string): boolean {
  let process;
  try { process = win32ProcessBinding().pinProcess(pid); }
  catch (error) {
    if (/Windows error 87\)/.test(String(error))) return false;
    throw error;
  }
  try { return (token === undefined || process.token === token) && !process.exited(); }
  finally { process.close(); }
}

/** The process with this creation token has ended. Windows takes an ending process off its job a moment
 *  before it marks the process itself as exited, so a job at zero is followed by a short wait here. */
async function ended(pid: number, token: string): Promise<void> {
  await until(() => !live(pid, token) ? true : undefined, `the end of process ${pid} after its job was empty`, 2_000);
}

const creationToken = (pid: number): string => {
  const token = win32ProcessBinding().creationToken(pid);
  assert.ok(token && live(pid, token), `fixture process ${pid} must be alive before close`);
  return token;
};

async function member(dir: string, name: string, launcher?: ReturnType<typeof start>): Promise<number> {
  const path = join(dir, name);
  const pid = await until(() => {
    if (launcher?.child.exitCode !== null && launcher?.child.exitCode !== undefined)
      throw new Error(`launcher exited with ${launcher.child.exitCode}: ${launcher.error()}`);
    return existsSync(path) ? Number(readFileSync(path, "utf8")) || undefined : undefined;
  }, name);
  pin(pid);
  return pid;
}

function begin(ref: { root: string; id: string }, dir: string, mode: string, args: string[] = []) {
  const launch = prepare({ ...ref, command: process.execPath, args: [fixture, mode, dir, ...args], cwd: dir, env });
  const child = start(launch.command, launch.args, launch.cwd, launch.env);
  launch.record(child.child.pid);
  return child;
}

function assertComplete(ref: { root: string; id: string }): void {
  const dir = files(ref);
  assert.deepEqual(read(join(dir, "complete")), { nonce: read(join(dir, "reservation")).nonce, active: 0, assigned: 0, listed: 0 });
}

async function trees(root: string): Promise<void> {
  const one = reference(root), two = reference(root);
  const firstDir = mkdtempSync(join(root, "first-")), otherDir = mkdtempSync(join(root, "other-"));
  const first = begin(one, firstDir, "tree"), other = begin(two, otherDir, "tree");
  const [parent, attached, detached, grandchild] = await Promise.all(["root", "attached", "detached", "grandchild"].map((name) => member(firstDir, name, first)));
  const middle = await member(firstDir, "middle", first);
  await until(() => !live(middle) ? true : undefined, "middle exit");
  const nearby = await Promise.all(["root", "attached", "detached", "grandchild"].map((name) => member(otherDir, name, other)));
  const capture = (pid: number) => ({ pid, token: creationToken(pid) });
  const firstMembers = [parent, attached, detached, grandchild].map(capture);
  const otherMembers = nearby.map(capture);
  await close(one);
  for (const { pid, token } of firstMembers) await ended(pid, token);
  assertComplete(one);
  PASS("1: close ends the command, attached child, grandchild and detached member and records zero");
  PASS("2: a detached grandchild is found after the middle process exited");
  assert.ok(otherMembers.every(({ pid, token }) => live(pid, token)));
  PASS("3: the same program in a neighbouring run remains live");
  await close(two);
}

async function lostPreparer(root: string): Promise<void> {
  const ref = reference(root), dir = mkdtempSync(join(root, "caller-"));
  const source = `
    import { prepare } from ${JSON.stringify(built)};
    import { spawn } from 'node:child_process';
    const launch = prepare(${JSON.stringify({ ...ref, command: process.execPath, args: [fixture, "tree", dir], cwd: dir, env })});
    const child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, detached: true, windowsHide: true, stdio: 'ignore' });
    launch.record(child.pid);
    child.unref();
  `;
  const caller = start(process.execPath, ["--input-type=module", "-e", source], dir, process.env);
  const result = await caller.ended;
  assert.equal(result.code, 0, result.stderr);
  const pid = await member(dir, "root");
  const token = creationToken(pid);
  const closer = start(process.execPath, ["--input-type=module", "-e", `import { close } from ${JSON.stringify(built)}; await close(${JSON.stringify(ref)});`], dir, process.env);
  const closed = await closer.ended;
  assert.equal(closed.code, 0, closed.stderr);
  assertComplete(ref);
  await ended(pid, token);
  PASS("4: a new process closes a live run after the original preparer exits");
}

async function lostHolder(root: string, role: "launcher" | "keeper"): Promise<void> {
  const ref = reference(root), dir = mkdtempSync(join(root, `${role}-`));
  const command = begin(ref, dir, "tree");
  const detached = await member(dir, "detached", command);
  const state = read(join(files(ref), "started"));
  const { pid } = state[role] as { pid: number };
  pin(pid);
  process.kill(pid);
  await until(() => !live(pid) ? true : undefined, `${role} exit`);
  const token = creationToken(detached);
  await close(ref);
  await ended(detached, token);
  assertComplete(ref);
  PASS(`5: the surviving job holder proves closure after the ${role} is killed`);
}

async function lostBoth(root: string): Promise<void> {
  const ref = reference(root), dir = mkdtempSync(join(root, "lost-holders-"));
  const command = begin(ref, dir, "tree");
  const detached = await member(dir, "detached", command);
  const state = read(join(files(ref), "started"));
  const keeper = (state.keeper as { pid: number }).pid;
  const launcher = (state.launcher as { pid: number }).pid;
  process.kill(keeper);
  await until(() => !live(keeper) ? true : undefined, "keeper exit");
  assert.ok(live(detached));
  process.kill(launcher);
  await until(() => !live(launcher) && !live(detached) ? true : undefined, "last-handle safety net");
  await assert.rejects(close(ref), /neither Windows work holder|Windows work holder PID was reused/);
  assert.ok(!existsSync(join(files(ref), "complete")));
  PASS("last-handle termination with both holders gone still refuses without a job receipt");
}

async function interrupted(root: string): Promise<void> {
  const ref = reference(root), dir = mkdtempSync(join(root, "interrupted-"));
  const launch = prepare({ ...ref, command: process.execPath, args: [fixture, "hold", dir], cwd: dir, env });
  const child = start(launch.command, launch.args, launch.cwd, launch.env);
  await close(ref);
  assert.equal(read(join(files(ref), "decision")).state, "never-started");
  assert.throws(() => launch.record(child.child.pid));
  const exited = await child.ended;
  assert.equal(exited.code, 125, exited.stderr);
  assert.ok(!existsSync(join(dir, "root")));
  assert.throws(() => prepare({ ...ref, command: process.execPath, args: [], cwd: dir, env }), /EEXIST/);
  PASS("6: close blocks a late record and the interrupted command never executes");

  const failed = reference(root);
  const attempt = prepare({ ...failed, command: process.execPath, args: [fixture, "hold", dir], cwd: dir, env });
  mkdirSync(join(files(failed), "decision"));
  const blocked = start(attempt.command, attempt.args, attempt.cwd, attempt.env);
  assert.throws(() => attempt.record(blocked.child.pid), /record|publish/i);
  await assert.rejects(close(failed), /not a private regular file/);
  const refusal = await blocked.ended;
  assert.equal(refusal.code, 125, refusal.stderr);
  assert.ok(!existsSync(join(dir, "root")));
  PASS("6: a failed disk publication never opens the start gate");
}

async function damaged(root: string): Promise<void> {
  const ref = reference(root), foreign = reference(root), input = mkdtempSync(join(root, "records-"));
  const command = begin(ref, input, "hold");
  const pid = await member(input, "root", command);
  const directory = files(ref);
  const reservation = join(directory, "reservation"), started = join(directory, "started"), decided = join(directory, "decision");
  const saved = readFileSync(reservation, "utf8"), savedStart = readFileSync(started, "utf8"), savedDecision = readFileSync(decided, "utf8");
  const host = JSON.parse(saved);
  const startRecord = JSON.parse(savedStart);
  try {
    writeFileSync(reservation, "{");
    await assert.rejects(close(ref), /reservation record cannot be read/);
    assert.ok(live(pid));
    mkdirSync(files(foreign));
    writeFileSync(join(files(foreign), "reservation"), saved);
    await assert.rejects(close(foreign), /foreign/);
    assert.ok(live(pid));
    writeFileSync(reservation, JSON.stringify({ ...host, machine: "0".repeat(64) }));
    await assert.rejects(close(ref), /another computer/);
    assert.ok(live(pid));
    writeFileSync(reservation, saved);
    const { boot, ...unknownBoot } = host;
    assert.equal(typeof boot, "number");
    writeFileSync(reservation, JSON.stringify({ ...unknownBoot, boot: null }));
    await assert.rejects(close(ref), /reservation is missing, damaged or foreign/);
    assert.ok(live(pid));
    writeFileSync(reservation, saved);
    const reused = (role: "keeper" | "launcher", by: number) => ({ [role]: { ...startRecord[role], pid: by } });
    // The launcher's identity stands in the start decision too, so a changed launcher needs both files to reach the job.
    writeFileSync(decided, JSON.stringify({ ...JSON.parse(savedDecision), pid: process.pid }));
    writeFileSync(started, JSON.stringify({ ...startRecord, ...reused("keeper", process.ppid), ...reused("launcher", process.pid) }));
    await assert.rejects(close(ref), /PID was reused/);
    assert.ok(live(pid));
    const shell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = fileURLToPath(new URL("./fixtures/win32-work-job.ps1", import.meta.url));
    const ready = join(input, "denied-ready");
    const denied = start(shell, ["-NoLogo", "-NoProfile", "-File", script, "deny", "unused", "unused", "unused", ready], root, process.env, false, true);
    try {
      await until(() => {
        if (denied.child.exitCode !== null) throw new Error(`denied holder exited: ${denied.error()}`);
        return existsSync(ready) ? true : undefined;
      }, "job-handle-denied holder");
      // The fixture's handle must not accidentally name an unrelated object in its handle table.
      const keeper = { pid: denied.child.pid, token: win32ProcessBinding().creationToken(denied.child.pid!), handle: "2147483644" };
      assert.ok(keeper.token);
      writeFileSync(started, JSON.stringify({ ...startRecord, keeper, ...reused("launcher", process.pid) }));
      await assert.rejects(close(ref), /Windows work holder(?:'s job handle)? cannot be read|Windows work job handles do not match the recorded job/);
      assert.ok(live(pid));
    } finally {
      denied.child.stdin!.end();
      await until(() => denied.child.exitCode ?? undefined, "denied holder exit");
    }
    PASS("7: damaged, foreign, other-computer, unknown-boot, reused-PID and unreadable holder records refuse without stopping work");
    writeFileSync(decided, savedDecision);
    writeFileSync(started, JSON.stringify({ ...startRecord, ...reused("keeper", process.pid) }));
    await close(ref);
    assert.ok(!live(pid) && existsSync(join(directory, "complete")));
    PASS("7: one verified holder ends the work after another process took the other holder's PID");
  } finally {
    writeFileSync(reservation, saved);
    writeFileSync(decided, savedDecision);
    writeFileSync(started, savedStart);
    await close(ref);
  }
}

async function earlierBoot(root: string): Promise<void> {
  const ref = reference(root), dir = mkdtempSync(join(root, "boot-"));
  prepare({ ...ref, command: process.execPath, args: [fixture, "hold", dir], cwd: dir, env });
  const path = join(files(ref), "reservation");
  const reservation = read(path);
  assert.ok(typeof reservation.boot === "number" && reservation.boot > 0, "a run is prepared only with its boot on record");
  if (reservation.boot < 0xffffffff) {
    writeFileSync(path, JSON.stringify({ ...reservation, boot: reservation.boot + 1 }));
    await assert.rejects(close(ref), /newer boot identity/);
  }
  writeFileSync(path, JSON.stringify({ ...reservation, boot: reservation.boot - 1 }));
  await close(ref);
  assert.ok(!existsSync(join(files(ref), "decision")));
  PASS("a matching computer with a different recorded boot needs no job or process lookup");
}

async function contract(root: string): Promise<void> {
  const dir = mkdtempSync(join(root, "quoted working directory "));
  const args = ["a b", 'quote"inside', "trailing\\", 'back\\slash"q', "", "tab\there", "plain"];
  const baseline = await start(process.execPath, [fixture, "contract", dir, ...args], dir, env).ended;
  assert.equal(baseline.code, 37);
  assert.equal(JSON.parse(baseline.stdout).cwd.toLowerCase(), dir.toLowerCase());
  const ref = reference(root);
  assert.deepEqual(await begin(ref, dir, "contract", args).ended, baseline);
  await close(ref);
  assertComplete(ref);
  PASS("8: stdout, stderr, exit, cwd, arguments and environment match direct launch");

  const shim = join(dir, "work shim.cmd");
  writeFileSync(shim, '@echo off\r\necho args:%*\r\necho dir:%CD%\r\nexit /b 31\r\n');
  const batchArgs = ["space separated", "one", "bang!"];
  const shell = resolveComspec();
  const direct = await start(shell, [buildCmdCommandLine(shim, batchArgs, env)], dir, env, true).ended;
  assert.equal(direct.code, 31, direct.stderr);
  const batch = reference(root);
  const launch = prepare({ ...batch, command: shim, args: batchArgs, cwd: dir, env });
  const command = start(launch.command, launch.args, launch.cwd, launch.env);
  launch.record(command.child.pid);
  assert.deepEqual(await command.ended, direct);
  await close(batch);
  assertComplete(batch);
  PASS("8: a batch shim keeps the repository's Windows quoting and command result");

  // Windows fills these in for a process whose environment leaves them out, and cmd.exe then expands them.
  const { USERNAME: _user, TEMP: _temp, ...fewer }: NodeJS.ProcessEnv = env;
  for (const argument of ["%USERNAME%", "%temp%\\file"])
    assert.throws(() => prepare({ ...reference(root), command: shim, args: [argument], cwd: dir, env: fewer }), /cannot pass one of the Windows work script's arguments unchanged/);
  PASS("8: a batch argument that names a variable Windows fills in is refused");

  // The keeper records an empty job also when the launcher ended before it joined.
  rmSync(join(files(batch), "started"));
  await close(batch);
  rmSync(join(files(batch), "keeper"));
  await assert.rejects(close(batch), /names no keeper/);
  PASS("8: a run whose launcher ended before it joined its job is over once the job is recorded empty");
}

interface Terminal {
  pid: number;
  onData(fn: (data: string) => void): void;
  onExit(fn: (event: { exitCode: number }) => void): void;
  resize(cols: number, rows: number): void;
  write(text: string): void;
  kill(): void;
}

async function terminal(root: string): Promise<void> {
  const require = createRequire(new URL("../../../bin/package.json", import.meta.url));
  const pty = require("@lydell/node-pty") as { spawn(command: string, args: string[], options: { cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv; useConptyDll: boolean }): Terminal };
  const ref = reference(root);
  const launch = prepare({ ...ref, command: process.execPath, args: [fixture, "terminal", root], cwd: root, env });
  const console = pty.spawn(launch.command, launch.args, { cols: 76, rows: 24, cwd: launch.cwd, env: launch.env, useConptyDll: true });
  let output = "", exit: number | undefined;
  console.onData((data) => { output += data; });
  console.onExit(({ exitCode }) => { exit = exitCode; });
  try {
    // node-pty can open the pseudoconsole before its worker publishes the child PID.
    const pid = await until(() => Number.isInteger(console.pid) && console.pid > 0 ? console.pid : undefined, "console launcher PID");
    pin(pid);
    launch.record(pid);
    await until(() => output.includes("COLOR") ? true : undefined, "console colour");
    assert.match(output, /SIZE:76x24\x1b\[31mCOLOR/);
    console.resize(91, 33);
    await until(() => output.includes("RESIZED:91x33") ? true : undefined, "console resize");
    console.write("\x03");
    await until(() => output.includes("INTERRUPTED") ? true : undefined, "console Ctrl-C output");
    assert.equal(await until(() => exit, "console Ctrl-C exit"), 41, output);
    await close(ref);
    assertComplete(ref);
    PASS("9: node-pty delivers colours, resize, Ctrl-C and the terminal program's exit code");
  } catch (error) {
    const records = ["decision", "keeper", "started", "complete"].filter((name) => existsSync(join(files(ref), name)));
    const target = join(root, "terminal-start");
    const state = existsSync(target) ? readFileSync(target, "utf8") : "no command process";
    console.kill();
    throw new Error(`console proof failed (terminal PID ${console.pid}, exit ${exit}, records: ${records.join(", ")}; ${state}); output was ${JSON.stringify(output.slice(-1000))}`, { cause: error });
  }
}

async function run(): Promise<void> {
  assert.deepEqual(probe(), { supported: true });
  const root = mkdtempSync(join(tmpdir(), "work-closure-"));
  try {
    await contract(root);
    await trees(root);
    await lostPreparer(root);
    await lostHolder(root, "launcher");
    await lostHolder(root, "keeper");
    await lostBoth(root);
    await interrupted(root);
    await damaged(root);
    await earlierBoot(root);
    await terminal(root);
    emitSentinel({ passed, failed: 0 });
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    await Promise.all(jobs.filter((ref) => existsSync(join(files(ref), "started"))).map(async (ref) => {
      try { await close(ref); } catch { /* Error paths still clean up only the fixture's pinned processes. */ }
    }));
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    for (const { pid, token } of pins) if (win32ProcessBinding().creationToken(pid) === token && live(pid)) {
      try { process.kill(pid); } catch { /* exited */ }
    }
    await rm(root, { force: true, recursive: true, maxRetries: 20, retryDelay: 100 });
  }
}

if (process.platform === "win32") {
  await run();
  // The bundled node-pty backend can keep its output worker referenced after the PTY exits.
  // The suite has already awaited the PTY exit and confirmed job cleanup.
  process.exit(0);
} else skipSuite("Windows work closure requires Windows Job Objects and ConPTY");
