import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentHandle, LaunchSpec, Runtime, RuntimeReference } from "@cotal-ai/core";
import { hasWorkScope, prepareWorkScope, processStatFields } from "@cotal-ai/seat";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { terminalWriter } from "../src/runtime/darwin-terminal.js";
import { HeadlessGroupStop } from "../src/runtime/headless-group-stop.js";
import { spawnHeadless } from "../src/runtime/headless.js";
import { createRuntime } from "../src/runtime/index.js";
import { LegacyPtyRuntime } from "../src/runtime/pty.js";
import { beforeWorkScopeLaunch, PtyWorkScopes, type ScopedLaunchSpec, type WorkClosure } from "../src/runtime/work-scope.js";

if (process.platform !== "linux") skipSuite("work scopes require Linux");

const root = mkdtempSync(join(tmpdir(), "work-scope-"));
const previous = process.env.COTAL_SEAT_ROOT;
process.env.COTAL_SEAT_ROOT = root;
const launches: { runtime: Runtime; handle: AgentHandle }[] = [];
let passed = 0;

function pass(label: string): void {
  passed++;
  console.log(`  ✓ ${label}`);
}

function run(runtime: Runtime, script: string, args: string[] = [], extra: Partial<LaunchSpec> = {}): AgentHandle {
  const handle = runtime.spawn("worker", {
    command: process.execPath, args: ["-e", script, "--", ...args],
    env: { PATH: process.env.PATH ?? "", COTAL_LIFECYCLE_UID: "a".repeat(26) }, ...extra,
  }, root, runtime.reserve?.());
  launches.push({ runtime, handle });
  return handle;
}

const keeper = `
  const { spawn } = require('node:child_process');
  const { writeFileSync } = require('node:fs');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  child.unref();
  writeFileSync(process.argv[1], JSON.stringify({ parent: process.pid, child: child.pid }));
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.on('data', data => {
      if (data.includes(97)) console.log('reply:' + process.stdout.columns + 'x' + process.stdout.rows);
    });
  }
  setInterval(() => {}, 1000);
`;

async function eventually<T>(check: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = check();
    if (result !== undefined) return result;
    await delay(25);
  }
  throw new Error("the expected process state did not arrive");
}

function contents<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; }
  catch { return undefined; }
}

function living(pid: number): boolean {
  const state = processStatFields(pid)?.[0];
  return state !== undefined && state !== "Z";
}

function recordFile(reference: RuntimeReference): string {
  return join(root, "work-closure", reference.id, "record.json");
}

