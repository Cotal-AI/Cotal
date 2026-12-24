import { test } from "node:test";
import assert from "node:assert/strict";
import { approvedAlready, consentCopy, consents, readPlan, readResult, resultScreen, type RepairPlanView, type RepairStepView } from "../src/repair.ts";

/** The screen after Repair: one line for what was fixed, then one row per step and space that still
 *  needs the person, each with its one button. Done steps and steps that needed no change aren't listed. */
const stale = (space: string): RepairStepView => ({ step: "stale-registration", outcome: "fix", consent: "remove-old-registration", space, found: `An old copy of this computer's agent host is still registered in ${space}.`, change: "Remove the old registration and start the agent host again." });
const ok = (step: string): RepairStepView => ({ step, outcome: "ok", found: `${step} is fine.` });

test("Repair does not reuse an approval between keeping agents, stopping them, and recovering a move", () => {
  const step = { step: "service-owner", outcome: "fix", found: "Another install runs the service.", consent: "takeover", agents: [] };
  const plan = (row: typeof step & { keepsAgents?: true; resumesMove?: true }, digit: string) => readPlan({ digest: digit.repeat(64), steps: [row] }, "linux");
  const stop = plan(step, "a"), keep = plan({ ...step, keepsAgents: true }, "b");
  const recovery = plan({ ...step, keepsAgents: true, resumesMove: true }, "c");
  assert.equal(consentCopy(keep), "Use this app for the background service. Running agents keep running.");
  assert.equal(approvedAlready(stop, keep), false);
  assert.equal(approvedAlready(keep, stop), false);
  assert.equal(approvedAlready(recovery, keep), false);
  assert.equal(approvedAlready({ ...keep, digest: "d".repeat(64) }, keep), false);
});

test("Repair asks again when the cleanup access change differs, and keeps an unchanged approval", () => {
  const access = { path: "daemon", kind: "folder", from: "0000", to: "0500" };
  const step = { step: "sign-out-cleanup", outcome: "fix", found: "An item needs access.", consent: "fix-file-access", access };
  const plan = (row = step, digest = "a") => readPlan({ digest: digest.repeat(64), steps: [row] }, "linux");
  const shown = plan();
  assert.deepEqual(consents(shown), ["fix-file-access"]);
  assert.equal(approvedAlready(plan(), shown), true);
  assert.equal(approvedAlready(plan(step, "b"), shown), false, "another file or sign-out that looks the same");
  for (const [field, value] of [["path", "state"], ["kind", "file"], ["from", "0100"], ["to", "0700"]]) {
    assert.equal(approvedAlready(plan({ ...step, access: { ...access, [field!]: value } }), shown), false, field);
  }
  assert.throws(() => plan({ ...step, access: { ...access, path: "/etc/private" } }), /unsupported file access step/);
  assert.throws(() => plan({ ...step, consent: "takeover" }), /unsupported file access step/);
});

test("a reported result: the fixed step is the line, the step left in demo is one row with Repair again", () => {
  const running: RepairStepView = { step: "service-running", outcome: "fix", found: "The background service runs a different version than this app.", change: "Restart the background service with this version." };
  const screen = resultScreen({ repaired: false, remaining: [stale("demo")], steps: [ok("service-owner"), { ...running, changed: "The background service was restarted with this version." }, ok("connectors"), { ...stale("demo"), changed: "An older copy of this computer's agent host still answers in demo, so Repair left it alone." }] });
  assert.equal(screen.line, "The background service was restarted with this version.");
  assert.deepEqual(screen.rows.map(row => [row.text, row.action]), [["An old copy of this computer's agent host is still registered in demo.", "repair"]]);
});

test("one row per step and space: the same space twice is one row, two spaces are two rows", () => {
  const screen = resultScreen({ repaired: false, remaining: [stale("demo"), stale("demo"), stale("team")], steps: [] });
  assert.deepEqual(screen.rows.map(row => row.text), ["An old copy of this computer's agent host is still registered in demo.", "An old copy of this computer's agent host is still registered in team."]);
  assert.equal(screen.line, "2 steps still need you.", "nothing was fixed, so the line counts what is left");
});

test("a step the new check no longer finds is fixed; one it still finds is left, not fixed", () => {
  const screen = resultScreen({ repaired: false, remaining: [stale("team")], steps: [{ ...stale("demo"), changed: "The old registration in demo was removed and the agent host started again." }, { ...stale("team"), changed: "The space did not confirm removing the old registration in team, so Repair left it as it was." }] });
  assert.equal(screen.line, "The old registration in demo was removed and the agent host started again.");
  assert.deepEqual(screen.rows.map(row => row.text), ["An old copy of this computer's agent host is still registered in team."]);
});

test("each left step gets the button that fixes it: Sign in, Check for updates, Download installer", () => {
  const screen = resultScreen({ repaired: false, steps: [], remaining: [
    { step: "account", outcome: "needs-you", space: "https://cotal.cloud", found: "Sign in to Cotal Cloud again to keep using this computer from your spaces." },
    { step: "service-owner", outcome: "cannot", action: "update", found: "A newer copy of Cotal runs the background service. Update this app, then repair again." },
    ok("connectors"), { step: "spaces", outcome: "unchecked", found: "Not checked yet: an earlier step must be fixed first." },
  ] });
  assert.deepEqual(screen.rows.map(row => row.action), ["sign-in", "update"], "steps that are fine or not checked aren't listed");
});

test("a repaired computer lists nothing; Nothing needed is not reported as a fix", () => {
  assert.deepEqual(resultScreen({ repaired: true, remaining: [], steps: [{ step: "spaces", outcome: "fix", spaces: ["team"], found: "1 space has stopped on this computer.", changed: "team was started again." }] }), { line: "team was started again.", rows: [] });
  assert.deepEqual(resultScreen({ repaired: true, steps: [{ step: "spaces", outcome: "fix", found: "x", changed: "Nothing needed to start." }] }), { line: "Nothing needed to change.", rows: [] });
});

