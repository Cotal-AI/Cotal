import assert from "node:assert/strict";
import { test } from "node:test";
import { applyRequest, consents, findings, planButton, planFailure, planQuestion, readPlan, readSteps, type PlanStep } from "../src/fixes-model.ts";
import { account, connected, host, refused, settle, started, working } from "./stage.ts";

const DIGEST = "a".repeat(64);
const step = (more: Partial<PlanStep> = {}): PlanStep => ({ step: "service-running", outcome: "fix", found: "The background service is stopped.", ...more });
const plan = (...steps: PlanStep[]) => ({ digest: DIGEST, steps });
const FILE = { path: "session", kind: "file", from: "0000", to: "0600" };

test("a check is trusted only when all of it has a known shape", () => {
  assert.deepEqual(readPlan(plan(step())).steps, [step()]);
  for (const value of [{}, { digest: "abc", steps: [] }, { digest: DIGEST }, plan(step({ outcome: "maybe" as never })), plan(null as never), plan(step({ found: 3 as never }))])
    assert.throws(() => readPlan(value as never), /unsupported check/);
});

test("a change to a file's access is shown only with a whole target, and never on Windows", () => {
  const files = step({ step: "sign-out-cleanup", consent: "fix-file-access", access: FILE as never });
  assert.throws(() => readSteps([files], "win32"), /unsupported file access step/);
  assert.throws(() => readSteps([{ ...files, access: { path: 3 } }], "linux"), /unsupported file access step/);
  assert.throws(() => readSteps([{ ...step(), access: FILE }], "linux"), /unsupported file access step/, "another step can't carry one along");
});

test("the one button names the change it makes", () => {
  const cases: [PlanStep[], string | undefined, string | undefined][] = [
    [[step({ consent: "takeover", owner: { kind: "cli" } })], "Use this app", "apply"],
    [[step({ consent: "takeover", resumesMove: true })], "Finish the move", "apply"],
    [[step({ consent: "start-stopped" })], "Start background service", "apply"],
    [[step({ step: "space", consent: "remove-old-registration" })], "Remove old registration", "apply"],
    [[step({ step: "space", consent: "remove-old-registration", finishDisconnect: true })], "Finish removing", "apply"],
    [[step({ step: "space", consent: "replace-service-registration" })], "Register again", "apply"],
    [[step()], "Restart background service", "apply"],
    [[step({ step: "space-reconnect" })], "Try again", "apply"],
    [[step({ step: "spaces" })], "Start spaces", "apply"],
    [[step({ step: "connectors" })], "Set up agent apps again", "apply"],
    [[step({ step: "sign-out-cleanup" })], "Finish signing out", "apply"],
    [[step({ step: "service-owner", found: "The background service isn't set up." })], "Set up background service", "apply"],
    [[step({ step: "service-owner", found: "Cotal's record of it is damaged." })], "Restore the service record", "apply"],
    [[step({ step: "account", outcome: "needs-you", found: "You are signed out." })], "Sign in", "sign-in"],
    [[step({ outcome: "cannot", action: "update", found: "This version can't." })], "Check for updates", "update"],
    [[step({ outcome: "cannot", action: "reinstall", found: "Files are missing." })], "Download installer", "reinstall"],
    [[step({ outcome: "cannot", action: "move", found: "This copy runs from a disk image." })], "Move to Applications", "move"],
    [[step({ outcome: "cannot", found: "Another program is in the way." })], undefined, undefined],
    [[step({ outcome: "ok", found: "It runs." })], undefined, undefined],
  ];
  for (const [steps, label, act] of cases) {
    const button = planButton(plan(...steps));
    assert.deepEqual([button?.label, button?.act], [label, act], label ?? steps[0]!.found);
    assert.doesNotMatch(button?.label ?? "", /repair/i);
  }
});

