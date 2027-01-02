/**
 * Puts the modules of the app's runtime into few files. Every request of the app's window starts Node, and most of that time went into
 * finding and reading more than 1,500 modules.
 *
 * A module of Cotal that is opened by its place keeps it: one that its package exports, one that is started as a program or a worker, one
 * that is loaded later with `import()`, and one that nothing here imports. So a program that is still running while an update replaces
 * these files finds what it loads later. A module that others only import goes into those files and is removed. One that imports no other
 * and that no other imports has nothing to gain, so it stays as it is. What several files share stands beside them in
 * `packed-*.js`. Packages stay apart, so each one is still loaded once. The packages of others keep all their modules, but for the one below
 * of which a single entry is opened.
 *
 * This is a build step for the packages we publish. It knows the plain forms they use, refuses the ones named below, and nothing else is
 * promised. `check:runtime` and the run of the built app are the proof for each version.
 *
 * What it refuses stops the build and names the file:
 * - A text that goes on with a name, as `index.js` does in `which + "index.js"`, `which += "index.js"` and `${which}index.js`. Where a `/`
 *   stands before it, the name is whole.
 * - A text that is only the end of a name, as `.js` or `-worker.js`. Only the plain question `name.endsWith('.js')`, with nothing else in
 *   its brackets, may hold one.
 * - A template with a tag whose own text shows a `.js`, with its escapes read or as it is written. The tag gets both.
 * - A module whose own name has characters that aren't found in a text, as a space.
 * - A module that passes on all names of another package, as `export * from "x"` does. esbuild loses them for whoever loads that module later
 *   and for the modules beside it.
 * - A use of a name that the module it comes from doesn't have. esbuild only warns of it and writes `(void 0)()`.
 *
 * What it doesn't see: a name that goes through `join`, `concat`, `replace` or `await`, one that never shows its `.js`, as
 * `./worker.${kind}`, and what a folder's listing gives. No module may be opened that way.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, transform } from 'esbuild';
import ts from 'typescript';

/** The app itself and the checks of its build open modules too, and name them in their source. A check that doesn't find one stops the build by
 *  itself, so only the app's names have to be written out. */
const APP = ['src-tauri/src', 'src-tauri/installers'].map((folder) => join(import.meta.dirname, '..', folder)), CHECKS = import.meta.dirname;
/** It only needs Node, and an update can put it in place by itself, so it stays as it is. */
const BOOTSTRAP = 'dist/cotal.js';
/** The packages of others that have many modules, with the entries that Cotal imports: names from `exports`, or files where there are none. */
const OTHERS = {
  zod: ['.', './v3', './v4', './v4/core', './v4-mini', './mini'],
  jose: ['.'],
  yaml: ['.'],
  semver: ['index.js'],
  ajv: ['dist/2020.js'],
  '@nats-io/nats-core': ['.', './internal'],
  '@nats-io/jetstream': ['.', './internal'],
  '@nats-io/nkeys': ['.'],
  // ink opens this entry and nothing else, so the modules that go into it are removed.
  'es-toolkit': { only: './compat' },
};

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
/** The file that an ES module import of this export opens. */
const target = (value) => typeof value === 'string' ? value
  : value && ['node', 'import', 'default'].map((name) => target(value[name])).find(Boolean);

/** What each entry exports, asked in a process of its own, because some modules register themselves once. A worker's entry says why it
 *  can't be loaded there, and has to say the same afterwards. */
const LIST_EXPORTS = `const all = [];
for (const file of process.argv.slice(1)) all.push(await import(file).then((entry) => Object.keys(entry).sort(), (error) => ['(' + error.message + ')']));
process.stdout.write(JSON.stringify(all), () => process.exit(0));`;
const exportsOf = (files) => files.length ? JSON.parse(execFileSync(process.execPath,
  ['--input-type=module', '--eval', LIST_EXPORTS, ...files.map((file) => pathToFileURL(file).href)],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })) : [];

const SETTINGS = { bundle: true, packages: 'external', platform: 'node', target: 'node24', keepNames: true, legalComments: 'none', logLevel: 'error', metafile: true,
  logOverride: { 'import-is-undefined': 'error' } };

const OWN_ADDRESS = `import { fileURLToPath as __packedPath } from "node:url";
import { dirname as __packedFolder } from "node:path";
const __packedRoot = import.meta.url.slice(0, import.meta.url.lastIndexOf("/dist/") + 6);`;
/** The names that stand for a module's own address until it is known. esbuild puts them only where the module asks for it, so a script that
 *  a module writes keeps its own `import.meta`. */
