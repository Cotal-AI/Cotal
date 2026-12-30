import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { policyStoreCells } from "./_policy-store-cells.js";

const suite = createSuite(), broker = await startHostedAuthFixture("policy-store", policyStoreCells.length);
try {
  for (const [index, [name, run]] of policyStoreCells.entries()) {
    const account = broker.accounts[index];
    try { if (account === undefined) throw new Error("fixture has no account for the cell"); await run(broker, account); suite.check(name, true); }
    catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
  const total = suite.passed() + suite.failed();
  if (total !== 27) suite.check(`cell count: ran ${total}, expected 27`, false);
} finally { await broker.close(); suite.finish(); }
