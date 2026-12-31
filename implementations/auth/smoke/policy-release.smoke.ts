import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { policyReleaseCells } from "./_policy-release-cells.js";

const suite = createSuite();
const broker = await startHostedAuthFixture("policy-release", policyReleaseCells.length);
try {
  for (const [index, [name, run]] of policyReleaseCells.entries()) {
    try { await run(broker, broker.accounts[index]!); suite.check(name, true); }
    catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
} finally {
  await broker.close();
}
const count = suite.passed() + suite.failed();
console.log(`POLICY-RELEASE cells=${count}`);
if (count !== 28) suite.check(`cell count: ran ${count}, expected 28`, false);
suite.finish();
