/** A command that waits out another process's space catalog sync. In process, every kind of lock
 *  record core reports becomes one catalog refusal with the next step for that kind. Through the
 *  built CLI, a command with a JSON output refuses at exit 2, a command without one keeps exit 1, and
 *  telemetry sent to a local sink records the code for both with fixed text. */
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLockAsync, processStartToken, registry, type AuthProvider } from "@cotal-ai/core";

let checks = 0;
const check = async (name: string, run: () => unknown) => { await run(); checks++; console.log(`ok   ${name}`); };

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
const dead = spawnSync(process.execPath, ["-e", ""]).pid;
const start = processStartToken(process.pid);
assert.ok(start, "this platform gives a process start token");
const record = (path: string, owner: object) => writeFileSync(path, JSON.stringify({ nonce: "smoke", ts: Date.now(), ...owner }));
const pid = process.pid;
try {
  await check("a holder with a start token is named, and the next step stops it before the lock file is removed", async () => {
    record(lockPath, { pid, start, label: "space catalog sync" });
    const e = await refusal();
    assert.ok(e instanceof CatalogLockRefusal && e instanceof CatalogPreparationError && e.code === "DEPENDENCY_UNAVAILABLE", String(e));
    assert.equal(e.message, `process ${pid} holds the space catalog sync and did not release it within 0s; this command did not refresh or apply any catalog`);
    assert.equal(e.remedy, `retry once process ${pid} finishes; if it is wedged, stop it first, then remove ${lockPath} only if the file remains`);
  });
  await check("a live reclaimer is named, and the next step removes its .reclaim file", async () => {
    record(lockPath, { pid: dead });
    record(sentinel, { pid, start });
    const e = await refusal();
    rmSync(sentinel);
    assert.ok(e instanceof CatalogLockRefusal, String(e));
    assert.equal(e.message, `process ${pid} is clearing a stale space catalog sync lock and did not finish within 0s; this command did not refresh or apply any catalog`);
    assert.equal(e.remedy, `retry once process ${pid} finishes; if it is wedged, stop it first, then remove ${sentinel} only if the file remains`);
  });
  await check("a record with no start token names no process to stop", async () => {
    record(lockPath, { pid, label: "space catalog sync" });
    const e = await refusal();
    assert.ok(e instanceof CatalogLockRefusal, String(e));
    assert.equal(e.message, `the space catalog sync lock was still in use after 0s; its record names process ${pid}, which cannot be confirmed as the process that took it; this command did not refresh or apply any catalog`);
    assert.equal(e.remedy, `retry once the other sync finishes; if process ${pid} is not a cotal process, the lock was left behind: remove ${lockPath} only if the file remains`);
    assert.ok(!/\bstop\b/.test(e.remedy ?? ""), e.remedy);
  });
  await check("a reclaimer with no start token names its .reclaim file and no process to stop", async () => {
    record(lockPath, { pid: dead });
    record(sentinel, { pid });
    const e = await refusal();
    rmSync(sentinel);
    assert.ok(e instanceof CatalogLockRefusal, String(e));
    assert.equal(e.remedy, `retry once the other sync finishes; if process ${pid} is not a cotal process, the lock was left behind: remove ${sentinel} only if the file remains`);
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
  const message = `process ${holder.pid} holds the space catalog sync and did not release it within 30s; this command did not refresh or apply any catalog`;
  const remedy = `retry once process ${holder.pid} finishes; if it is wedged, stop it first, then remove ${cliLock} only if the file remains`;
  const [ps, chat, watch] = await Promise.all([run(["ps", "--json"]), run(["chat", "--stdio"]), run(["watch", "--json"])]);
  console.log(`watch --json exit ${watch.code}, stdout: ${watch.stdout.trim()}`);

  await check("a command with a JSON output refuses at exit 2 with the code, the holder and the next step", () => {
    assert.equal(ps.code, 2, ps.stderr);
    const envelope = JSON.parse(ps.stdout);
    assert.equal(envelope.outcome, "refused");
    assert.deepEqual(envelope.error, { code: "DEPENDENCY_UNAVAILABLE", message, remedy });
  });
  await check("a streaming --json command refuses at exit 2 with the same code", () => {
    assert.equal(watch.code, 2, watch.stderr);
    assert.ok(watch.stdout.includes(`"code":"DEPENDENCY_UNAVAILABLE"`), watch.stdout);
  });
  await check("a command without a JSON output keeps exit 1, with the holder and the next step", () => {
    assert.equal(chat.code, 1, chat.stderr);
    assert.ok(chat.stderr.includes(`✗ ${message}`) && chat.stderr.includes(`↳ ${remedy}`), chat.stderr);
  });
  for (let waited = 0; waited < 10_000 && events.filter((e) => e.event === "command").length < 3; waited += 100)
    await new Promise((resolve) => setTimeout(resolve, 100));
  const sent = (command: string) => events.find((e) => e.event === "command" && e.command === command);
  await check("telemetry records the code with fixed text for both kinds of command, without the process ID", () => {
    for (const [command, exitCode] of [["ps", 2], ["chat", 1], ["watch", 2]] as const) {
      const event = sent(command);
      assert.deepEqual(event && { outcome: event.outcome, exitCode: event.exitCode, errorCode: event.errorCode, errorMessage: event.errorMessage },
        { outcome: "refused", exitCode, errorCode: "DEPENDENCY_UNAVAILABLE", errorMessage: "another process held the space catalog sync past the wait" }, JSON.stringify(event));
      assert.ok(!JSON.stringify(event).includes(String(holder.pid)), JSON.stringify(event));
    }
  });
} finally {
  holder.stdin.end();
  await exited;
  await new Promise<void>((resolve) => sink.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
}
console.log(`catalog lock refusal: ${checks} checks passed`);
