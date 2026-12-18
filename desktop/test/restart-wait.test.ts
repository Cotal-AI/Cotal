import assert from "node:assert/strict";
import test from "node:test";
import { appliedUpdateSummary, restartWaitProgress, withServiceRecord, type AppUpdateReceipt } from "../src/app-update";

const installed: AppUpdateReceipt = { schema: 1, from: "0.197.1", target: "0.198.0", phase: "installed", reopen: false };

// The window may say the restart failed only on a fact from the updater. How long the service has been away is not one.
for (const [label, waitedMs] of [["29 s", 29_000], ["31 s", 31_000], ["45 s", 45_000], ["120 s", 120_000]] as const) {
  test(`a service away ${label} with no fact from the updater is still an update in progress`, () => {
    const shown = restartWaitProgress(installed, undefined, waitedMs);
    assert.ok(shown, "the window shows progress");
    assert.notEqual(shown.failed, true, "the window does not call the restart failed");
  });
}
test("a service away 31 s says it is taking longer than usual", () => {
  assert.equal(restartWaitProgress(installed, undefined, 31_000)?.text, "Restarting the background service is taking longer than usual.");
});
test("a service away 29 s says the ordinary restarting line", () => {
  assert.equal(restartWaitProgress(installed, undefined, 29_000)?.text, "Restarting the background service…");
});
test("a service that has not been away says the ordinary restarting line", () => {
  assert.equal(restartWaitProgress(installed, undefined, undefined)?.text, "Restarting the background service…");
});
const UNKNOWN = "Cotal couldn't confirm the new version is running.";
for (const [label, generation] of [
  ["failure text", { waiting: "activation failed: the worker did not start" }],
  ["refusal reason", { waiting: "x", reason: "the replacement was refused" }],
  ["agent hold", { waiting: "running agents hold this restart" }],
  ["unknown phase", { state: "unknown" }],
] as const) test(`a legacy ${label} cannot establish the activation phase`, () => {
  const status = { state: "ready", version: installed.from, generation: { installed: installed.target, running: installed.from, ...generation } };
  for (const wait of [undefined, 5_000, 45_000, 120_000]) assert.deepEqual(restartWaitProgress(installed, status, wait), { text: UNKNOWN });
});
for (const [state, text] of [
  ["preparing", "Preparing the Cotal update…"], ["switching", "Switching to the new version of Cotal…"],
  ["attempt-failed", "Cotal couldn't switch to the new version."], ["retry-pending", "Cotal will try switching versions again."],
  ["worker-restarting", "Restarting the background service…"],
]) test(`activation uses the explicit ${state} phase even with conflicting diagnostics`, () => {
  const status = { state: "ready", version: installed.from, generation: { state, waiting: "activation failed: stale", reason: "old error" } };
  assert.deepEqual(restartWaitProgress(installed, status, 45_000), { text });
});

// B: the updater's own record that the new service was started and never answered. The window keys on its two fields, never on text.
const NOT_CONFIRMED = "Cotal 0.198.0 is installed, but its background service has not answered. Repair starts it.";
const unconfirmed: AppUpdateReceipt = { ...installed, outcome: "started-unconfirmed", code: 23 };
const answering = { state: "ready", version: "0.198.0", agents: [], managers: [] };

test("a recorded not-confirmed outcome with the service still away is the failed state with its own sentence", () => {
  const shown = restartWaitProgress(unconfirmed, undefined, 61_000);
  assert.equal(shown?.failed, true);
  assert.equal(shown?.text, NOT_CONFIRMED);
});

test("the sentence is the same whatever the wait clock says", () => {
  for (const waited of [undefined, 0, 31_000]) assert.equal(restartWaitProgress(unconfirmed, undefined, waited)?.text, NOT_CONFIRMED);
});

test("the old service still answering with another version does not clear the record", () => {
  const shown = restartWaitProgress(unconfirmed, { state: "ready", version: "0.197.1", agents: [], managers: [] }, 61_000);
  assert.deepEqual(shown, { text: UNKNOWN });
  assert.equal(appliedUpdateSummary(unconfirmed, installed.target, { ...answering, version: installed.from }), UNKNOWN);
  assert.deepEqual(restartWaitProgress(unconfirmed, undefined, undefined, false), { text: "Checking the background service…" });
});

test("the record clears by itself once the service answers on the target version", () => {
  const shown = restartWaitProgress(unconfirmed, answering, undefined);
  assert.notEqual(shown?.text, NOT_CONFIRMED);
  assert.notEqual(shown?.failed, true);
});

test("the window keys on the outcome and the code, not on the reason text", () => {
  assert.notEqual(restartWaitProgress({ ...installed, reason: "Setup code 23: readiness was not confirmed within 60 seconds" }, undefined, 61_000)?.text, NOT_CONFIRMED);
  assert.notEqual(restartWaitProgress({ ...installed, outcome: "started-unconfirmed" }, undefined, 61_000)?.text, NOT_CONFIRMED, "the outcome alone is not the record");
  assert.notEqual(restartWaitProgress({ ...installed, code: 23 }, undefined, 61_000)?.text, NOT_CONFIRMED, "the code alone is not the record");
  assert.notEqual(restartWaitProgress({ ...unconfirmed, code: 25 }, undefined, 61_000)?.text, NOT_CONFIRMED);
});

