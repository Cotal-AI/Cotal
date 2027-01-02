/** Presses every control of every scene, each in a fresh window, while whatever it starts never answers. A press has to show at once,
 *  and nothing it starts may hold up the rest of the window or leave the person without a way out. */
import assert from "node:assert/strict";
import { openRenderer } from "./browser.mjs";
import { openScene } from "./open.mjs";
import { chosenScenes } from "./scenes.mjs";

const CONTROLS = 'button, summary, select, input[type="checkbox"], input[type="radio"]';
const { browser, address, close } = await openRenderer();
const failed = [], lanes = Number(process.env.LANES ?? 4);
let pressed = 0, held = 0, answered = 0, left = 0;
/** What stops the agents on this computer, with the question it needs a yes to. No other button sends it. */
const ENDS_AGENTS = { stop: /^Stop the background service\?/, restart: /^Restart the background service\?/, "remove-service": /^Remove the background service\?/ };

/** Runs in the page: what can be pressed now, by a name that finds it again. */
function controlsOf(selector) {
  return [...document.querySelectorAll(selector)].map((el, index) => ({ index, name: el.id || el.getAttribute("aria-label") || el.textContent.trim() || el.tagName, off: el.disabled || el.getAttribute("aria-disabled") === "true" || !el.getClientRects().length || el.getAttribute("aria-current") === "page" || el.type === "radio" && el.checked })).filter(({ off }) => !off);
}

