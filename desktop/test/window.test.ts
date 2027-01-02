/** Opening the app, and what reaches the window from outside it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applicationName } from "../src/agents.ts";
import { takeStep } from "../src/next-step.ts";
import type { NextStep } from "../src/failures.ts";
import { account, agent, CLOUD, connected, host, listed, nothingSetUp, refused, RUN, seats, settle, silent, stage, started, stoppedByYou, VERSION, working, type Stage } from "./stage.ts";

const texts = (it: Stage) => it.app.window.get().notices.map(notice => notice.text);
const browsed = (it: Stage) => it.called("open_browser").map(args => args.url);
/** Cotal Cloud's pages open in the app (cloud.test.ts). */
const opened = (it: Stage) => it.called("open_cloud").map(args => args.url);

test("opening reads everything once and changes nothing", async context => {
  const it = await started(context);
  assert.equal(it.app.window.get().started, true);
  const { computer, version, details } = it.app.facts.get();
  assert.deepEqual([computer, version, details], ["studio", VERSION, "macOS · Apple silicon · 36 GB"]);
  const READS = ["about", "status-watch", "status", "update-latest", "update-policy", "spaces", "agent-apps", "command-line", "repair-plan"];
  assert.deepEqual([...new Set(it.asked.map(item => item.body.op))].filter(op => !READS.includes(op)), []);
  assert.deepEqual(it.sent("spaces").map(request => request.refresh), [false, true], "the saved list first, then the accounts are asked");
});

test("a service that doesn't answer holds nothing back", async context => {
  const it = stage(context, silent());
  it.replies.status = undefined;
  void it.app.start();
  await settle();
  assert.equal(it.app.home.get().surface.title, "Checking this computer");
  it.app.open("settings");
  it.app.ask("stop");
  it.app.answer();
  await settle();
  assert.deepEqual([it.sent("stop").length, it.app.home.get().surface.title], [1, "The background service is stopping"], "Stop goes out while the first read is still waiting");
  await it.pass(5_000);
  assert.deepEqual([it.app.service.get().phase, it.app.home.get().surface.title], ["silent", "The background service is stopping"]);
});

test("the list of agent apps waits for nothing else the window reads as it opens", async context => {
  const it = stage(context, undefined);
  for (const op of ["about", "status-watch", "spaces", "update-policy"]) it.replies[op] = undefined;
  it.replies["status-watch"] = () => undefined;
  void it.app.start();
  await settle();
  assert.deepEqual(it.asked.filter(item => !item.answered).map(item => item.body.op).sort(), ["about", "status-watch"]);
  assert.ok(it.app.apps.get().apps, "the list is there");
  it.replies["agent-apps"] = undefined;
  it.app.open("apps");
  it.app.open("apps");
  await settle();
  assert.equal(it.sent("agent-apps").length, 2, "opening its page again waits for the reading that is on its way");
  assert.equal(it.app.facts.get().version, VERSION, "and so is the version");
  assert.deepEqual(it.sent("status"), [], "the watch is the first reading");
});

test("a window whose computer could not be read asks again on the next tick", async context => {
  const it = await started(context, undefined, it => { it.replies.about = refused("OPERATION_FAILED"); });
  assert.deepEqual([it.app.facts.get().version, it.app.facts.get().computer], [VERSION, undefined], "the app knows its own version all the same");
  it.replies.about = { version: VERSION, machine: "studio", platform: "darwin", arch: "arm64", memoryBytes: 1024 ** 3 };
  await it.pass(60_000);
  assert.equal(it.app.facts.get().computer, "studio");
});

test("a computer goes by the name the person gave it, also in a window that opens later", async context => {
  const it = await started(context, working({ computer: "Ada's desk" }));
  assert.equal(it.app.facts.get().computer, "Ada's desk", "and not by the one it was sold with");
  it.replies.name = { computer: "Studio" };
  await it.app.rename("Studio");
  assert.deepEqual([it.app.facts.get().computer, it.state("name")], ["Studio", undefined]);
  await it.say(working({ computer: "Studio" }));
  it.replies.name = refused("OPERATION_UNKNOWN", { message: "No answer." });
  it.status = working({ computer: "Workshop" });
  await it.app.rename("Workshop");
  assert.deepEqual([it.state("name"), it.app.facts.get().computer], ["failed", "Workshop"], "it was saved all the same, and the row shows it");
});

