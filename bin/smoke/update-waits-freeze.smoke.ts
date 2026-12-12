/**
 * Two more of the update's waits count only the time the update ran: the target's pre-install check (120 s) and the daemon
 * client's wait for a reply. When the computer sleeps, or every process is stopped with SIGSTOP, the clock moves while nothing
 * runs; on macOS a Node timer keeps counting through a system sleep, so a plain setTimeout limit comes due the moment the computer
 * wakes, and a step that was never slow is refused.
 *
 * The clock is node:test's mock timers, as in implementations/cli/smoke/update-limits-freeze.smoke.ts: a pause is the mocked clock
 * set forward while no timer ran. The pre-install check runs the real targetExecutionPreinstall against a child that waits for the
 * cell to release it; the reply wait runs the real readLine on a local socket whose other end answers when the cell says. The awake
 * controls keep each limit as it was: a step that really hangs is still stopped at its limit, in the same words, and the reply
 * wait's sentence stays the one the update compares.
 *
 * Run: pnpm smoke:update-waits-freeze
 */
import { mock } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { targetExecutionPreinstall } from "../daemon/execution-preinstall-client.js";
import { readLine } from "../daemon/client.js";
import { isDaemonStatusInterrupted } from "../daemon/update-generation.js";

let passed = 0, failed = 0;
async function check(name: string, run: () => Promise<void>): Promise<void> {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try { await run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ FAIL: ${name}`, error instanceof Error ? error.message : error); }
  finally { mock.timers.reset(); }
}
function expect(cond: boolean, detail: unknown): void {
  if (!cond) throw new Error(JSON.stringify(detail));
}
const yieldOnce = () => new Promise<void>(resolve => setImmediate(resolve));
/** Wait, in real time and without moving the mocked clock, for `test` to hold. */
async function until(test: () => boolean, label: string): Promise<void> {
  for (const end = performance.now() + 10_000; !test();) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${label}`);
    await yieldOnce();
  }
}
/** Let `seconds` of running time pass, a second at a time, letting the step's own work run between them. */
async function run(seconds: number, done?: () => boolean): Promise<void> {
  for (let i = 0; i < seconds && !done?.(); i++) { mock.timers.tick(1000); await yieldOnce(); }
}
/** The computer sleeps for `ms`: the clock moves forward with no timer run in between. Then it wakes and runs for one second, so
 *  every timer that came due in the pause fires before anything answers. */
async function pause(ms: number): Promise<void> {
  mock.timers.setTime(Date.now() + ms);
  await run(1);
}
/** Let a settling promise finish, moving the mocked clock at the pace of the real one in 25 ms steps, so a child's own
 *  signal handling and the step's kill grace run as they would. */
async function settle<T>(work: Promise<T>, limitMs = 20_000): Promise<T> {
  let done = false;
  work.then(() => { done = true; }, () => { done = true; });
  for (const end = performance.now() + limitMs; !done;) {
    if (performance.now() > end) throw new Error(`the step did not settle within ${limitMs / 1000} s`);
    const step = performance.now() + 25;
    while (performance.now() < step && !done) await yieldOnce();
    mock.timers.tick(25);
    await yieldOnce();
  }
  return work;
}
type Outcome<T> = { ok: true; value: T } | { ok: false; error: Error };
const outcomeOf = <T>(work: Promise<T>): Promise<Outcome<T>> =>
  work.then(value => ({ ok: true as const, value }), (error: Error) => ({ ok: false as const, error }));

const root = mkdtempSync(join(tmpdir(), "cotal-waits-freeze-"));
const RECEIPT = "const r=JSON.parse(process.argv[2]);console.log('COTAL_PREINSTALL_RESULT '+JSON.stringify({v:1,nonce:r.nonce,installedEntry:r.installedEntry,hostedSpaces:[],occupied:0,admission:{disposition:'restart-empty',occupied:0,hostedSpaces:[]}}));";

/** A retained target whose declared pre-install check is `code`. */
function target(name: string, code: string): { dir: string; installed: string } {
  const dir = mkdtempSync(join(root, `${name}-`));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ cotalPreinstall: { v: 1, entry: "./dist/check.cjs" } }));
  writeFileSync(join(dir, "dist/check.cjs"), code);
  return { dir, installed: join(dir, "installed.js") };
}
const preinstall = (t: { dir: string; installed: string }) =>
  targetExecutionPreinstall(t.dir, t.installed, [process.execPath, t.installed, "daemon", "serve"], {});