async function offline(): Promise<void> {
  const runtime = new LegacyPtyRuntime({ XDG_RUNTIME_DIR: root, DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, "missing")}` });
  const support = runtime.workScope;
  assert.ok(!support.available);
  assert.match(support.reason, /systemd user manager did not answer|unified cgroup v2 hierarchy is not mounted|systemd user scope programs are unavailable/);
  const ready = join(root, "unscoped");
  const handle = run(runtime, "require('node:fs').writeFileSync(process.argv[1], 'true')", [ready]);
  await handle.waitForExit!();
  assert.equal(contents<boolean>(ready), true);
  assert.equal(handle.workReference, undefined);
  pass("an unavailable user manager has a named reason and ordinary launch still works");
}

function unansweredSwitch(): void {
  const id = `work-${"1".repeat(32)}`;
  for (const program of ["/bin/false", "/bin/true"]) { // no answer, and an empty one
    assert.throws(() => prepareWorkScope({ program, systemctl: "/bin/false", env: {} }, root, id, { command: "/bin/true", args: [] }), /systemd-run did not answer/);
  }
  assert.equal(existsSync(join(root, "work-closure", id)), false);
  assert.equal(hasWorkScope(root, id), false);
  pass("a launch is refused, and its number stays free, when it is unknown whether the command would be changed");
}

async function scoped(runtime: Runtime, hosted: boolean): Promise<void> {
  const ready = join(root, hosted ? "hosted" : "direct");
  const marker = "PRIVATE-ARGUMENT-42";
  const handle = run(runtime, keeper, [ready, marker]);
  assert.equal(typeof handle.release === "function", hosted);
  const custodyReference = handle.reference;
  const workReference = handle.workReference;
  assert.ok(workReference);
  if (hosted) {
    assert.ok(custodyReference);
    assert.notEqual(custodyReference.id, workReference.id);
    await assert.rejects(runtime.closeWorkScope!(custodyReference), /does not identify a work scope/);
  } else assert.equal(custodyReference, undefined);
  assert.equal(handle.waitForWorkExit, undefined);
  const pid = handle.pid;
  assert.ok(pid);
  const start = processStatFields(pid)?.[19];
  const ids = await eventually(() => contents<{ parent: number; child: number }>(ready));
  assert.equal(ids.parent, pid);
  assert.ok(start);
  assert.equal(processStatFields(ids.parent)?.[19], start);
  assert.equal(Number(processStatFields(ids.child)?.[3]), ids.child);
  const session = handle.attach();
  session.resize(105, 35);
  let output = "";
  const unsubscribe = session.onData((data) => { output += data.toString(); });
  try {
    await eventually(() => {
      if (output.includes("reply:105x35")) return true;
      session.write("a");
      return undefined;
    });
    assert.match((await session.backlog()).toString(), /reply:105x35/);
  } finally { unsubscribe(); }
  pass(`${hosted ? "hosted" : "direct"} terminal keeps the child identity, resize, input and attach`);

  const path = recordFile(workReference);
  const identity = JSON.parse(readFileSync(path, "utf8")) as { unit: string; invocation: string; boot: string };
  const shown = spawnSync("systemctl", ["--user", "show", "--property=Description", "--value", identity.unit], { encoding: "utf8" });
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout.trim(), "Managed agent work");
  assert.doesNotMatch(shown.stdout, new RegExp(marker));
  pass("unit description is fixed and excludes the command arguments");

  const otherPid = run(runtime, "setInterval(() => {}, 1000)").pid!;
  process.kill(ids.parent, "SIGKILL");
  await handle.waitForExit!();
  assert.ok(living(ids.child), "the detached process survived the parent");
  const successor = createRuntime("pty", "work", hosted ? { space: "work", managerInstanceId: "work" } : undefined);
  if (!hosted) {
    writeFileSync(path, JSON.stringify({ ...identity, boot: randomUUID(), namespace: "cgroup:[1]" }));
    try {
      await successor.closeWorkScope!(workReference);
      assert.ok(living(ids.child));
      assert.ok(living(otherPid));
      writeFileSync(path, JSON.stringify({ ...identity, boot: randomUUID(), namespace: undefined }));
      await assert.rejects(successor.closeWorkScope!(workReference), /incomplete or invalid launch record/);
    } finally { writeFileSync(path, JSON.stringify(identity)); }
    pass("a complete record from an earlier boot proves closure without touching a live scope");
  }
  writeFileSync(path, JSON.stringify({ ...identity, invocation: identity.invocation === "1".repeat(32) ? "2".repeat(32) : "1".repeat(32) }));
  try {
    const first = successor.closeWorkScope!(workReference);
    const second = runtime.closeWorkScope!(workReference);
    assert.equal(first, second);
    await assert.rejects(first, /different invocation/);
    assert.ok(living(ids.child));
    assert.ok(living(otherPid));
  } finally { writeFileSync(path, JSON.stringify(identity)); }
  pass("a mismatched invocation is refused and neither launch is ended");
  if (hosted) {
    const runtimeUrl = new URL("../dist/runtime/index.js", import.meta.url).href;
    const proved = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { createRuntime } from ${JSON.stringify(runtimeUrl)};
      const runtime = createRuntime('pty', 'work', { space: 'work', managerInstanceId: 'work' });
      await runtime.closeWorkScope(${JSON.stringify(workReference)});
    `], { encoding: "utf8", timeout: 12_000 });
    assert.equal(proved.status, 0, proved.stderr || proved.error?.message);
  } else {
    const first = runtime.closeWorkScope!(workReference);
    const second = successor.closeWorkScope!(workReference);
    assert.equal(first, second);
    await Promise.all([first, second]);
    await runtime.closeWorkScope!(workReference);
    pass("concurrent requests share one proof, and a later request also resolves");
  }
  await eventually(() => living(ids.child) ? undefined : true);
  assert.ok(living(otherPid));
  pass(`${hosted ? "a successor runtime" : "the launching runtime"} closes the scope and leaves the concurrent launch alive`);

  const given = join(root, `${hosted ? "hosted" : "direct"}-arguments`);
  const literal = ["$$", "$HOME", "${HOME}", "${NOT_SET+x}", "a $$ b", "100%"];
  const teller = run(runtime, "require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))", [given, ...literal]);
  await teller.waitForExit!();
  assert.deepEqual(contents<string[]>(given), literal);
  await runtime.closeWorkScope!(teller.workReference!);
  pass("arguments with dollar signs arrive as they were given");

  const clean = run(runtime, "");
  await clean.waitForExit!();
  assert.equal(clean.exitInfo?.()?.code, 0);
  await runtime.closeWorkScope!(clean.workReference!);
  pass("a clean exit resolves when the scope is empty");
}

