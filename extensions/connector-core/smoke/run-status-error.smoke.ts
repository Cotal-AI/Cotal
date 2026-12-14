/**
 * `cotal_run status` names why a step failed.
 *
 * The manager's journal rows carry `errorCode` and `errorMessage` for a settled failed step. The tool
 * must print both, or a caller who can already read the run's journal cannot learn that a spawn was
 * refused, or why. A row without an error prints as it did before.
 *
 * No broker: the agent's `run` call answers with the rows a manager would send.
 *
 * Run: pnpm smoke:run-status-error
 */
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import nodeAssert from "node:assert/strict";
import { cotalToolSpecs, type AgentConfig, type MeshAgent } from "../src/index.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const config: AgentConfig = {
  space: "main", name: "caller", servers: "nats://127.0.0.1:1", tls: false, kind: "agent",
  subscribe: [], allowSubscribe: [], allowPublish: [],
};
const tool = cotalToolSpecs(config, "smoke").find((s) => s.name === "cotal_run");
assert.ok(tool, "cotal_run is offered in open mode");

const RUN = "run-" + "a".repeat(32);
const REASON = "spawn(builder) names launchOptions, and this run's admission is not the operator's: no connector has a key allowlist yet";

async function status(journal: unknown[]): Promise<string> {
  const agent = {
    run: async () => ({ ok: true, data: { runId: RUN, endpoint: "manager", status: { state: "failed", holder: "m1", epoch: 1 }, journal } }),
  } as unknown as MeshAgent;
  const result = await tool!.run(agent, config, { verb: "status", runId: RUN });
  assert.equal(result.isError, undefined, result.text);
  return result.text;
}

const failed = await status([
  { n: 1, kind: "step", step: "/spawn:builder#0", effect: "spawn", name: "builder", state: "settled", outcome: "failed (L4000)", status: "failed", errorCode: "L4000", errorMessage: REASON, startedAt: 1, endedAt: 2 },
]);
assert.ok(failed.includes("failed (L4000)"), `the outcome is still printed: ${failed}`);
assert.ok(failed.includes("L4000") && failed.includes(REASON), `a failed step prints its error code and message: ${failed}`);

const plain = await status([
  { n: 1, kind: "step", step: "/spawn:builder#0", effect: "spawn", name: "builder", state: "settled", outcome: "ok", status: "ok", startedAt: 1, endedAt: 2 },
]);
assert.ok(plain.includes("#1  step  /spawn:builder#0  ok") && !plain.includes("error"), `a step with no error prints as before: ${plain}`);

const lines = failed.split("\n").filter((l) => l.startsWith("#"));
assert.equal(lines.length, 1, `the error rides under its step, not as a row of its own: ${failed}`);

console.log(`run-status-error: ${counted.cells()} checks passed`);
emitSentinel({ passed: counted.cells(), failed: 0 });