test("only what somebody has to act on is said, and once", () => {
  assert.deepEqual(findings([step(), step(), step({ outcome: "ok", found: "Fine." }), step({ outcome: "unchecked", found: "Not looked at." }), step({ outcome: "cannot", found: "No." })]), ["The background service is stopped.", "No."]);
});

test("moving the service to this app says which agents stop", () => {
  const takeover = (more: Partial<PlanStep>) => planQuestion(plan(step({ consent: "takeover", owner: { kind: "cli" }, ...more })));
  const writer = { space: "acme", name: "writer", application: "Claude Code" };
  assert.equal(takeover({ keepsAgents: true }), undefined, "nothing stops, so nothing is asked");
  assert.equal(takeover({ agents: [] })?.text, "The background service is now run by a command-line install of Cotal. This moves it to this app. Your spaces and sign-in stay as they are.");
  assert.deepEqual(takeover({ agents: [writer] })?.items, ["writer (Claude Code) in acme"]);
  assert.match(takeover({ agents: [writer] })!.text, /This agent stops and doesn't start again by itself:$/);
  assert.match(takeover({ agents: [writer, writer] })!.text, /These 2 agents stop/);
  assert.match(takeover({ agentsUnknown: true })!.text, /could not list the agents it runs, so any it runs stop/);
});

test("the request says yes to each kind of change once, and to nothing that wasn't shown", () => {
  const read = plan(step({ consent: "start-stopped" }), step({ consent: "start-stopped" }), step({ outcome: "ok", consent: "takeover" }));
  assert.deepEqual(consents(read), ["start-stopped"]);
  assert.deepEqual(applyRequest(read, "acme"), { op: "repair-apply", digest: DIGEST, consent: ["start-stopped"], space: "acme" });
});

test("a step that failed says why", () => {
  assert.equal(planFailure([step({ changed: "Started." })]), undefined);
  assert.equal(planFailure([step({ failed: "It did not start." })]), "It did not start.");
  assert.equal(planFailure([step({ failed: "Cotal couldn't finish this step.", detail: "the space refused it\nat x.js:3" })]), "Cotal couldn't finish this step. The space refused it.", "in the service's words where it has some");
  assert.equal(planFailure([step({ failed: "Cotal couldn't finish this step.", detail: "run `cotal daemon status`" })]), "Cotal couldn't finish this step.");
  assert.equal(planFailure([step({ failed: "x", failureReason: "still-running" })]), "The old agent host is still running, so Cotal left its registration in place.");
  assert.equal(planFailure([step({ failed: "x", failureReason: "unfinished", disconnected: true, space: "acme" })]), "Cotal removed the old registration in acme, but couldn't finish disconnecting the space.");
});

// In the window -------------------------------------------------------------------------------------------------------------------------------

test("when the service is in trouble the window looks once by itself and changes nothing", async context => {
  const it = await started(context, refused("LOCK_HELD", { message: "Its lock is held." }), it => { it.replies["repair-plan"] = plan(step()); });
  assert.deepEqual(it.sent("repair-plan"), [{ op: "repair-plan" }]);
  assert.deepEqual([it.app.fixes.of()?.found, it.app.fixes.of()?.button?.label], [["The background service is stopped."], "Restart background service"]);
  await it.app.service.read();
  await settle();
  assert.equal(it.sent("repair-plan").length, 1, "the same trouble is looked into once");
  assert.deepEqual(it.sent("repair-apply"), []);
});

test("the button sends the plan it was read from, shows its progress, and looks again", async context => {
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = plan(step({ consent: "start-stopped" })); });
  it.replies["repair-apply"] = undefined;
  void it.app.fixes.choose();
  await settle();
  assert.deepEqual(it.sent("repair-apply"), [{ op: "repair-apply", digest: DIGEST, consent: ["start-stopped"] }]);
  it.last("repair-apply").tell({ event: "repair-progress", line: "Starting it." });
  it.last("repair-apply").tell({ event: "repair-progress", line: "Run `cotal daemon start`." });
  assert.equal(it.app.operations.of("fix")?.line, "Starting it.", "a line for a terminal is not shown");
  it.status = working();
  it.replies["repair-plan"] = plan();
  it.last("repair-apply").answer({ steps: [step({ changed: "Started." })] });
  await settle();
  assert.deepEqual([it.state("fix"), it.app.fixes.of(), it.app.service.get().phase], [undefined, undefined, "ready"]);
});

