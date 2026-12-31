/** Update keeps recovery guidance and suggests an upgrade only after successful reconciliation. */
import "./update-isolation.js";
import rawAssert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { CommandFailure, runOperation, type OperationScope } from "@cotal-ai/workspace";
import { admitReconciliation } from "../src/commands/update-continuity.js";
import { reportRestartAdmission } from "../src/commands/update-release.js";
import { executeUpdate, updateRuntime, type UpdateRuntime } from "../src/commands/update.js";

const counted = countedAssert(rawAssert);
const assert: typeof rawAssert = counted.assert;
const cells = counted.cells;

for (const [self, latest] of [[false, "0.13.2"], [true, "0.13.2"], [true, "0.13.1"]] as const) {
  for (const outcome of ["classified", "error", "legacy", "ready"] as const) {
    const out: string[] = [], err: string[] = [], effects: string[] = [];
    const remedy = "list agents with cotal ps, stop each with cotal stop <name>, then rerun the same update command";
    const rt: UpdateRuntime = {
      ...updateRuntime,
      env: {},
      version: () => "0.13.1",
      checkout: () => false,
      isCurrent: () => false,
      canDeferConnectorBootstrap: () => false,
      reportRunningManager: async () => {
        if (outcome === "classified") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "running agents block update", { remedy });
        if (outcome === "error") throw new Error("status did not answer");
        return outcome === "legacy" ? "legacy" : "none";
      },
      reconcile: async () => { effects.push("reconcile"); },
      refreshConnectors: async () => {}, refreshClients: async () => [],
      extensions: () => [],
      claimUpdatePass: () => () => {},
      npm: (args) => {
        assert.equal(args[0], "view", "refused updates never request installation");
        return { status: 0, stdout: JSON.stringify(latest), stderr: "" };
      },
      out: (text) => { out.push(text); },
      err: (text) => { err.push(text); },
    };
    // A successful global install is outside this rendering test. Its positive control is the
    // ordinary reconcile (including --self at the current version), which must keep the Next step.
    if (outcome === "ready" && self && latest !== "0.13.1") continue;
    assert.equal(await executeUpdate(self, rt), outcome === "ready" ? 0 : 1, `${outcome}, self=${self}, latest=${latest}`);
    if (outcome === "ready") {
      assert.deepEqual(effects, ["reconcile"]);
      assert.ok(out.join("\n").includes(latest === "0.13.2" ? "cotal update --self" : "cotal status"));
      assert.deepEqual(err, []);
      if (!self) {
        const invalid = new CommandFailure("refused", "SCHEMA_INVALID", "private client setting");
        const denied = new CommandFailure("refused", "PERMISSION_DENIED", "private client folder");
        for (const [errors, expected] of [[[invalid, invalid], invalid], [[denied], denied], [[invalid, denied], undefined], [[invalid, new Error("other")], undefined]] as const) {
          const scope: OperationScope = {};
          const refreshClients: UpdateRuntime["refreshClients"] = async report => { for (const e of errors) report?.(e.message, e); return []; };
          assert.equal(await runOperation(scope, () => executeUpdate(false, { ...rt, refreshClients })), 1);
          assert.deepEqual(scope.reportedFailure, expected && { outcome: expected.outcome, code: expected.code }, "only a shared classification is recorded, never client error text");
        }
      }
    } else {
      assert.deepEqual(effects, [], "continuity refusal leaves installation untouched");
      assert.ok(!out.join("\n").includes("cotal update --self"), "a refused update has no unusable upgrade suggestion");
      assert.doesNotMatch(out.join("\n"), /standalone pi extension/);
      if (!self || latest === "0.13.1") assert.ok(out.join("\n").includes("CLI version"), "version information remains available");
      if (outcome === "classified") assert.equal(err[0], `✗ running manager continuity check: running agents block update\n\nNext\n  ${remedy}`);
      if (outcome === "error") assert.equal(err[0], "✗ running manager continuity check: status did not answer");
    }
  }
}
console.log("update-refusal.smoke: classified, unclassified, legacy and successful reports passed");

// The real bound-child entry must adopt before any reconcile effects, and cannot hide denial.
for (const denied of [false, true]) {
  const effects: string[] = [], errors: string[] = [];
  const rt: UpdateRuntime = {
    ...updateRuntime,
    env: { COTAL_UPDATE_TARGET_VERSION: "0.13.1", COTAL_UPDATE_PARENT: "123", COTAL_AUTO_UPDATE: "1" },
    parentPid: 123,
    version: () => "0.13.1",
    adoptUpdateChild: async () => { effects.push("adopt"); if (denied) throw new Error("scope denied"); },
    reconcile: async () => { effects.push("reconcile"); },
    reportRunningManager: async () => "none",
    refreshConnectors: async () => {}, refreshClients: async () => [],
    extensions: () => [],
    claimUpdatePass: () => () => {},
    waitForInstalledGeneration: async () => { effects.push("wait"); },
    npm: () => { throw new Error("unexpected npm call"); },
    out: () => {},
    err: text => { errors.push(text); },
  };
  assert.equal(await executeUpdate(false, rt), denied ? 1 : 0);
  assert.equal(effects[0], "adopt");
  if (denied) {
    assert.deepEqual(effects, ["adopt"]);
    assert.match(errors.join("\n"), /scope denied.*package replacement already occurred.*parent may retry or restore/);
  } else assert.ok(effects.includes("reconcile"));
}