async function headless(runtime: Runtime): Promise<void> {
  const ready = join(root, "pipe");
  const handle = run(runtime, keeper, [ready], { headless: true });
  assert.equal(handle.reference, undefined);
  const workReference = handle.workReference;
  assert.ok(workReference);
  const ids = await eventually(() => contents<{ parent: number; child: number }>(ready));
  assert.equal(handle.pid, ids.parent);
  process.kill(ids.parent, "SIGKILL");
  await handle.waitForExit!();
  await runtime.closeWorkScope!(workReference);
  await eventually(() => living(ids.child) ? undefined : true);
  pass("pipe launches contain detached descendants");
}

/** Durable stand-ins for the native modules, with no process started outside the test's runtime. */
function standIn(platform: string, refused = false): WorkClosure {
  return {
    probe: () => refused ? { supported: false, reason: `${platform} refused to verify runs` } : { supported: true },
    prepare({ root, id, command, args, env }) {
      const path = join(root, id);
      writeFileSync(path, `${platform}:prepared`, { flag: "wx", flush: true });
      return { command, args: [...args], env, record() {
        if (readFileSync(path, "utf8") !== `${platform}:prepared`) throw new Error("this fixture run was already recorded or cancelled");
        writeFileSync(path, `${platform}:running`, { flush: true });
      } };
    },
    async close({ root, id }) {
      const path = join(root, id);
      if (!readFileSync(path, "utf8").startsWith(`${platform}:`)) throw new Error("record belongs to another run");
      writeFileSync(path, `${platform}:closed`, { flush: true });
    },
  };
}

