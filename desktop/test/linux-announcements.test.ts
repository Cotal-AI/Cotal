import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { sayLiveRegions } from "../src/linux-announcements";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

const page = '<p id="plain">Plain</p><div id="announcer" role="status" aria-live="polite">Ready</div><p id="note" aria-live="polite">Note: <b id="part">one</b></p><section id="other" hidden><p id="unseen" role="status"></p></section>';

/** The page with every sentence it says, in order. jsdom has no layout, so an element counts as shown when nothing around it is `hidden`. */
async function heard(run: (doc: Document, settled: () => Promise<void>, stop: () => void) => Promise<void>): Promise<string[]> {
  const { window } = new JSDOM(page);
  const before = { MutationObserver: globalThis.MutationObserver, Element: globalThis.Element };
  Object.assign(globalThis, { MutationObserver: window.MutationObserver, Element: window.Element });
  window.Element.prototype.getClientRects = function (this: Element) { return this.closest("[hidden]") ? [] : [{}]; };
  const said: string[] = [];
  const stop = sayLiveRegions(window.document.body, text => { said.push(text); });
  const settled = () => new Promise<void>(resolve => { setTimeout(resolve, 0); });
  try { await run(window.document, settled, stop); await settled(); } finally { stop(); window.close(); Object.assign(globalThis, before); }
  return said;
}

test("a changed live region is said once, as one sentence", async () => {
  assert.deepEqual(await heard(async (doc, settled) => {
    doc.getElementById("announcer")!.textContent = "Installing OpenCode.";
    await settled();
    doc.getElementById("part")!.textContent = "two";
    doc.getElementById("part")!.firstChild!.nodeValue = "three";
  }), ["Installing OpenCode.", "Note: three"]);
});

test("nothing is said for the text already there, for other text, or for the same text written again", async () => {
  assert.deepEqual(await heard(async (doc, settled) => {
    doc.getElementById("plain")!.textContent = "Changed";
    doc.getElementById("announcer")!.textContent = "Ready";
    await settled();
  }), []);
});

test("a region that is emptied and set again says it again", async () => {
  assert.deepEqual(await heard(async (doc, settled) => {
    const region = doc.getElementById("announcer")!;
    region.textContent = "";
    await settled();
    region.textContent = "Ready";
  }), ["Ready"]);
});

test("a region nobody can see says nothing, and one shown together with its text does", async () => {
  assert.deepEqual(await heard(async (doc, settled) => {
    doc.getElementById("unseen")!.textContent = "Not shown.";
    await settled();
    doc.getElementById("other")!.hidden = false;
    doc.getElementById("unseen")!.textContent = "Shown.";
  }), ["Shown."]);
});

/** A message that is put into the window with its text already in it, as the progress of an action is. */
const message = (doc: Document, text: string) => {
  const region = doc.createElement("p");
  region.setAttribute("role", "status");
  region.textContent = text;
  return region;
};

test("a message put into the window with its text is said, also when it comes back later", async () => {
  assert.deepEqual(await heard(async (doc, settled) => {
    const progress = message(doc, "Installing OpenCode.");
    doc.getElementById("plain")!.after(progress);
    await settled();
    progress.remove();
    await settled();
    doc.getElementById("plain")!.after(progress);
  }), ["Installing OpenCode.", "Installing OpenCode."]);
});

test("a message that is only moved, or whose list is drawn again, is said once", async () => {
  assert.deepEqual(await heard(async (doc, settled) => {
    const progress = message(doc, "Installing OpenCode.");
    doc.getElementById("plain")!.after(progress);
    await settled();
    doc.getElementById("note")!.after(progress);
    await settled();
    const list = doc.createElement("div");
    list.append(message(doc, "Removing Work."));
    doc.body.append(list);
    await settled();
    list.replaceChildren(message(doc, "Removing Work."));
  }), ["Installing OpenCode.", "Removing Work."]);
});

test("a message that is shown is said, and a page that is opened is not read out", async () => {
  assert.deepEqual(await heard(async (doc, settled) => {
    const result = doc.createElement("div");
    result.hidden = true;
    result.append(message(doc, "The service did not stop."));
    const page = doc.createElement("section");
    page.hidden = true;
    page.innerHTML = '<div><p role="status">Up to date.</p></div>';
    doc.body.append(result, page);
    await settled();
    page.hidden = false;
    await settled();
    result.hidden = false;
    await settled();
    result.hidden = true;
    result.hidden = false;
  }), ["The service did not stop."]);
});

test("a text two regions get at once is said once, and each says its own text", async () => {
  assert.deepEqual(await heard(async (doc, settled) => {
    const progress = message(doc, "");
    doc.body.append(progress);
    await settled();
    progress.textContent = doc.getElementById("announcer")!.textContent = "Checking the service.";
    await settled();
    progress.textContent = "Moving the service.";
    doc.getElementById("announcer")!.textContent = "Repair is running.";
  }), ["Checking the service.", "Moving the service.", "Repair is running."]);
});

test("nothing is said after it was stopped", async () => {
  assert.deepEqual(await heard(async (doc, settled, stop) => {
    stop();
    doc.getElementById("announcer")!.textContent = "Installing OpenCode.";
    await settled();
  }), []);
});

test("a page that is put into the window isn't read out, what stands above its title and an alert on it are", async () => {
  assert.deepEqual(await heard(async (doc, settled) => {
    const notice = message(doc, "The update is ready."), title = doc.createElement("h1"), list = doc.createElement("div");
    title.textContent = "Settings";
    list.innerHTML = '<p id="version" role="status">You are up to date.</p><p role="alert">The service did not stop.</p>';
    doc.getElementById("plain")!.replaceWith(notice, title, list);
    await settled();
    doc.getElementById("version")!.textContent = "Checking for updates.";
  }), ["The update is ready.", "The service did not stop.", "Checking for updates."]);
});

test("two paragraphs of one region don't run into each other, and a word in bold isn't torn off", async () => {
  assert.deepEqual(await heard(async doc => {
    doc.getElementById("announcer")!.innerHTML = "<div><p>Jcode wasn't installed</p><p>Cotal couldn't reach jcode.<b>sh</b>.</p></div>";
  }), ["Jcode wasn't installed Cotal couldn't reach jcode.sh."]);
});
