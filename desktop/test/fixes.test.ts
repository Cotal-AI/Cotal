import assert from "node:assert/strict";
import { test } from "node:test";
import { applyRequest, cardOnHome, consents, findings, planButton, planButtons, planOutcome, planQuestion, readPlan, readSteps, type PlanStep } from "../src/fixes-model.ts";
import { account, CLOUD, connected, host, isRead, nothingSetUp, programRemoved, refused, settle, started, stoppedByYou, working } from "./stage.ts";

const DIGEST = "a".repeat(64);
const FOLDER = "/home/operator/.config";

test("Linux asks about the exact folder before changing write access and refreshes after approval", async context => {
  const digest = "b".repeat(64);
  const found = `${FOLDER} gives people in the group staff write access. That isn't a Cotal folder.`;
  const repair = { step: "folder-permissions", outcome: "fix", consent: "fix-file-access", digest, found, change: `${found} Remove their write access?` } as const;
  const restore = `Removed write access from ${FOLDER}. To put it back, run chmod 0775 ${FOLDER}.`;
  const it = await started(context, working(), it => {
    it.commands.app_platform = () => "linux";
    it.replies.about = { ...it.replies.about as object, platform: "linux" };
    const ordinary = step({ consent: "start-stopped" });
    it.replies["repair-plan"] = plan(ordinary, repair);
    it.replies["repair-apply"] = request => {
      if (request.digest === DIGEST) return applied(ordinary);
      it.replies["repair-plan"] = plan(ordinary);
      return { steps: [{ ...repair, changed: restore }], repaired: false, remaining: [ordinary] };
    };
  });
  assert.equal(it.app.fixes.of()?.button?.label, "Start background service");
  assert.equal(it.app.fixes.of()?.others[0]?.label, "Fix folder permissions");
  assert.equal(it.sent("repair-apply").length, 0);
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  assert.equal(it.app.fixes.of()?.askingFolder, true);
  it.app.fixes.dismiss();
  assert.equal(it.sent("repair-apply").length, 0, "Cancel does not send a change");
  await it.app.fixes.settle("", "Start background service", "Starting…");
  assert.equal(it.app.fixes.of()?.asking, false);
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  assert.deepEqual(it.sent("repair-apply"), [{ op: "repair-apply", digest: DIGEST, consent: ["start-stopped"] }, { op: "repair-apply", digest, consent: ["fix-file-access"] }]);
  assert.equal(it.app.fixes.of()?.button?.label, "Start background service");
  assert.ok(it.app.window.get().notices.some(notice => notice.text === restore));
  assert.deepEqual(planButtons(readPlan(plan(step({ step: "account", outcome: "needs-you", space: CLOUD }), repair), "linux")).map(button => button.label), ["Sign in", "Fix folder permissions"]);
  assert.deepEqual(planOutcome({ steps: [{ ...repair, changed: restore }], repaired: false }).done, [restore]);
  assert.equal(planOutcome({ steps: [{ ...repair, changed: restore }], repaired: false }).unchecked, true);
  assert.throws(() => readPlan(plan(repair), "darwin"), /unsupported folder permissions/);
});

for (const refusedPress of [false, true]) test(`Windows folder repair ${refusedPress ? "refused approval" : "consent and restore"}`, async context => {
  const found = "The Cotal folder C:\\Users\\Ada\\Cotal lets Users write.";
  const digest = "b".repeat(64), lead = "To restore the saved access list, run in PowerShell:", command = "& { the old list }", restore = `${lead}\n${command}`;
  const repair = step({ step: "folder-permissions", consent: "fix-file-access", digest, found, change: `${found} Other accounts lose read and write access there, except where a file or folder has its own entry.` });
  const manual = step({ step: "cotal-home", outcome: "needs-you", found: `${found}\nicacls ...` });
  const it = await started(context, working(), it => {
    it.commands.app_platform = () => "win32";
    it.replies.about = { ...it.replies.about as object, platform: "win32" };
    it.replies["repair-plan"] = plan(repair);
    it.replies["repair-apply"] = () => {
      it.replies["repair-plan"] = refusedPress ? plan(manual) : plan();
      return refusedPress ? refused("CONFLICT", { native: { code: "PLAN_CHANGED" } }) : applied({ ...repair, changed: restore });
    };
  });
  assert.equal(it.app.fixes.of()?.button?.confirm, "Limit access");
  assert.equal(it.app.fixes.of()?.button?.doing, "Limiting access…");
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  assert.equal(it.app.fixes.of()?.askingFolder, true);
  it.app.fixes.dismiss();
  assert.equal(it.sent("repair-apply").length, 0);
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  assert.deepEqual(it.sent("repair-apply"), [{ op: "repair-apply", digest, consent: ["fix-file-access"] }]);
  if (refusedPress) {
    assert.deepEqual(it.app.fixes.of()?.found, [manual.found]);
    assert.ok(it.app.window.get().notices.some(notice => notice.text === "Something changed since this check, or it's more than 10 minutes old. Check again. Nothing was changed."));
  } else assert.deepEqual(it.app.window.get().notices.map(({ text, command }) => ({ text, command })), [{ text: lead, command }]);
  const unconfirmed = planOutcome({ steps: [{ ...repair, changed: restore, failed: "Cotal couldn't confirm the folder's permissions. Check again." }], repaired: false });
  assert.equal(unconfirmed.unchecked, true);
  assert.deepEqual(unconfirmed.done, [restore]);
});

test("a folder question that counts for nothing any more says so on Linux, and another button says what was found", async context => {
  const found = `${FOLDER} gives everybody on this computer write access. That isn't a Cotal folder.`;
  const it = await started(context, working(), it => {
    it.commands.app_platform = () => "linux";
    it.replies.about = { ...it.replies.about as object, platform: "linux" };
    it.replies["repair-plan"] = plan(step({ step: "folder-permissions", consent: "fix-file-access", digest: "b".repeat(64), found, change: `${found} Remove their write access?` }));
    it.replies["repair-apply"] = () => refused("CONFLICT", { native: { code: "PLAN_CHANGED" } });
  });
  await it.app.fixes.settle("", "Start background service", "Starting…");
  assert.equal((it.app.operations.of("fix")!.error as Error).message, found);
  assert.equal(it.sent("repair-apply").length, 0);
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  assert.ok(it.app.window.get().notices.some(notice => notice.text === "Something changed since this check, or it's more than 10 minutes old. Check again. Nothing was changed."));

  const changed = `Removed write access from ${FOLDER}. To put it back, run chmod 0777 ${FOLDER}.`;
  it.replies["repair-apply"] = () => { it.replies["repair-plan"] = plan(); return applied(step({ step: "folder-permissions", consent: "fix-file-access", digest: "b".repeat(64), found, changed })); };
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  assert.deepEqual(it.app.window.get().notices.map(notice => notice.text), [changed], "nothing says that nothing was changed once the folder is right");
});