async function platformProof(platform: "darwin" | "win32"): Promise<void> {
  const modules = { darwin: standIn("Mac"), win32: standIn("Windows") };
  const platformName = platform === "darwin" ? "Mac" : "Windows";
  const refusing = new PtyWorkScopes({}, root, platform, { ...modules, [platform]: standIn(platformName, true) });
  assert.deepEqual(refusing.support, { available: false, reason: `${platformName} refused to verify runs` });
  assert.equal(refusing.terminal, "direct");
  const spec = { command: process.execPath, args: [] };
  assert.equal(refusing.prepare(spec, root), undefined);
  const scopes = new PtyWorkScopes({}, root, platform, modules);
  assert.equal(scopes.terminal, platform === "darwin" ? "slave" : "conpty");
  const refused: ScopedLaunchSpec = { ...spec, [beforeWorkScopeLaunch]: () => { throw new Error("fixture disk refused the write"); } };
  assert.throws(() => scopes.prepare(refused, root), /fixture disk refused the write/);
  const blocked = scopes.prepare({ ...spec, [beforeWorkScopeLaunch]: (_ref, pid) => {
    if (pid !== undefined) throw new Error("fixture disk refused to save the launcher");
  } }, root)!;
  assert.throws(() => blocked.record(process.pid), /could not save the run's work record.*refused to save the launcher/);
  assert.equal(readFileSync(join(root, blocked.reference.id), "utf8"), `${platformName}:prepared`);
  let journalled: RuntimeReference | undefined;
  const prepared = scopes.prepare({ ...spec, [beforeWorkScopeLaunch]: (ref) => { journalled = ref; } }, root)!;
  assert.deepEqual(journalled, prepared.reference);
  assert.equal(readFileSync(join(root, prepared.reference.id), "utf8"), `${platformName}:prepared`);
  const successor = new PtyWorkScopes({}, root, platform, modules);
  await successor.close(prepared.reference);
  await successor.close(blocked.reference);
  assert.throws(() => prepared.record(process.pid), /already recorded or cancelled/);
  const afterClose = new PtyWorkScopes({}, root, platform, modules);
  await afterClose.close(prepared.reference);
  const replacement = afterClose.prepare(spec, root)!;
  assert.notEqual(replacement.reference.id, prepared.reference.id);
  replacement.record(process.pid);
  assert.throws(() => replacement.record(process.pid), /already recorded or cancelled/);
  await assert.rejects(successor.close({ kind: "pty", id: "work-" + "1".repeat(32) }), /ENOENT/);
  await successor.close(replacement.reference);
  pass(`${platformName} selection keeps per-run records across restart and refuses invalid or reused records`);
}

async function unprovedHeadlessStop(): Promise<void> {
  const mac = standIn("Mac");
  let failures = 1;
  const closure: WorkClosure = { ...mac, close: async (location) => {
    if (failures-- > 0) throw new Error("the fixture could not prove the end");
    await mac.close(location);
  } };
  const scopes = new PtyWorkScopes({}, root, "darwin", { darwin: closure, win32: standIn("Windows") });
  const handle = spawnHeadless("worker", { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"],
    env: { PATH: process.env.PATH ?? "" }, headless: true }, root, scopes);
  assert.ok(handle.pid);
  process.kill(handle.pid, "SIGKILL");
  await handle.waitForExit!();
  assert.equal(handle.status(), "exited");
  handle.stop({ graceful: false });
  await assert.rejects(handle.waitForExit!(), /could not prove the end/);
  assert.equal(handle.status(), "running");
  await assert.rejects(handle.waitForExit!(), /could not prove the end/);
  handle.stop({ graceful: false });
  await handle.waitForExit!();
  assert.equal(handle.status(), "exited");
  pass("a headless stop that proved nothing stays running, and the next stop can still prove it");
}

/** A terminal run whose end could not be proved: a wait that begins later gets the reason too. */
async function unprovedTerminalStop(): Promise<void> {
  const windows = standIn("Windows");
  let failures = 1;
  const closure: WorkClosure = { ...windows, close: async (location) => {
    if (failures-- > 0) throw new Error("the fixture could not prove the end");
    await windows.close(location);
  } };
  const runtime = new LegacyPtyRuntime({}, new PtyWorkScopes({}, root, "win32", { darwin: standIn("Mac"), win32: closure }));
  const handle = runtime.spawn("worker", { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: { PATH: process.env.PATH ?? "" } }, root);
  assert.ok(handle.pid);
  process.kill(handle.pid, "SIGKILL");
  await handle.waitForExit!();
  handle.stop({ graceful: false });
  await assert.rejects(handle.waitForExit!(), /could not prove the end/);
  const later = await Promise.race([handle.waitForExit!().then(() => "ended", (error: Error) => error.message), delay(2_000, "still waiting")]);
  assert.equal(later, "the fixture could not prove the end");
  assert.equal(handle.status(), "running");
  handle.stop({ graceful: false });
  await handle.waitForExit!();
  assert.equal(handle.status(), "exited");
  pass("a wait after a terminal stop that proved nothing gets the reason, and the next stop can still prove it");
}

/** A stop that already fails while it begins, here because the signal is refused. */
async function refusedHeadlessStop(): Promise<void> {
  const ready = join(root, "refused-stop");
  const handle = spawnHeadless("worker", { command: process.execPath, args: ["-e", `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    child.once('spawn', () => require('node:fs').writeFileSync(process.argv[1], String(child.pid)));
    setInterval(() => {}, 1000);`, "--", ready], env: { PATH: process.env.PATH ?? "" }, headless: true }, root);
  const member = await eventually(() => contents<number>(ready));
  process.kill(handle.pid!, "SIGKILL");
  await handle.waitForExit!();
  const kill = process.kill;
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === -handle.pid!) throw Object.assign(new Error("the fixture refused the signal"), { code: "EPERM" });
    return kill.call(process, pid, signal);
  }) as typeof process.kill;
  try {
    handle.stop({ graceful: false });
    await assert.rejects(handle.waitForExit!(), /refused the signal/);
    assert.equal(handle.status(), "running");
  } finally { process.kill = kill; }
  handle.stop({ graceful: false });
  await handle.waitForExit!();
  assert.equal(handle.status(), "exited");
  await eventually(() => living(member) ? undefined : true);
  pass("a headless stop that fails as it begins is a failed proof as well");
}

