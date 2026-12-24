import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";

// Run the built window. The existing native stub captures a portrait before holding its reply.
const { JSDOM } = createRequire(import.meta.url)("jsdom");
const fixtures = import(new URL("./render/fixtures.mjs", import.meta.url).href);
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
const bundle = build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } }).then(output => {
  assert.ok(!Array.isArray(output) && "output" in output);
  const entry = output.output.find(file => file.type === "chunk" && file.isEntry);
  assert.ok(entry && "code" in entry);
  return entry.code;
});
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const space = "acme-team", older = "0.155.0", current = "0.156.0";
// Linux desktopStatus marks this answering older service compatible, so it remains on watch.
const first = { version: older, pid: 310, startedAt: "2026-10-12T11:00:00Z", compatibleServiceVersion: true,
  generation: { installed: current, running: older, state: "not-confirmed", waiting: "The background service version is not confirmed." } };
const replacement = { version: current, pid: 411, startedAt: "2026-10-12T12:04:00Z" };
function inventory(name: string) {
  return [{ space, state: "read", agents: name ? [{ name, application: "claude", lifecycleUid: `life-${name}`,
    startedAt: "2026-10-12T10:00:00Z", state: "running", cwd: "fixture" }] : [] }];
}
function portrait(version: string, name = "editor", own = true) {
  return { availability: "running", version, kind: "app", own, location: own ? "/example/app" : "/example/other",
    agents: name ? [`${name} in ${space}`] : [] };
}

async function settings(t: TestContext, name = "editor") {
  const { nativeStub } = await fixtures;
  const win = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" }).window;
  t.after(() => win.close());
  win.HTMLImageElement.prototype.decode = async () => {};
  win.matchMedia = () => ({ matches: true });
  win.eval(`(${nativeStub.toString()})`)({ installed: true, signedIn: true, connected: true, platform: "linux",
    appUpdate: { phase: "unconfigured" }, autoUpdates: false, keepLongTimers: true,
    account: { mode: "account", hostSupport: "supported", spaces: [{ space, desired: true, observed: "connected" }] },
    managers: [{ space, state: "answering", instanceId: "machine-1", hostingIntent: true, managerVersion: older,
      observedAt: "2026-10-12T12:00:00Z", connectors: [{ agent: "claude", state: "available" }] }],
    statusFields: first, agents: inventory(name), servicePortrait: portrait(older, name) });
  const state = win.__renderState, doc = win.document as Document;
  const node = (id: string) => doc.getElementById(id)!;
  const press = async (id: string) => {
    const button = node(id) as HTMLButtonElement;
    assert.ok(!button.disabled && !button.closest("[hidden]"), `available: ${id}`);
    button.click(); await settle();
  };
  const reads = () => state.serviceRequests?.length ?? 0;
  const line = () => node("service-portrait").textContent ?? "";
  const push = async () => { win.__pushStatus(); await settle(); };
  win.eval(await bundle);
  await settle();
  assert.equal(state.statusWatchRequests, 1);
  assert.equal(reads(), 0);
  t.after(() => {
    const passive = ["about", "command-line", "agent-apps", "spaces", "status", "status-watch", "service", "update-policy"];
    assert.deepEqual([...state.daemonOps].filter(op => !passive.includes(op)), [], "no changes or action replay");
    assert.equal(state.appApplies?.length ?? 0, 0);
    assert.equal(state.browserOpens ?? 0, 0);
  });
  return { win, doc, state, node, press, reads, line, push };
}

for (const name of ["editor", ""]) test(`Settings reconnect: same ${name || "empty"} inventory, new service`, async t => {
  const { win, state, press, node, reads, line, push } = await settings(t, name);
  await press("view-settings");
  assert.ok(line().includes(`version ${older}`));
  assert.equal(reads(), 1);
  state.statusFields = replacement;
  state.servicePortrait = portrait(current, name);
  win.__closeStatusWatch({ v: 1, event: "result", ok: true, result: { closed: true } });
  await settle(); await win.__runTimers(); await settle();
  assert.equal(state.statusWatchRequests, 2);
  assert.ok(node("settings-versions").textContent?.includes(`Service ${current}`));
  assert.ok(line().includes(`version ${current}`), line());
  await push();
  assert.equal(reads(), 2, "one fresh portrait, no loop on repeated status");
});

for (const result of ["success", "error"]) test(`Settings ignores late ${result} from the old service`, async t => {
  const { win, state, press, node, reads, line, push } = await settings(t);
  state.holdNextServiceRead = true;
  if (result === "error") state.servicePortrait = { availability: "invalid" };
  await press("view-settings");
  assert.equal(typeof win.__releaseServiceRead, "function");
  state.statusFields = replacement;
  state.servicePortrait = portrait(current);
  await push();
  assert.ok(node("settings-versions").textContent?.includes(`Service ${current}`));
  const releaseOld = win.__releaseServiceRead;
  state.holdNextServiceRead = true;
  releaseOld(); await settle();
  assert.match(line(), /Checking the background service/);
  assert.ok(node("service-location").hidden);
  for (const id of ["restart-service", "remove-service", "stop-service", "start-service", "service-manage-action"]) assert.ok(node(id).hidden, id);
  assert.equal(reads(), 2);
  win.__releaseServiceRead(); await settle();
  assert.ok(line().includes(`version ${current}`), line());
  assert.equal(reads(), 2);
});

