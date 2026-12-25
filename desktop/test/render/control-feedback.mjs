import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { nativeStub, scenarios, selectCases } from "./fixtures.mjs";
import { openRenderer } from "./browser.mjs";
import { sidebarScenarios } from "./sidebar.mjs";

const started = performance.now();
const cases = selectCases([...scenarios, ...sidebarScenarios(scenarios)]);
const selectors = 'button, a[href], summary, select, input[type="checkbox"], input[type="radio"], [role="button"], [role="tab"]';
const failures = [];
let clicked = 0;
let held = 0, verified = 0;

async function openScreen(browser, address, scenario) {
  const page = await browser.newPage({ viewport: { width: 880, height: 660 } });
  try {
    await page.addInitScript(nativeStub, scenario.state);
    await page.goto(address);
    await page.waitForFunction(() => window.__renderState.paintReports === 1);
    await scenario.prepare?.(page);
    await scenario.act?.(page);
    await page.evaluate(() => document.fonts.ready);
    return page;
  } catch (error) {
    await page.close();
    throw error;
  }
}

function availableControls(selectors) {
  return [...document.querySelectorAll(selectors)].flatMap((element, index) => {
    if (!element.getClientRects().length || element.matches(':disabled, [aria-disabled="true"], [role="tab"][aria-selected="true"]') || getComputedStyle(element).visibility === "hidden" || element.closest("details:not([open]) > :not(summary)")) return [];
    const option = element instanceof HTMLSelectElement ? [...element.options].findIndex(item => item.value && !item.disabled && !item.selected) : undefined;
    if (option === -1) return [];
    const ariaLabel = element.getAttribute("aria-label");
    const name = ariaLabel || element.textContent.trim() || element.id || element.localName;
    const row = element.closest("[data-space], [data-app], [data-key]");
    const scope = row && ["data-space", "data-app", "data-key"].find(attribute => row.hasAttribute(attribute));
    const stable = element.id ? `#${CSS.escape(element.id)}` : ariaLabel ? `${scope ? `[${scope}="${CSS.escape(row.getAttribute(scope))}"] ` : ""}${element.localName}[aria-label="${CSS.escape(ariaLabel)}"]` : undefined;
    return [{ index, id: element.id, name, option, stable, otherSpace: !!element.closest("#other-spaces-list") }];
  });
}

