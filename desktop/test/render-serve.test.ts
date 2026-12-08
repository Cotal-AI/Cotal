import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serveDist } from "./render/serve.mjs";

test("the render server keeps answering after the built files change on disk", async () => {
  const root = mkdtempSync(join(tmpdir(), "render-serve-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "index.html"), "<main>paper</main>");
  writeFileSync(join(root, "assets", "app.js"), "export {};");
  const server = await serveDist(root, { "Content-Security-Policy": "default-src 'self'" }, { "/axe.js": "axe" });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const errors: string[] = [];
  const original = console.error;
  console.error = (line: string) => { errors.push(line); };
  try {
    // A build or typecheck beside a long run replaces or removes files under the served folder.
    rmSync(join(root, "index.html"));
    rmSync(join(root, "assets"), { recursive: true });
    const page = await fetch(`${origin}/`);
    assert.equal(page.status, 200);
    assert.equal(await page.text(), "<main>paper</main>");
    assert.equal(page.headers.get("content-type"), "text/html");
    assert.equal(page.headers.get("content-security-policy"), "default-src 'self'");
    const script = await fetch(`${origin}/assets/app.js`);
    assert.equal(script.status, 200);
    assert.equal(script.headers.get("content-type"), "text/javascript");
    assert.equal(await (await fetch(`${origin}/axe.js`)).text(), "axe");
    assert.deepEqual(errors, []);
    const missing = await fetch(`${origin}/assets/missing.css`);
    assert.equal(missing.status, 404);
    assert.deepEqual(errors, ["render server: 404 for /assets/missing.css: not in the built front end"]);
  } finally {
    console.error = original;
    await new Promise(done => server.close(done));
    rmSync(root, { recursive: true, force: true });
  }
});