test("a folder that was put right elsewhere takes back that nothing was changed, on the next look", async context => {
  const found = `${FOLDER} gives everybody on this computer write access. That isn't a Cotal folder.`;
  const it = await started(context, working(), it => {
    it.commands.app_platform = () => "linux";
    it.replies.about = { ...it.replies.about as object, platform: "linux" };
    it.replies["repair-plan"] = plan(step({ step: "folder-permissions", consent: "fix-file-access", digest: "b".repeat(64), found, change: `${found} Remove their write access?` }));
    it.replies["repair-apply"] = () => { it.replies["repair-plan"] = plan(); return refused("CONFLICT", { native: { code: "PLAN_CHANGED" } }); };
  }), notices = () => it.app.window.get().notices.length;
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  await it.app.fixes.chooseFolder(it.app.fixes.of()!);
  assert.equal(notices(), 1, "the press itself is answered");
  await it.app.fixes.check();
  assert.equal(notices(), 0);
});

test("once something was put right, a refusal of the service from before is gone, and an unknown end stays", async context => {
  for (const [code, left] of [["PERMISSION_DENIED", undefined], ["OPERATION_UNKNOWN", "failed"]] as const) {
    context.mock.timers.reset();
    const it = await started(context, working(), it => { it.replies["repair-plan"] = plan(step({ step: "connectors", found: "A connector is missing." })); });
    it.replies["remove-service"] = refused(code, { message: "No." });
    await it.app.service.remove();
    assert.equal(it.state("service"), "failed", code);
    it.replies["repair-apply"] = applied(step({ step: "connectors", changed: "Installed it." }));
    await it.app.fixes.choose("", it.app.fixes.of());
    if (it.app.fixes.of()?.asking) await it.app.fixes.choose("", it.app.fixes.of());
    assert.equal(it.sent("repair-apply").length, 1, code);
    assert.equal(it.state("service"), left, code);
  }
});
const step = (more: Partial<PlanStep> = {}): PlanStep => ({ step: "service-running", outcome: "fix", found: "The background service is stopped.", ...more });
const plan = (...steps: PlanStep[]) => ({ digest: DIGEST, steps });
const FILE = { path: "session", kind: "file", from: "0000", to: "0600" };
/** The answer to a change that went through, with nothing left when Cotal looked again. */
const applied = (...steps: PlanStep[]) => ({ steps, repaired: true, remaining: [] });

