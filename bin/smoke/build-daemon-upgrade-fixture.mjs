#!/usr/bin/env node
// Run `pnpm --filter cotal-ai... build` first, then:
// node bin/smoke/build-daemon-upgrade-fixture.mjs <new-output-directory>
// Both private fixture versions contain the SAME current source, not historical releases.
// Requires installed workspace dependencies, pnpm, npm and the local TypeScript compiler.
// Stages current built-in connector payloads with the binary's prepack step before copying.
// Deployment is offline. --workspace-source copies the installed workspace dependency closure.
// On Windows use --workspace-source and Node's bundled npm (no shell shim).
// Native dependencies remain specific to the build host.
// COTAL_TEST_UPGRADE_FIXTURE_BREAK=daemon|owner|manager makes the second version's service (daemon: owner and
// worker, owner: only the owner process), or its Manager entry, throw at start while its --version and
// pre-install check still pass.
// No cleanup is performed on failure: retain the output for inspection, then use a new path.
import {
  copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { buildRetainedWorker } from '../../packages/lang/scripts/build-retained-worker.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const windows = process.platform === 'win32';
const versions = process.env.COTAL_TEST_UPGRADE_FIXTURE_VERSIONS?.split(',') ?? ['0.151.2', '0.151.3'];
if (versions.length !== 2 || new Set(versions).size !== 2 || versions.some(version => !/^\d+\.\d+\.\d+$/.test(version))) {
  throw new Error('The upgrade fixture needs two distinct numeric versions');
}
const args = process.argv.slice(2);
if (args.length < 1 || args.length > 2 || args[0].startsWith('-') || (args[1] !== undefined && args[1] !== '--workspace-source')) {
  throw new Error('Usage: node bin/smoke/build-daemon-upgrade-fixture.mjs <new-output-directory> [--workspace-source] (build cotal-ai and its dependencies first)');
}
if (windows && args[1] !== '--workspace-source') throw new Error('Use --workspace-source on Windows');
const out = resolve(args[0]);
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
function stat(path) {
  try { return lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}
function run(command, argv, cwd = repo) {
  execFileSync(command, argv, { cwd, stdio: 'inherit', env: process.env });
}

// Resolve package names from this checkout, never from the lane's output tree.
const workspace = new Map();
for (const group of ['packages', 'extensions', 'implementations']) {
  for (const entry of readdirSync(join(repo, group), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const root = join(repo, group, entry.name);
    if (stat(join(root, 'package.json'))) workspace.set(json(join(root, 'package.json')).name, root);
  }
}
for (const name of ['@cotal-ai/cli', '@cotal-ai/auth']) {
  if (!stat(join(workspace.get(name), 'dist'))) throw new Error(`Missing ${name} dist. Run pnpm build first.`);
}
// Exclusive mkdir rejects existing directories AND symlinks, including dangling ones.
// All descendants below are created by this invocation. Never merge into an old tree.
mkdirSync(out);
run(process.execPath, [join(repo, 'bin/scripts/copy-seeded-connectors.mjs')]);
const fromWorkspace = args[1] === '--workspace-source';
const deployed = fromWorkspace ? join(repo, 'bin') : join(out, 'deployment');
if (!fromWorkspace) run('pnpm', ['--filter', 'cotal-ai', 'deploy', '--legacy', '--prod', '--offline', deployed]);

function locate(root, name) {
  let dir = root;
  for (;;) {
    const candidate = join(dir, 'node_modules', name);
    if (stat(join(candidate, 'package.json'))) {
      const target = realpathSync(candidate);
      if (!fromWorkspace && !target.startsWith(`${realpathSync(deployed)}${sep}`)) throw new Error(`Dependency escapes deployment: ${candidate}`);
      if (fromWorkspace && !target.startsWith(`${realpathSync(repo)}${sep}`)) throw new Error(`Dependency escapes workspace install: ${candidate}`);
      return target;
    }
    // Stop at the explicitly selected source boundary, never borrow host dependencies.
    if (dir === out || (fromWorkspace && dir === repo)) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
const closure = new Map();
const graph = new Map();
function collect(root) {
  if (graph.has(root)) return;
  const edges = new Map();
  graph.set(root, edges);
  const meta = json(join(root, 'package.json'));
  const deps = { ...meta.peerDependencies, ...meta.dependencies, ...meta.optionalDependencies };
  for (const name of Object.keys(deps)) {
    const src = locate(root, name);
    if (!src) {
      if (name in (meta.optionalDependencies ?? {}) || meta.peerDependenciesMeta?.[name]?.optional) continue;
      throw new Error(`Missing deployed dependency ${name} required by ${meta.name}`);
    }
    const previous = closure.get(name);
    if (previous && previous !== src && workspace.has(name)) {
      throw new Error(`Cannot hoist multiple first-party copies of ${name}: ${previous} and ${src}`);
    }
    edges.set(name, src);
    if (!previous) closure.set(name, src);
    collect(src);
  }
}
collect(deployed);

// Copy each entry once. Symlinks are copied verbatim, never traversed. No writes
// occur beneath copied links. Manifests and replacement dist trees are excluded
// before copying, so subsequent writes always target fresh, owned regular files.
function copyTree(src, dst, skip = new Set()) {
  const info = lstatSync(src);
  if (info.isSymbolicLink()) {
    symlinkSync(readlinkSync(src), dst);
  } else if (info.isDirectory()) {
    mkdirSync(dst);
    for (const name of readdirSync(src)) {
      if (name === 'node_modules' || skip.has(name)) continue;
      copyTree(join(src, name), join(dst, name));
    }
  } else if (info.isFile()) {
    copyFileSync(src, dst, 1 /* COPYFILE_EXCL */);
  } else {
    throw new Error(`Unsupported package entry: ${src}`);
  }
}
function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
}
async function copyPackage(src, dst, version, isRoot = false, nested = []) {
  const meta = json(join(src, 'package.json'));
  const local = workspace.get(meta.name);
  const freshDist = local && stat(join(local, 'dist'));
  if (local && !freshDist) throw new Error(`Missing ${meta.name} dist. Run pnpm build first.`);
  copyTree(src, dst, new Set(['package.json', ...(isRoot || freshDist ? ['dist'] : [])]));
  if (freshDist) {
    if (!freshDist.isDirectory() || freshDist.isSymbolicLink()) throw new Error(`Expected regular dist directory: ${local}`);
    copyTree(join(local, 'dist'), join(dst, 'dist'));
    const current = json(join(local, 'package.json'));
    if (current.exports !== undefined) meta.exports = current.exports;
    // Both the retained worker's header and its handshake must match the private fixture manifest.
    if (meta.name === '@cotal-ai/lang') await buildRetainedWorker(version, join(dst, 'dist/engine/worker-entry.retained.js'));
  }
  delete meta.devDependencies;
  delete meta.scripts;
  if (isRoot) {
    const payload = join(dst, 'seeded-connectors');
    for (const entry of readdirSync(payload, { withFileTypes: true })) {
      const manifest = join(payload, entry.name, 'package.json');
      if (!entry.isDirectory() || !stat(manifest)) continue;
      const connector = json(manifest);
      connector.version = version;
      writeFileSync(manifest, `${JSON.stringify(connector, null, 2)}\n`);
    }
  }
  if (isRoot || local) meta.version = version;
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const name of Object.keys(meta[key] ?? {})) meta[key][name] = name.startsWith('@cotal-ai/') ? version : '*';
  }
  if (isRoot) {
    meta.private = true;
    meta.dependencies = Object.fromEntries([...closure.keys()].sort().map((name) => [name, name.startsWith('@cotal-ai/') ? version : '*']));
    meta.bundledDependencies = [...closure.keys()].sort();
    delete meta.bundleDependencies;
  }
  if (!isRoot && nested.length) {
    meta.bundledDependencies = nested;
    delete meta.bundleDependencies;
  }
  writeJson(join(dst, 'package.json'), meta);
}
const artifacts = [];
for (const version of versions) {
  const build = join(out, `hoisted-fix2-${version}`);
  await copyPackage(deployed, build, version, true);
  mkdirSync(join(build, 'node_modules'));
  // Hoist one default per name, then materialize only conflicting edges under
  // their consumer. The inherited map models Node's nearest node_modules lookup.
  // Reusing an ancestor's identical copy also terminates dependency cycles.
  async function materialize(src, dst, inherited) {
    const visible = new Map(inherited);
    const nested = [];
    for (const [name, dependency] of graph.get(src)) {
      if (visible.get(name) !== dependency) {
        nested.push(name);
        visible.set(name, dependency);
      }
    }
    await copyPackage(src, dst, version, false, nested);
    for (const name of nested) {
      const child = join(dst, 'node_modules', name);
      mkdirSync(dirname(child), { recursive: true });
      await materialize(visible.get(name), child, visible);
    }
  }
  for (const [name, src] of closure) {
    const dst = join(build, 'node_modules', name);
    mkdirSync(dirname(dst), { recursive: true });
    await materialize(src, dst, closure);
  }
  run(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '-p', join(repo, 'bin/tsconfig.json'), '--outDir', join(build, 'dist')]);
  if (version === '0.151.3' && process.env.COTAL_SMOKE_INCOMPATIBLE_WORKER === '1') {
    const protocol = join(build, 'dist/daemon/worker-protocol.js');
    const source = readFileSync(protocol, 'utf8');
    const changed = source.replace(/DAEMON_WORKER_PROTOCOLS = \[[\d, ]+\]/, 'DAEMON_WORKER_PROTOCOLS = [99]');
    if (source === changed) throw new Error('The incompatible worker fixture could not set protocol 99');
    writeFileSync(protocol, changed);
  }
  if (version === versions[0] && process.env.COTAL_SMOKE_LEGACY_OWNER_PROTOCOLS === '1') {
    const protocol = join(build, 'dist/daemon/worker-protocol.js');
    const source = readFileSync(protocol, 'utf8');
    const advertised = /DAEMON_OWNER_PROTOCOLS = \[[\d, ]+\]/;
    if (!advertised.test(source)) throw new Error('The legacy owner fixture could not locate its protocol list');
    writeFileSync(protocol, source.replace(advertised, 'DAEMON_OWNER_PROTOCOLS = [1, 2]'));
    const owner = join(build, 'dist/daemon/worker-owner.js');
    const ownerSource = readFileSync(owner, 'utf8');
    const negotiation = 'const version = negotiateDaemonWorkerProtocol(DAEMON_OWNER_PROTOCOLS, workerProtocolVersions(message.protocols));';
    const welcome = 'send({ kind: "welcome", version, services: options.services.snapshot?.() ?? [] });';
    const dispatch = 'return async (peer, method, args) => {';
    if (![negotiation, welcome, dispatch].every(line => ownerSource.includes(line))) throw new Error('The legacy owner fixture could not locate its worker dispatch');
    const capture = (name, value) => `appendFileSync(fixtureJoin(process.env.COTAL_HOME, ${JSON.stringify(name)}), JSON.stringify(${value}) + "\\n", { mode: 0o600 });`;
    const fsImport = 'import { appendFileSync } from "node:fs";\n';
    const captureImports = fsImport + 'import { join as fixtureJoin } from "node:path";\n';
    writeFileSync(owner, captureImports + ownerSource
      .replace(negotiation, `${negotiation}\n        ${capture('fixture-worker-offers.jsonl', '{ owner: DAEMON_OWNER_PROTOCOLS, worker: message.protocols }')}`)
      .replace(welcome, `${welcome}\n        ${capture('fixture-owner-selection.jsonl', 'version')}`)
      .replace(dispatch, `${dispatch}\n        ${capture('fixture-owner-methods.jsonl', 'method')}`));
    const worker = join(build, 'dist/daemon/worker-process.js');
    const workerSource = readFileSync(worker, 'utf8');
    const selection = 'chosen = negotiateDaemonWorkerProtocol(offered, DAEMON_WORKER_PROTOCOLS);';
    if (!workerSource.includes(selection)) throw new Error('The legacy owner fixture could not locate worker protocol selection');
    writeFileSync(worker, captureImports + workerSource.replace(selection,
      `${selection}\n        ${capture('fixture-worker-selection.jsonl', 'chosen')}`));
  }
  if (version === versions[0] && process.env.COTAL_SMOKE_HEARTBEAT_OUTCOMES === '1') {
    const heartbeat = join(build, 'dist/daemon/worker-heartbeat.js');
    const source = readFileSync(heartbeat, 'utf8');
    const dispatch = 'return async (input) => {';
    if (!source.includes(dispatch)) throw new Error('The heartbeat outcome fixture could not locate its owner call');
    writeFileSync(heartbeat, source.replace(dispatch, `${dispatch}
      const { existsSync } = await import('node:fs');
      if (existsSync(home + '/heartbeat-not-started')) return { kind: 'not-started' };`));
  }
  const broken = process.env.COTAL_TEST_UPGRADE_FIXTURE_BREAK;
  if (broken && version === versions[1]) {
    const serve = ['dist/daemon/command.js', 'async function serve(args) {'];
    const target = { daemon: [...serve, ''], owner: [...serve, 'if (!process.env.COTAL_DAEMON_WORKER_UNIT) '], manager: ['dist/daemon/manager-entry.js', 'async run(args) {', ''] }[broken];
    if (!target) throw new Error('COTAL_TEST_UPGRADE_FIXTURE_BREAK must be daemon, owner or manager');
    const file = join(build, target[0]);
    const source = readFileSync(file, 'utf8');
    if (source.split(target[1]).length !== 2) throw new Error(`The ${broken} break needs exactly one anchor in ${target[0]}`);
    writeFileSync(file, source.replace(target[1], `${target[1]} ${target[2]}throw new Error(${JSON.stringify(`fixture: this release cannot start its ${broken}`)});`));
  }
  const pack = ['pack', '--ignore-scripts', '--offline', '--pack-destination', out];
  if (windows) run(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...pack], build);
  else run('npm', pack, build);
  const tgz = join(out, `cotal-ai-${version}.tgz`);
  if (!stat(tgz)?.isFile()) throw new Error(`npm pack did not produce ${tgz}`);
  artifacts.push({ version, build, tgz });
  if (process.env.COTAL_TEST_UPGRADE_FIXTURE_SCOPE === 'true') {
    const scoped = join(out, `scoped-${version}`);
    mkdirSync(scoped);
    const sources = new Map(closure);
    for (const dir of readdirSync(join(build, 'seeded-connectors'))) {
      const source = join(build, 'seeded-connectors', dir);
      if (!stat(join(source, 'package.json'))) continue;
      const name = json(join(source, 'package.json')).name;
      if (workspace.has(name)) sources.set(name, workspace.get(name));
    }
    for (const [name, source] of sources) {
      if (!name.startsWith('@cotal-ai/')) continue;
      const target = join(scoped, name.slice('@cotal-ai/'.length));
      await copyPackage(source, target, version);
      run('npm', ['pack', '--ignore-scripts', '--offline', '--pack-destination', out], target);
    }
  }
}
console.log(JSON.stringify({ sameSource: true, privateFixtures: true, artifacts }, null, 2));
