import assert from "node:assert/strict";
import test from "node:test";
import { restartWaitProgress, type AppUpdateReceipt } from "../src/app-update";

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
test("a recorded activation failure from the updater still ends in the failed sentence", () => {
  const status = { state: "ready", version: "0.197.1", generation: { installed: "0.198.0", running: "0.197.1", waiting: "activation failed: the worker did not start" } };
  assert.deepEqual(restartWaitProgress(installed, status, undefined), { text: "Couldn't restart the background service.", failed: true });
  assert.deepEqual(restartWaitProgress(installed, status, 5_000), { text: "Couldn't restart the background service.", failed: true });
});
test("a generation reason from the updater still ends in the failed sentence", () => {
  const status = { state: "ready", version: "0.197.1", generation: { installed: "0.198.0", running: "0.197.1", waiting: "x", reason: "the replacement was refused" } };
  assert.equal(restartWaitProgress(installed, status, 120_000)?.failed, true);
});
test("a waiting line from the daemon is shown as it is, not replaced by the longer-than-usual line", () => {
  const status = { state: "ready", version: "0.197.1", generation: { installed: "0.198.0", running: "0.197.1", waiting: "running agents hold this restart" } };
  assert.equal(restartWaitProgress(installed, status, 45_000)?.text, "Waiting for running agents to finish before restarting the background service.");
});
