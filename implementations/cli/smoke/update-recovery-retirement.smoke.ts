import "./update-isolation.js";
import strictAssert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processStartToken } from "@cotal-ai/workspace";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";

const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert;
const root = mkdtempSync(join(tmpdir(), "update-recovery-retirement-"));
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
const fixture = join(import.meta.dirname, "update-recovery.fixture.ts");
const now = Date.now();
function cell(name: string) {
  const base = join(root, name);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: join(base, "home"), COTAL_HOME: join(base, "cotal"), XDG_CONFIG_HOME: join(base, "config"), TMPDIR: join(base, "tmp"), DO_NOT_TRACK: "1", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", RECOVERY_TEST_NOW: String(now) };
  for (const path of [env.HOME, env.COTAL_HOME, env.TMPDIR, join(env.XDG_CONFIG_HOME, "cotal"), join(base, "foreign/.update-snapshot-old")]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const foreign = join(base, "foreign/.update-snapshot-old");
  writeFileSync(join(foreign, "untouched"), "foreign snapshot bytes\n");
  const record = { v: 1, previous: "0.13.1", target: "0.14.0", installed: "unknown", phase: "paused", snapshot: foreign, owner: { pid: 2147483647, start: "dead-start", nonce: "old-owner" }, reason: "interrupted update", recordedAt: "2026-11-12T00:00:00.000Z" };
  const receipt = join(env.COTAL_HOME, "update-recovery.json");
  const attempt = join(env.COTAL_HOME, "update-attempt.json");
  const observation = join(env.COTAL_HOME, "update-recovery-observed.json");
  const save = (value: unknown = record) => writeFileSync(receipt, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  save();
  writeFileSync(attempt, '{"failures":2,"result":"old attempt","next":0}\n');
  const run = (extra: Record<string, string> = {}, words = ["update", "--self"]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", fixture, ...words], { env: { ...env, ...extra }, encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(result.error, undefined);
    return { code: result.status, output: result.stdout + result.stderr };
  };
  const retained = () => readdirSync(env.COTAL_HOME).filter(name => name.startsWith("update-recovery-retained-"));
  return { env, record, receipt, attempt, observation, foreign, save, run, retained };
}

for (const mode of ["manual", "auto", "no-config"] as const) {
  const c = cell(`dead-${mode}`);
  // A config home that does not exist yet cannot own the foreign snapshot, and is no reason to stop the update.
  if (mode === "no-config") rmSync(c.env.XDG_CONFIG_HOME, { recursive: true });
  const before = [readFileSync(c.receipt), readFileSync(c.attempt)];
  const foreignBefore = readFileSync(join(c.foreign, "untouched"));
  const check = c.run({}, ["update", "--check"]);
  assert.equal(check.code, 0, check.output);
  assert.match(check.output, /retain these unusable records and continue/);
  assert.deepEqual(readFileSync(c.receipt), before[0], "check does not rewrite recovery");
  assert.equal(existsSync(c.observation), false, "check never starts observation");
  const result = c.run(mode === "auto" ? { COTAL_AUTO_UPDATE: "1" } : {});
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /Retained unusable interrupted-update records in .*; continuing the update/);
  assert.match(result.output, /ordinary reconciliation completed/);
  assert.equal(c.retained().length, 1);
  const destination = join(c.env.COTAL_HOME, c.retained()[0]!);
  assert.deepEqual(readFileSync(join(destination, "update-recovery.json")), before[0]);
  assert.deepEqual(readFileSync(join(destination, "update-attempt.json")), before[1]);
  assert.deepEqual(readFileSync(join(c.foreign, "untouched")), foreignBefore);
  assert.deepEqual(readdirSync(c.foreign), ["untouched"]);
}

for (const lookupFails of [false, true]) {
  const c = cell(lookupFails ? "lookup-error" : "live");
  c.record.owner = { pid: process.pid, start: processStartToken(process.pid)!, nonce: "live-owner" };
  c.save();
  const before = [readFileSync(c.receipt), readFileSync(c.attempt)];
  const result = c.run(lookupFails ? { RECOVERY_TEST_LOOKUP_FAILURE: "1" } : {});
  assert.equal(result.code, 2, result.output);
  assert.match(result.output, lookupFails ? /Cannot read update owner pid.*process identity access denied/ : new RegExp(`update is in progress in pid ${process.pid}`));
  assert.match(result.output, /Previous 0.13.1, target 0.14.0, recorded 2026-11-12/);
  assert.doesNotMatch(result.output, /OPERATION_UNKNOWN/);
  assert.deepEqual(readFileSync(c.receipt), before[0]);
  assert.deepEqual(readFileSync(c.attempt), before[1]);
  assert.equal(existsSync(c.observation), false);
  assert.deepEqual(c.retained(), []);
}

for (const failed of [false, true]) {
  const c = cell(failed ? "valid-restore-failure" : "valid-startup");
  const local = join(c.env.XDG_CONFIG_HOME, "cotal/.update-snapshot-valid");
  mkdirSync(join(local, "seed"), { recursive: true, mode: 0o700 });
  writeFileSync(join(local, "seed", "restored"), "original seed bytes");
  c.save({ ...c.record, phase: "replacing", snapshot: local });
  const result = c.run(failed ? { RECOVERY_TEST_RESTORE_FAIL: "1" } : { RECOVERY_TEST_STARTUP: "1" });
  if (failed) {
    assert.notEqual(result.code, 0, result.output);
    assert.equal(JSON.parse(readFileSync(c.receipt, "utf8")).phase, "paused");
    assert.equal(existsSync(local), true, "a valid snapshot with a failed restore is never retired");
  } else {
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /startup restored: true/);
    assert.equal(readFileSync(join(c.env.XDG_CONFIG_HOME, "cotal/seed/restored"), "utf8"), "original seed bytes");
  }
  assert.deepEqual(c.retained(), []);
}

