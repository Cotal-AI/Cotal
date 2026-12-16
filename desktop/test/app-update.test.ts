import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { forTerminal } from "../src/model";
import { appUpdateNotice, appUpdateSummary, renderAppUpdate, appliedUpdateProgress, appliedUpdateSummary, connectorRepairProgress, updateStillClosing, stoppedPartwayRecovery, type AppUpdate, type AppUpdateReceipt } from "../src/app-update";
import { STUCK_SERVICE_REASON } from "./render/stuck-service-reason.mjs";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

for (const [state, automatic, expected] of [
  [{ phase: "unconfigured" }, true, "This build cannot update itself. Use the installer to update Cotal."],
  [{ phase: "idle" }, true, "Updates have not been checked yet."],
  [{ phase: "checking" }, true, "Checking for desktop updates…"],
  [{ phase: "current", checkedAt: 1 }, true, "You are up to date."],
  [{ phase: "current" }, true, "Latest version unknown."],
  [{ phase: "current" }, false, "Automatic updates are off. Latest version unknown."],
  [{ phase: "current", checkedAt: 1 }, false, "Automatic updates are off. You are up to date."],
  [{ phase: "available", version: "0.165.0" }, false, "Version 0.165.0 is available. Automatic updates are off. Choose Download update."],
  [{ phase: "downloading", version: "0.165.0", downloaded: 25, total: 100 }, true, "Downloading Cotal 0.165.0 (25%)…"],
  [{ phase: "ready", version: "0.165.0" }, true, "Cotal 0.165.0 is downloaded and verified. Restart to update, or close the window to update automatically."],
  [{ phase: "available", version: "0.165.0", reason: "An app operation is still running. The update will wait." }, true, "Version 0.165.0 is available. An app operation is still running. The update will wait."],
  [{ phase: "preparing" }, true, "The newest release is still being prepared."],
  [{ phase: "failed", reason: "Signature verification failed" }, true, "Desktop update failed: Signature verification failed. It will retry at the next check."],
] satisfies [AppUpdate, boolean, string][]) {
  test(`real update component renders ${state.phase}${automatic ? "" : " with auto off"}`, () => {
    const dom = new JSDOM('<p aria-live="polite"></p>');
    try {
      const node = dom.window.document.querySelector("p")!;
      renderAppUpdate(node, state, automatic);
      assert.equal(node.textContent, expected);
      assert.equal(node.dataset.updateState, state.phase);
      assert.equal(node.getAttribute("aria-live"), "polite");
      const text = node.firstChild;
      renderAppUpdate(node, state, automatic);
      assert.equal(node.firstChild, text, "unchanged status does not replace its live-region text");
    } finally { dom.window.close(); }
  });
}
test("a current phase without a check time claims no latest version, whatever the preference, and keeps the unreadable guidance", () => {
  assert.equal(appUpdateSummary({ phase: "current" }, true), "Latest version unknown.");
  assert.equal(appUpdateSummary({ phase: "current" }, false), "Automatic updates are off. Latest version unknown.");
  assert.equal(appUpdateSummary({ phase: "current" }, "unreadable"), "Latest version unknown. Could not read the automatic update preference.");
  assert.equal(appUpdateSummary({ phase: "current", checkedAt: 1 }, "unreadable"), "You are up to date. Could not read the automatic update preference.");
  assert.equal(appUpdateSummary({ phase: "current", checkedAt: 1 }, true), "You are up to date.", "a dated check keeps its claim");
});
test("publication gaps cannot turn a registry-only version into a main-view notice", () => {
  assert.equal(appUpdateNotice({ phase: "preparing" }), undefined);
  assert.equal(appUpdateNotice({ phase: "preparing", version: "0.165.0" }), "0.165.0");
  assert.equal(appUpdateNotice({ phase: "preparing", version: "0.165.0" }, "0.165.0"), undefined);
  assert.equal(appUpdateNotice({ phase: "failed", reason: "Interrupted download" }), undefined);
});