test("chats are set up with the sign-in of a space that works here", async context => {
  const chats = (state: "ok" | "off") => ({ title: "Your chats", setup: true as const, rows: [{ action: "connector" as const, label: "x", state, text: "" }] });
  const chat = { name: "claude", title: "Claude Code", state: "signed-in", chats: chats("off") } as const, asks = () => [it.app.apps.get().choose.claude, it.app.apps.spaces(chat).list.map(({ space }) => space)];
  const it = await started(context, working({ account: account([connected("acme", { observed: "unavailable" }), connected("lab")]), managers: [host("acme", { state: "stopped" }), host("lab")] }), it => { it.replies["agent-apps"] = { management: "service", apps: [chat] }; });
  const { apps } = it.app;
  it.replies["agent-app-setup"] = refused("OPERATION_FAILED", { message: "no" });
  await apps.setUpChats(chat);
  assert.deepEqual([it.sent("agent-app-setup"), asks()], [[], [true, ["lab", "acme"]]], "with two spaces the person says which one, and the one that works comes first");
  await apps.setUpChats(chat, "acme");
  assert.deepEqual(it.sent("agent-app-setup"), [{ op: "agent-app-setup", name: "claude", space: "acme" }]);
  await it.say(working({ account: account([connected("lab"), connected("new")]), managers: [host("lab"), host("new")] }));
  it.app.operations.again("app:claude");
  await settle();
  assert.deepEqual([it.sent("agent-app-setup").length, asks()], [1, [true, ["lab", "new"]]], "the space it was tried for isn't used here any more, so it asks again");
  await it.say(working({ account: account([connected("lab")]), managers: [host("lab")] }));
  await apps.setUpChats(chat);
  assert.deepEqual([it.sent("agent-app-setup")[1], apps.get().choose], [{ op: "agent-app-setup", name: "claude", space: "lab" }, {}], "with one there is nothing to ask");
  await it.say(working({ account: account(), managers: [] }));
  await apps.setUpChats(chat, "lab");
  assert.deepEqual([it.sent("agent-app-setup").length, apps.get().choose], [2, {}], "an answer for a space that is gone sets nothing up");
  await apps.setUpChats(chat);
  assert.deepEqual(it.sent("agent-app-setup")[2], { op: "agent-app-setup", name: "claude" });
  it.replies["agent-apps"] = { management: "service", apps: [{ ...chat, chats: chats("ok") }] };
  await apps.load();
  await apps.setUpChats(chat);
  assert.equal(it.sent("agent-app-setup").length, 3, "and one that is set up by now isn't set up again");
});

// Connection links -------------------------------------------------------------------------------------------------------------------------------

test("a connection link fills in whose sign-in it is and signs nobody in", async context => {
  const it = await started(context, nothingSetUp());
  it.app.open("settings");
  await it.open("cotal://connect?idp=https%3A%2F%2Fcotal.cloud%2Fapi%2Fauth&space=acme");
  const { page, link } = it.app.window.get();
  assert.deepEqual([page, link], ["home", { provider: CLOUD, space: "acme" }]);
  assert.deepEqual([it.sent("login"), it.sent("setup"), browsed(it)], [[], [], []]);
});

test("a link that opened the app counts too, and one for an account that is here refreshes its spaces", async context => {
  const it = await started(context, undefined, it => { it.opened = ["cotal://connect?idp=https%3A%2F%2Fcotal.cloud%2Fapi%2Fauth"]; });
  assert.deepEqual(it.app.window.get().link, { provider: CLOUD });
  const before = it.sent("spaces").length;
  await it.open("cotal://connect?idp=https%3A%2F%2Fcotal.cloud%2Fapi%2Fauth&space=new-one");
  assert.equal(it.sent("spaces").length, before + 1);
});

test("a sign-in that names nobody is the one Home asks for, or else Cotal Cloud's", async context => {
  const other = "https://id.example/api/auth", quiet = await started(context);
  quiet.replies.login = undefined;
  quiet.app.signIn();
  await settle();
  assert.deepEqual(quiet.sent("login"), [{ op: "login", idp: CLOUD }], "also where Home asks for no sign-in");
  context.mock.timers.reset();
  const it = await started(context, working({ account: account([], { idpUrl: other, mode: "sign-in-required" }) }));
  it.replies.login = undefined;
  it.app.signIn();
  await settle();
  assert.deepEqual(it.sent("login"), [{ op: "login", idp: other }]);
});