test("a check is trusted only when all of it has a known shape", () => {
  assert.deepEqual(readPlan(plan(step())).steps, [step()]);
  for (const value of [{}, { digest: "abc", steps: [] }, { digest: DIGEST }, plan(step({ outcome: "maybe" as never })), plan(null as never), plan(step({ found: 3 as never })),
    ...[{ consent: "everything" }, { spaces: "acme" }, { spaces: [3] }, { agents: [{ space: "acme", name: "writer" }] }, { agents: "writer" }, { owner: "cli" }, { owner: { kind: "other" } }, { action: "burn" }, { afterRemoval: "later" }, { disconnected: false }, { change: 3 }, { space: null }].map(more => plan(step(more as never)))])
    assert.throws(() => readPlan(value as never), /unsupported check/, JSON.stringify(value));
  assert.equal(readPlan(plan({ ...step(), other: 3 } as never)).steps.length, 1, "what the window doesn't read may be anything");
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
    [[step({ step: "space", consent: "remove-old-registration", finishDisconnect: true })], "Finish turning it off", "apply"],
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

test("everything that only the person can do has a button of its own", () => {
  const signedOut = (space?: string) => step({ step: "account", outcome: "needs-you", found: "You are signed out.", ...(space ? { space } : {}) }), cannot = (action: "update" | "reinstall") => step({ outcome: "cannot", action, found: "No." });
  const shown = (...steps: PlanStep[]) => planButtons(plan(...steps)).map(({ act, label, provider }) => [act, label, ...provider ? [provider] : []]);
  assert.deepEqual(shown(step({ consent: "start-stopped" }), signedOut("https://one.example/api/auth"), signedOut("https://two.example/api/auth"), cannot("update"), cannot("update"), cannot("reinstall")), [
    ["apply", "Start background service"], ["sign-in", "Sign in to one.example", "https://one.example/api/auth"], ["sign-in", "Sign in to two.example", "https://two.example/api/auth"], ["update", "Check for updates"], ["reinstall", "Download installer"]]);
  assert.deepEqual(shown(signedOut("https://one.example/api/auth")), [["sign-in", "Sign in", "https://one.example/api/auth"]], "one account needs no name");
  assert.deepEqual(shown(step({ outcome: "ok" })), []);
  assert.deepEqual(shown(signedOut("https://one.example/api/auth"), signedOut("https://one.example/"), signedOut(), signedOut(CLOUD)), [["sign-in", "Sign in to one.example", "https://one.example/api/auth"], ["sign-in", "Sign in to Cotal Cloud", CLOUD]], "each account once");
  assert.deepEqual(shown(signedOut()), [["sign-in", "Sign in", CLOUD]], "one that isn't named is Cotal Cloud's, whatever else the window asks for");
  assert.deepEqual(shown(step({ consent: "start-stopped" }), signedOut("one.example"), signedOut("https://two.example/api/auth")), [["apply", "Start background service"], ["sign-in", "Sign in", "https://two.example/api/auth"]], "nobody can sign in to something that is no address, and the rest of the plan still counts");
});

test("only what somebody has to act on is said, and once", () => {
  assert.deepEqual(findings([step(), step(), step({ outcome: "ok", found: "Fine." }), step({ outcome: "unchecked", found: "Not looked at." }), step({ outcome: "cannot", found: "No." })]), ["The background service is stopped.", "No."]);
});

const noApps = step({ step: "agent-apps", found: "The background service has not found your agent apps.", change: "Let the background service find your agent apps." });
test("a computer without an agent app isn't told that something is wrong with the service", async context => {
  const it = await started(context, working({ managers: [host("acme", { connectors: [] })] }), it => { it.replies["repair-plan"] = plan(noApps); });
  assert.deepEqual([it.sent("repair-plan").length, it.app.fixes.of()], [1, undefined], "the look by itself");
  it.app.open("settings");
  await settle();
  assert.deepEqual([it.sent("repair-plan").length, it.app.fixes.of()], [2, undefined], "and the one for Settings");
  it.replies["repair-plan"] = plan(noApps, step());
  await it.app.fixes.check();
  assert.deepEqual(it.app.fixes.of()?.found, ["The background service is stopped."], "real trouble still has its card");
  assert.deepEqual(it.app.fixes.of()?.question?.[0]?.items, [noApps.change, "Restart background service."], "and its question names every change that goes along");
});

test("moving the service to this app says which agents stop", () => {
  const takeover = (more: Partial<PlanStep>) => planQuestion(plan(step({ consent: "takeover", owner: { kind: "cli" }, ...more })))?.[0];
  const writer = { space: "acme", name: "writer", application: "Claude Code" };
  assert.equal(takeover({ keepsAgents: true }), undefined, "nothing stops, so nothing is asked");
  assert.equal(takeover({ agents: [] })?.text, "The background service is now run by a command-line install of Cotal. This moves it to this app. Your spaces and sign-in stay as they are.");
  assert.deepEqual(takeover({ agents: [writer] })?.items, ["writer (Claude Code) in acme"]);
  assert.match(takeover({ agents: [writer] })!.text, /This agent stops and doesn't start again by itself:$/);
  assert.match(takeover({ agents: [writer, writer] })!.text, /These 2 agents stop/);
  assert.match(takeover({ agentsUnknown: true })!.text, /could not list the agents it runs, so any it runs stop/);
});

const stale = (space: string) => step({ step: "stale-registration", consent: "remove-old-registration", space, found: `This computer still has an old registration in ${space}.`, change: "Remove the old registration and start the space again." });
const lost = (space: string) => step({ step: "service-registration", consent: "replace-service-registration", space, found: `This computer needs a new registration in ${space}.`, change: "Close the old request and send a new one." });
const unsaved = (space: string) => step({ step: "space-reconnect", space, found: `Reconnecting to ${space} wasn't saved.`, change: "Save it again." });

test("a plan that makes more than one change shows them all, each with its space, and never under the name of the first", () => {
  const mixed = plan(step({ outcome: "ok", found: "It runs." }), stale("acme"), lost("lab"), step({ step: "spaces", spaces: ["launch", "acme"], found: "2 spaces have stopped on this computer.", change: "Start those spaces again." }));
  assert.deepEqual(planButton(mixed), { act: "apply", label: "Review changes", doing: "Making the changes…", confirm: "Make these changes" });
  assert.deepEqual(planQuestion(mixed, { name: space => space.toUpperCase() }), [{ text: "This makes 3 changes:", items: [
    "ACME: Remove the old registration and start the space again.", "LAB: Close the old request and send a new one.", "LAUNCH, ACME: Start those spaces again."] }]);
  const alike = plan(stale("acme"), stale("lab"));
  assert.equal(planButton(alike)?.label, "Remove old registration", "changes of one kind keep their name");
  assert.equal(planQuestion(alike)?.[0]?.items?.length, 2, "and are listed all the same");
  const moved = planQuestion(plan(step({ consent: "takeover", change: "Use this app for the background service. 1 agent stops.", agents: [{ space: "acme", name: "writer", application: "Codex" }] }), stale("lab")))!;
  assert.deepEqual([moved[0]!.items?.length, moved[1]!.items], [2, ["writer (Codex) in acme"]], "with the agents it stops after them");
});

test("one change asks nothing only when the button that was pressed is named after it", () => {
  assert.equal(planQuestion(plan(unsaved("acme"))), undefined);
  assert.equal(planQuestion(plan(unsaved("acme")), { pressed: "Try again" }), undefined);
  assert.deepEqual(planQuestion(plan(stale("acme")), { pressed: "Try again" }), [{ text: "Cotal checked again, and this is what it would do now:", items: ["acme: Remove the old registration and start the space again."] }]);
  assert.equal(planQuestion(plan(step({ outcome: "cannot" })), { pressed: "Try again" }), undefined, "there is nothing to say yes to");
});

test("a change that does more than its button can say is told in full first, also when that button was pressed", () => {
  const cases: [PlanStep, string, string | undefined][] = [
    [lost("acme"), "Register again", "acme: Close the old request and send a new one."],
    [stale("acme"), "Remove old registration", "acme: Remove the old registration and start the space again."],
    [step({ consent: "takeover", resumesMove: true, change: "Finish that move, or put the earlier service back." }), "Finish the move", "Finish that move, or put the earlier service back."],
    [{ ...stale("acme"), finishDisconnect: true }, "Finish turning it off", undefined],
    [step({ consent: "start-stopped", change: "Start it." }), "Start background service", undefined],
  ];
  for (const [found, pressed, text] of cases) assert.deepEqual([planButton(plan(found))?.label, planQuestion(plan(found), { pressed })], [pressed, text === undefined ? undefined : [{ text }]]);
  assert.equal(cases.length, 5);
});

test("what was found says which space it is about", () => {
  const damaged = { ...lost("acme"), found: "This computer's registration in this space is damaged." };
  assert.deepEqual(findings([stale("acme"), damaged, step()], space => space.toUpperCase()), [stale("acme").found, "ACME: This computer's registration in this space is damaged.", "The background service is stopped."]);
});

test("the request says yes to each kind of change once, and to nothing that wasn't shown", () => {
  const read = plan(step({ consent: "start-stopped" }), step({ consent: "start-stopped" }), step({ outcome: "ok", consent: "takeover" }));
  assert.deepEqual(consents(read), ["start-stopped"]);
  assert.deepEqual(applyRequest(read, "acme"), { op: "repair-apply", digest: DIGEST, consent: ["start-stopped"], space: "acme" });
});

test("a step that failed says why", () => {
  const failure = (more: Partial<PlanStep>) => planOutcome(applied(step(more))).failed;
  assert.equal(failure({ changed: "Started." }), undefined);
  assert.equal(failure({ failed: "It did not start." }), "It did not start.");
  assert.equal(failure({ failed: "Cotal couldn't finish this step.", detail: "the space refused it\nat x.js:3" }), "Cotal couldn't finish this step. The space refused it.", "in the service's words where it has some");
  assert.equal(failure({ failed: "Cotal couldn't finish this step.", detail: "run `cotal daemon status`" }), "Cotal couldn't finish this step.");
  assert.equal(failure({ failed: "x", failureReason: "still-running" }), "The old connection still answers, so Cotal left its registration in place.");
  const unfinished = { failed: "x", failureReason: "unfinished", space: "acme" } as const;
  assert.equal(failure({ ...unfinished, disconnected: true, afterRemoval: "disconnect" }), "Cotal removed the old registration in acme, but couldn't finish disconnecting the space.");
  assert.equal(failure({ ...unfinished, afterRemoval: "start", detail: "no agent app is ready" }), "Cotal removed the old registration in acme, but the space didn't connect again. No agent app is ready.");
  assert.equal(failure({ ...unfinished, disconnected: true }), "Cotal couldn't finish disconnecting acme, so its old registration may still be there.", "nothing is called removed unless the service says so");
});

test("the end of a change says what was done, what stopped it, what is left, and whether anyone could look again", () => {
  const started = step({ changed: "Started the background service." }), files = step({ step: "sign-out-cleanup", consent: "fix-file-access", access: FILE as never, failed: "Cotal couldn't change that file." });
  assert.deepEqual(planOutcome(applied(started)), { done: ["Started the background service."], unchecked: false, more: false, yours: [] });
  assert.deepEqual(planOutcome({ steps: [started, { ...lost("acme"), failed: "The space refused it." }], repaired: false, remaining: [lost("acme")] }), { done: ["Started the background service."], failed: "The space refused it.", unchecked: false, more: true, yours: [] }, "what was done before the failure still counts");
  assert.deepEqual(planOutcome({ steps: [started], repaired: false }), { done: ["Started the background service."], unchecked: true, more: false, yours: [] }, "no second look is not the same as nothing left");
  assert.deepEqual(planOutcome({ ...applied(started), waiting: true }).done, ["Started the background service."], "a space that is still starting says so on its own row, and only for as long as it does");
  assert.equal(planOutcome({ steps: [files], repaired: false, remaining: [files] }).failed, "Cotal couldn't change that file.", "also where files were opened");
  assert.deepEqual(planOutcome({ steps: [{ ...unsaved("acme"), changed: "Saved." }], repaired: false, remaining: [unsaved("acme")] }), { done: [], unchecked: false, more: true, yours: [] }, "a change that didn't hold is not called done");
  const started2 = (...spaces: string[]) => step({ step: "spaces", spaces, found: "2 spaces have stopped.", changed: "Started them." });
  assert.deepEqual([planOutcome({ steps: [started2("lab", "acme")], repaired: false, remaining: [started2("acme", "lab")] }).done, planOutcome({ steps: [started2("lab")], repaired: false, remaining: [started2("acme")] }).done], [[], ["Started them."]], "what is left counts for the spaces it names");
  const owner = step({ step: "service-registration", space: "acme", outcome: "needs-you", found: "The space owner in acme must allow this computer." });
  assert.deepEqual(planOutcome({ steps: [started], repaired: false, remaining: [owner] }), { done: ["Started the background service."], unchecked: false, more: false, yours: [owner.found] }, "what only the person can settle isn't passed over");
  for (const steps of [[{ ...started, changed: 3 }], [{ step: "x" }], [null]]) assert.throws(() => planOutcome({ steps, repaired: true, remaining: [] }), (error: { code?: string }) => error.code === "OPERATION_UNKNOWN", "an answer nobody can read is not a clean end");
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

for (const startupFailure of ["folder-protection", "connector-setup-failed"]) test(`a space's first start that ends with ${startupFailure} is looked into, and what was found goes once the space is connected`, async context => {
  const found = "C:\\Users\\Ada\\AppData\\Roaming lets another account delete its contents. Take that right away from Users (S-1-5-32-545) there and on the folders above it, then try again. Cotal can't set up your agent apps until that is changed.";
  const first = (state: string, more = {}) => working({ managers: [host("acme", { state, hostingIntent: false, ...more })] });
  const it = await started(context, first("starting"), it => { it.replies["repair-plan"] = plan(); });
  assert.deepEqual([it.sent("repair-plan").length, it.app.fixes.of()], [1, undefined], "the first look at a service that answers");
  it.replies["repair-plan"] = plan(step({ step: "cotal-home", outcome: "needs-you", found, change: undefined }));
  await it.say(first("refused", { startupFailure }));
  const fix = it.app.fixes.of()!;
  assert.deepEqual([it.sent("repair-plan").length, fix?.found, fix?.button, cardOnHome(fix, { working: false, connectors: false })], [2, [found], undefined, true]);
  it.replies["repair-plan"] = plan();
  await it.say(working());
  assert.deepEqual([it.sent("repair-plan").length, it.app.fixes.of()], [3, undefined]);
  assert.deepEqual(it.sent("repair-apply"), [], "looking changes nothing");
});

test("a sign-in that a folder on this computer keeps from working shows that folder on Home, with its button", async context => {
  const found = `${FOLDER} gives everybody on this computer write access. That isn't a Cotal folder. Cotal can't start its background service or agent apps while others can change it.`;
  const it = await started(context, nothingSetUp(), it => {
    it.commands.app_platform = () => "linux";
    it.replies.about = { ...it.replies.about as object, platform: "linux" };
    it.replies["repair-plan"] = plan(step({ step: "folder-permissions", consent: "fix-file-access", digest: "b".repeat(64), found, change: `${found} Remove their write access?` }));
  });
  const signIn = async (code: string) => { it.replies.install = refused(code); await it.app.accounts.signIn(CLOUD); await settle(); return [it.state(`account:${CLOUD}`), it.sent("repair-plan").length]; };
  assert.deepEqual(await signIn("DISK_FULL"), ["failed", 0], "another reason has its own words");
  assert.deepEqual(await signIn("PERMISSION_DENIED"), ["failed", 1]);
  await it.app.service.read();
  await settle();
  assert.equal(it.sent("repair-plan").length, 1, "the same refusal is looked into once");
  const fix = it.app.fixes.of()!;
  assert.deepEqual([fix.found, fix.button?.label, cardOnHome(fix, { working: false, connectors: false })], [[found], "Fix folder permissions", true]);
  assert.deepEqual(await signIn("PERMISSION_DENIED"), ["failed", 2], "and a new one again");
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
  it.last("repair-apply").answer(applied(step({ changed: "Started." })));
  await settle();
  assert.deepEqual([it.state("fix"), it.app.fixes.of(), it.app.service.get().phase, it.app.window.get().notices.map(({ text }) => text)], [undefined, undefined, "ready", ["Started."]]);
});

test("a change that went only partway says what was done and what wasn't, and one nobody could check after it is not called finished", async context => {
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = plan(step(), step({ step: "spaces", spaces: ["acme"], found: "1 space has stopped.", change: "Start it again." })); }), message = () => (it.app.operations.of("fix")?.error as Error | undefined)?.message;
  it.replies["repair-apply"] = { steps: [step({ changed: "Started the background service." }), step({ step: "spaces", failed: "Acme didn't start." })], repaired: false, remaining: [step({ step: "spaces", spaces: ["acme"] })] };
  await it.app.fixes.choose();
  await it.app.fixes.choose();
  assert.deepEqual([it.state("fix"), message()], ["failed", "Started the background service. The next step didn't finish. Acme didn't start."]);
  it.replies["repair-apply"] = { steps: [step({ changed: "Started the background service." })], repaired: false };
  await it.app.fixes.choose();
  await it.app.fixes.choose();
  assert.deepEqual([it.state("fix"), (it.app.operations.of("fix")?.error as { code?: string }).code, message()], ["failed", "OPERATION_UNKNOWN", "Started the background service. Cotal couldn't check this computer again, so it can't tell whether that was all."]);
  const sent = it.sent("repair-apply").length;
  it.app.operations.again("fix");
  await settle();
  assert.deepEqual([it.sent("repair-apply").length, it.state("fix")], [sent, undefined], "its button only looks");
});

test("a look that fails is tried again by itself, and is offered on the page once that doesn't help", async context => {
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = refused("OPERATION_FAILED"); }), { fixes } = it.app;
  assert.deepEqual([it.sent("repair-plan").length, fixes.get().unread], [1, undefined]);
  for (let i = 0; i < 3; i++) await it.pass(10_000);
  assert.deepEqual([it.sent("repair-plan").length, fixes.get().unread !== undefined], [4, true]);
  await it.pass(60_000);
  assert.equal(it.sent("repair-plan").length, 4, "it stops trying");
  it.replies["repair-plan"] = plan(step());
  await fixes.check();
  assert.deepEqual([fixes.get().unread, fixes.of()?.button?.label], [undefined, "Restart background service"], "the button on the page looks once more");
});

test("a service that answers is looked at once too, so what an earlier move or sign-out left behind is found", async context => {
  const it = await started(context, working(), it => { it.replies["repair-plan"] = plan(step({ step: "sign-out-cleanup", found: "An earlier sign-out left files behind.", change: "Finish it." })); });
  assert.deepEqual([it.sent("repair-plan").length, it.app.fixes.of()?.button?.label], [1, "Finish signing out"]);
  await it.say(working());
  await it.pass(5 * 60_000);
  assert.equal(it.sent("repair-plan").length, 1, "and not again while nothing changes");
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
  it.replies["repair-apply"] = applied();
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
  assert.deepEqual([it.last("repair-apply").stopped, (it.app.operations.of("fix")?.error as { code?: string } | undefined)?.code], [true, "OPERATION_UNKNOWN"], "it may have changed something, so the row says that nobody saw the end");
  it.replies["repair-apply"] = { steps: [step({ failed: "It did not start." })], repaired: false, remaining: [step()] };
  await it.app.fixes.choose();
  assert.equal(it.state("fix"), "failed");
  assert.equal((it.app.operations.of("fix")!.error as Error).message, "It did not start.");
  const sent = it.sent("repair-apply").length;
  it.replies["repair-plan"] = { ...plan(step({ consent: "takeover", owner: { kind: "cli" }, agents: [{ space: "acme", name: "writer", application: "Claude Code" }] })), digest: "c".repeat(64) };
  it.app.operations.again("fix");
  await settle();
  assert.deepEqual([it.state("fix"), it.app.fixes.of()?.asking, it.sent("repair-apply").length], [undefined, true, sent], "the button on the failure asks about what is wrong now and sends nothing");
  it.replies["repair-apply"] = applied();
  await it.app.fixes.choose();
  assert.deepEqual(it.sent("repair-apply").at(-1), { op: "repair-apply", digest: "c".repeat(64), consent: ["takeover"] });
});

test("the button on a space whose change failed asks about its plan as it is now", async context => {
  const it = await started(context);
  it.replies["repair-plan"] = plan(lost("acme"));
  it.replies["repair-apply"] = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await it.app.fixes.settle("acme", "Register again", "Registering this computer again…");
  await it.app.fixes.choose("acme");
  assert.equal(it.state("space:acme"), "failed");
  it.app.operations.again("space:acme");
  await settle();
  assert.deepEqual([it.sent("repair-apply").length, it.app.fixes.of("acme")?.asking, it.state("space:acme")], [1, true, undefined]);
  it.replies["repair-plan"] = plan();
  it.app.fixes.dismiss("acme");
  await it.app.fixes.settle("acme", "Register again", "Registering this computer again…");
  assert.equal(it.state("space:acme"), "failed", "nothing left to change");
  it.app.operations.again("space:acme");
  await settle();
  assert.deepEqual([it.state("space:acme"), it.app.fixes.of("acme"), it.sent("repair-apply").length], [undefined, undefined, 1]);
});

test("a look that was cancelled asks nothing, also when its answer is there already", async context => {
  const it = await started(context), { fixes, operations } = it.app, cancelled = async () => {
    await settle();
    it.last("repair-plan").answer(plan(lost("acme")));
    operations.end("space:acme");
    await settle();
    return [fixes.of("acme"), it.state("space:acme"), it.sent("repair-apply").length];
  };
  it.replies["repair-plan"] = undefined;
  void fixes.settle("acme", "Register again", "Registering this computer again…");
  assert.deepEqual(await cancelled(), [undefined, undefined, 0]);
  it.replies["repair-plan"] = plan(lost("acme"));
  it.replies["repair-apply"] = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await fixes.settle("acme", "Register again", "Registering this computer again…");
  assert.equal(fixes.of("acme")?.asking, true, "without Cancel the same look asks");
  await fixes.choose("acme");
  it.replies["repair-plan"] = undefined;
  operations.again("space:acme");
  assert.deepEqual(await cancelled(), [undefined, undefined, 1]);
});

test("what is left for the person after a space's change is said, since its row has no card", async context => {
  const it = await started(context), owner = step({ step: "service-registration", space: "acme", outcome: "needs-you", found: "The space owner in acme must allow this computer." });
  it.replies["repair-plan"] = plan(unsaved("acme"));
  it.replies["repair-apply"] = { steps: [{ ...unsaved("acme"), changed: "Saved it." }], repaired: false, remaining: [owner] };
  await it.app.fixes.settle("acme", "Try again", "Trying again…");
  assert.deepEqual([it.state("space:acme"), it.app.window.get().notices.map(({ text }) => text)], [undefined, [`Saved it. ${owner.found}`]]);
});

const BUSY = "Cotal is being updated. It restarts the background service itself.";
const waiting = plan(step({ outcome: "unchecked", found: BUSY }));

test("a check that has to wait says what for and looks again by itself", async context => {
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = waiting; });
  assert.deepEqual([it.app.fixes.of()?.found, it.app.fixes.of()?.button, it.app.fixes.of()?.waits], [[BUSY], undefined, true]);
  await it.pass(5_000);
  assert.equal(it.sent("repair-plan").length, 2);
  it.replies["repair-plan"] = plan(step());
  await it.pass(5_000);
  assert.deepEqual([it.app.fixes.of()?.found, it.app.fixes.of()?.waits], [["The background service is stopped."], undefined]);
  await it.pass(60_000);
  assert.equal(it.sent("repair-plan").length, 3, "nothing is asked once it is known");
});

