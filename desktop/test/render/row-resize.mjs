// Run against the built desktop with node test/render/row-resize.mjs chromium (or webkit).
import assert from "node:assert/strict";
import { nativeStub, scenarios } from "./fixtures.mjs";
import { engine, openRenderer } from "./browser.mjs";

const widths = [880, 720, 640, 639, 560, 439, 437, 373, 880, 900, 865, 880];
const fonts = ['800 32px "Bricolage Grotesque"', '400 14px "Geist"', '600 28px "Geist Mono"'];
const selector = "#connected-spaces > li, #review-spaces > li";
const viewport = width => ({ width, height: 660 });

// Include text runs: a stale WebKit row can fit the child's box but not the child's last line.
async function measure({ selector, frame }) {
  if (frame) await new Promise(resolve => requestAnimationFrame(resolve));
  return [...document.querySelectorAll(selector)].map(row => {
    const bounds = row.getBoundingClientRect();
    const content = [...row.children].map(child => child.getBoundingClientRect());
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const range = document.createRange(); range.selectNodeContents(node);
      content.push(...range.getClientRects());
    }
    const bottom = Math.max(...content.map(rect => rect.bottom)) + parseFloat(getComputedStyle(row).paddingBottom);
    return { height: bounds.height, excess: bottom - bounds.bottom,
      buttons: row.querySelectorAll(".space-actions button").length,
      inset: row.querySelector(".space-state").getBoundingClientRect().left - bounds.left };
  });
}

async function open(browser, width, scenario, count) {
  const page = await browser.newPage({ viewport: viewport(width), colorScheme: "light" });
  await page.addInitScript(nativeStub, scenario.state);
  await page.goto(address);
  await page.waitForFunction(({ selector, count }) => window.__renderState.paintReports === 1 && document.querySelectorAll(selector).length === count, { selector, count });
  const loaded = await page.evaluate(async fonts => {
    await Promise.all(fonts.map(font => document.fonts.load(font)));
    await document.fonts.ready;
    return fonts.filter(font => document.fonts.check(font)).length;
  }, fonts);
  assert.equal(loaded, 3);
  return page;
}

async function compare(browser, name, buttons) {
  const scenario = scenarios.find(item => item.name === name);
  assert.ok(scenario);
  const fresh = new Map(), failures = [];
  for (const width of new Set(widths)) {
    const page = await open(browser, width, scenario, buttons.length);
    try { fresh.set(width, await page.evaluate(measure, { selector, frame: true })); } finally { await page.close(); }
  }
  const page = await open(browser, widths[0], scenario, buttons.length);
  let checks = 0;
  try {
    for (const width of widths) {
      await page.setViewportSize(viewport(width));
      for (const phase of ["frame", "settled"]) {
        if (phase === "settled") await page.waitForTimeout(250);
        const rows = await page.evaluate(measure, { selector, frame: phase === "frame" });
        assert.deepEqual(rows.map(row => row.buttons), buttons);
        for (const [index, row] of rows.entries()) {
          const expected = fresh.get(width)[index];
          checks++;
          if (Math.abs(row.height - expected.height) > 0.5 || row.excess > 0.5 || expected.excess > 0.5 || Math.abs(row.inset - rows[0].inset) > 1) {
            failures.push({ width, phase, index, row, expected });
          }
        }
      }
    }
    assert.deepEqual(await page.evaluate(() => window.__renderState.daemonOps.filter(op => ["setup", "space-intent", "service-disconnect", "repair-apply"].includes(op))), []);
  } finally { await page.close(); }
  assert.equal(checks, widths.length * 2 * buttons.length);
  console.log(`${engine} ${name}: ${checks} row checks, ${failures.length} failures`);
  return failures;
}

const { browser, address, close } = await openRenderer();
try {
  const ordinary = await compare(browser, "spaces-card-geometry", [1, 1, 1]);
  const split = await compare(browser, "spaces-review-geometry", [1, 1, 2, 1]);
  assert.deepEqual([...ordinary, ...split], []);
} finally { await close(); }
