// Runs the cells of the policy change documents. No broker and no store.
import assert from "node:assert/strict";
import { createSuite } from "@cotal-ai/smoke-kit";
import { policyChangeCells, type PolicyChangeCheck } from "./_policy-change-cells.js";

const suite = createSuite();
for (const [name, run] of policyChangeCells) {
  let checked = 0;
  const ck: PolicyChangeCheck = {
    eq(label, actual, expected) { checked++; assert.deepStrictEqual(actual, expected, label); },
    ok(label, condition) { checked++; assert.ok(condition, label); },
  };
  try { run(ck); suite.check(`${name}: ${checked} assertions`, true); }
  catch (error) { suite.check(`${name}: failed after ${checked} assertions`, false, error instanceof Error ? error.stack : String(error)); }
}

const total = suite.passed() + suite.failed();
if (total !== 29) suite.check(`cell count: ran ${total}, expected 29`, false);
suite.finish();
