/** Test-machine smoke. Pass the guarded same-source N and N+1 candidate pack directories. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { candidatePairRegistry } from '../../scripts/candidate-pair-registry.mjs';

const notice = 'Copying the Manager runtime for this release…';
const fallback = 'Manager is starting from the installation because its private runtime could not be prepared:';
const repository = resolve(import.meta.dirname, '../..');
const registry = 'https://registry.npmjs.org/';
const [source, target] = process.argv.slice(2).map(p => resolve(p));
assert(process.platform === 'linux' && source && target, 'run on a disposable Linux host: pnpm smoke:foreground-manager-npm:live N_PACKS N_PLUS_ONE_PACKS');
const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
assert.equal(manifest.source, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim(), 'packs must contain the checked-out smoke revision');
process.umask(0o022);

function fixtureEnvironment(root, prefix) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(COTAL_|XDG_|npm_|NODE_OPTIONS$|NODE_PATH$|HOME$|.*(?:TOKEN|PASSWORD|SECRET|CREDENTIAL).*$)/i.test(key)));
  for (const dir of ['home', 'cfg', 'cache', 'data', 'state', 'run', 'tmp', 'project']) mkdirSync(join(root, dir), { mode: 0o700 });
  for (const name of ['npmrc', 'global-npmrc']) writeFileSync(join(root, name), '', { mode: 0o600 });
  return Object.assign(env, {
    HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'cfg'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'),
    XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: join(root, 'run'), TMPDIR: join(root, 'tmp'), PATH: `${prefix}/bin:${env.PATH}`,
    npm_config_prefix: prefix, npm_config_cache: join(root, 'cache/npm'), npm_config_userconfig: join(root, 'npmrc'),
    npm_config_globalconfig: join(root, 'global-npmrc'), npm_config_registry: registry, npm_config_audit: 'false', npm_config_fund: 'false',
    npm_config_fetch_retries: '0', DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off', NO_COLOR: '1',
  });
}

async function call(program, args, cwd, env) {
  const child = spawn(program, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* It already exited. */ } }, 420_000);
  let out = '', err = '';
  child.stdout.on('data', data => { out += data; });
  child.stderr.on('data', data => { err += data; });
  try {
    const [code] = await once(child, 'close');
    return { code, out, err, command: [program, ...args].join(' ') };
  } finally { clearTimeout(timer); }
}

function ok(result) {
  assert.equal(result.code, 0, `${result.command}\n${result.out}${result.err}`);
  return result;
}

async function loopbackBroker() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = `nats://127.0.0.1:${listener.address().port}`;
  await new Promise(done => listener.close(done));
  return address;
}

function birth(pid) {
  return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ')[19];
}

const versionAt = path => JSON.parse(readFileSync(path, 'utf8')).version;
const identity = row => [row.pid, birth(row.pid), row.instanceId, row.nativeEndpoint.instanceId];
const seatIdentity = row => [row.pid, row.id, row.lifecycleUid, row.instanceId];
const isRunning = row => row?.recordedState === 'running' && row.observedProcess === 'running';

