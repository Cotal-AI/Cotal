import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { policyRecordsCells } from "./_policy-records-cells.js";

const suite = createSuite(), broker = await startHostedAuthFixture("policy-records", 1);
try {
  const account = broker.accounts[0];
  if (!account) throw new Error("policy-records broker has no account");
  for (const [label, run] of policyRecordsCells) {
    try { await run(broker, account); suite.check(label, true); }
    catch (error) { suite.check(label, false, error instanceof Error ? error.stack : String(error)); }
  }
  const count = suite.passed() + suite.failed();
  if (count !== 24) suite.check(`cell count: ran ${count}, expected 24`, false);
} finally {
  await broker.close();
  suite.finish();
}