test("a folder others can write to is named with its command until it is fixed, and holds nothing else back", async context => {
  const folder = step({ step: "cotal-home", outcome: "needs-you", found: "Cotal's folder needs repair: Run the command in PowerShell.\nicacls" });
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = plan(step(), folder); });
  const said = () => { const fix = it.app.fixes.of(); return [fix?.found, fix?.button?.label, fix?.waits]; };
  assert.deepEqual(said(), [["The background service is stopped.", folder.found], "Restart background service", undefined]);
  it.replies["repair-plan"] = plan(folder);
  await it.app.fixes.check();
  assert.deepEqual([...said(), cardOnHome(it.app.fixes.of()!, { working: true, connectors: false })], [[folder.found], undefined, undefined, true]);
  it.replies["repair-plan"] = plan(...waiting.steps, folder);
  await it.app.fixes.check();
  assert.deepEqual(said(), [[BUSY, folder.found], undefined, true], "a service that is changing is still waited for");
  it.replies["repair-plan"] = plan(step({ outcome: "ok" }));
  await it.pass(5_000);
  assert.equal(it.app.fixes.of(), undefined);
});

test("a button pressed while something else changes the service waits on its row and then goes ahead", async context => {
  const it = await started(context);
  it.replies["repair-plan"] = waiting;
  it.replies["repair-apply"] = applied();
  void it.app.fixes.settle("acme", "Try again", "Trying again…");
  await settle();
  assert.deepEqual([it.state("space:acme"), it.app.operations.of("space:acme")?.line], ["running", BUSY]);
  it.replies["repair-plan"] = plan(unsaved("acme"));
  await it.pass(5_000);
  assert.deepEqual([it.sent("repair-apply").length, it.state("space:acme")], [1, undefined]);
  it.replies["repair-plan"] = waiting;
  void it.app.fixes.settle("acme", "Try again", "Trying again…");
  await settle();
  it.app.operations.end("space:acme");
  await settle();
  assert.deepEqual([it.state("space:acme"), it.sent("repair-apply").length], [undefined, 1], "and the wait can be cancelled");
});

