import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { readerCensus } from "./_trusted-reader-census.js";
import { trustedReaderCells } from "./_trusted-reader-cells.js";
import { confirmationCells } from "./_trusted-reader-confirmation.js";

const suite = createSuite();
const cells = [...trustedReaderCells, ...confirmationCells];
const broker = await startHostedAuthFixture("trusted-readers", cells.length, { requestClassCommands: [] });
try {
  for (const [index, [name, run]] of cells.entries()) {
    try { await run(broker, broker.accounts[index]!); suite.check(name, true); }
    catch (error) { suite.check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
} finally { await broker.close(); }
try { readerCensus(); suite.check("the ACL lookup census", true); }
catch (error) { suite.check("the ACL lookup census", false, error instanceof Error ? error.stack : String(error)); }
const count = suite.passed() + suite.failed();
console.log(`TRUSTED-READERS cells=${count}`);
if (count !== 15) suite.check(`cell count: ran ${count}, expected 15`, false);
suite.finish();
