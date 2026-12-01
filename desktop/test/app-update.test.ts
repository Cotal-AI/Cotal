import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { appUpdateNotice, renderAppUpdate, appliedUpdateSummary, releaseHeld, type AppUpdate, type AppUpdateReceipt } from "../src/app-update";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

for (const [state, automatic, expected] of [
  [{ phase: "unconfigured" }, true, "This build cannot update itself. Use the installer to update Cotal."],
  [{ phase: "idle" }, true, "Updates have not been checked yet."],
  [{ phase: "checking" }, true, "Checking for desktop updates…"],
  [{ phase: "current" }, true, "You are up to date."],
  [{ phase: "available", version: "0.165.0" }, false, "Version 0.165.0 is available. Automatic updates are off. Choose Restart to update."],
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
  assert.match(appliedUpdateSummary(receipt, "0.164.9", undefined)!, /Waiting for the background service/);
  assert.match(appliedUpdateSummary(receipt, "0.164.8", ready)!, /has not been confirmed/);
  const workflow = "The new Cotal version is waiting for workflow run run-11111111111111111111111111111111 in space team to finish, which can take days if the run is paused.";
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", { ...ready, version: "0.164.8", generation: { waiting: workflow } }), workflow);
  assert.match(appliedUpdateSummary(receipt, "0.164.9", { ...ready, agents: [{ state: "unreadable", space: "team" }] })!, /readable agent inventory/);
  assert.match(appliedUpdateSummary(receipt, "0.164.9", { ...ready, managers: [{ state: "starting" }] })!, /agent applications to be ready/);
  assert.match(appliedUpdateSummary({ ...receipt, phase: "failed", reason: "Permission denied" }, "0.164.8", ready)!, /Permission denied/);
});

test("a held release names the agents the service waits for in plain words, and never a space id", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "installed", reopen: true };
  const generation = { installed: "0.164.9", running: "0.164.8", waiting: "waiting for 3 seat(s) on team, sp_raw", heldByAgents: true };
  const agent = (name: string, state = "running") => ({ name, application: "codex", cwd: "/w", startedAt: "2026-12-01T12:00:00.000Z", state });
  const names: Record<string, string> = { team: "My team", sp_named: "Research" };
  const held = (agents: unknown) => appliedUpdateSummary(receipt, "0.164.9", { state: "ready", version: "0.164.8", generation, agents }, space => names[space])!;
  const lead = "Cotal 0.164.9 is installed. It takes effect when the background service restarts.";
  assert.equal(held([{ space: "team", state: "read", agents: [agent("a")] }]), `${lead} 1 agent is running in My team.`);
  assert.equal(held([{ space: "team", state: "read", agents: [agent("a"), agent("b", "exited")] }, { space: "sp_named", state: "read", agents: [agent("c")] }]),
    `${lead} 2 agents are running and 1 agent has finished in My team and Research.`, "a finished agent is not called running, and is still counted");
  assert.equal(held([{ space: "sp_raw", state: "read", agents: [agent("a")] }]), `${lead} 1 agent is running in one space.`);
  assert.equal(held([{ space: "team", state: "read", agents: [agent("a")] }, { space: "sp_raw", state: "read", agents: [agent("b")] }, { space: "sp_two", state: "read", agents: [agent("c")] }]),
    `${lead} 3 agents are running in My team and 2 other spaces.`);
  assert.equal(held([{ space: "team", state: "read", agents: [agent("a")] }, { space: "sp_raw", state: "unreadable" }]),
    `${lead} 1 agent is running in My team. The agents in one space could not be read.`, "a mixed inventory keeps the readable count");
  for (const empty of [[], undefined]) assert.equal(held(empty), lead, "no count is given when there is none to read");
  for (const text of [held([{ space: "sp_raw", state: "read", agents: [agent("a")] }]), held([{ space: "sp_raw", state: "unreadable" }])]) assert.doesNotMatch(text, /sp_raw|seat|activation/);
});

test("only the structured held field for this release offers the restart", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.164.8", target: "0.164.9", phase: "installed", reopen: true };
  const status = (generation: Record<string, unknown>, version = "0.164.8") => ({ state: "ready", version, generation: { installed: "0.164.9", running: "0.164.8", waiting: "x", ...generation } });
  assert.equal(releaseHeld(receipt, "0.164.9", status({ heldByAgents: true })), true);
  for (const [why, value] of [
    ["an older service without the field", status({})],
    ["a field that is not exactly true", status({ heldByAgents: "true" })],
    ["a hold for another installed release", status({ installed: "0.165.0", heldByAgents: true })],
    ["a running version the status does not report", status({ heldByAgents: true }, "0.164.7")],
    ["a service already at the target", status({ running: "0.164.9", heldByAgents: true }, "0.164.9")],
  ] as const) assert.equal(releaseHeld(receipt, "0.164.9", value), false, why);
  assert.equal(releaseHeld(receipt, "0.164.8", status({ heldByAgents: true })), false, "an unconfirmed app is not a held release");
  assert.equal(releaseHeld({ ...receipt, phase: "failed" }, "0.164.9", status({ heldByAgents: true })), false);
  for (const waiting of ["verifying the installed entry", "entry verification did not confirm its version (exit 1)", "activation authority is unreadable; current generation remains loaded"]) {
    const text = appliedUpdateSummary(receipt, "0.164.9", status({ waiting }));
    assert.equal(text, "Cotal 0.164.9 is installed. The background service is still running Cotal 0.164.8.", `old prose is never shown: ${waiting}`);
  }
});
