import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mock, test } from "node:test";
import { sayAfterFocus } from "../src/mac-announcements";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

const page = `<div id="spoken" role="status"></div><button id="other">Other</button>
  <ul><li id="row"><div id="title" tabindex="-1">Jcode</div><button id="install">Install</button><div id="state"></div></li></ul>`;

interface Window { doc: Document; id(name: string): HTMLElement; say(text: string, role?: string): void; after(ms: number): Promise<void> }

/** Everything that is said, with the time. What is said goes into the window's own line, as the app does it. jsdom has no layout, so everything counts as shown. */
async function heard(run: (window: Window) => Promise<void>): Promise<[number, string][]> {
  const { window } = new JSDOM(page), doc: Document = window.document, id = (name: string) => doc.getElementById(name)!;
  const before = { MutationObserver: globalThis.MutationObserver, Element: globalThis.Element };
  Object.assign(globalThis, { MutationObserver: window.MutationObserver, Element: window.Element });
  window.Element.prototype.getClientRects = () => [{}];
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const said: [number, string][] = [], stop = sayAfterFocus(doc.body, text => { said.push([Date.now(), text]); id("spoken").textContent = text; });
  const settled = () => new Promise<void>(resolve => { setImmediate(resolve); });
  const after = async (ms: number) => { await settled(); for (let left = ms; left > 0; left -= 100) { mock.timers.tick(Math.min(left, 100)); await settled(); } };
  const say = (text: string, role = "status") => { id("state").innerHTML = text && `<p role="${role}">${text}</p>`; };
  try { await run({ doc, id, say, after }); await after(10_000); } finally { stop(); mock.timers.reset(); window.close(); Object.assign(globalThis, before); }
  return said;
}

test("a failure that comes right after the focus moved is said once, two seconds after it", async () => {
  assert.deepEqual(await heard(async ({ id, say, after }) => {
    id("title").focus();
    say("Installing Jcode…");
    await after(400);
    say("Jcode wasn't installed", "alert");
  }), [[2_400, "Jcode wasn't installed"]]);
});

test("a text that comes just before the focus moves is said too", async () => {
  assert.deepEqual(await heard(async ({ id, say, after }) => {
    await after(5_000);
    say("Installing Jcode…");
    await after(100);
    id("title").focus();
  }), [[7_100, "Installing Jcode…"]]);
});

test("what comes while the focus stays is left to VoiceOver", async () => {
  assert.deepEqual(await heard(async ({ id, say, after }) => {
    id("title").focus();
    await after(4_000);
    say("Jcode is installed.");
  }), []);
});

test("a text that is gone by then isn't said", async () => {
  assert.deepEqual(await heard(async ({ id, say, after }) => {
    id("title").focus();
    say("Installing Jcode…");
    await after(1_000);
    say("");
  }), []);
});

test("while the focus goes on moving it waits, and then says everything that stands there in one go", async () => {
  assert.deepEqual(await heard(async ({ doc, id, say, after }) => {
    id("title").focus();
    say("Jcode wasn't installed", "alert");
    await after(1_500);
    id("install").focus();
    await after(1_500);
    id("other").focus();
    const note = doc.createElement("p");
    note.setAttribute("role", "status");
    note.textContent = "OpenCode is installed.";
    doc.body.append(note);
  }), [[5_000, "Jcode wasn't installed. OpenCode is installed."]]);
});

test("a question that takes the focus isn't read a second time", async () => {
  assert.deepEqual(await heard(async ({ doc, id }) => {
    const ask = doc.createElement("div");
    ask.tabIndex = -1;
    ask.innerHTML = '<div aria-live="polite">Remove Jcode from this computer?</div>';
    id("row").append(ask);
    ask.focus();
  }), []);
});
