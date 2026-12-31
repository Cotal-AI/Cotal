/** Updating from the window: what runs beside the rest of it, what can be stopped, and what goes on by itself. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { failureOf } from "../src/failures.ts";
import { host, Lost, nothingSetUp, refused, settle, silent, started, VERSION, working, type Stage } from "./stage.ts";

const NEXT = "0.231.0", MB = 1024 ** 2;
const available = { phase: "available", version: NEXT };
/** A copy that can update itself, with a new version out. The answer to each step of the updater is the test's to give. */
async function offered(context: TestContext, prepare?: (it: Stage) => void, platform = "darwin"): Promise<Stage & { finish: (command: string, view: unknown) => Promise<void> }> {
  const waiting = new Map<string, (view: unknown) => void>();
  const it = await started(context, undefined, it => {
    it.commands.app_platform = () => platform;
    it.replies.about = { version: VERSION, machine: "studio", platform, arch: "x64", memoryBytes: 16 * 1024 ** 3 };
    it.commands.app_update_check = () => available;
    // By itself the app installs nothing while its window is open, and answers with how things stand.
    for (const command of ["app_update_download", "app_update_apply"]) it.commands[command] = args => args.explicit === false ? it.commands.app_update_check!({}) : new Promise(resolve => { waiting.set(command, resolve); });
    prepare?.(it);
  });
  return Object.assign(it, { finish: async (command: string, view: unknown) => { waiting.get(command)!(view); await settle(); } });
}
const ready = { phase: "ready", version: NEXT }, downloading = { phase: "downloading", version: NEXT, downloaded: 10 * MB, total: 100 * MB };
const row = (it: Stage) => { const { summary, action, check, state } = it.app.update(); return { summary, button: action?.label, check, state }; };
/** The installs the person asked for, and not the ones the app tries by itself. */
const applied = (it: Stage) => it.called("app_update_apply").filter(args => args.explicit === true);

test("a download shows how far it is, blocks nothing, and can be cancelled", async context => {
  const it = await offered(context);
  assert.equal(row(it).button, "Download update");
  it.app.updateStep("update");
  await settle();
  await it.emit("desktop-update", { phase: "downloading", version: NEXT, downloaded: 25 * MB, total: 100 * MB });
  const running = it.app.operations.of("update");
  assert.deepEqual([running?.state, running?.percent, running?.way], ["running", 25, "cancel"]);
  assert.equal(row(it).summary, `Downloading Cotal ${NEXT} (25%)…`);
  void it.app.service.restart();
  await settle();
  assert.equal(it.sent("restart").length, 1, "everything else goes on beside it");
  it.app.operations.end("update");
  await settle();
  assert.equal(it.called("app_update_cancel").length, 1);
  await it.emit("desktop-update", available);
  await it.finish("app_update_download", available);
  assert.deepEqual([it.state("update"), row(it).button], [undefined, "Download update"]);
});

test("a Cancel is told until the app has taken it, and counts only once the download is gone", async context => {
  const it = await offered(context);
  let early = 2;
  it.commands.app_update_cancel = () => early-- <= 0;
  it.app.updateStep("update");
  await settle();
  it.app.operations.end("update");
  await settle();
  assert.deepEqual([it.called("app_update_cancel").length, it.state("update")], [1, "stopping"], "the app had not begun the download yet");
  await it.pass(100);
  await it.pass(100);
  assert.equal(it.called("app_update_cancel").length, 3);
  await it.finish("app_update_download", available);
  await it.pass(1_000);
  assert.deepEqual([it.state("update"), it.called("app_update_cancel").length, row(it).button], [undefined, 3, "Download update"]);
});

test("a Cancel that came too late is not shown as one: the update is here", async context => {
  const it = await offered(context);
  it.commands.app_update_cancel = () => false;
  it.app.updateStep("update");
  await settle();
  it.app.operations.end("update");
  await it.emit("desktop-update", ready);
  await it.finish("app_update_download", ready);
  await it.pass(1_000);
  assert.deepEqual([it.state("update"), row(it).button, it.called("app_update_cancel").length], [undefined, "Restart to update", 1]);
});

test("a download that failed by itself before Cancel reached it says so, and nobody hears that it was stopped", async context => {
  const it = await offered(context), failed = { phase: "download-failed", version: NEXT, reason: "The download was interrupted." };
  it.commands.app_update_cancel = () => false;
  it.app.updateStep("update");
  await settle();
  it.app.operations.end("update");
  await it.emit("desktop-update", failed);
  await it.finish("app_update_download", failed);
  assert.deepEqual([it.state("update"), row(it).summary, row(it).button, it.app.operations.get().said], [undefined, "The download was interrupted.", "Retry download", undefined]);
  it.app.updateStep("update");
  await settle();
  it.app.operations.end("update");
  await it.finish("app_update_download", available);
  assert.equal(it.app.operations.get().said?.text, `Downloading Cotal ${NEXT} was stopped.`, "one that the stop did end is said");
});

test("a download that starts by itself has the same row and the same Cancel, and stays cancelled", async context => {
  let end!: (view: unknown) => void;
  const it = await started(context, undefined, it => {
    it.commands.app_update_check = () => available;
    it.commands.app_update_apply = () => new Promise(resolve => { end = resolve; });
    it.commands.app_update_cancel = () => true;
  });
  assert.deepEqual([it.called("app_update_apply"), it.state("update")], [[{ explicit: false }], undefined]);
  await it.emit("desktop-update", downloading);
  assert.deepEqual([it.state("update"), it.app.operations.of("update")?.way, it.app.operations.of("update")?.percent], ["running", "cancel", 10]);
  it.app.operations.end("update");
  await settle();
  assert.equal(it.called("app_update_cancel").length, 1);
  await it.emit("desktop-update", available);
  end(available);
  await settle();
  assert.deepEqual([it.state("update"), row(it).button], [undefined, "Download update"]);
  for (let i = 0; i < 90; i++) await it.pass(60_000);
  assert.equal(it.called("app_update_apply").length, 1, "the person said no to this one");
  it.commands.app_update_check = () => ({ phase: "available", version: "0.232.0" });
  void it.app.updates.check();
  await settle();
  assert.equal(it.called("app_update_apply").length, 2, "the next version is another matter");
});

test("a download without a known size shows no percentage", async context => {
  const it = await offered(context);
  it.app.updateStep("update");
  await settle();
  await it.emit("desktop-update", { phase: "downloading", version: NEXT, downloaded: 5 });
  assert.equal(it.app.operations.of("update")?.percent, undefined);
});

