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
    "dist/index.js": 'export { apart } from "./sub/apart.js";\n',
    "dist/sub/apart.js": 'export const apart = "two";\n',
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

test("a module that is loaded later stays in its place, and so does one of that name in another package", async context => {
  const { root, one, two } = runtime(context);
  renameSync(join(two, "dist/sub/apart.js"), join(two, "dist/sub/said-later.js"));
  writeFileSync(join(two, "dist/index.js"), 'export { apart } from "./sub/said-later.js";\n');
  await packRuntime(root, {});
  assert.deepEqual([existsSync(join(one, "dist/said-later.js")), existsSync(join(two, "dist/sub/said-later.js"))], [true, true]);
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

// The rule refuses more than it must. A comparison with `.js`, a script that a text holds and a template with a tag stop it too.
for (const name of ["`./${which}.js`", '"./" + which + ".js"', "`./${which}-worker.js`", '"./" + which + "-worker.js"', '"./" + which + (".js")', '"./" + which + (which ? "-one.js" : ".js")', '`./${which}${which || ".js"}`',
  '"./" + which + "%2Dworker.js"', '"./said-" + (which ? "twice.js" : "later.js")', '`./said-${which || "twice.js"}`',
  '`./${which}-agents/run.js`', `'export const open = (which) => import("./" + which + ".js")'`,
  '`./${which === ".js"}`', 'which + "index.js"', 'which += "index.js"', 'which.endsWith(`${which}index.js`)', '`${which}${which ? "one.js" : "two.js"}`',
  'which.endsWith(".js", which + "index.js")', 'which.endsWith(".js", 9)', 'endsWith(".js", which)', 'which.endsWith(".js", "./", which)', `which.endsWith('import("./" + which + ".js")')`,
  'String.raw`./said-twice.js`', 'tag`./${which}\\x2ejs`', 'tag`./\\x68elper.js`', 'tag`./helper\\x2ejs`', 'tag`./said-${"twice.js"}`']) test(`a module whose name is put together as ${name} stops the packing`, async context => {
  const { root } = runtime(context, { "dist/chosen.js": `export const open = (which) => import(${name});\n` });
  await assert.rejects(packRuntime(root, {}), /^Error: @cotal-ai\/one\/dist\/chosen\.js puts the name of a module together\./);
});

// How the end comes to the rest isn't seen here.
for (const name of ['["./", which, ".js"].join("")', 'which.replace(/[.]ts$/, ".js")']) test(`the end of a name stops the packing by itself, as in ${name}`, async context => {
  const { root } = runtime(context, { "dist/chosen.js": `export const open = (which) => import(${name});\n` });
  await assert.rejects(packRuntime(root, {}), /^Error: @cotal-ai\/one\/dist\/chosen\.js puts the name of a module together\./);
});

test("the program itself, which isn't packed, has to write out its names too", async context => {
  const { root } = runtime(context);
  writeFileSync(join(root, "dist/cotal.js"), "export const open = (which) => import(`./${which}.js`);\n");
  await assert.rejects(packRuntime(root, {}), /^Error: cotal-ai\/dist\/cotal\.js puts the name of a module together\./);
});

test("what doesn't put a name together is packed", async context => {
  const { root } = runtime(context, { "dist/looks.js": `export const two = /[a-z]{2}.js/; // \`\${which}.js\`
export const inside = (folder) => [\`\${folder}/index.js\`, folder + '/' + 'index.js', './' + (folder ? 'one.js' : 'two.js'), 'a\\0index.js', folder.endsWith('.js'), folder?.endsWith('-one.js'), \`\${folder ? './one.js' : './two.js'}?v=1\`];
export const empty = (a, b) => a + (b ? \`\${""}\` : "x") + \`\${a}\${b || \`\${""}\`}\`;
` });
  await packRuntime(root, {});
});

test("a module that only a question about a name's end names stays in its place", async context => {
  const { root, one } = runtime(context, { "dist/asks.js": 'export const asks = (address) => address.endsWith("/said-twice.js");\n' });
  await packRuntime(root, {});
  assert.equal(existsSync(join(one, "dist/said-twice.js")), true);
});

test("a module that only a written script imports stays in its place", async context => {
  const { root, one } = runtime(context, { "dist/writes.js": 'export const script = (name) => `import { shared } from "./said-twice.js"; // ${name}`;\n' });
  await packRuntime(root, {});
  assert.equal(existsSync(join(one, "dist/said-twice.js")), true);
});

test("a module that another package imports by its place stays there", async context => {
  const { root, two } = runtime(context, { "dist/reaches.js": 'export { apart } from "@cotal-ai/two/dist/sub/reached.js";\n' });
  writeFileSync(join(two, "package.json"), JSON.stringify({ name: "@cotal-ai/two", type: "module", exports: { ".": "./dist/index.js", "./dist/*": "./dist/*" } }));
  writeFileSync(join(two, "dist/sub/reached.js"), 'export { apart } from "./apart.js";\n');
  writeFileSync(join(two, "dist/index.js"), 'export { apart } from "./sub/reached.js";\n');
  await packRuntime(root, {});
  assert.deepEqual([existsSync(join(two, "dist/sub/reached.js")), existsSync(join(two, "dist/sub/apart.js"))], [true, false]);
});

test("a module that stands in the options of an import stays in its place", async context => {
  const { root, one } = runtime(context, { "dist/options.js": 'export const open = (options) => import("./said-later.js", options("./said-twice.js"));\n' });
  await packRuntime(root, {});
  assert.equal(existsSync(join(one, "dist/said-twice.js")), true);
});

/** The program itself with this text, beside a module that another program of its package imports. Answers whether that module is still there once all is packed. */
async function helperStays(context: TestContext, program: string): Promise<boolean> {
  const { root } = runtime(context);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "cotal-ai", type: "module", bin: { cotal: "./dist/cotal.js", other: "./dist/other.js" } }));
  writeFileSync(join(root, "dist/helper.js"), "export const help = 1;\n");
  writeFileSync(join(root, "dist/other.js"), 'export { help } from "./helper.js";\n');
  writeFileSync(join(root, "dist/cotal.js"), program);
  await packRuntime(root, {});
  return existsSync(join(root, "dist/helper.js"));
}

