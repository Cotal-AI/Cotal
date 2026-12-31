import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { checkpointCells, laterCheckpointCells } from "./_channel-tag-log-checkpoint-cells.js";

const suite = createSuite();
const broker = await startHostedAuthFixture("tag-log-checkpoint", 1);
try {
  const account = broker.accounts[0]!;
  for (const [name, run] of [...checkpointCells(broker, account), ...laterCheckpointCells(broker, account)]) {
    try { await run(); suite.check(name, true); }
    catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
  const count = suite.passed() + suite.failed();
  suite.check("cell count: 11", count === 11, count);
} finally {
  await broker.close();
  suite.finish();
}
