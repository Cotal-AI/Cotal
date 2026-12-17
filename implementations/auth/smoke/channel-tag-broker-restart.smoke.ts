import { createSuite } from "@cotal-ai/smoke-kit";
import { joinAfterRestartInsideWindow, joinAfterRestartOutsideWindow, logAfterRestartInsideWindow, logAfterRestartOutsideWindow } from "./_channel-tag-broker-restart.js";

const suite = createSuite();

const cells: readonly [string, () => Promise<void>][] = [
  ["current behaviour Q23: join store, broker restarted after the duplicate window", joinAfterRestartOutsideWindow],
  ["current behaviour Q23: join store, broker restarted inside the duplicate window stores the append", joinAfterRestartInsideWindow],
  ["current behaviour Q23: log store, broker restarted after the duplicate window", logAfterRestartOutsideWindow],
  ["current behaviour Q23: log store, broker restarted inside the duplicate window stores the append", logAfterRestartInsideWindow],
];

for (const [label, run] of cells) {
  try { await run(); suite.check(label, true); }
  catch (error) { suite.check(label, false, error instanceof Error ? error.stack : error); }
}
if (suite.passed() + suite.failed() !== 4) suite.check(`cell count: ran ${suite.passed() + suite.failed()}, expected 4`, false);
suite.finish();