test("a module that nothing names is removed", async context => { assert.equal(await helperStays(context, "export {};\n"), false); });

for (const by of ['import { help } from "./helper.js";', 'import { help } from "./helper.js?v=1";', 'const load = () => import("./helper.js#x");', 'const load = (options) => import("./helper.js", options);', 'const load = () => import(("./helper.js"));',
  'const load = (options) => import("./%68elper.js", options);', 'const load = () => import("./Helper.js");', 'const place = "dist/HELPER%2Ejs";']) test(`a module stays in its place for ${by}`, async context => { assert.equal(await helperStays(context, `${by}\n`), true); });

test("a program that imports a module that isn't there stops the packing", async context => {
  await assert.rejects(helperStays(context, 'import { help } from "./helpers.js";\n'), { message: "cotal-ai/dist/cotal.js imports ./helpers.js, and that isn't there." });
});

test("a module that a program outside of a package's modules names stays in its place", async context => {
  const { root, one } = runtime(context, { "scripts/run.cjs": 'require("node:child_process").fork(require("node:path").join(__dirname, "../dist/said-twice.js"));\n' });
  await packRuntime(root, {});
  assert.equal(existsSync(join(one, "dist/said-twice.js")), true);
});

test("a module that has a space in its name stops the packing", async context => {
  const { root } = runtime(context);
  writeFileSync(join(root, "dist/the program.js"), "export const runs = true;\n");
  await assert.rejects(packRuntime(root, {}), /the program\.js has a name that the packing doesn't find in a text\./);
});

test("a module keeps its own address also where a link leads to the runtime, and after a move", async context => {
  const { root } = runtime(context), link = `${root}-link`, moved = `${root}-moved`, one = join(moved, "node_modules/@cotal-ai/one");
  symlinkSync(root, link, "junction");
  context.after(() => { rmSync(link); rmSync(moved, { recursive: true, force: true }); });
  assert.equal((await packRuntime(link, {})).removed, 3);
  renameSync(root, moved);
  assert.equal((await import(pathToFileURL(join(one, "dist/index.js")).href) as { folder: string }).folder, pathToFileURL(join(one, "dist/deep/")).href);
});

test("a package of others of which one entry is opened keeps that entry only", async context => {
  const { root } = runtime(context), folder = join(root, "node_modules/tools");
  const put = (name: string, text: string) => { mkdirSync(dirname(join(folder, name)), { recursive: true }); writeFileSync(join(folder, name), text); };
  put("package.json", JSON.stringify({ name: "tools", exports: { "./compat": { import: { default: "./dist/compat/index.mjs" }, require: "./dist/compat/index.js" } } }));
  put("LICENSE", "Free.\n");
  put("dist/compat/index.mjs", 'export { once } from "./once.mjs";\nexport { twice } from "../twice.mjs";\n');
  put("dist/compat/once.mjs", "export const once = (n) => n;\n");
  put("dist/twice.mjs", 'import { once } from "./compat/once.mjs";\nexport const twice = (n) => once(n) * 2;\n');
  assert.equal((await packRuntime(root, { tools: { only: "./compat" } })).removed, 3 + 2, "besides the three of Cotal's own packages");
  assert.deepEqual(["package.json", "LICENSE", "dist/compat/index.mjs", "dist/compat/index.js", "dist/compat/once.mjs", "dist/twice.mjs"].map(name => existsSync(join(folder, name))), [true, true, true, false, false, false]);
  const { once, twice } = await import(pathToFileURL(join(folder, "dist/compat/index.mjs")).href) as Record<string, (n: number) => number>;
  assert.deepEqual([once!(3), twice!(3)], [3, 6]);
});

test("a module that uses a name of the packing stops it", async context => {
  const { root } = runtime(context, { "dist/same-name.js": 'export { shared } from "./said-twice.js";\nexport const text = "__packedUrl", own = import.meta.url;\n' });
  await assert.rejects(packRuntime(root, {}), /same-name\.js uses a name that begins with __packed\./);
});

test("a module that passes on all names of another package stops the packing", async context => {
  const { root } = runtime(context, { "dist/passes-on.js": 'export * from "tools";\n' });
  await assert.rejects(packRuntime(root, {}), { message: "@cotal-ai/one/dist/passes-on.js passes on all names of tools. Write them out, or the packing loses them." });
});

test("a module that uses a name that isn't there stops the packing", async context => {
  const { root } = runtime(context, { "dist/uses.js": 'import * as said from "./said-twice.js";\nexport const gone = () => said.gone();\n' });
  await assert.rejects(packRuntime(root, {}), /Import "gone" will always be undefined because there is no matching export in "dist\/said-twice\.js"/);
});

test("names of another package that are written out stay, for a module beside it and for one that loads it later", async context => {
  const { root, one } = runtime(context, {
    "dist/asks.js": 'export { stop } from "tools";\nexport const ask = () => "asked";\n',
    "dist/beside.js": 'import * as asks from "./asks.js";\nexport const stopped = () => asks.stop();\n',
    "dist/index.js": 'export { stopped } from "./beside.js";\nexport const later = () => import("./asks.js");\n',
  });
  const tools = join(root, "node_modules/tools");
  mkdirSync(tools);
  writeFileSync(join(tools, "package.json"), JSON.stringify({ name: "tools", type: "module", exports: "./index.js" }));
  writeFileSync(join(tools, "index.js"), 'export const stop = () => "stopped";\n');
  await packRuntime(root, {});
  const { stopped, later } = await import(pathToFileURL(join(one, "dist/index.js")).href) as { stopped(): string; later(): Promise<{ stop(): string; ask(): string }> };
  const asks = await later();
  assert.deepEqual([stopped(), asks.stop(), asks.ask()], ["stopped", "stopped", "asked"]);
});