test("Settings replaces a previous read failure when a new service answers", async t => {
  const { state, press, line, reads, push } = await settings(t);
  state.serviceReadFails = true;
  await press("view-settings");
  assert.match(line(), /could not be read/);
  state.serviceReadFails = false;
  state.statusFields = replacement;
  state.servicePortrait = portrait(current);
  await push();
  assert.ok(line().includes(`version ${current}`), line());
  assert.equal(reads(), 2);
});

for (const action of ["restart-service", "remove-service"]) test(`A same-version replacement retires the ${action} question`, async t => {
  const { win, doc, state, node, press, reads, line, push } = await settings(t);
  await press("view-settings"); await press(action);
  const question = node("service-manage-confirmation"), confirm = node("service-manage-confirm") as HTMLButtonElement;
  const original = question.textContent;
  assert.match(original ?? "", /editor/);
  assert.ok(!question.hidden && !confirm.disabled);
  state.holdNextServiceRead = true;
  state.statusFields = { ...first, pid: replacement.pid, startedAt: replacement.startedAt };
  state.servicePortrait = portrait(older, "editor", false);
  await push();
  assert.equal(confirm.disabled, true, "the former service is no longer the target");
  assert.equal(doc.activeElement, node("service-manage-title"));
  assert.equal(reads(), 2);
  win.__releaseServiceRead(); await settle();
  assert.ok(!question.hidden && confirm.disabled);
  assert.equal(question.textContent, original);
  assert.match(line(), /another copy/);
  assert.match(line(), /review again/i);
  await press("service-manage-cancel");
  assert.ok(node("restart-service").hidden && node("remove-service").hidden && node("stop-service").hidden);
  assert.equal(doc.activeElement, node("service-manage-action"));
  assert.ok(!node("service-manage-action").hidden);
});

// A reply that arrives after Cancel can take Restart and Remove away while one of them has focus.
const goneReplies = {
  "a service that is absent": { reply: { availability: "absent" }, action: "Set up again" },
  "a service that could not be read": { reply: { ...portrait(older), availability: "unknown", agents: null }, action: "Repair" },
  "another copy's service": { reply: portrait(older, "reader", false), action: "Repair" },
};
for (const button of ["restart-service", "remove-service"]) {
  for (const [name, { reply, action }] of Object.entries(goneReplies)) test(`${button} has focus when a reply about ${name} hides it: the service line takes the focus`, async t => {
    const { doc, state, node, press, reads, push } = await settings(t);
    await press("view-settings"); await press(button); await press("service-manage-cancel");
    assert.equal(doc.activeElement, node(button), "Cancel returns to the button that asked");
    state.agents = inventory("reader");
    state.servicePortrait = reply;
    await push();
    assert.equal(reads(), 2, "the reply was read after Cancel");
    assert.ok(node(button).hidden, "the reply hides the button");
    assert.equal(doc.activeElement, node("service-portrait"));
    assert.ok(!node("service-manage-action").hidden);
    assert.equal(node("service-manage-action").textContent, action);
    assert.ok(node("service-manage-confirmation").hidden, "no question opens");
  });

  test(`${button} keeps the focus when a reply leaves it in place`, async t => {
    const { doc, state, node, press, reads, push } = await settings(t);
    await press("view-settings"); await press(button); await press("service-manage-cancel");
    state.agents = inventory("reader");
    state.servicePortrait = portrait(older, "reader");
    await push();
    assert.equal(reads(), 2);
    assert.match(node("service-agent-names").textContent ?? "", /reader/);
    assert.equal(doc.activeElement, node(button));
  });

  test(`A reply that hides ${button} leaves the focus where the person moved it`, async t => {
    const { doc, state, node, press, reads, push } = await settings(t);
    await press("view-settings"); await press(button); await press("service-manage-cancel");
    node("settings-repair").focus();
    assert.equal(doc.activeElement, node("settings-repair"));
    state.agents = inventory("reader");
    state.servicePortrait = { availability: "absent" };
    await push();
    assert.equal(reads(), 2);
    assert.ok(node(button).hidden);
    assert.equal(doc.activeElement, node("settings-repair"));
  });
}

test("An agent-only change keeps the original question on the same service", async t => {
  const { state, node, press, reads, push } = await settings(t);
  await press("view-settings"); await press("restart-service");
  state.managers = [{ ...state.managers[0], observedAt: "2026-10-12T12:05:00Z" }];
  await push();
  assert.equal(reads(), 1);
  state.agents = inventory("reader");
  state.servicePortrait = portrait(older, "reader");
  await push();
  assert.equal(reads(), 2);
  assert.match(node("service-manage-agents").textContent ?? "", /editor/);
  assert.ok(!(node("service-manage-confirm") as HTMLButtonElement).disabled);
  await press("service-manage-cancel");
  assert.match(node("service-agent-names").textContent ?? "", /reader/);
});

test("A replacement while Settings is closed waits for the next visit", async t => {
  const { state, press, reads, line, push } = await settings(t);
  await press("view-settings"); await press("view-connection");
  state.statusFields = replacement;
  state.servicePortrait = portrait(current);
  await push();
  assert.equal(reads(), 1);
  await press("view-settings");
  assert.equal(reads(), 2);
  assert.ok(line().includes(`version ${current}`), line());
});
