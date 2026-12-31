import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { win32ProcessBinding } from "../src/win32-process.js";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "win32") skipSuite("Windows job and pseudoconsole facts require Windows");
await run();
emitSentinel({ passed: 2, failed: 0 });

async function until<T>(read: () => T | undefined): Promise<T> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await delay(50)) {
    const value = read();
    if (value !== undefined) return value;
  }
  throw new Error("timed out waiting for fixture");
}

async function run(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "work-job-"));
  const name = `Local\\CotalWorkTest-${randomUUID()}`;
  const script = fileURLToPath(new URL("./fixtures/win32-work-job.ps1", import.meta.url));
  const program = join(root, "console.cjs");
  const ready = join(root, "ready");
  const pidFile = join(root, "pid");
  writeFileSync(program, `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const detached = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    detached.unref();
    writeFileSync(${JSON.stringify(pidFile)}, String(detached.pid));
    process.on('SIGINT', () => console.log('INTERRUPTED'));
    process.stdout.on('resize', () => console.log('RESIZED:' + process.stdout.columns + 'x' + process.stdout.rows));
    console.log('SIZE:' + process.stdout.columns + 'x' + process.stdout.rows + '\\x1b[31mCOLOR\\x1b[0m');
    setInterval(() => {}, 1000);
  `);
  const shell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const options = ["-NoLogo", "-NoProfile", "-File", script];
  const holder = spawn(shell, [...options, "holder", name, process.execPath, program, ready], { stdio: ["ignore", "ignore", "inherit"] });
  const holderExit = new Promise((resolve) => holder.once("exit", resolve));
  const require = createRequire(new URL("../../../bin/package.json", import.meta.url));
  const pty = require("@lydell/node-pty") as { spawn: (file: string, args: string[], options: { cols: number; rows: number }) => {
    pid: number; onData: (fn: (value: string) => void) => void; resize: (cols: number, rows: number) => void; write: (value: string) => void; kill: () => void;
  } };
  let terminal: ReturnType<typeof pty.spawn> | undefined;
  let detached: number | undefined;
  let detachedToken: string | undefined;
  const inspect = (pid: number) => execFileSync(shell, [...options, "inspect", name, String(pid)], { encoding: "utf8", timeout: 15_000 }).trim();
  try {
    await until(() => existsSync(ready) ? true : undefined);
    terminal = pty.spawn(shell, [...options, "member", name, process.execPath, program], { cols: 76, rows: 24 });
    let output = "";
    terminal.onData((data) => { output += data; });
    await until(() => output.includes("COLOR") ? true : undefined);
    detached = await until(() => existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) || undefined : undefined);
    detachedToken = win32ProcessBinding().creationToken(detached);
    assert.ok(detachedToken);
    assert.equal(inspect(terminal.pid), "member");
    assert.equal(inspect(detached), "member");
    assert.equal(inspect(process.pid), "outside");
    console.log("PASS: the pseudoconsole launcher and its detached descendant join the named job; the driver stays outside");
    const pin = win32ProcessBinding().pinProcess(detached);
    try {
      holder.kill();
      await holderExit;
      assert.equal(pin.exited(), false, "non-kill-on-close job must leave the detached child alive");
      const after = inspect(detached);
      console.log(`Named job after last handle closed, with a live member: ${after}`);
      assert.equal(after, "open error 2", "a surviving member is not evidence that the name can be reopened");
      console.log("PASS: a live member can outlast the name after the last handle closes");
    } finally { pin.close(); }
    assert.match(output, /SIZE:76x24/);
    assert.match(output, /\x1b\[31m/);
    console.log("PASS: console size and colour reach the child of the console launcher");
  } finally {
    if (detached && detachedToken && win32ProcessBinding().creationToken(detached) === detachedToken)
      try { process.kill(detached); } catch { /* already stopped */ }
    try { terminal?.kill(); } catch { /* already stopped */ }
    holder.kill();
    await holderExit;
    rmSync(root, { recursive: true, force: true });
  }
}
