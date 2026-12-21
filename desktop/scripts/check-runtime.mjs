import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, readdirSync, realpathSync, rmSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

// The Linux runtime carries no npm manual pages.
function checkNpmManualPagesAbsent() {
  if (process.platform !== 'linux') { console.log('SKIP npm manual pages are checked on the Linux runtime only'); return; }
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
  const update = run(['update', '--self']); assert.equal(update.status, 2);
  const updateText = update.stdout + update.stderr;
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
    'cstack-build-feature': 'c31d1f9d2586a5f2ccd2d27ce99e76e7fc396fa3755e5e345a9469207c16d8f8',
    'cstack-check-blast-radius': 'd077d415f4fa1789ec0261bf10e1fd1f5bff82c62776c9ae1aaec2d32e57cad9',
    'cstack-design-change': 'a4119557641667b598b60bc534f0d5864ccb2d52f99c640b43a394efae76bed8',
    'cstack-fix-bug': '52bdc144a351b33ab1b11575e47e95f45f49848ad8f7350c8f9b6bafce2119b8',
    'cstack-handoff-or-resume': 'b8c4037dafc6a08c5530203a71a785ae3c6d5411d684ac9fcdf18176abe77dbd',
    'cstack-improve-performance': 'bce095a1bee29192169db0140b68bbfa02d5ffba596cafdec4f573da3ea62e1e',
    'cstack-orchestrate-coding': '643b9a7ca0b744390ada8d55d1e6387dcf76713f3e57564141c7b922b2da3db0',
    'cstack-plan-migration': 'b4adacb713560edbf7146ab892f26cc66ccb96a0399f04597b905d0842a51235',
    'cstack-prevent-repeat': '87ed818a574fdbd1671eb1c6999e72919f82574cfac3d99655c512b5c550b6bb',
    'cstack-refactor': '03cc988279c15a08bc2b97c95a7d09d5ac66aacedc57c01d0fda51d9b1196427',
    'cstack-review-access': 'f8672832d77340b9e7b71c84d2a97f2dc504d430ae5d79e85b24146c547151d2',
    'cstack-review-change': '0c74c63764815518e613d6ebbcd91f539d3f375b5dce5d930f8ec7fa3c26fbe4',
    'cstack-trace-system': '468d4f6f426680fdba2b2307c5b9a02d0085d84bf4022c0966a418d89f818deb',
    'cstack-unblock-work': '68000ab54f317ecfab0d41af08072ee62c68f8959ac112d40ffff0b2977ba282',
    'cstack-verify-release': 'd039ac7d5145e6b59c59352df9c7816ab00f0659e41d94737c9f0093eb8a1408',
    'cstack-verify-user-flow': 'c405d0051dc7d64e1044841cd6b19a7779da85fe848aaf1c43abce2fd11e9841',
    'cstack-why-this-design': '78066f9cee665fc537a47cd513d0fa1201604604f30415a8408b624b26d2bfc2',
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