test("a change that ends agents asks first, and Not now keeps the button", async context => {
  const it = await started(context, refused("CONFLICT", { native: { code: "ANOTHER_INSTALLATION" } }), it => {
    it.replies["repair-plan"] = plan(step({ consent: "takeover", owner: { kind: "cli" }, agents: [{ space: "acme", name: "writer", application: "Claude Code" }] }));
  });
  await it.app.fixes.choose();
  assert.equal(it.app.fixes.of()?.asking, true);
  assert.deepEqual(it.sent("repair-apply"), []);
  it.app.fixes.dismiss();
  assert.deepEqual([it.app.fixes.of()?.asking, it.app.fixes.of()?.button?.label], [false, "Use this app"]);
  it.replies["repair-apply"] = { steps: [] };
  await it.app.fixes.choose();
  await it.app.fixes.choose();
  assert.equal(it.sent("repair-apply").length, 1);
});

test("a change can be cancelled, and one that failed says so with Try again", async context => {
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = plan(step()); });
  it.replies["repair-apply"] = undefined;
  void it.app.fixes.choose();
  await settle();
  it.app.operations.end("fix");
  await settle();
  assert.deepEqual([it.last("repair-apply").stopped, it.state("fix")], [true, undefined]);
  it.replies["repair-apply"] = { steps: [step({ failed: "It did not start." })] };
  await it.app.fixes.choose();
  assert.equal(it.state("fix"), "failed");
  assert.equal((it.app.operations.of("fix")!.error as Error).message, "It did not start.");
});

test("a plan that no longer fits is read again and nothing was changed", async context => {
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = plan(step()); });
  it.replies["repair-apply"] = refused("CONFLICT", { native: { code: "PLAN_CHANGED" } });
  it.replies["repair-plan"] = plan(step({ consent: "start-stopped" }));
  await it.app.fixes.choose();
  assert.deepEqual([it.state("fix"), it.app.fixes.of()?.button?.label], [undefined, "Start background service"]);
});

test("two spaces are put right at once and each row says only its own progress", async context => {
  const lost = (space: string) => connected(space, { observed: "not-requested" });
  const it = await started(context, working({ account: account([lost("acme"), lost("lab")]), managers: [host("acme"), host("lab")], serviceIdentityRepair: [{ space: "acme" }, { space: "lab" }] }));
  it.replies["repair-plan"] = plan(step({ step: "space", consent: "replace-service-registration" }));
  it.replies["repair-apply"] = undefined;
  for (const row of it.app.home.get().rows) void it.app.spaces.fix(row);
  await settle();
  assert.deepEqual(it.sent("repair-apply").map(request => request.space), ["acme", "lab"]);
  const [acme, lab] = it.asked.filter(item => item.body.op === "repair-apply");
  acme!.tell({ event: "repair-progress", line: "Asking acme." });
  lab!.tell({ event: "repair-progress", line: "Asking the lab." });
  assert.deepEqual(["acme", "lab"].map(space => it.app.operations.of(`space:${space}`)?.line), ["Asking acme.", "Asking the lab."]);
  lab!.answer({ steps: [] });
  await settle();
  assert.deepEqual([it.state("space:acme"), it.state("space:lab")], ["running", undefined]);
});

test("a row's button that finds nothing to change says so", async context => {
  const it = await started(context);
  await it.app.fixes.settle("acme", "Registering this computer again…");
  assert.equal(it.state("space:acme"), "failed");
  assert.match((it.app.operations.of("space:acme")!.error as Error).message, /found nothing it can change here/);
});