async function runCell(kind) {
  const root = mkdtempSync(join(tmpdir(), 'fg-npm-'));
  const prefix = join(root, 'npm'), cwd = join(root, 'project'), cli = join(prefix, 'bin/cotal');
  const store = join(root, 'home/.cotal/daemon/app-manager-runtimes');
  const installed = join(prefix, 'lib/node_modules/cotal-ai/package.json');
  const env = fixtureEnvironment(root, prefix);
  let pair;
  const scope = ['--space', 'foreground-npm'];
  const run = (...args) => call(cli, args, cwd, env);
  const install = (...args) => call('npm', ['install', '-g', ...args], cwd, env).then(ok);
  const roster = async () => JSON.parse(ok(await run('ps', ...scope, '--json')).out).result.items;
  const launch = name => run('spawn', '--harness', 'pi', '--detach', '--no-events', ...scope, '--name', name);
  const status = () => run('manager', 'status', ...scope, '--json');
  let foreground, exited, output = '', stack = false, cleaned = false;

  async function start() {
    const began = performance.now(), initialLoad = loadavg();
    let childSeen, retainedSeen;
    output = '';
    foreground = spawn(cli, ['manager', 'start', '--foreground', ...scope], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    exited = once(foreground, 'close');
    for (const stream of [foreground.stdout, foreground.stderr]) stream.on('data', data => { output += data; });
    const observe = setInterval(() => {
      try {
        const proc = `/proc/${foreground.pid}/task`;
        const pid = readdirSync(proc).flatMap(tid => readFileSync(`${proc}/${tid}/children`, 'utf8').trim().split(/\s+/))
          .find(child => child && readFileSync(`/proc/${child}/cmdline`, 'utf8').split('\0').includes('__service-manager'));
        if (!pid) return;
        childSeen ??= performance.now();
        if (readlinkSync(`/proc/${pid}/exe`).startsWith(`${store}/`)) retainedSeen ??= performance.now();
      } catch { /* The process may be between fork and exec. */ }
    }, 20);
    try {
      const deadline = Date.now() + 90_000;
      do {
        assert.equal(foreground.exitCode, null, output);
        const probe = await status();
        const body = JSON.parse(probe.out);
        if (probe.code !== 2 || body.error?.code !== 'TARGET_NOT_FOUND') ok(probe);
        if (isRunning(body.result)) {
          const exe = readlinkSync(`/proc/${body.result.pid}/exe`);
          const retained = exe.startsWith(`${store}/`) ? dirname(exe) : undefined;
          const prepareMs = retainedSeen !== undefined && childSeen !== undefined ? retainedSeen - childSeen : undefined;
          const bytes = retained ? Number(execFileSync('du', ['-sb', retained], { encoding: 'utf8' }).split(/\s+/)[0]) : 0;
          console.log(JSON.stringify({ kind, startMs: performance.now() - began, prepareMs, bytes, initialLoad, readyLoad: loadavg(), cpus: availableParallelism() }));
          return { row: body.result, retained, exe };
        }
        await delay(150);
      } while (Date.now() < deadline);
      throw new Error(`Manager never became ready:\n${output}`);
    } finally { clearInterval(observe); }
  }

  try {
    pair = await candidatePairRegistry(source, target, registry);
    if (kind !== 'concurrent') await install('@earendil-works/pi-coding-agent@0.79.10');
    env.npm_config_registry = pair.url;
    const { sourceVersion, targetVersion } = pair.identity;
    await install(`cotal-ai@${sourceVersion}`);
    ok(await run('space', 'create', scope[1], '--root', '.'));
    ok(await run('up', '--detach', '--no-manager', ...scope, '--server', await loopbackBroker()));
    stack = true;
    if (kind === 'concurrent') {
      await concurrentManagers({ cli, root, run, scope, env, store });
      return;
    }
    if (kind === 'fallback') {
      mkdirSync(dirname(store), { recursive: true, mode: 0o700 });
      writeFileSync(store, 'blocked', { mode: 0o600 });
    }
    const before = await start();
    if (kind === 'fallback') {
      assert.equal(before.retained, undefined);
      assert.match(readFileSync(`/proc/${before.row.pid}/cmdline`, 'utf8'), /\/lib\/node_modules\/cotal-ai\/dist\/cotal\.js\0/);
      assert.equal(output.split(fallback).length - 1, 1, output);
      assert(!output.includes(notice));
      assert(before.row.runtimeWarning?.includes(fallback));
      const state = join(env.HOME, '.cotal/services', Buffer.from(scope[1]).toString('hex'), 'instances');
      const instance = Buffer.from(before.row.instanceId).toString('hex');
      const request = Buffer.from(before.row.launchRequestId).toString('hex');
      const ready = readdirSync(state).find(file => file === `.${instance}.${request}.ready.json`);
      assert(ready);
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(state, ready), 'utf8'))).sort(),
        ['schemaVersion', 'phase', 'space', 'instanceId', 'launchRequestId', 'process', 'observedAt'].sort());
      assert(existsSync(join(state, ready.replace(/\.ready\.json$/, '.runtime-warning.json'))));
      ok(await launch('first_pi'));
      assert(ok(await run('update')).out.includes(fallback));
      console.log('✓ fallback starts installed Manager, reports the reason once, and admits Pi');
    } else {
      assert(before.retained, output);
      assert.equal(output.split(notice).length - 1, 1, output);
      let manager = before.row;
      if (kind === 'zero') {
        ok(await run('manager', 'stop', '--with-agents', '--yes', ...scope));
        await exited;
        const warm = await start();
        assert.equal(warm.retained, before.retained);
        assert(!output.includes(notice), output);
        await measureWarmChecks(dirname(installed), warm.retained);
        manager = warm.row;
      }
      await replaceAndJoin({ kind, root, installed, pair, sourceVersion, targetVersion, manager, roster, launch, install, status, run });
      if (kind === 'occupied') await recoverRemovedRoot({ root, store, sourceVersion, targetVersion, manager, launch, status, roster, cwd, env });
    }
  } finally {
    try {
      if (stack) {
        const observed = await status();
        if (observed.code === 0 && isRunning(JSON.parse(observed.out).result)) ok(await run('manager', 'stop', '--with-agents', '--yes', ...scope));
        ok(await run('down', '--yes', ...scope));
      }
      cleaned = true;
    } finally {
      if (foreground?.exitCode === null && foreground?.signalCode === null) foreground.kill('SIGTERM');
      if (exited) await exited;
      await pair?.close();
      if (cleaned) rmSync(root, { recursive: true });
      else console.error(`cleanup did not complete; test files are at ${root}`);
    }
  }
}

