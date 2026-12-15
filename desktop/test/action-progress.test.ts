import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

const page = '<div role="tablist"><button id="tab" role="tab" type="button">Settings</button></div><main><section id="apps-panel" role="tabpanel" hidden><p id="apps-message"></p></section><section id="other" role="tabpanel" hidden><div id="other-top"></div></section><section id="pane" role="tabpanel"><div id="notice-wrap"></div><button id="a" type="button">A</button><button id="b" type="button">B</button><form id="form"><button id="save" type="submit">Save</button></form></section></main>';
const later = () => new Promise<void>(resolve => setTimeout(resolve, 5));

async function presenter() {
  const output = await build({ logLevel: "silent", configFile: false, build: { write: false, lib: { entry: fileURLToPath(new URL("../src/action-progress.ts", import.meta.url)), formats: ["iife"], name: "progress" } } });
  const result = Array.isArray(output) ? output[0] : output;
  assert.ok("output" in result);
  const chunk = result.output.find(file => file.type === "chunk");
  assert.ok(chunk && "code" in chunk);
  const dom = new JSDOM(page, { runScripts: "outside-only", url: "http://localhost" });
  dom.window.eval(`${chunk.code};globalThis.progress = progress;`);
  dom.window.progress.trackActionControls();
  const doc = dom.window.document as Document;
  const marked = () => [...doc.querySelectorAll("[data-progress-control]")].map(element => element.id);
  return { dom, doc, api: dom.window.progress, marked };
}

test("a pressed tab is never a progress control: the pane's status line carries the progress with its own spinner", async () => {
  const { dom, doc, api, marked } = await presenter();
  try {
    doc.getElementById("tab")!.click();
    const end = api.beginActionProgress("Checking this computer…");
    assert.deepEqual(marked(), []);
    assert.equal(doc.getElementById("tab")!.getAttribute("aria-busy"), null);
    const line = doc.querySelector('[role="status"][data-action-progress]');
    assert.equal(line?.textContent, "Checking this computer…");
    assert.equal(line?.hasAttribute("data-progress-spinner"), true);
    end();
    assert.equal(doc.querySelector("[data-action-progress]"), null);
  } finally { dom.window.close(); }
});

test("a second press in the same task replaces the first, so a tab press then Repair credits Repair", async () => {
  const { dom, doc, api, marked } = await presenter();
  try {
    doc.getElementById("tab")!.click();
    doc.getElementById("a")!.click();
    const end = api.beginActionProgress("Working…");
    assert.deepEqual(marked(), ["a"]);
    assert.equal(doc.getElementById("a")!.getAttribute("aria-busy"), "true");
    assert.equal(doc.getElementById("tab")!.getAttribute("aria-busy"), null);
    end();
    await later();
  } finally { dom.window.close(); }
});

test("two quick presses on two action buttons mark the second", async () => {
  const { dom, doc, api, marked } = await presenter();
  try {
    doc.getElementById("a")!.click();
    const first = api.beginActionProgress("First…");
    doc.getElementById("b")!.click();
    const second = api.beginActionProgress("Second…");
    await new Promise<void>(resolve => dom.window.queueMicrotask(resolve));
    assert.deepEqual(marked(), ["b"]);
    assert.equal(doc.querySelector('[role="status"][data-action-progress]')?.textContent, "Second…");
    second();
    first();
    await later();
  } finally { dom.window.close(); }
});

test("a submit with no press before it credits the form's submit button", async () => {
  const { dom, doc, api, marked } = await presenter();
  try {
    doc.getElementById("form")!.addEventListener("submit", event => event.preventDefault());
    doc.getElementById("form")!.dispatchEvent(new dom.window.SubmitEvent("submit", { bubbles: true, cancelable: true }));
    const end = api.beginActionProgress("Saving…");
    assert.deepEqual(marked(), ["save"]);
    end();
    await later();
  } finally { dom.window.close(); }
});

test("a progress line shows only in the pane that was on screen when the work began, and returns with it", async () => {
  const { dom, doc, api } = await presenter();
  try {
    const end = api.beginActionProgress("Working…");
    assert.equal(doc.querySelectorAll("[data-action-progress]").length, 1);
    await later();
    doc.getElementById("pane")!.hidden = true;
    doc.getElementById("other")!.hidden = false;
    await later();
    assert.equal(doc.querySelectorAll("[data-action-progress]").length, 0, "nothing is drawn in a pane that did not start the work");
    doc.getElementById("other")!.hidden = true;
    doc.getElementById("pane")!.hidden = false;
    await later();
    assert.equal(doc.querySelector("[data-action-progress]")?.textContent, "Working…");
    end();
    assert.equal(doc.querySelector("[data-action-progress]"), null);
  } finally { dom.window.close(); }
});

test("navigation the action does itself takes the line with it; a later switch by the person hides it", async () => {
  const { dom, doc, api } = await presenter();
  const apps = doc.getElementById("apps-panel")!;
  const home = doc.getElementById("pane")!;
  try {
    doc.getElementById("a")!.click();
    const end = api.beginActionProgress("Opening…");
    home.hidden = true; apps.hidden = false;
    await new Promise<void>(resolve => dom.window.queueMicrotask(resolve));
    const line = doc.querySelector("[data-action-progress]");
    assert.equal(line?.textContent, "Opening…", "the first frame already shows the line");
    assert.equal(apps.contains(line), true, "it shows in the pane the action moved to");
    await later();
    assert.equal(doc.querySelectorAll("[data-action-progress]").length, 1);
    apps.hidden = true; home.hidden = false;
    await later();
    assert.equal(doc.querySelector("[data-action-progress]"), null, "a switch by the person afterwards hides it");
    home.hidden = true; apps.hidden = false;
    await later();
    assert.equal(apps.contains(doc.querySelector("[data-action-progress]")), true, "coming back shows it again");
    end();
    assert.equal(doc.querySelector("[data-action-progress]"), null);
  } finally { dom.window.close(); }
});

test("the events of one gesture keep the control that started it", async () => {
  const { dom, doc, api, marked } = await presenter();
  try {
    const save = doc.getElementById("save")!;
    doc.getElementById("form")!.addEventListener("submit", event => event.preventDefault());
    save.click();
    doc.getElementById("form")!.dispatchEvent(new dom.window.SubmitEvent("submit", { submitter: save, bubbles: true, cancelable: true }));
    const end = api.beginActionProgress("Saving…");
    assert.deepEqual(marked(), ["save"]);
    end();
    await later();
    assert.deepEqual(marked(), []);
  } finally { dom.window.close(); }
});

test("a form submitted by code keeps the control whose handler submitted it", async () => {
  const { dom, doc, api, marked } = await presenter();
  try {
    doc.getElementById("form")!.addEventListener("submit", event => event.preventDefault());
    doc.getElementById("a")!.click();
    doc.getElementById("form")!.dispatchEvent(new dom.window.SubmitEvent("submit", { bubbles: true, cancelable: true }));
    const end = api.beginActionProgress("Signing in…");
    assert.deepEqual(marked(), ["a"]);
    end();
    await later();
  } finally { dom.window.close(); }
});