test("an interrupted download keeps its reason and offers the download again", async context => {
  const it = await offered(context);
  it.app.updateStep("update");
  await settle();
  await it.finish("app_update_download", { phase: "download-failed", version: NEXT, reason: "The download was interrupted." });
  assert.deepEqual(row(it), { summary: "The download was interrupted.", button: "Retry download", check: undefined, state: "download-failed" });
  it.app.updateStep("update");
  await settle();
  assert.equal(it.called("app_update_download").length, 2);
});

/** The question's own button, which hands over what the question named. */
const confirm = (it: Stage) => void it.app.updates.restart(it.app.updates.get().asking);

test("restarting into the update asks first when it would end something, and Not now keeps it running", async context => {
  const it = await offered(context, it => { it.commands.app_update_check = () => ready; it.replies["agent-app-install"] = undefined; }), asked = () => it.app.updates.get().asking?.map(({ label }) => label);
  const install = (name: string) => void it.app.operations.run(`app:${name}`, { label: `Installing ${name}…`, failure: "x" }, ({ signal }) => it.app.bridge.request({ op: "agent-app-install", name }, { signal }));
  assert.equal(row(it).button, "Restart to update");
  install("codex");
  it.app.updateStep("update");
  await settle();
  assert.deepEqual(asked(), ["Installing codex"]);
  assert.deepEqual(applied(it), []);
  it.app.updates.keep();
  assert.deepEqual([it.app.updates.get().asking, it.state("app:codex")], [undefined, "running"]);
  it.app.updateStep("update");
  install("claude");
  confirm(it);
  await settle();
  assert.deepEqual([asked(), applied(it), it.state("app:codex")], [["Installing codex", "Installing claude"], [], "running"], "a yes counts for what was named, so it asks again");
  confirm(it);
  await settle();
  assert.deepEqual(it.asked.filter(item => item.body.op === "agent-app-install").map(item => item.stopped), [true, true], "what it named is cancelled");
  assert.deepEqual([it.state("app:codex"), it.state("app:claude"), applied(it)], [undefined, undefined, [{ explicit: true }]]);
  await it.emit("desktop-update", { phase: "installing", version: NEXT });
  assert.deepEqual([it.app.operations.of("update")?.way, it.app.operations.of("update")?.label], ["leave", `Installing Cotal ${NEXT}…`], "past this point it goes on by itself");
});

test("the restart waits until what it cancelled has ended, asks about what started meanwhile, and can be cancelled itself", async context => {
  const it = await offered(context, it => { it.commands.app_update_check = () => ready; }), ends: (() => void)[] = [];
  const slow = (key: string) => void it.app.operations.run(key, { label: `${key}…`, failure: "x" }, ({ signal }) => new Promise((_, reject) => { ends.push(() => reject(signal.reason)); }));
  slow("app:codex");
  await it.app.updates.restart();
  confirm(it);
  await settle();
  assert.deepEqual([it.state("app:codex"), it.state("update"), applied(it)], ["stopping", "running", []]);
  slow("app:pi");
  ends[0]!();
  await settle();
  assert.deepEqual([it.state("update"), it.app.updates.get().asking?.map(({ key }) => key), applied(it), it.state("app:pi")], [undefined, ["app:pi"], [], "running"]);
  confirm(it);
  await settle();
  it.app.operations.end("update");
  await settle();
  ends[1]!();
  await settle();
  assert.deepEqual([it.state("update"), applied(it)], [undefined, []]);
});

test("a yes is for the run that was named, and not for another one that took its row meanwhile", async context => {
  const it = await offered(context, it => { it.commands.app_update_check = () => ready; }), ends: (() => void)[] = [];
  const slow = (label: string) => void it.app.operations.run("app:codex", { label, failure: "x" }, ({ signal }) => new Promise<void>((resolve, reject) => { ends.push(resolve); signal.addEventListener("abort", () => reject(signal.reason)); }));
  slow("Installing Codex…");
  await it.app.updates.restart();
  const { asking } = it.app.updates.get();
  assert.deepEqual(asking?.map(({ label }) => label), ["Installing Codex"]);
  ends[0]!();
  await settle();
  // The clock stands still, so both runs began at the same moment.
  slow("Signing in to Codex…");
  void it.app.updates.restart(asking);
  await settle();
  assert.deepEqual([it.state("app:codex"), it.app.updates.get().asking?.map(({ label }) => label), applied(it)], ["running", ["Signing in to Codex"], []]);
});

test("Try again after a failed update opens the question, and pressing it twice is no answer to it", async context => {
  const it = await offered(context, it => {
    it.commands.app_update_check = () => ready;
    it.commands.app_update_receipt = () => ({ attempt: "6", taken: "startup", result: { schema: 1, from: "0.229.0", target: NEXT, reopen: true, phase: "failed", reason: "Setup code 24: a program still runs." } });
  }, "win32");
  void it.app.operations.run("app:codex", { label: "Installing Codex…", failure: "x" }, () => new Promise(() => {}));
  const { ended } = it.app.update();
  assert.equal(ended?.action?.label, "Try again");
  for (let i = 0; i < 2; i++) { it.app.updateStep(ended!.action!.step); await settle(); }
  assert.deepEqual([it.app.updates.get().asking?.map(({ label }) => label), it.state("app:codex"), applied(it)], [["Installing Codex"], "running", []]);
});

/** Only what the window does: whether the app waits for its helpers is measured by the native update checks. */
test("the window asks Windows to replace the app without waiting for a list of agent apps that is still open", async context => {
  const it = await offered(context, it => { it.commands.app_update_check = () => ready; }, "win32");
  it.replies["agent-apps"] = undefined;
  void it.app.apps.load().catch(() => undefined);
  await settle();
  assert.equal(it.last("agent-apps").answered, false);
  it.app.updateStep("update");
  await settle();
  assert.deepEqual([it.last("agent-apps").answered, applied(it)], [false, [{ explicit: true }]]);
});

test("with nothing running the restart needs no question", async context => {
  const it = await offered(context, it => { it.commands.app_update_check = () => ({ phase: "ready", version: NEXT }); });
  it.app.updateStep("update");
  await settle();
  assert.deepEqual([it.app.updates.get().asking, applied(it)], [undefined, [{ explicit: true }]]);
});

test("a waiting update installs by itself when the window closes, and not when that is switched off", async context => {
  for (const auto of [true, false]) await context.test(String(auto), async each => {
    const it = await offered(each, it => { it.replies["update-policy"] = { auto, notify: true }; }), tried = () => it.called("app_update_apply").length;
    assert.equal(tried(), auto ? 1 : 0, "once as the app opens");
    // Nothing is due on the clock now, so only the closing window can start it.
    await it.pass(1_000);
    assert.equal(tried(), auto ? 1 : 0);
    await it.emit("desktop-hidden");
    assert.deepEqual([tried(), it.called("app_update_apply").every(args => args.explicit === false)], [auto ? 2 : 0, true]);
  });
});