test("Updated requires target service, readable agents and ready Manager inventory", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "installed", reopen: true };
  const ready = { state: "ready", version: "0.164.9", agents: [], managers: [{ state: "answering", instanceId: "fixture", connectors: [{ state: "available" }] }] };
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", ready), "Updated to Cotal 0.164.9.");
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", undefined), "Restarting the background service…");
  assert.match(appliedUpdateSummary(receipt, "0.164.8", ready)!, /has not been confirmed/);
  assert.doesNotMatch(appliedUpdateSummary(receipt, "0.164.9", { ...ready, version: "0.164.8", generation: { waiting: "1 seat(s) in team" } })!, /Waiting for/);
  assert.match(appliedUpdateSummary(receipt, "0.164.9", { ...ready, version: "0.164.8", generation: { waiting: "1 seat(s) in team" } })!, /^Restarting the background service…/);
  const workflow = "The new Cotal version is waiting for workflow run run-11111111111111111111111111111111 in space team to finish, which can take days if the run is paused.";
  assert.doesNotMatch(appliedUpdateSummary(receipt, "0.164.9", { ...ready, version: "0.164.8", generation: { waiting: workflow } })!, /Waiting for/);
  assert.match(appliedUpdateSummary(receipt, "0.164.9", { ...ready, version: "0.164.8", generation: { waiting: workflow } })!, /^Restarting the background service…/);
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", { ...ready, agents: [{ state: "unreadable", space: "team" }] }), "Checking agent apps…");
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", { ...ready, managers: [{ state: "starting" }] }), "Checking agent apps…");
  assert.equal(appliedUpdateSummary({ ...receipt, phase: "failed", reason: "Permission denied" }, "0.164.8", ready), "Cotal 0.164.9 couldn't finish installing.");
});

test("a space whose broker cannot be reached is offline after an update, not a step the update waits on", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "installed", reopen: true };
  const answering = (space: string, connection?: { state: string; reason: string }) => ({ space, state: "answering", instanceId: `${space}-1`, hostingIntent: true, connectors: [{ state: "available" }], ...(connection ? { connection } : {}) });
  const status = (observed: string, connection: { state: string; reason: string }) => ({
    state: "ready", version: "0.164.9", agents: [],
    managers: [answering("done"), answering("team", connection)],
    account: { mode: "account", spaces: [{ space: "done", desired: true, observed: "connected" }, { space: "team", desired: true, observed }] },
  });
  for (const [observed, reason] of [["offline", "this computer cannot look up cotal.cloud (ENOTFOUND)"], ["unreachable", "cotal.cloud is not answering"]]) {
    const frame = status(observed!, { state: observed!, reason: reason! });
    assert.equal(appliedUpdateProgress(receipt, frame), undefined, `${observed}: no step is left to wait on`);
    assert.equal(appliedUpdateSummary(receipt, "0.164.9", frame), "Updated to Cotal 0.164.9.");
  }
  const frame = status("unreachable", { state: "unreachable", reason: "cotal.cloud is not answering" });
  const later = { ...frame, managers: [...frame.managers, { space: "later", state: "starting", hostingIntent: true }], account: { mode: "account", spaces: [...frame.account.spaces, { space: "later", desired: true, observed: "starting" }] } };
  assert.equal(appliedUpdateProgress(receipt, later)?.text, "Starting later (2 of 2)…", "another space still starting stays a step; the unreachable one is skipped and not counted");
  const back = { ...frame, managers: [answering("done"), answering("team")], account: { mode: "account", spaces: frame.account.spaces.map(row => ({ ...row, observed: "connected" })) } };
  assert.equal(appliedUpdateProgress(receipt, back), undefined, "the space comes back and nothing of the update returns");
  assert.notEqual(appliedUpdateProgress(receipt, frame)?.failed, true, "an unreachable space is not Couldn't start");
  const alone = { ...status("offline", { state: "offline", reason: "this computer cannot look up cotal.cloud (ENOTFOUND)" }), managers: [answering("team", { state: "offline", reason: "this computer cannot look up cotal.cloud (ENOTFOUND)" })], account: { mode: "account", spaces: [{ space: "team", desired: true, observed: "offline" }] } };
  assert.equal(appliedUpdateProgress(receipt, alone), undefined, "a single offline space is the whole account");
});