test("an older check never replaces a newer one", async context => {
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = plan(step()); }), { fixes } = it.app;
  it.replies["repair-plan"] = undefined;
  void fixes.look();
  const older = it.last("repair-plan");
  it.replies["repair-plan"] = plan(stale("acme"), lost("lab"));
  await fixes.look();
  await fixes.choose();
  assert.equal(fixes.of()?.asking, true);
  older.answer(plan(step()));
  await settle();
  assert.deepEqual([fixes.of()?.button?.label, fixes.of()?.asking], ["Review changes", true]);
});

test("trouble that comes up while a fix runs is looked into once that is over", async context => {
  const it = await started(context, refused("LOCK_HELD", { message: "Its lock is held." }), it => { it.replies["repair-plan"] = plan(step()); });
  it.replies["repair-apply"] = undefined;
  void it.app.fixes.choose();
  await settle();
  it.replies["repair-plan"] = undefined;
  it.last("repair-apply").answer(applied());
  await settle();
  const checks = it.sent("repair-plan").length;
  it.status = refused("CONFLICT", { message: "Another program is on its place.", native: { code: "SOCKET_IN_USE" } });
  await it.app.service.read();
  await settle();
  assert.equal(it.sent("repair-plan").length, checks, "the fix still reads its own result");
  it.replies["repair-plan"] = plan(step({ outcome: "cannot", found: "Another program is on its place." }));
  it.last("repair-plan").answer(plan());
  await settle();
  assert.deepEqual([it.sent("repair-plan").length, it.app.fixes.of()?.found], [checks + 1, ["Another program is on its place."]]);
});