const ASKED = { 'import.meta.url': '__packedUrl', 'import.meta.dirname': '__packedDirname', 'import.meta.filename': '__packedFilename' };
/** What a module says of its own address stays the address of the file it was written in. */
const ownAddress = (folder) => ({
  name: 'own-address',
  setup(packer) {
    packer.onLoad({ filter: /\.js$/ }, async ({ path }) => {
      const text = readFileSync(path, 'utf8');
      if (text.includes('__packed')) throw new Error(`${relative(folder, path)} uses a name that begins with __packed. The packing keeps those for itself.`);
      if (!text.includes('import.meta.')) return undefined;
      const own = `(__packedRoot + ${JSON.stringify(relative(folder, path).split(sep).join('/'))})`;
      const { code } = await transform(text, { legalComments: 'none', define: ASKED });
      return {
        loader: 'js',
        contents: code.replaceAll(ASKED['import.meta.url'], () => own)
          .replaceAll(ASKED['import.meta.dirname'], () => `__packedFolder(__packedPath(${own}))`)
          .replaceAll(ASKED['import.meta.filename'], () => `__packedPath(${own})`),
      };
    });
  },
});

/** Pack these entries of one package, and answer which modules went into which files. What the package `exports` must be the same afterwards. */
async function pack(name, root, folder, entries, exported, { own = false, commonjs = false } = {}) {
  const before = exportsOf(exported);
  // Node finds the names that a CommonJS file exports by reading it, and a packed one names none.
  const named = [...new Set(before.flat())].filter((item) => /^[A-Za-z_$][\w$]*$/.test(item) && item !== 'default');
  const { metafile, outputFiles } = await build({
    ...SETTINGS, absWorkingDir: root, entryPoints: entries, outdir: folder, outbase: folder, write: false, outExtension: { '.js': extname(entries[0]) },
    ...(commonjs
      ? { format: 'cjs', footer: { js: `0 && (module.exports = { ${named.join(', ')} });` } }
      : { format: 'esm', splitting: true, chunkNames: 'packed-[hash]' }),
    ...(own ? { banner: { js: OWN_ADDRESS }, plugins: [ownAddress(folder)] } : {}),
  });
  // pnpm can link the files of the runtime to the ones in its store and in this checkout. Writing into one would change those too.
  for (const { path, contents } of outputFiles) {
    const mode = statSync(path, { throwIfNoEntry: false })?.mode;
    rmSync(path, { force: true });
    writeFileSync(path, contents, { mode });
  }
  for (const [i, after] of exportsOf(exported).entries()) {
    const other = [...after.filter((item) => !before[i].includes(item)), ...before[i].filter((item) => !after.includes(item))];
    if (other.length) throw new Error(`${name}: ${relative(root, exported[i])} exports other names once it is packed: ${other.slice(0, 10).join(', ')}`);
  }
  return { modules: Object.keys(metafile.inputs), files: Object.keys(metafile.outputs) };
}

/** A module without its comments. */
const codeOf = async (file) => (await transform(readFileSync(file, 'utf8'), { legalComments: 'none' })).code;
/** A text as an address says it: `%2D` is `-`. Capitals don't count, as on Windows and on a Mac. */
const plain = (text) => text.replace(/%([\da-f]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16))).toLowerCase();
/** Every place of a JavaScript file that a text names, without what leads up to it: `../lib/x.js` is `lib/x.js`. */
const places = (text) => new Set([...plain(text).matchAll(/(?:[\w@$-][\w@.$-]*\/)*[\w@$-][\w@.$-]*\.js\b/g)].map(([place]) => place));
const refuse = (file) => { throw new Error(`${file} puts the name of a module together. Write it out, or the packing can't see that the module is opened.`); };
/** What goes on with a name where something is right before it. After a `/` a name begins. */
const GOES_ON = /^(?!\/)[\w@.$/-]*\.js\b/;
/** The same in a file that isn't JavaScript and in a script that a text holds, as far as a pattern shows it. */
const PUT_TOGETHER = /(?:\}|\+\s*["'`]|["'`](?=[.-])(?!\.\.?\/))(?!\/)[\w@.$/-]*\.js\b/;

const sourceOf = (file, code) => ts.createSourceFile(file, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
/** The module beside it that a statement imports. The packing follows those by itself. */
const beside = ({ moduleSpecifier }) => moduleSpecifier?.text.startsWith('.') ? moduleSpecifier.text : undefined;
/** `export * from "x"`, where x is another package. */
const passesOnAll = (node) => ts.isExportDeclaration(node) && !node.exportClause && !beside(node);
const isText = (node) => ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node);
const isPlus = (node) => ts.isBinaryExpression(node) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.PlusEqualsToken].includes(node.operatorToken.kind);
/** Whether what comes right after this starts a name, because a `/` is written there. */
const endsFolder = (node) => ts.isParenthesizedExpression(node) ? endsFolder(node.expression) : isPlus(node) ? endsFolder(node.right)
  : ts.isTemplateExpression(node) ? endsFolder(node.templateSpans.at(-1).literal) : isText(node) && /[\\/]$/.test(node.text);