test("after an update only the unreadable inventory the outage explains is skipped", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "installed", reopen: true };
  const connection = { state: "unreachable", reason: "cotal.cloud is not answering" };
  const frame = (manager: Record<string, unknown>, agents: unknown[]) => ({
    state: "ready", version: "0.164.9", agents,
    managers: [{ space: "team", hostingIntent: true, connection, ...manager }],
    account: { mode: "account", spaces: [{ space: "team", desired: true, observed: "unreachable" }] },
  });
  const cold = frame({ state: "starting" }, [{ space: "team", state: "unreadable", starting: true }]);
  assert.equal(appliedUpdateProgress(receipt, cold), undefined, "a start that never ran has no inventory, and the outage says why");
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", cold), "Updated to Cotal 0.164.9.");
  const live = { state: "answering", instanceId: "team-1", connectors: [{ state: "available" }] };
  for (const message of ["Could not read agents for this space.", "Could not verify the retained Manager for this space."]) {
    assert.equal(appliedUpdateProgress(receipt, frame(live, [{ space: "team", state: "unreadable", message }]))?.text, "Checking agent apps…", `a running Manager's failed read is not the outage: ${message}`);
  }
  const running = [{ space: "team", state: "read", agents: [{ name: "writer", application: "claude", cwd: "/work", startedAt: "2026-12-13T09:00:00Z", state: "running" }] }];
  assert.equal(appliedUpdateProgress(receipt, frame(live, running)), undefined, "an inventory that was read does not hold the update");
});

test("a space that was unreachable and then starts again is a step again until it answers", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "installed", reopen: true };
  const frame = (observed: string, manager: Record<string, unknown>) => ({
    state: "ready", version: "0.164.9", agents: [],
    managers: [{ space: "team", hostingIntent: true, ...manager }],
    account: { mode: "account", spaces: [{ space: "team", desired: true, observed }] },
  });
  const answering = { state: "answering", instanceId: "team-1", connectors: [{ state: "available" }] };
  const outage = frame("unreachable", { ...answering, connection: { state: "unreachable", reason: "cotal.cloud is not answering" } });
  const restarting = frame("starting", { state: "starting" });
  const back = frame("connected", answering);
  assert.deepEqual([outage, restarting, back].map(status => appliedUpdateProgress(receipt, status)?.text), [undefined, "Starting team…", undefined]);
});

test("a legacy occupied receipt describes the cause without instructing an agent stop", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "failed", reopen: true, reason: "Setup code 20: 1 agent(s) are running. Stop them and choose Retry." };
  assert.equal(appliedUpdateSummary(receipt, "0.164.8", undefined), "Cotal 0.164.9 wasn't installed because an agent was using files it replaces. Nothing changed. Try again once no agent is running.");
});

test("a pending retained handover names continuity while the target service is away", () => {
  const receipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "installed", reopen: true, continuity: { state: "pending", before: {} } } as unknown as AppUpdateReceipt;
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", undefined), "Restarting the background service… Your agents keep running.");
});

