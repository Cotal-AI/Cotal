import { playNative } from "./native.mjs";

/** One scene in a window of its own, drawn and settled. One that never gets there leaves its `picture`. */
export async function openScene(browser, address, scene, { width = 880, reducedMotion = "no-preference", picture } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 660 }, reducedMotion });
  const page = await context.newPage(), errors = [], requests = [];
  page.on("request", request => requests.push(request.url()));
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  page.setDefaultTimeout(8_000);
  await page.addInitScript(playNative, scene.native);
  try {
    await page.goto(address);
    await page.waitForFunction(() => window.__paints === 1);
    await page.waitForTimeout(150);
    await scene.act?.(page);
    await scene.expect?.(page);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(250);
  } catch (error) {
    if (picture) await page.screenshot({ path: picture }).catch(() => undefined);
    await context.close();
    error.message += errors.map(line => `\nin the page: ${line}`).join("");
    throw error;
  }
  return { context, page, errors, requests };
}
