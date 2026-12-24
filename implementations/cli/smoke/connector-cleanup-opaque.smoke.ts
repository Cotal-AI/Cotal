/** What an older connector set's removal can know about a process it is not allowed to inspect. Two helpers start
 *  the same way and look the same from outside; one of them uses the set. */
import "./update-isolation.js";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { createCleanupHome, keptLine, runInNamespace } from "./fixtures/connector-cleanup-home.js";

const UNVERIFIED = "local process liveness could not be verified";
const RESERVED = "a seat holder is live or its exit cannot be verified";
const PAYLOAD = 1024 * 1024;

// Turning off the dumpable flag, as ssh-agent does, hides a process's environment, files and folder from its own user.
// Its orders arrive on its stdin, so its command line names no path. It ends when that closes.
const HELPER = `import ctypes, os, sys
ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)
held = None
print(os.getpid(), flush=True)
for line in sys.stdin:
    verb, _, path = line.rstrip("\\n").partition(" ")
    if verb == "open": held = open(path, "rb")
    elif verb == "close": held.close()
    print(len(open(path, "rb").read()) if verb == "read" else "ok", flush=True)
`;

const status = (pid: number | string) => { try { return readFileSync(`/proc/${pid}/status`, "utf8"); } catch { return ""; } };
const running = (pid: number) => { const text = status(pid); return text !== "" && !/^State:\s+[ZX]\b/m.test(text); };

async function until(what: string, done: () => boolean): Promise<void> {
  for (const deadline = Date.now() + 20_000; !done(); await delay(20)) assert.ok(Date.now() < deadline, `${what} did not happen`);
}

/** Everything the process table lets this account read about a process, and what it refuses. */
function seenFromOutside(pid: number): Record<string, unknown> {
  const attempt = (read: () => unknown) => { try { read(); return "readable"; } catch (error) { return (error as NodeJS.ErrnoException).code; } };
  const proc = `/proc/${pid}`;
  return {
    command: readFileSync(`${proc}/cmdline`, "utf8"),
    name: /^Name:\s+(.*)$/m.exec(status(pid))?.[1],
    parent: /^PPid:\s+(\d+)$/m.exec(status(pid))?.[1],
    environ: attempt(() => readFileSync(`${proc}/environ`)),
    maps: attempt(() => readFileSync(`${proc}/maps`)),
    cwd: attempt(() => readlinkSync(`${proc}/cwd`)),
    root: attempt(() => readlinkSync(`${proc}/root`)),
    program: attempt(() => readlinkSync(`${proc}/exe`)),
    mounts: attempt(() => readlinkSync(`${proc}/ns/mnt`)),
    files: attempt(() => { for (const fd of readdirSync(`${proc}/fd`)) readlinkSync(`${proc}/fd/${fd}`); }),
  };
}

