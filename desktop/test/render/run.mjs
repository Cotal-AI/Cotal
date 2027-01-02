/** Draws every scene at both widths, keeps the picture, and holds each one to the same rules. */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import axe from "axe-core";
import { engine, openRenderer } from "./browser.mjs";
import { playNative } from "./native.mjs";
import { openScene } from "./open.mjs";
import { chosenScenes, scenes } from "./scenes.mjs";

const chosen = chosenScenes(), widths = [880, 560];
const output = resolve(process.env.SHOTS ?? (engine === "webkit" ? "test/render/artifacts/webkit" : "test/render/artifacts"));
await mkdir(output, { recursive: true });
const { browser, address, close } = await openRenderer({ "/axe.js": axe.source });
const failed = [];
/** Changes the person is asked about before they are sent. */
const ASKED_FIRST = ["stop", "start", "restart", "remove-service", "repair-apply", "space-recover", "space-replace", "service-disconnect", "logout", "agent-stop", "agent-app-setup", "agent-app-sign-out", "agent-app-remove"];
let drawn = 0, waited = 0;

/** The window is shown once it is drawn, so it never opens white and never opens twice. */
async function firstPaint() {
  const context = await browser.newContext();
  try {
    const bare = await context.newPage();
    await bare.route("**/assets/*.css", route => route.abort());
    await bare.goto(address);
    assert.equal(await bare.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), "rgb(255, 252, 238)", "the paper is there before the styles are");
    const page = await context.newPage();
    await page.addInitScript(playNative, { ...scenes[0].native, hold: ["about", "status"] });
    await page.addInitScript(() => {
      // A window that was never shown has no frame clock, and its fonts may still be loading.
      window.requestAnimationFrame = () => 1;
      const decode = HTMLImageElement.prototype.decode;
      HTMLImageElement.prototype.decode = async function () { await decode.call(this); if (this.id === "brand-mark") await new Promise(resolve => { window.__drawBrand = resolve; }); };
    });
    await page.goto(address);
    await page.waitForFunction(() => window.__drawBrand, null, { polling: 5 });
    assert.equal(await page.evaluate(() => window.__paints), 0, "nothing is shown before the brand is drawn");
    await page.evaluate(() => window.__drawBrand());
    await page.waitForFunction(() => window.__paints === 1, null, { polling: 5 });
  } finally { await context.close(); }
}

/** In an ordinary browser there is no app behind the page, so it says that and offers nothing. */
async function plainBrowser() {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(address);
    await page.getByText("Browser preview only.").waitFor();
    assert.equal(await page.locator("button, input, select").count(), 0, "a preview has no controls");
  } finally { await context.close(); }
}

/** Runs in the page: everything about the layout that is wrong. */
function layoutFaults() {
  const faults = [], root = document.documentElement;
  const name = el => el.id || el.getAttribute("aria-label") || el.textContent.trim().slice(0, 40) || el.tagName;
  // What only a screen reader gets is clipped to nothing.
  const spoken = el => { for (let at = el; at; at = at.parentElement) if (getComputedStyle(at).clipPath === "inset(50%)") return true; return false; };
  const hidden = el => !el.checkVisibility({ visibilityProperty: true }) || !el.getClientRects().length || spoken(el);
  if (root.scrollHeight > innerHeight || root.scrollWidth > innerWidth) faults.push(`the page itself scrolls: ${root.scrollWidth} by ${root.scrollHeight}`);
  for (const el of document.querySelectorAll("[style]")) if (el.getAttribute("style").trim()) faults.push(`a style attribute, which the content policy drops: ${name(el)}`);
  for (const el of document.querySelectorAll("body *")) {
    if (el instanceof SVGElement || hidden(el) || !el.textContent.trim() || el.clientWidth === 0) continue;
    const style = getComputedStyle(el);
    if (el.scrollWidth <= el.clientWidth + 1 || ["auto", "scroll"].includes(style.overflowX)) continue;
    // Text may be cut only where pointing at it says all of it.
    const full = el.closest("[title]")?.getAttribute("title");
    if (style.textOverflow !== "ellipsis" || !full?.includes(el.textContent.trim())) faults.push(`text runs out of its box: ${name(el)}`);
  }
  const controls = [...document.querySelectorAll("button, input, select, summary, a[href]")].filter(el => !hidden(el));
  // A choice is pressed anywhere on its line.
  const pressed = el => (el.type === "radio" && el.closest("label") || el).getBoundingClientRect();
  for (const [i, a] of controls.entries()) {
    const x = pressed(a);
    if (x.width < 24 || x.height < 18) faults.push(`too small to press: ${name(a)} ${Math.round(x.width)} by ${Math.round(x.height)}`);
    for (const b of controls.slice(i + 1)) {
      const y = pressed(b);
      if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1) faults.push(`${name(a)} lies over ${name(b)}`);
    }
  }
  for (const el of document.querySelectorAll("main :is(h1, h2, p, button, input, select, summary)")) {
    if (hidden(el)) continue;
    el.scrollIntoView({ block: "nearest", behavior: "instant" });
    const box = el.getBoundingClientRect();
    if (box.left < -1 || box.right > innerWidth + 1 || box.bottom < 0 || box.top > innerHeight) faults.push(`can't be scrolled to: ${name(el)}`);
  }
  document.querySelector("main").scrollTo(0, 0);
  return faults;
}

