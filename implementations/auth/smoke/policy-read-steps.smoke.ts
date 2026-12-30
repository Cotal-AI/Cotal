import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { readCells } from "./_policy-read-cells.js";

const suite = createSuite();
const broker = await startHostedAuthFixture("policy-read-steps", readCells.length);
try {
  for (const [index, [name, run]] of readCells.entries()) {
    try { await run(broker, broker.accounts[index]!); suite.check(name, true); }
    catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
} finally { await broker.close(); }
const count = suite.passed() + suite.failed();
console.log(`POLICY-READ-STEPS cells=${count}`);
if (count !== 16) suite.check(`cell count: ran ${count}, expected 16`, false);
suite.finish();
