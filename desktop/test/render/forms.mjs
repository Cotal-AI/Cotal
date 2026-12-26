/** Fills each form of the window with another valid value and leaves it again. Its own button sends the value once and changes nothing else.
 *  Cancel and Escape change nothing at all, however they are pressed. And a press that starts something never stops it too. */
import assert from "node:assert/strict";
import { openRenderer } from "./browser.mjs";
import { openScene } from "./open.mjs";
import { isRead } from "./reads.mjs";
import { scenes } from "./scenes.mjs";

const HOST = "https://cloud.example.com/api/auth";
const FORMS = {
  "Rename this computer": { from: "settings-rename", value: "workbench", send: "Save", op: "name", carries: body => body.name === "workbench" },
  "Another Cotal host": { from: "settings", act: page => page.getByRole("button", { name: "Add account" }).click(), value: HOST, send: "Sign in", op: "login", carries: body => JSON.stringify(body).includes(HOST) },
};
const named = (page, name) => page.locator("form").getByRole("button", { name, exact: true });
/** Every way to leave a form, and how often its value is sent by then. One that `stays` open wasn't left. */
const WAYS = {
  "a click on Cancel": { leave: page => named(page, "Cancel").click(), sent: 0 },
  "Enter on Cancel": { leave: async page => { await named(page, "Cancel").focus(); await page.keyboard.press("Enter"); }, sent: 0 },
  "Space on Cancel": { leave: async page => { await named(page, "Cancel").focus(); await page.keyboard.press("Space"); }, sent: 0 },
  Escape: { leave: page => page.keyboard.press("Escape"), sent: 0 },
  "a click on its own button": { leave: (page, send) => named(page, send).click(), sent: 1 },
  // The first click opened the form, and its button turned up under the pointer.
  "the second click of a double click, on its own button": { leave: (page, send) => named(page, send).dispatchEvent("click", { detail: 2 }), sent: 0, stays: true },
  "Enter in its field": { leave: page => page.keyboard.press("Enter"), sent: 1 },
};

const hold = key => async (page, button) => {
  await button.focus();
  for (let i = 0; i < 40; i++) { await page.keyboard.down(key); await page.waitForTimeout(15); }
  await page.keyboard.up(key);
};
/** Presses that go on after the button they are for has made way for Cancel. */
const PRESSES = { "one click": (_, button) => button.click(), "a double click": (_, button) => button.dblclick(), "three clicks": (_, button) => button.click({ clickCount: 3 }), "Enter, held down": hold("Enter"), "Space, held down": hold("Space") };

const { browser, address, close } = await openRenderer(), failed = [];
let left = 0, kept = 0;
try {
  for (const [form, { from, act, value, send, op, carries }] of Object.entries(FORMS)) for (const [way, { leave, sent, stays }] of Object.entries(WAYS)) try {
    const scene = scenes.find(item => item.name === from), { page, context } = await openScene(browser, address, { ...scene, native: structuredClone(scene.native) });
    await act?.(page);
    const field = page.locator("form input");
    assert.notEqual(await field.inputValue(), value, "the value is another one");
    await field.fill(value);
    const before = await page.evaluate(() => window.__asked.length);
    await leave(page, send);
    await page.waitForTimeout(400);
    const asked = (await page.evaluate(at => window.__asked.slice(at), before)).filter(body => !isRead(body));
    assert.deepEqual(asked.map(body => body.op ?? body.command), Array(sent).fill(op), "what it changes");
    assert.ok(asked.every(carries), "it carries what was typed");
    assert.equal(await page.locator("form").count(), stays ? 1 : 0, stays ? "the form is still open" : "the form is gone");
    left++;
    console.log(`ok   ${form}, ${way}: ${op} sent ${asked.length} times`);
    await context.close();
  } catch (error) { failed.push(`${form}, ${way}`); console.log(`BAD  ${form}, ${way}: ${error.message}`); }
  for (const [way, press] of Object.entries(PRESSES)) try {
    const { native, act } = scenes.find(item => item.name === "apps-windows"), { page, context } = await openScene(browser, address, { native: { ...structuredClone(native), hold: ["agent-app-install"] }, act });
    const cancel = page.getByRole("button", { name: "Cancel: Codex" }), row = page.locator('[data-row="Codex"]');
    await page.evaluate(() => { const native = window.__TAURI_INTERNALS__, { invoke } = native; window.__stopped = 0; native.invoke = (command, args) => { if (command === "cancel_request") window.__stopped++; return invoke.call(native, command, args); }; });
    await press(page, page.getByRole("button", { name: "Install: Codex" }));
    await cancel.waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__asked.filter(({ op }) => op === "agent-app-install").length), 1, "it was started once");
    assert.equal(await page.evaluate(() => window.__stopped), 0, "and the same press didn't stop it");
    assert.ok(!(await row.innerText()).includes("Stopping"), "the row says that it goes on");
    // The next press is meant for Cancel, also when it is a double click.
    await cancel.dblclick();
    await page.waitForFunction(() => window.__stopped > 0);
    kept++;
    console.log(`ok   Install pressed with ${way}: started once, and stopped only by Cancel`);
    await context.close();
  } catch (error) { failed.push(`Install, ${way}`); console.log(`BAD  Install, ${way}: ${error.message}`); }
} finally { await close(); }
assert.deepEqual(failed, [], "these forms failed");
assert.equal(kept, Object.keys(PRESSES).length);
assert.equal(left, Object.keys(FORMS).length * Object.keys(WAYS).length);