test("the choice is changed without waiting for anything else, and one that wasn't saved is said", async context => {
  const it = await offered(context);
  it.app.updateStep("update");
  await settle();
  it.replies["update-policy"] = request => ({ auto: request.auto ?? true, notify: true });
  await it.app.updates.setPolicy(false);
  assert.deepEqual([it.app.update().policy.on, it.state("update-policy"), it.state("update")], [false, undefined, "running"]);
  it.replies["update-policy"] = {};
  await it.app.updates.setPolicy(true);
  assert.deepEqual([it.app.update().policy.on, it.state("update-policy")], [false, "failed"]);
});

test("checking for updates can be left, and a second press starts no second check", async context => {
  let checks = 0;
  const it = await offered(context);
  it.commands.app_update_check = () => { checks++; return new Promise(() => {}); };
  void it.app.updates.check();
  void it.app.updates.check();
  await settle();
  assert.deepEqual([checks, row(it).summary], [1, "Checking for updates…"]);
  it.app.operations.end("update");
  await settle();
  assert.equal(it.state("update"), undefined);
});

test("Check now asks for the release at once, also while the choice about updates is still being read", async context => {
  const it = await offered(context), manual = () => it.called("app_update_check").filter(args => args.manual === true).length;
  it.replies["update-policy"] = undefined;
  await it.pass(61 * 60_000);
  assert.equal(it.last("update-policy").answered, false);
  assert.deepEqual([it.app.updates.get().checking, manual()], [false, 0]);
  void it.app.updates.check();
  await settle();
  assert.deepEqual([manual(), it.state("update")], [1, undefined]);
});

test("Check now looks again after a check that was already on its way", async context => {
  const it = await offered(context), answers: ((view: unknown) => void)[] = [];
  it.commands.app_update_check = () => new Promise(resolve => { answers.push(resolve); });
  await it.pass(61 * 60_000);
  void it.app.updates.check();
  await settle();
  assert.deepEqual(it.called("app_update_check").at(-1), { manual: false });
  answers[0]!(available);
  await settle();
  assert.deepEqual(it.called("app_update_check").at(-1), { manual: true });
  answers[1]!({ phase: "current", checkedAt: Date.now() });
  await settle();
  assert.deepEqual([it.state("update"), it.app.update().offer], [undefined, undefined]);
});

test("a copy that can't update itself offers its installer", async context => {
  const it = await started(context, undefined, it => {
    it.commands.app_update_check = () => ({ phase: "unconfigured" });
    it.replies["update-latest"] = { version: NEXT, checkedAt: Date.now() };
    it.replies["update-release"] = { assets: [] };
  });
  assert.deepEqual([it.app.update().offer?.text, row(it).button], [`Cotal ${NEXT} is available.`, "Download installer"]);
  it.app.updateStep("installer");
  await settle();
  assert.equal(it.called("open_browser").length, 1);
  assert.equal(it.app.updates.get().opened, "No installer for this computer is on this release. Opening its release page.");
  it.app.updates.dismiss();
  assert.equal(it.app.update().offer, undefined, "Not now is remembered for this version");
  assert.equal(row(it).button, "Download installer", "and Settings still offers it");
});

test("the tray shows a waiting version once and drops it when it is gone", async context => {
  const it = await offered(context);
  assert.deepEqual(it.called("set_update_notice").at(-1), { version: NEXT });
  it.commands.app_update_check = () => ({ phase: "current", checkedAt: Date.now() });
  await it.app.updates.check();
  assert.deepEqual(it.called("set_update_notice").at(-1), { version: null });
});

// After an update ------------------------------------------------------------------------------------------------------------------------------

const installed = { schema: 1, from: "0.229.0", target: VERSION, phase: "installed", reopen: true };

test("an installed update waits for its service and then says it is done", async context => {
  const it = await started(context, silent(), it => { it.commands.app_update_receipt = () => ({ attempt: "1", taken: "startup", result: installed }); });
  assert.equal(it.app.update().progress?.text, "Restarting the background service…");
  assert.equal(it.app.home.get().surface.title, "Cotal is updating");
  await it.pass(31_000);
  assert.match(it.app.update().progress!.text, /taking longer than usual/);
  it.status = working();
  await it.app.service.read();
  await settle();
  assert.deepEqual([it.app.update().progress, it.app.update().ended], [undefined, { text: `Updated to Cotal ${VERSION}.`, problem: false }]);
  assert.equal(it.app.home.get().surface.title, "This computer is connected");
});

test("an installed update is over on a computer without an agent app, and Home asks for one again", async context => {
  const bare = working({ managers: [host("acme", { connectors: [] })] });
  const it = await started(context, silent(), it => { it.commands.app_update_receipt = () => ({ attempt: "1", taken: "startup", result: installed }); });
  assert.equal(it.app.home.get().surface.title, "Cotal is updating");
  it.status = bare;
  await it.app.service.read();
  await settle();
  assert.deepEqual([it.app.update().progress, it.app.update().ended], [undefined, { text: `Updated to Cotal ${VERSION}.`, problem: false }]);
  assert.deepEqual([it.app.home.get().surface.title, it.app.home.get().surface.action?.label], ["Install an agent app", "Set up agent apps"]);
});

test("how an update ended can be put away, and the next outcome is shown again", async context => {
  let attempt = 1;
  const it = await started(context, undefined, it => { it.commands.app_update_receipt = () => ({ attempt: String(attempt), taken: "startup", result: installed }); });
  const shown = () => { const { ended } = it.app.update(), { read } = it.app.updates.get(); return ended?.text === read ? undefined : ended?.text; };
  assert.equal(shown(), `Updated to Cotal ${VERSION}.`);
  it.app.updates.putAway(shown()!);
  assert.equal(shown(), undefined);
  await it.app.updates.learn();
  assert.equal(shown(), undefined, "the same outcome stays away");
  attempt = 2;
  await it.app.updates.learn();
  assert.equal(shown(), `Updated to Cotal ${VERSION}.`);
});

test("an update isn't called done while nobody can tell whether its service is set up", async context => {
  const it = await started(context, refused("NOT_RUNNING"), it => {
    it.commands.app_update_receipt = () => ({ attempt: "5", taken: "startup", result: installed });
    it.replies.service = { availability: "unknown", identityKnown: false, agents: null, lines: null };
  });
  assert.equal(it.sent("service").length, 1, "what set it up is looked at once");
  assert.ok(it.app.update().progress);
  assert.doesNotMatch(it.app.update().ended?.text ?? "", /^Updated to/);
  await it.pass(31_000);
  assert.match(it.app.update().progress!.text, /taking longer than usual/);
  it.replies.service = { availability: "absent", identityKnown: true, agents: null, lines: null };
  await it.app.service.look();
  assert.deepEqual(it.app.update().ended, { text: `Updated to Cotal ${VERSION}.`, problem: false }, "no service is set up, so there is none to wait for");
});

