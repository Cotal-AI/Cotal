import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { appUpdateNotice, renderAppUpdate, appliedUpdateSummary, type AppUpdate, type AppUpdateReceipt } from "../src/app-update";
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
  assert.match(appliedUpdateSummary(receipt, "0.164.9", { ...ready, version: "0.164.8", generation: { waiting: "1 seat(s) in team" } })!, /activation: 1 seat\(s\) in team/);
  const workflow = "The new Cotal version is waiting for workflow run run-11111111111111111111111111111111 in space team to finish, which can take days if the run is paused.";
  assert.equal(appliedUpdateSummary(receipt, "0.164.9", { ...ready, version: "0.164.8", generation: { waiting: workflow } }), workflow);
  assert.match(appliedUpdateSummary(receipt, "0.164.9", { ...ready, agents: [{ state: "unreadable", space: "team" }] })!, /readable agent inventory/);
  assert.match(appliedUpdateSummary(receipt, "0.164.9", { ...ready, managers: [{ state: "starting" }] })!, /agent applications to be ready/);
  assert.match(appliedUpdateSummary({ ...receipt, phase: "failed", reason: "Permission denied" }, "0.164.8", ready)!, /Permission denied/);
});

test("a release the running service still holds is described with versions only, never the service's wait text", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.191.0", target: "0.192.0", phase: "installed", reopen: true };
  const held = (waiting: string) => appliedUpdateSummary(receipt, "0.192.0", { state: "ready", version: "0.191.0", generation: { installed: "0.192.0", running: "0.191.0", waiting } })!;
  const plain = "Cotal 0.192.0 is installed. The background service is still running Cotal 0.191.0.";
  assert.equal(held("waiting for 1 seat(s) on u_joseph-rizk-c973"), plain, "the released seat wait");
  for (const waiting of ["verifying the installed entry", "entry verification did not confirm its version (exit 1)", "activation authority is unreadable; current generation remains loaded"]) assert.equal(held(waiting), plain, waiting);
  const workflow = "The new Cotal version is waiting for workflow run run-11111111111111111111111111111111 in space u_joseph-rizk-c973 to finish, which can take days if the run is paused, and you can use `cotal run show run-11111111111111111111111111111111 --space u_joseph-rizk-c973` to find an open checkpoint to answer with `cotal run answer`.";
  const waitingForWorkflow = held(workflow);
  assert.equal(waitingForWorkflow, `${plain} It waits for a workflow to finish first, which can take days if the workflow is paused.`);
  for (const text of [held("waiting for 1 seat(s) on u_joseph-rizk-c973"), waitingForWorkflow]) assert.doesNotMatch(text, /u_joseph|seat|activation|cotal run|run-1/);
});

test("a wait with no known running version says so in the app's own words", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.191.0", target: "0.192.0", phase: "installed", reopen: true };
  for (const version of [undefined, "not a version", "0.192.0"]) {
    assert.equal(appliedUpdateSummary(receipt, "0.192.0", { state: "ready", ...(version ? { version } : {}), generation: { installed: "0.192.0", running: "0.191.0", waiting: "waiting for 1 seat(s) on u_joseph-rizk-c973" } }), "Cotal 0.192.0 is installed. Waiting for the background service to use it.", `status version ${version}`);
  }
});

test("the running version is the one the status reports, not a conflicting generation field", () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.191.0", target: "0.192.0", phase: "installed", reopen: true };
  assert.equal(appliedUpdateSummary(receipt, "0.192.0", { state: "ready", version: "0.191.0", generation: { installed: "0.192.0", running: "0.190.0", waiting: "verifying the installed entry" } }), "Cotal 0.192.0 is installed. The background service is still running Cotal 0.191.0.");
});
