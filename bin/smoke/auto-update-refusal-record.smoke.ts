/** A refusal explains the deferred text of one attempt: the service's own tick drops it whenever it changes that text, and keeps it when it only moves a time. */
import "../../implementations/cli/smoke/update-isolation.js";
import strictAssert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
import { rewriteAttempt } from "@cotal-ai/workspace";
import { automaticUpdates } from "../daemon/auto-update.js";

const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
const home = mkdtempSync(join(tmpdir(), "autoupd-refusal-"));
process.env.COTAL_HOME = home;
delete process.env.COTAL_NO_UPDATE_CHECK;

const attemptFile = join(home, "update-attempt.json");
const REFUSAL = { step: "running-manager-continuity-check", code: "PERMISSION_DENIED" };
const TEXT = "running manager continuity check refused; see update-attempt.log for the detail";
type Attempt = { version?: string; failures: number; result: string; next: number; deferred?: string; refusal?: typeof REFUSAL };
const read = (): Attempt => JSON.parse(readFileSync(attemptFile, "utf8"));
const refused = (extra: Partial<Attempt> = {}): Attempt => ({ version: "2.0.0", failures: 0, result: TEXT, deferred: TEXT, refusal: REFUSAL, next: Date.now() + 60_000, ...extra });
const seen = (latest: string | undefined, error?: string) => writeFileSync(join(home, "update-check.json"), JSON.stringify({
  v: 1, ...(latest ? { latest } : {}), attemptedAt: Date.now(), checkedAt: Date.now(), firstSeenAt: Date.now() - 2 * 3_600_000, ...(error ? { error } : {}),
}));

/** One pass of the service's own timer, with the clock past the attempt's time so the pass runs. */
async function tick(record: Attempt, host: { version: string; idle?: () => Promise<void> }): Promise<Attempt> {
  writeFileSync(attemptFile, `${JSON.stringify({ ...record, next: 0 })}\n`);
  mock.timers.enable({ apis: ["setInterval"] });
  const updater = automaticUpdates({ version: host.version, eligible: () => true, prepare: host.idle ?? (async () => {}), abort: async () => {}, report: () => {} });
  try {
    mock.timers.tick(30_000);
    const deadline = Date.now() + 20_000;
    let after = read();
    while (JSON.stringify(after) === JSON.stringify({ ...record, next: 0 }) && Date.now() < deadline) { await nextTurn(); after = read(); }
    await new Promise(resolve => setTimeout(resolve, 200));
    return read();
  } finally { await updater.close(); mock.timers.reset(); }
}

try {
  // The helper alone: the rule, stated once.
  const base: Attempt = refused();
  assert.equal(rewriteAttempt(base, { next: 1 }).refusal?.step, REFUSAL.step, "a rewrite that only moves a time keeps the refusal");
  assert.equal(rewriteAttempt(base, { next: 1 }).deferred, TEXT, "and keeps the deferred text");
  assert.equal(rewriteAttempt(base, { result: base.result, next: 1 }).refusal?.step, REFUSAL.step, "a result written as it already was keeps the refusal");
  assert.equal(rewriteAttempt(base, { result: "up to date" }).refusal, undefined, "a rewrite that changes the result drops the refusal");
  assert.equal(rewriteAttempt(base, { deferred: undefined }).refusal, undefined, "a rewrite that touches the deferred text drops the refusal");

  // Through the service's own tick. The record names the release the tick looks at: a record for another release is replaced whole before any
  // of these branches, which would drop the refusal without the rule being involved.
  seen("1.0.0");
  const upToDate = await tick(refused({ version: "1.0.0" }), { version: "1.0.0" });
  assert.equal(upToDate.result, "up to date", "the tick reached its up to date branch");
  assert.equal(upToDate.refusal, undefined, "up to date after a refusal leaves no refusal behind");

  seen(undefined, "registry latest unavailable");
  const unavailable = await tick(refused(), { version: "1.0.0" });
  assert.equal(unavailable.result, "registry latest unavailable", "the tick reached its registry unavailable branch");
  assert.equal(unavailable.refusal, undefined, "a registry that did not answer changes the text, so it leaves no refusal behind");

  const now = Date.now();
  writeFileSync(join(home, "update-check.json"), JSON.stringify({ v: 1, latest: "2.0.0", attemptedAt: now, checkedAt: now, firstSeenAt: now - 60_000 }));
  const hold = await tick(refused({ version: "2.0.0" }), { version: "1.0.0" });
  assert.equal(hold.result, "waiting for release hold", "the tick reached its release hold branch");
  assert.equal(hold.refusal, undefined, "a release hold changes the text, so it leaves no refusal behind");

  seen("2.0.0");
  const busy = await tick(refused({ version: "2.0.0" }), { version: "1.0.0", idle: async () => { throw new Error("a Manager is busy"); } });
  assert.equal(busy.result, "waiting for idle Managers: a Manager is busy", "the tick reached its idle Manager branch");
  assert.equal(busy.refusal, undefined, "waiting for an idle Manager changes the text, so it leaves no refusal behind");

  emitSentinel({ passed: counted.cells(), failed: 0 });
} finally { rmSync(home, { recursive: true, force: true }); }