test("a service the updater started and that never answered is offered a restart", async context => {
  const it = await started(context, silent(), it => {
    it.commands.app_update_check = () => ({ phase: "current", checkedAt: Date.now() });
    it.commands.app_update_receipt = () => ({ attempt: "2", taken: "startup", result: installed });
    it.commands.app_update_service_record = () => ({ target: VERSION, outcome: "started-unconfirmed", code: 23 });
  });
  assert.deepEqual([row(it).button, row(it).state], ["Restart background service", "service-not-confirmed"]);
  assert.deepEqual([it.app.home.get().surface.title, it.app.home.get().surface.action?.label], ["Cotal couldn't finish updating", "Restart background service"]);
});

test("an update stops waiting for a service only for as long as there is none", async context => {
  const it = await started(context, nothingSetUp(), it => { it.commands.app_update_receipt = () => ({ attempt: "6", taken: "startup", result: installed }); });
  assert.deepEqual([it.app.updates.get().noService, it.app.update().ended?.text], [true, `Updated to Cotal ${VERSION}.`]);
  it.status = silent();
  await it.app.service.read();
  assert.deepEqual([it.app.updates.get().noService, it.app.update().ended], [false, undefined], "one is set up after all, and it hasn't answered yet");
  assert.ok(it.app.update().progress);
});

test("a result that can't be read is asked for three times, then the person can ask again", async context => {
  const it = await started(context, undefined, it => { it.commands.app_update_receipt = () => new Error("The record is busy."); });
  assert.equal(it.app.updates.get().result, undefined, "once says nothing");
  await it.pass(60_000);
  await it.pass(60_000);
  assert.deepEqual([it.app.updates.get().result, row(it).button, it.app.update().ended?.action?.label], ["unknown", "Check again", "Check again"]);
  const reads = it.called("app_update_receipt").length, checks = it.called("app_update_check").length;
  it.commands.app_update_receipt = () => ({ attempt: "7", taken: "late", result: installed });
  it.app.updateStep("result");
  await settle();
  assert.deepEqual([it.called("app_update_receipt").length, it.called("app_update_check").length, applied(it)], [reads + 1, checks, []], "it only reads the result");
  assert.deepEqual([it.app.updates.get().result, it.app.update().ended], [undefined, { text: `Updated to Cotal ${VERSION}.`, problem: false }]);
});

test("a setup that ran while the window opened gives back what it kept from it", async context => {
  let held = true;
  const it = await started(context, undefined, it => { it.commands.app_update_receipt = () => held ? { deferred: "held" } : { attempt: "8", taken: "late", result: installed }; });
  assert.equal(it.app.update().progress?.text, "Installing Cotal…");
  const reads = it.sent("status").length;
  held = false;
  await it.pass(1_000);
  assert.deepEqual([it.app.update().progress, it.sent("status").length > reads], [undefined, true], "the service is read again at once");
});

test("a check that failed, or that nobody waited for, installs nothing by itself", async context => {
  const it = await offered(context), unasked = () => it.called("app_update_apply").filter(args => args.explicit === false).length, before = unasked();
  it.commands.app_update_check = () => new Error("the network is down");
  await it.app.updates.check();
  assert.deepEqual([it.state("update"), unasked()], ["failed", before]);
  let answer = (_: unknown) => {};
  it.commands.app_update_check = () => new Promise(resolve => { answer = resolve; });
  void it.app.updates.check();
  await settle();
  it.app.operations.end("update");
  answer(available);
  await settle();
  assert.equal(unasked(), before, "the person had left it");
});

test("opening Settings reads the choice about updates again", async context => {
  const it = await offered(context), reads = it.sent("update-policy").length;
  it.replies["update-policy"] = { auto: false, notify: true };
  it.app.open("settings");
  await settle();
  assert.deepEqual([it.sent("update-policy").length, it.app.update().policy.on], [reads + 1, false], "the terminal can change it too");
});

test("a move that turned out not to be needed looks for the update again", async context => {
  const it = await offered(context, it => { it.commands.app_update_check = () => ({ ...available, moveRequired: true }); it.commands.move_to_applications = () => new Error("MOVE_NOT_NEEDED: This copy isn't on a disk image."); });
  assert.equal(row(it).button, "Move to Applications");
  it.app.updateStep("move");
  await settle();
  assert.deepEqual([it.state("move"), row(it).button], ["failed", "Check again"]);
  const checks = it.called("app_update_check").length;
  it.commands.app_update_check = () => available;
  it.app.operations.again("move");
  await settle();
  assert.deepEqual([it.called("app_update_check").length, it.called("move_to_applications").length, it.state("move"), row(it).button], [checks + 1, 1, undefined, "Download update"]);
});

test("an app that opens in the tray counts as hidden from the start", async context => {
  const it = await offered(context);
  it.app.painted(false);
  assert.equal(it.app.facts.get().hidden, true);
  await it.emit("desktop-shown");
  assert.equal(it.app.facts.get().hidden, false);
});

test("an update that failed says why on Home and can be tried again there", async context => {
  const it = await offered(context, it => { it.commands.app_update_receipt = () => ({ attempt: "3", taken: "startup", result: { ...installed, target: NEXT, phase: "failed", reason: "Setup code 24: a program still runs." } }); }, "win32");
  const { ended } = it.app.update();
  assert.deepEqual([ended?.problem, ended?.action?.label], [true, "Try again"]);
  await it.emit("desktop-update", { phase: "installing", version: NEXT });
  assert.equal(it.app.update().ended, undefined, "a new try replaces the old outcome");
});

