import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { policyStoreCells } from "./_policy-store-cells.js";
import { policyPieceCells } from "./_policy-piece-cells.js";

const suite = createSuite(), broker = await startHostedAuthFixture("policy-store", policyStoreCells.length);
try {
  for (const [index, [name, run]] of policyStoreCells.entries()) {
    const account = broker.accounts[index];
    try { if (account === undefined) throw new Error("fixture has no account for the cell"); await run(broker, account); suite.check(name, true); }
    catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
} finally { await broker.close(); }

const pieces = await startHostedAuthFixture("policy-pieces", policyPieceCells.length, { maxPayload: 65_536 });
try {
  for (const [index, [name, run]] of policyPieceCells.entries()) {
    const account = pieces.accounts[index];
    try { if (account === undefined) throw new Error("fixture has no account for the cell"); await run(pieces, account); suite.check(name, true); }
    catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
  const total = suite.passed() + suite.failed();
  if (total !== 35) suite.check(`cell count: ran ${total}, expected 35`, false);
} finally { await pieces.close(); suite.finish(); }
