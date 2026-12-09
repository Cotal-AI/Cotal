/** Repair's connectors step reads the service's own start-failure code, never the refusal wording. */
import assert from "node:assert/strict";
import { planFrom, type RepairProbe } from "../daemon/repair.js";
import type { DaemonStatus, HostedManager } from "../daemon/protocol.js";

const VERSION = "2.4.0";
const base = { state: "ready", protocol: 1, version: VERSION, pid: 1, startedAt: "", uptimeMs: 0 } as const;
const probe = (managers: HostedManager[]): RepairProbe => ({ status: { ...base, managers } as DaemonStatus, statusUnknown: false, service: { kind: "this" } });
const connectors = (managers: HostedManager[]) => planFrom(probe(managers), VERSION).steps.find(step => step.step === "connectors")?.outcome;

const failed: string[] = [];
let cells = 0;
function cell(name: string, run: () => void): void {
  cells++;
  try { run(); console.log(`PASS ${name}`); }
  catch (error) { failed.push(name); console.log(`FAIL ${name}: ${(error as Error).message.split("\n")[0]}`); }
}

// A reworded refusal sentence: nothing in it starts with the old prefix.
const REWORDED = "Cotal couldn't prepare the agent app connections on this computer (npm install failed)";
const refused = (extra: Partial<HostedManager>): HostedManager => ({ space: "team", state: "refused", restarts: 0, hostingIntent: true, reason: REWORDED, lastRefusal: REWORDED, ...extra });

cell("a reworded refusal with the connector-setup-failed code still gets the connectors step", () => {
  assert.equal(connectors([refused({ startupFailure: "connector-setup-failed" })]), "fix", "the code, not the wording, decides");
});
cell("a connector generation mismatch offers connector repair and starts the intended space", () => {
  const plan = planFrom(probe([refused({ startupFailure: "connector-generation-mismatch" })]), VERSION);
  assert.equal(plan.steps.find(step => step.step === "connectors")?.outcome, "fix");
  assert.deepEqual(plan.steps.find(step => step.step === "spaces")?.spaces, ["team"]);
});
cell("the same reworded refusal with another start-failure code gets no connectors step", () => {
  assert.equal(connectors([refused({ startupFailure: "start-failed" })]), "ok");
  assert.equal(connectors([refused({ startupFailure: "sign-in-required" })]), "ok");
});
cell("a space this computer no longer hosts gets no connectors step, whatever its code", () => {
  assert.equal(connectors([refused({ startupFailure: "connector-setup-failed", hostingIntent: false })]), "ok");
});

if (failed.length) { console.log(`${failed.length} of ${cells} cells failed`); process.exit(1); }
console.log(`${cells} of ${cells} cells passed`);
