import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { nativeStub, scenarios } from "./fixtures.mjs";
import { serveDist } from "./serve.mjs";

const cases = scenarios.filter(({ name }) => !process.env.CASES || process.env.CASES.split(",").includes(name));
const server = await serveDist(fileURLToPath(new URL("../../dist/", import.meta.url)), {}, {});
const browser = await chromium.launch({ args: ["--no-sandbox"] });
const selectors = 'button, a[href], summary, select, input:not([type="hidden"]), [role="button"], [role="tab"]';
const failures = [];
let clicked = 0;

async function openScreen(scenario) {
  const page = await browser.newPage({ viewport: { width: 880, height: 660 } });
  page.on("dialog", dialog => void dialog.dismiss());
  try {
    await page.addInitScript(nativeStub, scenario.state);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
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

async function auditControl(page, selector, index) {
  const control = page.locator(selector).nth(index);
  await control.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => !document.querySelector("[data-click-feedback]"));
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (command, args) => command === "daemon_request" || /^(app_update_|open_browser)/.test(command)
      ? new Promise((resolve, reject) => setTimeout(() => Promise.resolve(invoke(command, args)).then(resolve, reject), 500))
      : invoke(command, args);
  });
  const changed = await control.evaluate(element => {
    const snapshot = () => {
      const style = getComputedStyle(element);
      return JSON.stringify([document.body.innerText.replace(/Waiting for \d+ (?:min \d+ )?s/g, "Waiting"), document.activeElement?.id, element.isConnected, element.getBoundingClientRect().width,
        element.matches(":disabled"), element.getAttribute("aria-busy"), element.getAttribute("aria-pressed"),
        style.backgroundColor, style.color, style.outlineStyle, style.filter, style.boxShadow]);
    };
    const before = snapshot();
    return new Promise(resolve => {
      const start = performance.now();
      element.click();
      // Check the synchronous response and the first paints before a service reply is possible.
      function check() {
        const elapsed = performance.now() - start;
        const after = snapshot();
        if (after !== before || elapsed >= 100) resolve(elapsed < 100 && after !== before);
        else requestAnimationFrame(check);
      }
      check();
    });
  });
  clicked++;
  return changed;
}

try {
  assert.ok(cases.length, "no render scenarios match");
  for (const scenario of cases) {
    const screen = await openScreen(scenario);
    const controls = await screen.locator(selectors).evaluateAll(elements => elements.flatMap((element, index) => {
      if (!element.getClientRects().length || element.matches(":disabled, [aria-disabled=true]")) return [];
      return [{ index, name: element.getAttribute("aria-label") || element.textContent.trim() || element.id || element.localName }];
    }));
    await screen.close();
    for (const { index, name } of controls) {
      const page = await openScreen(scenario);
      try {
        if (!await auditControl(page, selectors, index)) failures.push(`${scenario.name}: ${name}`);
      } finally { await page.close(); }
    }
  }
} finally {
  await browser.close();
  server.close();
}
console.log(`Clicked ${clicked} controls across ${cases.length} screens; ${failures.length} had no visible change within 100 ms.`);
assert.deepEqual(failures, []);