test("code 23 readiness and continuity loss are distinct outcomes", () => {
  const base = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "installed", reopen: true, code: 23 } as const;
  const receipt = (outcome: string, state: string, lost: unknown[] = []) => ({ ...base, outcome, continuity: { state, lost } }) as unknown as AppUpdateReceipt;
  assert.equal(appliedUpdateSummary(receipt("started-unconfirmed", "unconfirmed"), "0.164.9", undefined), "Cotal 0.164.9 is installed, but its background service has not answered. Repair starts it.");
  for (const [lost, expected] of [
    [[{ kind: "agent", name: "writer", space: "team", now: "absent" }], "Cotal 0.164.9 is installed, but writer stopped while it was installing."],
    [[{ kind: "agent", name: "writer", space: "team", now: "restarted" }], "Cotal 0.164.9 is installed, but writer was restarted while it was installing."],
    [[{ kind: "agent", name: "writer", space: "team", now: "absent" }, { kind: "agent", name: "reviewer", space: "team", now: "absent" }], "Cotal 0.164.9 is installed, but 2 agents (writer, reviewer) stopped while it was installing."],
    [[{ kind: "agent", name: "writer", space: "team", now: "restarted" }, { kind: "agent", name: "reviewer", space: "team", now: "restarted" }], "Cotal 0.164.9 is installed, but 2 agents (writer, reviewer) were restarted while it was installing."],
    [[{ kind: "agent", name: "writer", space: "team", now: "absent" }, { kind: "agent", name: "reviewer", space: "team", now: "restarted" }], "Cotal 0.164.9 is installed, but 2 agents (writer, reviewer) stopped or were restarted while it was installing."],
    [[{ kind: "manager", name: "team", space: "team", now: "absent" }], "Cotal 0.164.9 is installed, but the agent host for team stopped while it was installing."],
    [[{ kind: "manager", name: "team", space: "team", now: "absent" }, { kind: "agent", name: "writer", space: "team", now: "absent" }], "Cotal 0.164.9 is installed, but the agent host for team stopped while it was installing, and writer stopped with it."],
    [[{ kind: "manager", name: "team", space: "team", now: "restarted" }, { kind: "agent", name: "writer", space: "team", now: "absent" }, { kind: "agent", name: "reviewer", space: "team", now: "restarted" }], "Cotal 0.164.9 is installed, but these stopped or were restarted while it was installing: the agent host for team, writer, reviewer."],
    [[{ kind: "agent", name: "writer", space: "other", now: "absent" }, { kind: "manager", name: "team", space: "team", now: "restarted" }], "Cotal 0.164.9 is installed, but these stopped or were restarted while it was installing: writer, the agent host for team."],
  ] as const) {
    assert.equal(appliedUpdateSummary(receipt("updated-with-loss", "lost", [...lost]), "0.164.9", undefined), expected);
  }
  const targetReady = { state: "ready", version: "0.164.9", managers: [], agents: [] };
  assert.equal(appliedUpdateSummary(receipt("started-unconfirmed", "unconfirmed"), "0.164.9", targetReady), "Updated to Cotal 0.164.9.");
});