test("a link that is not one, or two at once, is said and does nothing", async context => {
  const it = await started(context);
  await it.open("https://cotal.cloud/connect");
  await it.open("cotal://connect?idp=https%3A%2F%2Fcotal.cloud%2Fapi%2Fauth", "cotal://connect?idp=https%3A%2F%2Fid.example%2Fapi%2Fauth");
  assert.equal(it.app.window.get().link, undefined);
  assert.equal(texts(it).at(-1), "Open one connection link at a time.");
  assert.equal(texts(it).length, 2);
});

// The tray, the menu and notices -------------------------------------------------------------------------------------------------------------------

test("the menu opens Settings, asks before a stop, and says what the app has to say", async context => {
  const it = await started(context);
  await it.emit("desktop-open-settings");
  assert.equal(it.app.window.get().page, "settings");
  it.app.open("home");
  await it.emit("desktop-stop-service");
  assert.deepEqual([it.app.window.get().page, it.app.window.get().ask], ["settings", "stop"]);
  assert.deepEqual(it.sent("stop"), []);
  await it.emit("desktop-close-explained", "Cotal keeps running in the menu bar.");
  await it.emit("desktop-presence-error", "Cotal couldn't add its menu.");
  assert.deepEqual(it.app.window.get().notices.map(({ text, problem }) => [text, problem]), [["Cotal keeps running in the menu bar.", false], ["Cotal couldn't add its menu.", true]]);
});

test("notices don't pile up", async context => {
  const { app } = await started(context);
  for (const text of ["one", "two", "three", "two", "four"]) app.tell(text);
  assert.deepEqual(app.window.get().notices.map(notice => notice.text), ["three", "two", "four"]);
  app.untell(app.window.get().notices[0]!.id);
  assert.equal(app.window.get().notices.length, 2);
});

test("each answered question does its one thing, and a question that is closed does nothing", async context => {
  const it = await started(context);
  it.replies.stop = it.replies.restart = it.replies["remove-service"] = undefined;
  it.app.ask("remove");
  it.app.ask();
  it.app.answer();
  await settle();
  assert.deepEqual(["stop", "restart", "remove-service"].map(op => it.sent(op).length), [0, 0, 0]);
  it.app.ask("remove");
  it.app.answer();
  await settle();
  assert.deepEqual(it.sent("remove-service"), [{ op: "remove-service", confirm: true, agents: [], run: RUN }]);
  assert.equal(it.app.window.get().ask, undefined);
});

test("every button that offers a restart or a removal asks first, and Cancel keeps what offered it", async context => {
  const CHANGES = ["stop", "start", "restart", "remove-service"], sent = (it: Stage) => CHANGES.flatMap(op => it.sent(op));
  let pressed = 0;
  for (const status of [working(), silent()]) for (const [name, what, press] of [
    ["a failure that needs a restart", "restart", (it, step) => step("restart")],
    ["an old service in the way", "remove", (it, step) => step("clear-service")],
    ["an update that needs a restart", "restart", it => it.app.updateStep("restart-service")],
    ["a space that needs a restart", "restart", it => void it.app.spaces.fix({ ...it.app.home.get().rows[0]!, fix: { action: "restart-service", label: "Restart background service", text: "" } })],
  ] satisfies [string, string, (it: Stage, step: (next: NextStep) => void) => void][]) {
    context.mock.timers.reset();
    const it = await started(context, working());
    it.status = status;
    await it.app.service.read();
    it.replies.stop = it.replies.restart = it.replies["remove-service"] = undefined;
    it.replies["agent-app-install"] = refused("DAEMON_LOST");
    await it.app.operations.run("app:claude", { label: "", failure: "It wasn't installed" }, () => it.app.bridge.request({ op: "agent-app-install", name: "claude" }));
    const step = (next: NextStep) => takeStep(it.app, next, { again: () => assert.fail(name), answered: () => it.app.operations.dismiss("app:claude") })!();
    press(it, step);
    await settle();
    assert.deepEqual([it.app.window.get().page, it.app.window.get().ask, sent(it)], ["settings", what, []], name);
    it.app.ask();
    await settle();
    assert.deepEqual([sent(it), it.state("app:claude")], [[], "failed"], `${name}: Cancel`);
    press(it, step);
    it.app.answer();
    await settle();
    assert.deepEqual(sent(it), [{ op: what === "remove" ? "remove-service" : "restart", confirm: true, agents: [], run: RUN }], name);
    pressed++;
  }
  assert.equal(pressed, 8);
});