test("Home leaves out what one of its rows says already, and nothing else", () => {
  const takeover = step({ step: "service-owner", consent: "takeover", owner: { kind: "cli" } }), connectors = step({ step: "connectors", found: "Agent apps aren't connected." });
  const said = (steps: PlanStep[], working = true, connectors = false, signIn = false) => !cardOnHome({ plan: plan(...steps), asking: false }, { working, connectors, signIn });
  const absent = step({ step: "service-owner", found: "The background service is not set up.", change: "Set up the background service." }), folder = step({ step: "folder-permissions", consent: "fix-file-access" });
  assert.deepEqual([said([absent], false, false, true), said([absent], false), said([folder, absent], false, false, true)], [true, false, false], "the first sign-in sets it up");
  assert.deepEqual([said([takeover, step({ outcome: "ok" })]), said([takeover], false), said([{ ...takeover, resumesMove: true }])], [true, false, false], "another copy's service is no trouble while it works");
  assert.deepEqual([said([lost("acme")]), said([lost("acme"), step({ step: "sign-out-cleanup" })]), said([connectors]), said([connectors], true, true), said([step({ consent: "start-stopped" })], false), said([step({ consent: "start-stopped" }), connectors], false)], [true, false, false, true, true, false]);
  const wait = { plan: plan(step({ outcome: "unchecked" })), asking: false, waits: true } as const;
  assert.deepEqual([cardOnHome(wait, { working: true, connectors: false }), cardOnHome(wait, { working: false, connectors: false }), cardOnHome({ ...wait, asking: true }, { working: true, connectors: false })], [false, true, true], "a wait is no news while everything works, and an open question always is");
});