function observePress(control) {
  const calls = [];
  // A question's button goes away with its question. The button with the same words in the same row then shows the progress.
  const space = control.closest("[data-space]")?.dataset.space;
  const visible = element => element.isConnected && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
  const activePane = () => document.querySelector('main [role="tabpanel"]:not([hidden])');
  const snapshot = () => JSON.stringify([
    activePane()?.id, document.body.innerText.replace(/Waiting for \d+ (?:min \d+ )?s/g, "Waiting"),
    [...document.querySelectorAll('details[open], form:not([hidden]), [aria-selected="true"]')].filter(visible).map(element => element.id),
  ]);
  const before = snapshot();
  const rowOf = () => control.dataset.space ? document.querySelector(`:is(#connected-spaces, #review-spaces) li[data-space="${CSS.escape(control.dataset.space)}"]`) : null;
  const look = row => { const style = row && getComputedStyle(row); return style ? [style.outlineStyle, style.outlineWidth, style.boxShadow, style.backgroundColor].join("|") : ""; };
  const rowLookBefore = look(rowOf());
  const checked = control instanceof HTMLInputElement && control.checked;
  const native = window.__TAURI_INTERNALS__;
  const invoke = native.invoke;
  const hold = name => { calls.push(name); return new Promise(() => {}); };
  const passive = new Set(["about", "command-line", "status-watch"]);
  let pressed = false;
  native.invoke = (command, args) => {
    if (pressed && command === "daemon_request" && !passive.has(args.request.op)) return hold(args.request.op);
    if (pressed && (/^app_update_(check|apply|download|resolve)$/.test(command) || ["open_browser", "set_login_preference", "pin_to_taskbar", "dismiss_presence_offer", "move_to_applications", "open_installed_app", "open_codex_recovery"].includes(command))) return hold(command);
    return invoke.call(native, command, args);
  };
  const writeText = navigator.clipboard.writeText;
  navigator.clipboard.writeText = value => pressed ? hold("clipboard") : writeText.call(navigator.clipboard, value);

  let firstFrame;
  const capture = () => {
    if (pressed) return;
    const label = control.textContent.trim();
    pressed = true;
    firstFrame = new Promise(resolve => requestAnimationFrame(() => {
      const pane = activePane();
      const status = Array.from(pane?.querySelectorAll('[role="status"][data-action-progress]') ?? []).filter(element => visible(element) && element.textContent.trim());
      const current = visible(control) ? control : [...document.querySelectorAll("[data-progress-control]")].find(element => visible(element) && element.textContent.trim() === label
        && (space === undefined ? element.getAttribute("aria-label") === control.getAttribute("aria-label") : element.closest("[data-space]")?.dataset.space === space));
      const indicator = current?.matches("select") ? status[0] : current ?? status[0];
      const switchMark = indicator?.matches('.switch input') ? indicator.nextElementSibling : null;
      const spinner = indicator && (getComputedStyle(indicator, "::after").animationName === "spin" || (switchMark && getComputedStyle(switchMark, "::before").animationName === "spin") || [...indicator.querySelectorAll(".icon-spinner")].some(visible));
      const nameError = pane?.querySelector("#computer-name-error");
      resolve({ changed: before !== snapshot() || control instanceof HTMLInputElement && control.checked !== checked, pane: pane?.id, selected: control.getAttribute("aria-selected") === "true", label, currentLabel: (current ?? control).textContent.trim(), busy: current?.getAttribute("aria-busy") === "true", controlVisible: !!current, status: status.length, spinner, nameError: nameError && visible(nameError) ? nameError.textContent : "", rowHighlighted: !!rowOf()?.hasAttribute("data-highlight") && look(rowOf()) !== rowLookBefore });
    }));
  };
  for (const event of ["click", "change"]) control.addEventListener(event, capture, { capture: true, once: true });
  window.__controlFeedback = async () => {
    const frame = await firstFrame;
    await new Promise(resolve => requestAnimationFrame(resolve));
    return { frame, calls };
  };
}

async function auditControl(page, target) {
  if (target.otherSpace) await page.locator("#other-spaces").evaluate(details => { details.open = true; });
  const current = await page.evaluate(availableControls, selectors);
  const found = current.find(item => target.stable ? item.stable === target.stable : item.index === target.index && item.name === target.name);
  assert.ok(found, "control missing after recreating fixture");
  const control = target.stable ? page.locator(`${target.stable}:visible`) : page.locator(selectors).nth(found.index);
  let invalidName = false;
  if (target.name === "Save" || target.id === "login") {
    const form = control.locator("xpath=ancestor::form");
    const name = form.locator("#computer-name-input");
    invalidName = await name.count() > 0 && !(await name.inputValue()).trim();
    if (invalidName) await page.locator("#computer-name-error").evaluate(error => { error.textContent = ""; });
    const provider = form.locator("#provider:visible");
    if (await provider.count() && !(await provider.inputValue()).trim()) await provider.fill("https://cotal.cloud/api/auth");
  }
  if (target.required) assert.ok(await control.evaluate((el, selector) => el.matches(selector), target.required.selector), "recreated the required control");
  await control.evaluate(observePress);
  page.on("dialog", dialog => dialog.type() === "confirm" ? void dialog.accept() : void dialog.dismiss());
  if (found.option !== undefined) await control.selectOption({ index: found.option, timeout: 5000 });
  else await control.click({ timeout: 5000 }); // Native activation also submits forms and changes switches.
  const { frame, calls } = await page.evaluate(() => window.__controlFeedback());
  assert.ok(frame, "the control did not receive a click or change event");
  if (target.required) assert.deepEqual(calls, [target.required.op], 'one expected request from the named control');
  if (calls.length) held++;
  if (target.id === "connection-status") return frame.pane === "connection-view" ? undefined : "sidebar status did not open Home";
  // "Show this space" makes no request and changes no text. Its response is a highlight on the row it names, in the first frame:
  // focus alone is invisible after a pointer click, and a pressed button does not show where to look.
  if (target.id === "open-row") return frame.rowHighlighted ? undefined : "Show this space did not highlight its row in the first frame";
  const tabPane = { "view-connection": "connection-view", "view-apps": "apps-panel", "view-running": "running-panel", "view-settings": "settings-panel" }[target.id];
  // Opening a pane is the action. Its inventory/portrait reads can still be pending.
  if (tabPane) return frame.pane === tabPane && frame.selected ? undefined : "tab did not open its pane in the first frame";
  if (invalidName) return !calls.includes("name") && /1 to 128/.test(frame.nameError) ? undefined : "invalid name did not show validation before making a request";
  if (calls.length) {
    if (calls.every(name => name === "clipboard") && ["copy-code", "copy-link"].includes(target.id)) return frame.currentLabel === "Copied" ? undefined : "copy did not say Copied in the first frame";
    if (calls.every(name => name === "dismiss_presence_offer")) return !frame.controlVisible && frame.changed ? undefined : "dismissed offer stayed visible in the first frame";
    if (!frame.spinner || frame.status !== 1 || frame.controlVisible && (!frame.busy || frame.currentLabel !== frame.label)) {
      return `${calls.join(", ")}: expected one pending sentence and a spinner in the first frame, with the control's label unchanged if visible`;
    }
    return;
  }
  if (!frame.changed) return "no visible response in the first frame";
}

