import assert from "node:assert/strict";
import test from "node:test";
import { appliedUpdateSummary, occupiedUpdateReceipt, type AppUpdateReceipt } from "../src/app-update";

const receipt: AppUpdateReceipt = {
  schema: 1, from: "1.0.0", target: "1.1.0", phase: "failed", reopen: true, code: 20, outcome: "agents-not-kept",
  reason: "2 agent(s) are running, and this update couldn't keep them running. Nothing was changed. Stop them and choose Retry. Details: unknown op",
};

test("a1: an update that couldn't keep the running agents says so, and is still retried automatically", () => {
  assert.equal(appliedUpdateSummary(receipt, "1.0.0", undefined, true),
    "Cotal 1.1.0 wasn't installed because the update couldn't keep your running agents going. Nothing changed. Cotal installs it by itself once no agent is running and this window is closed.");
  assert.equal(appliedUpdateSummary(receipt, "1.0.0", undefined, false),
    "Cotal 1.1.0 wasn't installed because the update couldn't keep your running agents going. Nothing changed. Try again once no agent is running.");
  assert.equal(occupiedUpdateReceipt(receipt, undefined, "1.1.0"), receipt);
});
