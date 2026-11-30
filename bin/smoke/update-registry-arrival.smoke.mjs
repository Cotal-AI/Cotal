import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';
import { chmodSync, cpSync, existsSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { emitSentinel } from './sentinel.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^cotal_/i.test(name)));
let skippedCells = 0;
export function registryArrivalSkippedCount() {
  return skippedCells;
}
function skipCell(name, why) {
  skippedCells += 1;
  console.log(`  - skipped: ${name} (${why})`);
}

function interruptNpmCell(scenario) {
  const [, operation, signal] = /^global-config-interrupt-(closure|stage|remove)-(SIGINT|SIGTERM)$/.exec(scenario) ?? [];
  if (operation) return { operation, signal };
}

// Hold the real npm executable at startup so it cannot finish before the CLI is interrupted.
function holdNpmForInterrupt(root, env, { operation, signal }, token, expectProjection) {
  const lookup = spawnSync('sh', ['-c', 'command -v npm'], { env, encoding: 'utf8' });
  assert.equal(lookup.status, 0, lookup.stderr);
  const tools = join(root, 'interrupt-npm');
  mkdirSync(tools);
  const ready = join(tools, 'ready.json'), release = join(tools, 'release'), preload = join(tools, 'hold.mjs');
  writeFileSync(preload, `import { renameSync, writeFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
const ready = ${JSON.stringify(ready)}, release = ${JSON.stringify(release)};
writeFileSync(ready + '.tmp', JSON.stringify({ pid: process.pid, config: process.env.npm_config_globalconfig ?? null }));
renameSync(ready + '.tmp', ready);
for (const deadline = Date.now() + 20000; Date.now() < deadline; await setTimeout(25)) {
  if (await access(release).then(() => true, () => false)) process.exit(0);
}
process.exit(99);
`);
  writeFileSync(join(tools, 'npm'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const prefix = args[args.indexOf('--prefix') + 1];
const matches = { closure: args[0] === 'install' && /^cotal-closure-check-/.test(require('node:path').basename(prefix ?? '')),
  stage: args[0] === 'install' && args.includes('-g') && /^\\.installing-/.test(require('node:path').basename(prefix ?? '')),
  remove: args[0] === 'remove' };
if (matches[${JSON.stringify(operation)}]) process.env.NODE_OPTIONS = ((process.env.NODE_OPTIONS ?? '') + ' --import=' + ${JSON.stringify(pathToFileURL(preload).href)}).trim();
const result = spawnSync(${JSON.stringify(lookup.stdout.trim())}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  env.PATH = `${tools}${delimiter}${env.PATH}`;
  return async (child, output) => {
    const exited = once(child, 'exit');
    const closed = once(child, 'close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    try {
      for (const deadline = Date.now() + 15000; !existsSync(ready);) {
        assert(child.exitCode === null && child.signalCode === null && Date.now() < deadline, `npm did not reach ${operation}: ${output()}`);
        await new Promise(done => setTimeout(done, 20));
      }
      const { pid, config } = JSON.parse(readFileSync(ready, 'utf8'));
      process.kill(pid, 0);
      if (expectProjection) {
        assert(config && basename(config) === 'npmrc' && realpathSync(config).startsWith(`${realpathSync(root)}/`), 'npm must receive a private projection');
        assert.equal(statSync(config).mode & 0o777, 0o600);
        assert(readFileSync(config, 'utf8').includes(token), 'running npm received the fixture credential');
      } else assert.equal(config, null, 'unchanged main does not project global config');
      assert(child.kill(signal));
      const [code, observed] = await exited;
      assert.deepEqual([code, observed], [null, signal], output());
      if (expectProjection) assert(!existsSync(config), 'private npmrc was removed before CLI exit');
      assert(!output().includes(token), 'fixture token leaked in CLI output');
      return { code, signal: observed };
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      writeFileSync(release, 'done');
      await closed;
      clearTimeout(timer);
    }
  };
}

function watchGlobalNpmrc(root, env, failure, token) {
  const lookup = spawnSync('sh', ['-c', 'command -v npm'], { env, encoding: 'utf8' });
  assert.equal(lookup.status, 0);
  const tools = join(root, 'npm-tools');
  mkdirSync(tools);
  const events = join(root, 'npm-events');
  writeFileSync(join(tools, 'npm'), `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const token = ${JSON.stringify(token)};
const config = process.env.npm_config_globalconfig;
assert(!args.join('\\0').includes(token), 'token entered npm argv');
if (config) {
  const prefix = args[args.indexOf('--prefix') + 1];
  assert(path.relative(prefix, config).startsWith('cotal-npmrc-'), 'npmrc must stay inside the stage');
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  assert(fs.readFileSync(config, 'utf8').includes(token), 'npm receives fixture credential');
  assert(args.includes('--logs-max=0') && args.includes('--timing=false'), 'npm must not write debug or timing logs');
  fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify({ config, stage: args.includes('-g') }) + '\\n');
  if (${failure} && args.includes('-g')) {
    process.stdout.write('fixture stdout ' + token + '\\n');
    process.stderr.write('fixture stderr ' + token + '\\n');
    process.exit(42);
  }
}
const result = require('node:child_process').spawnSync(${JSON.stringify(lookup.stdout.trim())}, args, { stdio: 'inherit' });
if (config) {
  const index = args.indexOf('--cache');
  const cache = index === -1 ? process.env.npm_config_cache : args[index + 1];
  for (const name of fs.readdirSync(cache, { recursive: true })) {
    if (/(?:\\.log|timing\\.json)$/.test(name)) assert(!fs.readFileSync(path.join(cache, name)).includes(token), 'token entered an npm log');
  }
}
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  env.PATH = `${tools}${delimiter}${env.PATH}`;
  return () => {
    const calls = readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
    assert(calls.some(call => call.stage), 'observed staged install');
    assert(calls.some(call => !call.stage), 'observed dependency closure');
    for (const call of calls) assert(!existsSync(call.config), 'private npmrc was removed');
  };
}

function reconciliationScratch(parent, worker) {
  const hourOld = new Date(Date.now() - 61 * 60_000);
  const youngDay = new Date(Date.now() - 23 * 60 * 60_000);
  const dayOld = new Date(Date.now() - 25 * 60 * 60_000);
  const fixture = shape => {
    const stamp = ['compile-only', 'dead'].includes(shape) ? hourOld : shape === 'young-npm' ? youngDay : dayOld;
    const outer = mkdtempSync(join(parent, 'cotal-update-'));
    const cache = join(outer, 'node-compile-cache');
    const version = join(cache, 'v24');
    const compiled = join(version, 'compiled');
    mkdirSync(cache, { mode: 0o700 });
    mkdirSync(version, { mode: 0o700 });
    writeFileSync(compiled, 'cache', { mode: 0o600 });
    if (shape === 'link') {
      const link = join(outer, 'cotal-update-npm-linked');
      symlinkSync(cache, link);
      lutimesSync(link, stamp, stamp);
    } else if (shape !== 'compile-only' && shape !== 'fresh-deep') {
      const populated = ['dead-populated', 'live', 'young-npm', 'fresh-npm', 'foreign-npm', 'shared-npm', 'extra-entry', 'linked-npm', 'two-workers', 'worker-only'].includes(shape);
      const recorded = populated || ['dead', 'pending', 'fresh-recorded'].includes(shape);
      const npm = mkdtempSync(join(outer, recorded ? 'cotal-update-reconcile-' : 'cotal-update-npm-'));
      chmodSync(npm, 0o700);
      if (recorded && shape !== 'worker-only') {
        writeFileSync(join(npm, '.owner'), '2147483647\nexpired\n', { mode: 0o600 });
        if (shape !== 'pending') writeFileSync(join(npm, `.worker-${shape === 'live' ? worker : 2147483647}`), '', { mode: 0o600 });
        if (shape === 'two-workers') writeFileSync(join(npm, '.worker-2147483646'), '', { mode: 0o600 });
      }
      if (shape === 'worker-only') writeFileSync(join(npm, '.worker-2147483647'), '', { mode: 0o600 });
      if (populated) {
        const cacache = join(npm, '_cacache');
        if (shape === 'linked-npm') {
          symlinkSync(cache, cacache);
          lutimesSync(cacache, stamp, stamp);
        } else {
          const content = join(cacache, 'content-v2');
          const entry = join(content, 'blob');
          mkdirSync(cacache, { mode: 0o755 });
          mkdirSync(content, { mode: 0o755 });
          writeFileSync(entry, 'cached data', { mode: 0o644 });
          if (shape === 'shared-npm') chmodSync(entry, 0o660);
          if (shape === 'foreign-npm') {
            writeFileSync(join(cacache, 'keep'), 'other content', { mode: 0o644 });
            utimesSync(join(cacache, 'keep'), stamp, stamp);
          }
          utimesSync(entry, shape === 'fresh-npm' ? youngDay : stamp, shape === 'fresh-npm' ? youngDay : stamp);
          for (const path of [content, cacache]) utimesSync(path, stamp, stamp);
        }
      }
      if (shape === 'nonempty' || shape === 'extra-entry') writeFileSync(join(npm, '.keep'), 'other content', { mode: 0o600 });
      if (shape === 'shared') chmodSync(npm, 0o750);
      if (shape === 'mixed') {
        writeFileSync(join(outer, 'keep'), 'other content', { mode: 0o600 });
        utimesSync(join(outer, 'keep'), stamp, stamp);
      }
      for (const file of readdirSync(npm)) if (file !== '_cacache') utimesSync(join(npm, file), stamp, stamp);
      if (shape !== 'recent') utimesSync(npm, stamp, stamp);
    }
    for (const path of [compiled, version, cache, outer]) utimesSync(path, stamp, stamp);
    if (shape === 'fresh-deep' || shape === 'fresh-recorded') writeFileSync(compiled, 'recent in-place rewrite', { mode: 0o600 });
    return outer;
  };
  const expired = ['compile-only', ...(worker ? ['dead', 'dead-populated'] : [])].map(fixture);
  const retained = ['empty', 'fresh-deep', ...(process.getuid ? ['nonempty', 'shared', 'link', 'mixed', 'recent'] : []),
    ...(worker ? ['pending', 'fresh-recorded', 'young-npm', 'fresh-npm', 'foreign-npm', ...(process.getuid ? ['shared-npm'] : []), 'extra-entry', 'linked-npm', 'two-workers', 'worker-only'] : [])]
    .map(fixture).map(path => [path, readdirSync(path, { recursive: true }).sort()]);
  return { expired, retained, live: worker && fixture('live') };
}

function lifecycleRuntime(root, payload) {
  const tools = join(root, 'lifecycle tools');
  mkdirSync(tools);
  const npm = spawnSync('/bin/sh', ['-c', 'command -v npm'], { env: childEnv, encoding: 'utf8' });
  assert.equal(npm.status, 0, npm.stderr);
  symlinkSync(realpathSync(npm.stdout.trim()), join(tools, 'npm'));
  const node = join(tools, `node-${process.versions.node}`);
  cpSync(realpathSync(process.execPath), node);
  const scripts = join(payload, 'scripts');
  mkdirSync(scripts);
  cpSync(join(repo, 'bin/scripts/pin-npm-node.cjs'), join(scripts, 'pin-npm-node.cjs'));
  const { engines, scripts: { postinstall } } = JSON.parse(readFileSync(join(repo, 'bin/package.json'), 'utf8'));
  symlinkSync('/bin/sh', join(tools, 'sh'));
  assert.notEqual(spawnSync('/bin/sh', ['-c', 'command -v node'], { env: { PATH: tools } }).status, 0);
  return { node, path: tools, manifest: { engines, scripts: { postinstall }, hasInstallScript: true } };
}

async function assertLifecycleExtension(run, { node }, entry, root) {
  const source = join(root, 'lifecycle-extension');
  mkdirSync(source);
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'lifecycle-extension', version: '1.0.0',
    main: 'index.mjs', peerDependencies: { '@cotal-ai/core': '*' }, scripts: { postinstall: 'node install.cjs' } }));
  writeFileSync(join(source, 'index.mjs'), `import { registry } from '@cotal-ai/core';\nregistry.register({ kind: 'command', name: 'lifecycle-test', group: 'Extensions', summary: 'Lifecycle fixture', flags: [], run: async () => {} });\n`);
  writeFileSync(join(source, 'install.cjs'), `require('node:fs').writeFileSync('node-path', process.execPath);\n`);
  const result = await run(node, [entry, 'ext', 'add', source], 60000);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /lifecycle-test/);
  assert.equal(readFileSync(join(root, 'config/cotal/extensions/node_modules/lifecycle-extension/node-path'), 'utf8'), node);
}

async function assertRefusedGenerationCleanup(run, prefix, entry) {
  const store = join(prefix, 'lib/.cotal-generations');
  const generations = () => readdirSync(store, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name).sort();
  mkdirSync(join(store, 'unrelated'), { recursive: true, mode: 0o700 });
  const before = generations();
  const result = await run(process.execPath, [entry, 'update', '--self'], 60000);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /target pre-install checks refused: fixture refused after retention; no installed packages were replaced/);
  assert.deepEqual(generations(), before, 'a refused update leaves the same generation directories');
  return result;
}

async function retryInterruptedClosure(run, entry, scratch, interrupt) {
  const outer = mkdtempSync(join(scratch, 'cotal-update-'));
  const unrecorded = mkdtempSync(join(outer, 'cotal-closure-check-'));
  const foreign = mkdtempSync(join(outer, 'cotal-closure-check-'));
  const update = () => run(process.execPath, [entry, 'update', '--self'], 60000);
  const first = update();
  const { updater, worker, released, exit } = await interrupt();
  const updaterScratch = readdirSync(scratch).find(name => name.startsWith('cotal-update-') && join(scratch, name) !== outer);
  assert(updaterScratch, 'the running updater made scratch');
  const directory = join(scratch, updaterScratch);
  const name = readdirSync(directory).find(name => name.startsWith('cotal-closure-check-'));
  assert(name, 'found the real npm dependency-check project');
  const project = join(directory, name);
  assert(existsSync(join(project, `.worker-${worker}`)), 'npm has recorded custody before writing to the project');
  const owner = readFileSync(join(project, '.owner'), 'utf8');
  assert.match(owner, new RegExp(`^${updater.pid}\\n[0-9]+\\n[a-f0-9]{64}\\n$`));
  writeFileSync(join(foreign, '.owner'), owner.replace(/[a-f0-9]{64}\n$/, '0'.repeat(64) + '\n'), { mode: 0o600 });
  writeFileSync(join(foreign, `.worker-${worker}`), '', { mode: 0o600 });
  mkdirSync(join(directory, 'node-compile-cache'), { recursive: true });
  updater.kill('SIGKILL');
  assert.equal(await exit, 'SIGKILL');
  const whileActive = await update();
  assert.equal(whileActive.code, 0, whileActive.output);
  assert.match(whileActive.output, /installed globally and reconciled/);
  assert(existsSync(project), 'retry leaves the surviving npm worker project alone');
  await released();
  assert.equal((await first).signal, 'SIGKILL');
  const retry = await update();
  assert.equal(retry.code, 0, retry.output);
  assert(!existsSync(project), 'retry collects the interrupted project once its worker exits');
  assert(!existsSync(directory), 'retry collects the abandoned update scratch');
  assert(existsSync(unrecorded), 'retry leaves projects without custody records alone');
  assert(existsSync(foreign), 'retry leaves projects owned by a different installation alone');
  return { code: retry.code, output: retry.output };
}

function shPreservesNonIdentifiers() {
  const probe = spawnSync(
    '/bin/sh',
    ['-c', 'exec "$@"', 'cotal-gate-probe', process.execPath, '-e', 'process.stdout.write(process.env["cotal_gate_probe:1"] === "1" ? "1" : "0")'],
    { env: { 'cotal_gate_probe:1': '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, killSignal: 'SIGKILL' },
  );
  assert.equal(probe.status, 0, probe.error?.message ?? 'could not probe /bin/sh');
  assert.match(probe.stdout, /^[01]$/);
  return probe.stdout === '1';
}

function recordedWorkers(scratch, owner) {
  const workers = new Set();
  const scan = dir => {
    try {
      if (readFileSync(join(dir, '.owner'), 'utf8').split('\n')[0] !== String(owner)) return;
      for (const name of readdirSync(dir)) {
        const match = /^\.worker-([1-9]\d*)$/.exec(name);
        const pid = Number(match?.[1]);
        if (Number.isSafeInteger(pid) && pid > 1) workers.add(pid);
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  for (const name of readdirSync(scratch)) {
    if (!/^cotal-update-[a-zA-Z0-9]{6}$/.test(name)) continue;
    const dir = join(scratch, name);
    for (const item of readdirSync(dir)) {
      if (/^cotal-(?:closure|release)-check-[a-zA-Z0-9]{6}$/.test(item)) scan(join(dir, item));
    }
  }
  return workers;
}

async function stopClosureAttempt(child, scratch) {
  if (!child?.pid) return;
  // The updater has its own group. Stop it before reading the last permit records
  // so it cannot publish and release another detached worker during cleanup.
  await stopGroupAndWaitGone(child.pid, child);
  await Promise.all([...recordedWorkers(scratch, child.pid)].map(pid => stopGroupAndWaitGone(pid)));
}

async function retryForwardedClosureInterrupt(run, entry, scratch, waitHeld, abortHeld) {
  const twoStageGate = !shPreservesNonIdentifiers();
  if (!twoStageGate) skipCell('closure-interrupted two-stage gate', '/bin/sh preserves non-identifier environment variables on this host');
  const stops = new WeakMap();
  const stop = child => {
    if (!stops.has(child)) stops.set(child, stopClosureAttempt(child, scratch));
    return stops.get(child);
  };
  const update = () => run(process.execPath, [entry, 'update', '--self'], 60000, { detached: true, stop });
  const seenScratch = new Set();
  const projects = [];
  let inFlight;
  try {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const first = update();
      inFlight = first;
      const { updater, releaseHeld } = await waitHeld();
      const updaterScratch = readdirSync(scratch).find(name => name.startsWith('cotal-update-') && !seenScratch.has(name));
      assert(updaterScratch, `the running updater made scratch before ${signal}`);
      seenScratch.add(updaterScratch);
      const directory = join(scratch, updaterScratch);
      const name = readdirSync(directory).find(entryName => entryName.startsWith('cotal-closure-check-'));
      assert(name, `found the real npm dependency-check project before ${signal}`);
      const project = join(directory, name);
      const children = readFileSync(`/proc/${updater.pid}/task/${updater.pid}/children`, 'utf8').trim();
      assert.match(children, /^[1-9]\d*$/);
      const worker = Number(children);
      assert(existsSync(join(project, `.worker-${worker}`)), 'npm has recorded custody before writing to the project');
      if (twoStageGate) {
        const args = readFileSync(`/proc/${worker}/cmdline`, 'utf8').split('\0');
        assert(args.some(arg => /^update-posix-gate\.m[jt]s$/.test(basename(arg))) && args.includes(project),
          'the recorded dependency worker runs the second-stage POSIX gate for this project');
      }
      mkdirSync(join(directory, 'node-compile-cache'), { recursive: true });
      updater.kill(signal);
      const stopped = await first;
      releaseHeld();
      assert.equal(stopped.signal, signal, stopped.output);
      const survivors = readdirSync('/proc').filter(pid => {
        if (!/^\d+$/.test(pid)) return false;
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ', 3);
          return fields[0] !== 'Z' && fields[0] !== 'X' && Number(fields[2]) === worker;
        } catch { return false; }
      });
      assert.deepEqual(survivors, [], `no process in dependency-check npm group ${worker} survives ${signal}`);
      for (let deadline = Date.now() + 1000; Date.now() < deadline; ) {
        try { process.kill(-worker, 0); }
        catch (error) { if (error.code === 'ESRCH') break; throw error; }
        await new Promise(done => setTimeout(done, 10));
      }
      assert.throws(() => process.kill(-worker, 0), { code: 'ESRCH' });
      assert(existsSync(project), `the interrupted project remains until the next update (${signal})`);
      projects.push({ directory, project });
      inFlight = undefined;
    }
    const retry = update();
    inFlight = retry;
    const finished = await retry;
    assert.equal(finished.code, 0, finished.output);
    assert.match(finished.output, /installed globally and reconciled/);
    for (const { directory, project } of projects) {
      assert(!existsSync(project), `retry removes the interrupted project: ${project}`);
      assert(!existsSync(directory), `retry removes the interrupted update scratch: ${directory}`);
    }
    inFlight = undefined;
    return { code: finished.code, output: finished.output };
  } finally {
    const child = abortHeld();
    if (inFlight) {
      try { await stop(child); }
      finally { await inFlight.catch(() => {}); }
    }
  }
}

async function assertClosureGateEnv(run, entry, root, env, packageRoot, target, setClosureDep) {
  const redirector = existsSync('/bin/dash')
    ? buildLinuxShRedirector(root)
    : { exe: undefined, why: '/bin/dash is not installed on this host' };
  if (!redirector.exe) return { skipped: redirector.why, code: null, elapsedMs: 0, selected: '', missing: 0, output: '' };
  const scratch = join(root, 'tmp');
  const pidLog = join(root, 'closure-sh-pids.log');
  const depDir = join(root, 'closure-dep/package');
  mkdirSync(depDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(depDir, 'package.json'), JSON.stringify({ name: '@closure-dep/pkg', version: '1.0.0' }));
  const depArchive = join(root, 'closure-dep.tgz');
  assert.equal(spawnSync('tar', ['-czf', depArchive, '-C', join(root, 'closure-dep'), 'package'], { env: childEnv }).status, 0);
  const depBytes = readFileSync(depArchive);
  const depToken = "-closure'\"tokSecret94";
  const depPaths = [];
  let depDenied = 0, depOrigin, observedClosure;
  const depServer = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${depToken}`) {
      depDenied++;
      return res.writeHead(401).end('unauthorized');
    }
    const reqPath = decodeURIComponent(req.url?.split('?')[0] ?? '');
    depPaths.push(reqPath);
    if (reqPath === '/@closure-dep/pkg' && !observedClosure) {
      for (const outerName of existsSync(scratch) ? readdirSync(scratch) : []) {
        if (!outerName.startsWith('cotal-update-')) continue;
        const outer = join(scratch, outerName);
        const projectName = readdirSync(outer).find(name => name.startsWith('cotal-closure-check-'));
        if (!projectName) continue;
        const project = join(outer, projectName);
        const workers = readdirSync(project).filter(name => /^\.worker-[1-9]\d*$/.test(name));
        const workerPid = workers.length === 1 ? Number(workers[0].slice('.worker-'.length)) : 0;
        let workerLive = false;
        if (workerPid > 1) {
          try { process.kill(-workerPid, 0); workerLive = true; } catch {}
        }
        observedClosure = {
          hasOwner: existsSync(join(project, '.owner')),
          workers,
          workerPid,
          workerLive,
          hasPinnedGate: readdirSync(outer).some(name => /^update-posix-gate\.m[jt]s$/.test(name)),
        };
        break;
      }
    }
    if (reqPath === '/@closure-dep/pkg/-/1.0.0.tgz') return res.end(depBytes);
    if (reqPath !== '/@closure-dep/pkg') return res.writeHead(404).end('not found');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      name: '@closure-dep/pkg',
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: '@closure-dep/pkg',
          version: '1.0.0',
          dist: {
            tarball: `${depOrigin}/@closure-dep/pkg/-/1.0.0.tgz`,
            integrity: `sha512-${createHash('sha512').update(depBytes).digest('base64')}`,
          },
        },
      },
    }));
  });
  await new Promise(done => depServer.listen(0, '127.0.0.1', done));
  try {
    const depPort = depServer.address().port;
    depOrigin = `http://127.0.0.1:${depPort}`;
    setClosureDep({ '@closure-dep/pkg': '1.0.0' });
    const userrc = join(root, 'closure-user.npmrc'), globalrc = join(root, 'closure-global.npmrc');
    writeFileSync(userrc, '');
    writeFileSync(globalrc, '');
    env.npm_config_userconfig = userrc;
    env.npm_config_globalconfig = globalrc;
    env['npm_config_@closure-dep:registry'] = `${depOrigin}/`;
    env[`npm_config_//127.0.0.1:${depPort}/:_authToken`] = depToken;
    env.SMOKE_SH_PID_LOG = pidLog;
    const started = Date.now();
    const update = await run(redirector.exe, ['/bin/dash', '', process.execPath, entry, 'update', '--self'], 60000,
      { stop: child => child.kill('SIGKILL') });
    const elapsedMs = Date.now() - started;
    assert.equal(update.code, 0, update.output);
    assert.match(update.output, /installed globally and reconciled/);
    assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, target);
    assert.equal(depDenied, 0, `gated dependency check passed auth token unchanged: ${update.output}`);
    assert(depPaths.includes('/@closure-dep/pkg'), `gated dependency check used @closure-dep:registry: ${JSON.stringify(depPaths)}`);
    assert(depPaths.includes('/@closure-dep/pkg/-/1.0.0.tgz'), `gated dependency check fetched third-party dependency archive: ${JSON.stringify(depPaths)}`);
    assert(observedClosure, 'gated dependency check ran while requesting third-party metadata');
    assert(observedClosure.hasOwner, 'dependency-check project recorded .owner');
    assert.equal(observedClosure.workers.length, 1, `dependency-check project recorded one worker: ${JSON.stringify(observedClosure.workers)}`);
    assert(observedClosure.workerLive, `dependency-check worker group ${observedClosure.workerPid} was live during metadata fetch`);
    assert(observedClosure.hasPinnedGate, 'two-stage POSIX gate helper was pinned in update scratch during dependency check');
    const pidLines = existsSync(pidLog) ? readFileSync(pidLog, 'utf8').trim().split('\n').filter(Boolean) : [];
    assert(pidLines.includes(`${observedClosure.workerPid} /bin/dash`), `dependency-check worker ${observedClosure.workerPid} executed under /bin/dash: ${JSON.stringify(pidLines)}`);
    assert.deepEqual(readdirSync(scratch).filter(name => name.startsWith('cotal-')), [], 'update scratch and gate helper were cleaned up');
    return { code: update.code, elapsedMs, selected: target, missing: 0, output: update.output };
  } finally {
    depServer.closeAllConnections();
    await new Promise(done => depServer.close(done));
  }
}

