/** Cotal Cloud's pages in a window of the app. The app makes that window and signs it in (cloud_window.rs); here is what the main window
 *  asks for, says and offers. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { failureOf } from "../src/failures.ts";
import { account, connected, host, settle, silent, started, stoppedByYou, working, type Stage } from "./stage.ts";

const PAGE = "https://cotal.cloud/machines";
const opened = (it: Stage) => it.called("open_cloud").map(args => args.url);
const browsed = (it: Stage) => it.called("open_browser").map(args => args.url);
const closed = (it: Stage) => it.called("close_cloud").length;
const texts = (it: Stage) => it.app.window.get().notices.map(notice => notice.text);
/** How it failed, as its row says it. */
function said(it: Stage): string[] {
  const { state, error, failure } = it.app.operations.of("cloud")!, { title, text } = failureOf(error, failure);
  return [state, title, text];
}
const refusal = (code: string, message: string) => ({ v: 1, event: "result", ok: false, error: { code, message } });
const signedIn = (sub: string, more: Record<string, unknown> = {}) => working({ account: account([connected("acme")], { sub, ...more }) });

test("the dashboard of Cotal Cloud opens in the app, and nothing stays behind once it is there", async context => {
  const it = await started(context);
  assert.equal(it.app.dashboardIsHere(), true);
  it.app.openDashboard();
  await settle();
  assert.deepEqual([opened(it), browsed(it), it.state("cloud"), texts(it)], [[PAGE], [], undefined, []]);
});

test("it says that it opens, a second press asks for no second window, and Cancel ends it", async context => {
  const it = await started(context, undefined, it => { it.commands.open_cloud = () => new Promise(() => {}); });
  it.app.open("settings");
  await it.emit("desktop-open-dashboard");
  assert.deepEqual([it.app.window.get().page, it.state("cloud"), it.app.operations.of("cloud")?.label], ["home", "running", "Opening Cotal Cloud…"], "from the tray the window shows where that stands");
  it.app.openDashboard();
  await settle();
  assert.equal(opened(it).length, 1);
  it.app.operations.end("cloud");
  await settle();
  assert.deepEqual([it.state("cloud"), browsed(it)], [undefined, []]);
});

test("what fails says why, and leaves a new try and the browser", async context => {
  const it = await started(context, undefined, it => { it.commands.open_cloud = () => refusal("OPERATION_FAILED", "Cotal Cloud isn't answering. Check your connection, then try again."); });
  it.app.openDashboard();
  await settle();
  assert.deepEqual([said(it), browsed(it)], [["failed", "Cotal Cloud couldn't be opened here", "Cotal Cloud isn't answering. Check your connection, then try again."], []]);
  it.app.operations.again("cloud");
  await settle();
  assert.deepEqual([opened(it), it.state("cloud")], [[PAGE, PAGE], "failed"]);
  it.app.cloud.elsewhere();
  assert.deepEqual([it.state("cloud"), browsed(it)], [undefined, [PAGE]]);
});

test("a sign-in that Cotal Cloud doesn't take any more leads to a new one", async context => {
  const it = await started(context, undefined, it => { it.commands.open_cloud = () => refusal("CREDENTIAL_EXPIRED", "No."); });
  it.app.openDashboard();
  await settle();
  const failed = it.app.operations.of("cloud")!;
  assert.equal(failureOf(failed.error, failed.failure).next, "sign-in");
});

test("a window that may keep the sign-in is not used: the browser opens, and the person reads why", async context => {
  const it = await started(context, undefined, it => { it.commands.open_cloud = () => refusal("CLOUD_VIEW_NOT_PRIVATE", "No."); });
  it.app.openDashboard();
  await settle();
  assert.deepEqual([browsed(it), it.state("cloud"), texts(it)], [[PAGE], undefined, ["Cotal opened the dashboard in your browser, because it couldn't confirm that its own window forgets your sign-in when it closes."]]);
});