test("a version that setup took back can be tried again with one press, and a newer one is offered as usual", async context => {
  const LEFT_OUT = "It didn't work on this computer before, so Cotal doesn't install it by itself.", back = `The update to Cotal ${NEXT} didn't work, so Cotal went back to ${VERSION}.`;
  const receipt = { schema: 1, from: VERSION, target: NEXT, phase: "failed", reopen: true, reason: `Setup code 26: The update to Cotal ${NEXT} did not work, so Cotal ${VERSION} is installed again and its background service is running. What happened: Its background service did nothing for 2 minutes.` };
  const it = await offered(context, it => { it.commands.app_update_receipt = () => ({ attempt: "7", taken: "startup", result: receipt }); it.commands.app_update_check = () => ({ ...available, reason: LEFT_OUT }); }, "win32");
  let view = it.app.update();
  assert.deepEqual([view.ended?.text, view.ended?.problem, view.ended?.action?.label, view.offer], [back, true, "Try again", undefined], "one row on Home");
  assert.deepEqual([view.summary, view.action?.label, view.detail], [back, "Try again", receipt.reason]);
  it.app.updateStep("update");
  await settle();
  assert.deepEqual([applied(it), it.called("app_update_download").length], [[{ explicit: true }], 0], "that press downloads and installs it");
  await it.finish("app_update_apply", { ...available, reason: LEFT_OUT });
  // Without the result, which is told once, the version is there like any other and says why it stays.
  view = it.app.update();
  assert.deepEqual([view.ended, view.summary, view.offer?.text, view.action?.label], [undefined, `Version ${NEXT} is available. ${LEFT_OUT}`, `Version ${NEXT} is available. ${LEFT_OUT}`, "Download update"]);

  context.mock.timers.reset();
  const newer = await offered(context, it => { it.commands.app_update_receipt = () => ({ attempt: "8", taken: "startup", result: receipt }); it.commands.app_update_check = () => ({ phase: "available", version: "0.232.0" }); }, "win32");
  view = newer.app.update();
  assert.deepEqual([view.ended?.text, view.ended?.action, view.offer?.version, view.action?.label, view.before], [back, undefined, "0.232.0", "Download update", back]);
});

test("a check that finds nothing newer leaves the sentence that Cotal went back until it is put away, and drops another failure", async context => {
  for (const [code, stays] of [[26, true], [24, false]] as const) {
    context.mock.timers.reset();
    const it = await started(context, undefined, it => {
      it.commands.app_platform = () => "win32";
      it.commands.app_update_check = () => ({ phase: "current", checkedAt: 1_000 });
      it.commands.app_update_receipt = () => ({ attempt: "9", taken: "startup", result: { schema: 1, from: VERSION, target: NEXT, phase: "failed", reopen: true, reason: `Setup code ${code}: it didn't work.` } });
    });
    assert.ok(it.called("app_update_check").length > 0);
    const { ended } = it.app.update();
    assert.deepEqual([ended?.text, ended?.action], [stays ? `The update to Cotal ${NEXT} didn't work, so Cotal went back to ${VERSION}.` : undefined, undefined], "there is nothing to try again");
    if (ended) it.app.updates.putAway(ended.text);
  }
});

test("where setup couldn't go back, the row for the service that doesn't answer has the reason in its details", async context => {
  const reason = (more: string) => `Cotal ${VERSION} is installed. Its background service has not answered yet. Open Cotal to see when it is ready.${more}`;
  for (const [more, detail] of [[" Its background service did nothing for 2 minutes. Going back to Cotal 0.229.0 was not possible: node.exe of Cotal 0.229.0 changed.", true], ["", false]] as const) {
    context.mock.timers.reset();
    const it = await started(context, silent(), it => {
      it.commands.app_platform = () => "win32";
      it.commands.app_update_receipt = () => ({ attempt: "9", taken: "startup", result: { schema: 1, from: "0.229.0", target: VERSION, phase: "installed", reopen: true, outcome: "started-unconfirmed", code: 23, reason: reason(more) } });
    });
    const view = it.app.update();
    assert.deepEqual([view.state, view.detail], ["service-not-confirmed", detail ? reason(more) : undefined]);
  }
});

test("a cancelled install after a setup that stopped partway is no failure, and one that failed is", async context => {
  const partway = { ...installed, target: NEXT, phase: "failed", reason: "Setup code 25: some files were not replaced." };
  const it = await offered(context, it => { it.commands.app_update_receipt = () => ({ attempt: "4", taken: "late", result: partway }); }, "win32");
  it.status = refused("SETUP_INTERRUPTED");
  await it.app.service.read();
  it.app.updateStep("reinstall");
  await settle();
  await it.emit("desktop-update", { phase: "downloading", version: NEXT, downloaded: 5, total: 10 });
  assert.equal(it.app.operations.of("update")?.way, "cancel");
  it.app.operations.end("update");
  await settle();
  assert.equal(it.called("app_update_cancel").length, 1);
  await it.finish("app_update_apply", available);
  assert.equal(it.state("update"), undefined);
  it.app.updateStep("reinstall");
  await settle();
  await it.finish("app_update_apply", { phase: "failed", version: NEXT, reason: "The file didn't match." });
  assert.deepEqual([it.state("update"), (it.app.operations.of("update")?.error as Error).message], ["failed", "The file didn't match."]);
});

test("after a setup that stopped partway, a try that fails says why, and Home says how things stand again", async context => {
  const partway = { ...installed, target: NEXT, phase: "failed", reason: "Setup code 25: some files were not replaced." }, offline = "Cotal couldn't reach the update server. Nothing was installed.";
  let answer = (_view: unknown): void => {};
  const it = await offered(context, it => {
    it.commands.app_update_receipt = () => ({ attempt: "4", taken: "late", result: partway });
    it.commands.app_update_check = args => args.manual ? new Promise(resolve => { answer = resolve; }) : { phase: "failed", reason: offline };
  }, "win32");
  it.status = refused("SETUP_INTERRUPTED");
  await it.app.service.read();
  const home = () => { const { title, description, action } = it.app.home.get().surface; return [title, description, action?.label]; };
  const stands = ["Cotal didn't finish updating", `Cotal ${NEXT} stopped partway through installing, so its background service is off. Install again finishes the update.`, "Install again"];
  assert.deepEqual(home(), stands);
  for (const _ of ["the first try", "and one more"]) {
    it.app.updateStep("reinstall");
    await settle();
    assert.deepEqual([it.state("update"), home()[1]], ["running", "Checking for the update…"]);
    answer({ phase: "failed", reason: offline });
    await settle();
    const { failure, error } = it.app.operations.of("update")!;
    assert.deepEqual([it.state("update"), failureOf(error, failure).title, failureOf(error, failure).text], ["failed", "The update wasn't installed", offline]);
    assert.deepEqual(home(), stands);
  }
});