/** Runs real npm and the built public entry against a loopback registry. */
export async function registryArrivalCell({ scenario, entry = join(repo, 'bin/dist/cotal.js'), parent = tmpdir(), expectProjection = true }) {
  if (scenario === 'corepack-node-fallback') return corepackNodeFallbackCell(entry, parent);
  if (scenario === 'pty-real-child-hangup') return ptyRealChildHangupCell(entry, parent);
  if (scenario === 'gate-env' || scenario === 'gate-env-dash' || scenario === 'gate-env-bash')
    return gateEnvCell(entry, parent, scenario);
  const versionNamedNode = scenario === 'version-named-node';
  const plain = scenario === 'arrives';
  const ptyPhase = scenario === 'pty-install-hangup' ? 'install' : scenario === 'pty-reconcile-hangup' ? 'reconcile' : undefined;
  const orphanSignal = scenario === 'reconcile-orphan' ? 'SIGHUP' : scenario === 'reconcile-orphan-sigkill' ? 'SIGKILL' : undefined;
  const reconcileOrphan = orphanSignal !== undefined;
  const reconcileInterrupted = reconcileOrphan || scenario === 'reconcile-killed';
  const stagingFetchTimeout = scenario === 'staging-fetch-timeout';
  const stagingNetwork = stagingFetchTimeout || ['staging-partial', 'staging-no-accept', 'staging-trickle', 'staging-auto'].includes(scenario);
  const stagingTimeout = scenario === 'staging-timeout';
  const noAccept = ['staging-no-accept', 'staging-auto'].includes(scenario);
  const stagingRefused = scenario === 'staging-refused';
  const secretFailure = scenario === 'global-config-secret-failure';
  const interrupt = interruptNpmCell(scenario);
  const globalConfig = scenario === 'global-config' || secretFailure || Boolean(interrupt);
  const fixtureToken = globalConfig ? randomBytes(20).toString('hex') : '';
  const configAccess = scenario === 'config-access-upgrade' || scenario === 'config-access-auto';
  const repairSelection = scenario === 'selection-upgrade' || scenario === 'selection-rollback';
  const extensionMissing = scenario === 'extension-arrives' || scenario === 'extension-unavailable';
  assert(ptyPhase || versionNamedNode || repairSelection || configAccess || stagingNetwork || stagingTimeout || stagingRefused || extensionMissing || reconcileInterrupted || globalConfig || ['arrives', 'unavailable', 'integrity', 'reset', 'cache', 'archive-interrupted', 'closure-orphan', 'closure-interrupted', 'closure-gate-env', 'closure-killed', 'closure-nospace', 'orphan', 'pending', 'closed-scope', 'min-release-age', 'before', 'offline-metadata', 'offline-archive', 'offline-closure', 'offline-staging', 'staging-killed', 'concurrent', 'extension-peers', 'corepack'].includes(scenario));
  const dateFiltered = scenario === 'min-release-age' || scenario === 'before';
  const closureOrphan = scenario === 'closure-orphan';
  const closureInterrupted = scenario === 'closure-interrupted';
  const closureGateEnv = scenario === 'closure-gate-env';
  const closureKilled = scenario === 'closure-killed';
  const closureNoSpace = scenario === 'closure-nospace';
  const offline = scenario.startsWith('offline-');
  const temporary = mkdtempSync(join(parent, 'registry-arrival-'));
  const root = versionNamedNode ? realpathSync(temporary) : temporary;
  const previous = JSON.parse(readFileSync(join(repo, 'bin/package.json'), 'utf8')).version;
  const target = '99.0.0', archives = new Map(), requests = [];
  const extension = extensionMissing ? '@cotal-ai/connector-hermes' : '@cotal-ai/cache-fixture';
  const extensionPeers = scenario === 'extension-peers' || extensionMissing || globalConfig;
  const newer = '100.0.0';
  const hostPeers = ['@cotal-ai/core', '@cotal-ai/workspace'];
  const peerArchives = new Map();
  const cliDependencies = version => extensionPeers && version === target
    ? { dependencies: Object.fromEntries(hostPeers.map(peer => [peer, target])) } : {};
  const prefix = join(root, globalConfig ? 'prefix with spaces' : 'prefix'), home = join(root, 'home');
  const marker = join(prefix, 'lib/node_modules/.cotal-update-child');
  const ready = join(root, 'reconcile.pid');
  const releaseReconcile = join(root, 'reconcile-release');
  function readMarker() {
    try { return JSON.parse(readFileSync(marker, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const name of ['home', 'cotal', 'config', 'tmp', 'runtime', '.cotal', 'payload/package/dist']) mkdirSync(join(root, name), { recursive: true, mode: 0o700 });
  mkdirSync(prefix, { mode: 0o700 });
  const lifecycle = versionNamedNode ? lifecycleRuntime(root, join(root, 'payload/package')) : undefined;
  const staged = scenario === 'staging-killed' || scenario === 'pty-install-hangup' || stagingNetwork || stagingTimeout || stagingRefused || repairSelection || configAccess;
  const preinstall = { v: 1, entry: 'dist/preinstall.js' };
  if (closureNoSpace) writeFileSync(join(root, 'payload/package/dist/data'), Buffer.alloc(4 * 1024 * 1024));
  if (stagingNetwork) writeFileSync(join(root, 'payload/package/dist/data'), randomBytes(1024 * 1024));
  for (const version of [previous, target]) {
    writeFileSync(join(root, 'payload/package/package.json'), JSON.stringify({ name: 'cotal-ai', version, bin: { cotal: 'dist/cotal.js' }, ...(staged || globalConfig ? { cotalPreinstall: preinstall } : {}), ...cliDependencies(version), ...lifecycle?.manifest }));
    const contention = scenario === 'concurrent'
      ? `if (process.argv.includes('update')) { const deadline = Date.now() + 30000; while (!existsSync(${JSON.stringify(join(root, 'waiter-observed'))})) { if (Date.now() >= deadline) throw new Error('competing updater did not reach the reservation'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } }\n`
      : '';
    const fillCache = reconcileOrphan || ptyPhase ? `execFileSync('npm', ['cache', 'add', ${JSON.stringify(join(root, `${target}.tgz`))}], { stdio: 'inherit', timeout: 20000 });` : '';
    const hold = (reconcileInterrupted || ptyPhase) && version === target ? `if (process.argv[2] === 'update' && !existsSync(${JSON.stringify(ready)})) { ${fillCache} writeFileSync(${JSON.stringify(ready)}, String(process.pid)); ${reconcileOrphan || ptyPhase ? `const deadline = Date.now() + 60000; const timer = setInterval(() => { if (existsSync(${JSON.stringify(releaseReconcile)}) || Date.now() >= deadline) clearInterval(timer); }, 20);` : 'setTimeout(() => process.exit(99), 60000);'} }\n` : '';
    const stdoutGuard = ptyPhase && version === target
      ? `import { ownStdoutErrors, stdoutError } from ${JSON.stringify(pathToFileURL(join(repo, 'implementations/cli/dist/lib/stdout-owner.js')).href)};\nprocess.stdout.on("error", stdoutError);\nconst releaseStdout = process.argv[2] === "update" ? ownStdoutErrors(() => {}) : undefined;\n`
      : '';
    const releaseStdoutTail = ptyPhase && version === target ? `releaseStdout?.();\n` : '';
    const plainProbe = plain && version === target ? 'console.log("fixture reconciliation output:", true);\n' : '';
    writeFileSync(join(root, 'payload/package/dist/cotal.js'), `#!/usr/bin/env node\nimport { execFileSync } from "node:child_process";\nimport { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join } from "node:path";\n${stdoutGuard}${contention}${hold}const scratch = mkdtempSync(join(tmpdir(), "reconcile-child-"));\nrmSync(scratch, { recursive: true });\nconsole.log("fixture reconciled with writable temporary directory");\n${plainProbe}${releaseStdoutTail}`, { mode: 0o755 });
    if (staged || globalConfig) {
      const fail = scenario === 'selection-rollback' && version === target
        ? `if (process.argv.includes('update')) { console.error('fixture reconciliation failed'); process.exit(7); }\n` : '';
      const stagedEntry = ptyPhase && version === target
        ? `#!/usr/bin/env node\nimport { execFileSync } from "node:child_process";\nimport { existsSync, writeFileSync } from "node:fs";\n${stdoutGuard}${hold}console.log('cotal-ai ${version}');\n${releaseStdoutTail}`
        : `#!/usr/bin/env node\n${fail}console.log('cotal-ai ${version}');\n`;
      writeFileSync(join(root, 'payload/package/dist/cotal.js'), stagedEntry, { mode: 0o755 });
      writeFileSync(join(root, 'payload/package/dist/cotal-program.js'), stagedEntry.replace(/^#!\/usr\/bin\/env node\n/, ''));
      writeFileSync(join(root, 'payload/package/dist/preinstall.js'), stagingRefused && version === target
        ? `const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { resolve } = require('node:path');
assert.match(__filename, /\\/\\.cotal-generations\\/[a-f0-9]{32}\\/cotal-ai\\/dist\\/preinstall\\.js$/);
assert.ok(existsSync(resolve(__dirname, '../../inventory.json')), 'retained generation inventory exists before refusal');
console.error('fixture refused after retention'); process.exitCode = 1;\n`
        : `const { nonce, installedEntry } = JSON.parse(process.argv[2]); console.log('COTAL_PREINSTALL_RESULT ' + JSON.stringify({ v: 1, nonce, installedEntry, hostedSpaces: [], occupied: 0, admission: { disposition: 'restart-empty', occupied: 0, hostedSpaces: [] } }));\n`);
    }
    const packed = spawnSync('tar', ['-czf', join(root, `${version}.tgz`), '-C', join(root, 'payload'), 'package'], { env: childEnv });
    assert.equal(packed.status, 0);
    archives.set(version, readFileSync(join(root, `${version}.tgz`)));
  }
  if (extensionPeers) {
    mkdirSync(join(root, 'peer-payload/package'), { recursive: true });
    for (const name of [extension, ...hostPeers]) {
      const manifest = { name, version: target, ...(name === extension
        ? { peerDependencies: Object.fromEntries(hostPeers.map(peer => [peer, '*'])) } : {}) };
      writeFileSync(join(root, 'peer-payload/package/package.json'), JSON.stringify(manifest));
      const archive = join(root, `${name.split('/')[1]}.tgz`);
      assert.equal(spawnSync('tar', ['-czf', archive, '-C', join(root, 'peer-payload'), 'package'], { env: childEnv }).status, 0);
      peerArchives.set(name, { manifest, bytes: readFileSync(archive) });
    }
  }
  const hermesManifest = { name: extension, version: previous };
  let hermesArchive;
  if (extensionMissing) {
    writeFileSync(join(root, 'peer-payload/package/package.json'), JSON.stringify(hermesManifest));
    const archive = join(root, 'hermes-previous.tgz');
    assert.equal(spawnSync('tar', ['-czf', archive, '-C', join(root, 'peer-payload'), 'package'], { env: childEnv }).status, 0);
    hermesArchive = readFileSync(archive);
  }
  const env = lifecycle ? { PATH: childEnv.PATH } : Object.fromEntries(Object.entries(childEnv).filter(([name]) =>
    !/^npm_config_(?:before|offline)$/i.test(name) && !(stagingFetchTimeout && /^npm_config_(?:prefix|registry)$/i.test(name))));
  Object.assign(env, { HOME: home, COTAL_HOME: join(root, 'cotal'), XDG_CONFIG_HOME: join(root, 'config'), TMPDIR: join(root, 'tmp'), XDG_RUNTIME_DIR: join(root, 'runtime'), npm_config_prefix: prefix, npm_config_cache: join(root, 'cache'), npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false', COTAL_SKIP_CONNECTOR_SEED: '1', COTAL_TELEMETRY: 'off', DO_NOT_TRACK: '1' });
  let origin, armed = false, disconnected = false, missing = 0, heldArchive, closureSignal, holdClosure = closureOrphan || closureInterrupted, holdStaging = scenario === 'staging-killed' || ptyPhase === 'install';
  let heldClosure, pausedClosure, closureDepSpec;
  let hermesAvailable = false, installedAtWait, originalInstallation;
  const installedFiles = [join(prefix, 'lib/node_modules/cotal-ai/dist/cotal.js'),
    join(root, 'config/cotal/extensions/extensions.json'),
    join(root, 'config/cotal/extensions/node_modules', extension, 'package.json')];
  const readInstallation = () => installedFiles.map(path => readFileSync(path, 'utf8'));
  let blackhole, blockedPort, networkChild, networkStarted, trickle, cacheWorker, reconcileWorkerPid;
  let stagingDenied = false;
  let allowStaging = false;
  let invalidStagingMetadata = true;
  const backlog = [];
  const server = createServer((request, response) => {
    requests.push({ at: Date.now(), path: request.url, ...(globalConfig && readMarker()?.operation === 'global install' ? { staging: true } : {}) });
    if (globalConfig && request.headers.authorization !== `Bearer ${fixtureToken}`) return response.writeHead(401).end();
    if (disconnected || armed && scenario === 'offline-archive' && request.url?.endsWith(`/${target}.tgz`)) {
      disconnected = true;
      return request.socket.destroy();
    }
    const path = decodeURIComponent(request.url?.split('?')[0] ?? '');
    if (armed && stagingNetwork) {
      const record = readMarker();
      if (record?.phase === 'live' && record.operation === 'global install') {
        if (stagingFetchTimeout && path === '/cotal-ai') {
          if (invalidStagingMetadata) return response.writeHead(200, { 'content-type': 'application/json' }).end('{');
          networkChild ??= record.pid;
          networkStarted ??= Date.now();
          return;
        }
        if (path === (noAccept ? '/cotal-ai' : `/${target}.tgz`)) {
          networkChild ??= record.pid;
          networkStarted ??= Date.now();
        }
        if (!noAccept && path === `/${target}.tgz`) {
          const bytes = archives.get(target);
          response.writeHead(200, { 'content-length': bytes.length }).write(bytes.subarray(0, 4096));
          if (scenario === 'staging-trickle') {
            let offset = 4096;
            trickle = setInterval(() => {
              const next = offset + 140_000;
              response.write(bytes.subarray(offset, next));
              offset = next;
              if (offset >= bytes.length) response.end();
            }, 8000);
            response.once('close', () => clearInterval(trickle));
          }
          return;
        }
      }
    }
    if (extensionPeers) {
      const [name, archiveVersion] = path.slice(1).split('/-/');
      const archive = peerArchives.get(name);
      if (archive) {
        if (hermesArchive && name === extension) {
          if (archiveVersion === `${previous}.tgz`) return response.end(hermesArchive);
          if (!hermesAvailable) {
            missing++;
            response.setHeader('content-type', 'application/json');
            return response.end(JSON.stringify({ name, 'dist-tags': { latest: previous }, versions: { [previous]: { ...hermesManifest, dist: {
              tarball: `${origin}/${name}/-/${previous}.tgz`, integrity: `sha512-${createHash('sha512').update(hermesArchive).digest('base64')}`,
            } } } }));
          }
        }
        if (archiveVersion === `${target}.tgz`) return response.end(archive.bytes);
        if (archiveVersion !== undefined) return response.writeHead(404).end('archive is propagating');
        const manifestAt = version => ({ ...archive.manifest, version, dist: {
          tarball: `${origin}/${name}/-/${version}.tgz`,
          integrity: `sha512-${createHash('sha512').update(archive.bytes).digest('base64')}`,
        } });
        const latest = name === extension ? target : newer;
        response.setHeader('content-type', 'application/json');
        return response.end(JSON.stringify({ name, 'dist-tags': { latest }, versions: {
          [target]: manifestAt(target), ...(latest === newer ? { [newer]: manifestAt(newer) } : {}),
        } }));
      }
    }
    if (request.url?.endsWith('.tgz')) {
      const version = request.url.slice(1, -4);
      if (armed && version === target) {
        missing++;
        if (stagingRefused && !allowStaging && readMarker()?.operation === 'global install') {
          stagingDenied = true;
          return response.writeHead(403).end('target staging forbidden');
        }
        if (holdStaging && readMarker()?.operation === 'global install') { heldArchive = response; return; }
        if (scenario === 'archive-interrupted' && missing === 1) { heldArchive = response; return; }
        if (scenario === 'reset' && missing === 1) return request.socket.destroy();
        if (scenario === 'unavailable' || scenario === 'arrives' && missing === 1) return response.writeHead(404).end('archive is propagating');
        if (scenario === 'integrity') return response.end(Buffer.from('corrupt archive'));
      }
      return response.end(archives.get(version));
    }
    if (path === `/${extension}`) {
      if (armed && holdClosure) { heldClosure = response; return; }
      if (armed && closureKilled && !closureSignal) {
        try {
          const pid = interrupted.pid;
          const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
          assert.match(children, /^[1-9]\d*$/, 'only the actual dependency-check npm child is running');
          const argv = readFileSync(`/proc/${children}/cmdline`, 'utf8');
          assert.match(argv, /npm.*install.*cotal-closure-check|npm install @cotal-ai\//s);
          process.kill(Number(children), 'SIGKILL');
          closureSignal = 'SIGKILL';
        } catch (error) {
          closureSignal = error;
        }
      }
      const bytes = archives.get(target);
      response.setHeader('content-type', 'application/json');
      return response.end(JSON.stringify({ name: extension, 'dist-tags': { latest: target }, versions: { [target]: { name: extension, version: target, ...(closureDepSpec ? { dependencies: closureDepSpec } : {}), dist: { tarball: `${origin}/${target}.tgz`, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` } } } }));
    }
    const versions = Object.fromEntries([...archives].map(([version, bytes]) => [version, { name: 'cotal-ai', version, ...cliDependencies(version), ...lifecycle?.manifest, ...(armed && scenario === 'closed-scope' ? { dependencies: { '@cotal-ai/cli': version } } : {}), bin: { cotal: 'dist/cotal.js' }, dist: { tarball: `${armed && blockedPort && version === target && readMarker()?.operation === 'global install' ? `http://127.0.0.1:${blockedPort}` : origin}/${version}.tgz`, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` } }]));
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ name: 'cotal-ai', 'dist-tags': { latest: repairSelection && !armed ? previous : target }, versions, time: { [previous]: '2019-01-01T00:00:00.000Z', [target]: new Date().toISOString() } }));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${server.address().port}`;
  let checkNpmrc, interruptNpm;
  if (globalConfig) {
    const etc = join(prefix, 'etc');
    mkdirSync(etc);
    const npmrc = join(etc, 'npmrc');
    const originalNpmrc = `registry=${origin}/\n//${new URL(origin).host}/:_authToken=${fixtureToken}\n`;
    writeFileSync(npmrc, originalNpmrc, { mode: 0o600 });
    for (const key of Object.keys(env)) {
      if (/^(?:npm_config_(?:cache|registry|prefix|userconfig|globalconfig|https?_proxy|proxy|noproxy)|(?:https?_proxy|all_proxy|no_proxy))$/i.test(key)) delete env[key];
    }
    writeFileSync(join(home, '.npmrc'), `prefix=${prefix}\n`);
    Object.assign(env, { HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' });
    // Keep unchanged main's pre-staging closure on loopback as well.
    if (interrupt && !expectProjection) writeFileSync(join(home, '.npmrc'), `prefix=${prefix}\n${originalNpmrc}`);
    if (interrupt) interruptNpm = holdNpmForInterrupt(root, env, interrupt, fixtureToken, expectProjection);
    const check = interrupt ? () => {} : watchGlobalNpmrc(root, env, secretFailure, fixtureToken);
    checkNpmrc = () => { check(); assert(readFileSync(npmrc, 'utf8') === originalNpmrc, 'original npmrc is unchanged'); };
  } else env.npm_config_registry = origin;
  let interrupted, orphan, abandoned, pausedArchive;
  let closureStart, closureEnd;
  let cwd = root;
  const run = async (file, args, timeoutMs, { detached, stop = child => child.kill('SIGTERM') } = {}) => {
    const child = spawn(file, args, { cwd, env, detached, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', bytes => {
      output += bytes;
      if (extensionPeers) {
        if (output.includes('Checking installed extension dependencies')) closureStart ??= requests.length;
        if (output.includes(globalConfig ? 'release archives checked' : 'recovery archives')) closureEnd ??= requests.length;
      }
      if (extensionMissing && !installedAtWait && /Waiting for .*connector-hermes/.test(output)) {
        installedAtWait = readInstallation();
        hermesAvailable = scenario === 'extension-arrives';
      }
      if (scenario === 'concurrent' && output.includes("Waiting for another updater to release npm's global root"))
        writeFileSync(join(root, 'waiter-observed'), 'ready');
      const progress = { 'offline-metadata': 'release archives', 'offline-closure': 'Checking installed extension dependencies', 'offline-staging': 'beside the running version' }[scenario];
      if (armed && progress && output.includes(progress)) disconnected = true;
    });
    child.stderr.on('data', bytes => output += bytes);
    interrupted = child;
    if (interruptNpm && args.includes('--self')) return { ...await interruptNpm(child, () => output), output };
    let stopping;
    let rejectClose;
    const closed = new Promise((done, reject) => {
      rejectClose = reject;
      child.once('error', reject);
      child.once('close', (code, signal) => done({ code, signal }));
    });
    const timer = setTimeout(() => {
      stopping = Promise.resolve().then(() => stop(child));
      void stopping.catch(rejectClose);
    }, timeoutMs);
    try {
      const { code, signal } = await closed;
      await stopping;
      return { code, signal, output };
    } finally { clearTimeout(timer); }
  };
  try {
    const install = await run('npm', ['install', '-g', `cotal-ai@${previous}`], 60000);
    assert.equal(install.code, 0, install.output);
    const packageRoot = join(prefix, 'lib/node_modules/cotal-ai');
    if (scenario === 'offline-staging' || staged || globalConfig) {
      cpSync(join(repo, 'bin/dist'), join(packageRoot, 'dist'), { recursive: true });
      cpSync(join(repo, 'bin/package.json'), join(packageRoot, 'package.json'));
      symlinkSync(join(repo, 'bin/node_modules'), join(packageRoot, 'node_modules'), 'dir');
      entry = join(packageRoot, 'dist/cotal.js');
      // The built entry replaces the executable that npm linked in the private prefix.
      if (stagingTimeout || stagingFetchTimeout || scenario === 'pty-install-hangup') chmodSync(entry, 0o755);
    }
    if (scenario === 'offline-closure') {
      const extensions = join(root, 'config/cotal/extensions');
      mkdirSync(extensions, { recursive: true, mode: 0o700 });
      writeFileSync(join(extensions, 'extensions.json'), JSON.stringify({ extensions: [{ pkg: '@cotal-ai/network-fixture', version: previous, spec: `@cotal-ai/network-fixture@${previous}`, commands: [] }] }));
    }
    const before = readFileSync(join(packageRoot, 'dist/cotal.js'));
    writeFileSync(join(packageRoot, 'preserve'), 'unchanged');
    if (globalConfig) rmSync(join(home, '.npm'), { recursive: true, force: true });
    armed = true;
    if (stagingTimeout) {
      const tools = join(root, 'staging-tools'), pidFile = join(root, 'staging.pid');
      mkdirSync(tools, { mode: 0o700 });
      writeFileSync(join(tools, 'npm'), `#!/bin/sh
if [ "$1" = install ] && [ "$3" = --prefix ]; then
  case "$4" in
    */.installing-*) printf '%s\\n' "$$" > "$SMOKE_STAGING_PID"; exec sleep 90 ;;
  esac
fi
export PATH="$SMOKE_NPM_PATH"
exec npm "$@"
`, { mode: 0o700 });
      env.SMOKE_NPM_PATH = env.PATH;
      env.SMOKE_STAGING_PID = pidFile;
      env.PATH = `${tools}:${join(prefix, 'bin')}:${env.PATH}`;
      const result = await run(process.execPath, [entry, 'update', '--self'], 90000);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      assert(pid > 1, result.output);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /Package staging reached its time limit\. The previous version remains installed\. Run `(?:pnpm )?cotal update --self` again\./);
      assert.doesNotMatch(result.output, /registry cannot be reached|recovery snapshot/i);
      assert.equal(existsSync(marker), false);
      assert.deepEqual(readFileSync(entry), before);
      env.PATH = env.SMOKE_NPM_PATH;
      const current = await run(process.execPath, [entry, '--version'], 60000);
      assert.equal(current.output.split('\n')[0], `cotal-ai ${previous}`);
      const available = await run('npm', ['view', `cotal-ai@${target}`, 'version', '--json'], 60000);
      assert.equal(available.code, 0, available.output);
      assert.equal(JSON.parse(available.output), target);
      const retry = await run(process.execPath, [entry, 'update', '--self'], 60000);
      assert.equal(retry.code, 0, retry.output);
      assert.match(retry.output, /cotal-ai@99\.0\.0 in use and reconciled/);
      return { scenario, code: result.code, output: result.output, retry };
    }
    if (stagingRefused) {
      const seed = join(env.XDG_CONFIG_HOME, 'cotal/seed/child');
      mkdirSync(seed, { recursive: true, mode: 0o700 });
      chmodSync(seed, 0o500);
      const manifestPath = join(packageRoot, 'package.json'), manifest = readFileSync(manifestPath);
      const started = Date.now();
      const result = await run(process.execPath, [entry, 'update', '--self'], 60000);
      assert(stagingDenied, result.output);
      assert.equal(result.code, 1, result.output);
      assert.equal(result.output.split('\n').filter(line => line === 'Restored owner access to the Cotal connector configuration.').length, 1, result.output);
      assert.match(result.output, /staged pre-install check refused:[\s\S]*E403[\s\S]*; no installed packages were replaced/);
      assert.doesNotMatch(result.output, /connector state were changed|nothing was changed/);
      assert.equal(statSync(seed).mode & 0o777, 0o700);
      assert.deepEqual(readFileSync(manifestPath), manifest);
      assert.deepEqual(readFileSync(entry), before);
      assert.equal(existsSync(marker), false);
      assert.equal(existsSync(join(env.COTAL_HOME, 'update-recovery.json')), false);
      allowStaging = true;
      const afterRetention = await assertRefusedGenerationCleanup(run, prefix, entry);
      assert.deepEqual(readFileSync(entry), before);
      assert.deepEqual(readFileSync(manifestPath), manifest);
      assert.equal(existsSync(join(env.COTAL_HOME, 'update-recovery.json')), false);
      return { scenario, code: result.code, elapsedMs: Date.now() - started, selected: previous, missing, requests, output: result.output, afterRetention };
    }
    if (configAccess && process.getuid?.() !== 0) {
      const connectorConfig = join(env.XDG_CONFIG_HOME, 'cotal');
      const restored = 'Restored owner access to the Cotal connector configuration.';
      mkdirSync(join(connectorConfig, 'extensions'), { recursive: true, mode: 0o700 });
      chmodSync(connectorConfig, 0o500);
      assert.equal(statSync(connectorConfig).mode & 0o777, 0o500);
      const started = Date.now();
      let result;
      if (scenario === 'config-access-auto') {
        const now = Date.now();
        const attempt = join(env.COTAL_HOME, 'update-attempt.json');
        writeFileSync(attempt, JSON.stringify({ version: target, failures: 0, result: 'due', next: 0 }));
        writeFileSync(join(env.COTAL_HOME, 'update-check.json'), JSON.stringify({ v: 1, latest: target, attemptedAt: now, checkedAt: now, firstSeenAt: now - 3_601_000 }));
        const automatic = join(packageRoot, 'dist/daemon/auto-update.js');
        const autoRun = await run(process.execPath, ['--input-type=module', '-e', `
          import { automaticUpdates } from ${JSON.stringify(pathToFileURL(automatic).href)};
          globalThis[Symbol.for('cotal.execution.identity')] = Object.freeze({ logicalEntry: ${JSON.stringify(entry)}, loadedEntry: ${JSON.stringify(entry)} });
          const timer = setTimeout(() => process.exit(2), 120000);
          const updates = automaticUpdates({ version: ${JSON.stringify(previous)}, eligible: () => true, prepare: async () => {}, abort: async () => {}, report(line) { console.log(line); clearTimeout(timer); } });
          await new Promise(resolve => process.once('beforeExit', resolve));
          await updates.close();
        `], 130000);
        assert.equal(autoRun.code, 0, autoRun.output);
        assert.equal(autoRun.output.trim(), `updated to ${target}`);
        const recorded = JSON.parse(readFileSync(attempt, 'utf8'));
        assert.equal(recorded.failures, 0);
        assert.equal(recorded.result, `updated to ${target}`);
        result = { code: autoRun.code, output: readFileSync(join(env.COTAL_HOME, 'update-attempt.log'), 'utf8') };
      } else {
        result = await run(process.execPath, [entry, 'update', '--self'], 180000);
      }
      const elapsedMs = Date.now() - started;
      assert.equal(result.code, 0, result.output);
      assert.equal(statSync(connectorConfig).mode & 0o777, 0o700);
      assert.equal(result.output.split('\n').filter(line => line === restored).length, 1, result.output);
      assert.doesNotMatch(result.output, /no installed packages were replaced/);
      assert.match(result.output, /cotal-ai@99\.0\.0 in use and reconciled/);
      const version = await run(process.execPath, [entry, '--version'], 60000);
      assert.equal(version.code, 0, version.output);
      assert.equal(version.output.split('\n')[0], `cotal-ai ${target}`);
      if (scenario === 'config-access-upgrade') {
        const writableControl = await run(process.execPath, [entry, 'update', '--self'], 60000);
        assert.equal(writableControl.code, 0, writableControl.output);
        assert.doesNotMatch(writableControl.output, /Restored owner access/);
      }
      return { scenario, code: result.code, elapsedMs, selected: target, missing, requests, output: result.output };
    }
    if (repairSelection) {
      const rollback = scenario === 'selection-rollback';
      const sets = join(env.XDG_CONFIG_HOME, 'cotal/installs', createHash('sha256').update(realpathSync(entry)).digest('hex'), 'sets');
      const generation = join(sets, previous), graph = join(generation, 'cotal');
      const local = join(generation, 'selection.json'), current = join(sets, 'current.json');
      mkdirSync(join(graph, 'seed'), { recursive: true, mode: 0o700 });
      if (rollback) {
        // The legacy source has deliberately removed every built-in. A real rollback must
        // reconcile that graph without consulting archives outside this loopback registry.
        const seed = join(env.XDG_CONFIG_HOME, 'cotal/seed');
        mkdirSync(seed, { mode: 0o700 });
        const everSeeded = ['claude', 'opencode', 'codex', 'hermes', 'jcode', 'pi', 'web'];
        for (const file of ['authority.json', 'authority.bak.json']) writeFileSync(join(seed, file), JSON.stringify({ everSeeded }));
        writeFileSync(join(seed, 'witness.json'), JSON.stringify({ initialized: true, firstGeneration: previous }));
        writeFileSync(join(seed, 'stamp.json'), JSON.stringify({ generation: previous }));
      }
      const corrupt = '{"v":2,"futureSelection":true}\n';
      const record = JSON.stringify({ v: 1, entry: realpathSync(entry), version: previous, root: graph });
      writeFileSync(local, corrupt, { mode: 0o400 });
      writeFileSync(current, JSON.stringify({ ...JSON.parse(record), root: generation }), { mode: 0o600 });
      armed = false;
      const noNewer = await run(process.execPath, [entry, 'update', '--self'], 60000);
      assert.equal(noNewer.code, 0, noNewer.output);
      assert.match(noNewer.output, /No newer CLI version\. No connector reconciliation was run\./);
      assert.match(noNewer.output, /connector retention selection.*unreadable.*cotal ext seed --repair/);
      assert.equal(readFileSync(local, 'utf8'), corrupt);
      armed = true;
      // Use only a damaged lineage in the rollback case, and a readable lineage in the success case.
      const unreadable = rollback ? current : local;
      if (rollback) {
        rmSync(local);
        writeFileSync(current, corrupt);
        chmodSync(current, 0o400);
      } else writeFileSync(current, record);
      const started = Date.now();
      const result = await run(process.execPath, [entry, 'update', '--self'], 180000);
      const elapsedMs = Date.now() - started;
      assert.equal(result.code, rollback ? 7 : 0, result.output);
      assert.match(result.output, /new version installed and verified/);
      const warnings = result.output.split('\n').filter(line => line.startsWith('Set aside unreadable connector selection: '));
      assert.equal(warnings.length, 1, result.output);
      const backup = JSON.parse(warnings[0].slice('Set aside unreadable connector selection: '.length));
      assert(backup.startsWith(`${unreadable}.corrupt.`), backup);
      assert.equal(readFileSync(backup, 'utf8'), corrupt);
      assert.equal(statSync(backup).mode & 0o777, 0o400);
      const selection = JSON.parse(readFileSync(current, 'utf8'));
      assert.equal(selection.v, 1);
      if (rollback) {
        assert.match(result.output, /fixture reconciliation failed/);
        assert.match(result.output, /was restored and reconciled/);
        assert.notEqual(selection.root, graph, 'an unidentified graph must not be selected');
        assert(existsSync(graph), 'an unidentified graph must not be removed');
        assert.equal(JSON.parse(readFileSync(join(selection.root, 'seed/stamp.json'), 'utf8')).generation, previous);
      } else {
        assert.equal(selection.root, graph, 'the readable lineage preserves the source graph');
        assert.match(result.output, /in use and reconciled/);
      }
      const version = await run(process.execPath, [entry, '--version'], 60000);
      assert.equal(version.code, 0, version.output);
      assert.equal(version.output.split('\n')[0], `cotal-ai ${rollback ? previous : target}`);
      assert.equal(JSON.parse(readFileSync(join(env.COTAL_HOME, 'update-recovery.json'), 'utf8')), null);
      return { scenario, code: result.code, selected: rollback ? previous : target, missing, requests, elapsedMs, output: result.output };
    }
    if (stagingNetwork) {
      const store = join(prefix, 'lib/.cotal-generations');
      const unrelated = join(store, 'unrelated');
      mkdirSync(unrelated, { recursive: true, mode: 0o700 });
      const manifest = readFileSync(join(packageRoot, 'package.json'));
      const launch = join(prefix, 'bin/cotal'), link = readlinkSync(launch);
      const connector = join(root, 'config/cotal/keep');
      mkdirSync(join(root, 'config/cotal'), { mode: 0o700 });
      writeFileSync(connector, 'connector state');
      const recovery = join(root, 'cotal/update-recovery.json');
      const resistant = join(root, 'staging-descendant.pid');
      if (scenario === 'staging-no-accept') {
        const tools = join(root, 'staging-tools');
        mkdirSync(tools, { mode: 0o700 });
        writeFileSync(join(tools, 'npm'), `#!/bin/sh
export PATH="$SMOKE_NPM_PATH"
case "$1:$4" in
  install:*/.installing-*)
    ${JSON.stringify(process.execPath)} -e 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);' "$SMOKE_STAGING_DESCENDANT" </dev/null >/dev/null 2>&1 &
    ;;
esac
exec npm "$@"
`, { mode: 0o700 });
        env.SMOKE_NPM_PATH = env.PATH;
        env.SMOKE_STAGING_DESCENDANT = resistant;
        env.PATH = `${tools}:${env.PATH}`;
      }
      if (noAccept) {
        // Stop the loopback listener before anyone connects. Fill Linux's accept queue
        // so the npm client's SYN gets no answer, unlike an intentionally refused port.
        blackhole = spawn(process.execPath, ['-e', `require('node:net').createServer().listen({host:'127.0.0.1',port:0,backlog:1}, function() { process.send(this.address().port); process.kill(process.pid,'SIGSTOP'); });`], { env: childEnv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
        blockedPort = await new Promise((resolve, reject) => { blackhole.once('message', resolve); blackhole.once('error', reject); });
        for (let i = 0; i < 2; i++) await new Promise((resolve, reject) => {
          const socket = connect(blockedPort, '127.0.0.1', resolve);
          backlog.push(socket);
          socket.once('error', reject);
        });
      }
      let result;
      if (stagingFetchTimeout) {
        env.PATH = `${join(prefix, 'bin')}:${env.PATH}`;
        const invalid = await run(process.execPath, [entry, 'update', '--self'], 60000);
        assert.equal(invalid.code, 1, invalid.output);
        assert.match(invalid.output, /staged pre-install check refused:[\s\S]*npm error code FETCH_ERROR[\s\S]*invalid json response body/);
        invalidStagingMetadata = false;
      }
      if (scenario === 'staging-auto') {
        const now = Date.now();
        const attempt = join(root, 'cotal/update-attempt.json');
        writeFileSync(attempt, JSON.stringify({ version: target, failures: 1, result: 'due', next: 0 }));
        writeFileSync(join(root, 'cotal/update-check.json'), JSON.stringify({ v: 1, latest: target, attemptedAt: now, checkedAt: now, firstSeenAt: now - 3_601_000 }));
        const automatic = join(packageRoot, 'dist/daemon/auto-update.js');
        result = await run(process.execPath, ['--input-type=module', '-e', `
          import { automaticUpdates } from ${JSON.stringify(pathToFileURL(automatic).href)};
          globalThis[Symbol.for('cotal.execution.identity')] = Object.freeze({ logicalEntry: ${JSON.stringify(entry)}, loadedEntry: ${JSON.stringify(entry)} });
          const timer = setTimeout(() => process.exit(2), 120000);
          const updates = automaticUpdates({ version: ${JSON.stringify(previous)}, eligible: () => true, prepare: async () => {}, abort: async () => {}, report(line) { console.log(line); clearTimeout(timer); } });
          await new Promise(resolve => process.once('beforeExit', resolve));
          await updates.close();
        `], 130000);
        assert.equal(result.code, 0, result.output);
        assert.equal(result.output.trim(), 'Package staging reached its time limit');
        const deferred = JSON.parse(readFileSync(attempt, 'utf8'));
        assert.equal(deferred.failures, 1);
        assert.equal(deferred.deferred, 'Package staging reached its time limit');
        assert.ok(deferred.next > Date.now() && deferred.next <= Date.now() + 3_600_000);
        result.output = readFileSync(join(root, 'cotal/update-attempt.log'), 'utf8');
      } else {
        result = await run(process.execPath, [entry, 'update', '--self'], 310000);
      }
      const elapsedMs = Date.now() - networkStarted;
      assert(networkChild, result.output);
      assert.equal(result.code, 0, result.output);
      assert.equal(existsSync(marker), false, result.output);
      assert(!readdirSync(store).some(name => name.startsWith('.installing-')));
      assert.throws(() => process.kill(networkChild, 0), { code: 'ESRCH' });
      if (scenario === 'staging-no-accept') {
        const pid = Number(readFileSync(resistant, 'utf8'));
        assert(pid > 1);
        const stat = `/proc/${pid}/stat`;
        if (existsSync(stat)) assert.match(readFileSync(stat, 'utf8').split(') ').at(-1), /^[ZX] /, 'the TERM-resistant descendant cannot keep writing');
        env.PATH = env.SMOKE_NPM_PATH;
      }
      networkChild = undefined;
      if (scenario === 'staging-trickle') {
        assert(elapsedMs >= 60000, `trickle must run longer than the idle limit: ${elapsedMs}`);
        assert.match(result.output, /cotal-ai@99\.0\.0 in use and reconciled/);
        assert.equal(existsSync(recovery) ? JSON.parse(readFileSync(recovery, 'utf8')) : null, null, result.output);
        return { scenario, elapsedMs, output: result.output };
      }
      assert.equal(existsSync(recovery), false, result.output);
      assert.deepEqual(readFileSync(join(packageRoot, 'package.json')), manifest);
      assert.equal(readlinkSync(launch), link);
      assert.equal(readFileSync(connector, 'utf8'), 'connector state');
      assert.equal(existsSync(unrelated), true);
      assert(elapsedMs < 300000, `staging must exit within five minutes: ${elapsedMs}`);
      assert.match(result.output, /installing cotal-ai@99\.0\.0 beside the running version/);
      const lastLine = result.output.trim().split('\n').at(-1);
      if (noAccept) {
        assert.match(lastLine, /Package staging reached its time limit\. The previous version remains installed\./);
      } else if (stagingFetchTimeout) {
        assert.match(lastLine, /^The registry fetch timed out during package staging\. The previous version remains installed\. Run `(?:pnpm )?cotal update --self` again when the registry responds\.$/);
      } else {
        assert.equal(lastLine, 'The registry cannot be reached; nothing was changed.');
      }
      assert.doesNotMatch(result.output, /npm error|staged pre-install check refused|recovery snapshot/);
      assert.deepEqual(readFileSync(join(packageRoot, 'dist/cotal.js')), before);
      armed = false;
      const retry = await run(process.execPath, [entry, 'update', '--self'], 60000);
      assert.equal(retry.code, 0, retry.output);
      assert.match(retry.output, /cotal-ai@99\.0\.0 in use and reconciled/);
      const current = await run(process.execPath, [entry, '--version'], 60000);
      assert.match(current.output, /cotal-ai 99\.0\.0/);
      return { scenario, elapsedMs, output: result.output, retry };
    }
    if (scenario === 'closed-scope') {
      const closed = createServer();
      await new Promise(done => closed.listen(0, '127.0.0.1', done));
      const port = closed.address().port;
      await new Promise(done => closed.close(done));
      writeFileSync(join(home, '.npmrc'), `@cotal-ai:registry=http://127.0.0.1:${port}/\n`);
    }
    // The real npm archive reads, global install and target reconcile child must
    // receive writable scratch even when the caller's TMPDIR cannot be used.
    if (scenario === 'reset') env.TMPDIR = join(root, 'missing-temp');
    const configuredCache = join(root, 'configured-cache');
    if (scenario === 'cache') {
      delete env.npm_config_cache;
      mkdirSync(configuredCache, { mode: 0o500 });
      writeFileSync(join(home, '.npmrc'), `cache=${configuredCache}\n`);
    }
    if (scenario === 'cache' || closureOrphan || closureInterrupted || closureGateEnv || closureKilled || closureNoSpace || extensionPeers) {
      const extensions = join(root, 'config/cotal/extensions');
      mkdirSync(extensions, { recursive: true });
      if (extensionMissing) {
        const install = await run('npm', ['install', '--prefix', extensions, '--ignore-scripts', `${extension}@${previous}`], 60000);
        assert.equal(install.code, 0, install.output);
      }
      writeFileSync(join(extensions, 'extensions.json'), JSON.stringify({ extensions: [{ pkg: extension, version: previous, spec: `${extension}@${previous}`, ...(extensionMissing ? { source: 'seeded' } : {}), provides: [], commands: [] }] }));
      if (extensionMissing) {
        originalInstallation = readInstallation();
        missing = 0;
      }
    }
    const originalPath = env.PATH;
    if (scenario === 'corepack') {
      cwd = join(root, 'work');
      const project = join(root, 'package.json'), tools = join(cwd, 'tools');
      const manifest = JSON.stringify({ name: 'local-project', private: true, packageManager: 'pnpm@11.0.0' });
      writeFileSync(project, manifest);
      mkdirSync(tools, { recursive: true });
      writeFileSync(join(tools, 'npm'), `#!/bin/sh
set -eu
if [ "\${NPM_SMOKE_REFUSAL:-}" = 1 ]; then
  printf '%s\n' 'npm requires an authenticated registry session' 'second diagnostic line' >&2
  exit 1
fi
dir=$PWD
while :; do
  if [ -f "$dir/package.json" ] && grep -q '"packageManager":"pnpm@' "$dir/package.json"; then
    printf '%s\n' "This project is configured to use pnpm because $dir/package.json has a packageManager field" >&2
    exit 1
  fi
  [ "$dir" != / ] || break
  dir=$(dirname "$dir")
done
export PATH="$NPM_SMOKE_REAL_PATH"
exec npm "$@"
`, { mode: 0o700 });
      env.NPM_SMOKE_REAL_PATH = originalPath;
      const relativePath = `tools${delimiter}${originalPath}`;
      env.PATH = relativePath;
      const blocked = await run('npm', ['view', 'cotal-ai@latest', 'version', '--json'], 60000);
      assert.equal(blocked.code, 1, blocked.output);
      assert.match(blocked.output, /This project is configured to use pnpm/);
      env.NPM_SMOKE_REFUSAL = '1';
      symlinkSync(join('tools', 'npm'), join(cwd, 'npm'));
      const absent = join(tools, 'missing');
      const paths = [relativePath, '.', ['', absent].join(delimiter),
        [absent, '', absent].join(delimiter), [absent, ''].join(delimiter), ''];
      const assertCallerNpm = async path => {
        env.PATH = path;
        const refused = await run(process.execPath, [entry, 'update', '--self'], 60000);
        assert.equal(refused.code, 1, refused.output);
        assert.match(refused.output, /cotal-ai version check failed: npm requires an authenticated registry session/, `PATH=${JSON.stringify(path)}: ${refused.output}`);
        assert.doesNotMatch(refused.output, /second diagnostic line|registry cannot be reached/);
      };
      for (const path of paths) await assertCallerNpm(path);
      const colonCaller = join(cwd, 'caller:colon'), splitCaller = join(cwd, 'caller');
      mkdirSync(colonCaller);
      mkdirSync(splitCaller);
      writeFileSync(join(splitCaller, 'npm'), '#!/bin/sh\necho wrong npm >&2\nexit 1\n', { mode: 0o700 });
      symlinkSync(join(tools, 'npm'), join(colonCaller, 'npm'));
      symlinkSync(tools, join(colonCaller, 'tools'));
      cwd = colonCaller;
      for (const path of [`${delimiter}${originalPath}`, '', '.', 'tools']) await assertCallerNpm(path);
      cwd = dirname(colonCaller);
      env.PATH = relativePath;
      delete env.NPM_SMOKE_REFUSAL;
      assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, previous);
    }
    if (closureNoSpace) {
      const tools = join(root, 'tools');
      mkdirSync(tools, { mode: 0o700 });
      writeFileSync(join(tools, 'npm'), `#!/bin/sh
set -eu
export PATH="$COTAL_SMOKE_REAL_NPM_PATH"
if [ "\${1:-}" = install ] && [ "\${2:-}" = --prefix ]; then
  case "$3" in */cotal-closure-check-*)
    exec unshare -Urm sh -ec 'mount -t tmpfs -o size=2m,mode=0700,nosuid,nodev tmpfs "$3"; exec npm "$@"' closure-check "$@"
  ;; esac
fi
exec npm "$@"
`, { mode: 0o700 });
      env.COTAL_SMOKE_REAL_NPM_PATH = originalPath;
      env.PATH = `${tools}:${originalPath}`;
    }
    const filterConfig = scenario === 'before' ? 'before=2020-01-01\n' : 'min-release-age=365\n';
    if (dateFiltered) writeFileSync(join(home, '.npmrc'), filterConfig);
    if (closureGateEnv) return { scenario, requests, ...await assertClosureGateEnv(run, entry, root, env, packageRoot, target, deps => { closureDepSpec = deps; }) };
    if (closureInterrupted) {
      env['npm_config_//127.0.0.1:9/:_authToken'] = 'closure-interrupt-token';
      return { scenario, ...await retryForwardedClosureInterrupt(run, entry, join(root, 'tmp'), async () => {
        holdClosure = true;
        heldClosure = undefined;
        const updater = interrupted;
        const deadline = Date.now() + 30000;
        while (!heldClosure && updater.exitCode === null && updater.signalCode === null && Date.now() < deadline) await new Promise(done => setTimeout(done, 10));
        assert(heldClosure, 'the real dependency-check npm worker requested extension metadata');
        return { updater, releaseHeld: () => { holdClosure = false; heldClosure?.end(); heldClosure = undefined; } };
      }, () => {
        holdClosure = false;
        heldClosure?.end();
        heldClosure = undefined;
        return interrupted;
      }) };
    }
    if (closureOrphan) return { scenario, ...await retryInterruptedClosure(run, entry, join(root, 'tmp'), async () => {
      const updater = interrupted;
      const deadline = Date.now() + 30000;
      while (!heldClosure && updater.exitCode === null && Date.now() < deadline) await new Promise(done => setTimeout(done, 10));
      assert(heldClosure, 'the real dependency-check npm worker requested extension metadata');
      const children = readFileSync(`/proc/${updater.pid}/task/${updater.pid}/children`, 'utf8').trim();
      assert.match(children, /^[1-9]\d*$/);
      const worker = pausedClosure = Number(children);
      process.kill(-worker, 'SIGSTOP');
      holdClosure = false;
      const exit = new Promise(done => updater.once('exit', (_code, signal) => done(signal)));
      return { updater, worker, exit, released: async () => {
        heldClosure.end();
        process.kill(-worker, 'SIGCONT');
        pausedClosure = undefined;
        const gone = () => {
          try { process.kill(-worker, 0); }
          catch (error) { if (error.code === 'ESRCH') return true; throw error; }
          return readdirSync('/proc').every(pid => {
            if (!/^\d+$/.test(pid)) return true;
            try {
              const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
              const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ', 3);
              return fields[0] === 'Z' || fields[0] === 'X' || Number(fields[2]) !== worker;
            } catch { return true; }
          });
        };
        const until = Date.now() + 30000;
        while (!gone() && Date.now() < until) await new Promise(done => setTimeout(done, 25));
        assert(gone(), 'the orphaned npm worker exited');
      } };
    }) };
    const started = Date.now();
    let abandonedCache, unrecordedCache, abandonedStagingCache, unrecordedStagingCache;
    let legacyScratch, retainedScratch;
    if (scenario === 'staging-killed') {
      const tools = join(root, 'tools'), busProbe = join(root, 'bus-called');
      mkdirSync(tools);
      writeFileSync(join(tools, 'busctl'), '#!/bin/sh\nprintf called > "$BUS_PROBE"\nprintf "native probe output\\n" >&2\nexit 1\n', { mode: 0o700 });
      const path = env.PATH;
      env.PATH = `${tools}:${path}`;
      env.BUS_PROBE = busProbe;
      const legacy = JSON.stringify({ phase: 'ambiguous', owner: 2147483647, nonce: 'd'.repeat(24), operation: 'global install', reason: 'install child terminated by SIGKILL' });
      writeFileSync(marker, legacy, { mode: 0o600 });
      const retry = await run(process.execPath, [entry, 'update', '--self'], 60000);
      assert.equal(retry.code, 2, retry.output);
      assert.match(retry.output, /systemd user manager answers on the user bus.*Run `cotal update --self` again/);
      assert.doesNotMatch(retry.output, /native probe output|OPERATION_UNKNOWN|remove the marker/);
      assert(existsSync(busProbe));
      assert.equal(readFileSync(marker, 'utf8'), legacy);
      rmSync(marker);
      rmSync(busProbe);
      const first = run(process.execPath, [entry, 'update', '--self'], 120000);
      abandoned = first;
      const updater = interrupted;
      let child;
      for (let deadline = Date.now() + 90000; !child && Date.now() < deadline && updater.exitCode === null; await new Promise(done => setTimeout(done, 10))) {
        const record = readMarker();
        if (heldArchive && record?.phase === 'live' && record.owner === updater.pid && record.operation === 'global install') child = record;
      }
      assert(child, 'the real staging npm child was published and blocked loading its archive');
      assert.match(readFileSync(`/proc/${child.pid}/cmdline`, 'utf8'), /npm.*install|\0install\0/);
      process.kill(child.pid, 'SIGKILL');
      const failed = await first;
      assert.equal(failed.code, 1, failed.output);
      assert.match(failed.output, /npm terminated by SIGKILL/);
      assert.equal(readMarker()?.custody?.pid, child.pid);
      assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, previous);
      heldArchive.end();
      heldArchive = undefined;

      const scratch = join(root, 'tmp');
      const unrecorded = mkdtempSync(join(scratch, 'cotal-update-'));
      unrecordedStagingCache = mkdtempSync(join(unrecorded, 'cotal-update-npm-'));
      abandoned = run(process.execPath, [entry, 'update', '--self'], 120000);
      const owner = interrupted;
      let worker;
      for (let deadline = Date.now() + 90000; !worker && Date.now() < deadline && owner.exitCode === null; await new Promise(done => setTimeout(done, 10))) {
        const record = readMarker();
        if (heldArchive && record?.phase === 'live' && record.owner === owner.pid && record.operation === 'global install') worker = record.pid;
      }
      assert(worker, 'the retry reached staging with a real npm worker');
      const caches = readdirSync(scratch).filter(name => name.startsWith('cotal-update-') && join(scratch, name) !== unrecorded)
        .flatMap(name => readdirSync(join(scratch, name)).filter(cache => cache.startsWith('cotal-update-npm-')).map(cache => join(scratch, name, cache)));
      assert.equal(caches.length, 1, 'found the staging worker’s private npm cache');
      abandonedStagingCache = caches[0];
      mkdirSync(join(dirname(abandonedStagingCache), 'node-compile-cache'), { recursive: true });
      const ownerExited = new Promise(done => owner.once('exit', (_code, signal) => done(signal)));
      owner.kill('SIGKILL');
      assert.equal(await ownerExited, 'SIGKILL');
      holdStaging = false;
      heldArchive.end(archives.get(target));
      heldArchive = undefined;
      assert.equal((await abandoned).signal, 'SIGKILL');
      assert(existsSync(abandonedStagingCache), 'the interrupted updater left its staging cache');
    }
    if (scenario === 'archive-interrupted') {
      const scratch = join(root, 'tmp');
      unrecordedCache = mkdtempSync(join(scratch, 'cotal-release-check-'));
      abandoned = run(process.execPath, [entry, 'update', '--self'], 60000);
      const updater = interrupted;
      const deadline = Date.now() + 30000;
      while (!heldArchive && updater.exitCode === null && Date.now() < deadline) await new Promise(done => setTimeout(done, 10));
      assert(heldArchive, 'the archive check reached the real npm download');
      const outer = readdirSync(scratch).find(name => name.startsWith('cotal-update-'));
      assert(outer, 'the running updater made private scratch');
      const cache = readdirSync(join(scratch, outer)).find(name => name.startsWith('cotal-release-check-'));
      assert(cache, 'the running updater made a release archive cache');
      abandonedCache = join(scratch, outer, cache);
      mkdirSync(join(scratch, outer, 'node-compile-cache'), { recursive: true });
      const workers = readdirSync(abandonedCache).filter(name => name.startsWith('.worker-'));
      assert(workers.length > 0, 'the real npm worker has recorded custody');
      pausedArchive = Number(workers.find(name => {
        const pid = name.slice('.worker-'.length);
        try { return /npm cache add|\0cache\0add\0/.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
      })?.slice('.worker-'.length));
      assert(Number.isSafeInteger(pausedArchive), 'found the npm archive downloader');
      process.kill(pausedArchive, 'SIGSTOP');
      const exited = new Promise(done => updater.once('exit', (_code, signal) => done(signal)));
      updater.kill('SIGHUP');
      assert.equal(await exited, 'SIGHUP');
      const whileActive = await run(process.execPath, [entry, 'update', '--self'], 60000);
      assert.equal(whileActive.code, 0, whileActive.output);
      assert(existsSync(abandonedCache), 'retry leaves the surviving npm worker cache alone');
      assert(existsSync(join(scratch, outer, 'node-compile-cache')), 'retry leaves compile cache with the surviving worker');
      heldArchive.end(archives.get(target));
      process.kill(pausedArchive, 'SIGCONT');
      pausedArchive = undefined;
      const gone = () => workers.every(name => {
        const pid = name.slice('.worker-'.length);
        const path = `/proc/${pid}/stat`;
        if (!existsSync(path)) return true;
        try { const stat = readFileSync(path, 'utf8'); return /^[ZX] /.test(stat.slice(stat.lastIndexOf(') ') + 2)); }
        catch (error) { return error.code === 'ENOENT'; }
      });
      const settled = Date.now() + 10000;
      while (!gone() && Date.now() < settled) await new Promise(done => setTimeout(done, 25));
      assert(gone(), 'the interrupted update archive workers exited');
      const old = new Date(Date.now() - 61 * 60_000);
      const fixture = ({ recent, extra, mode } = {}) => {
        const path = mkdtempSync(join(scratch, 'cotal-update-'));
        const cache = join(path, 'node-compile-cache');
        const entry = join(cache, 'compiled');
        mkdirSync(cache);
        writeFileSync(entry, 'cache');
        if (extra) writeFileSync(join(path, 'keep'), 'other content');
        if (mode) chmodSync(path, mode);
        for (const [index, item] of [path, cache, entry].entries()) if (index !== recent) utimesSync(item, old, old);
        return path;
      };
      legacyScratch = fixture();
      const link = join(scratch, 'cotal-update-link00');
      const shared = fixture({ mode: 0o750 });
      const linkTarget = join(scratch, 'link-target');
      const targetCache = join(linkTarget, 'node-compile-cache');
      mkdirSync(targetCache, { recursive: true, mode: 0o700 });
      for (const item of [linkTarget, targetCache]) utimesSync(item, old, old);
      symlinkSync(linkTarget, link);
      retainedScratch = [shared, link, linkTarget, fixture({ extra: true }), ...[0, 1, 2].map(recent => fixture({ recent }))];
    }
    if (scenario === 'orphan') {
      const first = run(process.execPath, [entry, 'update', '--self'], 60000);
      const updater = interrupted;
      const deadline = Date.now() + 30000;
      let record;
      while (Date.now() < deadline && updater.exitCode === null) {
        record = readMarker();
        if (record?.phase === 'live' && record.operation === 'global install') break;
        await new Promise(done => setTimeout(done, 5));
      }
      assert.equal(record?.phase, 'live', 'the actual updater published its install child');
      abandoned = first;
      orphan = record.pid;
      process.kill(record.pid, 'SIGSTOP');
      updater.kill('SIGKILL');
      if (updater.signalCode === null) await new Promise(done => updater.once('exit', done));
      process.kill(record.pid, 0);
      console.log(`killed updater ${updater.pid}; install child ${record.pid} survives`);
      setTimeout(() => { try { process.kill(record.pid, 'SIGCONT'); } catch {} }, 5000);
      // Do not await close: the detached npm child still owns the parent's output pipes.
      first.catch(() => {});
    }
    if (ptyPhase) {
      const probe = spawnSync('python3', ['-c', 'import os, pty; m, s = pty.openpty(); os.close(m); os.close(s)'], { env: childEnv, encoding: 'utf8' });
      if (probe.error) {
        assert.fail(`${scenario} requires python3 to test controlling-pty hangup, and python3 could not start: ${probe.error.message}`);
      }
      if (probe.status !== 0) {
        const reason = `controlling pty device could not be opened: ${(probe.stderr || `exit ${probe.status}`).trim()}`;
        console.log(`skip ${scenario}: ${reason}`);
        return { scenario, skipped: reason, code: null, elapsedMs: Date.now() - started, selected: previous, missing, requests, output: '' };
      }
      const ptyClosed = join(root, 'pty-closed');
      const ptyResult = join(root, 'pty-result.json');
      const driver = join(root, 'pty-driver.py');
      writeFileSync(driver, [
        'import json, os, pty, select, signal, sys, threading, time',
        'closed_file, result_file, close_ready, node_bin, entry_js = sys.argv[1:6]',
        'pid, master_fd = pty.fork()',
        'if pid == 0:',
        '    os.execv(node_bin, [node_bin, entry_js, "update", "--self"])',
        'chunks = []',
        'stop = threading.Event()',
        'def drain():',
        '    while not stop.is_set():',
        '        try:',
        '            r, _, _ = select.select([master_fd], [], [], 0.02)',
        '            if not r: continue',
        '            b = os.read(master_fd, 4096)',
        '            if not b: break',
        '            chunks.append(b)',
        '        except OSError: break',
        't = threading.Thread(target=drain, daemon=True)',
        't.start()',
        'deadline = time.monotonic() + 90.0',
        'while not os.path.exists(close_ready) and time.monotonic() < deadline:',
        '    wp, st = os.waitpid(pid, os.WNOHANG)',
        '    if wp == pid:',
        '        stop.set(); t.join(1.0); os.close(master_fd)',
        '        open(result_file, "w").write(json.dumps({"pid": pid, "early": True, "code": os.WEXITSTATUS(st) if os.WIFEXITED(st) else None, "signal": signal.Signals(os.WTERMSIG(st)).name if os.WIFSIGNALED(st) else None, "output": b"".join(chunks).decode("utf-8", "replace")}))',
        '        sys.exit(0)',
        '    time.sleep(0.01)',
        'stop.set(); t.join(1.0); os.close(master_fd)',
        'open(closed_file, "w").write(str(pid))',
        '_, st = os.waitpid(pid, 0)',
        'open(result_file, "w").write(json.dumps({"pid": pid, "early": False, "code": os.WEXITSTATUS(st) if os.WIFEXITED(st) else None, "signal": signal.Signals(os.WTERMSIG(st)).name if os.WIFSIGNALED(st) else None, "output": b"".join(chunks).decode("utf-8", "replace")}))',
      ].join('\n'));
      const closeTrigger = join(root, 'pty-trigger-close');
      const py = spawn('python3', [driver, ptyClosed, ptyResult, closeTrigger, process.execPath, entry], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      interrupted = py;
      abandoned = once(py, 'close');
      let record;
      for (let deadline = Date.now() + 90000; !record && py.exitCode === null && Date.now() < deadline; ) {
        const row = readMarker();
        if (ptyPhase === 'install'
          ? heldArchive && row?.phase === 'live' && row.operation === 'global install'
          : row?.phase === 'live' && row.operation === 'global reconcile' && existsSync(ready) && +readFileSync(ready, 'utf8') === row.pid) record = row;
        else await new Promise(done => setTimeout(done, 10));
      }
      assert(record, `the updater inside a controlling pty reached ${ptyPhase}`);
      reconcileWorkerPid = record.pid;
      const [scratch] = readdirSync(env.TMPDIR).filter(name => /^cotal-update-[a-zA-Z0-9]{6}$/.test(name));
      assert(scratch, 'the live pty updater created private scratch');
      const scratchPath = join(env.TMPDIR, scratch);
      const cachePrefix = ptyPhase === 'install' ? 'cotal-update-npm-' : 'cotal-update-reconcile-';
      const [cacheName] = readdirSync(scratchPath).filter(name => name.startsWith(cachePrefix));
      assert(cacheName, `the live pty ${ptyPhase} worker created ${cachePrefix}*`);
      writeFileSync(closeTrigger, 'close', { mode: 0o600 });
      for (let deadline = Date.now() + 5000; !existsSync(ptyClosed) && py.exitCode === null && Date.now() < deadline; )
        await new Promise(done => setTimeout(done, 10));
      assert(existsSync(ptyClosed), 'closed the controlling pty master while the worker was active');
      for (let deadline = Date.now() + 200; !existsSync(ptyResult) && Date.now() < deadline; )
        await new Promise(done => setTimeout(done, 20));
      assert(!existsSync(ptyResult), `pty updater waits for the active ${ptyPhase} child to settle before exiting`);
      if (ptyPhase === 'install') {
        holdStaging = false;
        writeFileSync(releaseReconcile, 'finish', { mode: 0o600 });
        heldArchive.end(archives.get(target));
        heldArchive = undefined;
      } else {
        writeFileSync(releaseReconcile, 'finish', { mode: 0o600 });
      }
      await abandoned;
      abandoned = undefined;
      await stopGroupAndWaitGone(record.pid);
      reconcileWorkerPid = undefined;
      const finished = JSON.parse(readFileSync(ptyResult, 'utf8'));
      assert.equal(finished.early, false, finished.output);
      assert.equal(finished.signal, null, finished.output);
      assert.equal(finished.code, 129, `pty master close during ${ptyPhase} exits 129 instead of EIO exit 3:\n${finished.output}`);
      if (ptyPhase === 'install') {
        assert(!existsSync(ready), 'pty hangup during install did not start a post-hangup reconciliation child');
        assert.match(finished.output, /beside the running version/, finished.output);
        assert(!existsSync(join(root, 'cotal/update-recovery.json')), 'staged install hangup writes no recovery journal before live replacement');
        assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, previous);
      } else {
        assert.match(finished.output, /into npm's global installation/, finished.output);
        assert.equal(JSON.parse(readFileSync(join(root, 'cotal/update-recovery.json'), 'utf8')).phase, 'replacing');
      }
      assert.doesNotMatch(finished.output, /Retrying reconciliation|Restoring verified|installed globally and reconciled|in use and reconciled/);
      assert(!existsSync(marker), 'settled child cleared its custody marker');
      assert(!existsSync(scratchPath), 'updater finally removed its private scratch after pty master close');
      assert.deepEqual(readdirSync(env.TMPDIR).filter(name => name.startsWith('cotal-')), [], 'no cotal-* scratch or cache remains in TMPDIR');
      const liveProcs = readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(pid => {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
          if (/^[ZX] /.test(stat.slice(stat.lastIndexOf(') ') + 2))) return false;
          return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(root);
        } catch { return false; }
      });
      assert.deepEqual(liveProcs, [], 'no update child process remains alive after pty hangup');
      const recovered = await run(process.execPath, [entry, 'update', '--self'], 90000);
      assert.equal(recovered.code, 0, recovered.output);
      if (staged) {
        assert.doesNotMatch(recovered.output, /Restored cotal-ai@/);
        assert.match(recovered.output, /cotal-ai@99\.0\.0 in use and reconciled/);
        const current = await run(process.execPath, [entry, '--version'], 60000);
        assert.equal(current.code, 0, current.output);
        assert.match(current.output, /cotal-ai 99\.0\.0/);
      } else {
        assert.match(recovered.output, /Restored cotal-ai@/);
        assert.match(recovered.output, /installed globally and reconciled/);
        assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, target);
      }
      return { scenario, code: finished.code, elapsedMs: Date.now() - started, selected: target, missing, requests, output: finished.output };
    }
    if (scenario === 'pending' || reconcileInterrupted) {
      const pending = scenario === 'pending';
      const preload = join(root, 'pause.cjs');
      // Stop after spawn returned but before the parent could publish or authorize the child.
      if (pending) writeFileSync(preload, `const fs = require('node:fs'); const cp = require('node:child_process'); const spawn = cp.spawn; cp.spawn = (...args) => { const child = spawn(...args); const marker = ${JSON.stringify(marker)}; if (fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')).phase === 'pending') process.kill(process.pid, 'SIGSTOP'); return child; }; require('node:module').syncBuiltinESMExports();`);
      // Archive preflight and npm installation must finish before the interruption window opens.
      const first = run(process.execPath, [...(pending ? ['--require', preload] : []), entry, 'update', '--self'], 120000);
      const updater = interrupted;
      abandoned = first;
      const deadline = Date.now() + 90000;
      let record;
      while (Date.now() < deadline && updater.exitCode === null && updater.signalCode === null) {
        const row = readMarker();
        if (row?.owner === updater.pid && (pending
          ? row.phase === 'pending' && /^State:\s*T/m.test(readFileSync(`/proc/${updater.pid}/status`, 'utf8'))
          : row.phase === 'live' && row.operation === 'global reconcile' && existsSync(ready) && +readFileSync(ready, 'utf8') === row.pid)) {
          record = row;
          break;
        }
        await new Promise(done => setTimeout(done, 5));
      }
      if (!record) {
        if (updater.exitCode === null && updater.signalCode === null) updater.kill('SIGKILL');
        const result = await first;
        assert.fail(`the real updater did not reach the ${scenario} interruption window (exit ${result.code}, signal ${result.signal}):\n${result.output}`);
      }
      if (pending) {
        assert.equal(record.pid, undefined);
        const children = readFileSync(`/proc/${updater.pid}/task/${updater.pid}/children`, 'utf8').trim();
        assert.match(children, /^[1-9]\d*$/, 'exactly one direct child is waiting for publication');
        assert.equal(readFileSync(`/proc/${children}/cmdline`, 'utf8').split('\0')[0], '/bin/sh');
        updater.kill('SIGKILL');
        assert.equal((await first).signal, 'SIGKILL');
        assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, previous, 'the unauthorized child did not replace npm packages');
      } else {
        assert.deepEqual(readFileSync(`/proc/${record.pid}/cmdline`, 'utf8').split('\0').filter(Boolean).slice(1), [join(packageRoot, 'dist/cotal.js'), 'update']);
        const [scratch] = readdirSync(env.TMPDIR).filter(name => /^cotal-update-[a-zA-Z0-9]{6}$/.test(name));
        assert(scratch, 'the live updater has private scratch');
        const [cache] = readdirSync(join(env.TMPDIR, scratch)).filter(name => name.startsWith('cotal-update-reconcile-'));
        assert(cache, 'the reconciliation has a private cache');
        const custody = join(env.TMPDIR, scratch, cache);
        assert.match(readFileSync(join(custody, '.owner'), 'utf8'), new RegExp(`^${updater.pid}\\n[^\\n]+\\n$`));
        assert(existsSync(join(custody, `.worker-${record.pid}`)), 'the running child has a published cache record');
        if (reconcileOrphan) {
          reconcileWorkerPid = record.pid;
          const reconcileScratch = join(env.TMPDIR, scratch);
          const npmCache = join(custody, '_cacache');
          assert(readdirSync(join(npmCache, 'content-v2'), { recursive: true }).length > 0, 'npm populated the reconciliation cache');
          if (orphanSignal === 'SIGHUP') {
            updater.kill('SIGHUP');
            for (let deadline = Date.now() + 200; updater.exitCode === null && Date.now() < deadline; )
              await new Promise(done => setTimeout(done, 20));
            assert.equal(updater.exitCode, null, 'updater waits for in-flight reconciliation to finish on SIGHUP');
            assert(existsSync(npmCache), 'reconciliation cache stays while reconciliation finishes');
            writeFileSync(releaseReconcile, 'finish', { mode: 0o600 });
            const finished = await first;
            await stopGroupAndWaitGone(record.pid);
            reconcileWorkerPid = undefined;
            assert.equal(finished.signal, null, finished.output);
            assert.equal(finished.code, 129, finished.output);
            assert.doesNotMatch(finished.output, /installed globally and reconciled|Retrying reconciliation|Restoring verified/);
            assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, target);
            assert(!existsSync(marker), 'in-flight reconciliation cleared its child custody marker');
            assert.equal(JSON.parse(readFileSync(join(root, 'cotal/update-recovery.json'), 'utf8')).phase, 'replacing', 'interrupted update retains its recovery journal for the next run');
            assert(!existsSync(custody), 'the reconciliation cache is gone when the SIGHUPped update ends');
            assert(!existsSync(reconcileScratch), 'the updater scratch is gone when the SIGHUPped update ends');
            assert.deepEqual(readdirSync(env.TMPDIR).filter(name => name.startsWith('cotal-')), [], 'no cotal-* scratch remains in TMPDIR');
            return { scenario, code: finished.code, elapsedMs: Date.now() - started, selected: target, missing, requests, output: finished.output };
          }
          updater.kill(orphanSignal);
          writeFileSync(releaseReconcile, 'finish', { mode: 0o600 });
          assert.equal((await first).signal, orphanSignal);
          assert.throws(() => process.kill(record.owner, 0), { code: 'ESRCH' });
          const childExited = () => {
            try { return /^[ZX] /.test(readFileSync(`/proc/${record.pid}/stat`, 'utf8').split(') ').at(-1)); }
            catch (error) { if (error.code === 'ENOENT') return true; throw error; }
          };
          for (let deadline = Date.now() + 5000; !childExited() && Date.now() < deadline; )
            await new Promise(done => setTimeout(done, 20));
          assert(childExited(), 'the interrupted updater’s child exited');
          await stopGroupAndWaitGone(record.pid);
          reconcileWorkerPid = undefined;
          const compile = join(reconcileScratch, 'node-compile-cache');
          mkdirSync(compile, { recursive: true, mode: 0o700 });
          const ageScratch = ageMs => {
            const stamp = new Date(Date.now() - ageMs);
            for (const name of readdirSync(reconcileScratch, { recursive: true }).reverse())
              utimesSync(join(reconcileScratch, name), stamp, stamp);
            utimesSync(reconcileScratch, stamp, stamp);
          };
          // A different installation may run collection while the original update journal remains.
          const otherPrefix = join(root, 'other-prefix');
          mkdirSync(otherPrefix, { mode: 0o700 });
          env.npm_config_prefix = otherPrefix;
          env.COTAL_HOME = join(root, 'other-cotal');
          mkdirSync(env.COTAL_HOME, { mode: 0o700 });
          env.npm_config_fetch_retries = '0';
          disconnected = true;
          ageScratch(23 * 60 * 60_000);
          const whileYoung = await run(process.execPath, [entry, 'update', '--self'], 60000);
          assert.equal(whileYoung.code, 0, whileYoung.output);
          assert(existsSync(npmCache), `populated reconciliation cache left by SIGKILL is kept while younger than 24 hours:\n${whileYoung.output}`);
          ageScratch(25 * 60 * 60_000);
          const collected = await run(process.execPath, [entry, 'update', '--self'], 60000);
          assert.equal(collected.code, 0, collected.output);
          if (existsSync(reconcileScratch))
            assert.fail(`interrupted reconciliation scratch remained after 25 hours: ${readdirSync(reconcileScratch, { recursive: true }).join(', ')}\n${collected.output}`);
          return { scenario, code: collected.code, output: collected.output };
        } else {
          process.kill(record.pid, 'SIGKILL');
          const result = await first;
          assert.equal(result.code, 1, result.output);
          const evidence = JSON.parse(readFileSync(marker, 'utf8'));
          assert.equal(evidence.phase, 'ambiguous');
          assert.equal(evidence.custody?.pid, record.pid);
          assert.throws(() => process.kill(record.pid, 0), { code: 'ESRCH' });
        }
      }
      assert.throws(() => process.kill(record.owner, 0), { code: 'ESRCH' });
    }
    if (scenario === 'cache' && process.platform === 'linux') {
      cacheWorker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: childEnv, detached: true, stdio: 'ignore' });
      await once(cacheWorker, 'spawn');
    }
    const scratchFixtures = scenario === 'cache' ? reconciliationScratch(join(root, 'tmp'), cacheWorker?.pid) : undefined;
    if (lifecycle) env.PATH = lifecycle.path;
    if (plain) Object.assign(env, { FORCE_COLOR: '1', npm_config_progress: 'true', npm_config_color: 'true' });
    const updates = await Promise.all(Array.from({ length: scenario === 'concurrent' ? 2 : 1 }, () => run(lifecycle?.node ?? process.execPath, [entry, 'update', '--self', ...(plain ? ['--plain'] : [])], 660000)));
    const update = updates[0];
    if (interrupt) {
      checkNpmrc();
      return { scenario, code: update.code, signal: update.signal };
    }
    if (abandoned) await abandoned;
    const waitLine = "Waiting for another updater to release npm's global root";
    for (const result of updates) assert.doesNotMatch(result.output, /Reserving npm's global root/);
    if (scenario === 'concurrent') {
      for (const result of updates) assert.equal(result.code, 0, result.output);
      assert.equal(updates.filter(result => /installed globally and reconciled/.test(result.output)).length, 1, 'only one updater replaces the global package');
      assert(updates.some(result => /rechecking the installed CLI/.test(result.output)), JSON.stringify(updates));
      const installer = updates.find(result => /installed globally and reconciled/.test(result.output));
      const waiter = updates.find(result => /rechecking the installed CLI/.test(result.output));
      assert(!installer.output.includes(waitLine), installer.output);
      assert.equal(waiter.output.split(waitLine).length - 1, 1, waiter.output);
    } else {
      assert(!update.output.includes(waitLine), update.output);
    }
    const elapsedMs = Date.now() - started;
    const selected = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version;
    if (extensionMissing) {
      assert(missing > 0, 'the installed connector was initially absent at the selected release');
      assert.match(update.output, /Waiting for .*connector-hermes@99\.0\.0/);
      assert.deepEqual(installedAtWait, originalInstallation);
    }
    if (scenario === 'staging-killed') {
      assert.equal(update.code, 0, update.output);
      assert.match(update.output, /recovery snapshot saved/);
      assert.match(update.output, /cotal-ai@99\.0\.0 in use and reconciled/);
      assert.equal(existsSync(marker), false);
      assert.equal(existsSync(join(root, 'bus-called')), false, 'exact child custody needs no native user manager query');
      assert(!existsSync(abandonedStagingCache), 'the successful retry removes the abandoned staging cache');
      assert(!existsSync(dirname(abandonedStagingCache)), 'the successful retry removes the abandoned staging scratch');
      assert(existsSync(unrecordedStagingCache), 'the successful retry leaves unrecorded staging caches alone');
      const current = await run(process.execPath, [entry, '--version'], 60000);
      assert.match(current.output, /cotal-ai 99\.0\.0/);
    } else if (closureKilled) {
      assert.equal(closureSignal, 'SIGKILL', `the real dependency-check child was killed: ${update.output}`);
      assert.equal(update.code, 1, update.output);
      assert.match(update.output, /npm dependency check was terminated by SIGKILL/);
      assert.match(update.output, /No installed packages were replaced\. Run `cotal update --self` again\./);
      assert.doesNotMatch(update.output, /registry access failed|still reaching the registry|again in a few minutes/);
    } else if (closureNoSpace) {
      assert.equal(update.code, 1, update.output);
      assert.match(update.output, /installed extension dependency closure is unavailable:[\s\S]*npm error code ENOSPC/);
      assert.match(update.output, /No global install was attempted\. Free space on the temporary filesystem, then run `cotal update --self` again\./);
      assert.doesNotMatch(update.output, /registry access|still reaching the registry|again in a few minutes/);
    } else if (scenario === 'closed-scope') {
      assert.equal(update.code, 1, update.output);
      assert.match(update.output, /metadata for @cotal-ai\/cli@99\.0\.0 is unavailable.*ECONNREFUSED/);
      assert.match(update.output, /@cotal-ai:registry.*\.npmrc/);
      assert.doesNotMatch(update.output, /still reaching|in a few minutes|Waiting for cotal-ai/);
      assert(elapsedMs < 60000, `registry failure does not enter the propagation wait: ${elapsedMs}`);
    } else if (dateFiltered) {
      assert.equal(update.code, 1, update.output);
      assert(elapsedMs < 60000, `date exclusions must not wait for propagation: ${elapsedMs}`);
      assert.match(update.output, /min-release-age.*before/);
      assert.doesNotMatch(update.output, /Waiting for cotal-ai|Keeping cotal-ai|still reaching the registry|again in a few minutes/);
      assert.equal(readFileSync(join(home, '.npmrc'), 'utf8'), filterConfig);
      assert.equal(missing, 0, 'npm excludes the release before downloading its archive');
    } else if (offline) {
      console.log(JSON.stringify({ scenario, ...update, elapsedMs }));
      assert(disconnected, 'registry connectivity was cut after the selected update progress');
      assert.equal(update.code, 0, update.output);
      assert.match(update.output, /The registry cannot be reached; nothing was changed\./);
      assert.doesNotMatch(update.output, /npm error|update preflight failed|still reaching|staged pre-install check refused/);
    } else if (versionNamedNode) {
      assert.equal(update.code, 0, update.output);
      assert.equal(selected, target);
      assert.match(update.output, /installed globally and reconciled/);
      const launcher = join(prefix, 'bin/cotal');
      assert.equal(readlinkSync(launcher), '../lib/node_modules/cotal-ai/dist/cotal-npm', update.output);
      assert(readFileSync(join(packageRoot, 'dist/cotal-npm'), 'utf8').includes(`  node='${lifecycle.node}'`), 'postinstall pinned the version-named Node');
      assert.equal((await run(launcher, [], 60000)).code, 0, 'installed launcher runs without node on PATH');
      await assertLifecycleExtension(run, lifecycle, entry, root);
    } else if (scenario === 'corepack') {
      assert.equal(update.code, 0, update.output);
      assert.equal(selected, target);
      assert.match(update.output, /installed globally and reconciled/);
      assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager, 'pnpm@11.0.0');
    } else if (scenario === 'concurrent') {
      assert.equal(selected, target);
    } else if (scenario === 'extension-unavailable') {
      assert.equal(update.code, 1, update.output);
      assert(elapsedMs >= 600000 && elapsedMs < 660000, `real wait bound: ${elapsedMs}`);
      assert.match(update.output, /connector-hermes@99\.0\.0 is not yet available.*No global install was attempted.*run `cotal update --self` again in a few minutes/);
      assert.doesNotMatch(update.output, /Correct the reported failure/);
      assert.deepEqual(readInstallation(), originalInstallation);
    } else if (secretFailure) {
      assert(!update.output.includes(fixtureToken), 'fixture token leaked in CLI output');
      assert.notEqual(update.code, 0);
      assert.match(update.output, /fixture stderr \[redacted\]/);
      assert.equal(selected, previous);
      checkNpmrc();
    } else if (extensionPeers) {
      if (globalConfig) assert(!update.output.includes(fixtureToken), 'fixture token leaked in CLI output');
      assert.equal(update.code, 0, update.output);
      if (globalConfig) {
        checkNpmrc();
        assert.match(update.output, /cotal-ai@99\.0\.0 in use and reconciled/);
        const active = await run(process.execPath, [entry, '--version'], 60000);
        assert.equal(active.code, 0, active.output);
        assert.match(active.output, /^cotal-ai 99\.0\.0\b/);
        assert(!existsSync(join(home, '.npm')), 'self-update does not create a default npm cache');
        assert(requests.some(request => request.path === `/${target}.tgz` && request.staging), 'staged CLI npm uses the same configured registry');
      } else {
        assert.equal(selected, target);
        assert.match(update.output, /installed globally and reconciled/);
      }
      assert(closureStart !== undefined && closureEnd !== undefined);
      const paths = requests.slice(closureStart, closureEnd).map(request => decodeURIComponent(request.path));
      assert(paths.includes(`/${extension}/-/${target}.tgz`), 'preflight downloads the installed extension archive');
      for (const peer of hostPeers) {
        assert(paths.includes(`/${peer}/-/${target}.tgz`), `preflight downloads ${peer} from the selected release`);
        assert(!requests.some(request => decodeURIComponent(request.path) === `/${peer}/-/${newer}.tgz`), `requested ${peer} from another release`);
      }
    } else if (scenario === 'integrity') {
      assert.equal(update.code, 1, update.output);
      assert.doesNotMatch(update.output, /Waiting for cotal-ai|Keeping cotal-ai/);
    } else {
      assert.equal(update.code, 0, update.output);
      if (!reconcileInterrupted && !['reset', 'cache', 'archive-interrupted', 'orphan', 'pending'].includes(scenario)) assert.match(update.output, /Waiting for cotal-ai@99\.0\.0 release archives/);
      if (scenario === 'cache') {
        assert.equal(selected, target, update.output);
        assert.match(update.output, /installed globally and reconciled/);
        assert.doesNotMatch(update.output, /EACCES|sudo chown|root-owned files/);
        assert.equal(statSync(configuredCache).mode & 0o777, 0o500);
        assert.deepEqual(readdirSync(configuredCache), []);
        assert.equal(readFileSync(join(home, '.npmrc'), 'utf8'), `cache=${configuredCache}\n`);
        for (const path of scratchFixtures.expired)
          assert(!existsSync(path), `successful self-update removes expired compile scratch: ${path}`);
        if (scratchFixtures.live) assert(existsSync(scratchFixtures.live), 'a live reconciliation group retains its scratch');
        for (const [path, contents] of scratchFixtures.retained)
          assert(existsSync(path), `ineligible scratch stays: ${path} (${contents.join(', ')})`);
        assert.deepEqual(readdirSync(join(root, 'tmp')).filter(name => name.startsWith('cotal-')).sort(),
          [...scratchFixtures.retained.map(([path]) => basename(path)), ...(scratchFixtures.live ? [basename(scratchFixtures.live)] : [])].sort(),
          'ineligible scratch stays and new update scratch is removed');
        for (const [path, contents] of scratchFixtures.retained)
          assert.deepEqual(readdirSync(path, { recursive: true }).sort(), contents, `ineligible scratch is unchanged: ${path}`);
        if (scratchFixtures.live) {
          await stopGroupAndWaitGone(cacheWorker.pid, cacheWorker);
          cacheWorker = undefined;
          const retry = await run(process.execPath, [entry, 'update', '--self'], 60000);
          assert.equal(retry.code, 0, retry.output);
          assert(!existsSync(scratchFixtures.live), 'the next successful self-update collects scratch after the worker exits');
        }
        assert(requests.some(request => decodeURIComponent(request.path).startsWith(`/${extension}`)), 'the installed extension closure was downloaded');
      } else if (scenario === 'archive-interrupted') {
        assert.equal(selected, target, update.output);
        assert.equal(existsSync(abandonedCache), false, 'retry removes the recorded orphan cache');
        assert(!existsSync(dirname(abandonedCache)), 'retry removes the abandoned scratch and its compile cache');
        assert(existsSync(unrecordedCache), 'retry does not infer custody from a directory name');
        assert(!existsSync(legacyScratch), 'retry removes compile-only scratch without custody files');
        for (const path of retainedScratch) assert(existsSync(path), `retry preserves ineligible scratch: ${path}`);
      } else if (reconcileInterrupted || ['orphan', 'pending'].includes(scenario)) {
        assert.equal(selected, target, update.output);
        assert.match(update.output, /installed globally and reconciled/);
        assert.equal(existsSync(join(prefix, 'lib/node_modules/.cotal-update-child')), false);
      } else if (scenario === 'reset') {
        assert.equal(selected, target);
        assert.match(update.output, /installed globally and reconciled/);
        assert.match(update.output, /fixture reconciled with writable temporary directory/);
        assert.equal(existsSync(env.TMPDIR), false, 'update does not create the unavailable caller TMPDIR');
        assert(missing >= 2 && elapsedMs < 60000, `bounded transient retry: ${elapsedMs}`);
      } else if (scenario === 'arrives') {
        assert.equal(selected, target);
        assert.match(update.output, /installed globally and reconciled/);
        assert.match(update.output, /^fixture reconciliation output: true$/m);
        assert(!update.output.includes('\x1b'), update.output);
        assert(elapsedMs >= 15000 && missing >= 2);
      } else {
        assert.match(update.output, /Keeping cotal-ai@/);
        assert(elapsedMs >= 600000 && elapsedMs < 660000, `real wait bound: ${elapsedMs}`);
      }
    }
    if (!versionNamedNode && !reconcileInterrupted && !globalConfig && !['arrives', 'reset', 'cache', 'archive-interrupted', 'orphan', 'pending', 'staging-killed', 'concurrent', 'extension-peers', 'extension-arrives', 'corepack'].includes(scenario)) {
      assert.equal(selected, previous);
      assert.deepEqual(readFileSync(join(packageRoot, 'dist/cotal.js')), before);
      assert.equal(readFileSync(join(packageRoot, 'preserve'), 'utf8'), 'unchanged');
    }
    if (scenario === 'closed-scope') {
      rmSync(join(home, '.npmrc'));
      armed = false;
      const retry = await run(process.execPath, [entry, 'update', '--self'], 60000);
      assert.equal(retry.code, 0, retry.output);
      assert.match(retry.output, /installed globally and reconciled/);
      assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, target);
    }
    const recovery = join(root, 'cotal/update-recovery.json');
    assert.equal(existsSync(recovery) ? JSON.parse(readFileSync(recovery, 'utf8')) : null, null);
    let retry;
    if (dateFiltered || closureKilled || closureNoSpace) {
      if (dateFiltered) writeFileSync(join(home, '.npmrc'), '');
      if (closureNoSpace) env.PATH = originalPath;
      retry = await run(process.execPath, [entry, 'update', '--self'], 60000);
      assert.equal(retry.code, 0, retry.output);
      assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, target);
      assert.match(retry.output, /installed globally and reconciled/);
    }
    if (offline && scenario !== 'offline-staging' && scenario !== 'offline-closure') {
      disconnected = armed = false;
      const retry = await run(process.execPath, [entry, 'update', '--self'], 60000);
      assert.equal(retry.code, 0, retry.output);
      assert.match(retry.output, /installed globally and reconciled/);
      assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, target);
    }
    return { scenario, code: update.code, ...(scenario === 'concurrent' ? { updates } : {}), elapsedMs, selected, missing, requests, output: update.output, ...(retry ? { retry } : {}) };
  } finally {
    clearInterval(trickle);
    if (reconcileOrphan || ptyPhase) {
      writeFileSync(releaseReconcile, 'finish', { mode: 0o600 });
      await stopGroupAndWaitGone(reconcileWorkerPid);
    }
    if (cacheWorker?.pid) await stopGroupAndWaitGone(cacheWorker.pid, cacheWorker);
    for (const socket of backlog) socket.destroy();
    blackhole?.kill('SIGKILL');
    if (networkChild) { try { process.kill(-networkChild, 'SIGKILL'); } catch {} }
    heldClosure?.end();
    if (pausedClosure) { try { process.kill(-pausedClosure, 'SIGKILL'); } catch {} }
    heldArchive?.end();
    if (pausedArchive) { try { process.kill(pausedArchive, 'SIGCONT'); } catch {} }
    if (orphan) { try { process.kill(orphan, 'SIGCONT'); } catch {} }
    if (interrupted?.exitCode === null && interrupted?.signalCode === null) interrupted.kill('SIGKILL');
    if (abandoned) await abandoned.catch(() => {});
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    if (existsSync(join(root, 'configured-cache'))) chmodSync(join(root, 'configured-cache'), 0o700);
    rmSync(root, { recursive: true, force: true });
  }
}

async function stopGroupAndWaitGone(pid, child) {
  if (!pid) return;
  try { process.kill(-pid, 'SIGKILL'); } catch {}
  try { process.kill(-pid, 'SIGCONT'); } catch {}
  try { process.kill(pid, 'SIGKILL'); } catch {}
  try { process.kill(pid, 'SIGCONT'); } catch {}
  if (child && child.exitCode === null && child.signalCode === null) await once(child, 'exit');
  const gone = () => {
    let groupAlive = true;
    try { process.kill(-pid, 0); }
    catch (error) { if (error.code === 'ESRCH') groupAlive = false; }
    if (!groupAlive) {
      try { process.kill(pid, 0); }
      catch (error) { if (error.code === 'ESRCH') return true; }
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        return /^[ZX] /.test(stat.slice(stat.lastIndexOf(') ') + 2));
      } catch (error) {
        return error.code === 'ENOENT' || error.code === 'ESRCH';
      }
    }
    return readdirSync('/proc').every(entry => {
      if (!/^\d+$/.test(entry)) return true;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ', 3);
        return fields[0] === 'Z' || fields[0] === 'X' || (Number(entry) !== pid && Number(fields[2]) !== pid);
      } catch { return true; }
    });
  };
  for (let deadline = Date.now() + 10000; !gone() && Date.now() < deadline; )
    await new Promise(done => setTimeout(done, 20));
  assert(gone(), `process ${pid} exited before removing cell folder`);
}