test("the dashboard opens for the account that is signed in, and without one the person is told", async context => {
  const it = await started(context);
  await it.emit("desktop-open-dashboard");
  assert.deepEqual([opened(it), browsed(it)], [["https://cotal.cloud/machines"], []]);
  it.status = nothingSetUp();
  await it.app.service.read();
  it.app.openDashboard();
  assert.deepEqual([opened(it).length, browsed(it)], [1, []]);
  assert.equal(texts(it).at(-1), "Sign in first. The dashboard opens with your account.");
  it.status = stoppedByYou();
  await it.app.service.read();
  it.app.openDashboard();
  assert.equal(browsed(it).at(-1), "https://cotal.cloud/machines", "the sign-in is still there while the service is stopped");
});

test("a host without a page for the account opens the page of a space that works, and never its front page", async context => {
  const OWN = "https://cotal.example/api/auth", own = (observed: string, managers = [host("acme")]) => working({ account: account([connected("acme", { observed })], { idpUrl: OWN, mode: "per-space", hostSupport: "unsupported" }), managers });
  const it = await started(context, own("connected"), it => { it.replies.spaces = { spaces: [listed("acme", "Acme", OWN), listed("lab", "The lab", OWN)] }; });
  await it.emit("desktop-open-dashboard");
  assert.deepEqual(browsed(it), ["https://cotal.example/machines?space=catalog-acme&machine=host-acme"]);
  await it.say(own("starting", [host("acme", { state: "starting" })]));
  it.app.open("settings");
  it.app.openDashboard();
  assert.deepEqual([browsed(it).length, it.app.window.get().page, texts(it).at(-1)], [1, "home", "Cotal can't open the dashboard until this space is connected. Its row says what it's waiting for."]);
  await it.say(working({ account: account([], { idpUrl: OWN, mode: "per-space", hostSupport: "unsupported" }), managers: [] }));
  it.app.openDashboard();
  assert.deepEqual([browsed(it).length, texts(it).at(-1)], [1, "Connect this computer to a space first, then open the dashboard."]);
  it.replies.spaces = { spaces: [], failedProviders: [OWN], refresh: "failed" };
  await it.app.spaces.refresh();
  it.app.openDashboard();
  assert.deepEqual([it.app.home.get().rows, texts(it).at(-1)], [[], "Your spaces couldn't be read. Choose Refresh, then open the dashboard."], "a list that nobody gave is no empty one");
  it.replies.spaces = { spaces: [] };
  await it.app.spaces.refresh();
  it.app.openDashboard();
  assert.deepEqual([it.app.spaces.empty(), browsed(it).length, texts(it).at(-1)], ["none", 1, "You have no spaces yet. Ask whoever runs cotal.example for one, then choose Refresh."], "nobody is sent to a page that isn't there");
  context.mock.timers.reset();
  const opening = await started(context, working({ account: account([], { idpUrl: OWN, mode: "per-space", hostSupport: "unsupported" }), managers: [] }), it => { it.replies.spaces = request => request.refresh ? undefined : { spaces: [] }; });
  await opening.emit("desktop-open-dashboard");
  assert.deepEqual([browsed(opening), texts(opening).at(-1)], [[], "Cotal is still reading your spaces. Open the dashboard once they are listed."]);
});

test("the tray opens the account's own page, and the window the space that was added just now", async context => {
  const it = await started(context, undefined, it => { it.replies.spaces = { spaces: [listed("acme"), listed("launch")] }; it.replies.setup = () => { it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] }); return { state: "connected" }; }; });
  await it.app.spaces.add(it.app.home.get().rows.find(row => row.space === "launch")!);
  await settle();
  it.app.openDashboard();
  await settle();
  await it.emit("desktop-open-dashboard");
  assert.deepEqual(opened(it), ["https://cotal.cloud/machines?space=catalog-launch", "https://cotal.cloud/machines"]);
});

test("a page that doesn't open is said", async context => {
  const it = await started(context, stoppedByYou(), it => { it.commands.open_browser = () => new Error("No browser is set up."); });
  it.app.openDashboard();
  await settle();
  assert.match(texts(it)[0]!, /No browser is set up\./);
});

test("a hidden window checks nothing by itself except when the tray is opened", async context => {
  const it = await started(context);
  await it.emit("desktop-hidden");
  const reads = it.sent("status").length, checks = it.called("app_update_check").length, everything = it.asked.length;
  await it.pass(3 * 60_000);
  assert.deepEqual([it.asked.length, it.sent("status").length], [everything, reads], "three rounds of the window's own clock ask the service nothing");
  assert.equal(it.called("app_update_check").length, checks);
  await it.emit("desktop-tray-open");
  assert.equal(it.sent("status").length, reads + 1);
  await it.emit("desktop-shown");
  assert.equal(it.app.facts.get().hidden, false);
  await it.emit("desktop-tray-open");
  assert.equal(it.sent("status").length, reads + 1, "an open window already follows the service");
});