test("Linux: a copy no package installed keeps its choice to be told about new versions", async context => {
  const status = (notify: boolean) => ({ channel: "desktop", current: VERSION, lastResult: "current", automatic: true, notify });
  const it = await started(context, undefined, it => {
    it.commands.app_platform = () => "linux";
    it.replies.about = { version: VERSION, machine: "studio", platform: "linux", arch: "x64", memoryBytes: 16 * 1024 ** 3 };
    it.commands.app_update_check = () => ({ phase: "unconfigured" });
    it.status = working({ update: status(true) });
    it.replies["update-settings"] = request => { it.status = working({ update: status(request.notify === true) }); return it.status as Record<string, unknown>; };
  }), choice = () => { const { label, on, known } = it.app.update().policy; return [label, on, known]; };
  assert.deepEqual(choice(), ["Notify me about updates", true, true]);
  await it.app.updates.setPolicy(false);
  assert.deepEqual([choice(), it.state("update-policy"), it.app.updates.get().unconfirmed], [["Notify me about updates", false, true], undefined, undefined]);
  assert.deepEqual(it.sent("update-settings"), [{ op: "update-settings", notify: false }], "the background service keeps that choice");
  // It was saved, and the answer got lost.
  it.replies["update-settings"] = request => { it.status = working({ update: status(request.notify === true) }); return refused("OPERATION_UNKNOWN", { message: "Nobody saw the end." }); };
  await it.app.updates.setPolicy(true);
  assert.deepEqual([choice()[1], it.state("update-policy")], [false, "failed"]);
  const now = it.status;
  it.status = silent();
  it.app.operations.again("update-policy");
  await settle();
  const checks = (why: string) => { const { state, error, failure } = it.app.operations.of("update-policy")!; assert.deepEqual([state, failureOf(error, failure).next], ["failed", "check"], why); };
  checks("a service that doesn't answer settles nothing, and the button still looks");
  it.status = working({ update: { channel: "desktop", current: VERSION, automatic: false, lastResult: "starting" } });
  it.app.operations.again("update-policy");
  await settle();
  checks("neither does one that hasn't read it yet");
  it.status = now;
  it.app.operations.again("update-policy");
  await settle();
  assert.deepEqual([choice(), it.state("update-policy"), it.sent("update-settings").length], [["Notify me about updates", true, true], undefined, 2]);
});

test("the choice to be told is saved also where nobody knows the other one", async context => {
  const it = await started(context, working({ update: { channel: "desktop", current: VERSION, lastResult: "current", notify: true } }), it => {
    it.commands.app_update_check = () => ({ phase: "unconfigured" });
    it.replies["update-policy"] = request => request.notify === undefined ? refused("OPERATION_FAILED", { message: "The settings can't be read." }) : { notify: request.notify };
  });
  assert.deepEqual([it.app.updates.get().auto, it.app.update().policy.on], ["unreadable", true]);
  await it.app.updates.setPolicy(false);
  assert.deepEqual([it.state("update-policy"), it.app.update().policy.on, it.sent("update-policy").at(-1)], [undefined, false, { op: "update-policy", notify: false }]);
});

test("a choice that the answer leaves out is not known any more", async context => {
  const it = await offered(context, it => { it.replies["update-policy"] = request => request.auto === undefined ? { auto: true, notify: true } : { auto: request.auto }; });
  assert.deepEqual([it.app.updates.get().auto, it.app.updates.get().notify], [true, true]);
  await it.app.updates.setPolicy(false);
  assert.deepEqual([it.app.updates.get().auto, it.app.updates.get().notify, it.state("update-policy")], [false, undefined, undefined]);
});

test("the tray follows what the service says about updates", async context => {
  const update = (notify: boolean, latest = VERSION) => working({ update: { channel: "desktop", current: VERSION, latest, lastResult: "current", automatic: true, notify } }), tray = () => it.called("set_update_notice").at(-1);
  const it = await started(context, update(true), it => {
    it.commands.app_platform = () => "linux";
    it.replies.about = { version: VERSION, machine: "studio", platform: "linux", arch: "x64", memoryBytes: 16 * 1024 ** 3 };
    it.commands.app_update_check = () => ({ phase: "unconfigured" });
  });
  await it.say(update(true, NEXT));
  assert.deepEqual([it.app.update().offer?.version, tray()], [NEXT, { version: NEXT }]);
  const told = it.called("set_update_notice").length;
  await it.say(update(true, NEXT));
  assert.equal(it.called("set_update_notice").length, told, "the same version is told once");
  await it.say(update(false, NEXT));
  assert.deepEqual([it.app.update().offer, tray()], [undefined, { version: null }]);
});

test("a service that speaks all the time doesn't hold up the next check", async context => {
  const it = await offered(context), reads = it.called("app_update_receipt").length;
  for (let i = 0; i < 7; i++) { await it.pass(10_000); await it.say(working({ managers: [] })); }
  assert.equal(it.called("app_update_receipt").length, reads + 1, "once a minute, whatever is said meanwhile");
});

test("Linux: an install that the system made while the window was open is told within the minute", async context => {
  let receipt: object | null = null, view: object = available;
  const it = await offered(context, it => {
    it.commands.app_update_receipt = () => receipt;
    it.commands.app_update_check = () => view;
    it.replies["update-policy"] = { policy: "on", schedule: "scheduled", notify: true };
  }, "linux");
  assert.equal(row(it).state, "available");
  await it.say(working({ version: NEXT }));
  receipt = { ...installed, target: NEXT };
  view = ready;
  const checks = it.called("app_update_check").length;
  await it.pass(60_000);
  assert.deepEqual([row(it).state, row(it).button], ["reopen-app", undefined], row(it).summary);
  assert.match(row(it).summary, /Quit and open this app again to use the new version\.$/);
  assert.equal(it.called("app_update_check").length, checks + 1, "the new record starts one check");
  await it.pass(60_000);
  assert.equal(it.called("app_update_check").length, checks + 1, "the same record starts no other");
});

test("Linux: once the service runs the version that the system installed, the window reads at once how that update stands", async context => {
  let receipt: object | null = null, view: object = { phase: "idle" };
  const it = await offered(context, it => {
    it.commands.app_update_receipt = () => receipt;
    it.commands.app_update_check = () => view;
    it.replies["update-policy"] = { policy: "on", schedule: "scheduled", notify: true };
  }, "linux");
  const switched = working({ version: NEXT, generation: { state: "not-confirmed" } }), checks = it.called("app_update_check").length;
  receipt = { ...installed, target: NEXT, phase: "installing" };
  view = { phase: "installing", version: NEXT };
  await it.say(switched);
  assert.equal(it.app.update().progress?.text, `Installing Cotal ${NEXT}…`, "the updater still waits for the service");
  assert.equal(it.called("app_update_check").length, checks + 1);
  await it.say(switched);
  assert.equal(it.called("app_update_check").length, checks + 1, "the same version is no news");
  receipt = { ...installed, target: NEXT };
  view = ready;
  await it.pass(1_000);
  assert.match(row(it).summary, /^Cotal 0\.231\.0 is installed\. Quit and open this app again to use the new version\.$/);
  assert.equal(it.app.update().older, undefined);
});