test("a plan that no longer fits is read again and nothing was changed", async context => {
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = plan(step()); });
  it.replies["repair-apply"] = refused("CONFLICT", { native: { code: "PLAN_CHANGED" } });
  it.replies["repair-plan"] = plan(step({ consent: "start-stopped" }));
  await it.app.fixes.choose();
  assert.deepEqual([it.state("fix"), it.app.fixes.of()?.button?.label], [undefined, "Start background service"]);
});

/** Only how the window shows them. The service itself makes such changes one after the other. */
test("two spaces have a fix on its way at the same time, and each row says only its own progress", async context => {
  const old = (space: string) => ({ space, state: "refused", hostingIntent: true, startupFailure: "manager-cleanup-repair-required" });
  const it = await started(context, working({ account: account([connected("acme", { observed: "refused" }), connected("lab", { observed: "refused" })]), managers: [old("acme"), old("lab")] }));
  it.replies["repair-plan"] = plan(step({ step: "space", consent: "remove-old-registration" }));
  it.replies["repair-apply"] = undefined;
  for (const row of it.app.home.get().rows) { assert.equal(row.fix?.label, "Remove old registration"); void it.app.spaces.fix(row); }
  await settle();
  assert.deepEqual([it.app.fixes.of("acme")?.asking, it.app.fixes.of("lab")?.asking, it.sent("repair-apply")], [true, true, []]);
  for (const space of ["acme", "lab"]) void it.app.fixes.choose(space);
  await settle();
  assert.deepEqual(it.sent("repair-apply").map(request => request.space), ["acme", "lab"]);
  const [acme, lab] = it.asked.filter(item => item.body.op === "repair-apply");
  acme!.tell({ event: "repair-progress", line: "Asking acme." });
  lab!.tell({ event: "repair-progress", line: "Asking the lab." });
  assert.deepEqual(["acme", "lab"].map(space => it.app.operations.of(`space:${space}`)?.line), ["Asking acme.", "Asking the lab."]);
  lab!.answer(applied());
  await settle();
  assert.deepEqual([it.state("space:acme"), it.state("space:lab")], ["running", undefined]);
});

test("a list of changes is sent only once the person said yes to the list", async context => {
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = plan(stale("acme"), lost("lab")); });
  assert.equal(it.app.fixes.of()?.button?.label, "Review changes");
  it.app.fixes.label = space => ({ acme: "Acme Research" })[space] ?? space;
  await it.app.fixes.choose();
  assert.deepEqual(it.app.fixes.of()?.question?.[0]?.items?.map(item => item.split(":")[0]), ["Acme Research", "lab"], "by the names known when it asks");
  assert.deepEqual([it.app.fixes.of()?.asking, it.app.fixes.of()?.question?.[0]?.items?.length, it.sent("repair-apply")], [true, 2, []]);
  it.replies["repair-apply"] = applied();
  await it.app.fixes.choose();
  assert.deepEqual(it.sent("repair-apply"), [{ op: "repair-apply", digest: DIGEST, consent: ["remove-old-registration", "replace-service-registration"] }]);
});

test("a press counts only for what was on the page", async context => {
  const it = await started(context, refused("LOCK_HELD"), it => { it.replies["repair-plan"] = plan(step({ consent: "start-stopped" })); }), { fixes } = it.app;
  const other = "b".repeat(64), first = fixes.of();
  it.replies["repair-apply"] = applied();
  it.replies["repair-plan"] = { ...plan(stale("acme"), lost("lab")), digest: other };
  await fixes.look();
  await fixes.choose("", first);
  assert.deepEqual([fixes.of()?.button?.label, fixes.of()?.asking, it.sent("repair-apply")], ["Review changes", false, []], "a check replaced what was pressed");
  await fixes.choose("", fixes.of());
  const asked = fixes.of();
  assert.equal(asked?.asking, true);
  await fixes.look();
  assert.equal(fixes.of(), asked, "a check that finds the same leaves the question open");
  it.replies["repair-plan"] = plan(step());
  await fixes.look();
  await fixes.choose("", asked);
  assert.deepEqual([fixes.of()?.button?.label, it.sent("repair-apply")], ["Restart background service", []], "a check replaced the question that was answered");
  await fixes.choose("", fixes.of());
  assert.deepEqual(it.sent("repair-apply").map(request => request.digest), [DIGEST], "what is on the page still goes ahead");
});

test("a row whose change is another one by now asks before it does that one", async context => {
  const it = await started(context);
  it.replies["repair-plan"] = plan(stale("acme"));
  it.replies["repair-apply"] = applied();
  await it.app.fixes.settle("acme", "Register again", "Registering this computer again…");
  assert.deepEqual([it.app.fixes.of("acme")?.asking, it.app.fixes.of("acme")?.button?.label, it.sent("repair-apply")], [true, "Remove old registration", []]);
  it.app.fixes.dismiss("acme");
  assert.deepEqual([it.app.fixes.of("acme"), it.sent("repair-apply")], [undefined, []], "Cancel leaves everything as it is");
  await it.app.fixes.settle("acme", "Register again", "Registering this computer again…");
  await it.app.fixes.choose("acme");
  assert.equal(it.sent("repair-apply").length, 1);
});

test("a row whose plan changed while it was being applied shows what it would do now", async context => {
  const it = await started(context);
  it.replies["repair-plan"] = plan(lost("acme"));
  it.replies["repair-apply"] = refused("CONFLICT", { native: { code: "PLAN_CHANGED" } });
  await it.app.fixes.settle("acme", "Register again", "Registering this computer again…");
  await it.app.fixes.choose("acme");
  assert.equal(it.sent("repair-apply").length, 1);
  assert.deepEqual([it.state("space:acme"), it.app.fixes.of("acme")?.asking, it.app.fixes.of("acme")?.question?.[0]?.text], [undefined, true, "Cotal checked again, and this is what it would do now:"]);
});