test("the terminal command is brought up, and a shell Cotal can't set up is said once", async context => {
  const it = await started(context, undefined, it => { it.commands.prepare_command_line = () => "fish"; it.commands.take_command_line_note = () => true; });
  assert.equal(it.sent("command-line").length, 1);
  assert.deepEqual(texts(it), ["The cotal terminal command isn't set up for your shell (fish). Everything in Cotal works without it."]);
});

// Where the app runs from --------------------------------------------------------------------------------------------------------------------------

test("after the app moved to Applications it goes on with the space the person had chosen, though nothing could be read before the service ran", async context => {
  const relocated = (more: (it: Stage) => void) => started(context, stoppedByYou(), it => {
    it.commands.take_relocated_setup = () => "lab";
    it.replies.spaces = { spaces: [listed("acme"), listed("lab")] };
    it.replies.start = () => { it.status = working(); return {}; };
    it.replies.setup = undefined;
    more(it);
  });
  const it = await relocated(() => {});
  assert.deepEqual([it.sent("start").length, it.sent("setup")], [1, [{ op: "setup", space: "lab", idp: CLOUD }]]);
  assert.deepEqual(it.app.window.get().notices, []);
  context.mock.timers.reset();
  const gone = await relocated(it => { it.replies.spaces = { spaces: [listed("acme")] }; });
  assert.deepEqual([gone.sent("setup"), gone.app.window.get().notices.map(notice => notice.text)], [[], ["Cotal moved, but it couldn't find the space you chose. Refresh your spaces, then turn it on."]]);
  context.mock.timers.reset();
  const off = await relocated(it => { it.replies.start = refused("DISK_FULL"); });
  assert.deepEqual([off.sent("setup"), off.state("service"), off.app.window.get().notices], [[], "failed", []], "the service's own row says why");
});

test("a move that adding a space asked for goes on with that space", async context => {
  const it = await started(context);
  it.commands.move_to_applications = () => null;
  takeStep(it.app, "move", { again: () => assert.fail(), space: "lab" })!();
  await settle();
  takeStep(it.app, "move", { again: () => assert.fail() })!();
  await settle();
  assert.deepEqual(it.called("move_to_applications"), [{ forSetup: "lab" }, {}]);
});

test("a move that can't be confirmed twice in a row offers the installer instead of the same move", async context => {
  const it = await started(context, undefined, it => { it.commands.move_to_applications = () => new Error("MOVE_QUARANTINE_KEPT: kept"); });
  const step = async () => { await it.app.presence.move(); return (it.app.operations.of("move")?.error as { native?: string }).native; };
  assert.equal(await step(), "MOVE_QUARANTINE_KEPT");
  it.app.operations.dismiss("move");
  assert.equal(await step(), "MOVE_QUARANTINE_REPEATED");
});

test("a move that failed and is tried again still knows what it was for", async context => {
  const it = await started(context, undefined, it => { it.commands.move_to_applications = () => new Error("MOVE_COPY_FAILED: no"); });
  await it.app.presence.move({ forSetup: "lab" });
  it.app.operations.again("move");
  await settle();
  assert.deepEqual(it.called("move_to_applications"), [{ forSetup: "lab" }, { forSetup: "lab" }]);
});

test("Windows asks about its taskbar once, and its no ends the offer", async context => {
  for (const [answer, text] of [[true, "Cotal is pinned to your taskbar."], [false, "Windows did not pin Cotal. Your connection is unchanged."], ["Windows can't ask now.", "Windows can't ask now."]] as const) {
    const now = { asked: false }, it = await started(context, undefined, it => { it.commands.desktop_presence = () => ({ loginEnabled: true, relocationOffer: false, pinOffer: !now.asked, pinMessage: "" }); it.commands.pin_to_taskbar = () => { now.asked = true; if (typeof answer === "string") throw answer; return answer; }; });
    assert.equal(it.app.presence.get().pinOffer, true);
    await it.app.presence.pin();
    assert.deepEqual([it.state("pin"), it.app.presence.get().pinOffer, it.app.presence.get().pinMessage], [undefined, false, text]);
    context.mock.timers.reset();
  }
});