if (process.platform === "linux" || process.platform === "darwin") {
  const c = cell("live-valid-snapshot");
  const local = join(c.env.XDG_CONFIG_HOME, "cotal/.update-snapshot-live");
  mkdirSync(local, { mode: 0o700 });
  c.save({ ...c.record, phase: "replacing", snapshot: local, owner: { pid: process.pid, start: processStartToken(process.pid)!, nonce: "live-owner" } });
  const entry = join(import.meta.dirname, "../../../bin/dist/cotal.js");
  const version = (word = "--version") => spawnSync(process.execPath, [entry, word], { env: c.env, encoding: "utf8", timeout: 30000 });
  const live = version("version");
  assert.equal(live.status, 0, live.stderr);
  assert.equal(live.stdout.match(/An update is in progress in pid \d+\. Wait for it to finish\./g)?.length, 1);
  assert.doesNotMatch(live.stdout + live.stderr, /needs repair|interrupted update|update --self/);
  for (const flag of ["--version", "-V"]) {
    const result = version(flag);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, live.stdout);
    assert.equal(result.stderr, live.stderr);
  }
  c.save({ ...c.record, phase: "replacing", snapshot: local });
  const stopped = version();
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /restore the interrupted update/);
}

for (const malformed of [false, true]) {
  const c = cell(malformed ? "malformed-owner" : "missing-owner");
  const { owner: _owner, ...unowned } = c.record;
  c.save(malformed ? { ...unowned, owner: { pid: "not-a-pid" } } : unowned);
  const before = readFileSync(c.receipt);
  const first = c.run();
  assert.equal(first.code, 2, first.output);
  assert.match(first.output, /3600 seconds remaining/);
  const observed = readFileSync(c.observation);
  assert.equal(JSON.parse(observed.toString()).firstObservedAt, now);
  const second = c.run({ RECOVERY_TEST_NOW: String(now + 1000) });
  assert.equal(second.code, 2, second.output);
  assert.match(second.output, /3599 seconds remaining/);
  assert.deepEqual(readFileSync(c.observation), observed, "refusal does not reset first observation");
  assert.deepEqual(readFileSync(c.receipt), before);
  const retired = c.run({ RECOVERY_TEST_NOW: String(now + 3600000) });
  assert.equal(retired.code, 0, retired.output);
  assert.deepEqual(readFileSync(join(c.env.COTAL_HOME, c.retained()[0]!, "update-recovery.json")), before);
  assert.deepEqual(readFileSync(join(c.env.COTAL_HOME, c.retained()[0]!, "update-recovery-observed.json")), observed);
}

{
  const c = cell("changed-record");
  const { owner: _owner, ...unowned } = c.record;
  c.save(unowned);
  assert.equal(c.run().code, 2);
  c.save({ ...unowned, reason: "different record" });
  const changed = c.run({ RECOVERY_TEST_NOW: String(now + 3600000) });
  assert.equal(changed.code, 2, changed.output);
  assert.equal(JSON.parse(readFileSync(c.observation, "utf8")).firstObservedAt, now + 3600000);
}

