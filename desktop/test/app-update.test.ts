import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { forTerminal } from "../src/model";
import { updateNeedsDownload, updateWentBack, appUpdateNotice, appUpdateSummary, linuxNeedsCheckAgain, appliedUpdateProgress, appliedUpdateSummary, connectorRepairProgress, updateStillClosing, stoppedPartwayRecovery, type AppUpdate, type AppUpdateReceipt, type AutomaticUpdatePreference } from "../src/app-update";

/** The reason a released service sends while it never activates the installed version, read from where it is written. */
const STUCK_SERVICE_REASON = JSON.parse(/if \(!owned\(\)\) throw new Error\(("(?:[^"\\]|\\.)*")\)/.exec(readFileSync(new URL("../../bin/daemon/command.ts", import.meta.url), "utf8"))![1]!) as string;

test("a current phase without a check time claims no latest version, whatever the preference, and keeps the unreadable guidance", () => {
  assert.equal(appUpdateSummary({ phase: "current" }, true), "Latest version unknown.");
  assert.equal(appUpdateSummary({ phase: "current" }, false), "Automatic updates are off. Latest version unknown.");
  assert.equal(appUpdateSummary({ phase: "current" }, "unreadable"), "Latest version unknown. Could not read the automatic update preference.");
  assert.equal(appUpdateSummary({ phase: "current", checkedAt: 1 }, "unreadable"), "You are up to date. Could not read the automatic update preference.");
  assert.equal(appUpdateSummary({ phase: "current", checkedAt: 1 }, "unknown"), "You are up to date.", "a lost choice is told beside its own button");
  assert.equal(appUpdateSummary({ phase: "current", checkedAt: 1 }, true), "You are up to date.", "a dated check keeps its claim");
});
test("every reason that the record of an update gives is one that the window shows", () => {
  const code = readFileSync(new URL("../src-tauri/src/update_run.rs", import.meta.url), "utf8").split("mod tests {")[0]!;
  const said = code.split(/\r?\n/).filter(line => !/^\s*\/\//.test(line)).flatMap(line => [...line.matchAll(/"([A-Z][^"]+ [^"]+)"/g)].map(found => found[1]!));
  assert.equal(said.length, 7);
  for (const sentence of said) assert.equal(forTerminal(sentence), false, sentence);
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
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", { ...ready, version: "0.164.8", generation: { waiting: "1 seat(s) in team" } })!, "Cotal couldn't confirm the new version is running.");
  const workflow = "The new Cotal version is waiting for workflow run run-11111111111111111111111111111111 in space team to finish, which can take days if the run is paused.";
  assert.doesNotMatch(appliedUpdateSummary(receipt, "0.164.9", { ...ready, version: "0.164.8", generation: { waiting: workflow } })!, /Waiting for/);
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", { ...ready, version: "0.164.8", generation: { waiting: workflow } })!, "Cotal couldn't confirm the new version is running.");
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", { ...ready, agents: [{ state: "unreadable", space: "team" }] }), "Checking agent apps…");
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", { ...ready, managers: [{ state: "starting" }] }), "Checking agent apps…");
  assert.equal(appliedUpdateSummary({ ...receipt, phase: "failed", reason: "Permission denied" }, "0.164.8", ready), "Cotal 0.164.9 couldn't finish installing.");
});

test("an update is over on a computer where no agent app is ready, because no update brings one back", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "installed", reopen: true };
  const frame = (manager: Record<string, unknown>) => ({
    state: "ready", version: "0.164.9", agents: [],
    managers: [{ space: "team", hostingIntent: true, instanceId: "team-1", state: "answering", ...manager }],
    account: { mode: "account", spaces: [{ space: "team", desired: true, observed: "connected" }] },
  });
  const none: [string, unknown[]][] = [["none is installed", []], ["the one that is known isn't installed", [{ agent: "claude", state: "unavailable" }]], ["the one that is installed couldn't be made ready", [{ agent: "claude", state: "unavailable", reason: "setup failed: no answer" }]]];
  for (const [name, connectors] of none) {
    assert.equal(appliedUpdateProgress(receipt, frame({ connectors })), undefined, name);
    assert.equal(appliedUpdateSummary(receipt, "0.164.9", frame({ connectors })), "Updated to Cotal 0.164.9.", name);
  }
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", { ...frame({ connectors: [] }), managers: [{ state: "answering", connectors: [] }], account: undefined }), "Updated to Cotal 0.164.9.", "where no account lists the space");
  for (const [name, manager] of [["the agent host still starts", { state: "starting" }], ["it hasn't said which apps it found", {}]] as const)
    assert.equal(appliedUpdateProgress(receipt, frame(manager))?.text, "Starting team…", name);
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
  assert.equal(appliedUpdateSummary(receipt("started-unconfirmed", "unconfirmed"), "0.164.9", undefined), "Cotal 0.164.9 is installed, but its background service has not answered.");
  for (const [lost, expected] of [
    [[{ kind: "agent", name: "writer", space: "team", now: "absent" }], "Cotal 0.164.9 is installed, but writer stopped while it was installing."],
    [[{ kind: "agent", name: "writer", space: "team", now: "restarted" }], "Cotal 0.164.9 is installed, but writer was restarted while it was installing."],
    [[{ kind: "agent", name: "writer", space: "team", now: "absent" }, { kind: "agent", name: "reviewer", space: "team", now: "absent" }], "Cotal 0.164.9 is installed, but 2 agents (writer, reviewer) stopped while it was installing."],
    [[{ kind: "agent", name: "writer", space: "team", now: "restarted" }, { kind: "agent", name: "reviewer", space: "team", now: "restarted" }], "Cotal 0.164.9 is installed, but 2 agents (writer, reviewer) were restarted while it was installing."],
    [[{ kind: "agent", name: "writer", space: "team", now: "absent" }, { kind: "agent", name: "reviewer", space: "team", now: "restarted" }], "Cotal 0.164.9 is installed, but 2 agents (writer, reviewer) stopped or were restarted while it was installing."],
    [[{ kind: "manager", name: "team", space: "team", now: "absent" }], "Cotal 0.164.9 is installed, but team was disconnected while it was installing."],
    [[{ kind: "manager", name: "team", space: "team", now: "absent" }, { kind: "agent", name: "writer", space: "team", now: "absent" }], "Cotal 0.164.9 is installed, but team was disconnected while it was installing, and writer stopped with it."],
    [[{ kind: "manager", name: "team", space: "team", now: "restarted" }, { kind: "agent", name: "writer", space: "team", now: "absent" }, { kind: "agent", name: "reviewer", space: "team", now: "restarted" }], "Cotal 0.164.9 is installed, but these stopped or were restarted while it was installing: the connection to team, writer, reviewer."],
    [[{ kind: "agent", name: "writer", space: "other", now: "absent" }, { kind: "manager", name: "team", space: "team", now: "restarted" }], "Cotal 0.164.9 is installed, but these stopped or were restarted while it was installing: writer, the connection to team."],
  ] as const) {
    assert.equal(appliedUpdateSummary(receipt("updated-with-loss", "lost", [...lost]), "0.164.9", undefined), expected);
  }
  const targetReady = { state: "ready", version: "0.164.9", managers: [], agents: [] };
  assert.equal(appliedUpdateSummary(receipt("started-unconfirmed", "unconfirmed"), "0.164.9", targetReady), "Updated to Cotal 0.164.9.");
});