async function runCells(): Promise<void> {
  const { sandbox, env, cli, version, workspace, sets, config, setsOf, invoke, updateCleanup, install, retained, staleStamp } = createCleanupHome();
  const started: { child: ChildProcess; orders: Writable }[] = [];
  const manifest = join(dirname(dirname(cli)), "package.json");
  const other = join(sandbox, "other");
  writeFileSync(other, Buffer.alloc(PAYLOAD, 1));

  /** Start a process of the release `release`, which pins its connector set as every Cotal process does before it
   *  loads connector code, then runs `then`. The package on disk is that release only while the process starts. */
  async function startRelease(release: string, then: string, wrapper: string[] = []) {
    const script = `Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry: ${JSON.stringify(cli)}, loadedEntry: ${JSON.stringify(cli)} }) });
const { pinConnectorConfig } = await import(${JSON.stringify(workspace)});
pinConnectorConfig();
${then}`;
    const installed = readFileSync(manifest, "utf8");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(installed), version: release }));
    try {
      const [program, ...args] = [...wrapper, process.execPath, "--input-type=module", "-e", script];
      // Orders go over a fourth descriptor: Node closes a child's stdin once that child exits, and a helper outlives it.
      const child = spawn(program!, args, { cwd: sandbox, env, stdio: ["ignore", "pipe", "inherit", "pipe"] });
      const orders = child.stdio[3] as Writable;
      started.push({ child, orders });
      const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
      const next = async () => { const line = await lines.next(); assert.ok(!line.done, `the ${release} process ended without an answer`); return line.value; };
      return { child, orders, next, first: await next() };
    } finally { writeFileSync(manifest, installed); }
  }
  /** A helper that a pinned process of `release` starts. `orphan` kills that process, so no Cotal parent is left. */
  async function startHelper(release: string) {
    const { child, orders, next, first } = await startRelease(release, `(await import("node:child_process")).spawn("python3", ["-c", ${JSON.stringify(HELPER)}], { stdio: [3, "inherit", "inherit"] });`);
    const pid = Number(first);
    assert.ok(running(pid), `helper ${first} is not running`);
    return {
      pid,
      ask: async (line: string) => { orders.write(`${line}\n`); return next(); },
      async orphan() { child.kill("SIGKILL"); await once(child, "exit"); },
      async stop() { orders.end(); await until("the helper's exit", () => !running(pid)); },
    };
  }
  const records = (set: string) => readdirSync(join(set, "holders")).map(name => JSON.parse(readFileSync(join(set, "holders", name), "utf8")) as { custody: { pid: number } });

  let passed = 0, failed = 0;
  async function cell(name: string, body: () => void | Promise<void>): Promise<void> {
    try { await body(); passed++; console.log(`ok - ${name}`); }
    catch (error) { failed++; console.log(`not ok - ${name}\n    ${(error instanceof Error ? error.message : String(error)).split("\n").join("\n    ")}`); }
  }
  /** Both cleanups keep `set`, for `reason`. */
  function bothKeep(set: string, setVersion: string, reason: string): void {
    for (const [name, run] of [["cotal ext seed", () => invoke(["ext", "seed"])], ["the update cleanup", updateCleanup]] as const) {
      const result = run();
      assert.equal(result.status, 0, result.stderr);
      assert.ok(existsSync(join(set, "cotal/seed/payload")), `${name} removed set ${setVersion}:\n${result.stderr}`);
      keptLine(result.stderr, setVersion, reason);
    }
  }
  function bothRemove(setVersion: string): void {
    for (const run of [() => invoke(["ext", "seed"]), updateCleanup]) {
      const set = retained(setVersion), result = run();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(set), false, `set ${setVersion} is still on disk:\n${result.stderr}`);
    }
  }

  try {
    install();
    retained(version, { selected: true });
    staleStamp(setsOf(config));
    const warm = invoke(["ext", "seed"]);
    assert.equal(warm.status, 0, `the first seed failed:\n${warm.stdout}${warm.stderr}`);

    const set = retained("0.0.8"), payload = join(set, "cotal/seed/payload");
    const user = await startHelper("0.0.8");
    await cell("a set is recorded as in use while the process that pinned it runs", () => {
      assert.equal(records(set).length, 1);
      bothKeep(set, "0.0.8", RESERVED);
    });
    await user.orphan();
    const bystander = await startHelper("0.0.8");
    await bystander.orphan();
    assert.equal(await user.ask(`open ${payload}`), "ok");
    assert.equal(await bystander.ask(`open ${other}`), "ok");
    await cell("a helper that uses the set and one that does not look the same from outside", () => {
      const seen = seenFromOutside(user.pid);
      assert.deepEqual(seen, seenFromOutside(bystander.pid));
      for (const name of ["environ", "maps", "cwd", "root", "program", "mounts", "files"]) assert.equal(seen[name], "EACCES", name);
      assert.equal(seen.parent, "1");
      assert.ok(records(set).every(record => !running(record.custody.pid)), "a record in the set names a running process");
    });

    await bystander.stop();
    assert.equal(await user.ask("close"), "ok");
    await cell("both cleanups keep the set while only the helper that uses it runs", () => bothKeep(set, "0.0.8", UNVERIFIED));
    await cell("that helper reads the set again after both cleanups, with no file open and its launcher gone", async () => {
      assert.equal(await user.ask(`read ${payload}`), String(PAYLOAD));
    });
    await user.stop();

    const alone = await startHelper("0.0.8");
    await alone.orphan();
    await cell("both cleanups keep the set for the same reason while only the helper that does not use it runs", () => bothKeep(set, "0.0.8", UNVERIFIED));
    await alone.stop();
    await cell("both cleanups remove the set once neither helper runs", () => bothRemove("0.0.8"));

    // A container has its own PID and mount namespaces, so the PID its process records means another process here.
    const boxed = retained("0.0.9");
    const inside = await startRelease("0.0.9", `console.log(process.pid); new (await import("node:net")).Socket({ fd: 3 }).on("end", () => process.exit(0)).resume();`,
      ["unshare", "--mount", "--pid", "--fork", "--kill-child", "--mount-proc"]);
    await cell("a process in another PID namespace keeps its set only because it cannot be inspected", () => {
      assert.equal(inside.first, "1");
      assert.deepEqual(records(boxed).map(record => record.custody.pid), [1]);
      assert.ok(readdirSync("/proc").some(pid => /^\d+$/.test(pid) && /^NSpid:\t\d+\t1$/m.test(status(pid))), "the process in the namespace is not running");
      bothKeep(boxed, "0.0.9", UNVERIFIED);
    });
    inside.orders.end();
    await once(inside.child, "exit");
    await cell("both cleanups remove that set once the process has exited", () => bothRemove("0.0.9"));
    assert.equal(existsSync(join(sets, version)), true);
  } finally {
    for (const { orders } of started) orders.destroy();
    for (const { child } of started) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(sandbox, { recursive: true, force: true });
  }
  emitSentinel({ passed, failed });
}

if (process.platform !== "linux") skipSuite("connector cleanup reads the Linux process table");
if (process.argv.includes("--isolated-retention")) await runCells();
else runInNamespace(import.meta.filename);