async function corepackNodeFallbackCell(entry, parent) {
  const root = mkdtempSync(join(parent, 'corepack-node-fallback-'));
  const prefix = join(root, 'prefix'), home = join(root, 'home'), project = join(root, 'project');
  const installed = join(prefix, 'lib/node_modules/cotal-ai'), scripts = join(installed, 'scripts');
  const shims = join(root, 'npm-shims');
  const executable = join(prefix, 'bin/cotal');
  const exe = join(installed, 'dist/cotal.js');
  const version = JSON.parse(readFileSync(join(repo, 'bin/package.json'), 'utf8')).version;
  const env = { ...childEnv, HOME: home, COTAL_HOME: join(home, '.cotal'), XDG_CONFIG_HOME: join(home, 'config'),
    XDG_RUNTIME_DIR: join(root, 'runtime'), TMPDIR: join(root, 'tmp'), npm_config_cache: join(root, 'cache'),
    COREPACK_HOME: join(root, 'corepack-cache'), COREPACK_DEFAULT_TO_LATEST: '0', COREPACK_NPM_REGISTRY: 'https://registry.npmjs.org',
    COTAL_TELEMETRY: 'off', DO_NOT_TRACK: '1', COTAL_NO_UPDATE_CHECK: '1', COTAL_SKIP_CONNECTOR_SEED: '1' };
  delete env.NODE_OPTIONS;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name: 'cotal-ai', 'dist-tags': { latest: version }, versions: { [version]: { name: 'cotal-ai', version } } }));
  });
  const run = (file, args) => new Promise((resolveRun, reject) => {
    let output = '';
    const child = spawn(file, args, { cwd: project, env, timeout: 120_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('close', code => resolveRun({ code, output }));
  });
  const ok = async (file, args) => {
    const result = await run(file, args);
    assert.equal(result.code, 0, `${file} ${args.join(' ')}\n${result.output}`);
    return result.output;
  };
  try {
    for (const dir of [home, project, shims, scripts, dirname(executable), env.TMPDIR, env.XDG_RUNTIME_DIR])
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tools = join(root, 'tools');
    const install = (dir, pkg) => ok('npm', ['install', '--registry=https://registry.npmjs.org', '--no-audit', '--no-fund', '--prefix', dir, pkg]);
    for (const nodeVersion of ['22.10.0', '22.11.0', '24.21.0']) await install(join(tools, nodeVersion), `node@${nodeVersion}`);
    await install(tools, 'corepack@0.34.5');
    const [active, recorded, compatible] = ['22.10.0', '22.11.0', '24.21.0'].map(v => join(tools, v, 'node_modules/node/bin/node'));
    const corepack = join(tools, 'node_modules/corepack');
    await ok(compatible, [join(corepack, 'dist/corepack.js'), 'install', '--global', 'npm@12.2.3']);
    await ok(compatible, [join(corepack, 'dist/corepack.js'), 'enable', '--install-directory', shims, 'npm']);

    cpSync(dirname(entry), join(installed, 'dist'), { recursive: true });
    cpSync(join(repo, 'bin/package.json'), join(installed, 'package.json'));
    symlinkSync(join(repo, 'bin/node_modules'), join(installed, 'node_modules'));
    symlinkSync(exe, executable);
    const pin = join(scripts, 'pin-npm-node.cjs');
    cpSync(join(repo, 'bin/scripts/pin-npm-node.cjs'), pin);
    await ok(recorded, [pin]);
    assert(readFileSync(join(installed, 'dist/cotal-npm'), 'utf8').includes(`  node='${recorded}'`));
    const seed = join(env.XDG_CONFIG_HOME, 'cotal', 'seed');
    mkdirSync(seed, { recursive: true, mode: 0o700 });
    writeFileSync(join(seed, 'authority.json'), JSON.stringify({ everSeeded: ['claude', 'opencode', 'codex', 'hermes', 'jcode', 'pi', 'web'] }));
    writeFileSync(join(seed, 'witness.json'), JSON.stringify({ initialized: true, firstGeneration: version }));
    writeFileSync(join(seed, 'stamp.json'), JSON.stringify({ generation: version }));
    env.PATH = [dirname(executable), shims, ...[active, recorded, compatible].map(dirname), '/usr/bin', '/bin'].join(delimiter);
    env.npm_config_prefix = prefix;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    env.npm_config_registry = `http://127.0.0.1:${server.address().port}/`;
    env.NO_PROXY = '127.0.0.1';

    const npm = join(corepack, 'dist/npm.js');
    const args = ['view', 'cotal-ai@latest', 'version', '--json'];
    assert.match(await ok(recorded, [npm, '--version']), /12\.2\.3/);
    const incompatible = await run(recorded, [npm, ...args]);
    assert.notEqual(incompatible.code, 0);
    assert.match(incompatible.output, /ERR_REQUIRE_ESM/);
    assert.deepEqual(requests, [], 'the recorded Node cannot reach the registry through the selected npm');
    assert.equal((await ok('node', ['--version'])).trim(), 'v22.10.0');
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = requests.length;
      const output = await ok(executable, ['update', '--self']);
      assert.match(output, /Registry latest:/);
      assert.deepEqual(requests.slice(before), ['/cotal-ai'], 'npm reaches the registry without changing the caller Node');
    }
    assert.match(await ok(executable, ['status']), /Node v22\.10\.0/);
    return { scenario: 'corepack-node-fallback', cotal: version, node: '22.10.0', npm: '12.2.3', registryLookups: requests.length };
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise(done => server.close(done));
    rmSync(root, { recursive: true, force: true });
  }
}

