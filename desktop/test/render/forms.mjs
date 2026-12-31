/** Fills each form of the window with another valid value and leaves it again. Its own button sends the value once and changes nothing else.
 *  Cancel and Escape change nothing at all, however they are pressed. A press that starts something never stops it too, and the press that
 *  opens the question about Full access never answers it. */
import assert from "node:assert/strict";
import { openRenderer } from "./browser.mjs";
import { openScene } from "./open.mjs";
import { isRead } from "./reads.mjs";
import { scenes } from "./scenes.mjs";

const HOST = "https://cloud.example.com/api/auth";
const FORMS = {
  "Rename this computer": { from: "settings-rename", value: "workbench", send: "Save", op: "name", carries: body => body.name === "workbench" },
  "Another Cotal server": { from: "settings", act: page => page.getByRole("button", { name: "Add account" }).click(), value: "cloud.example.com/machines?space=acme", send: "Sign in", op: "login", carries: body => JSON.stringify(body).includes(HOST) },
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
/** Presses that go on after the button they are for has made way for another. */
const PRESSES = { "one click": (_, button) => button.click(), "a double click": (_, button) => button.dblclick(), "three clicks": (_, button) => button.click({ clickCount: 3 }), "Enter, held down": hold("Enter"), "Space, held down": hold("Space") };
/** The ways to open the question about Full access: five clicks also reach what stands there while it opens. */
const OPENINGS = { ...PRESSES, "five clicks in one place": async (page, button) => { const { x, y } = await button.boundingBox(); for (let i = 0; i < 5; i++) await page.mouse.click(x + 5, y + 5); } };
/** And the presses that are meant for the question, from its text on. */
const ANSWERS = { "Tab, then Enter": { keys: ["Tab", "Enter"], sent: 1 }, "Tab, then Space": { keys: ["Tab", "Space"], sent: 1 }, "Enter on the text": { keys: ["Enter"], sent: 0 }, Escape: { keys: ["Escape"], sent: 0 } };

const FULL_ACCESS_ACTIONS = {
  "Reset to Not decided": { access: { choice: "allowed", record: "3".repeat(64) }, choices: ["undecided"] },
  "Check again": { access: { choice: "unreadable" }, choices: [] },
};

async function pressFullAccessAction(page, action, held, choices) {
  const row = page.locator('[data-row="Full access"]');
  const button = row.getByRole("button", { name: `${action}: Full access` });
  await button.waitFor();
  await page.evaluate(() => {
    const native = window.__TAURI_INTERNALS__, invoke = native.invoke;
    let first = true;
    native.invoke = async (command, args) => {
      const answer = invoke.call(native, command, args);
      if (first && command === "daemon_request" && args.request.op === "full-access") {
        first = false;
        await new Promise(resolve => { window.__finishFullAccess = resolve; });
      }
      return answer;
    };
  });
  const before = await page.evaluate(() => window.__asked.length);
  await button.focus();
  if (held) await page.keyboard.down("Enter");
  else await page.keyboard.press("Enter");
  try {
    await page.waitForFunction(at => window.__asked.slice(at).some(({ op }) => op === "full-access"), before);
    await button.waitFor({ state: "detached" });
    if (held) {
      for (let i = 0; i < 10; i++) await page.keyboard.down("Enter");
    } else await page.keyboard.press("Enter");
  } finally { if (held) await page.keyboard.up("Enter"); }
  const requests = () => page.evaluate(at => window.__asked.slice(at).filter(({ op }) => op === "full-access"), before);
  assert.deepEqual((await requests()).map(({ choice }) => choice), choices.length ? choices : [undefined]);
  assert.ok(await row.evaluate(el => el.contains(document.activeElement) && !document.activeElement.matches("button")), "focus stays on non-action text in the row");
  await page.evaluate(() => window.__finishFullAccess());
  await page.waitForFunction(() => !document.querySelector('[data-row="Full access"][data-operation]'));
  await page.keyboard.press("Enter");
  assert.deepEqual((await requests()).flatMap(({ choice }) => choice === undefined ? [] : [choice]), choices);
  assert.ok(await row.evaluate(el => el.contains(document.activeElement) && !document.activeElement.matches("button")), "focus is still on text after the reply");
}

const { browser, address, close } = await openRenderer(), failed = [];
let left = 0, kept = 0, asked = 0, safe = 0, reviewed = 0, removals = 0;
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
  for (const [way, open] of Object.entries(PRESSES)) try {
    const { native } = scenes.find(item => item.name === "app-sign-out-asks");
    const { page, context } = await openScene(browser, address, { native: structuredClone(native), act: page => page.getByRole("button", { name: /^Agent apps/ }).click() });
    await page.getByRole("button", { name: "More: Claude Code" }).click();
    const button = page.getByRole("button", { name: "Sign out: Claude Code" });
    const question = page.getByRole("group", { name: /Sign out of Claude Code/ });
    const count = () => page.evaluate(() => window.__asked.filter(({ op, stop }) => op === "agent-app-sign-out" && Array.isArray(stop)).length);
    await open(page, button);
    await page.waitForTimeout(300);
    assert.equal(await count(), 0, "opening the sign-out review does not answer it");
    if (!await question.count()) await button.click();
    await question.waitFor();
    await page.keyboard.press("Enter");
    assert.equal(await count(), 0, "Enter on the confirmation text does not answer it");
    await question.getByRole("button", { name: "Cancel" }).click();
    assert.equal(await count(), 0, "Cancel does not sign out");
    await context.close();
    reviewed++;
    console.log(`ok   Sign out opened with ${way}: nothing was sent until its own button is pressed`);
  } catch (error) { failed.push(`Sign out, ${way}`); console.log(`BAD  Sign out, ${way}: ${error.message}`); }
  for (const [way, open] of Object.entries(PRESSES)) try {
    const { native } = scenes.find(item => item.name === "app-removed");
    const { page, context } = await openScene(browser, address, { native: structuredClone(native), act: page => page.getByRole("button", { name: /^Agent apps/ }).click() });
    try {
      const more = page.getByRole("button", { name: "More: Codex" }), remove = page.getByRole("button", { name: "Remove: Codex" });
      const question = page.getByRole("group", { name: /Remove Codex from this computer/ });
      const count = () => page.evaluate(() => window.__asked.filter(({ op }) => op === "agent-app-remove").length);
      await more.click();
      await open(page, remove);
      assert.equal(await count(), 0, "opening Remove does not confirm it");
      if (!await question.count()) { if (!await remove.count()) await more.click(); await remove.click(); }
      await question.waitFor();
      await page.keyboard.press("Enter");
      assert.equal(await count(), 0, "Enter on the confirmation text does not remove");
      await question.getByRole("button", { name: "Cancel" }).click();
      assert.equal(await count(), 0, "Cancel does not remove");
      await more.click();
      await remove.click();
      await question.getByRole("button", { name: "Remove", exact: true }).click();
      assert.equal(await count(), 1, "the explicit answer removes once");
      removals++;
      console.log(`ok   Remove opened with ${way}: only its confirmation sends a request`);
    } finally { await context.close(); }
  } catch (error) { failed.push(`Remove, ${way}`); console.log(`BAD  Remove, ${way}: ${error.message}`); }
  for (const [way, open] of Object.entries(OPENINGS)) for (const [answer, { keys, sent }] of Object.entries(ANSWERS)) try {
    const { native, act } = scenes.find(item => item.name === "settings"), { texts } = scenes.find(item => item.name === "full-access-asks").native;
    const { page, context } = await openScene(browser, address, { native: { ...structuredClone(native), texts }, act });
    const button = page.getByRole("button", { name: /^Review and allow/ }), question = page.getByRole("group", { name: /Full access for Claude Code on this computer/ });
    const answers = () => page.evaluate(() => window.__asked.filter(({ command }) => command === "answer_full_access_review").map(({ ticket }) => ticket));
    await open(page, button);
    await page.waitForTimeout(300);
    assert.deepEqual(await answers(), [], "the press that opened it answered it");
    // A second click may have been the Cancel that stood there while it opened. Then no question is there, and the next press opens one.
    const stayed = await question.count() === 1;
    if (!stayed) await button.click();
    await question.waitFor();
    const opened = await page.evaluate(() => window.__asked.filter(({ command }) => command === "open_full_access_review").length);
    if (way.endsWith("held down")) assert.ok(stayed && opened === 1, "holding the key opened one question, and that one stayed");
    const onText = () => question.evaluate(el => document.activeElement === el);
    if (/double|three|five/.test(way) && !await onText()) {
      // The clicks that went on landed beside the question, and a browser takes the focus away then. It is on no button. A click on the
      // text brings it back.
      assert.ok(await page.evaluate(() => document.activeElement === document.body), "the focus is on nothing");
      await question.getByText(texts.allowed[0]).first().click();
    }
    assert.ok(await onText(), "the focus is on the text");
    for (const key of keys) await page.keyboard.press(key);
    await page.waitForTimeout(300);
    const given = await answers();
    assert.equal(given.length, sent, "how often it was answered");
    assert.deepEqual(given, Array(sent).fill(`ticket-${opened}`), "with the ticket of the question that was open");
    assert.deepEqual(await page.evaluate(() => window.__asked.filter(({ op, choice }) => op === "full-access" && choice !== undefined)), [], "no press reached Never allow, the first button on the row");
    if (sent) await page.locator("main").getByText("Everyone who may start agents on this computer").first().waitFor();
    assert.equal(await question.count(), answer === "Enter on the text" ? 1 : 0, "whether it is still open");
    asked++;
    console.log(`ok   Full access opened with ${way}, then ${answer}: answered ${given.length} times`);
    await context.close();
  } catch (error) { failed.push(`Full access, ${way}, ${answer}`); console.log(`BAD  Full access, ${way}, ${answer}: ${error.message}`); }
  for (const [action, { access, choices }] of Object.entries(FULL_ACCESS_ACTIONS)) for (const held of [false, true]) {
    const name = `Full access ${action}, ${held ? "held Enter" : "second Enter"}`;
    const scene = scenes.find(item => item.name === "settings");
    try {
      const { page, context } = await openScene(browser, address, { ...scene, native: { ...structuredClone(scene.native), access } });
      try { await pressFullAccessAction(page, action, held, choices); }
      finally { await context.close(); }
      safe++;
      console.log(`ok   ${name}: no extra choice saved`);
    } catch (error) { failed.push(name); console.log(`BAD  ${name}: ${error.message}`); }
  }
} finally { await close(); }
assert.deepEqual(failed, [], "these forms failed");
assert.equal(kept, Object.keys(PRESSES).length);
assert.equal(left, Object.keys(FORMS).length * Object.keys(WAYS).length);
assert.equal(asked, Object.keys(OPENINGS).length * Object.keys(ANSWERS).length);
assert.equal(safe, Object.keys(FULL_ACCESS_ACTIONS).length * 2);
assert.equal(reviewed, Object.keys(PRESSES).length);
assert.equal(removals, Object.keys(PRESSES).length);