test("an offer that Windows never asked about stays, and one that was answered doesn't come back", async context => {
  const offers = (pinOffer: boolean) => ({ loginEnabled: true, relocationOffer: false, pinOffer, pinMessage: "" }), it = await started(context, undefined, it => { it.commands.desktop_presence = () => offers(true); }), { presence } = it.app;
  it.commands.pin_to_taskbar = () => { throw "Bring Cotal to the foreground before pinning."; };
  await presence.pin();
  assert.deepEqual([presence.get().pinOffer, presence.get().pinMessage], [true, "Bring Cotal to the foreground before pinning."], "it can be pressed again");
  // Reads that are still on their way when the person answers know nothing of that answer.
  const late: ((answer: unknown) => void)[] = [], saved: { done?: (answer: unknown) => void } = {};
  it.commands.desktop_presence = () => new Promise(resolve => { late.push(resolve); });
  it.commands.dismiss_presence_offer = () => new Promise(resolve => { saved.done = resolve; });
  void presence.read();
  void presence.dismiss("pin");
  void presence.read();
  await settle();
  late[1]!(offers(true));
  await settle();
  assert.equal(presence.get().pinOffer, false, "the answer isn't saved yet");
  late[0]!(offers(true));
  saved.done!(null);
  await settle();
  assert.equal(presence.get().pinOffer, false, "and this one is older still");
  void presence.read();
  await settle();
  late[2]!({ ...offers(true), loginEnabled: false });
  await settle();
  assert.deepEqual([presence.get().pinOffer, presence.get().loginEnabled], [true, false], "control: what is read after it was saved counts");
});

test("the answer to one offer says nothing about the other one", async context => {
  const offers = { loginEnabled: true, relocationOffer: true, pinOffer: true, pinMessage: "" }, it = await started(context, undefined, it => { it.commands.desktop_presence = () => offers; }), { presence } = it.app;
  const saved: Record<string, (answer: unknown) => void> = {}, shown = () => [presence.get().pinOffer, presence.get().relocationOffer];
  it.commands.dismiss_presence_offer = ({ offer }) => new Promise(resolve => { saved[String(offer)] = resolve; });
  void presence.dismiss("pin");
  await presence.read();
  assert.deepEqual(shown(), [false, true], "only the one that was answered goes");
  void presence.dismiss("relocation");
  await settle();
  saved.relocation!(null);
  await settle();
  await presence.read();
  assert.deepEqual(shown(), [false, true], "the first answer still isn't saved, and the second one is");
  saved.pin!(null);
  await settle();
  await presence.read();
  assert.deepEqual(shown(), [true, true], "control: what is read after both were saved counts");
});

test("what the app changed by itself once this computer was connected shows without a restart", async context => {
  const it = await started(context, working({ account: account() })), reads = () => it.called("desktop_presence").length, before = reads();
  await it.say(working({ account: account() }));
  assert.equal(reads(), before, "nothing changed");
  it.commands.desktop_presence = () => ({ loginEnabled: true, relocationOffer: false, pinOffer: true, pinMessage: "" });
  await it.say(working());
  assert.deepEqual([reads(), it.app.presence.get().pinOffer], [before + 1, true]);
  for (const [name, status] of [
    ["its account computer was registered", working({ account: account(undefined, { lastRegistration: "2026-12-24T09:00:00.000Z" }) })],
    ["an agent host stopped", working({ account: account(undefined, { lastRegistration: "2026-12-24T09:00:00.000Z" }), managers: [host("acme", { state: "stopped" })] })],
  ] as const) {
    const sofar = reads();
    await it.say(status);
    assert.equal(reads(), sofar + 1, name);
  }
});

test("opening at login shows what the computer has, also after a change that failed", async context => {
  const it = await started(context, undefined, it => { it.commands.set_login_preference = () => new Error("The computer refused."); });
  await it.app.presence.setLogin(false);
  assert.deepEqual([it.state("autostart"), it.app.presence.get().loginEnabled], ["failed", true]);
});

test("another copy's service is moved here by one button, which asks only when agents would stop", async context => {
  const it = await started(context, refused("CONFLICT", { native: { code: "ANOTHER_INSTALLATION" } }), it => {
    it.replies["repair-plan"] = { digest: "b".repeat(64), steps: [{ step: "service-owner", outcome: "fix", found: "Another copy runs it.", consent: "takeover", owner: { kind: "cli" }, keepsAgents: true }] };
    it.replies["repair-apply"] = () => { it.status = working(); return { steps: [], repaired: true, remaining: [] }; };
  });
  const lists = it.sent("agent-apps").length;
  it.app.takeOver();
  await settle();
  assert.deepEqual(it.sent("repair-apply"), [{ op: "repair-apply", digest: "b".repeat(64), consent: ["takeover"] }]);
  assert.equal(it.app.service.get().phase, "ready");
  assert.equal(it.sent("agent-apps").length, lists + 1, "the apps can be changed from here now, so their list is read again");
});