test("spaces the background service is still starting are said, never Nothing needed to change", () => {
  // The service's answer after a run whose new check found a space still starting (`waiting`).
  const restarted = { step: "service-running", outcome: "fix", found: "x", changed: "The background service was restarted with this version." };
  assert.deepEqual(resultScreen(readResult({ repaired: true, remaining: [], steps: [], waiting: true })), { line: "Some spaces on this computer are still starting.", rows: [] });
  assert.deepEqual(resultScreen(readResult({ repaired: true, remaining: [], steps: [restarted], waiting: true })), { line: "The background service was restarted with this version. Some spaces on this computer are still starting.", rows: [] });
  assert.equal(resultScreen(readResult({ repaired: false, remaining: [stale("demo")], steps: [], waiting: true })).line, "1 step still needs you. Some spaces on this computer are still starting.");
  assert.deepEqual(resultScreen(readResult({ repaired: true, remaining: [], steps: [] })), { line: "Nothing needed to change.", rows: [] }, "with every space answering the line is unchanged");
  assert.equal(readResult({ repaired: true, steps: [], waiting: "yes" }).waiting, undefined, "only a true waiting counts");
});

test("a failed step is the one row; what it fixed first leads the line", () => {
  const screen = resultScreen({ repaired: false, steps: [{ step: "connectors", outcome: "fix", found: "x", changed: "The agent app connectors were set up again." }, { step: "spaces", outcome: "fix", found: "y", failed: "Repair could not finish this step. Details shows what the background service said." }] });
  assert.equal(screen.line, "The agent app connectors were set up again. Then Repair stopped at a step it couldn't finish.");
  assert.deepEqual(screen.rows.map(row => [row.outcome, row.action]), [["failed", undefined]]);
});

test("a run that couldn't check again says so", () => {
  assert.equal(resultScreen({ repaired: false, steps: [{ step: "connectors", outcome: "fix", found: "x", changed: "The agent app connectors were set up again." }] }).line, "The agent app connectors were set up again. Repair couldn't check this computer again.");
});

test("a failed removal uses only fixed copy for an unknown reason and still shows other work", () => {
  const removal = { ...stale("team"), disconnected: true as const };
  const screen = resultScreen({ repaired: false, remaining: [removal, stale("other")], steps: [
    { ...removal, failed: "raw failure text", failureReason: "unrecognized", detail: "/private/store.id" },
  ] });
  assert.equal(screen.line, "Repair stopped at a step it couldn't finish.");
  assert.deepEqual(screen.rows.map(row => [row.text, row.action]), [
    ["An old copy of this computer's agent host is still registered in team. Repair could not remove the old registration.", undefined],
    ["An old copy of this computer's agent host is still registered in other.", "repair"],
  ]);
});

test("an unfinished disconnect offers the action to finish removal", () => {
  const step = { ...stale("team"), disconnected: true as const };
  const screen = resultScreen({ repaired: false, steps: [{ ...step, failed: "untrusted", failureReason: "unfinished" }] });
  assert.equal(screen.rows[0]?.action, "finish-removal");
  assert.equal(screen.rows[0]?.text, "Cotal removed the old registration in team, but couldn't finish disconnecting the space.");
});

test("with no new check, a step the run left alone is never in the fixed line and stays a row", () => {
  const screen = resultScreen({ repaired: false, steps: [
    { step: "connectors", outcome: "fix", found: "x", changed: "The agent app connectors were set up again." },
    { ...stale("demo"), changed: "An older copy of this computer's agent host still answers in demo, so Repair left it alone." },
    { ...stale("team"), changed: "The space did not confirm removing the old registration in team, so Repair left it as it was." },
  ] });
  assert.equal(screen.line, "The agent app connectors were set up again. Repair couldn't check this computer again.");
  assert.deepEqual(screen.rows.map(row => [row.text, row.action]), [["An old copy of this computer's agent host is still registered in demo.", "repair"], ["An old copy of this computer's agent host is still registered in team.", "repair"]]);
});

test("Repair again runs at once only on a plan approved exactly as it stands", () => {
  const plan = (digest: string, ...steps: RepairStepView[]): RepairPlanView => ({ digest, steps: [ok("service-owner"), ...steps] });
  const approved = plan("a", stale("demo"));
  assert.equal(approvedAlready(plan("b", stale("demo")), approved), true, "the same change in the same space");
  assert.equal(approvedAlready(plan("b", stale("demo"), stale("research")), approved), false, "a space that wasn't approved");
  assert.equal(approvedAlready(plan("b", stale("research")), approved), false, "the same kind of change in another space");
  assert.equal(approvedAlready(plan("b", { ...stale("demo"), disconnected: true }), approved), false, "a different outcome for the space");
  const move = (agents: RepairStepView["agents"]): RepairStepView => ({ step: "service-owner", outcome: "fix", consent: "takeover", owner: { kind: "cli" }, agents, found: "x" });
  const reviewer = { space: "team", name: "reviewer", application: "Claude Code" };
  assert.equal(approvedAlready({ digest: "b", steps: [move([reviewer])] }, { digest: "a", steps: [move([reviewer])] }), true, "the same agents stop");
  assert.equal(approvedAlready({ digest: "b", steps: [move([reviewer, { ...reviewer, name: "writer" }])] }, { digest: "a", steps: [move([reviewer])] }), false, "an agent the person never saw");
  assert.equal(approvedAlready(plan("b"), approved), false, "a plan with nothing to fix isn't applied");
});
