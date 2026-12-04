import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, readdirSync, realpathSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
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

async function localBrokerPort() {
  const listener = createServer();
  await new Promise((ready, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', ready);
  });
  const { port } = listener.address();
  await new Promise((closed, reject) => listener.close(error => error ? reject(error) : closed()));
  return port;
}

try {
  const cli = join(relocated, 'dist/cotal.js');
  const run = (args, input, customEnv = env) => spawnSync(node, [cli, ...args], { cwd: scratch, env: customEnv, input, encoding: 'utf8', timeout: 30000 });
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
  const update = run(['update', '--self']); assert.notEqual(update.status, 0); assert.match(update.stdout + update.stderr, /runtime belongs to the desktop app/);
  console.log('PASS bundled runtime refuses npm self-update');
  checkBundledNpm();

  const lazyRuntimeFiles = [
    'package.json',
    'desktop-runtime.json',
    'dist/cotal.js',
    'dist/daemon-cwd.js',
    'dist/daemon-native.js',
    'seeded-connectors/_shared/docs-bundle.bin',
    'seeded-connectors/_shared/docs-index.bin',
    'seeded-connectors/claude/.claude-plugin/plugin.json',
    'seeded-connectors/claude/.mcp.json',
    'seeded-connectors/claude/hooks/hooks.json',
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
  const docsSpec = run(['docs', 'spec']); assert.equal(docsSpec.status, 0, `cotal docs spec failed: ${docsSpec.stderr}`); assert.ok(docsSpec.stdout.length > 1000);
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
  const port = await localBrokerPort();
  writeFileSync(manifestYaml, `apiVersion: cotal/v1\nkind: Mesh\nspace: localcheck\nbroker:\n  servers: nats://127.0.0.1:${port}\n  auth: false\nchannels:\n  main: {}\n`, { mode: 0o600 });
  const noBrokerEnv = { ...env, PATH: noBrokerBin };
  // Admit setup's preflight without installing or launching a harness.
  const setupProject = join(scratch, 'setup-proj'); mkdirSync(setupProject, { mode: 0o700 });
  const setupConnector = join(scratch, 'setup-connector.mjs');
  const core = pathToFileURL(join(relocated, 'node_modules/@cotal-ai/core/dist/index.js')).href;
  writeFileSync(setupConnector, `import { registry } from ${JSON.stringify(core)};
registry.register({ kind: 'connector', name: 'setup-smoke', requires: [], buildLaunch() { throw new Error('unexpected harness launch'); } });\n`);
  const checkMissingBroker = (args, cwd) => {
    const result = spawnSync(node, args, { cwd, env: noBrokerEnv, encoding: 'utf8', timeout: 30000 });
    const output = result.stdout + result.stderr;
    if (result.status === 0) {
      const stopped = spawnSync(node, [cli, 'down', '--yes'], { cwd, env: noBrokerEnv, encoding: 'utf8', timeout: 30000 });
      assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
    }
    assert.equal(result.status, 2, output);
    assert.match(output, /DEPENDENCY_UNAVAILABLE/);
    assert.match(output, /Cotal Desktop does not include a local broker/);
    assert.match(output, /install nats-server \d+\.\d+ or newer .* and put it on PATH/);
    assert.doesNotMatch(output, /\b(?:Node|npm|npx)\b/);
    return result;
  };
  checkMissingBroker([cli, 'up', '-f', manifestYaml], scratch);
  checkMissingBroker([join(relocated, 'dist/cotal-program.js'), 'up', '-f', manifestYaml], scratch);
  const localSetup = checkMissingBroker(['--import', pathToFileURL(setupConnector).href, cli,
    'setup', '--destination', 'local', '--harness', 'setup-smoke', '--project', setupProject, '--space', 'localcheck', '--yes', '--start', '--detach', '--json',
  ], setupProject);
  const setupReceipt = JSON.parse(localSetup.stdout);
  assert.equal(setupReceipt.target.space, 'localcheck');
  assert.equal(existsSync(join(setupProject, '.cotal')), false);
  console.log('PASS both up entry points and setup --start explain how to supply a broker for Cotal Desktop');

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
      for (const key of Object.keys(pkgJson.exports)) {
        if (key === '.' || key === './package.json' || key === './engine/worker-entry' || key.includes('*')) continue;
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
} finally { rmSync(scratch, { recursive: true, force: true }); }
