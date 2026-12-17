import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright-core";
import { serveDist } from "./serve.mjs";

export const engine = process.argv[2] ?? "chromium";
assert.ok(engine === "chromium" || engine === "webkit", "expected chromium or webkit");

// Keep every suite on the same built files, security policy and requested engine.
export async function openRenderer(extra) {
  const root = resolve(process.env.RENDER_DIST ?? fileURLToPath(new URL("../../dist/", import.meta.url)));
  const config = JSON.parse(await readFile(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const server = await serveDist(root, { "Content-Security-Policy": config.app.security.csp }, extra);
  let browser;
  async function close() {
    try { await browser?.close(); }
    finally { await new Promise(done => server.close(done)); }
  }
  try {
    browser = engine === "webkit" ? await webkit.launch() : await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    assert.equal(browser.browserType().name(), engine);
    console.log(`Renderer: ${engine} ${browser.version()}`);
    return { browser, address: `http://127.0.0.1:${server.address().port}`, close };
  } catch (error) {
    await close();
    throw error;
  }
}
