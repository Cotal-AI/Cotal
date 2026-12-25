/** Presses every control of every scene, each in a fresh window, while whatever it starts never answers. A press has to show at once,
 *  and nothing it starts may hold up the rest of the window or leave the person without a way out. */
import assert from "node:assert/strict";
import { openRenderer } from "./browser.mjs";
import { openScene } from "./open.mjs";
import { chosenScenes } from "./scenes.mjs";

const CONTROLS = 'button, summary, select, input[type="checkbox"]';
const { browser, address, close } = await openRenderer();
const failed = [], lanes = Number(process.env.LANES ?? 4);
let pressed = 0, held = 0, answered = 0;
/** What stops the agents on this computer. It is sent by the button of a question, and by no other. */
const ENDS_AGENTS = ["stop", "restart", "remove-service"];

/** Runs in the page: what can be pressed now, by a name that finds it again. */
function controlsOf(selector) {
  return [...document.querySelectorAll(selector)].map((el, index) => ({ index, name: el.id || el.getAttribute("aria-label") || el.textContent.trim() || el.tagName, off: el.disabled || !el.getClientRects().length || el.getAttribute("aria-current") === "page" })).filter(({ off }) => !off);
}

/** Runs in the page: from now on nothing the window asks for answers, and the first frame after the press is looked at. */
function watch(el) {
  const native = window.__TAURI_INTERNALS__, invoke = native.invoke, calls = window.__calls = [], quiet = ["about", "status", "status-watch", "command-line", "service", "agent-apps", "repair-plan", "spaces"];
  const look = () => JSON.stringify([document.body.innerText, [...document.querySelectorAll("[aria-current], details[open], input, select")].map(item => item.id + item.value + item.checked + item.getAttribute("aria-current"))]);
  const before = look();
  el.addEventListener("click", () => {
    native.invoke = (command, args) => {
      const op = command === "daemon_request" ? args.request.op : command;
      if (quiet.includes(op) || command.startsWith("plugin:") || ["cancel_request", "desktop_presence", "set_connection_state", "set_update_notice", "say_to_screen_reader"].includes(command)) return invoke.call(native, command, args);
      calls.push(op);
      return new Promise(() => {});
    };
    requestAnimationFrame(() => { window.__frame = { answered: el.hasAttribute("data-click-feedback") || !el.isConnected, before }; });
  }, { capture: true, once: true });
  window.__changed = () => look() !== before;
}

async function pressOne(scene, name, position) {
  const opened = await openScene(browser, address, scene).catch(error => { failed.push(`${scene.name}: ${name}`); console.error(`FAILED ${scene.name}: ${name}\n${error.message}`); });
  if (!opened) return;
  const { context, page, errors } = opened;
  try {
    const target = (await page.evaluate(controlsOf, CONTROLS)).filter(control => control.name === name)[position];
    assert.ok(target, "it is there in a fresh window too");
    const control = page.locator(CONTROLS).nth(target.index);
    await control.evaluate(watch);
    const answers = await control.evaluate(el => el.closest('[role="group"]') !== null);
    if (await control.evaluate(el => el.localName === "select")) await control.selectOption({ index: 1 }), await control.dispatchEvent("click");
    else await control.click();
    await page.waitForFunction(() => window.__frame);
    assert.ok((await page.evaluate(() => window.__frame)).answered, "the press shows in the next frame");
    const calls = await page.evaluate(() => window.__calls);
    pressed++;
    if (calls.some(op => ENDS_AGENTS.includes(op))) { assert.ok(answers, `${calls.join(", ")} is sent without a question`); answered++; }
    if (calls.includes("repair-apply") && !answers) assert.equal(scene.native.replies["repair-plan"].steps.filter(step => step.outcome === "fix").length, 1, "several changes are sent without a question");
    if (!calls.length) return;
    held++;
    // What it asked for never answers. Everything else goes on.
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("button:disabled")].map(el => el.textContent.trim())), [], "no button is switched off while it waits");
    for (const [to, title] of [["view-apps", "Agent apps"], ["view-settings", "Settings"], ["view-connection", null]]) {
      await page.locator(`#${to}`).click();
      if (title) assert.equal(await page.locator("h1").textContent(), title, "the other pages open while it waits");
      else await page.locator("#connection-title").waitFor();
    }
    // Opening a page in the browser, a dismissal and a Cancel itself are over at once. The rest is work, and work has a way out.
    if (calls.every(op => ["open_browser", "dismiss_presence_offer", "open_codex_recovery", "app_update_cancel"].includes(op))) return;
    const out = page.getByRole("button", { name: /^(Cancel|Stop waiting)/ });
    for (const to of ["view-connection", "view-apps", "view-settings"]) {
      await page.locator(`#${to}`).click();
      if (await out.first().waitFor({ timeout: 3_600 }).then(() => true, () => false)) {
        const many = await out.count();
        await out.first().click();
        await page.waitForTimeout(80);
        assert.ok(await out.count() < many || await page.getByText("Stopping…").count() > 0, "the way out ends the wait");
        return;
      }
    }
    assert.fail(`there is no way out of ${calls.join(", ")}`);
  } catch (error) {
    failed.push(`${scene.name}: ${name}`);
    console.error(`FAILED ${scene.name}: ${name}\n${error.message}`);
  } finally {
    if (errors.length) { failed.push(`${scene.name}: ${name}`); console.error(`FAILED ${scene.name}: ${name}\n${errors.join("\n")}`); }
    await context.close();
  }
}

try {
  const jobs = [];
  for (const scene of chosenScenes()) {
    const opened = await openScene(browser, address, scene).catch(error => { failed.push(scene.name); console.error(`FAILED ${scene.name}\n${error.message}`); });
    if (!opened) continue;
    const { context, page } = opened;
    const seen = new Map();
    for (const { name } of await page.evaluate(controlsOf, CONTROLS)) { const position = seen.get(name) ?? 0; seen.set(name, position + 1); jobs.push(() => pressOne(scene, name, position)); }
    await context.close();
  }
  await Promise.all(Array.from({ length: lanes }, async () => { for (let job = jobs.shift(); job; job = jobs.shift()) await job(); }));
} finally { await close(); }
console.log(`${pressed} controls pressed, ${held} of them while what they started never answered. ${answered} answered the question before a stop, a restart or a removal, and no other control sent one.`);
assert.deepEqual(failed, [], "these controls failed");
assert.ok(held > 0, "at least one press waited for something");
if (!process.env.CASES) assert.ok(answered >= 8, "the questions before a stop, a restart and a removal were answered");
