import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { policyStartCells } from "./_policy-start-cells.js";
import { policyStartRuleCells } from "./_policy-start-rule-cells.js";

const cells = [...policyStartCells, ...policyStartRuleCells];
const suite = createSuite(), broker = await startHostedAuthFixture("policy-start", cells.length);
try {
  for (const [index, [name, run]] of cells.entries()) {
    const account = broker.accounts[index];
    try {
      if (!account) throw new Error("fixture has no account for the cell");
      await run(broker, account);
      suite.check(name, true);
    } catch (error) {
      suite.check(name, false, error instanceof Error ? error.stack : String(error));
    }
  }
  const total = suite.passed() + suite.failed();
  if (total !== 26) suite.check(`cell count: ran ${total}, expected 26`, false);
} finally {
  await broker.close();
  suite.finish();
}