// The agents on this computer and the logs -------------------------------------------------------------------------------------------------------------

test("the agents on the page are the ones that are known, however much of the list can be read", async context => {
  const it = await started(context, working({ account: account([connected("acme"), connected("lab")]), managers: [host("acme"), host("lab")], agents: [seats("acme", agent("writer"), agent("reader", { state: "exited" })), { space: "lab", state: "unreadable", message: "It did not answer." }] }));
  const shown = () => { const { agents, unreadable, kept } = it.app.agents.inventory()!; return [agents.map(item => `${item.name} ${item.state}`), unreadable, kept.map(item => item.name)]; };
  assert.deepEqual(shown(), [["reader exited", "writer running"], ["lab"], []]);
  it.replies["agent-stop"] = undefined;
  void it.app.agents.stop(it.app.agents.inventory()!.agents[1]!);
  await it.say(working({ agents: [seats("acme")] }));
  assert.deepEqual(shown(), [[], [], ["writer"]], "what runs for it keeps its row");
  it.last("agent-stop").answer({ state: "stopped" });
  await settle();
  assert.deepEqual(shown(), [[], [], []]);
  await it.say(working({ account: account([connected("acme", { desired: false })]), agents: [seats("acme", agent("writer"))] }));
  assert.deepEqual(shown(), [[], [], []], "a space that is being removed takes its agents along");
  const unsure = (name = "claude-code") => it.app.agents.review(applicationName(name)).unreadable;
  assert.deepEqual([unsure(), unsure("codex")], [["acme"], []], "but a sign-out of their app can't be confirmed while one of them runs there");
  await it.say(working({ account: account([connected("acme", { desired: false })]), agents: [{ space: "acme", state: "unreadable" }] }));
  assert.deepEqual([shown()[1], unsure()], [[], ["acme"]], "or while nobody can say so");
  await it.say(working({ account: account([connected("acme", { desired: false })]), agents: [seats("acme", agent("writer", { state: "exited" }))] }));
  assert.deepEqual(unsure(), [], "and it can once they have ended");
});

test("agents stay on the page while nobody can say how they are, and nothing is offered for them", async context => {
  const both = (lab: Record<string, unknown>) => working({ account: account([connected("acme"), connected("lab")]), managers: [host("acme"), host("lab")], agents: [seats("acme", agent("writer")), lab] });
  const it = await started(context, both(seats("lab", agent("writer")))), shown = () => { const { agents, kept } = it.app.agents.inventory()!; return [agents, kept].map(list => list.map(item => `${item.space} ${item.name}`)); };
  assert.deepEqual(shown(), [["acme writer", "lab writer"], []]);
  await it.say(both({ space: "lab", state: "unreadable" }));
  assert.deepEqual(shown(), [["acme writer"], ["lab writer"]], "a space that can't list them");
  it.status = silent();
  await it.app.service.read();
  assert.deepEqual(shown(), [[], ["acme writer", "lab writer"]], "a service that doesn't answer");
  await it.say(both(seats("lab")));
  assert.deepEqual(shown(), [["acme writer"], []], "a list that was read says who is gone");
  it.status = stoppedByYou();
  await it.app.service.read();
  assert.equal(it.app.agents.inventory(), undefined, "a service that stopped runs none");
});

test("what failed on an agent stays until the list of its space can be read, and is not done again before that", async context => {
  const it = await started(context, working({ agents: [seats("acme", agent("writer"))] })), { agents, operations } = it.app, [writer] = agents.inventory()!.agents;
  it.replies["agent-terminal"] = refused("OPERATION_FAILED", { message: "No terminal could be opened." });
  await agents.terminal(writer!);
  await it.say(working({ agents: [{ space: "acme", state: "unreadable" }] }));
  assert.deepEqual([agents.runs(writer!), it.state("agent:acme:uid-writer")], [false, "failed"]);
  const reads = () => it.sent("status").length, before = reads();
  for (const look of [() => operations.again("agent:acme:uid-writer"), () => void agents.check(writer!)]) {
    look();
    await settle();
    assert.deepEqual([it.sent("agent-terminal").length, it.state("agent:acme:uid-writer"), agents.inventory()!.kept.map(item => item.name)], [1, "failed", ["writer"]], "a look that still can't read the list settles nothing");
  }
  assert.equal(reads(), before + 2);
  it.replies.status = undefined;
  operations.again("agent:acme:uid-writer");
  await settle();
  operations.end("agent:acme:uid-writer");
  await settle();
  assert.equal(it.state("agent:acme:uid-writer"), "failed", "and so does one that was cancelled");
  delete it.replies.status;
  it.status = working({ agents: [seats("acme")] });
  operations.again("agent:acme:uid-writer");
  await settle();
  assert.deepEqual([it.sent("agent-terminal").length, it.state("agent:acme:uid-writer"), agents.inventory()!.kept], [1, undefined, []], "a list that was read says that it is gone");
  await it.say(working({ agents: [seats("acme", agent("writer"))] }));
  await agents.terminal(writer!);
  operations.again("agent:acme:uid-writer");
  await settle();
  assert.equal(it.sent("agent-terminal").length, 3, "an agent that is there is tried again");
});

