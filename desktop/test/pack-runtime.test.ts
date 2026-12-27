import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const { packRuntime } = await import(new URL("../scripts/pack-runtime.mjs", import.meta.url).href) as { packRuntime(runtime: string, others: object): Promise<{ removed: number }> };

/** A small runtime with the program itself and two packages, one of which has these modules besides its own. */
function runtime(context: TestContext, more: Record<string, string> = {}): { root: string; one: string; two: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pack-runtime-"))), one = join(root, "node_modules/@cotal-ai/one"), two = join(root, "node_modules/@cotal-ai/two");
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
  for (const name of ["`./${which}.js`", '"./" + which + ".js"', "`./${which}-worker.js`", '"./" + which + "-worker.js"', '"./" + which + (".js")', '"./" + which + (which ? "-one.js" : ".js")', '`./${which}${which || ".js"}`']) {
    const { root } = runtime(context, { "dist/chosen.js": `export const open = (which) => import(${name});\n` });
    await assert.rejects(packRuntime(root, {}), /^Error: @cotal-ai\/one\/dist\/chosen\.js puts the name of a module together\./, name);
  }
  const { root } = runtime(context);
  writeFileSync(join(root, "dist/cotal.js"), "export const open = (which) => import(`./${which}.js`);\n");
  await assert.rejects(packRuntime(root, {}), /^Error: cotal-ai\/dist\/cotal\.js puts the name of a module together\./);
});

test("what only looks like a name that is put together is packed", async context => {
  const { root } = runtime(context, { "dist/looks.js": "export const two = /[a-z]{2}.js/; // `${which}.js`\nexport const inside = (folder) => [`${folder}/index.js`, folder + '/' + 'index.js', './' + (folder ? 'one.js' : 'two.js'), 'a\\0index.js'];\n" });
  await packRuntime(root, {});
});

test("a module that only a written script imports stays in its place", async context => {
  const { root, one } = runtime(context, { "dist/writes.js": 'export const script = (name) => `import { shared } from "./said-twice.js"; // ${name}`;\n' });
  await packRuntime(root, {});
  assert.equal(existsSync(join(one, "dist/said-twice.js")), true);
});

test("a module that another package imports by its place stays there", async context => {
  const { root, two } = runtime(context, { "dist/reaches.js": 'export { apart } from "@cotal-ai/two/dist/sub/reached.js";\n' });
  writeFileSync(join(two, "package.json"), JSON.stringify({ name: "@cotal-ai/two", type: "module", exports: { ".": "./dist/index.js", "./dist/*": "./dist/*" } }));
  writeFileSync(join(two, "dist/sub/reached.js"), 'export { apart } from "./said-later.js";\n');
  writeFileSync(join(two, "dist/index.js"), 'export { apart } from "./sub/reached.js";\n');
  await packRuntime(root, {});
  assert.deepEqual([existsSync(join(two, "dist/sub/reached.js")), existsSync(join(two, "dist/sub/said-later.js"))], [true, false]);
});

test("a module that stands in the options of an import stays in its place", async context => {
  const { root, one } = runtime(context, { "dist/options.js": 'export const open = (options) => import("./said-later.js", options("./said-twice.js"));\n' });
  await packRuntime(root, {});
  assert.equal(existsSync(join(one, "dist/said-twice.js")), true);
});

test("a program may import a module that is there in any way that Node reads", async context => {
  const { root } = runtime(context);
  writeFileSync(join(root, "dist/the program.js"), "export const runs = true;\n");
  writeFileSync(join(root, "dist/cotal.js"), 'export const start = () => import("./the%20program.js?v=1#x");\n');
  await packRuntime(root, {});
  assert.equal(existsSync(join(root, "dist/the program.js")), true);
});

for (const by of ["./helper.js", "./helper.js?v=1"]) test(`a program that still imports a removed module as ${by} stops the packing`, async context => {
  const { root } = runtime(context);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "cotal-ai", type: "module", bin: { cotal: "./dist/cotal.js", other: "./dist/other.js" } }));
  writeFileSync(join(root, "dist/helper.js"), "export const help = 1;\n");
  writeFileSync(join(root, "dist/other.js"), 'export { help } from "./helper.js";\n');
  writeFileSync(join(root, "dist/cotal.js"), `import { help } from "${by}";\nexport const helped = help;\n`);
  await assert.rejects(packRuntime(root, {}), { message: `cotal-ai/dist/cotal.js imports ${by}, and that was removed.` });
});

test("a module keeps its own address also where a link leads to the runtime, and after a move", async context => {
  const { root } = runtime(context), link = `${root}-link`, moved = `${root}-moved`, one = join(moved, "node_modules/@cotal-ai/one");
  symlinkSync(root, link, "junction");
  context.after(() => { rmSync(link); rmSync(moved, { recursive: true, force: true }); });
  assert.equal((await packRuntime(link, {})).removed, 3);
  renameSync(root, moved);
  assert.equal((await import(pathToFileURL(join(one, "dist/index.js")).href) as { folder: string }).folder, pathToFileURL(join(one, "dist/deep/")).href);
});

test("a module that uses a name of the packing stops it", async context => {
  const { root } = runtime(context, { "dist/same-name.js": 'export { shared } from "./said-twice.js";\nexport const text = "__packedUrl", own = import.meta.url;\n' });
  await assert.rejects(packRuntime(root, {}), /same-name\.js uses a name that begins with __packed\./);
});
