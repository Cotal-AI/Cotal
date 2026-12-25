/** Updating from the window: what runs beside the rest of it, what can be stopped, and what goes on by itself. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { refused, settle, silent, started, VERSION, working, type Stage } from "./stage.ts";

const NEXT = "0.231.0", MB = 1024 ** 2;
const available = { phase: "available", version: NEXT };
/** A copy that can update itself, with a new version out. The answer to each step of the updater is the test's to give. */
async function offered(context: TestContext, prepare?: (it: Stage) => void, platform = "darwin"): Promise<Stage & { finish: (command: string, view: unknown) => Promise<void> }> {
  const waiting = new Map<string, (view: unknown) => void>();
  const it = await started(context, undefined, it => {
    it.commands.app_platform = () => platform;
    it.replies.about = { version: VERSION, machine: "studio", platform, arch: "x64", memoryBytes: 16 * 1024 ** 3 };
    it.commands.app_update_check = () => available;
    for (const command of ["app_update_download", "app_update_apply"]) it.commands[command] = args => args.explicit === false ? available : new Promise(resolve => { waiting.set(command, resolve); });
    prepare?.(it);
  });
  return Object.assign(it, { finish: async (command: string, view: unknown) => { waiting.get(command)!(view); await settle(); } });
}
const row = (it: Stage) => { const { summary, action, check, state } = it.app.update(); return { summary, button: action?.label, check, state }; };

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

test("restarting into the update asks first when it would end something, and Not now keeps it running", async context => {
  const it = await offered(context, it => { it.commands.app_update_check = () => ({ phase: "ready", version: NEXT }); it.replies["agent-app-install"] = undefined; });
  assert.equal(row(it).button, "Restart to update");
  void it.app.operations.run("app:codex", { label: "Installing Codex…", failure: "x" }, ({ signal }) => it.app.bridge.request({ op: "agent-app-install", name: "codex" }, { signal }));
  it.app.updateStep("update");
  await settle();
  assert.deepEqual(it.app.updates.get().asking, ["Installing Codex"]);
  assert.deepEqual(it.called("app_update_apply"), []);
  it.app.updates.keep();
  assert.deepEqual([it.app.updates.get().asking, it.state("app:codex")], [undefined, "running"]);
  it.app.updateStep("update");
  void it.app.updates.restart();
  await settle();
  assert.deepEqual(it.called("app_update_apply"), [{ explicit: true }]);
  await it.emit("desktop-update", { phase: "installing", version: NEXT });
  assert.deepEqual([it.app.operations.of("update")?.way, it.app.operations.of("update")?.label], ["leave", `Installing Cotal ${NEXT}…`], "past this point it goes on by itself");
});

test("with nothing running the restart needs no question", async context => {
  const it = await offered(context, it => { it.commands.app_update_check = () => ({ phase: "ready", version: NEXT }); });
  it.app.updateStep("update");
  await settle();
  assert.deepEqual([it.app.updates.get().asking, it.called("app_update_apply")], [undefined, [{ explicit: true }]]);
});

test("a waiting update installs by itself when the window closes, and not when that is switched off", async context => {
  for (const auto of [true, false]) await context.test(String(auto), async each => {
    const it = await offered(each, it => { it.replies["update-policy"] = { auto, notify: true }; });
    const before = it.called("app_update_apply").length;
    await it.pass(11 * 60_000);
    await it.emit("desktop-hidden");
    assert.deepEqual([...new Set(it.called("app_update_apply").map(args => args.explicit))], auto ? [false] : []);
    assert.ok(auto ? it.called("app_update_apply").length > 0 : before === 0);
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

test("a service the updater started and that never answered is offered a restart", async context => {
  const it = await started(context, silent(), it => {
    it.commands.app_update_check = () => ({ phase: "current", checkedAt: Date.now() });
    it.commands.app_update_receipt = () => ({ attempt: "2", taken: "startup", result: installed });
    it.commands.app_update_service_record = () => ({ target: VERSION, outcome: "started-unconfirmed", code: 23 });
  });
  assert.deepEqual([row(it).button, row(it).state], ["Restart background service", "service-not-confirmed"]);
  assert.deepEqual([it.app.home.get().surface.title, it.app.home.get().surface.action?.label], ["Cotal couldn't finish updating", "Restart background service"]);
});

test("an update that failed says why on Home and can be tried again there", async context => {
  const it = await offered(context, it => { it.commands.app_update_receipt = () => ({ attempt: "3", taken: "startup", result: { ...installed, target: NEXT, phase: "failed", reason: "Setup code 24: a program still runs." } }); }, "win32");
  const { ended } = it.app.update();
  assert.deepEqual([ended?.problem, ended?.action?.label], [true, "Try again"]);
  await it.emit("desktop-update", { phase: "installing", version: NEXT });
  assert.equal(it.app.update().ended, undefined, "a new try replaces the old outcome");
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

test("Linux: a copy no package installed keeps its choice to be told about new versions", async context => {
  const it = await started(context, undefined, it => {
    it.commands.app_platform = () => "linux";
    it.replies.about = { version: VERSION, machine: "studio", platform: "linux", arch: "x64", memoryBytes: 16 * 1024 ** 3 };
    it.commands.app_update_check = () => ({ phase: "unconfigured" });
    it.replies["update-policy"] = request => ({ auto: true, notify: request.notify ?? true });
  }), choice = () => { const { label, on, known } = it.app.update().policy; return [label, on, known]; };
  assert.deepEqual(choice(), ["Notify me about updates", true, true]);
  await it.app.updates.setPolicy(false);
  assert.deepEqual([choice(), it.state("update-policy"), it.app.updates.get().unconfirmed], [["Notify me about updates", false, true], undefined, undefined]);
  assert.deepEqual(it.sent("update-policy").at(-1), { op: "update-policy", notify: false });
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