/** The same for `after` below. An empty text changes nothing. */
const leaves = (node, after) => isText(node) && !node.text ? after : !endsFolder(node);
/** `name.endsWith('.js')`, with one plain text. It only asks how a name ends. */
const asksForEnd = (node) => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'endsWith'
  && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]);
/** Every text of a JavaScript file but the names of what `beside` tells. It refuses a text that goes on with a name from elsewhere. */
function textsOf(file, code) {
  const texts = [];
  const read = (text) => { if (PUT_TOGETHER.test(plain(text))) refuse(file); texts.push(text); };
  /** `after`: something that doesn't end a folder comes right before what this gives. */
  const visit = (node, after) => {
    if (isText(node)) {
      const text = plain(node.text);
      if (GOES_ON.test(text) && (after || /^(?!\.\.?\/)[.-]/.test(text))) refuse(file);
      read(node.text);
    } else if (ts.isTaggedTemplateExpression(node)) {
      const { head = node.template, templateSpans = [] } = node.template;
      for (const { text, rawText } of [head, ...templateSpans.map(({ literal }) => literal)]) if (/\.js\b/.test(plain(`${text} ${rawText}`))) refuse(file);
      visit(node.tag, false);
      visit(node.template, after);
    } else if (ts.isParenthesizedExpression(node)) visit(node.expression, after);
    else if (ts.isConditionalExpression(node)) { visit(node.condition, false); visit(node.whenTrue, after); visit(node.whenFalse, after); }
    else if (ts.isBinaryExpression(node)) { visit(node.left, after); visit(node.right, isPlus(node) ? leaves(node.left, after) : after); }
    else if (ts.isTemplateExpression(node)) {
      visit(node.head, after);
      let before = leaves(node.head, after);
      for (const { expression, literal } of node.templateSpans) { visit(expression, before); visit(literal, true); before = leaves(literal, true); }
    } else if (asksForEnd(node)) { visit(node.expression, false); read(node.arguments[0].text); }
    else ts.forEachChild(node, (child) => visit(child, false));
  };
  for (const statement of sourceOf(file, code).statements) if (!beside(statement)) visit(statement, false);
  return texts.join('\n');
}
/** `place` can lead up to the package too, and `file` starts at the package. */
const isAt = (file, place) => `/${file.toLowerCase()}`.endsWith(`/${place}`) || place.endsWith(`/${file.toLowerCase()}`);
/** The uses of a module's own address that only need the folder it lies in. */
const FOLDER_ONLY = /new URL\([^()]*, import\.meta\.url\)|dirname\(fileURLToPath\(import\.meta\.url\)\)|createRequire\(import\.meta\.url\)/g;

/** Find the modules of Cotal's packages that are opened by their place, and which of them stand alone. */
async function findOpened(packages) {
  const seen = new Set();
  const open = (item, file) => { if (item.files.has(file) && file !== BOOTSTRAP) item.opened.add(file); };
  const name = (text) => { for (const place of places(text)) for (const item of packages) for (const file of item.files) if (isAt(file, place)) open(item, file); };
  for (const item of packages) {
    const { exports, imports, bin } = readJson(join(item.root, 'package.json'));
    name(JSON.stringify([exports ?? {}, imports ?? {}, bin ?? {}]));
  }
  const bootstrap = await codeOf(join(packages[0].root, BOOTSTRAP));
  textsOf(`${packages[0].name}/${BOOTSTRAP}`, bootstrap);
  name(bootstrap);
  const programs = packages.map(({ root }) => join(root, 'scripts')).filter((folder) => existsSync(folder));
  for (const folder of [...APP, CHECKS, ...programs]) for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const text = readFileSync(join(entry.parentPath, entry.name), 'utf8');
    if (folder !== CHECKS) { if (/\.[cm]?js$/.test(entry.name)) textsOf(entry.name, text); else if (PUT_TOGETHER.test(plain(text))) refuse(entry.name); }
    name(text);
  }
  const all = () => packages.reduce((sum, item) => sum + item.opened.size, 0);
  for (let known = -1; known !== all();) {
    known = all();
    for (const item of packages.filter((each) => each.opened.size !== each.looked)) {
      item.looked = item.opened.size;
      const { metafile } = await build({ ...SETTINGS, absWorkingDir: item.root, entryPoints: [...item.opened], outdir: item.folder, outbase: item.folder, format: 'esm', splitting: true, write: false });
      item.imports = Object.entries(metafile.inputs).flatMap(([file, { imports }]) => imports.filter(({ external }) => !external).map(({ path }) => [file, path]));
      for (const file of Object.keys(metafile.inputs)) {
        if (!file.endsWith('.js') || seen.has(`${item.name}/${file}`)) continue;
        seen.add(`${item.name}/${file}`);
        const code = await codeOf(join(item.root, file));
        const all = sourceOf(file, code).statements.find(passesOnAll);
        if (all) throw new Error(`${item.name}/${file} passes on all names of ${all.moduleSpecifier.text}. Write them out, or the packing loses them.`);
        if (/import\.meta\.(?:url|filename)/.test(code.replaceAll('import.meta.url.endsWith(".ts")', 'false').replace(FOLDER_ONLY, ''))) open(item, file);
        name(textsOf(`${item.name}/${file}`, code));
      }
    }
    if (known === all()) for (const item of packages) for (const file of item.files) if (!seen.has(`${item.name}/${file}`)) open(item, file);
  }
  for (const item of packages) { const bound = new Set(item.imports?.flat()); item.alone = new Set([...item.opened].filter((file) => !bound.has(file))); }
}

