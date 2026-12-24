import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { auditArchiveCells } from "./_channel-tag-audit-archive-cells.js";

const suite = createSuite(), broker = await startHostedAuthFixture("tag-audit-archive", 1);
try {
  for (const [name, run] of auditArchiveCells(broker, broker.accounts[0]!)) {
    try { await run(); suite.check(name, true); }
    catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
  const count = suite.passed() + suite.failed();
  suite.check("cell count: 14", count === 14, count);
} finally {
  await broker.close();
  suite.finish();
}
