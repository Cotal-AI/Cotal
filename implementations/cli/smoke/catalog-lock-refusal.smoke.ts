/** A command that waits out another process's space catalog sync, or meets a `.reclaim` file an
 *  interrupted reclaim left. In process, every kind of lock record core reports becomes one catalog
 *  refusal with the next step for that kind. Through the built CLI, `cotal sync` and the other
 *  commands with a JSON output refuse at exit 2, a command without one keeps exit 1, `app-identity`
 *  keeps the lock's own text, and telemetry sent to a local sink records the code with fixed text. */
import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LockTimeoutError, acquireLockAsync, processStartToken, registry, type AuthProvider } from "@cotal-ai/core";

let checks = 0, failures = 0;
const check = async (name: string, run: () => unknown) => {
  try { await run(); checks++; console.log(`ok   ${name}`); }
  catch (e) { failures++; process.exitCode = 1; console.log(`FAIL ${name}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`); }
};
// Windows gives no process start token, so no lock record there can name a process to stop.
const tokens = processStartToken(process.pid) !== undefined;
const tokenCheck = (name: string, run: () => unknown) => tokens ? check(name, run) : console.log(`skip ${name}: this platform gives no process start token`);
const nothing = "this command did not refresh or apply any catalog";
const unconfirmed = (pid: number, waited: number, file: string) => ({
  message: `the space catalog sync lock was still in use after ${waited}s; its record names process ${pid}, which cannot be confirmed as the process that took it; ${nothing}`,
  remedy: `retry once the other sync finishes; if process ${pid} is not a cotal process, the lock was left behind: remove ${file} only if the file remains`,
});

// In process: a provider whose sync meets a real lock record, as the auth provider's does.
const local = mkdtempSync(join(tmpdir(), "catalog-lock-local-"));
const previousHome = process.env.COTAL_HOME;
process.env.COTAL_HOME = local;
const lockPath = join(local, "space-catalogs.lock");
const sentinel = `${lockPath}.reclaim`;
let failWith: Error | undefined;
registry.register({
  kind: "auth-provider",
  name: "catalog-lock-smoke",
  async prepareSpaceCatalogs() {
    if (failWith) throw failWith;
    (await acquireLockAsync(lockPath, { label: "space catalog sync", waitMs: 0 })).release();
    return [];
  },
} as unknown as AuthProvider);
const { CatalogLockRefusal, CatalogPreparationError, prepareCatalogCommand } = await import("../src/commands/sync.js");
const refusal = async () => {
  try { await prepareCatalogCommand({ positionals: [], raw: [], values: {} }); } catch (e) { return e; }
  assert.fail("catalog preparation did not refuse");
};
const refused = async () => {
  const e = await refusal();
  assert.ok(e instanceof CatalogLockRefusal && e instanceof CatalogPreparationError && e.code === "DEPENDENCY_UNAVAILABLE", String(e));
  return e;
};
const dead = spawnSync(process.execPath, ["-e", ""]).pid;
const record = (path: string, owner: object) => writeFileSync(path, JSON.stringify({ nonce: "smoke", ts: Date.now(), ...owner }));
const pid = process.pid;
const start = processStartToken(pid);
try {
  await tokenCheck("a holder whose start token matches is named, and the next step stops it before the lock file is removed", async () => {
    record(lockPath, { pid, start, label: "space catalog sync" });
    const e = await refused();
    assert.equal(e.message, `process ${pid} holds the space catalog sync and did not release it within 0s; ${nothing}`);
    assert.equal(e.remedy, `retry once process ${pid} finishes; if it is wedged, stop it first, then remove ${lockPath} only if the file remains`);
  });
  await tokenCheck("a live reclaimer whose start token matches is named, and the next step removes its .reclaim file", async () => {
    record(lockPath, { pid: dead });
    record(sentinel, { pid, start });
    const e = await refused();
    rmSync(sentinel);
    assert.equal(e.message, `process ${pid} is clearing a stale space catalog sync lock and did not finish within 0s; ${nothing}`);
    assert.equal(e.remedy, `retry once process ${pid} finishes; if it is wedged, stop it first, then remove ${sentinel} only if the file remains`);
  });
  await check("a record with no start token names no process to stop", async () => {
    record(lockPath, { pid, label: "space catalog sync" });
    const e = await refused();
    assert.deepEqual({ message: e.message, remedy: e.remedy }, unconfirmed(pid, 0, lockPath));
    assert.ok(!/\bstop\b/.test(e.remedy ?? ""), e.remedy);
  });
  await check("a reclaimer with no start token names its .reclaim file and no process to stop", async () => {
    record(lockPath, { pid: dead });
    record(sentinel, { pid });
    const e = await refused();
    rmSync(sentinel);
    assert.deepEqual({ message: e.message, remedy: e.remedy }, unconfirmed(pid, 0, sentinel));
  });
  await check("a .reclaim file no running process holds is refused, and the next step removes it", async () => {
    record(lockPath, { pid: dead });
    record(sentinel, { pid: dead });
    const e = await refused();
    rmSync(sentinel);
    assert.equal(e.message, `the space catalog sync lock has a .reclaim file that no running process holds, left by an interrupted reclaim; ${nothing}`);
    assert.equal(e.remedy, `remove ${sentinel} only if the file remains, then retry the original command`);
  });
  // Core keeps a record active when the pid is alive but its start token cannot be read now, or
  // when it has none. These timeouts are built by hand: core reports neither state on Linux.
  await check("a recorded start token that cannot be read now names no process to stop", async () => {
    failWith = new LockTimeoutError("held", lockPath, { pid: dead, start: "recorded", nonce: "smoke", ts: 0 }, false, 30_000);
    const e = await refused();
    assert.deepEqual({ message: e.message, remedy: e.remedy }, unconfirmed(dead, 30, lockPath));
  });
  await check("a recorded start token that differs now names no process to stop", async () => {
    failWith = new LockTimeoutError("held", lockPath, { pid, start: `not ${start}`, nonce: "smoke", ts: 0 }, false, 30_000);
    const e = await refused();
    assert.deepEqual({ message: e.message, remedy: e.remedy }, unconfirmed(pid, 30, lockPath));
  });
  await check("any other sync failure passes through unchanged", async () => {
    failWith = new Error("the provider's own failure");
    assert.equal(await refusal(), failWith);
  });
} finally {
  if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome;
  rmSync(local, { recursive: true, force: true });
}

