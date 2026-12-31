/**
 * The repair door's run-once record is saved and flushed on every OS (#10913 step 3).
 *
 * `flushRecord` must flush the record through a handle that can write to it: on Windows,
 * `FlushFileBuffers` refuses a read-only handle, so a read-only flush would make every save fail
 * and every request from the account answer `failed` with nothing run.
 *
 * Cells (each asserts counts):
 *  F1  `flushRecord` flushes a written record (the file read-write, the folder only off Windows);
 *  F2  the same flush through a read-only handle, as the earlier code opened it: on Windows it is
 *      refused, which is what F1 avoids; elsewhere it passes;
 *  F3  the door saves a plan request's record through that flush: the record on disk carries the
 *      answered revision, and a fresh door reads it back as handled, so the revision never runs again.
 *
 * Runs on Linux, macOS and Windows. It is in `smoke:daemon-install-native`, which the Desktop apps
 * workflow runs on windows-2022.
 *
 * Run: tsx bin/smoke/daemon-cloud-repair-record.smoke.ts
 */
import assert from "node:assert/strict";
import { closeSync, constants, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCloudRepair, type CloudRepairRunner } from "../daemon/cloud-repair.js";
import { flushRecord } from "../daemon/own-file.js";
import type { RepairPlan } from "../daemon/repair.js";

const root = mkdtempSync(join(tmpdir(), "dcrrec-"));
const failures: string[] = [];
let passed = 0;
async function cell(name: string, body: () => Promise<void> | void) {
  try { await body(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL ${name}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); }
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

await cell(`F1 flushRecord flushes a written record on ${process.platform}`, () => {
  const file = join(root, "f1", "repair.json");
  mkdirSync(join(root, "f1"), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ v: 1, handled: 1 }), { mode: 0o600 });
  flushRecord(file);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1, handled: 1 }, "the record is unchanged by the flush");
});
await cell(`F2 a read-only flush ${process.platform === "win32" ? "is refused on Windows" : "passes here"}`, () => {
  const file = join(root, "f2.json");
  writeFileSync(file, "{}", { mode: 0o600 });
  const fd = openSync(file, constants.O_RDONLY);
  let refused = false;
  try { fsyncSync(fd); } catch { refused = true; } finally { closeSync(fd); }
  console.log(`  F2 ${process.platform}: read-only fsync ${refused ? "refused" : "accepted"}`);
  if (process.platform === "win32") assert.ok(refused, "Windows refuses a read-only flush, which is why flushRecord opens the file read-write");
});
await cell("F3 the door saves and flushes a request's record, and a fresh door treats it as handled", async () => {
  const plan: RepairPlan = { digest: "a".repeat(64), steps: [{ step: "spaces", outcome: "ok", found: "Every space on this computer is running." }] };
  const runner: CloudRepairRunner = { plan: async () => plan, apply: async () => ({ result: { steps: plan.steps, repaired: true } }), busy: () => false };
  const scope = () => ({ spaces: new Set<string>(), spaceId: () => undefined });
  const dir = join(root, "account");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log: string[] = [];
  const repair = createCloudRepair(runner, { scope, settleMs: 10, log: line => { log.push(line); } });
  const account = { key: "one", dir };
  repair.offer(account, { revision: 4, request: "plan" }, true);
  for (let i = 0; i < 300 && repair.ack(account)?.revision !== 4; i++) await sleep(10);
  await repair.close();
  assert.equal(log.filter(line => line.includes("could not save")).length, 0, "0 failed saves");
  const saved = JSON.parse(readFileSync(join(dir, "repair.json"), "utf8")) as { handled?: number; ack?: { revision?: number; state?: string } };
  assert.equal(saved.handled, 4, "the record on disk carries the answered revision");
  assert.equal(saved.ack?.state, "planned");
  const fresh = createCloudRepair(runner, { scope, settleMs: 10 });
  fresh.offer(account, { revision: 4, request: "plan" }, true);
  await sleep(100);
  assert.equal(fresh.ack(account)?.revision, 4, "a fresh door reads the saved ack");
  await fresh.close();
});

console.log(`${passed} of ${passed + failures.length} cells passed on ${process.platform}${failures.length ? `; failed: ${failures.join(", ")}` : ""}. Fixture kept at ${root}`);
if (failures.length) process.exit(1);