test("a window that the app closed by itself is a failure on Home, with the same page behind its button", async context => {
  const it = await started(context);
  it.app.openDashboard();
  await settle();
  it.app.open("settings");
  await it.emit("desktop-cloud-closed", refusal("OPERATION_FAILED", "Another site took the place of Cotal Cloud's page, so Cotal closed the window."));
  assert.deepEqual([it.app.window.get().page, said(it)], ["home", ["failed", "Cotal Cloud was closed", "Another site took the place of Cotal Cloud's page, so Cotal closed the window."]]);
  it.app.operations.again("cloud");
  await settle();
  assert.deepEqual([opened(it), it.state("cloud")], [[PAGE, PAGE], undefined]);
});

test("the window closes once its account is gone or is another one, and for nothing less", async context => {
  const it = await started(context, signedIn("ada"));
  await it.say(working({ account: undefined }));
  assert.equal(closed(it), 0, "there is none to close");
  await it.say(signedIn("ada"));
  const open = async () => { it.app.openDashboard(); await settle(); };
  await open();
  for (const same of [signedIn("ada", { label: "Ada" }), signedIn("ada", { cloud: { state: "retrying" } }), working({ account: account([], { mode: "signed-out", unread: "Cotal couldn't read the accounts." }) })]) await it.say(same);
  assert.equal(closed(it), 0, "a name, an outage and a list that can't be read are no sign-out");
  await it.say(signedIn("grace"));
  assert.equal(closed(it), 1, "somebody else is signed in");
  await it.say(signedIn("ada"));
  assert.equal(closed(it), 1, "and that is said once");
  await open();
  await it.say(working({ account: account([connected("acme")], { sub: "ada", mode: "signed-out" }) }));
  assert.equal(closed(it), 2, "signed out");
});

test("the account changed while the window was opening", async context => {
  let arrive = (_: unknown) => {};
  const it = await started(context, signedIn("ada"), it => { it.commands.open_cloud = () => new Promise(resolve => { arrive = resolve; }); });
  it.app.openDashboard();
  await settle();
  await it.say(signedIn("grace"));
  arrive({ v: 1, event: "result", ok: true, result: { opened: true } });
  await settle();
  assert.deepEqual([closed(it), it.state("cloud")], [1, undefined]);
});

test("while somebody signs in, the app waits, and the window opens with the sign-in that is there then", async context => {
  const answer = (there: boolean) => ({ v: 1, event: "result", ok: true, result: { opened: there } });
  let over = (_: unknown) => {};
  const it = await started(context, signedIn("ada"), it => { it.commands.open_cloud = () => opened(it).length === 2 ? new Promise(resolve => { over = resolve; }) : answer(true); });
  const open = async () => { it.app.openDashboard(); await settle(); };
  await open();
  await open();
  assert.deepEqual([opened(it).length, it.state("cloud"), it.app.operations.of("cloud")?.label], [2, "running", "Opening Cotal Cloud…"]);
  it.status = signedIn("grace");
  over(answer(false));
  await settle();
  assert.deepEqual(it.invoked.map(item => item.command).filter(command => /cloud/.test(command)), ["open_cloud", "open_cloud", "close_cloud", "open_cloud"], "the window of ada is gone before the next one is asked for");
  await it.say(signedIn("grace"));
  assert.deepEqual([closed(it), it.state("cloud")], [1, undefined]);
  await it.say(signedIn("ada"));
  assert.equal(closed(it), 2, "it was opened with the sign-in of grace");
});

test("the browser stays the way for every other server, and where nothing tells whose sign-in is here", async context => {
  const it = await started(context, working({ account: account([connected("acme")], { idpUrl: "https://cotal.example/api/auth" }), managers: [host("acme")] }));
  it.app.openDashboard();
  assert.deepEqual([it.app.dashboardIsHere(), browsed(it)], [false, ["https://cotal.example/machines"]]);
  it.status = stoppedByYou();
  await it.app.service.read();
  it.app.openDashboard();
  assert.equal(browsed(it).at(-1), PAGE);
  assert.deepEqual(opened(it), []);
});

test("a background service that stopped answering keeps nobody from the dashboard", async context => {
  const it = await started(context);
  it.status = silent();
  await it.app.service.read();
  it.app.openDashboard();
  await settle();
  assert.deepEqual([it.app.service.get().phase, opened(it)], ["silent", [PAGE]]);
});