test("a version that setup took back is named with the one that runs again", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "failed", reopen: false, reason: "Setup code 26: The update to Cotal 0.164.9 did not work, so Cotal 0.164.8 is installed again and its background service is running. What happened: Its background service ended twice right after its start." };
  assert.equal(updateWentBack(receipt), true);
  const row = appliedUpdateSummary(receipt, "0.164.8", undefined)!;
  assert.equal(row, "The update to Cotal 0.164.9 didn't work, so Cotal went back to 0.164.8.");
  assert.equal(forTerminal(row), false);
  assert.deepEqual([{ ...receipt, phase: "installed" as const }, { ...receipt, reason: "Setup code 25: x" }, undefined].map(updateWentBack), [false, false, false]);
  // Trying that version again is one press. A newer one is downloaded first, as always.
  assert.deepEqual(["0.164.9", "0.165.0"].map(version => updateNeedsDownload({ phase: "available", version }, receipt)), [false, true]);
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
  // A setup that had been cut off leaves the service off, so that refusal doesn't say it either.
  const cutOff = { ...receipt, reason: "Setup code 21: Close programs using this installation before retrying: node.exe (5724). An earlier setup did not finish, so the background service stays off until setup finishes." };
  assert.equal(updateStillClosing(cutOff), true);
  assert.equal(appliedUpdateSummary(cutOff, "0.164.8", undefined), appliedUpdateSummary(unconfirmed, "0.164.8", undefined));
  // Other code-21 refusals keep their own row.
  assert.equal(updateStillClosing({ ...receipt, reason: "Setup code 21: Another Cotal setup is running. Wait for it to finish, then retry." }), false);
  assert.equal(updateStillClosing({ ...receipt, phase: "installed" }), false);
  assert.equal(updateStillClosing(undefined), false);
  const partway = appliedUpdateSummary({ ...receipt, reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." }, "0.164.8", undefined)!;
  assert.equal(partway, "Cotal 0.164.9 stopped partway through installing, so its background service is off. Install again finishes the update.");
  assert.equal(forTerminal(partway), false);
  // The next try met a program of this installation: closing it comes first, and Install again is still the button.
  for (const message of [
    "Close programs using this installation before retrying: node.exe (5724). An earlier setup did not finish, so the background service stays off until setup finishes.",
    "Programs from this installation were still running when setup was ready to replace its files: node.exe (5724). No files were replaced by this run.",
    "Cannot identify node.exe process 5724, parent 1, created unknown (Win32 error 5). Close it before running setup again.",
  ]) {
    const held = { ...receipt, reason: `Setup code 25: ${message}` }, sentence = appliedUpdateSummary(held, "0.164.8", undefined)!;
    assert.equal(sentence, "Cotal 0.164.9 stopped partway through installing, so its background service is off. A Cotal command or program was still running from this installation. Close it, then choose Install again.");
    assert.equal(forTerminal(sentence), false);
    const card = stoppedPartwayRecovery(held, { phase: "available", version: "0.164.9" })!;
    assert.deepEqual([card.description, card.label], [sentence, "Install again"]);
  }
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
  assert.deepEqual(connectorRepairProgress({ managers: [repairing] }), { text: "Updating the connections to your agent apps for acme-team", startedAt: Date.parse(startedAt) });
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
  assert.equal(connectorRepairProgress({ managers: [{ space: "other", state: "refused", hostingIntent: false }, { ...repairing, hostingIntent: true }] })?.text, "Updating the connections to your agent apps for acme-team");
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

test("running agents do not confirm activation on a different version", () => {
  const progress = appliedUpdateProgress(updatedTo205, stuckAfterUpdate([{ space: "acme-team", state: "read", agents: [runningAgent("writer"), runningAgent("reviewer")] }]));
  assert.deepEqual(progress, { text: "Cotal couldn't confirm the new version is running." });
});

test("an idle service on another version is not a confirmed restart", () => {
  const progress = appliedUpdateProgress(updatedTo205, stuckAfterUpdate([{ space: "acme-team", state: "read", agents: [] }]));
  assert.deepEqual(progress, { text: "Cotal couldn't confirm the new version is running." });
});

test("an unknown agent count cannot confirm a new version", () => {
  for (const [label, agents] of [["agents missing", undefined], ["one space unreadable", [{ space: "acme-team", state: "unreadable" }]]] as const) {
    assert.deepEqual(appliedUpdateProgress(updatedTo205, stuckAfterUpdate(agents)), { text: "Cotal couldn't confirm the new version is running." }, label);
  }
});

test("partial inventory with running agents cannot confirm activation", () => {
  const progress = appliedUpdateProgress(updatedTo205, stuckAfterUpdate([
    { space: "acme-team", state: "read", agents: [runningAgent("writer"), runningAgent("reviewer")] },
    { space: "other-team", state: "unreadable" },
  ]));
  assert.deepEqual(progress, { text: "Cotal couldn't confirm the new version is running." });
});

test("partial inventory with no running agent read cannot confirm activation", () => {
  const progress = appliedUpdateProgress(updatedTo205, stuckAfterUpdate([
    { space: "acme-team", state: "read", agents: [] },
    { space: "other-team", state: "unreadable" },
  ]));
  assert.deepEqual(progress, { text: "Cotal couldn't confirm the new version is running." });
});

interface ResultWordTable {
  linuxPhases: string[];
  unsupportedReasons: string[];
  failureReasons: string[];
  requestWords: string[];
  installMode: { policy: string; mode: string | null }[];
  sentences: Record<string, string>;
  failureSentences: Record<string, string | null>;
  unsupportedSentences: Record<string, string>;
  pausedSentences: Record<string, string>;
}
const resultWords = JSON.parse(readFileSync(new URL("../src-tauri/installers/linux-update/test/result-cases.json", import.meta.url), "utf8")) as ResultWordTable;
function resultSentence(key: string): string {
  const value = resultWords.sentences[key];
  if (typeof value !== "string") assert.fail(`result-cases.json holds the sentence for ${key}`);
  return value;
}
function resultFailureSentence(word: string): string {
  const value = resultWords.failureSentences[word];
  if (typeof value !== "string") assert.fail(`result-cases.json holds the failure sentence for ${word}`);
  return value;
}
function unsupportedSentence(word: string): string {
  const value = resultWords.unsupportedSentences[word];
  if (typeof value !== "string") assert.fail(`result-cases.json holds the unsupported sentence for ${word}`);
  return value;
}
type SummaryWithPlatform = (state: AppUpdate, automatic: AutomaticUpdatePreference, platform?: string) => string;
type AppliedSummaryWithPlatform = (receipt: AppUpdateReceipt | undefined, appVersion: string | undefined, status: Record<string, unknown> | undefined, automatic?: AutomaticUpdatePreference, statusRead?: boolean, platform?: string) => string | undefined;
const summaryWithPlatform = appUpdateSummary as unknown as SummaryWithPlatform;
const appliedSummaryWithPlatform = appliedUpdateSummary as unknown as AppliedSummaryWithPlatform;
/** The update row on Linux: the sentence, and the phase the row colours itself by. */
function renderLinux(state: unknown, automatic: AutomaticUpdatePreference = true): { text: string; state: string | undefined } {
  return { text: summaryWithPlatform(state as AppUpdate, automatic, "linux"), state: (state as AppUpdate).phase };
}
async function appUpdateModule(): Promise<Record<string, unknown>> {
  return await import("../src/app-update") as Record<string, unknown>;
}
async function linuxBoundary(): Promise<(value: unknown, platform: string) => AppUpdate | undefined> {
  const module = await appUpdateModule();
  assert.equal(typeof module.parseAppUpdate, "function", "the update boundary exports parseAppUpdate(value, platform)");
  return module.parseAppUpdate as (value: unknown, platform: string) => AppUpdate | undefined;
}
async function linuxRequestMapper(): Promise<(word: unknown, action: "install" | "switch" | "check") => string> {
  const module = await appUpdateModule();
  assert.equal(typeof module.linuxRequestMessage, "function", "app-update exports linuxRequestMessage(word, action)");
  return module.linuxRequestMessage as (word: unknown, action: "install" | "switch" | "check") => string;
}
async function linuxPolicyParser(): Promise<(value: unknown) => { policy: "on" | "off" | "unknown"; schedule: "scheduled" | "not-scheduled" | "unread"; notify?: boolean } | undefined> {
  const module = await appUpdateModule();
  assert.equal(typeof module.parseLinuxUpdatePolicy, "function", "app-update exports parseLinuxUpdatePolicy(value)");
  return module.parseLinuxUpdatePolicy as (value: unknown) => { policy: "on" | "off" | "unknown"; schedule: "scheduled" | "not-scheduled" | "unread"; notify?: boolean } | undefined;
}

test("Linux unsupported says for each reason what is missing and what the person can do", () => {
  const says: Record<string, RegExp> = {
    "image-based": /updated as one image.*your system’s own update tool/,
    "no-systemd": /needs systemd and its systemctl tool.*couldn’t find both.*install the newest Cotal package/,
    "no-polkit": /needs polkit.*An administrator can install it/,
    "no-apt": /needs APT.*An administrator can install it/,
    "no-dnf": /needs DNF 4\.20 or newer.*install the newest Cotal package/,
    "unknown-format": /couldn’t tell how it was installed.*Install the newest Cotal package/,
  };
  assert.deepEqual(resultWords.unsupportedReasons, Object.keys(says), "every reason has its row here");
  assert.equal(new Set(resultWords.unsupportedReasons.map(unsupportedSentence)).size, 6, "each reason has its own sentence");
  for (const word of resultWords.unsupportedReasons) {
    const view = renderLinux({ phase: "unsupported", reason: word });
    assert.equal(view.text, unsupportedSentence(word), word);
    assert.match(view.text, says[word]!, word);
    assert.doesNotMatch(view.text, /`|sudo|cotal update/, `${word} names no command`);
    assert.equal(view.state, "unsupported", word);
    assert.equal(view.text.includes(word), false, `raw word ${word} is not painted`);
    assert.doesNotMatch(view.text, /undefined|image-based|no-systemd|no-polkit|no-apt|no-dnf|unknown-format/);
  }
});

test("Linux failed renders each reason word's sentence with no retry suffix and no raw reason", () => {
  for (const word of ["signature", "network", "metadata", "install"]) {
    assert.ok(resultWords.failureReasons.includes(word), `${word} is in failureReasons`);
    const view = renderLinux({ phase: "failed", reason: word });
    const expected = resultFailureSentence(word);
    assert.equal(view.text, expected, word);
    assert.equal(view.state, "failed", word);
    assert.doesNotMatch(view.text, /It will retry|next check|Desktop update failed|Restart to update|Download update|Install again|Close the window/i);
    assert.equal(view.text.replace(expected, "").trim(), "", `${word}: the reason word adds nothing else`);
  }
});

test("Linux failed busy says another software update was running, with no administrator install and Check now", async () => {
  const view = renderLinux({ phase: "failed", reason: "busy" });
  assert.equal(view.text, resultFailureSentence("busy"));
  assert.equal(view.state, "failed");
  assert.doesNotMatch(view.text, /`|cotal update/);
  const state = { phase: "failed", reason: "busy" } as AppUpdate;
  assert.equal((await resolveAction())(state), undefined, "busy offers no administrator install");
  assert.equal(linuxNeedsCheckAgain(state, "on", false), false, "the button stays Check now");
});

test("Linux failed lock-wait, stopped and check-incomplete say their own sentence, with no administrator install and Check now", async () => {
  const rows = ["lock-wait", "stopped", "check-incomplete"];
  for (const word of rows) {
    assert.ok(resultWords.failureReasons.includes(word), `${word} is in failureReasons`);
    const view = renderLinux({ phase: "failed", reason: word });
    assert.equal(view.text, resultFailureSentence(word), word);
    assert.equal(view.state, "failed", word);
    assert.doesNotMatch(view.text, /confirm whether|may have changed|retry|next check|Desktop update failed/i, word);
    const state = { phase: "failed", reason: word } as AppUpdate;
    assert.equal((await resolveAction())(state), undefined, `${word} offers no administrator install`);
    assert.equal(linuxNeedsCheckAgain(state, "on", false), false, `${word}: the button stays Check now`);
  }
  console.log(`${rows.length} rows rendered`);
  assert.equal(rows.length, 3);
});

test("Linux says why an update was refused, with no command, no administrator install and Check now", async () => {
  const parse = await linuxBoundary();
  const resolve = await resolveAction();
  const rows: [string, RegExp][] = [
    ["opted-out", /^Automatic updates were off, so Cotal didn’t update\./],
    ["held", /package settings blocked this version of Cotal\. An administrator has to change those settings/],
    ["unresolved", /because Cotal couldn’t confirm the result of an earlier update\./],
  ];
  for (const [word, says] of rows) {
    assert.ok(resultWords.failureReasons.includes(word), `${word} is in failureReasons`);
    const state = parse({ phase: "failed", reason: word, policy: "on" }, "linux");
    assert.ok(state, `the boundary accepts failed ${word}`);
    const view = renderLinux(state);
    assert.equal(view.text, resultFailureSentence(word), word);
    assert.match(view.text, says, word);
    assert.equal(view.state, "failed", word);
    assert.doesNotMatch(view.text, /`|cotal update|confirm whether|may have changed|next check|Desktop update failed/i, word);
    assert.equal(resolve(state!), undefined, `${word} offers no administrator install`);
    assert.equal(linuxNeedsCheckAgain(state, "on", false), false, `${word}: the button stays Check now`);
  }
  assert.equal(new Set(rows.map(([word]) => resultFailureSentence(word))).size, 3, "each refusal has its own sentence");
  assert.equal(parse({ phase: "failed", reason: "refused", policy: "on" }, "linux"), undefined, "a refusal without its code is not a view");
});

test("Linux failed unsupported is the proven pre-start sentence with no retry suffix", () => {
  const view = renderLinux({ phase: "failed", reason: "unsupported" });
  assert.equal(view.text, resultFailureSentence("unsupported"));
  assert.equal(view.state, "failed");
  assert.doesNotMatch(view.text, /retry|next check|Desktop update failed|Restart to update|Download update/i);
});

test("Linux failed interrupted is the unconfirmed-install reading with no retry suffix", () => {
  const view = renderLinux({ phase: "failed", reason: "interrupted" });
  assert.equal(view.text, resultSentence("unconfirmed"));
  assert.equal(view.state, "failed");
  assert.doesNotMatch(view.text, /retry|next check|Desktop update failed|Restart to update|Download update/i);
});

test("Linux failed locked never shows a locked or busy reason and is unconfirmed unless proven pre-start", () => {
  const view = renderLinux({ phase: "failed", reason: "locked" });
  assert.equal(view.text, resultSentence("unconfirmed"));
  assert.equal(view.state, "failed");
  assert.doesNotMatch(view.text, /locked|busy|retry|next check|Desktop update failed/i);
});

test("Linux setup-incomplete reads as the updater not set up, with no inferred incomplete installation", () => {
  const view = renderLinux({ phase: "setup-incomplete" });
  assert.equal(view.text, resultSentence("setup-incomplete"));
  assert.equal(view.state, "setup-incomplete");
  assert.doesNotMatch(view.text, /incomplete|Repair|installer|Download update|retry/i);
});

test("Linux setup-unreadable reads as the check error, distinct from the update view's reason", () => {
  const view = renderLinux({ phase: "setup-unreadable" });
  assert.equal(view.text, resultSentence("setup-unreadable"));
  assert.equal(view.state, "setup-unreadable");
  assert.doesNotMatch(view.text, /undefined|install|Repair|retry/i);
});

test("Linux current always reads up to date, with the automatic preference in its own control", () => {
  const expected = resultSentence("current");
  for (const automatic of [true, false, "unreadable", undefined] as const) {
    const view = renderLinux({ phase: "current" }, automatic);
    assert.equal(view.text, expected, String(automatic));
    assert.equal(view.state, "current", String(automatic));
    assert.doesNotMatch(view.text, /Automatic updates are off|Could not read|Download update/i);
  }
});

test("Linux idle reads updates have not been checked yet", () => {
  const expected = resultSentence("idle");
  for (const automatic of [true, false, "unreadable", undefined] as const) {
    const view = renderLinux({ phase: "idle" }, automatic);
    assert.equal(view.text, expected, String(automatic));
    assert.equal(view.state, "idle", String(automatic));
    assert.doesNotMatch(view.text, /Download update|Restart to update|Automatic updates are off|Could not read/i);
  }
});

const OFF_PRECLICK = "Updating now requires administrator approval. Automatic updates will stay off.";

test("Linux available shows one sentence under on/unknown and adds the Off pre-click line only under known off", () => {
  const expected = resultSentence("available").replace("{version}", "0.161.0");
  for (const [label, state, automatic] of [
    ["policy on", { phase: "available", version: "0.161.0", policy: "on" }, true],
    ["policy unknown", { phase: "available", version: "0.161.0", policy: "unknown" }, "unreadable"],
    ["omitted policy with auto true", { phase: "available", version: "0.161.0" }, true],
    ["omitted policy with unreadable", { phase: "available", version: "0.161.0" }, "unreadable"],
    ["omitted policy with undefined", { phase: "available", version: "0.161.0" }, undefined],
  ] as const) {
    const view = renderLinux(state, automatic);
    assert.equal(view.text, expected, label);
    assert.equal(view.state, "available", label);
    assert.doesNotMatch(view.text, /Download update|Restart to update|close the window|Automatic updates are off|Could not read|installer|administrator approval/i, label);
  }
  const offExpected = `${expected} ${OFF_PRECLICK}`;
  for (const [label, state, automatic] of [
    ["policy off with auto false", { phase: "available", version: "0.161.0", policy: "off" }, false],
    ["policy off overrides undefined automatic", { phase: "available", version: "0.161.0", policy: "off" }, undefined],
  ] as const) {
    const view = renderLinux(state, automatic);
    assert.equal(view.text, offExpected, label);
    assert.equal(view.state, "available", label);
    assert.doesNotMatch(view.text, /Download update|Restart to update|close the window|Automatic updates are off|Could not read|installer/i, label);
  }
});

test("Linux installing says installing with no restart or relaunch wording", () => {
  const expected = resultSentence("installing").replace("{version}", "0.161.0");
  const view = renderLinux({ phase: "installing", version: "0.161.0" });
  assert.equal(view.text, expected);
  assert.equal(view.state, "installing");
  assert.doesNotMatch(view.text, /restart|relaunch|Download update|close the window/i);
});

test("Linux ready says the version is installed on disk, with no restart or relaunch wording", () => {
  const expected = resultSentence("ready").replace("{version}", "0.161.0");
  const view = renderLinux({ phase: "ready", version: "0.161.0" });
  assert.equal(view.text, expected);
  assert.equal(view.state, "ready");
  assert.doesNotMatch(view.text, /Restart to update|downloaded and verified|restarting|close the window|\bUpdated\b/i);
});

test("Linux failed unreadable-result reads as the check error, distinct from setup-unreadable", () => {
  const expected = resultFailureSentence("unreadable-result");
  const view = renderLinux({ phase: "failed", reason: "unreadable-result" });
  assert.equal(view.text, expected);
  assert.equal(view.state, "failed");
  assert.doesNotMatch(view.text, /undefined|retry|next check|Download update|Restart to update|Install again|confirm whether/i);
  assert.notEqual(view.state, renderLinux({ phase: "setup-unreadable" }).state);
});

test("Linux boundary accepts the closed result contract, policy word, and each required version", async () => {
  const parse = await linuxBoundary();
  for (const reason of resultWords.unsupportedReasons) {
    const view = { phase: "unsupported", reason };
    assert.deepEqual(parse(view, "linux"), view, reason);
  }
  for (const reason of resultWords.failureReasons) {
    const view = { phase: "failed", reason };
    assert.deepEqual(parse(view, "linux"), view, reason);
  }
  for (const phase of ["unconfigured", "idle", "current", "setup-incomplete", "setup-unreadable"]) {
    const view = { phase };
    assert.deepEqual(parse(view, "linux"), view, phase);
  }
  for (const phase of ["available", "installing", "ready"]) {
    const view = { phase, version: "0.207.0" };
    assert.deepEqual(parse(view, "linux"), view, phase);
  }
  for (const policy of resultWords.installMode.map(row => row.policy)) {
    const view = { phase: "available", version: "0.207.0", policy };
    assert.deepEqual(parse(view, "linux"), view, `policy ${policy}`);
  }
  const shaped = { phase: "failed", reason: "network", checkedAt: 5, downloaded: 0, total: 1, moveRequired: false, policy: "off" };
  assert.deepEqual(parse(shaped, "linux"), shaped);
  assert.deepEqual(parse({ phase: "unconfigured", reason: "This Linux build cannot update itself." }, "linux"), { phase: "unconfigured", reason: "This Linux build cannot update itself." });
});

// The worker's pause answer controls the pause sentence and administrator action independently of the run phase.
const PAUSED = resultWords.pausedSentences.on!;
async function resolveAction(): Promise<(state: AppUpdate) => { label: string; mode: string } | undefined> {
  const module = await appUpdateModule();
  assert.equal(typeof module.linuxResolveAction, "function", "app-update exports linuxResolveAction(state)");
  return module.linuxResolveAction as (state: AppUpdate) => { label: string; mode: string } | undefined;
}
test("Linux says automatic updates are paused, and offers Install as administrator, only when the result is unresolved", async () => {
  const parse = await linuxBoundary();
  const pending = parse({ phase: "unconfirmed", installPause: "paused", policy: "on" }, "linux");
  assert.ok(pending, "the boundary accepts the worker pause answer");
  assert.deepEqual(renderLinux(pending), { text: PAUSED, state: "unconfirmed" });
  assert.deepEqual((await resolveAction())(pending!), { label: "Install as administrator", mode: "admin-install" });
});

test("Linux says updates are paused, with the same administrator install, when automatic updates are off or can't be read", async () => {
  const parse = await linuxBoundary();
  const resolve = await resolveAction();
  for (const policy of ["off", "unknown"]) {
    const pending = parse({ phase: "unconfirmed", installPause: "paused", policy }, "linux");
    assert.ok(pending, policy);
    const view = renderLinux(pending);
    assert.deepEqual(view, { text: resultWords.pausedSentences[policy], state: "unconfirmed" }, policy);
    assert.match(view.text, /^Updates are paused because .*An administrator can install the update to continue\.$/, policy);
    assert.deepEqual(resolve(pending!), { label: "Install as administrator", mode: "admin-install" }, policy);
    // Control: the same setting without the pause.
    assert.equal(renderLinux(parse({ phase: "unconfirmed", policy }, "linux")).text, resultSentence("unconfirmed"), `${policy}: not paused`);
  }
});

test("control: an unconfirmed result that is not unresolved offers no administrator install and is not paused", async () => {
  const parse = await linuxBoundary();
  const resolve = await resolveAction();
  const plain = parse({ phase: "unconfirmed", policy: "on" }, "linux");
  assert.ok(plain);
  assert.equal(resolve(plain!), undefined);
  assert.notEqual(renderLinux(plain).text, PAUSED);
  assert.equal(parse({ phase: "unconfirmed", installPause: "yes", policy: "on" }, "linux"), undefined, "pause answer is a closed word or absent");
  for (const phase of ["available", "current", "idle", "failed", "installing", "ready"] as const)
    assert.equal(resolve({ phase, version: "0.207.0", reason: "network" } as AppUpdate), undefined, phase);
});

test("Linux offers Install as administrator when the app cannot read the updater's record", async () => {
  const parse = await linuxBoundary();
  const resolve = await resolveAction();
  const unreadable = parse({ phase: "failed", reason: "unreadable-result", policy: "on" }, "linux");
  assert.ok(unreadable, "the boundary accepts failed with unreadable-result");
  assert.deepEqual(resolve(unreadable!), { label: "Install as administrator", mode: "admin-install" });
  // Control: other failures offer none. The boundary refuses a Linux failure with no reason, so that one is given directly.
  for (const reason of ["interrupted", "locked"]) {
    const failed = parse({ phase: "failed", reason, policy: "on" }, "linux");
    assert.ok(failed, `the boundary accepts failed ${reason}`);
    assert.equal(resolve(failed!), undefined, `failed ${reason} offers none`);
  }
  assert.equal(parse({ phase: "failed", policy: "on" }, "linux"), undefined, "a Linux failure carries its reason");
  assert.equal(resolve({ phase: "failed" } as AppUpdate), undefined, "failed with no reason offers none");
});

test("a Linux view the app refused is its own failure: same words, Check again, and no administrator install", async () => {
  const parse = await linuxBoundary();
  const resolve = await resolveAction();
  const rejected = { phase: "failed", reason: "rejected-view" } as AppUpdate;
  assert.equal(resolve(rejected), undefined, "a refused view says nothing about the updater's record");
  assert.equal(linuxNeedsCheckAgain(rejected, "on", false), true);
  assert.deepEqual(renderLinux(rejected), renderLinux({ phase: "failed", reason: "unreadable-result" }), "the words are the unreadable result's");
  assert.equal(parse({ phase: "failed", reason: "rejected-view", policy: "on" }, "linux"), undefined, "native can never send it");
  // Control: the native unreadable result still offers the administrator install.
  const native = parse({ phase: "failed", reason: "unreadable-result", policy: "on" }, "linux");
  assert.ok(native);
  assert.deepEqual(resolve(native!), { label: "Install as administrator", mode: "admin-install" });
});

test("Linux boundary rejects malformed, unknown, bad-policy and raw-reason results before rendering", async () => {
  const parse = await linuxBoundary();
  const invalid: [string, unknown][] = [
    ["null", null],
    ["undefined", undefined],
    ["array", []],
    ["string", "failed"],
    ["number", 1],
    ["missing phase", {}],
    ["non-string phase", { phase: 7 }],
    ["empty phase", { phase: "" }],
    ["unexpected checking", { phase: "checking" }],
    ["unexpected downloading", { phase: "downloading", version: "0.207.0", downloaded: 1, total: 2 }],
    ["unexpected download-failed", { phase: "download-failed", version: "0.207.0", reason: "The download was interrupted." }],
    ["unexpected preparing", { phase: "preparing", version: "0.207.0" }],
    ["unexpected paused", { phase: "paused", version: "0.207.0" }],
    ["available without version", { phase: "available" }],
    ["available non-string version", { phase: "available", version: 207 }],
    ["available empty version", { phase: "available", version: "" }],
    ["available null version", { phase: "available", version: null }],
    ["installing null version", { phase: "installing", version: null }],
    ["installing non-string version", { phase: "installing", version: { v: 1 } }],
    ["installing empty version", { phase: "installing", version: "" }],
    ["ready without version", { phase: "ready" }],
    ["ready non-string version", { phase: "ready", version: ["0.207.0"] }],
    ["ready empty version", { phase: "ready", version: "" }],
    ["unsupported without reason", { phase: "unsupported" }],
    ["unsupported raw sentence", { phase: "unsupported", reason: "Automatic updates aren't available on this Linux system." }],
    ["unsupported unknown word", { phase: "unsupported", reason: "offline" }],
    ["unsupported non-string reason", { phase: "unsupported", reason: 7 }],
    ["failed without reason", { phase: "failed" }],
    ["failed raw sentence", { phase: "failed", reason: "The update signature could not be verified. No update was installed." }],
    ["failed unknown word", { phase: "failed", reason: "offline" }],
    ["failed non-string reason", { phase: "failed", reason: 7 }],
    ["checkedAt wrong type", { phase: "current", checkedAt: "now" }],
    ["checkedAt not finite", { phase: "current", checkedAt: Number.POSITIVE_INFINITY }],
    ["downloaded wrong type", { phase: "failed", reason: "network", downloaded: "1" }],
    ["total negative", { phase: "failed", reason: "network", total: -1 }],
    ["moveRequired wrong type", { phase: "available", version: "0.207.0", moveRequired: "yes" }],
    ["version wrong type on current", { phase: "current", version: 207 }],
    ["reason wrong type on idle", { phase: "idle", reason: 7 }],
    ["policy unknown word", { phase: "available", version: "0.207.0", policy: "auto" }],
    ["policy boolean", { phase: "available", version: "0.207.0", policy: true }],
    ["policy empty string", { phase: "current", policy: "" }],
  ];
  for (const [label, value] of invalid) assert.equal(parse(value, "linux"), undefined, label);
});

test("macOS and Windows keep their own native shape while Linux rejects English reason strings", async () => {
  const parse = await linuxBoundary();
  const views: AppUpdate[] = [
    { phase: "unconfigured" },
    { phase: "idle" },
    { phase: "checking" },
    { phase: "current" },
    { phase: "available", version: "0.161.0" },
    { phase: "downloading", version: "0.161.0", downloaded: 25, total: 100 },
    { phase: "download-failed", version: "0.161.0", reason: "The download was interrupted." },
    { phase: "ready", version: "0.161.0" },
    { phase: "preparing" },
    { phase: "failed", version: "0.161.0", reason: "Signature verification failed" },
    { phase: "failed", version: "0.161.0", reason: "error sending request for url (http://127.0.0.1/latest.json)", reasonCode: "status-timeout" },
    { phase: "installing", version: "0.161.0" },
  ];
  for (const platform of ["darwin", "win32"]) for (const view of views) {
    assert.deepEqual(parse(view, platform), view, `${platform} ${view.phase}`);
  }
  for (const view of views.filter(view => view.phase === "failed" || view.phase === "download-failed")) {
    assert.equal(parse(view, "linux"), undefined, `Linux rejects ${view.phase} English reason`);
  }
  assert.equal(summaryWithPlatform({ phase: "current" }, true, "linux"), resultSentence("current"));
});

test("Linux closed request words map by initiating action with no raw word or English matching", async () => {
  const mapRequest = await linuxRequestMapper();
  assert.ok(resultWords.requestWords.includes("request-unconfirmed"));
  assert.ok(resultWords.requestWords.includes("unsupported:unpackaged"));
  for (const reason of resultWords.unsupportedReasons) {
    const word = `unsupported:${reason}`;
    assert.ok(resultWords.requestWords.includes(word), `${word} is in requestWords`);
    for (const action of ["install", "switch", "check"] as const) {
      const text = mapRequest(word, action);
      assert.equal(text, unsupportedSentence(reason), `${word} (${action})`);
      assert.equal(text.includes(word), false);
    }
  }
  for (const action of ["install", "switch", "check"] as const) {
    const text = mapRequest("unsupported:unpackaged", action);
    assert.equal(text.includes("unsupported:unpackaged"), false);
    assert.match(text, /cannot update itself/i);
  }
  assert.equal(mapRequest("request-unconfirmed", "install"), "Cotal couldn’t confirm whether the update started.");
  assert.notEqual(mapRequest("request-unconfirmed", "install"), resultSentence("unconfirmed"), "unknown start stays distinct from unknown finish");
  assert.equal(mapRequest("request-unconfirmed", "switch"), "Cotal couldn’t confirm whether automatic updates are on.");
  assert.equal(mapRequest("request-unconfirmed", "check"), "Cotal couldn’t check for updates.");
  assert.ok(resultWords.requestWords.includes("request-refused"));
  assert.equal(mapRequest("request-refused", "install"), "The update didn’t start. If the system asks for a password, it needs an administrator’s.");
  assert.equal(mapRequest("request-refused", "switch"), "This change to automatic updates didn’t start. If the system asks for a password, it needs an administrator’s.");
  for (const action of ["install", "switch"] as const) assert.doesNotMatch(mapRequest("request-refused", action), /because|approve|chang(ed|ing)/, "a start beside another run ends the same way, so neither a cause nor what changed is named");
  assert.equal(mapRequest("request-refused", "check"), "Cotal couldn’t check for updates.");
  for (const unmapped of ["denied", "Permission denied", "Authentication failed", "", null, undefined, new Error("polkit denied")]) {
    const installText = mapRequest(unmapped, "install");
    assert.equal(installText, "Cotal couldn’t confirm whether the update started.", String(unmapped));
    assert.doesNotMatch(installText, /Administrator approval is required|Permission denied|Authentication failed|polkit/i);
    assert.equal(mapRequest(unmapped, "switch"), "Cotal couldn’t confirm whether automatic updates are on.", String(unmapped));
    assert.equal(mapRequest(unmapped, "check"), "Cotal couldn’t check for updates.", String(unmapped));
  }
});

test("Linux update-policy parser accepts policy and schedule words without auto and keeps schedule apart from switch position", async () => {
  const parsePolicy = await linuxPolicyParser();
  const policies = ["on", "off", "unknown"] as const;
  const schedules = ["scheduled", "not-scheduled", "unread"] as const;
  for (const policy of policies) for (const schedule of schedules) {
    const parsed = parsePolicy({ v: 1, policy, schedule, notify: true });
    assert.deepEqual(parsed, { policy, schedule, notify: true }, `${policy} / ${schedule}`);
  }
  assert.equal(parsePolicy({ v: 1, policy: "on", schedule: "not-scheduled", notify: true })?.policy, "on");
  assert.equal(parsePolicy({ v: 1, policy: "off", schedule: "scheduled", notify: true })?.policy, "off");
  assert.equal(parsePolicy({ v: 1, policy: "unknown", schedule: "scheduled", notify: true })?.policy, "unknown");
  for (const invalid of [null, undefined, {}, { v: 1, auto: true, notify: true }, { v: 1, policy: "enabled", schedule: "scheduled" }, { v: 1, policy: true, schedule: "scheduled" }, { v: 1, policy: "on", schedule: "active" }]) {
    assert.equal(parsePolicy(invalid), undefined, JSON.stringify(invalid) ?? String(invalid));
  }
});

test("Linux Off pre-click sentence appears only on available with policy off and never on unknown or other phases", () => {
  const offAvailable = renderLinux({ phase: "available", version: "0.161.0", policy: "off" }, false);
  assert.equal(offAvailable.text, `${resultSentence("available").replace("{version}", "0.161.0")} ${OFF_PRECLICK}`);
  for (const [label, state, automatic] of [
    ["available with policy on", { phase: "available", version: "0.161.0", policy: "on" }, true],
    ["available with policy unknown even if automatic false", { phase: "available", version: "0.161.0", policy: "unknown" }, false],
    ["current with policy off", { phase: "current", policy: "off" }, false],
    ["idle with policy off", { phase: "idle", policy: "off" }, false],
    ["installing with policy off", { phase: "installing", version: "0.161.0", policy: "off" }, false],
    ["ready with policy off", { phase: "ready", version: "0.161.0", policy: "off" }, false],
    ["failed network with policy off", { phase: "failed", reason: "network", policy: "off" }, false],
    ["unsupported with policy off", { phase: "unsupported", reason: "no-polkit", policy: "off" }, false],
    ["setup-incomplete with policy off", { phase: "setup-incomplete", policy: "off" }, false],
    ["setup-unreadable with policy off", { phase: "setup-unreadable", policy: "off" }, false],
  ] as const) {
    assert.doesNotMatch(renderLinux(state, automatic).text, /Updating now requires administrator approval|Automatic updates will stay off/, label);
  }
});

test("Linux applied receipt installed on disk while older window runs is history, not an unconfirmed-installer failure", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.156.0", target: "0.160.0", phase: "installed", reopen: false, reason: "" };
  const olderService = { state: "ready", version: "0.156.0", agents: [], managers: [] };
  const linuxSummary = appliedSummaryWithPlatform(receipt, "0.156.0", olderService, false, true, "linux");
  assert.equal(linuxSummary, resultSentence("ready").replace("{version}", "0.160.0"));
  assert.doesNotMatch(linuxSummary ?? "", /has not been confirmed|Download the installer|couldn't|failed/i);
  for (const platform of ["darwin", "win32", undefined] as const) {
    const other = appliedSummaryWithPlatform(receipt, "0.156.0", olderService, false, true, platform);
    assert.equal(other, "Cotal 0.160.0 has not been confirmed. Download the installer to finish updating.", String(platform));
  }
});

test("on macOS and Windows the row says what the update is doing and what the person can choose", () => {
  for (const [state, automatic, expected] of [
    [{ phase: "available", version: "0.161.0" }, true, "Version 0.161.0 is available. Download update, or close the window to update automatically."],
    [{ phase: "available", version: "0.161.0" }, false, "Version 0.161.0 is available. Automatic updates are off. Choose Download update."],
    [{ phase: "downloading", version: "0.161.0", downloaded: 25, total: 100 }, true, "Downloading Cotal 0.161.0 (25%)…"],
    [{ phase: "ready", version: "0.161.0" }, false, "Cotal 0.161.0 is downloaded and verified. Choose Restart to update."],
    [{ phase: "download-failed", version: "0.161.0", reason: "The download was interrupted." }, true, "The download was interrupted."],
    [{ phase: "preparing" }, true, "The newest release is still being prepared."],
    [{ phase: "installing", version: "0.161.0" }, true, "Installing Cotal 0.161.0 and restarting…"],
    [{ phase: "current", checkedAt: 1 }, false, "Automatic updates are off. You are up to date."],
    [{ phase: "failed", version: "0.161.0", reason: "Signature verification failed" }, true, "Desktop update failed: Signature verification failed. It will retry at the next check."],
    [{ phase: "available", version: "0.161.0", moveRequired: true }, true, "Version 0.161.0 is available. This copy is running from a disk image or a temporary App Translocation folder. Move it to Applications to update it."],
  ] as const) assert.equal(appUpdateSummary(state as AppUpdate, automatic), expected);
});
