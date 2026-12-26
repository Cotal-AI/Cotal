/** Fills each form of the window with another valid value and leaves it again. Its own button sends the value once. Cancel and Escape send
 *  nothing, however they are pressed. */
import assert from "node:assert/strict";
import { openRenderer } from "./browser.mjs";
import { openScene } from "./open.mjs";
import { scenes } from "./scenes.mjs";

const HOST = "https://cloud.example.com/api/auth";
const FORMS = {
  "Rename this computer": { from: "settings-rename", value: "workbench", send: "Save", op: "name", carries: body => body.name === "workbench" },
  "Another Cotal host": { from: "settings", act: page => page.getByRole("button", { name: "Add account" }).click(), value: HOST, send: "Sign in", op: "login", carries: body => JSON.stringify(body).includes(HOST) },
};
const named = (page, name) => page.locator("form").getByRole("button", { name, exact: true });
/** Every way to leave a form, and how often its value is sent by then. */
const WAYS = {
  "a click on Cancel": { leave: page => named(page, "Cancel").click(), sent: 0 },
  "Enter on Cancel": { leave: async page => { await named(page, "Cancel").focus(); await page.keyboard.press("Enter"); }, sent: 0 },
  "Space on Cancel": { leave: async page => { await named(page, "Cancel").focus(); await page.keyboard.press("Space"); }, sent: 0 },
  Escape: { leave: page => page.keyboard.press("Escape"), sent: 0 },
  "a click on its own button": { leave: (page, send) => named(page, send).click(), sent: 1 },
  "Enter in its field": { leave: page => page.keyboard.press("Enter"), sent: 1 },
};

const { browser, address, close } = await openRenderer(), failed = [];
let left = 0;
try {
  for (const [form, { from, act, value, send, op, carries }] of Object.entries(FORMS)) for (const [way, { leave, sent }] of Object.entries(WAYS)) try {
    const scene = scenes.find(item => item.name === from), { page, context } = await openScene(browser, address, { ...scene, native: structuredClone(scene.native) });
    await act?.(page);
    const field = page.locator("form input");
    assert.notEqual(await field.inputValue(), value, "the value is another one");
    await field.fill(value);
    await leave(page, send);
    await page.waitForTimeout(400);
    const asked = await page.evaluate(name => window.__asked.filter(body => body.op === name), op);
    assert.equal(asked.length, sent, `${op} was sent ${asked.length} times`);
    assert.ok(asked.every(carries), "it carries what was typed");
    assert.equal(await page.locator("form").count(), 0, "the form is gone");
    left++;
    console.log(`ok   ${form}, ${way}: ${op} sent ${asked.length} times`);
    await context.close();
  } catch (error) { failed.push(`${form}, ${way}`); console.log(`BAD  ${form}, ${way}: ${error.message}`); }
} finally { await close(); }
assert.deepEqual(failed, [], "these forms failed");
assert.equal(left, Object.keys(FORMS).length * Object.keys(WAYS).length);