test("Linux: Check again reads the current view after recovering the first receipt", async context => {
  let receipt: object | Error = new Error("The result is busy.");
  const it = await offered(context, it => {
    it.commands.app_update_receipt = () => receipt;
    it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
  }, "linux");
  await it.pass(60_000);
  await it.pass(60_000);
  await it.say(working({ version: NEXT }));
  assert.equal(row(it).button, "Check again");
  const checks = it.called("app_update_check").length;
  await it.app.updates.again();
  assert.equal(it.called("app_update_check").length, checks, "without a new receipt the check is not due");
  receipt = { ...installed, target: NEXT };
  it.commands.app_update_check = () => {
    assert.equal(it.app.operations.busy("update"), false, "the result operation has ended");
    return ready;
  };
  await it.app.updates.again();
  assert.deepEqual(it.called("app_update_check").slice(checks), [{ manual: false }]);
  assert.deepEqual([row(it).state, row(it).button], ["reopen-app", undefined]);
});

test("Linux: a background snapshot does not clear a failed Check now", async context => {
  const current = { phase: "current" };
  const it = await offered(context, it => {
    it.commands.app_update_check = ({ manual }) => manual ? new Error("The request lost its answer.") : current;
    it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
  }, "linux");
  assert.equal(row(it).summary, "You are up to date.");
  await it.app.updates.check();
  assert.equal(row(it).summary, "Cotal couldn’t check for updates.");
  const checks = it.called("app_update_check").length;
  await it.pass(5 * 60_000);
  assert.deepEqual(it.called("app_update_check").slice(checks), [{ manual: false }]);
  assert.equal(row(it).summary, "Cotal couldn’t check for updates.");
  it.commands.app_update_check = () => current;
  await it.app.updates.check();
  assert.equal(row(it).summary, "You are up to date.", "a successful manual check clears its failure");
});

test("Linux: a check that the system refuses says so in plain words, also when it was pressed before the updater had answered once", async context => {
  let first = (_: object): void => {};
  const it = await offered(context, it => {
    it.commands.app_update_check = ({ manual }) => manual ? new Error("request-unconfirmed") : new Promise(resolve => { first = resolve; });
    it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
  }, "linux");
  assert.equal(it.app.updates.get().app, undefined, "control: nothing has answered yet");
  const checked = it.app.updates.check();
  await settle();
  assert.deepEqual(it.called("app_update_check"), [{ manual: false }], "the first answer comes first");
  first({ phase: "current", checkedAt: 1_000 });
  await settle();
  await checked;
  assert.deepEqual([row(it).summary, it.state("update")], ["Cotal couldn\u2019t check for updates.", undefined]);
  await it.pass(5 * 60_000);
  first({ phase: "current", checkedAt: 2_000 });
  await settle();
  assert.equal(row(it).summary, "You are up to date.");
});

test("Linux: a failed Check now is over once a newer check is there", async context => {
  for (const [checkedAt, says] of [[1_000, "Cotal couldn\u2019t check for updates."], [2_000, "You are up to date."]] as const) {
    context.mock.timers.reset();
    let current: object = { phase: "current", checkedAt: 1_000 };
    const it = await offered(context, it => {
      it.commands.app_update_check = ({ manual }) => manual ? new Error("The request lost its answer.") : current;
      it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
    }, "linux");
    await it.app.updates.check();
    assert.equal(row(it).summary, "Cotal couldn\u2019t check for updates.");
    current = { phase: "current", checkedAt };
    const checks = it.called("app_update_check").length;
    await it.pass(5 * 60_000);
    assert.equal(it.called("app_update_check").length, checks + 1);
    assert.equal(row(it).summary, says, `checked at ${checkedAt}`);
  }
});

test("Linux: a failed switch is over once the choice has been read again", async context => {
  let read: object = refused("OPERATION_FAILED", { message: "Nobody could read it." });
  const it = await offered(context, it => { it.replies["update-policy"] = request => request.auto === undefined ? read as Record<string, unknown> : refused("OPERATION_UNKNOWN", { message: "Nobody saw the end." }); }, "linux");
  await it.app.updates.setPolicy(true);
  const lost = "Cotal couldn\u2019t confirm whether automatic updates are on.";
  assert.equal(row(it).summary, lost);
  await it.app.updates.reread();
  assert.deepEqual([row(it).summary, it.app.update().policy.known], [lost, false], "a reading that failed says nothing");
  read = { policy: "unknown", schedule: "unread" };
  await it.app.updates.reread();
  assert.deepEqual([row(it).summary, it.app.update().policy.known], [lost, false], "neither does one that doesn't know");
  read = { policy: "on", schedule: "scheduled" };
  await it.app.updates.reread();
  assert.deepEqual([it.app.updates.get().unconfirmed, it.app.update().policy.on], [undefined, true]);
  assert.match(row(it).summary, new RegExp(`Cotal ${NEXT} is available`));
});

test("Linux: a failed update is over once the updater shows how it stands", async context => {
  const lost = "Cotal couldn\u2019t confirm whether the update started.";
  for (const [what, shown, over] of [
    ["the same offer", available, false],
    ["the same offer, checked again", { ...available, checkedAt: 5_000 }, false],
    ["a check that runs", { phase: "installing" }, false],
    ["the update that runs", { phase: "installing", version: NEXT }, true],
    ["a failure", { phase: "failed", version: NEXT, reason: "busy" }, true],
    ["a pause", { ...available, installPause: "paused" }, true],
    ["a newer version", { phase: "available", version: "0.232.0" }, true],
    ["the installed update", ready, true],
  ] as const) {
    context.mock.timers.reset();
    let view: object = available;
    const it = await offered(context, it => {
      it.commands.app_update_check = () => view;
      it.commands.app_update_apply = () => { view = shown; return new Error("request-unconfirmed"); };
      it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
    }, "linux");
    await it.app.updates.update();
    assert.deepEqual([it.called("app_update_apply").length, it.app.updates.get().app?.phase], [1, shown.phase], what);
    assert.equal(it.app.updates.get().unconfirmed, over ? undefined : lost, what);
    assert.equal(row(it).summary === lost, !over, `${what}: ${row(it).summary}`);
  }
});

test("Linux: a failure that came before the answer got lost is said", async context => {
  const failed = { phase: "failed", version: NEXT, reason: "busy" };
  let view: object = available, lose = (_: Error): void => {};
  const it = await offered(context, it => {
    it.commands.app_update_check = () => view;
    it.commands.app_update_apply = () => new Promise((_, reject) => { lose = reject; });
    it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
  }, "linux");
  it.app.updateStep("update");
  await settle();
  view = failed;
  await it.emit("desktop-update", failed);
  lose(new Error("request-unconfirmed"));
  await settle();
  assert.deepEqual([it.state("update"), row(it).summary], [undefined, "Another software update was running, so Cotal didn\u2019t update."]);
});

