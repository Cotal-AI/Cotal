import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, readdirSync, realpathSync, rmSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { seatCrashFrame, seatFrameFiles } from '../../scripts/linux-package-update-grade.mjs';
const root = fileURLToPath(new URL('../src-tauri/', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'cd-check-'));
const staged = join(root, 'runtime'), relocated = join(scratch, 'runtime');
const manifest = JSON.parse(readFileSync(join(staged, 'desktop-runtime.json'), 'utf8'));
assert.match(manifest.target, /^[a-z0-9_-]+$/);
const sidecar = process.platform === 'win32' ? 'node' : 'cotal-node';
const suffix = process.platform === 'win32' ? '.exe' : '';
const stagedNode = join(root, 'binaries', `${sidecar}-${manifest.target}${suffix}`);
const node = join(scratch, `${sidecar}${suffix}`);
const home = join(scratch, 'home'); mkdirSync(home, { mode: 0o700 });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_') && !['NODE_OPTIONS', 'NODE_PATH'].includes(key)));
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'localappdata'), XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'), XDG_RUNTIME_DIR: join(home, 'run'), DO_NOT_TRACK: '1', COTAL_NO_UPDATE_CHECK: '1', COTAL_SKIP_CONNECTOR_SEED: '1' });
mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
cpSync(staged, relocated, { recursive: true, verbatimSymlinks: true });
// Exercise the installed basename, after Tauri removes the target suffix.
cpSync(stagedNode, node, { errorOnExist: true, force: false });