/** A listening socket whose accepted connection answers when the cell calls `answer`, and the client end connected to it. */
async function daemonPair(name: string): Promise<{ client: Socket; answer: (line: string) => void; close: () => void }> {
  const path = join(mkdtempSync(join(root, `${name}-`)), "d.sock");
  let accepted: Socket | undefined;
  const server: Server = createServer(sock => { accepted = sock; });
  await new Promise<void>(resolve => server.listen(path, resolve));
  const client = connect(path);
  await new Promise<void>((resolve, reject) => { client.once("connect", resolve); client.once("error", reject); });
  await until(() => accepted !== undefined, "the accepted connection");
  return {
    client,
    answer: line => accepted?.write(`${line}\n`),
    close: () => { client.destroy(); accepted?.destroy(); server.close(); },
  };
}

if (process.platform === "win32") {
  console.log("  - skipped on win32: the staged pre-install check runs on Linux and macOS, and the reply wait is read here over a Unix socket");
} else {
  try {
    await check("a 200 s pause during a 120 s pre-install check does not refuse it; the check's answer after the wake is used", async () => {
      const started = join(root, "started-pause"), release = join(root, "release-pause");
      const t = target("pause", `const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(started)},"");while(!fs.existsSync(${JSON.stringify(release)}))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);${RECEIPT}`);
      const result = outcomeOf(preinstall(t));
      await until(() => existsSync(started), "the pre-install child");
      await run(5);
      await pause(200_000);
      writeFileSync(release, "");
      const settled = await settle(result);
      expect(settled.ok, settled.ok ? undefined : settled.error.message);
    });
    await check("control: awake, a pre-install check that never answers is still stopped after 120 s, in the same words", async () => {
      const started = join(root, "started-hang");
      const t = target("hang", `require("node:fs").writeFileSync(${JSON.stringify(started)},"");process.on("SIGTERM",()=>{});setInterval(()=>{},1000);`);
      let settledEarly = false;
      const result = outcomeOf(preinstall(t));
      void result.then(() => { settledEarly = true; });
      await until(() => existsSync(started), "the pre-install child");
      await run(119, () => settledEarly);
      const early = settledEarly;
      await run(2, () => settledEarly);
      const settled = await settle(result);
      const reason = settled.ok ? undefined : (settled.error as Error & { reason?: unknown }).reason;
      expect(!early && !settled.ok && settled.error.message === "target pre-install checks timed out" && reason === "target pre-install checks timed out",
        { early, message: settled.ok ? "resolved" : settled.error.message, reason: reason ?? null });
    });

    await check("a 30 s pause during a 5 s wait for the daemon's reply does not refuse it; the reply after the wake is used", async () => {
      const pair = await daemonPair("reply-pause");
      try {
        const reply = outcomeOf(readLine(pair.client, 5000));
        await run(1);
        await pause(30_000);
        pair.answer("{\"ok\":true}");
        const settled = await settle(reply);
        expect(settled.ok && settled.value === "{\"ok\":true}", settled.ok ? settled.value : settled.error.message);
      } finally { pair.close(); }
    });
    await check("control: awake, a daemon that never answers still ends the 5 s reply wait, in the same words", async () => {
      const pair = await daemonPair("reply-hang");
      try {
        let settledEarly = false;
        const reply = outcomeOf(readLine(pair.client, 5000));
        void reply.then(() => { settledEarly = true; });
        await run(4, () => settledEarly);
        const early = settledEarly;
        await run(2, () => settledEarly);
        const settled = await settle(reply);
        expect(!early && !settled.ok && settled.error.message === "timed out waiting for the daemon's reply",
          { early, message: settled.ok ? settled.value : settled.error.message });
      } finally { pair.close(); }
    });
    await check("the reply wait's timeout keeps its sentence byte for byte, and the update still reads it as an interrupted status", async () => {
      // update-generation.ts (isDaemonStatusInterrupted) and update-restore-fence.ts compare this exact sentence.
      const pair = await daemonPair("reply-sentence");
      try {
        const reply = outcomeOf(readLine(pair.client, 1000));
        await run(2);
        const settled = await settle(reply);
        const message = settled.ok ? null : settled.error.message;
        expect(message === "timed out waiting for the daemon's reply" && !settled.ok && isDaemonStatusInterrupted(settled.error),
          { message, interrupted: settled.ok ? null : isDaemonStatusInterrupted(settled.error) });
      } finally { pair.close(); }
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

console.log(`\nupdate-waits-freeze.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || (process.platform !== "win32" && passed !== 5)) process.exitCode = 1;
