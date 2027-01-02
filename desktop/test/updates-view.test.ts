/** What the update rows say and offer, for each way things can stand. No window needed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppUpdateReceipt } from "../src/app-update.ts";
import type { Facts } from "../src/state/context.ts";
import type { ServiceState } from "../src/state/service.ts";
import type { UpdatesState } from "../src/state/updates.ts";
import { updateView, type UpdateView } from "../src/updates-view.ts";
import { windowsPauseSummary, type UpdateStatus } from "../src/updates.ts";
import { VERSION, working } from "./stage.ts";

const NEXT = "0.231.0", OLD = "0.229.0";
const mac: Facts = { platform: "darwin", arch: "arm64", version: VERSION, hidden: false }, linux: Facts = { ...mac, platform: "linux", arch: "x64" }, windows: Facts = { ...mac, platform: "win32", arch: "x64" };
const ready = (more: Record<string, unknown> = {}): ServiceState => ({ phase: "ready", reading: 1, overdue: false, status: working(more) });
const phase = (phase: ServiceState["phase"], more: Partial<ServiceState> = {}): ServiceState => ({ phase, reading: 1, overdue: false, ...more });
const view = (updates: Partial<UpdatesState>, facts: Facts = mac, service: ServiceState = ready()): UpdateView =>
  updateView({ updates: { auto: true, checking: false, finished: false, noService: false, slow: false, ...updates }, facts, service, busy: false });
const buttons = ({ action, fallback, check }: UpdateView) => [action?.label, fallback?.label, check];
const installed: AppUpdateReceipt = { schema: 1, from: OLD, target: VERSION, phase: "installed", reopen: true };

test("a failed update offers the installer beside the next try", () => {
  const failed = view({ app: { phase: "failed", version: NEXT, reason: "The file didn't match." } });
  assert.deepEqual(buttons(failed), ["Try again", "Download installer", "Check now"]);
  assert.deepEqual([failed.offer?.action?.label, failed.offer?.fallback?.label], ["Try again", "Download installer"]);
  assert.deepEqual(buttons(view({ app: { phase: "download-failed", version: NEXT } })), ["Retry download", "Download installer", undefined]);
  assert.equal(view({ app: { phase: "available", version: NEXT } }).fallback, undefined, "nothing failed yet");
  assert.equal(view({ app: { phase: "failed", version: VERSION } }).fallback, undefined, "this version is here already");
});

test("a release that is still being prepared keeps the installer of the version found before", () => {
  assert.equal(view({ app: { phase: "preparing", version: NEXT } }).action?.label, "Download installer");
  assert.equal(view({ app: { phase: "preparing", version: VERSION } }).action, undefined);
  assert.equal(view({ app: { phase: "preparing" } }).action, undefined);
});

test("the check keeps its name while it runs, and a check nobody asked for says what it failed with", () => {
  const app = { phase: "available", version: NEXT } as const;
  assert.deepEqual([view({ app, checking: true }).summary, view({ app, checking: true }).check], ["Checking for updates…", "Check now"]);
  assert.match(view({ app, failed: "the network is down" }).summary, /^Desktop update failed: the network is down\. Version 0\.231\.0 is available\./);
});

test("nobody is told of a new version before it is known that they want to be", () => {
  const release = { version: NEXT, checkedAt: 1 }, app = { phase: "unconfigured" } as const;
  assert.equal(view({ app, release }).offer, undefined, "not read yet");
  assert.equal(view({ app, release, notify: false }).offer, undefined);
  assert.equal(view({ app, release, notify: true }).offer?.text, `Cotal ${NEXT} is available.`);
  assert.equal(view({ app, release }).action?.label, "Download installer", "Settings offers it in every case");
  const known = (notify?: boolean) => ready({ update: { channel: "desktop", current: VERSION, lastResult: "current", automatic: true, ...(notify === undefined ? {} : { notify }) } });
  assert.deepEqual([undefined, false, true].map(notify => view({ app, release: { version: NEXT, checkedAt: Date.now() } }, linux, known(notify)).offer?.version), [undefined, undefined, NEXT], "on Linux the service keeps that choice");
});

test("only a version that has an installer is offered to a copy that can't update itself", () => {
  const app = { phase: "unconfigured" } as const, npm = ready({ update: { channel: "npm", current: VERSION, latest: NEXT, lastCheck: "2026-12-24T09:00:00.000Z", lastResult: "current", automatic: true } });
  for (const facts of [windows, mac]) {
    assert.equal(view({ app }, facts, npm).lastCheck, "Not checked yet", "the service's check isn't this copy's");
    const at = (release?: UpdatesState["release"]) => { const { offer, action, summary } = view({ app, notify: true, ...(release ? { release } : {}) }, facts, npm); return [offer?.version, action?.label, summary]; };
    assert.deepEqual(at(), [undefined, undefined, `Version ${VERSION}`], "the service knows of a newer one, and this copy hasn't looked yet");
    assert.deepEqual(at({ version: VERSION, checkedAt: 1 }), [undefined, undefined, "You are up to date."], "its installer isn't out yet");
    assert.deepEqual(at({ failure: "no", checkedAt: 1 }), [undefined, undefined, "The update check failed."]);
    assert.deepEqual(at({ version: NEXT, checkedAt: 1 }), [NEXT, "Download installer", `Version ${NEXT} is available.`]);
  }
});

test("what the background service's own install led to is said, with the one thing that helps", () => {
  const app = { phase: "unconfigured" } as const;
  const after = (installResult?: Record<string, unknown>, more: Record<string, unknown> = {}) => view({ app, notify: true }, linux, ready({ update: { channel: "npm", current: VERSION, latest: NEXT, lastCheck: "2026-12-24T09:00:00.000Z", lastResult: "the installer's own words", automatic: true, notify: true, ...(installResult ? { installResult } : {}), ...more } }));
  const stopped = after({ kind: "stopped", version: NEXT }), partway = after({ kind: "setup-incomplete", version: NEXT }), retry = after({ kind: "retry", version: NEXT });
  assert.deepEqual([stopped, partway, retry].map(item => item.action?.step), ["release", "finish-setup", undefined]);
  assert.match(stopped.summary, /won't try this version again/);
  assert.match(partway.summary, /is installed, but setup didn't finish/);
  assert.match(retry.summary, /It will try again/);
  assert.deepEqual([stopped.detail, stopped.offer?.action], ["the installer's own words", undefined]);
  assert.deepEqual(after().action?.step, "installer");
  assert.deepEqual([after().policy.label, after().policy.on, after(undefined, { automatic: false }).policy.on], ["Install updates automatically", true, false], "a service from npm updates itself, so that is the choice");
});

test("Settings explains a Windows service pause without offering a command", () => {
  const service: UpdateStatus = { channel: "npm", current: VERSION, latest: NEXT, automatic: false, lastResult: "updating" };
  assert.equal(windowsPauseSummary({ ...service, windowsPause: { version: NEXT } }),
    `The automatic update to ${NEXT} was interrupted. Automatic updates for the background service are paused. Restart the computer to resume them.`);
  assert.match(windowsPauseSummary({ ...service, lastResult: "The last automatic update was interrupted. Restart the computer or run `cotal update` to clear it." })!, /Restart the computer to resume them\.$/);
  assert.equal(windowsPauseSummary({ ...service, lastResult: "Windows automatic update interruption cleared" }), undefined);
  assert.equal(windowsPauseSummary({ ...service, lastResult: "global install failed: network" }), undefined);
});

test("on Linux an install that didn't work stays on Home, and the page says who has to help", () => {
  const app = { phase: "failed", reason: "download" } as const;
  assert.equal(view({ app, policy: "off", schedule: "scheduled" }, linux).ended, undefined, "nobody asked for that one here");
  const tried = view({ app, policy: "off", schedule: "scheduled", tried: true }, linux);
  assert.deepEqual([tried.ended?.problem, tried.ended?.text === tried.summary, tried.ended?.action !== undefined], [true, true, true]);
  const open = view({ app, policy: "off", schedule: "scheduled", tried: true, unconfirmed: "Cotal couldn’t confirm whether the update was installed." }, linux);
  assert.equal(open.ended?.text, "Cotal couldn’t confirm whether the update was installed.");
  assert.equal(view({ app: { phase: "current" }, policy: "off", schedule: "scheduled", tried: true }, linux).ended, undefined, "it worked after all");
});

test("an update whose end nobody can read says so on both pages and only reads again", () => {
  const unknown = view({ app: { phase: "current" }, result: "unknown" }), unreadable = view({ app: { phase: "current" }, result: "unreadable" });
  assert.deepEqual([unknown.action, unknown.check, unknown.ended?.action?.step], [{ step: "result", label: "Check again" }, undefined, "result"]);
  assert.deepEqual([unreadable.action, unreadable.check, unreadable.ended?.problem], [undefined, "Check now", true], "reading a record again that can't be read changes nothing");
});

test("a new service that never answered is started where it is stopped, and restarted where it hangs", () => {
  const receipt = { ...installed, outcome: "started-unconfirmed", code: 23 }, app = { phase: "current" } as const;
  assert.deepEqual([phase("stopped"), phase("silent")].map(service => view({ app, receipt }, windows, service).action?.label), ["Start background service", "Restart background service"]);
  assert.equal(view({ app, receipt }, windows, ready()).state, "current", "it answers now");
});

test("an update says nothing about a restart where nothing restarts the service", () => {
  const app = { phase: "current" } as const;
  for (const facts of [mac, linux, windows]) {
    const after = (at: ServiceState["phase"]) => view({ app, receipt: installed }, facts, phase(at));
    assert.deepEqual(after("stopped").ended, { text: `Updated to Cotal ${VERSION}.`, problem: false }, "the person stopped it");
    for (const at of ["problem", "setup-interrupted"] as const) assert.deepEqual(after(at).ended, { text: `Cotal ${VERSION} is installed.`, problem: false }, at);
    assert.equal(after("silent").progress?.text, "Restarting the background service…", "control: nobody stopped this one");
  }
});

test("Windows: Settings says how the last install failed, also before the first check is back", () => {
  const failed = (code: number, reason: string): AppUpdateReceipt => ({ ...installed, target: NEXT, phase: "failed", code, reason }), other = failed(21, "Setup code 21: the installer's own words."), agent = failed(20, "Setup code 20: the installer's own words.");
  const says = (receipt: AppUpdateReceipt, app: UpdatesState["app"], facts = windows) => { const { before, summary } = view({ app, receipt }, facts); return [before, summary]; };
  const FAILED = `Cotal ${NEXT} couldn't finish installing.`, blocked = /^Cotal 0\.231\.0 wasn't installed because an agent was using files it replaces\./;
  for (const app of [undefined, { phase: "checking" }, { phase: "idle" }, { phase: "available", version: NEXT }, { phase: "ready", version: NEXT }] as const) assert.equal(says(other, app)[0], FAILED, app?.phase ?? "nothing was checked yet");
  assert.match(says(agent, undefined)[0]!, blocked, "nothing was checked yet");
  assert.match(says(other, { phase: "ready", version: NEXT, reason: "Windows needs an administrator for this." })[1]!, /Windows needs an administrator for this\./, "what stands in the way now is said as well");
  for (const phase of ["idle", "checking"] as const) assert.match(says(agent, { phase })[1]!, blocked, "nothing newer is known yet, so the row itself says it");
  assert.equal(says(agent, { phase: "idle" })[0], undefined, "and only once");
  const [before, now] = says(agent, { phase: "preparing" });
  assert.match(before!, blocked);
  assert.doesNotMatch(now!, blocked, "once a check is back, what it found comes first");
  assert.match(says(agent, { phase: "failed", reason: "The network is down." })[0]!, blocked, "a check that couldn't run doesn't say why the install failed");
  // The updater keeps the version it found before, so each of these comes with one.
  const later = [[{ phase: "preparing", version: NEXT }, /still being prepared/], [{ phase: "failed", version: NEXT, reason: "The network is down." }, /The network is down\./], [{ phase: "download-failed", version: NEXT, reason: "The download was interrupted." }, /The download was interrupted\./]] as const;
  for (const [app, found] of later) {
    const [earlier, row] = says(agent, app);
    assert.match(row!, found, app.phase);
    assert.match(earlier!, blocked, `${app.phase}: and why the install before it failed`);
  }
  assert.equal(says(other, { phase: "failed", version: NEXT, reason: "The file didn't match." })[0], undefined, "the updater itself says what went wrong");
  assert.deepEqual([undefined, { phase: "idle" } as const].map(app => view({ app, receipt: other }, windows).detail), [other.reason, other.reason], "the installer's own words stand under Details");
  assert.equal(says(other, { phase: "available", version: NEXT }, mac)[0], undefined, "there the updater itself says what went wrong");
});

test("a service of another version has one row that says when it changes over", () => {
  const row = (service: Partial<ServiceState>, facts = mac, version = OLD) => view({ app: { phase: "current" } }, facts, { ...ready({ version }), ...service }).older;
  const own = { availability: "running", version: OLD, kind: "app", own: true, identityKnown: true, agents: [], lines: [] } as const;
  assert.equal(row({}, mac, VERSION), undefined);
  assert.match(row({})!.text, /^The background service still runs Cotal 0\.229\.0\. It changes over once no agent is running here\. Until then you can't change your spaces here\.$/);
  assert.equal(row({}, linux)!.text, "The background service still runs Cotal 0.229.0. It changes over once no agent is running here.");
  assert.deepEqual([row({ pickup: { reason: "another-installation" } })!.action?.step, row({ portrait: { ...own, own: false } })!.action?.step], ["take-over", "take-over"], "another copy's service is not this app's to update");
  assert.equal(row({ portrait: own })!.action?.step, "restart-service");
  assert.equal(row({ pickup: { reason: "generation-pending" } })!.action, undefined, "it changes over by itself");
  assert.match(row({ pickup: { reason: "unconfirmed" } })!.text, /couldn't confirm that it changed over/);
  assert.deepEqual(row({}, mac, NEXT), { text: `The background service runs Cotal ${NEXT}, which is newer than this app.`, action: { step: "check", label: "Check for updates" } });
});

test("while the service changes over its line waits, and one that failed is a problem", () => {
  const shown = (state: string) => view({ receipt: installed }, mac, ready({ version: OLD, generation: { state } })).ended;
  for (const state of ["preparing", "switching", "worker-restarting", "retry-pending", "future-state"]) assert.deepEqual([shown(state)!.problem, shown(state)!.waits], [false, true], state);
  assert.deepEqual([shown("attempt-failed")!.problem, shown("attempt-failed")!.waits], [true, undefined]);
  assert.deepEqual(view({ receipt: installed, finished: true }).ended, { text: `Updated to Cotal ${VERSION}.`, problem: false }, "control: one that is over is neither");
});

test("a verified Linux install already running in the service only needs the app to reopen", () => {
  const app = { phase: "ready", version: NEXT } as const;
  const receipt = { ...installed, target: NEXT };
  const expected = `Cotal ${NEXT} is installed. Quit and open this app again to use the new version.`;
  for (const generation of [undefined, { state: "future-state" }]) {
    const shown = view({ app, receipt }, linux, ready({ version: NEXT, generation }));
    assert.equal(shown.summary, expected);
    assert.deepEqual(shown.ended, { text: expected, problem: false });
    assert.deepEqual(buttons(shown), [undefined, undefined, undefined]);
    assert.equal(shown.lastCheck, undefined);
    assert.equal(shown.older, undefined);
  }
  const absent = { availability: "absent" } as ServiceState["portrait"];
  for (const service of [phase("not-set-up"), phase("stopped"), phase("not-set-up", { unsure: true, portrait: absent })]) {
    const alone = view({ app, receipt }, linux, service);
    assert.deepEqual([alone.state, alone.summary, alone.ended], ["reopen-app", expected, { text: expected, problem: false }], `${service.phase}: no service can say it`);
  }
  assert.notEqual(view({ app, receipt }, linux, phase("silent")).state, "reopen-app", "a service that doesn't answer may still run the old version");
  assert.notEqual(view({ app, receipt }, linux, phase("not-set-up", { unsure: true })).state, "reopen-app", "nobody could tell whether a service is set up");
  const noReceipt = view({ app }, linux, ready({ version: NEXT }));
  assert.equal(noReceipt.summary, expected, "the install is told before anybody read how it ended");
  assert.equal(view({ app }, linux, ready({ version: NEXT, generation: { state: "not-confirmed" } })).summary, expected, "the service has switched, and only this window is of the version before");
  assert.equal(view({ app }, linux, ready({ version: OLD, generation: { state: "switching" } })).summary, "Switching to the new version of Cotal…", "control: it still switches");
  assert.equal(view({ app }, linux, ready({ version: OLD, generation: { state: "not-confirmed" } })).summary, "Cotal couldn't confirm the new version is running.", "control: it runs the version before");
  assert.equal(view({ app }, linux, ready({ version: OLD })).summary, expected, "the service still runs the version before");
  assert.equal(view({ app, receipt }, linux, phase("silent")).summary, expected, "the service doesn't answer");
  const ahead = ready({ version: NEXT, generation: { state: "not-confirmed" } }), newer = `The background service runs Cotal ${NEXT}, which is newer than this app.`;
  assert.equal(view({ app }, linux, ahead).older, undefined, "one line is enough");
  for (const known of [{ phase: "idle" }, { phase: "available", version: NEXT }, { phase: "current" }] as const) {
    const early = view({ app: known }, linux, ahead);
    assert.doesNotMatch(JSON.stringify(early), /couldn't confirm/, `${known.phase}: the new version runs, and only the updater hasn't been read yet`);
    assert.equal(early.older?.text, newer, known.phase);
  }
  assert.equal(view({ app: { phase: "installing", version: NEXT } }, linux, ahead).progress?.text, `Installing Cotal ${NEXT}…`, "the updater isn't through yet");
  assert.equal(view({ app: { phase: "idle" } }, linux, ready({ version: OLD, generation: { state: "not-confirmed" } })).summary, "Cotal couldn't confirm the new version is running.", "control: the service runs an older version than this window");
  assert.equal(view({ app: { ...app, version: VERSION } }, linux).summary, `Cotal ${VERSION} is installed.`, "control: this window runs it already");
  assert.doesNotMatch(view({ app: { ...app, installPause: "running" } }, linux, ready({ version: NEXT })).summary, /open this app again/, "control: another install still runs");
  assert.equal(noReceipt.older?.text, `The background service runs Cotal ${NEXT}, which is newer than this app.`);
  assert.equal(noReceipt.older?.action?.step, "check");
  for (const version of [OLD, "nightly-7"]) {
    assert.equal(view({ app, receipt }, linux, ready({ version })).older?.action?.step, "restart-service");
  }
});

test("a previous Linux install does not cover the current update or its result", () => {
  const receipt = { ...installed, target: NEXT };
  const service = ready({ version: NEXT });
  const pending = { phase: "ready", version: NEXT } as const;
  const running = view({ app: { phase: "installing", version: "0.232.0" }, receipt }, linux, service);
  assert.equal(running.progress?.text, "Installing Cotal 0.232.0…");
  assert.notEqual(running.state, "reopen-app");

  const stopped = view({ app: { phase: "unconfirmed", installPause: "paused" }, receipt }, linux, service);
  assert.equal(stopped.action?.label, "Install as administrator");
  assert.equal(stopped.check, "Check again");
  assert.match(stopped.summary, /updates are paused/i);
  const failed = view({ app: { phase: "failed", reason: "install" }, receipt }, linux, service);
  assert.equal(failed.summary, "Cotal couldn’t install the update.");

  const waiting = updateView({ updates: { app: { phase: "unconfirmed", installPause: "paused" }, receipt, auto: false, checking: false, finished: false, noService: false, slow: false },
    facts: linux, service, busy: true });
  assert.notEqual(waiting.state, "reopen-app", "the pending administrator request remains visible");
  assert.equal(waiting.action?.label, "Install as administrator");
  assert.equal(waiting.check, "Check again");

  // The worker answers about a pause by itself, also when the last check said that the version is installed.
  const paused = view({ app: { ...pending, installPause: "paused" }, receipt }, linux, service);
  assert.deepEqual([paused.state === "reopen-app", paused.action?.label], [false, "Install as administrator"]);
  assert.notEqual(view({ app: { ...pending, installPause: "running" }, receipt }, linux, service).state, "reopen-app", "another install still runs");
  for (const installPause of ["clear", "unknown"] as const) assert.equal(view({ app: { ...pending, installPause }, receipt }, linux, service).state, "reopen-app", installPause);

  const unreadable = view({ app: pending, receipt, result: "unreadable" }, linux, service);
  assert.equal(unreadable.summary, "Cotal couldn't read the update result.");
  assert.equal(unreadable.check, "Check now");
});

test("the Linux reopen notice can show while busy, but an available package keeps its action", () => {
  const receipt = { ...installed, target: NEXT }, service = ready({ version: NEXT });
  const during = (app: UpdatesState["app"], busy: boolean) => updateView({ updates: { app, receipt, auto: false, checking: busy, finished: false, noService: false, slow: false }, facts: linux, service, busy });
  for (const busy of [false, true]) {
    for (const app of [{ phase: "ready", version: NEXT }, { phase: "unsupported", reason: "no-polkit" }] as const) {
      const shown = during(app, busy);
      assert.equal(shown.state, "reopen-app", `${app.phase}, busy=${busy}`);
      assert.equal(shown.action, undefined);
      assert.equal(shown.offer, undefined);
    }
    const putBack = during({ phase: "available", version: NEXT }, busy);
    assert.equal(putBack.action?.label, "Update", "the package put back by hand is still offered");
    assert.equal(putBack.offer?.version, NEXT);
    const later = during({ phase: "available", version: "0.232.0" }, busy);
    assert.equal(later.action?.label, "Update", "a later candidate keeps its action");
    assert.equal(later.older?.action?.label, busy ? undefined : "Check for updates");
  }
});

test("a downgraded Linux service does not corroborate the old install receipt", () => {
  const app = { phase: "ready", version: NEXT } as const;
  const receipt = { ...installed, target: NEXT };
  const downgraded = view({ app, receipt }, linux, ready({ version: OLD }));
  assert.notEqual(downgraded.state, "reopen-app");
  assert.equal(downgraded.older?.action?.step, "restart-service");
  const current = view({ app: { phase: "current" }, receipt }, linux, ready({ version: NEXT }));
  assert.notEqual(current.state, "reopen-app", "the current updater result must corroborate the installed target");
});