test("a program still running from the installation is named as the thing to close, with one Try again", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "failed", reopen: false, reason: "Setup code 24: Programs from this installation were still running when setup was ready to replace its files: node.exe (5724). No files were replaced. The previous version is still installed and its background service is running again." };
  assert.equal(updateStillClosing(receipt), true);
  const row = appliedUpdateSummary(receipt, "0.164.8", undefined)!;
  assert.equal(row, "Cotal 0.164.9 wasn't installed because a Cotal command or program is still running from this installation. Nothing changed. Close it, then choose Try again.");
  // Rule 0: the row names no process, file, code or command.
  assert.doesNotMatch(row, /\.exe|setup code|\b24\b|\(\d+\)/i);
  assert.equal(forTerminal(row), false);
  // Try again while that program still runs gives prepare's code 21; the row stays the same, with no process id.
  const again = { ...receipt, reason: "Setup code 21: Close programs using this installation before retrying: node.exe (5724). No files were replaced." };
  assert.equal(updateStillClosing(again), true);
  assert.equal(appliedUpdateSummary(again, "0.164.8", undefined), row);
  // "Nothing changed" only when the rollback confirmed it.
  for (const reason of [
    "Setup code 24: x. No files were replaced. The previous version is still installed. Its background service was started, but did not confirm it was ready.",
    "Setup code 24: x. No files were replaced. Restoring the previous background service was not confirmed: denied. Run the installer again.",
    "Setup code 24: x. No files were replaced by this run. The background service stays off until setup finishes, so run the update again once that program has closed.",
  ]) assert.doesNotMatch(appliedUpdateSummary({ ...receipt, reason }, "0.164.8", undefined)!, /Nothing changed/);
  assert.match(appliedUpdateSummary({ ...receipt, reason: "Setup code 24: x. No files were replaced. The previous version is still installed. Its background service was not running before the update, so it was left off." }, "0.164.8", undefined)!, /Nothing changed/);
  // Prepare's code 21 says it only when its own recovery was confirmed (no "Recovery was not confirmed").
  const unconfirmed = { ...receipt, reason: "Setup code 21: Close programs using this installation before retrying: node.exe (5724). No files were replaced. Recovery was not confirmed: The owned task could not complete enable. Run the installer again." };
  assert.equal(updateStillClosing(unconfirmed), true);
  assert.equal(appliedUpdateSummary(unconfirmed, "0.164.8", undefined), "Cotal 0.164.9 wasn't installed because a Cotal command or program is still running from this installation. Close it, then choose Try again.");
  // Other code-21 refusals keep their own row.
  assert.equal(updateStillClosing({ ...receipt, reason: "Setup code 21: Another Cotal setup is running. Wait for it to finish, then retry." }), false);
  assert.equal(updateStillClosing({ ...receipt, phase: "installed" }), false);
  assert.equal(updateStillClosing(undefined), false);
  const partway = appliedUpdateSummary({ ...receipt, reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." }, "0.164.8", undefined)!;
  assert.equal(partway, "Cotal 0.164.9 stopped partway through installing, so its background service is off. Choose Install again to finish.");
  assert.equal(forTerminal(partway), false);
  // The interrupted-setup card offers Install again whenever the updater is configured, and keeps the
  // installer download only for a build without one.
  const stopped = { ...receipt, reason: "Setup code 25: x" };
  assert.equal(stoppedPartwayRecovery(stopped, { phase: "available", version: "0.164.9" })?.label, "Install again");
  assert.equal(stoppedPartwayRecovery(stopped, { phase: "idle" })?.label, "Install again");
  assert.equal(stoppedPartwayRecovery(stopped, undefined)?.label, "Install again");
  assert.equal(stoppedPartwayRecovery(stopped, { phase: "available", version: "0.165.0" })?.label, "Install again");
  assert.equal(stoppedPartwayRecovery(stopped, { phase: "unconfigured" }), undefined);
  // A finished check that offers nothing leaves no in-app path; a failed check still offers Install again.
  const withdrawn = stoppedPartwayRecovery(stopped, { phase: "current" })!;
  assert.equal(withdrawn.label, "Download installer");
  assert.equal(withdrawn.action, "installer");
  assert.match(withdrawn.description, /^Cotal 0\.164\.9 is no longer offered as an update\./);
  assert.equal(stoppedPartwayRecovery(stopped, { phase: "failed", reason: "offline" })?.label, "Install again");
  assert.equal(stoppedPartwayRecovery(stopped, { phase: "current" }, true)?.label, "Install again");
  assert.equal(stoppedPartwayRecovery(stopped, { phase: "downloading", version: "0.164.9", downloaded: 1, total: 4 })?.busy, true);
  assert.match(stoppedPartwayRecovery(stopped, { phase: "downloading", version: "0.164.9", downloaded: 1, total: 4 })!.description, /Downloading Cotal 0\.164\.9 \(25%\)/);
  assert.equal(stoppedPartwayRecovery(stopped, { phase: "available", version: "0.164.9" }, true)?.busy, true);
  assert.equal(stoppedPartwayRecovery(receipt, { phase: "available", version: "0.164.9" }), undefined);
});

test("connector repair progress follows the Manager's startup phase and nothing else", () => {
  const startedAt = "2026-12-05T07:00:00.000Z";
  const repairing = { space: "acme-team", state: "starting", hostingIntent: true, startupPhase: { kind: "connector-repair", startedAt } };
  assert.deepEqual(connectorRepairProgress({ managers: [repairing] }), { text: "Updating agent app connectors for acme-team", startedAt: Date.parse(startedAt) });
  assert.equal(connectorRepairProgress({ managers: [{ space: "acme-team", state: "starting", hostingIntent: true, reason: "Updating agent app connectors" }] }), undefined);
  assert.equal(connectorRepairProgress(undefined), undefined);
});

test("a refused hosted Manager ends connector repair progress", () => {
  const repairing = { space: "acme-team", state: "starting", hostingIntent: true, startupPhase: { kind: "connector-repair", startedAt: "2026-12-05T07:00:00.000Z" } };
  const refused = { space: "research", state: "refused", hostingIntent: true, startupFailure: "connector-generation-mismatch" };
  assert.equal(connectorRepairProgress({ managers: [repairing, refused] }), undefined);
  assert.equal(connectorRepairProgress({ managers: [{ ...repairing, state: "refused" }] }), undefined);
});