/** The last process ends between two reads of a stop: in the first read of its start time, or in the second. */
async function headlessGroupEndsWhileRead(): Promise<void> {
  for (const read of [1, 2]) {
    const ready = join(root, `ends-while-read-${read}`);
    const leader = spawn(process.execPath, ["-e", `
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      child.once('spawn', () => require('node:fs').writeFileSync(process.argv[1], String(child.pid)));
      setInterval(() => {}, 1000);`, "--", ready], { detached: true, stdio: "ignore" });
    const member = await eventually(() => contents<number>(ready));
    const ended = once(leader, "exit");
    leader.kill("SIGKILL");
    await ended;
    const group = new HeadlessGroupStop(leader.pid!);
    group.onExit();
    const reader = group as unknown as { memberStart(pid: number): string | undefined };
    const memberStart = reader.memberStart.bind(group);
    let reads = 0;
    reader.memberStart = (pid) => {
      if (++reads === read) {
        process.kill(member, "SIGKILL");
        while (living(member)) { /* the read below comes after the end */ }
      }
      return memberStart(pid);
    };
    await group.stop(false, () => {});
    assert.ok(reads >= read);
  }
  pass("a headless stop during which the last process ends is a proved stop");
}

/** A pipe that takes part of a write, like a terminal whose program reads slowly. */
async function slowTerminal(): Promise<void> {
  const path = join(root, "slow-terminal");
  execFileSync("mkfifo", [path]);
  const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  const writer = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
  try {
    let open = true;
    const write = terminalWriter(writer, () => open);
    const parts = [Buffer.alloc(200_000, "a"), "é", Buffer.alloc(150_000, "b"), "end"];
    for (const part of parts) write(part);
    const expected = Buffer.concat(parts.map((part) => Buffer.from(part)));
    const chunks: Buffer[] = [];
    let length = 0;
    const buffer = Buffer.alloc(9_000);
    await eventually(() => {
      let read = 0;
      try { read = readSync(reader, buffer); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error; }
      chunks.push(Buffer.from(buffer.subarray(0, read)));
      length += read;
      return length >= expected.length ? true : undefined;
    });
    assert.ok(Buffer.concat(chunks).equals(expected));
    open = false;
    write("after the terminal closed");
    await delay(50);
    assert.throws(() => readSync(reader, buffer), { code: "EAGAIN" });
  } finally { closeSync(writer); closeSync(reader); }
  pass("terminal input arrives whole and in order when the terminal takes only a part of it");
}

try {
  await offline();
  unansweredSwitch();
  await platformProof("darwin");
  await platformProof("win32");
  await unprovedHeadlessStop();
  await refusedHeadlessStop();
  await headlessGroupEndsWhileRead();
  await unprovedTerminalStop();
  await slowTerminal();
  const runtime = createRuntime("pty", "work");
  const hosted = createRuntime("pty", "work", { space: "work", managerInstanceId: "work" });
  for (const candidate of [runtime, hosted]) {
    assert.equal(candidate.supportsWorkClosure, undefined);
    assert.equal(candidate.reapWork, undefined);
  }
  pass("the PTY runtimes still refuse automatic supervision");
  const support = runtime.workScope;
  assert.ok(support);
  if (!support.available) {
    if (process.env.REQUIRE_WORK_SCOPE === "1") throw new Error(support.reason);
    console.log(`  – live scope cells skipped: ${support.reason}`);
  } else {
    await scoped(runtime, false);
    await headless(runtime);
    assert.equal(hosted.workScope?.available, true);
    await scoped(hosted, true);
  }
  await assert.rejects(runtime.closeWorkScope!({ kind: "pty", id: "work-" + "0".repeat(32) }), /no readable launch record/);
  pass("a missing launch record does not prove closure");
} finally {
  try {
    for (const { runtime, handle } of launches.reverse()) {
      const { reference, workReference } = handle;
      if (workReference) await runtime.closeWorkScope!(workReference);
      else if (handle.status() === "running") handle.stop({ graceful: false });
      handle.release?.();
      if (reference && typeof (runtime as { reap?: unknown }).reap === "function") {
        await (runtime as Runtime & { reap(reference: RuntimeReference): Promise<unknown> }).reap(reference);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.COTAL_SEAT_ROOT;
    else process.env.COTAL_SEAT_ROOT = previous;
    rmSync(root, { force: true, recursive: true });
  }
}
emitSentinel({ passed, failed: 0 });
