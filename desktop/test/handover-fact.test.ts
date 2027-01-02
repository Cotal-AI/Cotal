import assert from "node:assert/strict";
import test from "node:test";
import { handoverFact, type AppUpdateReceipt } from "../src/app-update";
import { applyRequest, planRequest, readPlan } from "../src/fixes-model";

const NOW = 1_800_000_000_000;
const installed: AppUpdateReceipt = { schema: 1, from: "0.197.1", target: "0.198.0", phase: "installed", reopen: true, handoverUntil: NOW + 30_000 };

test("an installed update for this app, before its deadline, is told to a fix", () => {
  assert.deepEqual(handoverFact(installed, "0.198.0", NOW), { target: "0.198.0", until: NOW + 30_000 });
});

test("nothing is told once the deadline has come or passed", () => {
  assert.equal(handoverFact(installed, "0.198.0", NOW + 30_000), undefined);
  assert.equal(handoverFact(installed, "0.198.0", NOW + 31_000), undefined);
});

test("nothing is told without a usable deadline", () => {
  assert.equal(handoverFact({ ...installed, handoverUntil: undefined }, "0.198.0", NOW), undefined);
  assert.equal(handoverFact({ ...installed, handoverUntil: Number.NaN }, "0.198.0", NOW), undefined);
  assert.equal(handoverFact({ ...installed, handoverUntil: 1.5 }, "0.198.0", NOW), undefined);
  assert.equal(handoverFact(undefined, "0.198.0", NOW), undefined);
});

test("nothing is told for a receipt that is not installed or is for another version", () => {
  assert.equal(handoverFact({ ...installed, phase: "failed" }, "0.198.0", NOW), undefined);
  assert.equal(handoverFact({ ...installed, phase: "installing" }, "0.198.0", NOW), undefined);
  assert.equal(handoverFact(installed, "0.197.1", NOW), undefined);
  assert.equal(handoverFact(installed, undefined, NOW), undefined);
});

test("with an installed receipt for this app and a deadline, both requests of a fix carry the fact; without, neither does", () => {
  const fact = handoverFact(installed, "0.198.0", NOW), digest = "a".repeat(64);
  const plan = readPlan({ digest, steps: [{ step: "service-running", outcome: "fix", found: "It is stopped.", consent: "start-stopped" }] });
  assert.deepEqual(planRequest(undefined, fact), { op: "repair-plan", handover: { target: "0.198.0", until: NOW + 30_000 } });
  assert.deepEqual(applyRequest(plan, undefined, fact), { op: "repair-apply", digest, consent: ["start-stopped"], handover: { target: "0.198.0", until: NOW + 30_000 } });
  const none = handoverFact({ ...installed, handoverUntil: undefined }, "0.198.0", NOW);
  assert.deepEqual(planRequest(undefined, none), { op: "repair-plan" });
  assert.deepEqual(applyRequest(plan, undefined, none), { op: "repair-apply", digest, consent: ["start-stopped"] });
  assert.deepEqual(planRequest("team", fact), { op: "repair-plan", space: "team", handover: fact });
});
