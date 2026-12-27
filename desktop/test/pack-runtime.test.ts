import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const { packRuntime } = await import(new URL("../scripts/pack-runtime.mjs", import.meta.url).href) as { packRuntime(runtime: string, others: object): Promise<{ removed: number }> };

/** A small runtime with the program itself and two packages, one of which has these modules besides its own. */
function runtime(context: TestContext, more: Record<string, string> = {}): { root: string; one: string; two: string } {
  const root = mkdtempSync(join(tmpdir(), "pack-runtime-")), one = join(root, "node_modules/@cotal-ai/one"), two = join(root, "node_modules/@cotal-ai/two");
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (folder: string, files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(folder, name)), { recursive: true }); writeFileSync(join(folder, name), text); } };
  put(root, { "package.json": JSON.stringify({ name: "cotal-ai", type: "module", bin: { cotal: "./dist/cotal.js" } }), "dist/cotal.js": "export {};\n" });
  put(one, {
    "package.json": JSON.stringify({ name: "@cotal-ai/one", type: "module", exports: { ".": "./dist/index.js" } }),
    "dist/index.js": 'export { folder, written } from "./deep/whereabouts.js";\nexport { shared } from "./said-twice.js";\nexport const later = () => import("./said-later.js");\n',
    "dist/deep/whereabouts.js": 'export const folder = new URL(".", import.meta.url).href;\nexport const written = (name) => `// ${name}\\nremove(new URL(".", import.meta.url), "import.meta.dirname");`;\n',
    "dist/said-twice.js": "export const shared = {};\n",
    "dist/said-later.js": 'import { shared } from "./said-twice.js";\nexport const same = (other) => other === shared;\n',
    ...more,
  });
  put(two, {
    "package.json": JSON.stringify({ name: "@cotal-ai/two", type: "module", exports: { ".": "./dist/index.js" } }),
    "dist/index.js": 'export { apart } from "./sub/said-later.js";\n',
    "dist/sub/said-later.js": 'export const apart = "two";\n',
  });
  return { root, one, two };
}

test("a packed module keeps its own address, and leaves the one in a script that it writes", async context => {
  const { root, one } = runtime(context);
  assert.equal((await packRuntime(root, {})).removed, 3);
  assert.equal(existsSync(join(one, "dist/deep/whereabouts.js")), false, "it lies in the packed file only");
  const { folder, written } = await import(pathToFileURL(join(one, "dist/index.js")).href) as { folder: string; written(name: string): string };
  assert.equal(folder, pathToFileURL(join(one, "dist/deep/")).href);
  assert.equal(written("x"), '// x\nremove(new URL(".", import.meta.url), "import.meta.dirname");');
});

test("a module that is loaded later stays in its place, also where another package has one of that name", async context => {
  const { root, one, two } = runtime(context);
  await packRuntime(root, {});
  assert.equal(existsSync(join(one, "dist/said-later.js")), true);
  assert.equal(existsSync(join(two, "dist/sub/said-later.js")), false);
  const first = await import(pathToFileURL(join(one, "dist/index.js")).href) as { shared: object; later(): Promise<{ same(other: object): boolean }> };
  assert.equal((await first.later()).same(first.shared), true, "what both use is loaded once");
  assert.equal((await import(pathToFileURL(join(two, "dist/index.js")).href) as { apart: string }).apart, "two");
});

test("a file that the runtime shares with the checkout stays as it is there", async context => {
  const { root, one } = runtime(context);
  const module = join(one, "dist/index.js"), checkout = join(root, "the-same-file.js"), before = readFileSync(module, "utf8");
  linkSync(module, checkout);
  await packRuntime(root, {});
  assert.notEqual(readFileSync(module, "utf8"), before, "it is packed in the runtime");
  assert.equal(readFileSync(checkout, "utf8"), before);
});

test("a module whose name is put together stops the packing", async context => {
  for (const name of ["`./${which}.js`", '"./" + which + ".js"']) {
    const { root } = runtime(context, { "dist/chosen.js": `export const open = (which) => import(${name});\n` });
    await assert.rejects(packRuntime(root, {}), /^Error: @cotal-ai\/one\/dist\/chosen\.js puts the name of a module together\./);
  }
});