async function hold(page, name, errors, requests) {
  assert.deepEqual(errors, [], `${name}: errors in the page`);
  assert.ok(requests.every(url => new URL(url).origin === address), `${name}: it asks nothing of the network`);
  assert.equal(await page.evaluate(() => window.__paints), 1, `${name}: the window is shown once`);
  assert.deepEqual(await page.evaluate(async () => { await Promise.all(['700 26px "Bricolage Grotesque"', '400 13px "Geist"', '400 12px "Geist Mono"'].map(font => document.fonts.load(font))); return [...document.fonts].filter(font => font.status !== "loaded").map(font => font.family); }), [], `${name}: its own fonts`);
  assert.deepEqual(await page.evaluate(layoutFaults), [], `${name}: layout`);
  assert.equal(await page.locator("h1:visible").count(), 1, `${name}: one title`);
  await page.addScriptTag({ url: `${address}/axe.js` });
  assert.deepEqual(await page.evaluate(async () => (await axe.run(document)).violations.map(({ id, nodes }) => ({ id, at: nodes.map(node => [node.target.join(" "), node.failureSummary]) }))), [], `${name}: accessibility`);
}

async function keyboard(page, name) {
  const expected = await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    getSelection().removeAllRanges();
    // Tab goes to the chosen one of several choices. The arrow keys go to the others.
    const reachable = [...document.querySelectorAll("button, input, select, summary, [tabindex], a[href]")].filter(el => el.tabIndex >= 0 && !el.disabled && el.checkVisibility() && (el.type !== "radio" || el.checked));
    reachable.forEach((el, i) => { el.dataset.order = String(i); });
    return reachable.length;
  });
  // A press on the brand puts the start of the keyboard's way back at the top.
  await page.locator("#brand-mark").click();
  const visited = [];
  for (let i = 0; i < expected; i++) { await page.keyboard.press("Tab"); visited.push(Number(await page.evaluate(() => document.activeElement.dataset.order))); }
  assert.deepEqual(visited, [...Array(expected).keys()], `${name}: the keyboard goes through it in reading order`);
}

async function motion(scene, width, name) {
  const { context, page } = await openScene(browser, address, scene, { width, reducedMotion: "reduce" });
  try { assert.deepEqual(await page.evaluate(() => document.getAnimations().filter(animation => animation.playState === "running").map(animation => animation.animationName ?? animation.transitionProperty)), [], `${name}: nothing moves with reduced motion`); }
  finally { await context.close(); }
}

try {
  await firstPaint();
  await plainBrowser();
  for (const scene of chosen) for (const width of widths) {
    const name = `${scene.name}-${width}`;
    let context;
    try {
      const opened = await openScene(browser, address, scene, { width, picture: `${output}/${name}-failed.png` });
      context = opened.context;
      const { page, errors, requests } = opened;
      await page.screenshot({ path: `${output}/${name}.png` });
      const rest = await page.locator("main").evaluate(main => main.scrollHeight - main.clientHeight);
      if (rest > 40) {
        // The whole page, as tall as it is, so what is below the fold is looked at too.
        await page.setViewportSize({ width, height: Math.min(2400, 660 + rest) });
        await page.screenshot({ path: `${output}/${name}-whole.png` });
        await page.setViewportSize({ width, height: 660 });
      }
      if (scene.waits) {
        assert.deepEqual((await page.evaluate(() => window.__asked.map(item => item.op))).filter(op => ASKED_FIRST.includes(op)), [], `${name}: nothing is sent before the answer`);
        waited++;
      }
      // Of the two agents here one runs without a terminal. Both can be stopped, and only the other one can be opened in a terminal.
      if (scene.name === "connected") assert.deepEqual(await page.getByRole("button", { name: /^(Open in terminal:|Stop) / }).evaluateAll(all => all.map(el => el.getAttribute("aria-label"))), ["Open in terminal: release-notes", "Stop release-notes", "Stop reviewer"], `${name}: each agent offers what it has`);
      await hold(page, name, errors, requests);
      await keyboard(page, name);
      await motion(scene, width, name);
      drawn++;
      console.log(`ok ${name}`);
    } catch (error) {
      failed.push(name);
      console.error(`FAILED ${name}\n${error.message}`);
      const page = context?.pages()[0];
      await page?.screenshot({ path: `${output}/${name}-failed.png` }).catch(() => undefined);
    } finally { await context?.close(); }
  }
} finally { await close(); }
console.log(`${waited} pictures wait for an answer, and nothing was sent before it.`);
console.log(`${drawn} of ${chosen.length * widths.length} pictures passed: ${output}`);
assert.deepEqual(failed, [], "these pictures failed");
