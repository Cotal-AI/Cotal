// Run with node --import tsx on a disposable Mac. Only the open loopback broker is used.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { SMOKE_BROKER_TOKEN, freePort, awaitBrokerReady, teardownOnSignal, killAndAwaitExit } from '@cotal-ai/smoke-kit';

assert.equal(process.platform, 'darwin');
process.umask(0o077);
const task = process.argv[2];
const root = task ? process.env.HOME : realpathSync.native(mkdtempSync(join(tmpdir(), 'mac-records-')));
const version = '0.165.4', space = 'appopen';
const entry = join(root, 'prefix/lib/node_modules/cotal-ai/dist/cotal.js');
const folder = p => mkdirSync(p, { recursive: true, mode: 0o700 });
const save = (p, value) => writeFileSync(p, JSON.stringify(value), { mode: 0o600 });
const load = p => JSON.parse(readFileSync(p, 'utf8'));
const env = { HOME: root, TMPDIR: join(root, 'tmp'), PATH: process.env.PATH, COTAL_HOME: join(root, 'home'),
  XDG_CONFIG_HOME: join(root, 'config'), COTAL_NO_PROMPT: '1', LC_ALL: 'C', TZ: 'UTC' };
function child(action, zone) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', import.meta.filename, action], {
    env: { ...env, TZ: zone }, timeout: 30000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  assert.equal(result.status, 0, `${action}: fixture process failed`);
  return JSON.parse(result.stdout);
}
if (task) {
  assert.ok(/^mac-records-[a-zA-Z0-9]+$/.test(root.split('/').at(-1)));
  for (const key of ['COTAL_HOME', 'XDG_CONFIG_HOME', 'TMPDIR']) assert.equal(process.env[key], env[key]);
} else {
  for (const dir of [env.TMPDIR, env.COTAL_HOME, env.XDG_CONFIG_HOME, dirname(entry)]) folder(dir);
  writeFileSync(entry, '// installed fixture');
  save(join(dirname(dirname(entry)), 'package.json'), { name: 'cotal-ai', version, bin: { cotal: './dist/cotal.js' } });
  Object.assign(process.env, env);
}
if (!task || task === 'observe' || task === 'foreign') {
  Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), { value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });
}
const w = await import('@cotal-ai/workspace');
const { processStartToken, setupSpaceStreams, isReachable } = await import('@cotal-ai/core');
const { reconcileChildPath, writeJsonAtomic } = await import('../dist/seed/paths.js');
const { seedChildStatus } = await import('../dist/seed/lock.js');
const ownerFile = join(root, 'owner.json');
if (task === 'observe') {
  const { owner, marker } = load(ownerFile);
  process.kill(owner.pid, 0);
  let blocked = false;
  try { w.assertExtensionPrefixIdle(dirname(marker)); }
  catch (e) { if (!e.message.includes('is still running')) throw e; blocked = true; }
  console.log(JSON.stringify({ held: w.connectorSetHeld(entry, version), seed: seedChildStatus().kind,
    blocked, marker: existsSync(marker), lockActive: w.installationWriter()?.pid === owner.pid,
    updater: w.liveUpdateClosureOwner({ owner }), sameDisplay: processStartToken(owner.pid) === load(ownerFile).display }));
} else if (task === 'foreign') {
  const record = w.readUpdateRecovery();
  assert.ok(w.foreignUpdateInstallation(record));
  process.kill(record.owner.pid, 0);
  let refused = false;
  try { w.claimLocalLaunchClosure()(); }
  catch (e) { if (!e.message.includes('interrupted update needs restoration')) throw e; refused = true; }
  console.log(JSON.stringify({ refused }));
} else if (task) {
  const { appIdentity } = await import('../dist/commands/app-identity.js');
  await appIdentity({ positionals: ['provision'], values: { space, name: task, session: `fixture-${task}` }, raw: [] });
} else {
  const failures = [];
  const check = (name, value) => { console.log(`${value ? 'PASS' : 'FAIL'} ${name}`); if (!value) failures.push(name); };
  const section = async (label, run) => {
    try { await run(); } catch (e) { failures.push(label); console.error('SETUP', label, e.name, e.code, e.stack?.split('\n').find(s => s.includes('mac-records.mjs:'))); }
  };
  try {
    await section('local', async () => {
      const port = await freePort(), server = `nats://127.0.0.1:${port}`;
      const store = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
      const broker = spawn('nats-server', ['-js', '-a', '127.0.0.1', '-p', String(port), '-sd', join(store, 'js')], { env, stdio: 'ignore' });
      const release = teardownOnSignal(broker, store);
      try {
        await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 100, delayMs: 50 });
        await setupSpaceStreams({ servers: server, space });
        const mesh = join(root, 'mesh');
        folder(join(mesh, '.cotal/agents'));
        writeFileSync(join(mesh, '.cotal/agents/default.md'), '---\nname: default\nrole: default\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\ncapabilities: []\n---\n\nLocal fixture.\n');
        w.recordMesh({ space, server, root: mesh, mode: 'open', origin: 'manual', ts: new Date().toISOString() });
        const provision = (name, zone) => {
          const answer = child(name, zone);
          assert.ok(answer.ok);
          const path = join(answer.retire.dir, 'identity.json');
          assert.equal(load(path).owner, process.pid);
          assert.ok(load(path).ownerStart);
          return path;
        };
        const first = provision('first_local', 'UTC'), bytes = readFileSync(first);
        const second = provision('second_local', 'UTC');
        check('same-zone local owner', existsSync(first) && readFileSync(first).equals(bytes));
        provision('third_local', 'Asia/Beirut');
        check('cross-zone local owner', existsSync(first) && readFileSync(first).equals(bytes) && existsSync(second));
      } finally { await killAndAwaitExit(broker); release(); }
    });
    await section('records', async () => {
      w.retainConnectorConfig();
      const seat = await w.retainConnectorSeat('manager', 'fixture');
      assert.ok(seat.active);
      seat.launched(process.pid);
      const display = processStartToken(process.pid);
      assert.ok(display);
      // Earlier releases wrote this marker. Current releases only read it.
      writeJsonAtomic(reconcileChildPath(), { state: 'live', childPid: process.pid, childStart: display, parentPid: process.ppid, nonce: 'fixture', ts: Date.now() });
      const mutation = w.beginExtensionNpmMutation();
      mutation.markLive(process.pid);
      const marker = w.extensionNpmMutationPath();
      assert.ok(load(marker).start);
      const release = w.claimUpdateClosureAccess();
      try {
        const owner = w.updateClosureOwner();
        assert.ok(owner.start);
        save(ownerFile, { owner, marker, display });
        for (const zone of ['UTC', 'Asia/Beirut']) {
          const r = child('observe', zone);
          assert.equal(r.sameDisplay, zone === 'UTC');
          check(`${zone} held connector`, r.held);
          check(`${zone} legacy setup child`, r.seed === 'live');
          check(`${zone} installation child`, r.blocked && r.marker);
          check(`${zone} closure lock`, r.lockActive);
          check(`${zone} updater verified`, r.updater);
        }
      } finally { release(); mutation.clear(); seat.ended(); }
      check('released connector no longer held', !w.connectorSetHeld(entry, version));
    });
    await section('foreign', async () => {
      // The separate installation fixture from connector-retention.smoke.ts, with a live writer.
      const lib = join(root, 'other/lib'), installed = join(lib, 'node_modules/cotal-ai'), other = join(installed, 'dist/cotal.js');
      folder(dirname(other)); writeFileSync(other, '// other fixture');
      const store = join(lib, '.cotal-generations'), execution = join(store, '.transaction-case/execution.json');
      folder(dirname(execution));
      const id = 'a'.repeat(32), target = '0.165.5';
      save(execution, { v: 1, installed, launchEntry: other, previous: { manifest: readFileSync(join(dirname(dirname(entry)), 'package.json'), 'utf8'), bootstrap: '', descriptor: null },
        target: { id, version: target, root: join(store, id, 'cotal-ai'), inventorySha256: 'a'.repeat(64) } });
      const config = join(env.XDG_CONFIG_HOME, 'cotal/installs', createHash('sha256').update(other).digest('hex'), 'sets', version, 'cotal');
      folder(config);
      const snapshot = mkdtempSync(join(config, '.update-snapshot-'));
      w.writeUpdateRecovery({ previous: version, target, installed: version, phase: 'replacing', reason: 'interrupted update', owner: load(ownerFile).owner, execution, snapshot });
      for (const zone of ['UTC', 'Asia/Beirut']) check(`${zone} live foreign writer blocks launch`, child('foreign', zone).refused);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
  assert.deepEqual(failures, []);
}