/** Time the same checks separately on the just-warmed files, outside the measured launch. */
async function measureWarmChecks(source, retained) {
  const { executionInventory, executionSha256 } = await import(pathToFileURL(join(source, 'dist/cotal.js')).href);
  const { acquireLockAsync } = await import(pathToFileURL(join(source, 'node_modules/@cotal-ai/workspace/dist/index.js')).href);
  let began = performance.now();
  const lock = await acquireLockAsync(join(dirname(retained), '.standalone.lock'), { waitMs: 0 });
  const lockMs = performance.now() - began;
  const measure = check => {
    began = performance.now();
    const value = check();
    return { value, ms: performance.now() - began };
  };
  try {
    const sourceInventory = measure(() => JSON.stringify(executionInventory(source, true)));
    const sourceNode = measure(() => executionSha256(readFileSync('/proc/self/exe')));
    const privateNode = measure(() => executionSha256(readFileSync(join(retained, 'cotal-node'))));
    const privateInventory = measure(() => JSON.stringify(executionInventory(join(retained, 'runtime'))));
    assert.equal(sourceNode.value, privateNode.value);
    assert.equal(sourceInventory.value, privateInventory.value);
    console.log(JSON.stringify({ kind: 'warm-checks', lockMs, sourceInventoryMs: sourceInventory.ms, sourceNodeMs: sourceNode.ms,
      privateNodeMs: privateNode.ms, privateInventoryMs: privateInventory.ms, load: loadavg() }));
  } finally { lock.release(); }
}

async function replaceAndJoin({ kind, root, installed, pair, sourceVersion, targetVersion, manager, roster, launch, install, status, run }) {
  const original = identity(manager);
  let first;
  if (kind === 'zero') {
    assert.equal((await roster()).length, 0);
    const selected = connectorSelection(root, sourceVersion).record.root;
    const peer = join(selected, 'extensions/node_modules/@cotal-ai/pi/node_modules/@cotal-ai/core');
    const link = (() => { try { return readlinkSync(peer); } catch (error) { if (error.code !== 'ENOENT') throw error; } })();
    assert(!link?.includes('/app-manager-runtimes/'), 'Pi was already imported by the private runtime');
  } else {
    ok(await launch('first_pi'));
    first = (await roster()).find(row => row.name === 'first_pi');
    assert(first?.presenceIdentityVerified);
  }
  assert.equal(versionAt(installed), sourceVersion);
  pair.activateTarget();
  await install(`cotal-ai@${targetVersion}`);
  assert.equal(versionAt(installed), targetVersion);
  ok(await launch('second_pi'));
  assert.deepEqual(identity(JSON.parse(ok(await status()).out).result), original);
  const rows = await roster();
  const second = rows.find(row => row.name === 'second_pi');
  assert(second?.presenceIdentityVerified && second.instanceId === original[3]);
  if (first) assert.deepEqual(seatIdentity(rows.find(row => row.name === first.name)), seatIdentity(first));
  ok(await run('update'));
  if (kind === 'zero') await verifyBootHolder(root, run);
  console.log(`✓ ${kind}: bare npm replaced ${sourceVersion} with ${targetVersion}; Pi joined original Manager ${original.join('/')}`);
}