/** Runs in the page: from the press on nothing the window asks for answers, and the first frame after it is looked at. */
function watch(el) {
  const native = window.__TAURI_INTERNALS__, invoke = native.invoke, calls = window.__calls = [], ended = window.__ended = [], quiet = ["about", "status", "status-watch", "command-line", "service", "agent-apps", "repair-plan", "spaces"];
  const look = () => JSON.stringify([document.body.innerText, [...document.querySelectorAll("[aria-current], details[open], input, select")].map(item => item.id + item.value + item.checked + item.getAttribute("aria-current"))]);
  // What a choice shows once it is made is the choice itself.
  const before = look(), pressed = el.localName === "select" ? "change" : "click", ring = getComputedStyle(el).boxShadow;
  el.addEventListener(pressed, () => {
    window.__watched = Date.now();
    native.invoke = (command, args) => {
      if (command === "cancel_request") ended.push(args.id);
      const op = command === "daemon_request" ? args.request.op : command;
      // Opening Settings reads these two choices again by itself. Changing one sends the new choice along. A refresh is work: it asks the
      // accounts, or lets the service find new apps, which may restart it.
      const read = quiet.includes(op) && args.request?.refresh !== true || ["update-policy", "full-access"].includes(op) && Object.keys(args.request).length === 1;
      // A real read takes longer than the frame it was asked in.
      if (read && command === "daemon_request") return new Promise(done => setTimeout(done, 50)).then(() => invoke.call(native, command, args));
      if (read || command.startsWith("plugin:") || ["cancel_request", "desktop_presence", "set_connection_state", "set_update_notice", "say_to_screen_reader"].includes(command)) return invoke.call(native, command, args);
      calls.push(op);
      // Leaving a question has to reach the one that is open.
      if (op === "close_full_access_review") return invoke.call(native, command, args);
      // What the press itself started. Anything that follows by itself, such as looking for new apps, is not what its Cancel is for.
      window.__first ??= { op, id: args.id };
      return new Promise(done => { if (op === "open_full_access_review") window.__late = () => done(invoke.call(native, command, args)); });
    };
    // The frame that is drawn next has to look different: the control's own ring, or what stands in its place.
    requestAnimationFrame(() => { window.__frame = { answered: el.isConnected && getComputedStyle(el).boxShadow !== ring || look() !== before }; });
  }, { capture: true, once: true });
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
    // The question this control answers, where it is the button that says yes to one.
    const answers = await control.evaluate(el => { const group = el.closest('[role="group"]'); return group?.querySelector("button") === el ? group.textContent : undefined; });
    if (await control.evaluate(el => el.localName === "select")) await control.selectOption({ index: 1 });
    else await control.click();
    await page.waitForFunction(() => window.__frame);
    assert.ok((await page.evaluate(() => window.__frame)).answered, "the press shows in the next frame");
    const calls = await page.evaluate(() => window.__calls);
    pressed++;
    for (const op of calls.filter(op => op in ENDS_AGENTS)) { assert.match(answers ?? "", ENDS_AGENTS[op], `${op} is sent without its question`); answered++; }
    // A step with a digest of its own has a button of its own, and no other press sends it.
    if (calls.includes("repair-apply") && !answers) assert.equal(scene.native.replies["repair-plan"].steps.filter(step => step.outcome === "fix" && !step.digest).length, 1, "several changes are sent without a question");
    if (!calls.length) return;
    held++;
    // What it asked for never answers. Everything else goes on.
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("button:disabled")].map(el => el.textContent.trim())), [], "no button is switched off while it waits");
    for (const [to, title] of [["view-apps", "Agent apps"], ["view-settings", "Settings"], ["view-connection", null]]) {
      await page.locator(`#${to}`).click();
      if (title) assert.equal(await page.locator("h1").textContent(), title, "the other pages open while it waits");
      else await page.locator("#connection-title").waitFor();
    }
    // Opening a page in the browser or in the system's settings, a dismissal and a Cancel itself are over at once. The rest is work, and
    // work has a way out.
    if (calls.every(op => ["open_browser", "open_developer_settings", "dismiss_presence_offer", "app_update_cancel", "close_full_access_review"].includes(op))) return;
    // The question about Full access is over once it is out of sight, so leaving its page was the way out.
    if (calls.includes("open_full_access_review")) {
      assert.ok(await page.evaluate(() => window.__ended.includes(window.__first.id)), "leaving the page stops the question while it opens");
      // It opened all the same, because the stop came too late. Then the program behind it has to be told as well.
      await page.evaluate(() => window.__late());
      await page.locator("#view-settings").click();
      await page.waitForTimeout(150);
      const { open, last, closed } = await page.evaluate(() => ({ ...window.__question(), closed: window.__asked.filter(({ command }) => command === "close_full_access_review").map(({ ticket }) => ticket) }));
      assert.deepEqual([open, closed.at(-1)], [undefined, last], "and that question is closed by its own ticket");
      assert.deepEqual([await page.getByRole("group", { name: /Full access for Claude Code/ }).count(), await page.locator('main [data-operation="full-access"]').count()], [0, 0], "a question that opens after that is not shown, and nothing of it still runs");
      left++;
      return;
    }
    // It has to be the way out of what this press began, and of nothing else that runs in the window.
    for (const to of ["view-connection", "view-apps", "view-settings"]) {
      await page.locator(`#${to}`).click();
      const began = await page.evaluate(() => [...document.querySelectorAll("main [data-operation]")].find(row => Number(row.dataset.started) >= window.__watched)?.dataset.operation);
      if (began === undefined) continue;
      const row = page.locator(`main [data-operation="${began}"]`).first(), out = row.getByRole("button", { name: /^(Cancel|Finish in background)/ }).first();
      // "Finish in background" comes at the first full second after 3, counted by a row that a page change drew anew. A busy computer adds to that.
      await out.waitFor({ timeout: 10_000 }).catch(() => assert.fail(`${began} has no way out`));
      const cancels = /^Cancel/.test(await out.getAttribute("aria-label") ?? await out.textContent());
      await out.click();
      await page.waitForTimeout(80);
      assert.ok(await row.count() === 0 || await row.getByText("Stopping…").count() > 0, `the way out of ${began} ends it`);
      // A Cancel has to reach the very request that this press sent, and not only the row. The app's own updater has one Cancel for its work.
      const { first: { op, id }, ended, later } = await page.evaluate(() => ({ first: window.__first, ended: window.__ended, later: window.__calls }));
      if (cancels) assert.ok(id === undefined ? op.startsWith("app_update_") && later.includes("app_update_cancel") : ended.includes(id), `the Cancel of ${began} reaches ${op}, which the press started`);
      left++;
      return;
    }
    assert.fail(`nothing shows that ${calls.join(", ")} runs`);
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
console.log(`${pressed} controls pressed, ${held} of them while what they started never answered. ${left} started work, and the way out on its own row ended it. ${answered} answered the question before a stop, a restart or a removal, and no other control sent one.`);
assert.deepEqual(failed, [], "these controls failed");
assert.ok(held > 0 && left > 0, "at least one press started work and got out of it");
if (!process.env.CASES) assert.ok(answered >= 8, "the questions before a stop, a restart and a removal were answered");