test("connector repair progress ignores Managers the account does not host", () => {
  const repairing = { space: "acme-team", state: "starting", startupPhase: { kind: "connector-repair", startedAt: "2026-12-05T07:00:00.000Z" } };
  assert.equal(connectorRepairProgress({ managers: [{ ...repairing, hostingIntent: false }] }), undefined);
  assert.equal(connectorRepairProgress({ managers: [{ ...repairing, hostingIntent: false }, { space: "other", state: "refused", hostingIntent: false }] }), undefined);
  assert.equal(connectorRepairProgress({ managers: [{ space: "other", state: "refused", hostingIntent: false }, { ...repairing, hostingIntent: true }] })?.text, "Updating agent app connectors for acme-team");
});

test("connector repair progress ignores a phase without a readable start", () => {
  const phase = (startedAt: unknown) => ({ managers: [{ space: "acme-team", state: "starting", hostingIntent: true, startupPhase: { kind: "connector-repair", startedAt } }] });
  for (const startedAt of [undefined, "", "yesterday", 1733382000000, null]) assert.equal(connectorRepairProgress(phase(startedAt)), undefined, String(startedAt));
  assert.equal(connectorRepairProgress({ managers: [{ space: "acme-team", state: "starting", hostingIntent: true, startupPhase: { kind: "other", startedAt: "2026-12-05T07:00:00.000Z" } }] }), undefined);
});

// A released background service that never activates the installed version, after the app updated: its status names the
// version it runs and its marker sentence, as a 0.203.1 service sends them to a 0.205.1 app.
const stuckAfterUpdate = (agents: unknown) => ({ state: "ready", version: "0.203.1", ...(agents === undefined ? {} : { agents }),
  generation: { installed: "0.205.1", running: "0.203.1", waiting: STUCK_SERVICE_REASON } });
const updatedTo205: AppUpdateReceipt = { schema: 1, from: "0.205.0", target: "0.205.1", phase: "installed", reopen: true };
const runningAgent = (name: string) => ({ name, application: "codex", cwd: "/Users/test/work", startedAt: "2026-12-12T10:00:00.000Z", state: "running" });

test("after an update, a service on another version with running agents shows that the agents keep running", () => {
  const progress = appliedUpdateProgress(updatedTo205, stuckAfterUpdate([{ space: "acme-team", state: "read", agents: [runningAgent("writer"), runningAgent("reviewer")] }]));
  assert.deepEqual(progress, { text: "Restarting the background service…", agentsKeepRunning: true });
});

test("after an update, a service on another version with no running agent shows the restart line", () => {
  const progress = appliedUpdateProgress(updatedTo205, stuckAfterUpdate([{ space: "acme-team", state: "read", agents: [] }]));
  assert.deepEqual(progress, { text: "Restarting the background service…" });
});

test("guard, green before the change: after an update, an unknown agent count shows the restart line", () => {
  for (const [label, agents] of [["agents missing", undefined], ["one space unreadable", [{ space: "acme-team", state: "unreadable" }]]] as const) {
    assert.deepEqual(appliedUpdateProgress(updatedTo205, stuckAfterUpdate(agents)), { text: "Restarting the background service…" }, label);
  }
});

test("after an update, running agents the window can read count even when another space's agents cannot be read", () => {
  const progress = appliedUpdateProgress(updatedTo205, stuckAfterUpdate([
    { space: "acme-team", state: "read", agents: [runningAgent("writer"), runningAgent("reviewer")] },
    { space: "other-team", state: "unreadable" },
  ]));
  assert.deepEqual(progress, { text: "Restarting the background service…", agentsKeepRunning: true });
});

test("guard, green before the change: no running agent read and another space unreadable keeps the restart line", () => {
  const progress = appliedUpdateProgress(updatedTo205, stuckAfterUpdate([
    { space: "acme-team", state: "read", agents: [] },
    { space: "other-team", state: "unreadable" },
  ]));
  assert.deepEqual(progress, { text: "Restarting the background service…" });
});
