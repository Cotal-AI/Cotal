import assert from "node:assert/strict";
import { createSuite } from "@cotal-ai/smoke-kit";
import { policyChangeCells, type PolicyChangeCheck } from "./_policy-change-cells.js";

const suite = createSuite();
for (const [name, run] of policyChangeCells) {
  let assertions = 0;
  const ck: PolicyChangeCheck = {
    eq(label, actual, expected) { assertions++; assert.deepEqual(actual, expected, label); },
    ok(label, condition) { assertions++; assert.ok(condition, label); },
  };
  try { run(ck); suite.check(`${name}: ${assertions} assertions`, true); }
  catch (error) { suite.check(`${name}: failed after ${assertions} assertions`, false, error instanceof Error ? error.stack : String(error)); }
}
suite.report();