for (const shape of ["absent", "missing", "file", "symlink", "reused-owner"] as const) {
  const c = cell(shape);
  const local = join(c.env.XDG_CONFIG_HOME, "cotal/.update-snapshot-old");
  if (shape === "file") writeFileSync(local, "not a directory");
  if (shape === "symlink") symlinkSync(c.foreign, local);
  c.save({ ...c.record, snapshot: shape === "absent" ? undefined : shape === "reused-owner" ? c.foreign : local, ...(shape === "reused-owner" ? { owner: { ...c.record.owner, pid: process.pid, start: "prior-boot" } } : {}) });
  const result = c.run();
  assert.equal(result.code, 0, result.output);
  assert.equal(c.retained().length, 1);
}

{
  const c = cell("valid-snapshot");
  const local = join(c.env.XDG_CONFIG_HOME, "cotal/.update-snapshot-valid");
  mkdirSync(join(local, "seed"), { recursive: true, mode: 0o700 });
  writeFileSync(join(local, "seed", "restored"), "original seed bytes");
  c.save({ ...c.record, snapshot: local });
  const result = c.run({}, ["update", "--self", "--space", "test-space"]);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /Restored cotal-ai@0.13.1/);
  assert.match(result.output, /continued through restored entry: .*"update","--self","--space","test-space"/);
  assert.doesNotMatch(result.output, /no newer latest tag/);
  assert.equal(readFileSync(join(c.env.XDG_CONFIG_HOME, "cotal/seed/restored"), "utf8"), "original seed bytes");
  assert.equal(existsSync(local), false);
  assert.deepEqual(c.retained(), []);
}

{
  // The Windows service starts this for an update that was cut off. Two failed attempts don't hold it up, because it installs nothing new.
  const c = cell("windows-restore-only");
  const local = join(c.env.XDG_CONFIG_HOME, "cotal/.update-snapshot-valid");
  mkdirSync(join(local, "seed"), { recursive: true, mode: 0o700 });
  writeFileSync(join(local, "seed", "restored"), "original seed bytes");
  c.save({ ...c.record, target: "0.164.6", phase: "replacing", snapshot: local });
  writeFileSync(c.attempt, '{"version":"0.164.6","failures":2,"result":"interrupted","next":0}\n');
  const result = c.run({ COTAL_AUTO_UPDATE: "1", COTAL_UPDATE_WINDOWS_RESTORE_ONLY: "1" });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /Restored cotal-ai@0.13.1/);
  assert.match(result.output, /recovery operation: reconcile/);
  assert.doesNotMatch(result.output, /continued through restored entry|ordinary reconciliation completed/, "nothing new is installed");
  assert.equal(readFileSync(join(c.env.XDG_CONFIG_HOME, "cotal/seed/restored"), "utf8"), "original seed bytes");
  assert.equal(JSON.parse(readFileSync(c.receipt, "utf8")), null);
  const after = JSON.parse(readFileSync(c.attempt, "utf8"));
  assert.deepEqual([after.version, after.failures, after.result], ["0.164.6", 2, "update failed; restored and reconciled 0.13.1"]);
}

for (const complete of [false, true]) {
  const c = cell(complete ? "completed-rollback" : "partial-rollback");
  const local = join(c.env.XDG_CONFIG_HOME, "cotal/.update-snapshot-completed");
  mkdirSync(local, { mode: 0o700 });
  const from = join(local, "old-entry"), to = join(c.env.XDG_CONFIG_HOME, "cotal", "restored-entry");
  writeFileSync(complete ? to : from, "rollback bytes");
  c.save({ ...c.record, installed: c.record.previous, snapshot: local, renames: [{ from, to, done: complete }] });
  const result = c.run({ RECOVERY_TEST_COMPLETED_ROLLBACK: "1" });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, complete ? /Repaired the paused installation with cotal-ai@0.164.6/ : /Restored cotal-ai@0.13.1/);
  if (complete) assert.doesNotMatch(result.output, /recovery operation: install/, "verified completed rollback does not reinstall the defective previous updater");
  else assert.match(result.output, /recovery operation: install/, "incomplete rollback still uses guarded previous-package restoration");
  assert.equal(JSON.parse(readFileSync(c.receipt, "utf8")), null);
  assert.equal(existsSync(local), false);
}

emitSentinel({ passed: counted.cells(), failed: 0 });
