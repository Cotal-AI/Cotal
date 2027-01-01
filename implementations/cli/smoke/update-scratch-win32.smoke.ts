/** What a self-update on Windows leaves in the temporary folder when it is cut off, and when the next update's clean-up removes it: only a day
 *  later, only with the names such a run has, and only when no process has the worker's copy of the native file loaded. The processes here load
 *  the real file the way the worker does. Broker-free, and no npm runs. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { win32ProcessBindingFromCopy } from "@cotal-ai/workspace";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { collectUpdateCaches } from "../src/commands/update-caches.js";

if (process.platform !== "win32") skipSuite("a loaded file keeps its folder only on Windows");

const [job, target] = [process.env.COTAL_SCRATCH_JOB, process.env.COTAL_SCRATCH_TARGET];
if (job && target) {
  if (job === "copy") win32ProcessBindingFromCopy(target);
  else createRequire(import.meta.url)(target);
  process.stdout.write("loaded\n");
  process.stdin.resume();
  process.stdin.once("end", () => process.exit(0));
} else {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "cotal-scratch-suite-")));
  const day = 24 * 60 * 60_000;
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_")));
  let cells = 0;
  const check = (holds: boolean, name: string): void => { assert.ok(holds, name); cells++; console.log(`  ok ${name}`); };
  /** A process that has a file loaded until `end`. */
  const holder = async (kind: "copy" | "file", path: string): Promise<{ end: () => Promise<void> }> => {
    const child = spawn(process.execPath, [...process.execArgv, import.meta.filename], { env: { ...childEnv, COTAL_SCRATCH_JOB: kind, COTAL_SCRATCH_TARGET: path }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    await new Promise<void>((loaded, failed) => { child.stdout.once("data", () => loaded()); child.once("exit", code => failed(new Error(`the process ended with ${code}`))); });
    return { end: () => new Promise(done => { child.removeAllListeners("exit"); child.once("exit", () => done()); child.stdin.end(); }) };
  };
  const age = (path: string, ms: number): void => {
    if (statSync(path).isDirectory()) for (const name of readdirSync(path)) age(join(path, name), ms);
    utimesSync(path, (Date.now() - ms) / 1000, (Date.now() - ms) / 1000);
  };
  let made = 0;
  /** The folders of an update that was cut off while npm ran. `worker` still has its copy of the native file loaded. */
  const leftover = async () => {
    const id = `suite${++made}`.padEnd(6, "x").slice(0, 6), scratch = join(parent, `cotal-update-${id}`), cache = join(scratch, `cotal-update-npm-${id}`);
    for (const folder of ["_cacache/content-v2", "_cacache/tmp", "cotal-npmrc-abcDEF"]) mkdirSync(join(cache, folder), { recursive: true });
    mkdirSync(join(scratch, "node-compile-cache"));
    writeFileSync(join(scratch, "node-compile-cache", "entry"), "compiled");
    writeFileSync(join(cache, "_cacache", "content-v2", "part"), "downloaded");
    writeFileSync(join(cache, "cotal-npmrc-abcDEF", "npmrc"), "registry=http://127.0.0.1:9/\n");
    writeFileSync(join(cache, "install.log"), "");
    const worker = await holder("copy", cache);
    const binding = join(cache, readdirSync(cache).find(name => name.startsWith(".binding-"))!);
    return { scratch, cache, worker, native: join(binding, readdirSync(binding)[0]!) };
  };
  const list = (path: string): string => readdirSync(path, { recursive: true }).map(String).sort().join("|");
  const clean = (): void => collectUpdateCaches(parent);
  try {
    const live = await leftover();
    age(live.scratch, 2 * day);
    const before = list(live.scratch);
    clean();
    check(list(live.scratch) === before, "while the worker runs, its folder stays whole, also after two days");
    let code: unknown;
    try { unlinkSync(live.native); } catch (error) { code = (error as NodeJS.ErrnoException).code; }
    console.log(`  Windows answers ${String(code)} to deleting the loaded file`);
    check(code !== undefined && existsSync(live.native), "Windows does not delete the file that the worker has loaded");
    await live.worker.end();
    clean();
    check(!existsSync(live.scratch), "once the worker has ended, the whole folder goes");

    for (const [name, change] of [
      ["an unknown name inside", left => writeFileSync(join(left.cache, "notes.txt"), "mine")],
      ["an unknown name beside it", left => writeFileSync(join(left.scratch, "notes.txt"), "mine")],
      ["a second native copy", left => mkdirSync(join(left.cache, ".binding-abcDEF"))],
      ["no native copy", left => rmSync(join(left.native, ".."), { recursive: true })],
      ["a second link to the native copy", left => linkSync(left.native, join(parent, "second-link.node"))],
    ] as [string, (left: Awaited<ReturnType<typeof leftover>>) => void][]) {
      const left = await leftover();
      await left.worker.end();
      change(left);
      age(left.scratch, 2 * day);
      const whole = list(left.scratch);
      clean();
      check(list(left.scratch) === whole, `with ${name} it stays whole`);
      rmSync(left.scratch, { recursive: true, force: true });
    }
    for (const [name, ms] of [["23 hours ago", 23 * 60 * 60_000], ["in the future", -day]] as const) {
      const left = await leftover();
      await left.worker.end();
      age(left.scratch, 2 * day);
      age(join(left.cache, "_cacache", "content-v2", "part"), ms);
      const whole = list(left.scratch);
      clean();
      check(list(left.scratch) === whole, `with one file touched ${name} it stays whole`);
      rmSync(left.scratch, { recursive: true, force: true });
    }

    // The clean-up is stopped half way: another process has a file of the cache loaded.
    const cut = await leftover();
    await cut.worker.end();
    const held = join(cut.cache, "_cacache", "tmp", "held.node");
    copyFileSync(cut.native, held);
    const other = await holder("file", held);
    age(cut.scratch, 2 * day);
    clean();
    check(existsSync(held) && !existsSync(cut.native) && !existsSync(join(cut.cache, "cotal-npmrc-abcDEF")), "a clean-up that can't finish has removed the copy of the npm settings");
    await other.end();
  } finally { rmSync(parent, { recursive: true, force: true, maxRetries: 5 }); }
  console.log(`update-scratch-win32 smoke: ${cells} passed, 0 failed`);
  emitSentinel({ passed: cells, failed: 0 });
}
