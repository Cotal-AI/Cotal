/**
 * The shipped install and client against a live daemon, with a recording systemd runner.
 *
 * Predictions, as literals:
 *  - control, the daemon home removed while the service runs: `install --dry-run` answers recovered true, and the real
 *    install answers recovered true and writes the service receipt again;
 *  - the same home holding state but missing its retained service Node copy and its receipt: `install --dry-run` and the
 *    real install each refuse with CONFLICT, "the surviving daemon source does not match this installation's protected
 *    unit; nothing was changed", and the receipt stays absent;
 *  - the home emptied while the service runs, so the folder stays and holds nothing: `install --dry-run` answers recovered
 *    true, and the real install answers recovered true and writes the receipt. Its control, in the same cell: the same empty
 *    home plus one unrelated file, `kept.txt`; the dry run and the real install each refuse with CONFLICT and that same
 *    message, and the receipt stays absent;
 *  - the suite ends exit 0 with its last line "lost-home recovery: stock client verifies the same daemon and refuses an
 *    unverified native owner".
 *
 * The rule the install's plan follows, dry run and real alike: a missing retained service Node copy is tolerated when, as
 * the plan reads it, the daemon home is absent or holds nothing but the install lock's own files. Those are
 * `service-repair.lock` and the names the lock writes beside it (packages/core/src/advisory-lock.ts):
 *    :218 `const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;` and
 *    :240 `const sentinel = `${path}.reclaim`;`,
 * so `service-repair.lock.<16 hex>.tmp` and `service-repair.lock.reclaim`. Any other entry is state, and the plan refuses
 * with CONFLICT. The real install reads the home under service-repair.lock, which it takes after creating the home; the dry
 * run reads it without the lock. The other callers of the same recovery keep the older rule, tolerating the missing copy
 * only while the home is absent: the receipt repair that Repair plans and restores, the lifetime repair's receipt read, and
 * a recorded unit read with recovery. A writer that adds to the home without that lock after the plan has read it is the
 * one window left: startup recovery puts a parked receipt back without it (startup-recovery.ts:473 and :570).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { killAndAwaitExit, skipSuite } from "@cotal-ai/smoke-kit";
import { lostHomeNativeFixture } from "./fixtures/daemon-lost-home.js";

if (process.platform !== "linux") skipSuite("daemon lost-home recovery requires Linux");
const root = mkdtempSync(join(tmpdir(), "lost-home-"));
const runtime = mkdtempSync("/tmp/cotal-rt-");
const home = join(root, "daemon");
const receipt = join(home, "service-unit.json");
const native = lostHomeNativeFixture(root, home, join(root, "home"));
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const env = { ...native.env, HOME: join(root, "home"), USER: process.env.USER, LOGNAME: process.env.LOGNAME, COTAL_HOME: join(root, "home", ".cotal"), XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: join(root, "state"), DO_NOT_TRACK: "1" };
const args = (op: string) => [cli, "daemon", op, "--daemon-home", home];

function call(op: string, ...flags: string[]) {
  const child = spawnSync(process.execPath, [...args(op), "--json", ...flags], { env, cwd: root, encoding: "utf8", timeout: 20_000 });
  assert.ok(child.stdout, child.stderr || child.error?.message);
  return JSON.parse(child.stdout) as { result?: { state?: string; recovered?: boolean; pid?: number; startedAt?: string }; error?: { code: string; message?: string; cause?: { code: string } } };
}

function desktop(request: Record<string, unknown>) {
  const child = spawnSync(process.execPath, args("desktop"), { env, cwd: root, encoding: "utf8", input: `${JSON.stringify(request)}\n`, timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.trim().split("\n").at(-1)!) as { ok?: boolean; result?: { digest?: string; steps?: { step: string; outcome?: string; changed?: string; failed?: string }[] } };
}

let daemon: ChildProcess | undefined;
try {
  for (const dir of [home, env.HOME, env.COTAL_HOME, env.XDG_STATE_HOME]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  assert.equal(call("install").result?.state, "installed");
  daemon = spawn(process.execPath, args("serve"), { env, cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  let incumbent = call("status");
  for (let attempt = 0; incumbent.result?.pid === undefined && attempt < 20; attempt++) {
    await delay(250);
    incumbent = call("status");
  }
  assert.equal(incumbent.result?.pid, daemon.pid, JSON.stringify(incumbent));
  assert.ok(incumbent.result?.startedAt);
  native.running(daemon.pid!, undefined, 0);
  const before = readFileSync(native.calls, "utf8").length;
  // A home that held state before the command, missing only its retained service Node copy and its receipt: both are refused.
  rmSync(join(home, "service-node"), { recursive: true });
  rmSync(receipt);
  assert.ok(readdirSync(home).length > 0, "the home still holds state");
  const keptDry = call("install", "--dry-run"), kept = call("install");
  const conflict = "the surviving daemon source does not match this installation's protected unit; nothing was changed";
  assert.equal(keptDry.error?.code, "CONFLICT", JSON.stringify(keptDry));
  assert.equal(keptDry.error?.message, conflict);
  assert.equal(kept.error?.code, "CONFLICT", JSON.stringify(kept));
  assert.equal(kept.error?.message, conflict);
  assert.equal(existsSync(receipt), false);
  // The control: the whole home removed, which the dry run and the real install both recover.
  rmSync(home, { recursive: true });
  assert.equal(call("install", "--dry-run").result?.recovered, true);
  assert.equal(call("install").result?.recovered, true);
  assert.ok(existsSync(receipt));
  // The home emptied, so the folder stays and holds nothing: both recover. Its control adds one unrelated file: both refuse.
  const empty = () => { for (const entry of readdirSync(home)) rmSync(join(home, entry), { recursive: true }); };
  empty();
  writeFileSync(join(home, "kept.txt"), "state\n");
  const heldDry = call("install", "--dry-run"), held = call("install");
  assert.equal(heldDry.error?.code, "CONFLICT", JSON.stringify(heldDry));
  assert.equal(heldDry.error?.message, conflict);
  assert.equal(held.error?.code, "CONFLICT", JSON.stringify(held));
  assert.equal(held.error?.message, conflict);
  assert.equal(existsSync(receipt), false);
  empty();
  assert.deepEqual(readdirSync(home), [], "the home is empty");
  assert.equal(call("install", "--dry-run").result?.recovered, true);
  assert.equal(call("install").result?.recovered, true);
  assert.ok(existsSync(receipt));

  const restored = call("status");
  assert.equal(restored.result?.pid, daemon.pid, `restored service status: ${JSON.stringify(restored)}`);
  assert.equal(restored.result?.startedAt, incumbent.result.startedAt);
  rmSync(join(home, "daemon.lock"));
  const plan = desktop({ op: "repair-plan" });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.result?.steps?.map(({ step, outcome }) => ({ step, outcome })), [{ step: "service-owner", outcome: "fix" }]);
  const repaired = desktop({ op: "repair-apply", digest: plan.result?.digest, consent: [] });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.result?.steps?.[0]?.changed, "The running background service's record was restored.", JSON.stringify(repaired));
  assert.equal(call("status").result?.pid, daemon.pid);
  rmSync(home, { recursive: true });
  native.running(daemon.pid!, "!/unexpected-directory");
  const overridden = call("install");
  assert.equal(overridden.error?.cause?.code, "LIFETIME_RESTORE_UNAVAILABLE", JSON.stringify(overridden));
  assert.equal(existsSync(receipt), false);
  native.running(daemon.pid!, undefined, process.pid);
  const mismatchedExec = call("install");
  assert.equal(mismatchedExec.error?.cause?.code, "LIFETIME_RESTORE_UNAVAILABLE", JSON.stringify(mismatchedExec));
  assert.equal(existsSync(receipt), false);
  native.running(process.pid, undefined, 0);
  const refused = call("install");
  assert.equal(refused.error?.code, "TARGET_UNAVAILABLE", JSON.stringify(refused));
  assert.equal(existsSync(receipt), false);
  assert.equal(daemon.exitCode, null, "the incumbent is left running when native identity cannot be verified");
  assert.doesNotMatch(readFileSync(native.calls, "utf8").slice(before), /"operation":"(?:start|stop|restart|enable|disable|daemon-reload)"/);
  console.log("lost-home recovery: stock client verifies the same daemon and refuses an unverified native owner");
} finally {
  if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) await killAndAwaitExit(daemon, "SIGTERM");
  rmSync(root, { recursive: true, force: true });
  rmSync(runtime, { recursive: true, force: true });
}
