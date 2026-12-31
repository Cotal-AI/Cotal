import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { enforcementCells } from "./_policy-enforcement-cells.js";

const suite = createSuite();
const broker = await startHostedAuthFixture("policy-enforcement", enforcementCells.length);
try {
  for (const [index, [name, run]] of enforcementCells.entries()) {
    try { await run(broker, broker.accounts[index]!); suite.check(name, true); }
    catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
} finally { await broker.close(); }
const count = suite.passed() + suite.failed();
console.log(`POLICY-ENFORCEMENT cells=${count}`);
if (count !== 19) suite.check(`cell count: ran ${count}, expected 19`, false);
suite.finish();
