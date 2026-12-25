/** Opening the app, and what reaches the window from outside it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { takeStep } from "../src/next-step.ts";
import type { NextStep } from "../src/failures.ts";
import { account, agent, CLOUD, connected, host, listed, nothingSetUp, refused, seats, settle, silent, stage, started, stoppedByYou, VERSION, working, type Stage } from "./stage.ts";

const texts = (it: Stage) => it.app.window.get().notices.map(notice => notice.text);
const browsed = (it: Stage) => it.called("open_browser").map(args => args.url);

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
  assert.equal(it.app.home.get().surface.title, "The background service is restarting", "its watch says so already");
  it.app.open("settings");
  it.app.ask("stop");
  it.app.answer();
  await settle();
  assert.equal(it.sent("stop").length, 1, "Stop goes out while the first read is still waiting");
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
  const chat = { name: "claude", title: "Claude Code", state: "signed-in" } as const;
  const it = await started(context, working({ account: account([connected("acme", { observed: "unavailable" }), connected("lab")]), managers: [host("acme", { state: "stopped" }), host("lab")] }));
  it.replies["agent-app-setup"] = { app: chat };
  await it.app.setUpChats(chat);
  assert.deepEqual([it.sent("agent-app-setup"), it.app.apps.get().choose.claude?.map(space => space.space)], [[], ["lab", "acme"]], "with two spaces the person says which one, and the one that works comes first");
  await it.app.apps.setUpChats(chat, { space: "acme", label: "Acme Research" });
  assert.deepEqual(it.sent("agent-app-setup"), [{ op: "agent-app-setup", name: "claude", space: "acme" }]);
  await it.say(working({ account: account([connected("lab")]), managers: [host("lab")] }));
  await it.app.setUpChats(chat);
  assert.deepEqual([it.sent("agent-app-setup")[1], it.app.apps.get().choose], [{ op: "agent-app-setup", name: "claude", space: "lab" }, {}], "with one there is nothing to ask");
  await it.say(working({ account: account(), managers: [] }));
  await it.app.setUpChats(chat);
  assert.deepEqual(it.sent("agent-app-setup")[2], { op: "agent-app-setup", name: "claude" });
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
  assert.deepEqual(it.sent("remove-service"), [{ op: "remove-service", confirm: true, agents: [] }]);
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
    assert.deepEqual(sent(it), [{ op: what === "remove" ? "remove-service" : "restart", confirm: true, agents: [] }], name);
    pressed++;
  }
  assert.equal(pressed, 8);
});

test("the dashboard opens for the account that is signed in, and without one the person is told", async context => {
  const it = await started(context);
  await it.emit("desktop-open-dashboard");
  assert.deepEqual(browsed(it), ["https://cotal.cloud/machines"]);
  it.status = nothingSetUp();
  await it.app.service.read();
  it.app.openDashboard();
  assert.equal(browsed(it).length, 1);
  assert.equal(texts(it).at(-1), "Sign in first. The dashboard opens with your account.");
  it.status = stoppedByYou();
  await it.app.service.read();
  it.app.openDashboard();
  assert.equal(browsed(it).at(-1), "https://cotal.cloud/", "the sign-in is still there while the service is stopped");
});

test("a page that doesn't open is said", async context => {
  const it = await started(context, undefined, it => { it.commands.open_browser = () => new Error("No browser is set up."); });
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
  assert.deepEqual([gone.sent("setup"), gone.app.window.get().notices.map(notice => notice.text)], [[], ["Cotal moved, but it couldn't find the space you chose. Refresh your spaces, then choose Add."]]);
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
  assert.equal(browsed(it).at(-1), "https://cotal.cloud/machines?space=catalog-launch");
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
  assert.deepEqual([it.state("agent:uid-writer"), it.state("agent:uid-reader")], ["running", undefined]);
  it.replies["agent-terminal"] = {};
  await it.app.agents.terminal(reader!);
  assert.equal(it.state("agent:uid-reader"), "failed", "an answer that doesn't say it opened is not one");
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