test("after a space was added its dashboard opens, and a link stays until its space is here", async context => {
  const off = connected("launch", { observed: "removed on this computer", desired: false });
  const it = await started(context, working({ account: account([connected("acme"), off]) }), it => { it.replies.spaces = { spaces: [listed("acme"), listed("launch")] }; });
  await it.open(`cotal://connect?idp=${encodeURIComponent(CLOUD)}&space=catalog-launch`);
  assert.deepEqual([it.app.linked("launch"), it.app.linked("acme")], [true, false]);
  it.replies.login = { outcome: "signed-in" };
  await it.app.accounts.signIn(CLOUD);
  assert.deepEqual([it.state(`account:${CLOUD}`), it.app.linked("launch")], [undefined, true], "a sign-in is only the first half of it");
  it.replies.setup = () => { it.status = working({ account: account([connected("acme"), connected("launch")]), managers: [host("acme"), host("launch")] }); return { state: "connected" }; };
  await it.app.spaces.add(it.app.home.get().rows.find(row => row.space === "launch")!);
  assert.equal(it.app.window.get().link, undefined, "the space is here now");
  it.app.openDashboard();
  assert.equal(opened(it).at(-1), "https://cotal.cloud/machines?space=catalog-launch");
});

test("one agent is stopped and its terminal opened by its own id, beside everything else", async context => {
  const it = await started(context, working({ agents: [seats("acme", agent("writer"), agent("reader"))] }));
  const [reader, writer] = it.app.agents.inventory()!.agents;
  assert.deepEqual([reader!.name, writer!.name], ["reader", "writer"]);
  it.replies["agent-stop"] = undefined;
  void it.app.agents.stop(writer!);
  it.replies["agent-terminal"] = { started: true };
  await it.app.agents.terminal(reader!);
  await settle();
  assert.deepEqual([it.sent("agent-stop"), it.sent("agent-terminal")], [[{ op: "agent-stop", space: "acme", lifecycleUid: "uid-writer" }], [{ op: "agent-terminal", space: "acme", lifecycleUid: "uid-reader" }]]);
  assert.deepEqual([it.state("agent:acme:uid-writer"), it.state("agent:acme:uid-reader")], ["running", undefined]);
  assert.ok(texts(it).includes("Cotal is opening a terminal for reader."));
  it.replies["agent-terminal"] = {};
  await it.app.agents.terminal(reader!);
  assert.equal(it.state("agent:acme:uid-reader"), "failed", "an answer that doesn't say it opened is not one");
});

test("the end of a log is read for the service or for one space, and can be cancelled", async context => {
  const it = await started(context, working({ managers: [host("acme")] }));
  it.replies.log = request => ({ text: request.space ? "host line" : "service line", truncated: !request.space });
  await it.app.logs.read();
  assert.deepEqual(it.app.logs.get(), { of: "", text: "service line", truncated: true });
  await it.app.logs.read("acme");
  assert.deepEqual(it.app.logs.get(), { of: "acme", text: "host line", truncated: false });
  it.replies.log = undefined;
  void it.app.logs.read();
  await settle();
  it.app.operations.end("log");
  await settle();
  assert.deepEqual([it.last("log").stopped, it.state("log"), it.app.logs.get().text], [true, undefined, "host line"]);
  it.replies.log = refused("OPERATION_FAILED", { message: "No." });
  await it.app.logs.read();
  assert.deepEqual([it.state("log"), it.app.logs.get().text], ["failed", undefined], "the space's log isn't left there as if it were the one asked for");
  it.replies.log = { text: "service line", truncated: false };
  await it.app.logs.read();
  it.app.logs.close();
  assert.equal(it.app.logs.get().text, undefined);
});