// An automatic update waits for agents only when agents hold it back. Any other stop names its step and code, and never the error's text.
const attemptFile = join(process.env.COTAL_HOME!, "update-attempt.json");
const agentsRunning = new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the daemon refused managers-prepare-restart: hosted Manager for team holds 1 active seat(s)", { native: { code: "SEATS_ACTIVE" } });
const agentsNotStopped = new CommandFailure("refused", "LIFECYCLE_BLOCKED", "cannot preserve running agents on this computer during update (team: 1 agent); restarting would end them", { native: { code: "SEATS_ACTIVE" } });
const unclassified = new CommandFailure("refused", "LIFECYCLE_BLOCKED", "continuity could not be established");
const unprivate = new Error("connector retention path is not private: /srv/shared/cotal is owned by another account");
const unreachable = new CommandFailure("refused", "TARGET_UNAVAILABLE", "Cannot reach nats://someone:secret@127.0.0.1:4222");
const busy = new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the daemon refused managers-prepare-restart: another restart is being prepared", { native: { code: "MANAGER_UNAVAILABLE" } });
const previousAuto = process.env.COTAL_AUTO_UPDATE;
process.env.COTAL_AUTO_UPDATE = "1";
try {
  const runtime = (manager: UpdateRuntime["reportRunningManager"], auto: boolean): UpdateRuntime => ({
    ...updateRuntime, env: auto ? { COTAL_AUTO_UPDATE: "1" } : {}, version: () => "0.13.1", checkout: () => false, isCurrent: () => false,
    canDeferConnectorBootstrap: () => false, reportRunningManager: manager, reconcile: async () => { throw new Error("a stopped update reconciled"); },
    refreshConnectors: async () => {}, refreshClients: async () => [], extensions: () => [], claimUpdatePass: () => () => {},
    npm: args => { assert.equal(args[0], "view", "a stopped update never requests installation"); return { status: 0, stdout: JSON.stringify("0.13.2"), stderr: "" }; },
    out: () => {}, err: () => {},
  });
  const stopWith = (error: Error) => async (): Promise<never> => { throw error; };
  const noManager = async () => "none" as const;
  const sites: [string, string, (manager: UpdateRuntime["reportRunningManager"], error?: Error) => Promise<unknown>][] = [
    ["replacing the CLI", "the running Manager check", manager => executeUpdate(true, runtime(manager, false))],
    ["refreshing connectors", "the running Manager check", manager => admitReconciliation("0.13.1", runtime(manager, true), {})],
    ["restarting the service", "the service restart check", async (_manager, error) => reportRestartAdmission(error, "0.13.2", runtime(noManager, true))],
  ];
  for (const [site, step, stop] of sites) {
    for (const [error, reason] of [
      [agentsRunning, "waiting for agents to stop"],
      [agentsNotStopped, "waiting for agents to stop"],
      [unclassified, "waiting for agents to stop"],
      [unprivate, `${step} stopped the update; see update-attempt.log`],
      [unreachable, `${step} stopped the update (TARGET_UNAVAILABLE); see update-attempt.log`],
      [busy, `${step} stopped the update (MANAGER_UNAVAILABLE); see update-attempt.log`],
    ] as const) {
      rmSync(attemptFile, { force: true });
      await stop(stopWith(error), error);
      const record = JSON.parse(readFileSync(attemptFile, "utf8")) as { deferred?: string; result?: string; failures?: number };
      assert.deepEqual([record.deferred, record.result, record.failures], [reason, reason, 0], `${site}: ${error.message}`);
      if (error === unclassified) assert.match(readFileSync(attemptFile, "utf8"), /stopped the update \(LIFECYCLE_BLOCKED\)/, "the notice records the actual check without altering the legacy result");
    }
  }
  for (const [site, , stop] of sites.slice(0, 2)) {
    rmSync(attemptFile, { force: true });
    await stop(async () => "legacy");
    assert.equal((JSON.parse(readFileSync(attemptFile, "utf8")) as { deferred?: string }).deferred, "waiting for agents to stop", `${site}: a Manager that cannot hand over`);
  }
} finally {
  if (previousAuto === undefined) delete process.env.COTAL_AUTO_UPDATE; else process.env.COTAL_AUTO_UPDATE = previousAuto;
}
console.log("update-refusal.smoke: an automatic update's recorded reason passed");
emitSentinel({ passed: cells(), failed: 0 });