test("a row's button that finds nothing to change says so", async context => {
  const it = await started(context);
  await it.app.fixes.settle("acme", "Register again", "Registering this computer again…");
  assert.equal(it.state("space:acme"), "failed");
  assert.match((it.app.operations.of("space:acme")!.error as Error).message, /found nothing it can change here/);
});

/** What the plan says for a service that is down, whose program is gone, and that moves to this app at once. */
const REMOVED: Partial<PlanStep> = { consent: "takeover", removed: true, owner: { kind: "cli" }, agents: [], found: "The background service points at a copy of Cotal that can't run from where it is now." };
const movedBy = (it: Awaited<ReturnType<typeof started>>) => it.sent("repair-apply");

test("a service that is down with a package that was removed moves to this app by itself, once, and says so in one sentence", async context => {
  const it = await started(context, programRemoved(), it => { it.replies["repair-plan"] = plan(step({ step: "service-owner", ...REMOVED, change: "Use this app for the background service." })); it.replies["repair-apply"] = applied(step({ step: "service-owner", changed: "The copy of Cotal that ran the background service was removed, so this app runs it now. 1 space was kept. Your settings stay as they were. If you don't want that, choose Remove under Background service in Settings." })); });
  assert.deepEqual(movedBy(it), [{ op: "repair-apply", digest: DIGEST, consent: ["takeover"] }], "it sent the plan it read, with the one approval that plan names");
  assert.deepEqual(it.app.window.get().notices.map(({ text }) => text), ["The copy of Cotal that ran the background service was removed, so this app runs it now. 1 space was kept. Your settings stay as they were. If you don't want that, choose Remove under Background service in Settings."]);
  await it.pass(60_000);
  assert.equal(movedBy(it).length, 1, "it is not tried again while this window stays open");
});

test("a stopped service stays stopped: the person's stop is not undone by a package that was removed", async context => {
  const status = stoppedByYou();
  const it = await started(context, status, it => { it.replies["repair-plan"] = plan(step({ step: "service-owner", ...REMOVED })); });
  const error = it.app.service.get().error as { code?: string; detail?: unknown };
  assert.deepEqual([error?.code, error?.detail], ["NOT_RUNNING", status.error.detail]);
  assert.equal(it.app.service.get().phase, "stopped");
  assert.deepEqual(movedBy(it), []);
});

for (const [name, found, button = "Use this app"] of [
  ["a program that is there and belongs to somebody else", step({ step: "service-owner", consent: "takeover", owner: { kind: "cli" }, agents: [], found: "A command-line install of Cotal runs the background service." })],
  ["a program that can't be read", step({ step: "service-owner", outcome: "cannot", action: "update", found: "Cotal can't tell which version the other copy is, so it won't replace it with this one. Update this app, then check again." }), "Check for updates"],
  ["a copy of this app that is temporary", step({ step: "service-owner", ...REMOVED, outcome: "cannot", action: "move", found: "This copy is running from a disk image or a temporary App Translocation folder." }), "Move to Applications"],
  ["a service change that has not finished", step({ step: "service-running", outcome: "unchecked", found: "Another change to the background service is still running." }), null],
  ["agents that would stop", step({ step: "service-owner", ...REMOVED, agents: [{ space: "acme", name: "writer", application: "Claude Code" }] })],
  ["agents that can't be listed", step({ step: "service-owner", ...REMOVED, agentsUnknown: true })],
  ["another thing that is wrong too", [step({ step: "service-owner", ...REMOVED }), step({ step: "spaces", spaces: ["acme"], found: "1 space has stopped.", change: "Start it again." })], "Review changes"],
] as const) {
  test(`${name} is not moved by itself, and ${button === null ? "the waiting card has no button" : "the card keeps its button"}`, async context => {
    const steps = Array.isArray(found) ? found : [found];
    const it = await started(context, programRemoved(), it => { it.replies["repair-plan"] = plan(...steps); });
    assert.deepEqual(movedBy(it), [], "nothing was sent");
    const shown = it.app.fixes.of();
    assert.deepEqual(shown?.plan.steps, steps, "the exact reason remains on the card");
    assert.equal(shown?.button?.label ?? null, button);
    if (button === "Use this app") assert.ok(shown?.question?.length, "manual takeover still asks");
  });
}

test("a move that fails shows the card with its button, and is not tried again until the window is opened anew", async context => {
  const it = await started(context, programRemoved(), it => {
    it.replies["repair-plan"] = plan(step({ step: "service-owner", ...REMOVED, change: "Use this app for the background service." }));
    it.replies["repair-apply"] = { steps: [step({ step: "service-owner", failed: "This app's service did not start." })], repaired: false, remaining: [step({ step: "service-owner", ...REMOVED })] };
  });
  assert.equal(movedBy(it).length, 1);
  assert.equal(it.state("fix"), "failed");
  await it.pass(5 * 60_000);
  assert.equal(movedBy(it).length, 1, "not again");
  assert.equal(it.app.fixes.of()?.button?.label, "Use this app", "the button the person has today");
});

test("the choices about MCP servers, skills and updates are not touched by the move: it sends the plan and nothing else", async context => {
  let finishPreparing!: (value: null) => void;
  const preparing = new Promise<null>(resolve => { finishPreparing = resolve; });
  const it = await started(context, programRemoved(), it => {
    // The separate startup command that can adopt terminal launchers is not part of service repair.
    it.commands.prepare_command_line = () => preparing;
    it.replies["repair-plan"] = plan(step({ step: "service-owner", ...REMOVED, change: "Use this app for the background service." }));
    it.replies["repair-apply"] = applied(step({ step: "service-owner", changed: "Moved." }));
  });
  context.after(async () => { finishPreparing(null); await settle(); });
  assert.deepEqual(it.asked.map(item => item.body).filter(body => !isRead(body)),
    [{ op: "repair-apply", digest: DIGEST, consent: ["takeover"] }], "the only non-read request applies the plan with its named consent");
});

test("the sentence after the move names what was done and where to change it back", async context => {
  const said = "The copy of Cotal that ran the background service was removed, so this app runs it now. 1 space was kept. Your settings stay as they were. If you don't want that, choose Remove under Background service in Settings.";
  const it = await started(context, programRemoved(), it => { it.replies["repair-plan"] = plan(step({ step: "service-owner", ...REMOVED })); it.replies["repair-apply"] = applied(step({ step: "service-owner", changed: said })); });
  const notice = it.app.window.get().notices.at(-1)?.text ?? "";
  assert.match(notice, /was removed/); assert.match(notice, /choose Remove under Background service in Settings/);
});