test("Linux: a failed update is over once its result arrives", async context => {
  let receipt: object | null = null;
  const it = await offered(context, it => {
    it.commands.app_update_receipt = () => receipt;
    it.commands.app_update_apply = () => new Error("request-unconfirmed");
    it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
  }, "linux");
  await it.app.updates.update();
  await it.pass(60_000);
  assert.equal(row(it).summary, "Cotal couldn\u2019t confirm whether the update started.", "nothing new was said meanwhile");
  receipt = { ...installed, target: NEXT };
  await it.pass(60_000);
  assert.equal(it.app.updates.get().unconfirmed, undefined);
});

test("Linux: a successful background snapshot clears an earlier background failure", async context => {
  let answer: object | Error = { phase: "idle" };
  const it = await offered(context, it => {
    it.commands.app_update_receipt = () => ({ ...installed, target: NEXT });
    it.commands.app_update_check = () => answer;
    it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
    it.status = working({ version: NEXT });
  }, "linux");
  answer = new Error("The snapshot lost its answer.");
  await it.pass(5 * 60_000);
  assert.equal(row(it).summary, "Cotal couldn’t check for updates.");
  answer = ready;
  await it.pass(5 * 60_000);
  assert.equal(it.app.updates.get().unconfirmed, undefined);
  assert.equal(row(it).state, "reopen-app");
});

test("Linux: an offer stays visible until the updater corroborates the receipt", async context => {
  let receipt: object | null = null;
  const it = await offered(context, it => {
    it.commands.app_update_receipt = () => receipt;
    it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
    it.status = working({ version: NEXT });
  }, "linux");
  assert.equal(it.app.update().older?.action?.label, "Check for updates");
  const installing = it.app.updates.update();
  await settle();
  assert.equal(row(it).button, "Update", "the package is still only an offer");
  assert.equal(it.app.update().older?.action, undefined);
  const checks = it.called("app_update_check").length;
  receipt = { ...installed, target: NEXT };
  await it.pass(60_000);
  assert.equal(it.state("update"), "running");
  assert.equal(it.called("app_update_check").length, checks, "the background check is still blocked by the operation");
  assert.deepEqual([row(it).state, row(it).button], ["available", "Update"]);
  await it.finish("app_update_apply", ready);
  await installing;
  assert.deepEqual([row(it).state, row(it).button], ["reopen-app", undefined]);
});

test("Linux: the first check in progress is read again on the next progress tick", async context => {
  let answer: object = { phase: "installing" };
  const it = await offered(context, it => {
    it.commands.app_update_receipt = () => ({ ...installed, target: NEXT });
    it.commands.app_update_check = () => answer;
    it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
    it.status = working({ version: NEXT });
  }, "linux");
  assert.equal(it.app.update().progress?.text, "Checking for updates…");
  const checks = it.called("app_update_check").length;
  answer = { phase: "installing", version: "0.232.0" };
  await it.pass(1_000);
  assert.equal(it.called("app_update_check").length, checks + 1);
  assert.equal(it.app.update().progress?.text, "Installing Cotal 0.232.0…");
  await it.pass(1_000);
  assert.equal(it.called("app_update_check").length, checks + 1, "a named install keeps its ordinary check interval");
});

test("an install that failed by itself says so once, and another failure than the one shown is said as well", async context => {
  for (const [name, pushed, came, says] of [
    ["the same", "The file didn't match.", "The file didn't match.", [1, undefined]],
    ["another", "The file didn't match.", "The disk is full.", [1, "The disk is full."]],
    ["one without a reason", undefined, "The disk is full.", [0, "The disk is full."]],
  ] as const) {
    context.mock.timers.reset();
    const held: { fail?: (error: Error) => void } = {};
    const it = await started(context, undefined, it => {
      it.commands.app_update_check = () => ready;
      it.commands.app_update_apply = () => new Promise((_, reject) => { held.fail = reject; });
    });
    assert.deepEqual([it.called("app_update_apply"), held.fail !== undefined], [[{ explicit: false }], true], "the install runs by itself");
    await it.emit("desktop-update", { phase: "failed", version: NEXT, reason: pushed });
    held.fail!(new Error(came));
    await settle();
    assert.deepEqual([row(it).summary.match(/The file didn't match/g)?.length ?? 0, it.app.updates.get().failed], says, `${name}: ${row(it).summary}`);
  }
});

test("Linux: Cancel in the password question says that the request didn't start, and the next press takes that back", async context => {
  let ends: Array<(error?: Error) => void> = [];
  const asks = () => new Promise((done, lose) => ends.push(error => error ? lose(error) : done({ ...available, phase: "installing", policy: "off" })));
  const it = await offered(context, it => {
    it.commands.app_update_check = () => ({ ...available, policy: "off" });
    it.commands.app_update_apply = asks;
    it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
  }, "linux");
  const refused = "The update didn’t start. If the system asks for a password, it needs an administrator’s.", offer = row(it).summary;
  const press = async () => { it.app.updateStep("update"); await settle(); };
  const end = async (error?: Error) => { const [last] = ends; ends = []; last!(error); await settle(); };
  await press();
  await end(new Error("request-refused"));
  assert.deepEqual([row(it).summary, row(it).button, it.app.update().offer?.text], [refused, "Update", refused]);
  await press();
  assert.deepEqual([it.state("update"), row(it).summary], ["running", offer], "the old sentence is gone while the system asks again");
  await end(new Error("request-refused"));
  assert.equal(row(it).summary, refused);
  await press();
  await end();
  assert.equal(it.app.updates.get().unconfirmed, undefined);

  it.replies["update-policy"] = new Lost("request-refused");
  await it.app.updates.setPolicy(true);
  assert.deepEqual([it.app.updates.get().unconfirmed, it.app.update().policy.on], ["This change to automatic updates didn’t start. If the system asks for a password, it needs an administrator’s.", false]);
});

test("Linux: the system updater's own words and choices are used", async context => {
  const it = await offered(context, it => {
    it.commands.app_update_check = () => ({ ...available, policy: "off" });
    it.replies["update-policy"] = { policy: "off", schedule: "scheduled", notify: true };
  }, "linux");
  assert.deepEqual([row(it).button, it.app.update().policy.on, it.app.update().policy.description], ["Update", false, "Cotal checks for updates automatically."]);
  it.app.updateStep("update");
  await settle();
  assert.equal(it.state("update"), "running");
  await it.finish("app_update_apply", { phase: "failed", reason: "busy", version: NEXT, policy: "off" });
  assert.deepEqual([it.state("update"), row(it).summary], [undefined, "Another software update was running, so Cotal didn’t update."]);
  it.replies["update-policy"] = { policy: "off", schedule: "scheduled" };
  await it.app.updates.setPolicy(true);
  assert.equal(row(it).summary, "Cotal couldn’t confirm whether automatic updates are on.", "a choice the updater did not take is never shown as made");
  assert.equal(it.app.update().policy.on, false);
});
