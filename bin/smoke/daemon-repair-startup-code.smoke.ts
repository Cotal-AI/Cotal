/** Repair's connectors step reads the service's own start-failure code, never the refusal wording. */
import assert from "node:assert/strict";
import { FOLDER_REFUSED, planFrom, type RepairProbe } from "../daemon/repair.js";
import type { DaemonStatus, HostedManager } from "../daemon/protocol.js";

const VERSION = "2.4.0";
const base = { state: "ready", protocol: 1, version: VERSION, pid: 1, startedAt: "", uptimeMs: 0 } as const;
const probe = (managers: HostedManager[], account?: object): RepairProbe => ({ status: { ...base, managers, ...(account ? { account } : {}) } as DaemonStatus, statusUnknown: false, service: { kind: "this" } });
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
cell("a folder that is open to other accounts is said without its path, and setting the connectors up again isn't offered", () => {
  const open = "C:\\Users\\Ada\\AppData\\Roaming lets another account delete its contents", wanted = { spaces: [{ space: "team", desired: true, observed: "refused" }] };
  for (const [hostingIntent, account, expected] of [[true, undefined, "cannot"], [false, wanted, "cannot"], [false, undefined, "ok"]] as const) {
    const plan = planFrom(probe([refused({ startupFailure: "folder-protection", hostingIntent, reason: open, lastRefusal: open })], account), VERSION), step = plan.steps.find(item => item.step === "connectors");
    assert.deepEqual([step?.outcome, step?.found === FOLDER_REFUSED, step?.change], [expected, expected === "cannot", undefined], `${hostingIntent} ${account !== undefined}`);
    assert.ok(!JSON.stringify(plan).includes("AppData"), "a plan can be read from another computer");
  }
});

if (failed.length) { console.log(`${failed.length} of ${cells} cells failed`); process.exit(1); }
console.log(`${cells} of ${cells} cells passed`);