/** The modules of a package, without the ones beside an `index.html`: those are for a browser. */
function modulesUnder(root, folder) {
  if (!existsSync(folder) || existsSync(join(folder, 'index.html'))) return [];
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return modulesUnder(root, path);
    if (!entry.isFile() || !entry.name.endsWith('.js')) return [];
    const file = relative(root, path).split(sep).join('/');
    if (!places(file).has(file.toLowerCase())) throw new Error(`${path} has a name that the packing doesn't find in a text. Use letters, digits, _ and - only.`);
    return [file];
  });
}

/** Pack the runtime in this folder, which must be complete and not in use. Answers how many modules went into how many files, and how many
 *  were removed. */
export async function packRuntime(staged, others = OTHERS) {
  // esbuild names a module by its real place, and a module's own address is told from that.
  const runtime = realpathSync(staged);
  const modules = join(runtime, 'node_modules'), all = { modules: 0, files: 0, removed: 0 };
  const packages = [{ name: 'cotal-ai', root: runtime }, ...readdirSync(join(modules, '@cotal-ai')).sort().map((item) => ({ name: `@cotal-ai/${item}`, root: join(modules, '@cotal-ai', item) }))]
    .map((item) => ({ ...item, folder: join(item.root, 'dist'), files: new Set(modulesUnder(item.root, join(item.root, 'dist'))), opened: new Set(), looked: 0 }));
  await findOpened(packages);
  for (const { name, root, folder, files, opened, alone } of packages) {
    const exported = name === 'cotal-ai' ? [] : [...new Set(Object.values(readJson(join(root, 'package.json')).exports ?? {}).map(target))]
      .filter((file) => file?.endsWith('.js')).map((file) => join(root, file));
    if (name !== 'cotal-ai' && !exported.length) throw new Error(`${name} exports no module to pack.`);
    const entries = [...opened].filter((file) => !alone.has(file)).map((file) => join(root, file));
    if (!entries.length) continue;
    const packed = await pack(name, root, folder, entries, exported, { own: true });
    all.modules += packed.modules.length;
    all.files += packed.files.length;
    for (const file of packed.modules) if (files.has(file) && file !== BOOTSTRAP && !opened.has(file)) { rmSync(join(root, file)); all.removed += 1; }
  }
  for (const { name, root, folder } of packages) for (const file of modulesUnder(root, folder)) {
    const lost = sourceOf(file, readFileSync(join(root, file), 'utf8')).statements.map(beside)
      .find((each) => each && !existsSync(fileURLToPath(new URL(each, pathToFileURL(join(root, file))))));
    if (lost) throw new Error(`${name}/${file} imports ${lost}, and that isn't there.`);
  }
  for (const [name, wanted] of Object.entries(others)) {
    const root = join(modules, name), { exports, type } = readJson(join(root, 'package.json'));
    const entries = (wanted.only ? [wanted.only] : wanted).map((entry) => join(root, exports ? target(exports[entry]) : entry));
    const folder = entries.length > 1 && entries.some((file) => dirname(file) !== dirname(entries[0])) ? root : dirname(entries[0]);
    const nearest = join(folder, 'package.json');
    const kind = folder !== root && existsSync(nearest) ? readJson(nearest).type ?? type : type;
    const packed = await pack(name, root, folder, entries, entries, { commonjs: kind !== 'module' && extname(entries[0]) !== '.mjs' });
    all.modules += packed.modules.length;
    all.files += packed.files.length;
    if (wanted.only) for (const file of packed.modules) if (!packed.files.includes(file)) { rmSync(join(root, file)); all.removed += 1; }
  }
  return all;
}