function checkBundledNpm() {
  const npmDir = join(relocated, 'node_modules', 'npm');
  const npmEntry = join(npmDir, 'bin', 'npm-cli.js');
  const npmVersion = JSON.parse(readFileSync(join(npmDir, 'package.json'), 'utf8')).version;
  const noNpm = join(scratch, 'no-npm'); mkdirSync(noNpm);
  const external = join(scratch, 'external-npm'); mkdirSync(external);
  const windows = process.platform === 'win32';
  const externalNpm = join(external, windows ? 'npm.cmd' : 'npm');
  writeFileSync(externalNpm, windows ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o700 });
  const bareRuntime = join(scratch, 'bare-runtime');
  mkdirSync(join(bareRuntime, 'dist'), { recursive: true });
  writeFileSync(join(bareRuntime, 'dist/cotal.js'), '');
  writeFileSync(join(bareRuntime, 'package.json'), '{"name":"cotal-ai","bin":{"cotal":"./dist/cotal.js"}}');
  writeFileSync(join(bareRuntime, 'desktop-runtime.json'), '{}');
  const npmEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.toLowerCase().startsWith('npm_config_') && key.toLowerCase() !== 'path'));
  const run = (path, root, expectedFile, expectedArgs, missing) => {
    const cli = realpathSync.native(join(root, 'dist', 'cotal.js'));
    const module = pathToFileURL(join(relocated, 'node_modules/@cotal-ai/cli/dist/lib/npm-invocation.js')).href;
    const script = `import assert from 'node:assert/strict';
      import { npmInvocation } from ${JSON.stringify(module)};
      Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), { value: Object.freeze({ logicalEntry: ${JSON.stringify(cli)}, loadedEntry: ${JSON.stringify(cli)} }) });
      const result = npmInvocation(process.env, ['--version']);
      assert.equal(result.file, ${expectedFile === node ? 'process.execPath' : JSON.stringify(expectedFile)});
      assert.deepEqual(result.args, ${JSON.stringify(expectedArgs)});
      assert.equal(result.missingOnPath, ${missing});`;
    const result = spawnSync(node, ['--input-type=module', '-e', script], { cwd: scratch, env: { ...npmEnv, PATH: path }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
  };
  run(noNpm, relocated, node, [realpathSync.native(npmEntry), '--version'], undefined);
  run(external, relocated, windows ? 'npm' : externalNpm, ['--version'], undefined);
  run(noNpm, bareRuntime, 'npm', ['--version'], true);
  const registry = 'https://registry.example.test/';
  const proxy = 'http://127.0.0.1:9876/';
  const cafile = join(home, 'custom-ca.pem').replaceAll('\\', '/');
  writeFileSync(join(home, '.npmrc'), `registry=${registry}\nhttps-proxy=${proxy}\ncafile=${cafile}\n`);
  const options = { cwd: scratch, env: { ...npmEnv, PATH: noNpm }, encoding: 'utf8', timeout: 30_000 };
  const result = spawnSync(node, [npmEntry, 'config', 'list', '--json'], options);
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.equal(config.registry, registry);
  assert.equal(config['https-proxy'], proxy);
  assert.equal(config.cafile.replaceAll('\\', '/'), cafile);
  assert.equal(spawnSync(node, [npmEntry, '--version'], options).stdout.trim(), npmVersion);
  rmSync(join(home, '.npmrc'));
  console.log('PASS relocated npm preserves PATH priority, missing-npm refusal and user npm configuration');
}

// With no npm on PATH, only the bundled npm can complete the add, so a pass shows which npm the install route selected.
function checkExtensionInstall() {
  if (process.platform !== 'linux') { console.log('SKIP the offline extension install is checked on the Linux runtime only'); return; }
  const fixture = join(scratch, 'ext-fixture'); mkdirSync(fixture);
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'cotal-extfixture', version: '1.0.0', type: 'module', main: 'index.js', peerDependencies: { '@cotal-ai/core': '*' } }));
  writeFileSync(join(fixture, 'index.js'), 'import { registry } from "@cotal-ai/core";\nregistry.register({ kind: "connector", name: "extfixture", requires: ["extfixture"], buildLaunch() { throw new Error("fixture"); } });\n');
  // The npm shipped beside the launching Node is the other bundled candidate. It must not exist here, so the empty-PATH add can only have used the runtime's own npm,
  // which the no-PATH control in checkBundledNpm has already shown is the one selected.
  assert.equal(existsSync(join(dirname(dirname(node)), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')), false, 'an npm beside the launching Node is present');
  const emptyPath = join(scratch, 'ext-empty-path'); mkdirSync(emptyPath);
  const offline = Object.fromEntries(Object.entries(env).filter(([key]) => !key.toLowerCase().startsWith('npm_config_') && key.toLowerCase() !== 'path'));
  Object.assign(offline, { PATH: emptyPath, npm_config_offline: 'true', npm_config_registry: 'http://127.0.0.1:9/' });
  const added = spawnSync(node, [join(relocated, 'dist/cotal.js'), 'ext', 'add', fixture], { cwd: scratch, env: offline, encoding: 'utf8', timeout: 120_000 });
  // Failures name the exit status and a fixed message only: the child's output is never printed.
  assert.equal(added.status, 0, `cotal ext add exited with status ${added.status}`);
  assert.equal(/added cotal-extfixture@1\.0\.0/.test(added.stdout + added.stderr), true, 'cotal ext add did not report the package as added');
  // The relocated runtime keeps its extensions in a retained set under the config folder, so the CLI names the prefix.
  const root = spawnSync(node, [join(relocated, 'dist/cotal.js'), 'ext', 'root'], { cwd: scratch, env: offline, encoding: 'utf8', timeout: 60_000 });
  assert.equal(root.status, 0, `cotal ext root exited with status ${root.status}`);
  const prefix = root.stdout.trim();
  assert.equal(isAbsolute(prefix) && existsSync(prefix), true, 'the extensions prefix named by the CLI is not a folder that exists');
  const within = relative(realpathSync(home), realpathSync(prefix));
  assert.equal(isAbsolute(prefix) && within !== '' && within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within), true, 'the extensions prefix is outside the synthetic home');
  const installed = join(prefix, 'node_modules', 'cotal-extfixture', 'package.json');
  assert.equal(existsSync(installed), true, 'the fixture package is not in the extensions prefix');
  assert.equal(JSON.parse(readFileSync(installed, 'utf8')).version, '1.0.0');
  assert.equal(JSON.parse(readFileSync(join(prefix, 'extensions.json'), 'utf8')).extensions.some((entry) => entry.pkg === 'cotal-extfixture'), true, 'the fixture package is not in the extensions manifest');
  console.log('PASS cotal ext add installs an inert local package offline through the bundled npm, with no npm on PATH');
}

// The update proof names what crashed by its module. A packed file has that name only in the line above the module.
function checkCrashNames() {
  for (const [pkg, folder] of [['core', '@cotal-ai/core/dist'], ['nats-core', '@nats-io/nats-core/lib/esm'], ['jetstream', '@nats-io/jetstream/lib/esm']]) {
    const root = join(relocated, 'node_modules', folder), named = new Set();
    for (const name of readdirSync(root).filter((name) => name.endsWith('.js'))) for (const [i, text] of readFileSync(join(root, name), 'utf8').split('\n').entries()) {
      if (!/^\/\/ \S*\.js$/.test(text)) continue;
      const frame = seatCrashFrame(`Error\n    at ${join(root, name)}:${i + 2}:1`);
      assert.ok(frame?.pkg === pkg && frame.packed && seatFrameFiles[pkg].has(frame.file), `${name}:${i + 1} says ${text}, and a crash below it is named ${JSON.stringify(frame)}`);
      named.add(frame.file);
    }
    assert.ok(named.size > seatFrameFiles[pkg].size / 2, `only ${named.size} modules of ${pkg} would be named in a crash`);
    console.log(`PASS a crash in ${pkg} names its module, ${named.size} of ${seatFrameFiles[pkg].size}`);
  }
}

// The Windows setup loads modules of the installed app by their names, before and after an update.
function checkSetupModules() {
  const helper = readFileSync(join(root, 'installers/service-update.mjs'), 'utf8');
  const names = [...new Set([...helper.matchAll(/'([\w-]+\.js)'/g)].map(([, name]) => name))].filter((name) => name !== 'cotal.js');
  const used = names.map((name) => [...new Set([...helper.matchAll(new RegExp(`\\b${name.slice(0, -3)}\\.(?!js\\b)(\\w+)`, 'g'))].map(([, item]) => item))]);
  assert.ok(names.length >= 3 && used.every((items) => items.length), `the setup names ${JSON.stringify(names)} and uses ${JSON.stringify(used)}`);
  const script = `const all = [];
    for (const file of process.argv.slice(1)) all.push(Object.entries(await import(file)).filter(([, value]) => typeof value === 'function').map(([name]) => name));
    console.log(JSON.stringify(all));`;
  const loaded = spawnSync(node, ['--input-type=module', '--eval', script, ...names.map((name) => pathToFileURL(join(relocated, 'dist/daemon', name)).href)], { cwd: scratch, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(loaded.status, 0, loaded.stderr);
  for (const [i, there] of JSON.parse(loaded.stdout).entries()) for (const item of used[i]) assert.ok(there.includes(item), `${names[i]} has no ${item}, which the setup calls`);
  console.log(`PASS the modules that the Windows setup loads are there: ${names.map((name, i) => `${name} with ${used[i].join(', ')}`).join('; ')}`);
}

// A start in a terminal app goes through a script that Cotal writes. It holds the agent's environment and removes its own folder.
function checkWrittenLauncher() {
  const folder = join(scratch, 'launcher'), written = join(folder, 'start.mjs'); mkdirSync(folder);
  const core = pathToFileURL(join(relocated, 'node_modules/@cotal-ai/core/dist/index.js')).href;
  const write = `import { writeFileSync } from 'node:fs'; import { launcherSource } from ${JSON.stringify(core)};
    writeFileSync(${JSON.stringify(written)}, launcherSource('check:', { cwd: ${JSON.stringify(scratch)}, command: process.execPath, args: ['--version'], env: {} }));`;
  const wrote = spawnSync(node, ['--input-type=module', '--eval', write], { cwd: scratch, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(wrote.status, 0, wrote.stderr);
  const ran = spawnSync(node, [written], { cwd: scratch, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^v\d+\./);
  assert.equal(existsSync(folder), false, 'the launcher script left its folder behind');
  console.log('PASS the launcher script that Cotal writes starts its program and removes its folder');
}

// Of these packages the runtime has one form only. Whoever asks for one of them finds the file.
function checkAskedForms() {
  const script = String.raw`import { existsSync, readFileSync, readdirSync } from 'node:fs'; import { createRequire } from 'node:module'; import { join } from 'node:path'; import { fileURLToPath, pathToFileURL } from 'node:url';
    const asks = /(?:\brequire\(|\bfrom|\bimport\(?)\s*["']((?:zod|hono|@hono\/node-server|yaml|zod-to-json-schema|es-toolkit)(?:\/[^"']+)?)["']/g, missing = []; let found = 0;
    for (const entry of readdirSync(process.argv[1], { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.[cm]?js$/.test(entry.name)) continue;
      const path = join(entry.parentPath, entry.name);
      for (const [text, name] of readFileSync(path, 'utf8').replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, '').matchAll(asks)) {
        let file; try { file = text.startsWith('require') ? createRequire(path).resolve(name) : fileURLToPath(import.meta.resolve(name, pathToFileURL(path).href)); } catch { /* It is named below. */ }
        if (file && existsSync(file)) found++; else missing.push(path + ' asks for ' + name);
      }
    }
    console.log(JSON.stringify({ found, missing }));`;
  const looked = spawnSync(node, ['--experimental-import-meta-resolve', '--input-type=module', '--eval', script, relocated], { cwd: scratch, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(looked.status, 0, looked.stderr);
  const { found, missing } = JSON.parse(looked.stdout);
  assert.deepEqual(missing, []);
  assert.ok(found > 20, `only ${found} places ask for one of them`);
  console.log(`PASS all ${found} places that ask for a package with one form find its file`);
}

// While Cotal updates itself, a helper ends a program that hangs. It gets the function for that as text.
function checkEndedByHelper() {
  if (process.platform !== 'win32') return;
  const workspace = pathToFileURL(join(relocated, 'node_modules/@cotal-ai/workspace/dist/index.js')).href;
  const script = `import { spawn } from 'node:child_process'; import { once } from 'node:events'; import { endWindowsProcessTree, withWindowsUpdateIdentity } from ${JSON.stringify(workspace)};
    const child = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true }); await once(child, 'spawn');
    const ended = withWindowsUpdateIdentity(() => endWindowsProcessTree(child)); if (!ended) child.kill(); console.log(ended);`;
  const ran = spawnSync(node, ['--input-type=module', '--eval', script], { cwd: scratch, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.stdout.trim(), 'true', ran.stderr);
  console.log('PASS the helper of a running update ends a program that hangs');
}

// Every request of the app's window starts Node, and most of that time went into reading one file for each module.
function checkLoadedFiles(cli) {
  const counter = join(scratch, 'count-files.mjs'), list = join(scratch, 'loaded-files.txt');
  writeFileSync(counter, `import { registerHooks } from 'node:module';
    import { appendFileSync } from 'node:fs';
    registerHooks({ load(url, context, next) { appendFileSync(${JSON.stringify(list)}, url + '\\n'); return next(url, context); } });`);
  const about = spawnSync(node, ['--import', pathToFileURL(counter).href, cli, 'daemon', 'desktop'], { cwd: scratch, env, input: '{"op":"about"}\n', encoding: 'utf8', timeout: 30_000 });
  assert.equal(about.status, 0, about.stderr);
  const loaded = readFileSync(list, 'utf8').split('\n').filter((url) => url.startsWith('file:')).length;
  assert.ok(loaded > 0 && loaded < 400, `a request of the window loads ${loaded} files`);
  console.log(`PASS a request of the window loads ${loaded} files`);
}

// Every folder that `cotal library` looks in holds what the source holds, and the library reads each package in it.
function checkSkillPackages(run) {
  const source = join(root, '../../packages/workspace'), packed = join(relocated, 'node_modules/@cotal-ai/workspace');
  const contents = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
    .map((path) => [relative(dir, path).split(sep).join('/'), createHash('sha256').update(readFileSync(path)).digest('hex')]).sort());
  const names = [];
  for (const folder of ['skill-packages', 'stacks']) {
    const files = contents(join(source, folder)), there = contents(join(packed, folder)), found = readdirSync(join(source, folder));
    assert.ok(found.length > 0, `the source has no package in ${folder}`);
    const wrong = Object.keys({ ...files, ...there }).filter((path) => files[path] !== there[path]);
    assert.equal(wrong.length, 0, `${wrong.length} files of ${folder} are missing or changed in the runtime: ${wrong.join(', ')}`);
    // A package has one checksum on every system, and line endings are part of it.
    for (const path of Object.keys(files)) assert.equal(readFileSync(join(packed, folder, path)).includes('\r'), false, `${folder}/${path} has Windows line endings`);
    names.push(...found.map((name) => JSON.parse(readFileSync(join(source, folder, name, 'plugin.json'), 'utf8')).name));
    console.log(`PASS the runtime holds all ${Object.keys(files).length} files of ${folder} unchanged, for ${found.length} packages`);
  }
  const library = run(['library', '--json']);
  assert.equal(library.status, 0, library.stderr || library.stdout);
  const { packages } = JSON.parse(library.stdout).result;
  assert.deepEqual(packages.map((entry) => entry.package.name).sort(), names.sort());
  console.log(`PASS cotal library reads all ${packages.length} packages: ${packages.map((entry) => `${entry.package.name} ${entry.package.version}`).join(', ')}`);
}

function filesUnder(dir) {
  let count = 0, bytes = 0;
  if (!existsSync(dir)) return { count, bytes };
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { const inner = filesUnder(path); count += inner.count; bytes += inner.bytes; }
    else if (entry.isFile()) { count++; bytes += statSync(path).size; }
  }
  return { count, bytes };
}

// The runtime carries no npm manual pages.
function checkNpmManualPagesAbsent() {
  const npmDir = join(relocated, 'node_modules', 'npm');
  const prefixes = ['node_modules/npm/docs/output', 'node_modules/npm/man'];
  for (const prefix of prefixes) {
    const found = filesUnder(join(relocated, prefix));
    const listed = manifest.files.filter((file) => file.path.startsWith(`${prefix}/`)).length;
    console.log(`${prefix}: ${found.count} files, ${found.bytes} B on disk, ${listed} files in the inventory`);
  }
  for (const rel of ['package.json', 'bin/npm-cli.js', 'LICENSE']) assert.equal(existsSync(join(npmDir, rel)), true, `npm lost ${rel}`);
  const otherDocs = filesUnder(join(npmDir, 'docs')).count - filesUnder(join(npmDir, 'docs', 'output')).count;
  assert.ok(otherDocs >= 1, 'npm docs outside docs/output were removed');
  console.log(`PASS bundled npm keeps its package, entry, license and ${otherDocs} docs file outside docs/output`);
  for (const prefix of prefixes) {
    assert.equal(filesUnder(join(relocated, prefix)).count, 0, `${prefix} is in the runtime`);
    assert.equal(manifest.files.some((file) => file.path.startsWith(`${prefix}/`)), false, `${prefix} is in the runtime inventory`);
  }
  console.log('PASS bundled npm has no docs/output and no man pages, on disk or in the inventory');
}

try {
  const cli = join(relocated, 'dist/cotal.js');
  // `cotal docs spec` prints about 1 MB, near spawnSync's default 1 MiB output limit.
  const run = (args, input, customEnv = env) => spawnSync(node, [cli, ...args], { cwd: scratch, env: customEnv, input, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  const version = run(['--version']); assert.equal(version.status, 0); assert.equal(version.stdout.trim(), `cotal-ai ${manifest.version}`);
  console.log('PASS relocated stock CLI reports its pinned version');
  const about = run(['daemon', 'desktop'], '{"op":"about"}\n'); assert.equal(about.status, 0); assert.equal(JSON.parse(about.stdout).result.version, manifest.version);
  console.log('PASS relocated desktop bridge runs with bundled Node');
  checkLoadedFiles(cli);
  checkCrashNames();
  checkAskedForms();
  checkSetupModules();
  checkWrittenLauncher();
  checkEndedByHelper();
  checkSkillPackages(run);
  if (process.platform === 'win32') {
    // The app passes Tauri's resource path, which carries the extended-length prefix.
    const extended = spawnSync(node, [`\\\\?\\${realpathSync.native(cli)}`, 'daemon', 'desktop'], { cwd: scratch, env, input: '{"op":"about"}\n', encoding: 'utf8', timeout: 30000 });
    assert.equal(extended.status, 0); assert.equal(JSON.parse(extended.stdout).result.version, manifest.version);
    console.log('PASS desktop bridge runs through an extended-length runtime path');
  }
  const status = run(['daemon', 'desktop'], '{"op":"status"}\n'); assert.equal(status.status, 0); assert.equal(JSON.parse(status.stdout).ok, false);
  assert.equal(existsSync(join(env.XDG_RUNTIME_DIR, 'cotal/daemon.sock')), false);
  console.log('PASS missing daemon remains unavailable; no service started');
  const daemonStatus = run(['daemon', 'status']); assert.notEqual(daemonStatus.status, 0); assert.match(daemonStatus.stdout + daemonStatus.stderr, /Native code:\s+NOT_RUNNING/);
  console.log('PASS relocated CLI daemon status reports missing endpoint cleanly');
  const update = run(['update', '--self']), updateText = update.stdout + update.stderr;
  assert.equal(update.status, 2, updateText);
  if (process.platform === 'linux') { assert.match(updateText, /Code:\s+UNSUPPORTED/); assert.match(updateText, /Linux app package, which has no updater/); }
  else { assert.match(updateText, /Code:\s+DEPENDENCY_UNAVAILABLE/); assert.match(updateText, /the Cotal app program was not found/); }
  console.log('PASS relocated runtime with no app beside it refuses self-update and starts no npm update');
  checkBundledNpm();
  // Its failure is raised after the remaining checks, so one red does not hide another.
  let manualPagesFailure;
  try { checkNpmManualPagesAbsent(); } catch (error) { manualPagesFailure = error; console.log(`FAIL ${error.message}`); }
  checkExtensionInstall();

  // Each skill file of the coding stack must survive the prune unchanged: a missing or altered one fails here.
  const codingStackSkills = {
    'cstack-build-feature': '9131ba6ee610abab20688ef3f7be7ab38e7785d6cbb839f84141ee7b45f82483',
    'cstack-check-blast-radius': '1314175ff6ea26f948426cc0287b5fc7181a32af30b469ff04fd430e226840b9',
    'cstack-design-change': '701a6c328471880192a16f604a4c22f17bf9cf1f56b54f068c6f5de39fb5dce5',
    'cstack-fix-bug': '309c8bf348f103168947710298a10395d4105bbe319fc268b028e07cac1e7158',
    'cstack-handoff-or-resume': '4d7705d1105fe75a90ab8450eedfd9967e9a3c179d615e8fe9276b8d1d059af1',
    'cstack-improve-performance': '94817d555bb1699fd326a4796fdad97589668c555c6b35a9646dfce654608919',
    'cstack-orchestrate-coding': '807b75a5fc0c33bfa25240ebb533592167f6faf6b2724681ef43f7ac4ae07b68',
    'cstack-plan-migration': '608286ac6cc62ab2eaffd92584b49ca6435f646bf245cac37b2084281bc18be9',
    'cstack-prevent-repeat': '91abf28b8693e0c030f91a5469ce16e4c850a086d522ce185c937b6a513c2d52',
    'cstack-refactor': 'ffe966f1d3f6f1fb8d5fdf2975ca91a368e2a3d2f7ced4e569c45898589754ea',
    'cstack-review-access': 'df39b58a07e6a64c76c4c8db912f8871c93fa5619bba2940df173d326987634c',
    'cstack-review-change': '27b8661316397a7b00df1806569e5d793ebdf798445e59fb150b177c30ea3e01',
    'cstack-trace-system': 'd7b70f915df8a43b1ea342fec111496baef68d7dd05416316ec90abc1252568b',
    'cstack-unblock-work': '72c1f9031eaa8ec1c63b3b77cb8b95a1842997232890e2f15d8b1770993ccb1c',
    'cstack-verify-release': 'cf11e5f4d413e6527f260510e9dbc185db0b315745a3ffae85c5ed2c4b4308f3',
    'cstack-verify-user-flow': 'bee0b576a86ef1bc9e1ffa8f01c76ee8b7fcf728fa0e06e9ad5afb399a08cd73',
    'cstack-why-this-design': '4dadfcc99897feface5b1c986c6737ad8eecea0397a41c70e21137d00c63eb6a',
  };
  for (const [name, sha256] of Object.entries(codingStackSkills)) {
    const rel = `node_modules/@cotal-ai/workspace/stacks/coding/skills/${name}/SKILL.md`;
    assert.equal(existsSync(join(relocated, rel)), true, `missing coding stack skill: ${rel}`);
    assert.equal(createHash('sha256').update(readFileSync(join(relocated, rel))).digest('hex'), sha256, `changed coding stack skill: ${rel}`);
  }
  console.log('PASS the relocated runtime carries the 17 coding stack skill files unchanged');

  const lazyRuntimeFiles = [
    'package.json',
    'desktop-runtime.json',
    'dist/cotal.js',
    'dist/daemon-cwd.js',
    'dist/daemon-native.js',
    'seeded-connectors/_shared/placements.json',
    'seeded-connectors/claude/.claude-plugin/plugin.json',
    'seeded-connectors/claude/.mcp.json',
    'seeded-connectors/claude/hooks/hooks.json',
    'seeded-connectors/claude/types/index.d.ts',
    'seeded-connectors/claude/dist/mcp.cjs',
    'seeded-connectors/claude/dist/seat.cjs',
    'seeded-connectors/claude/dist/hook.cjs',
    'seeded-connectors/claude/dist/monitor.cjs',
    'seeded-connectors/claude/dist/command-reader.cjs',
    'seeded-connectors/codex/dist/host.js',
    'seeded-connectors/codex/dist/personal.js',
    'seeded-connectors/hermes/dist/launch.js',
    'seeded-connectors/hermes/plugin/cotal/_sidecar/standalone.cjs',
    'seeded-connectors/jcode/dist/host.js',
    'seeded-connectors/jcode/dist/mcp.js',
    'seeded-connectors/opencode/dist/plugin/index.js',
    'seeded-connectors/opencode/dist/serve.js',
    'seeded-connectors/opencode/dist/launch.js',
    'seeded-connectors/pi/dist/standalone.js',
    'seeded-connectors/pi/dist/spawn-entry.js',
    'seeded-connectors/pi/dist/entry.js',
    'seeded-connectors/pi/dist/personal-entry.js',
    'seeded-connectors/web/dist/web/index.html',
    'seeded-connectors/web/dist/web/theme-boot.js',
    'seeded-connectors/web/dist/web/bundle-licenses.json',
    'seeded-connectors/claude/skills-plugin/.claude-plugin/plugin.json',
    'node_modules/@cotal-ai/cli/cotal-skills/skills/team-topology/SKILL.md',
    'node_modules/@cotal-ai/connector-core/dist/docs-bundle.bin',
    'node_modules/@cotal-ai/connector-core/dist/docs-index.bin',
    'node_modules/@cotal-ai/lang/conformance/corpus.json',
    'node_modules/@cotal-ai/lang/dist/engine/worker-entry.js',
    'node_modules/@cotal-ai/lang/dist/engine/worker-entry.retained.js',
    'node_modules/@cotal-ai/manager/dist/console/index.html',
    'node_modules/@cotal-ai/manager/dist/console/app.js',
    'node_modules/@cotal-ai/manager/dist/console/session-bundle.js',
    'node_modules/@cotal-ai/seat/dist/custodian.js',
    'node_modules/@cotal-ai/workspace/dist/win32-custodian.js',
    'node_modules/@xterm/xterm/lib/xterm.js',
    'node_modules/@xterm/xterm/css/xterm.css',
    'node_modules/@xterm/addon-fit/lib/addon-fit.js',
    'node_modules/@xterm/addon-attach/lib/addon-attach.js',
  ];
  for (const rel of lazyRuntimeFiles) {
    assert.equal(existsSync(join(relocated, rel)), true, `missing lazily read runtime file: ${rel}`);
  }
  const docsSpec = run(['docs', 'spec']); assert.equal(docsSpec.status, 0, `cotal docs spec failed: ${docsSpec.error?.code ?? docsSpec.signal ?? ''} ${docsSpec.stderr}`); assert.ok(docsSpec.stdout.length > 1000);
  const docsSchema = run(['docs', 'schema']); assert.equal(docsSchema.status, 0, `cotal docs schema failed: ${docsSchema.stderr}`); assert.ok(docsSchema.stdout.includes('"$schema"'));
  const docsLang = run(['docs', 'lang']); assert.equal(docsLang.status, 0, `cotal docs lang failed: ${docsLang.stderr}`); assert.ok(docsLang.stdout.length > 1000);
  const corpusCheck = spawnSync(
    node,
    ['--input-type=module', '-e', 'import { conformanceCorpus } from "@cotal-ai/lang"; const c = conformanceCorpus(); if (!c.cases.length) throw new Error("empty corpus");'],
    { cwd: relocated, env, encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(corpusCheck.status, 0, `conformanceCorpus() failed: ${corpusCheck.stderr || corpusCheck.stdout}`);
  console.log(`PASS ${lazyRuntimeFiles.length} lazily read runtime files exist and docs/conformance readers succeed`);

  const noBrokerBin = join(scratch, 'empty-bin'); mkdirSync(noBrokerBin, { mode: 0o700 });
  const projDir = join(scratch, 'local-proj'); mkdirSync(projDir, { mode: 0o700 });
  const manifestYaml = join(projDir, 'cotal.yaml');
  writeFileSync(manifestYaml, 'apiVersion: cotal/v1\nkind: Mesh\nspace: localcheck\nchannels:\n  main: {}\n', { mode: 0o600 });
  const noBrokerEnv = { ...env, PATH: noBrokerBin };
  const localUp = run(['up', '-f', manifestYaml], undefined, noBrokerEnv);
  assert.notEqual(localUp.status, 0);
  assert.match(localUp.stdout + localUp.stderr, /nats-server not found on PATH/);
  console.log('PASS local-broker command fails with clear nats-server not found refusal');

  const addons = manifest.files.filter((file) => file.path.endsWith('.node')).map((file) => join(relocated, file.path));
  assert.ok(addons.length >= 2, `expected at least 2 native .node addons, found ${addons.length}`);
  for (const addon of addons) {
    const loadAddon = spawnSync(node, ['-e', 'require(require("node:path").resolve(process.argv[1]))', addon], { cwd: relocated, env, encoding: 'utf8', timeout: 30000 });
    assert.equal(loadAddon.status, 0, `failed to load native addon ${addon}: ${loadAddon.stderr || loadAddon.stdout}`);
  }
  console.log(`PASS ${addons.length} native .node addons load under bundled Node`);

  const cotalScope = join(relocated, 'node_modules', '@cotal-ai');
  const specs = [];
  for (const pkg of readdirSync(cotalScope).sort()) {
    const pkgJson = JSON.parse(readFileSync(join(cotalScope, pkg, 'package.json'), 'utf8'));
    specs.push(`@cotal-ai/${pkg}`);
    if (pkgJson.exports && typeof pkgJson.exports === 'object') {
      for (const [key, target] of Object.entries(pkgJson.exports)) {
        // An export that names a data file, such as a .bin, is not a module.
        if (key === '.' || key === './package.json' || key === './engine/worker-entry' || key.includes('*') || (typeof target === 'string' && !/\.(?:js|mjs|cjs)$/.test(target))) continue;
        specs.push(`@cotal-ai/${pkg}/${key.slice(2)}`);
      }
    }
  }
  const importAll = spawnSync(
    node,
    ['--input-type=module', '-e', 'for (const s of JSON.parse(process.argv[1])) await import(s);', JSON.stringify(specs)],
    { cwd: relocated, env, encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(importAll.status, 0, `failed to import @cotal-ai/* entries: ${importAll.stderr || importAll.stdout}`);
  console.log(`PASS ${specs.length} @cotal-ai/* package entries imported under bundled Node`);

  const listCommands = spawnSync(
    node,
    [
      '--input-type=module',
      '-e',
      [
        'import { registry } from "@cotal-ai/core";',
        'await import("@cotal-ai/cli");',
        'await import("@cotal-ai/manager");',
        'await import("@cotal-ai/delivery");',
        'await import("@cotal-ai/runtime");',
        'await import("@cotal-ai/auth");',
        `await import(${JSON.stringify(pathToFileURL(join(relocated, 'dist/docs.js')).href)});`,
        `await import(${JSON.stringify(pathToFileURL(join(relocated, 'dist/daemon/command.js')).href)});`,
        `await import(${JSON.stringify(pathToFileURL(join(relocated, 'dist/daemon/update-entry.js')).href)});`,
        'console.log(JSON.stringify(registry.all("command").map(c => c.name).filter(n => !n.startsWith("__")).sort()));',
      ].join('\n'),
    ],
    { cwd: relocated, env, encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(listCommands.status, 0, `failed to enumerate CLI commands: ${listCommands.stderr || listCommands.stdout}`);
  const commands = JSON.parse(listCommands.stdout.trim());
  assert.ok(commands.length >= 60, `expected at least 60 CLI commands, found ${commands.length}`);
  for (const cmd of commands) {
    const help = run([cmd, '--help']);
    assert.equal(help.status, 0, `${cmd} --help failed: ${help.stderr || help.stdout}`);
    assert.ok(help.stdout.trim().length > 0, `${cmd} --help produced empty stdout`);
  }
  console.log(`PASS all ${commands.length} CLI commands answered --help under bundled Node`);

  for (const file of manifest.files) {
    assert.equal(createHash('sha256').update(readFileSync(join(relocated, file.path))).digest('hex'), file.sha256, file.path);
    if (file.path.startsWith('node_modules/')) {
      assert.doesNotMatch(file.path, /\.(?:map|d\.[cm]?ts|pdb|tsbuildinfo)$/, `unexpected build artifact in runtime: ${file.path}`);
      assert.doesNotMatch(file.path, /^node_modules\/@eplightning\/nats-server-/, `unexpected bundled nats-server in desktop runtime: ${file.path}`);
    }
  }
  console.log(`PASS ${manifest.files.length} packaged file hashes unchanged after checks`);
  if (manualPagesFailure) throw manualPagesFailure;
} finally { rmSync(scratch, { recursive: true, force: true }); }