async function globalConfigExtensionCell(setting, interrupt, expectProjection) {
  const root = mkdtempSync(join(tmpdir(), 'global-config-ext-'));
  const scoped = setting === 'scoped-auth', tls = setting === 'cafile' || setting === 'strict-ssl';
  const name = scoped ? '@fixture/global-config-extension' : 'global-config-extension-fixture', version = '1.0.0';
  const token = scoped || interrupt ? randomBytes(20).toString('hex') : undefined;
  const home = join(root, 'home'), prefix = join(root, 'npm prefix'), config = join(root, 'config');
  const tmp = join(root, 'tmp'), source = join(root, 'package'), cache = join(root, 'read-only cache');
  const ext = join(config, 'cotal', 'extensions');
  const manifest = { name, version, main: 'index.mjs', peerDependencies: { '@cotal-ai/core': '*' } };
  const requests = [], proxied = [];
  let registry, bytes;
  const serve = (req, res) => {
    if (scoped && req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    const path = decodeURIComponent(req.url);
    requests.push(path);
    if (path === `/${name}.tgz`) return res.end(bytes);
    if (path !== `/${name}`) return res.writeHead(404).end();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name, 'dist-tags': { latest: version }, versions: { [version]: { ...manifest, dist: {
      tarball: `${registry}/${name}.tgz`, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    } } } }));
  };
  const proxy = createServer((req, res) => {
    const url = URL.parse(req.url);
    if (req.method !== 'GET' || url?.origin !== registry) return res.writeHead(403).end();
    proxied.push(url.pathname);
    const upstream = request(url, reply => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
    upstream.on('error', () => res.destroy());
    upstream.end();
  });
  const tunnels = new Set();
  proxy.on('connect', (req, socket, head) => {
    if (req.url !== new URL(registry).host) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    proxied.push('CONNECT');
    tunnels.add(socket);
    const upstream = connect(new URL(registry).port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.once('close', () => { tunnels.delete(socket); upstream.destroy(); });
  });
  let server, interruptNpm;
  const env = Object.fromEntries(Object.entries(childEnv).filter(([key]) => !/^(?:npm_config_|(?:https?_proxy|all_proxy|no_proxy|node_extra_ca_certs|node_tls_reject_unauthorized)$)/i.test(key)));
  Object.assign(env, { HOME: home, COTAL_HOME: join(root, 'cotal'), XDG_CONFIG_HOME: config, TMPDIR: tmp,
    DO_NOT_TRACK: '1', COTAL_SKIP_CONNECTOR_SEED: '1', npm_config_fetch_retries: '0', npm_config_update_notifier: 'false',
    HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' });
  const run = async (...args) => {
    const child = spawn(process.execPath, [join(repo, 'bin/dist/cotal.js'), 'ext', ...args], { cwd: home, env, timeout: 60_000 });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    if (interruptNpm && args[0] === 'remove') return { ...await interruptNpm(child, () => output), output };
    const [code] = await once(child, 'close');
    return { code, output };
  };
  try {
    for (const dir of [home, join(prefix, 'etc'), tmp, source]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    mkdirSync(cache, { mode: 0o500 });
    writeFileSync(join(source, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(source, 'index.mjs'), `import { registry } from '@cotal-ai/core'; registry.register({ kind: 'command', name: 'global-config-extension-fixture', summary: 'Fixture command', run() {} });`);
    const archive = join(root, 'fixture.tgz');
    assert.equal(spawnSync('tar', ['-czf', archive, '-C', root, 'package'], { env }).status, 0);
    bytes = readFileSync(archive);
    const cert = join(root, 'ca.pem'), key = join(root, 'loopback.key');
    if (tls) {
      const config = join(root, 'loopback.cnf');
      writeFileSync(config, '[req]\nprompt=no\ndistinguished_name=subject\nx509_extensions=loopback\n[subject]\nCN=127.0.0.1\n[loopback]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
      const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-config', config, '-keyout', key, '-out', cert], { env, encoding: 'utf8' });
      assert.equal(generated.status, 0, generated.error?.message ?? generated.stderr);
    }
    server = tls ? createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, serve) : createServer(serve);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    registry = `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}`;
    writeFileSync(join(home, '.npmrc'), `prefix=${prefix}\n`);
    const npmrc = join(prefix, 'etc/npmrc');
    let contents = `registry=${registry}/\n${setting === 'cache' ? `cache=${cache}\n` : 'global=true\npackage-lock=false\nsave=false\n'}`;
    if (scoped) contents = `registry=http://127.0.0.1:1/\n@fixture:registry=${registry}/\n//${new URL(registry).host}/:_authToken=${token}\n`;
    if (interrupt) {
      contents += `//${new URL(registry).host}/:_authToken=${token}\n`;
      if (!expectProjection) writeFileSync(join(home, '.npmrc'), `prefix=${prefix}\nregistry=${registry}/\n`);
      interruptNpm = holdNpmForInterrupt(root, env, interrupt, token, expectProjection);
    }
    if (setting === 'cafile') contents += `cafile=${cert}\n`;
    if (setting === 'strict-ssl') contents += 'strict-ssl=false\n';
    if (setting === 'proxy') {
      delete env.NO_PROXY;
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      contents += `proxy=http://127.0.0.1:${proxy.address().port}\n`;
    }
    if (setting === 'default') env.npm_config_registry = registry;
    else writeFileSync(npmrc, contents);
    const added = await run('add', name);
    if (token) assert(!added.output.includes(token), 'fixture token leaked in extension output');
    assert.equal(added.code, 0, added.output);
    assert(requests.includes(`/${name}.tgz`), 'extension install fetched through the fixture registry');
    if (setting === 'proxy') assert(proxied.includes(`/${name}.tgz`) || proxied.includes('CONNECT'), 'extension install used the configured proxy');
    const dependency = file => JSON.parse(readFileSync(join(ext, file), 'utf8'));
    assert(dependency('package.json').dependencies[name] && dependency('package-lock.json').packages[''].dependencies[name]);
    const removed = await run('remove', name);
    if (interrupt) {
      assert(readFileSync(npmrc, 'utf8') === contents, 'original npmrc is unchanged');
      assert(existsSync(join(ext, 'node_modules', name)), 'interrupted removal did not remove the package');
      return { scenario: `global-config-interrupt-remove-${interrupt.signal}`, code: removed.code, signal: removed.signal };
    }
    assert.equal(removed.code, 0, removed.output);
    assert(!existsSync(join(ext, 'node_modules', name)), 'removal changes the project, not the global tree');
    assert(!dependency('package.json').dependencies?.[name] && !dependency('package-lock.json').packages['']?.dependencies?.[name]);
    if (setting === 'cache') assert.deepEqual(readdirSync(cache), []);
    if (setting !== 'default') assert.equal(readFileSync(npmrc, 'utf8'), contents);
    return { scenario: `global-config-ext-${setting}`, requests };
  } finally {
    for (const socket of tunnels) socket.destroy();
    proxy.closeAllConnections();
    if (proxy.listening) await new Promise(done => proxy.close(done));
    server?.closeAllConnections();
    if (server?.listening) await new Promise(done => server.close(done));
    if (existsSync(cache)) chmodSync(cache, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
}

function buildLinuxShRedirector(root) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    return { exe: undefined, why: `ptrace /bin/sh redirector requires linux/x64, running on ${process.platform}/${process.arch}` };
  }
  const src = join(root, 'sh-redirect.c'), exe = join(root, 'sh-redirect');
  writeFileSync(src, [
    '#define _GNU_SOURCE',
    '#include <errno.h>', '#include <fcntl.h>', '#include <signal.h>', '#include <stdio.h>', '#include <stdlib.h>', '#include <string.h>',
    '#include <sys/ptrace.h>', '#include <sys/syscall.h>', '#include <sys/uio.h>', '#include <sys/user.h>', '#include <sys/wait.h>', '#include <unistd.h>',
    '#ifndef PTRACE_O_EXITKILL',
    '#define PTRACE_O_EXITKILL 0x00100000',
    '#endif',
    'static void rewrite_sh(pid_t pid, const char *alt, const char *log_path) {',
    '  struct user_regs_struct regs;',
    '  if (ptrace(PTRACE_GETREGS, pid, 0, &regs) != 0) return;',
    '  if ((long)regs.orig_rax != SYS_execve || (long)regs.rax != -ENOSYS) return;',
    '  char buf[16] = {0};',
    '  struct iovec loc = { buf, sizeof(buf) - 1 }, rem = { (void *)regs.rdi, sizeof(buf) - 1 };',
    '  if (process_vm_readv(pid, &loc, 1, &rem, 1, 0) <= 0 || strcmp(buf, "/bin/sh") != 0) return;',
    '  size_t len = strlen(alt) + 1;',
    '  unsigned long dst = (regs.rsp - 256 - len) & ~0xful;',
    '  for (size_t off = 0; off < len; off += sizeof(long)) {',
    '    long w = 0; size_t n = len - off < sizeof(long) ? len - off : sizeof(long);',
    '    memcpy(&w, alt + off, n);',
    '    if (ptrace(PTRACE_POKEDATA, pid, (void *)(dst + off), (void *)w) != 0) return;',
    '  }',
    '  regs.rdi = dst;',
    '  if (ptrace(PTRACE_SETREGS, pid, 0, &regs) == 0) {',
    '    if (log_path && log_path[0]) {',
    '      int fd = open(log_path, O_WRONLY | O_CREAT | O_APPEND, 0600);',
    '      if (fd >= 0) { ssize_t ig = write(fd, alt, strlen(alt)); ig = write(fd, "\\n", 1); (void)ig; close(fd); }',
    '    }',
    '    const char *pid_log = getenv("SMOKE_SH_PID_LOG");',
    '    if (pid_log && pid_log[0]) {',
    '      int fd = open(pid_log, O_WRONLY | O_CREAT | O_APPEND, 0600);',
    '      if (fd >= 0) { dprintf(fd, "%d %s\\n", (int)pid, alt); close(fd); }',
    '    }',
    '  }',
    '}',
    'int main(int argc, char **argv) {',
    '  if (argc < 4) return 2;',
    '  const char *alt = argv[1], *log_path = argv[2];',
    '  pid_t child = fork();',
    '  if (child == 0) { if (ptrace(PTRACE_TRACEME, 0, 0, 0) < 0) _exit(126); raise(SIGSTOP); execvp(argv[3], argv + 3); _exit(127); }',
    '  int st = 0;',
    '  if (child < 0 || waitpid(child, &st, 0) < 0 || !WIFSTOPPED(st)) return 126;',
    '  long opts = PTRACE_O_TRACESYSGOOD | PTRACE_O_TRACEFORK | PTRACE_O_TRACEVFORK | PTRACE_O_TRACECLONE | PTRACE_O_TRACEEXEC | PTRACE_O_EXITKILL;',
    '  if (ptrace(PTRACE_SETOPTIONS, child, 0, opts) < 0) { kill(child, SIGKILL); waitpid(child, &st, 0); return 126; }',
    '  ptrace(PTRACE_SYSCALL, child, 0, 0);',
    '  int code = 1;',
    '  for (;;) {',
    '    pid_t p = waitpid(-1, &st, __WALL);',
    '    if (p < 0) { if (errno == EINTR) continue; break; }',
    '    if (WIFEXITED(st)) { if (p == child) code = WEXITSTATUS(st); continue; }',
    '    if (WIFSIGNALED(st)) { if (p == child) code = 128 + WTERMSIG(st); continue; }',
    '    int sig = WSTOPSIG(st);',
    '    if (((unsigned)st >> 16) != 0) { ptrace(PTRACE_SYSCALL, p, 0, 0); continue; }',
    '    if (sig == (SIGTRAP | 0x80)) { rewrite_sh(p, alt, log_path); ptrace(PTRACE_SYSCALL, p, 0, 0); continue; }',
    '    if (sig == SIGSTOP) { ptrace(PTRACE_SETOPTIONS, p, 0, opts); ptrace(PTRACE_SYSCALL, p, 0, 0); continue; }',
    '    ptrace(PTRACE_SYSCALL, p, 0, sig);',
    '  }',
    '  return code;',
    '}',
  ].join('\n'));
  const built = spawnSync('cc', ['-O2', src, '-o', exe], { env: childEnv, encoding: 'utf8' });
  if (built.status === 0) return { exe, why: '' };
  const why = built.error?.code === 'ENOENT' ? 'cc is not on PATH' : `cc exited ${built.status ?? 'null'}: ${(built.stderr || '').trim() || 'build failed'}`;
  return { exe: undefined, why };
}

async function gateEnvCell(entry, parent, scenario = 'gate-env') {
  const root = mkdtempSync(join(parent, 'gate-env-'));
  const previous = JSON.parse(readFileSync(join(repo, 'bin/package.json'), 'utf8')).version;
  const target = '99.0.0', unscopedToken = "-unscoped'\"tokSecret91", scopedToken = "-scoped'\"tokSecret92", proxyPass = 'proxyPassSecret93';
  const sockets = new Set();
  let unscopedServer, scopedServer, proxyServer, unscopedHits = 0, scopedHits = 0, unscopedDenied = 0, scopedDenied = 0, proxyConnects = 0, proxyDenied = 0;
  try {
    for (const dir of ['cotal', 'config', 'tmp', 'runtime', 'payload/package/dist', 'scoped/package'])
      mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
    const cnf = join(root, 'tls.cnf'), key = join(root, 'key.pem'), cert = join(root, 'cert.pem');
    writeFileSync(cnf, '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=CA:TRUE\n');
    const tls = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-config', cnf], { env: childEnv, encoding: 'utf8' });
    assert.equal(tls.status, 0, tls.stderr);
    const archives = new Map();
    const realCliDist = pathToFileURL(join(repo, 'implementations/cli/dist/commands/update.js')).href;
    const realWorkspaceDist = pathToFileURL(join(repo, 'packages/workspace/dist/index.js')).href;
    for (const version of [previous, target]) {
      writeFileSync(join(root, 'payload/package/package.json'), JSON.stringify({
        name: 'cotal-ai', version, type: 'module', bin: { cotal: 'dist/cotal.js' },
        ...(version === target ? { cotalPreinstall: { v: 1, entry: 'dist/preinstall.js' }, dependencies: { '@cotal-ai/cli': target } } : {}),
      }));
      const programBody = version === target ? `
import { existsSync, fstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
if (process.argv[2] === "--version") {
  console.log("cotal-ai ${version}");
  process.exit(0);
}
if (process.argv[2] === "update") {
  const { executeUpdate, updateRuntime } = await import(${JSON.stringify(realCliDist)});
  const { inspectGlobalUpdateChild } = await import(${JSON.stringify(realWorkspaceDist)});
  const reportPath = process.env.SMOKE_RECONCILE_BINDING_REPORT;
  const globalRoot = join(process.env.npm_config_prefix, "lib/node_modules");
  const custody = process.platform === "linux" ? inspectGlobalUpdateChild(globalRoot) : undefined;
  const openGateFds = [];
  for (const fd of [3, 4]) {
    try { const st = fstatSync(fd); if (st.isFIFO() || st.isSocket()) openGateFds.push(fd); } catch {}
  }
  let reconciled = false;
  const code = await executeUpdate(false, {
    ...updateRuntime,
    env: process.env,
    pid: process.pid,
    parentPid: process.ppid,
    version: () => ${JSON.stringify(version)},
    reconcile: async () => { reconciled = true; },
    refreshConnectors: async () => {},
    refreshClients: async () => [],
    reportRunningManager: async () => "none",
    waitForInstalledGeneration: async () => {},
    extensions: () => [],
    claimUpdatePass: () => () => {},
  });
  if (reportPath) {
    writeFileSync(reportPath, JSON.stringify({
      code,
      reconciled,
      pid: process.pid,
      ppid: process.ppid,
      expectedParent: Number(process.env.COTAL_UPDATE_PARENT),
      custodyPid: custody?.child?.pid ?? null,
      custodyPhase: custody?.child?.phase ?? null,
      hasUnscopedAuth: Object.entries(process.env).filter(([k]) => k.endsWith(":_authToken")).map(([, v]) => v).sort().join("\0") === [${JSON.stringify(unscopedToken)}, ${JSON.stringify(scopedToken)}].sort().join("\0"),
      scopedRegistry: process.env["npm_config_@cotal-ai:registry"] ?? null,
      httpsProxy: process.env["npm_config_https-proxy"] ?? null,
      strictSsl: process.env["npm_config_strict-ssl"] ?? null,
      openGateFds,
      execArgv: process.execArgv,
    }));
  }
  process.exit(code);
}
console.log("cotal-ai ${version}");
` : `console.log('cotal-ai ${version}');\n`;
      writeFileSync(join(root, 'payload/package/dist/cotal.js'), `#!/usr/bin/env node\n${programBody}`, { mode: 0o755 });
      writeFileSync(join(root, 'payload/package/dist/cotal-program.js'), programBody);
      writeFileSync(join(root, 'payload/package/dist/preinstall.js'), `const { nonce, installedEntry } = JSON.parse(process.argv[2]); console.log('COTAL_PREINSTALL_RESULT ' + JSON.stringify({ v: 1, nonce, installedEntry, hostedSpaces: [], occupied: 0, admission: { disposition: 'restart-empty', occupied: 0, hostedSpaces: [] } }));\n`);
      assert.equal(spawnSync('tar', ['-czf', join(root, `${version}.tgz`), '-C', join(root, 'payload'), 'package'], { env: childEnv }).status, 0);
      archives.set(version, readFileSync(join(root, `${version}.tgz`)));
    }
    writeFileSync(join(root, 'scoped/package/package.json'), JSON.stringify({ name: '@cotal-ai/cli', version: target }));
    assert.equal(spawnSync('tar', ['-czf', join(root, 'cli.tgz'), '-C', join(root, 'scoped'), 'package'], { env: childEnv }).status, 0);
    const cliBytes = readFileSync(join(root, 'cli.tgz'));
    const tlsOpts = { key: readFileSync(key), cert: readFileSync(cert) };
    let unscopedOrigin, scopedOrigin;
    unscopedServer = createHttpsServer(tlsOpts, (req, res) => {
      if (req.headers.authorization !== `Bearer ${unscopedToken}`) { unscopedDenied++; return res.writeHead(401).end('unauthorized'); }
      unscopedHits++;
      if (req.url?.endsWith('.tgz')) return res.end(archives.get(req.url.slice(1, -4)));
      if (decodeURIComponent(req.url ?? '') !== '/cotal-ai') return res.writeHead(404).end('not found');
      const versions = Object.fromEntries([...archives].map(([v, bytes]) => [v, {
        name: 'cotal-ai', version: v, bin: { cotal: 'dist/cotal.js' }, ...(v === target ? { dependencies: { '@cotal-ai/cli': target } } : {}),
        dist: { tarball: `${unscopedOrigin}/${v}.tgz`, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` },
      }]));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: 'cotal-ai', 'dist-tags': { latest: target }, versions }));
    });
    scopedServer = createHttpsServer(tlsOpts, (req, res) => {
      if (req.headers.authorization !== `Bearer ${scopedToken}`) { scopedDenied++; return res.writeHead(401).end('unauthorized'); }
      scopedHits++;
      if (req.url === '/cli.tgz') return res.end(cliBytes);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: '@cotal-ai/cli', 'dist-tags': { latest: target }, versions: { [target]: {
        name: '@cotal-ai/cli', version: target,
        dist: { tarball: `${scopedOrigin}/cli.tgz`, integrity: `sha512-${createHash('sha512').update(cliBytes).digest('base64')}` },
      } } }));
    });
    const expectedProxyAuth = `Basic ${Buffer.from(`proxyuser:${proxyPass}`).toString('base64')}`;
    proxyServer = createServer((_, res) => res.writeHead(405).end());
    proxyServer.on('connect', (req, clientSocket, head) => {
      if (req.headers['proxy-authorization'] !== expectedProxyAuth) {
        proxyDenied++;
        clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        return;
      }
      proxyConnects++;
      const [host, port] = (req.url ?? '').split(':');
      const upstream = connect(Number(port), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      for (const s of [clientSocket, upstream]) { sockets.add(s); s.once('close', () => sockets.delete(s)); s.on('error', () => s.destroy()); }
    });
    for (const s of [unscopedServer, scopedServer, proxyServer]) { s.listen(0, '127.0.0.1'); await once(s, 'listening'); }
    const unscopedPort = unscopedServer.address().port, scopedPort = scopedServer.address().port, proxyPort = proxyServer.address().port;
    unscopedOrigin = `https://127.0.0.1:${unscopedPort}`;
    scopedOrigin = `https://127.0.0.1:${scopedPort}`;
    const userrc = join(root, 'user.npmrc'), globalrc = join(root, 'global.npmrc');
    writeFileSync(userrc, ''); writeFileSync(globalrc, '');
    const redirectorInfo = buildLinuxShRedirector(root);
    const redirector = redirectorInfo.exe;
    let wantedShells;
    if (scenario === 'gate-env-dash') {
      wantedShells = ['/bin/dash'];
    } else if (scenario === 'gate-env-bash') {
      wantedShells = ['/bin/bash'];
    } else if (redirector) {
      wantedShells = [];
      for (const sh of ['/bin/dash', '/bin/bash']) {
        if (existsSync(sh)) wantedShells.push(sh);
        else skipCell(`gate-env ${sh}`, `${sh} is not installed on this host`);
      }
      if (wantedShells.length === 0) wantedShells = [undefined];
    } else {
      skipCell('gate-env second-shell redirector matrix', redirectorInfo.why);
      wantedShells = [undefined];
    }
    const waitPidGone = async pid => {
      if (!Number.isSafeInteger(pid) || pid <= 1) return;
      for (let deadline = Date.now() + 5_000; Date.now() < deadline; ) {
        try { process.kill(pid, 0); }
        catch (err) { if (err.code === 'ESRCH') return; }
        await new Promise(done => setTimeout(done, 15));
      }
    };
    const started = Date.now();
    let lastOutput = '';
    for (const shellBin of wantedShells) {
      if (shellBin && !existsSync(shellBin)) {
        skipCell(`gate-env ${shellBin}`, `${shellBin} is not installed on this host`);
        continue;
      }
      if (shellBin && !redirector) {
        skipCell(`gate-env ${shellBin}`, redirectorInfo.why);
        continue;
      }
      const cellDir = mkdtempSync(join(root, 'shell-run-'));
      const prefix = join(cellDir, 'prefix'), home = join(cellDir, 'home'), shLog = join(cellDir, 'sh.log');
      const bindingReportPath = join(cellDir, 'reconcile-binding.json');
      for (const sub of ['prefix', 'home', 'cotal', 'config', 'tmp', 'runtime', 'cache']) mkdirSync(join(cellDir, sub), { recursive: true, mode: 0o700 });
      const env = Object.fromEntries(Object.entries(childEnv).filter(([name]) => !/^(?:npm_config_|(?:https?|all|no)_proxy$|proxy$|node_options$|node_tls_reject_unauthorized$)/i.test(name)));
      Object.assign(env, {
        HOME: home, COTAL_HOME: join(cellDir, 'cotal'), XDG_CONFIG_HOME: join(cellDir, 'config'), TMPDIR: join(cellDir, 'tmp'), XDG_RUNTIME_DIR: join(cellDir, 'runtime'),
        npm_config_prefix: prefix, npm_config_cache: join(cellDir, 'cache'), npm_config_userconfig: userrc, npm_config_globalconfig: globalrc,
        npm_config_registry: `${unscopedOrigin}/`, [`npm_config_//127.0.0.1:${unscopedPort}/:_authToken`]: unscopedToken,
        'npm_config_@cotal-ai:registry': `${scopedOrigin}/`, [`npm_config_//127.0.0.1:${scopedPort}/:_authToken`]: scopedToken,
        'npm_config_strict-ssl': 'false', 'npm_config_https-proxy': `http://proxyuser:${proxyPass}@127.0.0.1:${proxyPort}`,
        npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
        SMOKE_RECONCILE_BINDING_REPORT: bindingReportPath,
        COTAL_SKIP_CONNECTOR_SEED: '1', COTAL_TELEMETRY: 'off', DO_NOT_TRACK: '1', COTAL_NO_UPDATE_CHECK: '1',
      });
      const run = (file, args) => new Promise((done, reject) => {
        let output = '';
        const child = spawn(file, args, { cwd: cellDir, env, timeout: 120_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
        const pid = child.pid;
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        child.once('error', reject);
        child.once('close', code => waitPidGone(pid).then(() => done({ code, output })));
      });
      const initial = await run('npm', ['install', '-g', `cotal-ai@${previous}`]);
      assert.equal(initial.code, 0, initial.output);
      const packageRoot = join(prefix, 'lib/node_modules/cotal-ai');
      cpSync(dirname(entry), join(packageRoot, 'dist'), { recursive: true });
      cpSync(join(repo, 'bin/package.json'), join(packageRoot, 'package.json'));
      symlinkSync(join(repo, 'bin/node_modules'), join(packageRoot, 'node_modules'), 'dir');
      const installedEntry = join(packageRoot, 'dist/cotal.js');
      unscopedHits = scopedHits = proxyConnects = unscopedDenied = scopedDenied = proxyDenied = 0;
      const update = shellBin && redirector
        ? await run(redirector, [shellBin, shLog, process.execPath, installedEntry, 'update', '--self'])
        : await run(process.execPath, [installedEntry, 'update', '--self']);
      lastOutput = update.output;
      assert.equal(update.code, 0, `shell=${shellBin ?? '/bin/sh'}\n${update.output}`);
      assert.match(update.output, /cotal-ai@99\.0\.0 in use and reconciled/);
      assert(existsSync(bindingReportPath), `expected real reconcile child binding report under ${shellBin}`);
      const bindingReport = JSON.parse(readFileSync(bindingReportPath, 'utf8'));
      assert.equal(bindingReport.code, 0, `reconcile executeUpdate code under ${shellBin}: ${JSON.stringify(bindingReport)}`);
      assert.equal(bindingReport.reconciled, true, `reconcile body ran under ${shellBin}`);
      assert.equal(bindingReport.ppid, bindingReport.expectedParent, `reconcile ppid matches CLI updater pid under ${shellBin}`);
      if (process.platform === 'linux') {
        assert.equal(bindingReport.custodyPhase, 'live', `reconcile custody marker live under ${shellBin}`);
        assert.equal(bindingReport.custodyPid, bindingReport.pid, `reconcile custody marker pid matches reconcile pid under ${shellBin}`);
      }
      assert.equal(bindingReport.hasUnscopedAuth, true, `reconcile child preserved auth token env under ${shellBin}`);
      assert.equal(bindingReport.scopedRegistry, `${scopedOrigin}/`, `reconcile child preserved @cotal-ai:registry under ${shellBin}`);
      assert.equal(bindingReport.httpsProxy, `http://proxyuser:${proxyPass}@127.0.0.1:${proxyPort}`, `reconcile child preserved https-proxy under ${shellBin}`);
      assert.equal(bindingReport.strictSsl, 'false', `reconcile child preserved strict-ssl under ${shellBin}`);
      assert.deepEqual(bindingReport.openGateFds, [], `reconcile child closed gate fds under ${shellBin}`);
      assert.deepEqual(bindingReport.execArgv, [], `reconcile child stripped gate --import from execArgv under ${shellBin}`);
      assert.equal(unscopedDenied, 0, `unscoped bearer token dropped under ${shellBin}: ${update.output}`);
      assert.equal(scopedDenied, 0, `scoped bearer token dropped under ${shellBin}: ${update.output}`);
      assert.equal(proxyDenied, 0, `proxy credentials dropped under ${shellBin}: ${update.output}`);
      assert(unscopedHits >= 4 && scopedHits >= 2 && proxyConnects >= 6, `expected authed proxied unscoped/scoped traffic under ${shellBin}, got ${JSON.stringify({ unscopedHits, scopedHits, proxyConnects })}`);
      for (const secret of [unscopedToken, scopedToken, proxyPass])
        assert(!update.output.includes(secret), `secret leaked into command output under ${shellBin}`);
      if (shellBin && redirector) {
        const redirected = existsSync(shLog) ? readFileSync(shLog, 'utf8').trim().split('\n').filter(Boolean) : [];
        assert(redirected.length >= 2 && redirected.every(line => line === shellBin), `expected gated /bin/sh execs redirected to ${shellBin}, got ${JSON.stringify(redirected)}`);
      }
      const checkVersion = await run(process.execPath, [installedEntry, '--version']);
      assert.equal(checkVersion.code, 0, checkVersion.output);
      assert.match(checkVersion.output, /cotal-ai 99\.0\.0/);
      await waitPidGone(bindingReport.pid);
    }
    return { scenario, code: 0, elapsedMs: Date.now() - started, selected: target, missing: 0, requests: [], output: lastOutput };
  } finally {
    for (const s of sockets) s.destroy();
    for (const s of [unscopedServer, scopedServer, proxyServer]) {
      s?.closeAllConnections?.();
      if (s?.listening) await new Promise(done => s.close(done));
    }
    rmSync(root, { recursive: true, force: true });
  }
}

async function ptyRealChildHangupCell(entry, parent) {
  const started = Date.now();
  const probe = spawnSync('python3', ['-c', 'import os, pty; m, s = pty.openpty(); os.close(m); os.close(s)'], { env: childEnv, encoding: 'utf8' });
  if (probe.error) {
    assert.fail(`pty-real-child-hangup requires python3 to test controlling-pty hangup, and python3 could not start: ${probe.error.message}`);
  }
  if (probe.status !== 0) {
    const reason = `controlling pty device could not be opened: ${(probe.stderr || `exit ${probe.status}`).trim()}`;
    console.log(`skip pty-real-child-hangup: ${reason}`);
    return { scenario: 'pty-real-child-hangup', skipped: reason, code: null, elapsedMs: Date.now() - started, selected: '', missing: 0, requests: [], output: '' };
  }
  const root = mkdtempSync(join(parent, 'pty-real-child-'));
  const prefix = join(root, 'prefix'), home = join(root, 'home');
  const installed = join(prefix, 'lib/node_modules/cotal-ai');
  const exe = join(installed, 'dist/cotal.js');
  const version = JSON.parse(readFileSync(join(repo, 'bin/package.json'), 'utf8')).version;
  const env = {
    ...childEnv,
    HOME: home,
    COTAL_HOME: join(root, 'cotal'),
    XDG_CONFIG_HOME: join(root, 'config'),
    TMPDIR: join(root, 'tmp'),
    XDG_RUNTIME_DIR: join(root, 'runtime'),
    npm_config_prefix: prefix,
    npm_config_cache: join(root, 'cache'),
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    COTAL_TELEMETRY: 'off',
    DO_NOT_TRACK: '1',
    COTAL_NO_UPDATE_CHECK: '1',
  };
  delete env.NODE_OPTIONS;
  try {
    for (const dir of [home, env.COTAL_HOME, env.XDG_CONFIG_HOME, env.TMPDIR, env.XDG_RUNTIME_DIR, env.npm_config_cache, join(prefix, 'bin'), installed]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const packed = spawnSync(process.execPath, [join(repo, 'bin/scripts/copy-seeded-connectors.mjs')], { cwd: repo, env: childEnv, encoding: 'utf8' });
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    cpSync(dirname(entry), join(installed, 'dist'), { recursive: true });
    cpSync(join(repo, 'bin/package.json'), join(installed, 'package.json'));
    cpSync(join(repo, 'bin/seeded-connectors'), join(installed, 'seeded-connectors'), { recursive: true });
    symlinkSync(join(repo, 'bin/node_modules'), join(installed, 'node_modules'), 'dir');
    chmodSync(exe, 0o755);
    symlinkSync(exe, join(prefix, 'bin/cotal'));
    const seed = join(env.XDG_CONFIG_HOME, 'cotal/seed');
    mkdirSync(seed, { recursive: true, mode: 0o700 });
    for (const file of ['authority.json', 'authority.bak.json']) {
      writeFileSync(join(seed, file), JSON.stringify({ everSeeded: ['claude', 'opencode', 'codex', 'hermes', 'jcode', 'pi', 'web'] }), { mode: 0o600 });
    }
    writeFileSync(join(seed, 'witness.json'), JSON.stringify({ initialized: true, firstGeneration: version }), { mode: 0o600 });
    writeFileSync(join(seed, 'stamp.json'), JSON.stringify({ generation: version }), { mode: 0o600 });
    const extensions = join(env.XDG_CONFIG_HOME, 'cotal/extensions');
    mkdirSync(extensions, { recursive: true, mode: 0o700 });
    writeFileSync(join(extensions, 'extensions.json'), JSON.stringify({ extensions: [{ pkg: 'third-party-ext', version: '1.0.0', spec: 'third-party-ext@1.0.0', commands: [] }] }), { mode: 0o600 });
    const driver = join(root, 'real-child-pty.py');
    const resultFile = join(root, 'real-child-result.json');
    writeFileSync(driver, [
      'import json, os, pty, signal, subprocess, sys',
      'result_file, node_bin, entry_js, target_ver = sys.argv[1:5]',
      'master_fd, slave_fd = pty.openpty()',
      'os.close(master_fd)',
      'err_r, err_w = os.pipe()',
      'child_env = dict(os.environ)',
      'child_env["COTAL_UPDATE_PARENT"] = str(os.getpid())',
      'child_env["COTAL_UPDATE_TARGET_VERSION"] = target_ver',
      'child_env["COTAL_UPDATE_PARENT_WAITS"] = "1"',
      'proc = subprocess.Popen(',
      '    [node_bin, entry_js, "update"],',
      '    stdin=subprocess.DEVNULL,',
      '    stdout=slave_fd,',
      '    stderr=err_w,',
      '    env=child_env,',
      '    start_new_session=True,',
      ')',
      'os.close(slave_fd)',
      'os.close(err_w)',
      'stderr_chunks = []',
      'while True:',
      '    chunk = os.read(err_r, 4096)',
      '    if not chunk:',
      '        break',
      '    stderr_chunks.append(chunk)',
      'os.close(err_r)',
      'rc = proc.wait(timeout=60)',
      'open(result_file, "w").write(json.dumps({',
      '    "code": rc if rc >= 0 else None,',
      '    "signal": signal.Signals(-rc).name if rc < 0 else None,',
      '    "stderr": b"".join(stderr_chunks).decode("utf-8", "replace"),',
      '}))',
    ].join('\n'));
    const ran = spawnSync('python3', [driver, resultFile, process.execPath, exe, version], { cwd: root, env, encoding: 'utf8', timeout: 90_000 });
    assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
    const outcome = JSON.parse(readFileSync(resultFile, 'utf8'));
    assert.equal(outcome.signal, null, outcome.stderr);
    assert.equal(outcome.code, 3, `real built reconcile child reports lost stdout with exit 3 after finishing cleanup:\n${outcome.stderr}`);
    assert.equal(outcome.stderr.split('could not write to stdout').length - 1, 1, outcome.stderr);
    assert.deepEqual(readdirSync(env.TMPDIR).filter(name => name.startsWith('cotal-')), [], 'real built reconcile child held stdout errors through finally and removed its cotal-update-* scratch');
    assert.deepEqual(readdirSync(join(env.XDG_CONFIG_HOME, 'cotal')).filter(name => name.includes('.lock')), [], 'real built reconcile child released its reconcile and mutation locks');
    const emptyPath = mkdtempSync(join(root, 'no-python-'));
    const missingProbe = spawnSync('python3', ['-c', 'pass'], { env: { ...childEnv, PATH: emptyPath }, encoding: 'utf8' });
    assert(missingProbe.error, 'empty PATH reproduces missing python3');
    const missingPythonRun = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), 'pty-real-child-hangup'],
      { cwd: root, env: { ...childEnv, PATH: emptyPath }, encoding: 'utf8', timeout: 15_000 },
    );
    assert.notEqual(missingPythonRun.status, 0, 'missing python3 fails the pty cell instead of skipping');
    assert.match(missingPythonRun.stderr, /requires python3 to test controlling-pty hangup/, missingPythonRun.stderr);
    return { scenario: 'pty-real-child-hangup', code: outcome.code, elapsedMs: Date.now() - started, selected: version, missing: 0, requests: [], output: outcome.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const runInterrupt = scenario => {
    const interrupt = interruptNpmCell(scenario);
    const expectProjection = process.argv[3] !== 'main';
    return interrupt.operation === 'remove' ? globalConfigExtensionCell('interrupt', interrupt, expectProjection)
      : registryArrivalCell({ scenario, expectProjection });
  };
  if (process.argv[2] === 'global-config-shape') {
    const { npmInstallShape } = await import('./npm-install-shape.mjs');
    const baseline = JSON.parse(readFileSync(new URL('./fixtures/npm-install-shape.json', import.meta.url), 'utf8'));
    const result = await npmInstallShape(repo);
    const expected = baseline[result.npm];
    assert(expected, `no unchanged-main install-shape fixture for npm ${result.npm}`);
    assert.equal(result.cells.length, 33);
    for (const [index, cell] of result.cells.entries()) assert.deepEqual(cell, expected[index], `${cell.setting}/${cell.mode} on npm ${result.npm}`);
    emitSentinel({ passed: result.cells.length, failed: 0 });
    process.exit(0);
  }
  const mountPoint = mkdtempSync(join(tmpdir(), 'closure-mount-probe-'));
  let canMount;
  try {
    canMount = process.platform === 'linux' && spawnSync('unshare', ['-Urm', 'mount', '-t', 'tmpfs', '-o', 'size=2m', 'tmpfs', mountPoint], { env: childEnv }).status === 0;
  } finally { rmSync(mountPoint, { recursive: true }); }
  if (!process.argv[2]) {
    if (process.platform === 'win32') skipCell('corepack and gate-env scenarios', 'POSIX only; running on win32');
    if (process.platform !== 'linux') skipCell('Linux signal and custody scenarios', `Linux only; running on ${process.platform}`);
    if (!canMount) skipCell('closure-nospace scenario', process.platform !== 'linux' ? `Linux mount namespace required; running on ${process.platform}` : 'unprivileged tmpfs mount unavailable');
  }
  const selected = process.argv[2] ? [process.argv[2]] : ['arrives', 'unavailable', 'integrity', 'reset', 'cache', 'orphan', 'closed-scope', 'min-release-age', 'before', 'offline-metadata', 'offline-archive', 'offline-closure', 'offline-staging', 'concurrent', 'extension-peers', 'extension-arrives', ...(process.platform !== 'win32' ? ['corepack', 'gate-env'] : []), ...(process.platform === 'linux' ? ['archive-interrupted', 'closure-orphan', 'closure-interrupted', 'closure-gate-env', 'closure-killed', 'pending', 'reconcile-killed', 'reconcile-orphan', 'reconcile-orphan-sigkill', 'pty-install-hangup', 'pty-reconcile-hangup', 'pty-real-child-hangup', 'staging-killed', 'staging-timeout', 'staging-fetch-timeout', 'staging-partial', 'staging-no-accept', 'staging-trickle', 'staging-auto', 'staging-refused', 'config-access-upgrade', 'config-access-auto', 'selection-upgrade', 'selection-rollback'] : []), ...(canMount ? ['closure-nospace'] : [])];
  if (!process.argv[2] && ['linux', 'darwin'].includes(process.platform)) {
    selected.push('global-config', 'global-config-secret-failure', ...['mirror', 'default', 'scoped-auth', 'proxy', 'cafile', 'strict-ssl'].map(setting => `global-config-ext-${setting}`));
    for (const operation of ['closure', 'stage', 'remove']) for (const signal of ['SIGINT', 'SIGTERM'])
      selected.push(`global-config-interrupt-${operation}-${signal}`);
    if (process.getuid?.()) selected.push('global-config-ext-cache');
  }
  let passed = 0;
  for (const scenario of selected) {
    const result = await (interruptNpmCell(scenario) ? runInterrupt(scenario) : scenario.startsWith('global-config-ext-')
      ? globalConfigExtensionCell(scenario.slice('global-config-ext-'.length)) : registryArrivalCell({ scenario }));
    console.log(JSON.stringify(result));
    if (!result.skipped) passed++;
  }
  console.log(`UPDATE REGISTRY ARRIVAL SMOKE OK (${passed} passed, 0 failed; ${skippedCells + selected.length - passed} skipped)`);
  emitSentinel({ passed, failed: 0 });
}