assert.ok(cases.length, "no control-feedback scenarios match");
const requiredCount = cases.filter(item => item.feedbackTarget).length;
if (!process.env.CASES) assert.equal(requiredCount, 21, "16 app checks, 3 restores, a status-only review and a new-space setup");
const { browser, address, close } = await openRenderer();
try {
  for (const scenario of cases) {
    let controls;
    try {
      const screen = await openScreen(browser, address, scenario);
      try {
        controls = await screen.evaluate(availableControls, selectors);
        if (scenario.feedbackTarget) {
          const required = screen.locator(scenario.feedbackTarget.selector);
          assert.equal(await required.count(), 1, `expected one ${scenario.feedbackTarget.selector}`);
          const index = await required.evaluate((el, selectors) => [...document.querySelectorAll(selectors)].indexOf(el), selectors);
          const target = controls.find(item => item.index === index);
          assert.ok(target, `missing enabled control: ${scenario.feedbackTarget.selector}`);
          target.required = scenario.feedbackTarget;
        }
        const other = screen.locator("#other-spaces:visible");
        if (await other.count() && !controls.some(control => control.otherSpace)) {
          await other.evaluate(details => { details.open = true; });
          controls.push(...(await screen.evaluate(availableControls, selectors)).filter(control => control.otherSpace));
        }
      }
      finally { await screen.close(); }
    } catch (error) {
      failures.push(`${scenario.name}: fixture setup: ${error.message}`);
      continue;
    }
    for (const target of controls) {
      let page;
      try {
        page = await openScreen(browser, address, scenario);
        const failure = await auditControl(page, target);
        clicked++;
        if (failure) failures.push(`${scenario.name}: ${target.name}: ${failure}`);
        else if (target.required) verified++;
      } catch (error) {
        failures.push(`${scenario.name}: ${target.name}: ${error.message}`);
      } finally { await page?.close(); }
    }
  }
} finally { await close(); }
console.log(`Activated ${clicked} controls across ${cases.length} screens (${held} with held calls) in ${((performance.now() - started) / 1000).toFixed(1)} s. ${failures.length} failures.`);
for (const failure of failures) console.error(failure);
console.log(`Verified ${verified}/${requiredCount} required controls and their exact request types.`);
assert.equal(failures.length, 0, "control feedback failures listed above");
assert.equal(verified, requiredCount, "each required control was activated and verified");