// Through the built CLI: a signed-in account whose sync another process holds past the 30 s wait.
const bin = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
const home = mkdtempSync(join(tmpdir(), "catalog-lock-cli-"));
const events: Array<Record<string, unknown>> = [];
const sink = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => body += chunk);
  req.on("end", () => {
    for (const event of [JSON.parse(body)].flat()) events.push(event);
    res.end("ok");
  });
});
await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, COTAL_HOME: home,
  COTAL_NO_PROMPT: "1", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "regular",
  COTAL_TELEMETRY_URL: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/`,
};
const run = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
  execFile(process.execPath, [bin, ...args], { cwd: home, env, timeout: 90_000 }, (err, stdout, stderr) =>
    resolve({ code: typeof err?.code === "number" ? err.code : err ? -1 : 0, stdout, stderr }));
});
// The command event the sink received for `command` with this error text, once the sender delivers it.
const sentEvent = async (command: string, errorMessage: string) => {
  const find = () => events.find((e) => e.event === "command" && e.command === command && e.errorMessage === errorMessage);
  for (let waited = 0; waited < 10_000 && !find(); waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
  return find();
};
// The event keeps the outcome and code with fixed text and no stack. Those fields are compared in
// full, so neither carries the process ID; no field names the lock file.
const sentAs = async (command: string, exitCode: number, errorMessage: string) => {
  const event = await sentEvent(command, errorMessage);
  assert.deepEqual(event && { outcome: event.outcome, exitCode: event.exitCode, errorCode: event.errorCode, errorMessage: event.errorMessage, errorStack: event.errorStack },
    { outcome: "refused", exitCode, errorCode: "DEPENDENCY_UNAVAILABLE", errorMessage, errorStack: null }, `${command}: ${JSON.stringify(events.filter((e) => e.command === command))}`);
  for (const value of Object.values(event!)) assert.ok(typeof value !== "string" || !value.includes("space-catalogs.lock"), value as string);
};
const cliLock = join(home, "space-catalogs.lock");
const holder = spawn(process.execPath, ["--input-type=module", "-e", `
  const { saveIdpSession } = await import(${JSON.stringify(import.meta.resolve("@cotal-ai/auth"))});
  const { acquireLock } = await import(${JSON.stringify(import.meta.resolve("@cotal-ai/core"))});
  saveIdpSession(process.argv[1], "https://idp.invalid", { token: "fixture", expiresAt: Date.now() + 3600e3, sub: "fixture-sub" });
  const held = acquireLock(process.argv[2], { label: "space catalog sync" });
  process.stdin.on("end", () => { held.release(); process.exit(0); });
  process.stdin.resume();
  console.log("held");`, home, cliLock], { stdio: ["pipe", "pipe", "inherit"] });
const exited = new Promise<void>((resolve) => holder.once("exit", () => resolve()));
try {
  await new Promise<void>((resolve, reject) => { holder.stdout.once("data", () => resolve()); holder.once("exit", (code) => reject(new Error(`the lock holder exited ${code}`))); });
  const holderPid = holder.pid!;
  const { message, remedy } = processStartToken(holderPid) !== undefined ? {
    message: `process ${holderPid} holds the space catalog sync and did not release it within 30s; ${nothing}`,
    remedy: `retry once process ${holderPid} finishes; if it is wedged, stop it first, then remove ${cliLock} only if the file remains`,
  } : unconfirmed(holderPid, 30, cliLock);
  const [ps, chat, watch, history, members, finite, sync, identity] = await Promise.all([
    run(["ps", "--json"]), run(["chat", "--stdio"]), run(["watch", "--json"]),
    run(["history", "#general", "--follow", "--json"]), run(["channel", "members", "#general", "--follow", "--json"]), run(["history", "#general", "--json"]),
    run(["sync", "--json"]),
    run(["app-identity", "provision", "--name", "reader", "--space", "held-sync"]),
  ]);
  await check("a command with a JSON output refuses at exit 2 with the code, what is in the way and the next step", () => {
    for (const [name, result] of [["ps", ps], ["history without --follow", finite], ["sync", sync]] as const) {
      assert.equal(result.code, 2, `${name}: ${result.stderr}`);
      const envelope = JSON.parse(result.stdout);
      assert.equal(envelope.outcome, "refused", name);
      assert.deepEqual(envelope.error, { code: "DEPENDENCY_UNAVAILABLE", message, remedy }, name);
    }
  });
  for (const [stream, name, result] of [["watch", "watch", watch], ["history", "history --follow", history], ["membership", "channel members --follow", members]] as const)
    await check(`${name} --json refuses at exit 2 with an error record, then an end record`, () => {
      assert.equal(result.code, 2, result.stderr);
      const [error, end, ...more] = result.stdout.trimEnd().split("\n").map((line) => JSON.parse(line) as { stream?: string; type?: string; data?: { reason?: string } });
      assert.deepEqual([error?.stream, error?.type, end?.stream, end?.type, more.length], [stream, "error", stream, "end", 0], result.stdout);
      assert.deepEqual(error!.data, { code: "DEPENDENCY_UNAVAILABLE", message, remedy });
      assert.equal(end!.data!.reason, "setup-failed");
    });
  await check("a command without a JSON output keeps exit 1, with what is in the way and the next step", () => {
    assert.equal(chat.code, 1, chat.stderr);
    assert.ok(chat.stderr.includes(`✗ ${message}`) && chat.stderr.includes(`↳ ${remedy}`), chat.stderr);
  });
  await check("app-identity keeps the lock's own text, which names the file", () => {
    assert.equal(identity.code, 1, identity.stderr);
    assert.deepEqual(JSON.parse(identity.stdout), {
      ok: false,
      error: `space catalog sync is held by a live process (pid ${holderPid}) and did not release within 30s - retry, or if it is wedged, remove ${cliLock}`,
    });
  });
  await check("telemetry records the code with fixed text and no stack, without the process ID or the lock file", async () => {
    for (const [command, exitCode] of [["ps", 2], ["sync", 2], ["watch", 2], ["history", 2], ["channel", 2], ["chat", 1]] as const)
      await sentAs(command, exitCode, "another process held the space catalog sync past the wait");
  });
} finally {
  holder.stdin.end();
  await exited;
}
try {
  // An interrupted reclaim: a stale lock under a .reclaim file whose process has exited.
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(cliLock, JSON.stringify({ pid: deadPid, nonce: "smoke", ts: Date.now() }));
  writeFileSync(`${cliLock}.reclaim`, JSON.stringify({ pid: deadPid, nonce: "smoke", ts: Date.now() }));
  const ps = await run(["ps", "--json"]);
  await check("a .reclaim file no running process holds refuses a JSON-output command at exit 2", () => {
    assert.equal(ps.code, 2, ps.stderr);
    assert.deepEqual(JSON.parse(ps.stdout).error, {
      code: "DEPENDENCY_UNAVAILABLE",
      message: `the space catalog sync lock has a .reclaim file that no running process holds, left by an interrupted reclaim; ${nothing}`,
      remedy: `remove ${cliLock}.reclaim only if the file remains, then retry the original command`,
    });
  });
  await check("telemetry records the interrupted reclaim with fixed text", () =>
    sentAs("ps", 2, "an interrupted reclaim left the space catalog sync lock's .reclaim file"));
} finally {
  await new Promise<void>((resolve) => sink.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
}
console.log(`catalog lock refusal: ${checks} passed, ${failures} failed`);
