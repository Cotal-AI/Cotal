/**
 * Puts the modules of the app's runtime into few files. Every request of the app's window starts Node, and most of that time went into
 * finding and reading more than 1,500 modules.
 *
 * Each entry file is replaced in place, and what several entries share stands beside them in `packed-*.js`. Packages stay apart, so each
 * one is still loaded once. The modules behind an entry stay where they are, because some are started or opened by their own address.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

/** The programs of `cotal-ai` that are started by their address and have many modules. `cotal.js` stays as it is: it only needs Node, and
 *  an update can put it in place by itself. */
const PROGRAMS = [
  'cotal-program.js', 'daemon-native.js', 'daemon/manager-runtime-worker.js', 'daemon/manager-custodian-start-win32.js',
  'daemon/ownership-win32.js', 'daemon/update-lifetime.js',
];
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
const exportsOf = (files) => JSON.parse(execFileSync(process.execPath,
  ['--input-type=module', '--eval', LIST_EXPORTS, ...files.map((file) => pathToFileURL(file).href)],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));

const OWN_ADDRESS = `import { fileURLToPath as __packedPath } from "node:url";
import { dirname as __packedFolder } from "node:path";
const __packedRoot = import.meta.url.slice(0, import.meta.url.lastIndexOf("/dist/") + 6);`;
/** What a module says of its own address stays the address of the file it was written in. */
const ownAddress = (folder) => ({
  name: 'own-address',
  setup(packer) {
    packer.onLoad({ filter: /\.js$/ }, ({ path }) => {
      const text = readFileSync(path, 'utf8');
      if (!text.includes('import.meta.')) return undefined;
      const own = `(__packedRoot + ${JSON.stringify(relative(folder, path).split(sep).join('/'))})`;
      return {
        loader: 'js',
        contents: text.replaceAll('import.meta.url', own)
          .replaceAll('import.meta.dirname', `__packedFolder(__packedPath(${own}))`)
          .replaceAll('import.meta.filename', `__packedPath(${own})`),
      };
    });
  },
});

/** Pack the entries of one package. An entry must export the same names afterwards. A program exports none, and starts when it is loaded. */
async function pack(name, root, folder, entries, { programs = false, commonjs = false } = {}) {
  const before = programs ? [] : exportsOf(entries);
  // Node finds the names that a CommonJS file exports by reading it, and a packed one names none.
  const named = [...new Set(before.flat())].filter((item) => /^[A-Za-z_$][\w$]*$/.test(item) && item !== 'default');
  const { metafile } = await build({
    absWorkingDir: root, entryPoints: entries, outdir: folder, outbase: folder, allowOverwrite: true,
    bundle: true, packages: 'external', platform: 'node', target: 'node24', keepNames: true, legalComments: 'none', logLevel: 'error', metafile: true,
    ...(commonjs
      ? { format: 'cjs', footer: { js: `0 && (module.exports = { ${named.join(', ')} });` } }
      : { format: 'esm', splitting: true, chunkNames: 'packed-[hash]' }),
    ...(name === 'cotal-ai' || name.startsWith('@cotal-ai/') ? { banner: { js: OWN_ADDRESS }, plugins: [ownAddress(folder)] } : {}),
  });
  if (!programs) for (const [i, after] of exportsOf(entries).entries()) {
    const other = [...after.filter((item) => !before[i].includes(item)), ...before[i].filter((item) => !after.includes(item))];
    if (other.length) throw new Error(`${name}: ${relative(root, entries[i])} exports other names once it is packed: ${other.slice(0, 10).join(', ')}`);
  }
  return { modules: Object.keys(metafile.inputs).length, files: Object.keys(metafile.outputs).length };
}

/** Pack the runtime in this folder, which must be complete and not in use. Answers how many modules went into how many files. */
export async function packRuntime(runtime) {
  const packages = join(runtime, 'node_modules');
  const all = { modules: 0, files: 0 };
  const add = async (...args) => {
    const { modules, files } = await pack(...args);
    all.modules += modules;
    all.files += files;
  };
  await add('cotal-ai', runtime, join(runtime, 'dist'), PROGRAMS.map((file) => join(runtime, 'dist', file)), { programs: true });
  for (const item of readdirSync(join(packages, '@cotal-ai')).sort()) {
    const root = join(packages, '@cotal-ai', item), folder = join(root, 'dist');
    const entries = Object.values(readJson(join(root, 'package.json')).exports ?? {}).map(target)
      .filter((file) => file?.endsWith('.js') && !file.includes('*')).map((file) => join(root, file));
    if (!entries.length) throw new Error(`@cotal-ai/${item} exports no module to pack.`);
    if (entries.some((file) => !file.startsWith(folder + sep))) throw new Error(`@cotal-ai/${item} exports a file outside its dist folder.`);
    await add(`@cotal-ai/${item}`, root, folder, [...new Set(entries)]);
  }
  for (const [name, wanted] of Object.entries(OTHERS)) {
    const root = join(packages, name), { exports, type } = readJson(join(root, 'package.json'));
    const entries = wanted.map((entry) => join(root, exports ? target(exports[entry]) : entry));
    const folder = entries.length > 1 && entries.some((file) => dirname(file) !== dirname(entries[0])) ? root : dirname(entries[0]);
    const nearest = join(folder, 'package.json');
    const kind = folder !== root && existsSync(nearest) ? readJson(nearest).type ?? type : type;
    await add(name, root, folder, entries, { commonjs: kind !== 'module' });
  }
  return all;
}