test("the record is only read on an installed receipt", () => {
  assert.equal(restartWaitProgress({ ...unconfirmed, phase: "failed" }, undefined, 61_000), undefined);
});

test("the updater's record is put on the receipt only for the same target and an installed receipt", () => {
  const record = { target: "0.198.0", outcome: "started-unconfirmed", code: 23 };
  assert.deepEqual(withServiceRecord(installed, record), { ...installed, outcome: "started-unconfirmed", code: 23 });
  assert.equal(withServiceRecord(installed, { ...record, target: "0.197.0" }), installed);
  assert.equal(withServiceRecord(installed, null), installed);
  assert.equal(withServiceRecord(installed, undefined), installed);
  assert.equal(withServiceRecord(undefined, record), undefined);
  const failed: AppUpdateReceipt = { ...installed, phase: "failed" };
  assert.equal(withServiceRecord(failed, record), failed);
  assert.equal(restartWaitProgress(withServiceRecord(installed, record), undefined, undefined)?.text, NOT_CONFIRMED);
});

// A receipt that carries continuity is not a different kind of wait: only a fact from the updater makes the restart failed.
const KEPT = "Restarting the background service… Your agents keep running.";
const KEPT_SLOWLY = "Restarting the background service is taking longer than usual. Your agents keep running.";
const pending = { ...installed, continuity: { state: "pending" as const } };
const windowsUnconfirmed = { ...installed, code: 23, outcome: "started-unconfirmed", continuity: { state: "unconfirmed" as const } } as AppUpdateReceipt;

test("a retained-agents wait says its own slow line after 30 s, with no failure", () => {
  assert.equal(restartWaitProgress(pending, undefined, 29_000)?.text, KEPT);
  const slow = restartWaitProgress(pending, undefined, 31_000);
  assert.equal(slow?.text, KEPT_SLOWLY);
  assert.notEqual(slow?.failed, true);
  assert.notEqual(restartWaitProgress(pending, undefined, 120_000)?.failed, true);
});

test("the second sentence is only where the ordinary line already says it", () => {
  assert.equal(restartWaitProgress(installed, undefined, 31_000)?.text, "Restarting the background service is taking longer than usual.");
  assert.doesNotMatch(restartWaitProgress({ ...installed, continuity: { state: "unconfirmed" } } as AppUpdateReceipt, undefined, 31_000)?.text ?? "", /Your agents keep running/);
});

test("a real Windows code 23 receipt with the service away is the not-confirmed state at once, with no wait", () => {
  for (const waited of [undefined, 0, 31_000]) {
    const shown = restartWaitProgress(windowsUnconfirmed, undefined, waited);
    assert.equal(shown?.failed, true);
    assert.equal(shown?.text, NOT_CONFIRMED);
  }
});

test("the applied-update line says what Home says for a started-unconfirmed receipt, never the ordinary restarting line", () => {
  const record = withServiceRecord(installed, { target: "0.198.0", outcome: "started-unconfirmed", code: 23 })!;
  assert.equal(appliedUpdateSummary(record, "0.198.0", undefined), NOT_CONFIRMED);
  assert.equal(appliedUpdateSummary(windowsUnconfirmed, "0.198.0", undefined), NOT_CONFIRMED);
  const ready = { state: "ready", version: "0.198.0", agents: [], managers: [{ state: "answering", instanceId: "fixture", connectors: [{ state: "available" }] }] };
  assert.equal(appliedUpdateSummary(record, "0.198.0", ready), "Updated to Cotal 0.198.0.", "the record clears when the service answers on the target");
});

// No verdict from the record until one status read has completed (answered, or ended by its own limit): until then the ordinary line.
// The read limit these cases rely on is the existing one: a status read is cut off after 150 s (lib.rs timeout_seconds, enforced at app.rs run_held),
// and the cut-off arrives as an error, which counts as completed.
test("until one status read has completed, a not-confirmed record shows the checking line and no verdict", () => {
  for (const receipt of [windowsUnconfirmed, withServiceRecord(installed, { target: "0.198.0", outcome: "started-unconfirmed", code: 23 })!]) {
    const shown = restartWaitProgress(receipt, undefined, undefined, false);
    assert.equal(shown?.text, "Checking the background service…");
    assert.notEqual(shown?.failed, true);
  }
  assert.equal(restartWaitProgress(windowsUnconfirmed, undefined, undefined, true)?.text, NOT_CONFIRMED, "after the read it is the verdict");
});

test("the applied-update line follows the same rule before the first status read", () => {
  const record = withServiceRecord(installed, { target: "0.198.0", outcome: "started-unconfirmed", code: 23 })!;
  assert.equal(appliedUpdateSummary(record, "0.198.0", undefined, undefined, false), "Checking the background service…");
  assert.equal(appliedUpdateSummary(record, "0.198.0", undefined, undefined, true), NOT_CONFIRMED);
});