async function verifyBootHolder(root, run) {
  const store = join(root, 'home/.cotal/daemon/app-manager-runtimes');
  const fixture = join(store, 'f'.repeat(64));
  const file = join(fixture, 'standalone-hold-seat-test.json');
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  mkdirSync(fixture, { mode: 0o700 });
  writeFileSync(join(fixture, 'standalone.json'), '{"v":1}\n', { mode: 0o600 });
  const record = reservationBoot => JSON.stringify({ v: 1, manager: 'standalone', agent: 'seat', reservationBoot });
  writeFileSync(file, record(boot), { mode: 0o600 });
  ok(await run('update'));
  assert(existsSync(fixture), 'a PID-less holder in this boot must retain its copy');
  const previous = boot.replace(/^./, c => c === '0' ? '1' : '0');
  writeFileSync(file, record(previous));
  ok(await run('update'));
  assert(!existsSync(fixture), 'a PID-less holder from an earlier boot must release its copy');
  console.log('✓ PID-less hold protects this boot and is collected after the boot changes');
}

async function concurrentManagers({ cli, root, run, scope, env, store }) {
  const secondRoot = join(root, 'second-project'), second = ['--space', 'foreground-npm-second'];
  mkdirSync(secondRoot, { mode: 0o700 });
  const other = (...args) => call(cli, args, secondRoot, env);
  ok(await other('space', 'create', second[1], '--root', '.'));
  ok(await other('up', '--detach', '--no-manager', ...second, '--server', await loopbackBroker()));
  try {
    const results = await Promise.all([run('manager', 'start', ...scope), other('manager', 'start', ...second)]);
    const output = results.map(result => ok(result).err).join('\n');
    assert.equal(output.split(notice).length - 1, 1, output);
    assert(!output.includes(fallback));
    const rows = await Promise.all([run('manager', 'status', ...scope, '--json'), other('manager', 'status', ...second, '--json')]);
    const [first, latter] = rows.map(result => JSON.parse(ok(result).out).result);
    assert(isRunning(first) && isRunning(latter));
    assert.notEqual(first.pid, latter.pid);
    assert(!first.runtimeWarning && !latter.runtimeWarning);
    const firstExe = readlinkSync(`/proc/${first.pid}/exe`);
    assert(firstExe.startsWith(`${store}/`));
    assert.equal(readlinkSync(`/proc/${latter.pid}/exe`), firstExe);
    console.log('✓ concurrent cold Managers share one retained runtime without fallback');
  } finally {
    const result = await other('manager', 'status', ...second, '--json');
    if (result.code === 0 && isRunning(JSON.parse(result.out).result)) ok(await other('manager', 'stop', '--with-agents', '--yes', ...second));
    ok(await other('down', '--yes', ...second));
  }
}

function connectorSelection(root, version) {
  const base = join(root, 'cfg/cotal/installs');
  const name = readdirSync(base, { recursive: true }).find(path => path.endsWith(`/sets/${version}/selection.json`));
  assert(name, `missing ${version} connector selection`);
  const file = join(base, name);
  return { file, record: JSON.parse(readFileSync(file, 'utf8')) };
}

async function recoverRemovedRoot({ root, store, sourceVersion, targetVersion, manager, launch, status, roster, cwd, env }) {
  const old = connectorSelection(root, sourceVersion);
  renameSync(old.record.root, join(root, 'removed-N-root'));
  const refusal = await launch('after_damage');
  assert.equal(refusal.code, 2, refusal.out + refusal.err);
  const command = /When its agents finish, run `([^`]+)`/.exec(refusal.out + refusal.err)?.[1];
  assert(command, refusal.out + refusal.err);
  const restart = ok(await call('sh', ['-c', command], cwd, env));
  assert.equal(restart.err.split(notice).length - 1, 1, restart.err);
  const renewed = JSON.parse(ok(await status()).out).result;
  assert.notEqual(renewed.pid, manager.pid);
  const exe = readlinkSync(`/proc/${renewed.pid}/exe`);
  assert(exe.startsWith(`${store}/`));
  assert.equal(versionAt(join(dirname(exe), 'runtime/package.json')), targetVersion);
  ok(await launch('after_restart'));
  assert((await roster()).some(row => row.name === 'after_restart' && row.presenceIdentityVerified && row.instanceId === renewed.nativeEndpoint.instanceId));
  console.log('✓ removed N connector root: printed restart completed and Pi joined N+1');
}

for (const kind of ['zero', 'occupied', 'fallback', 'concurrent']) await runCell(kind);
console.log('6 checks passed');
