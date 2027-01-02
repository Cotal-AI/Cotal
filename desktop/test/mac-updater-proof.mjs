import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { closedWindowCase } from './mac-updater-closed-case.mjs';
import { closedPreferenceCase } from './mac-updater-preference-case.mjs';

const execute = promisify(execFile);
assert.equal(process.platform, 'darwin');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const root = join(process.env.RUNNER_TEMP, 'mac-updater-build');
const hiddenApply = process.argv[2] === 'hidden';
const closedWindow = process.argv[2] === 'closed-window';
const closedPreference = process.argv[2] === 'closed-window-preference';
const out = join(process.env.RUNNER_TEMP, 'mac-updater-result');
mkdirSync(out, { mode: 0o700, recursive: true });
const build = JSON.parse(readFileSync(join(root, 'build-result.json'), 'utf8'));
assert.equal(build.debug, true);
const driver = fileURLToPath(new URL('mac-updater-driver.swift', import.meta.url));
const app = '/Applications/Cotal.app';
const node = join(app, 'Contents/MacOS/cotal-node');
const runtime = join(app, 'Contents/Resources/runtime');
const cli = join(runtime, 'dist/cotal.js');
const rawPathEntries = (process.env.PATH ?? '').split(delimiter).filter(entry => entry !== '');
const inheritedPath = rawPathEntries.filter(entry => isAbsolute(entry));
const droppedPath = rawPathEntries.filter(entry => !isAbsolute(entry));
const env = { ...process.env, PATH: [dirname(node), ...inheritedPath].join(delimiter), DO_NOT_TRACK: '1' };
for (const key of Object.keys(env)) if (key.startsWith('COTAL_') || key.startsWith('TAURI_SIGNING_')) delete env[key];
let mode = 'publication';
const requests = [];
const bytes = readFileSync(join(root, 'target.app.tar.gz'));
const signature = readFileSync(join(root, 'target.app.tar.gz.sig'), 'utf8').trim();
const invalidBytes = readFileSync(join(root, 'invalid-install.tar.gz'));
const invalidSignature = readFileSync(join(root, 'invalid-install.tar.gz.sig'), 'utf8').trim();
const server = createServer((req, res) => {
  requests.push({ at: Date.now(), path: req.url, mode });
  if (req.url === '/latest.json') {
    if (mode === 'publication') { res.writeHead(404); res.end(); return; }
    // A dropped connection fails the check; a 404 or 500 status is read as a publication gap instead.
    if (mode === 'check-error') { res.destroy(); return; }
    const manifest = { version: mode === 'current' ? '0.164.8' : '0.164.9', platforms: { [`darwin-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`]: { url: 'http://127.0.0.1:43189/update.tar.gz', ...(mode === 'missing-signature' ? {} : { signature: mode === 'install-error' ? invalidSignature : mode === 'bad-signature' ? signature.slice(0, -8) + 'AAAAAAAA' : signature }) } } };
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(manifest)); return;
  }
  if (req.url === '/update.tar.gz') {
    const responseBytes = mode === 'install-error' ? invalidBytes : bytes;
    res.setHeader('content-length', responseBytes.length);
    if (mode === 'slow') {
      let offset = 0;
      const timer = setInterval(() => {
        const next = Math.min(bytes.length, offset + Math.ceil(bytes.length / 40));
        res.write(bytes.subarray(offset, next)); offset = next;
        if (offset === bytes.length) { clearInterval(timer); res.end(); }
      }, 500);
      res.on('close', () => clearInterval(timer));
      return;
    }
    if (mode === 'interrupted') { res.write(bytes.subarray(0, Math.floor(bytes.length / 3))); res.destroy(); return; }
    res.end(responseBytes); return;
  }
  res.writeHead(404); res.end();
});
await new Promise(resolve => server.listen(43189, '127.0.0.1', resolve));
const records = [];
const record = (name, value) => { records.push({ name, at: new Date().toISOString(), value }); writeFileSync(join(out, 'observations.json'), JSON.stringify(records, null, 2)); };
const diagnostic = error => error.cmd || error.observation?.args ? 'Fixture process failed' : error.message;
record('runner PATH filter', { droppedCount: droppedPath.length, dropped: droppedPath });
const run = async (command, args, options = {}) => {
  const result = await execute(command, args, { env, timeout: 180_000, maxBuffer: 4 * 1024 * 1024, ...options });
  return result.stdout;
};
const call = async (...args) => {
  let raw;
  try { raw = await run(node, [cli, ...args, '--json']); }
  catch (error) {
    if (typeof error.stdout === 'string' && error.stdout.trim()) raw = error.stdout;
    else throw error;
  }
  const envelope = JSON.parse(raw);
  return { ...envelope, ok: envelope.outcome === 'ok' };
};
let axTurn = Promise.resolve();
const ax = (operation, ...args) => {
  const next = axTurn.then(async () => {
    const result = JSON.parse(await run('/usr/bin/swift', [driver, app, operation, ...args], { timeout: 30_000 }));
    if (operation === 'click' || operation === 'settings') record(`ax ${[operation, ...args].join(' ')}`, result);
    return result;
  });
  axTurn = next.then(() => {}, () => {});
  return next;
};
async function until(name, observe, accept, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    try { last = await observe(); if (accept(last)) { record(name, last); return last; } }
    catch (error) { last = { error: diagnostic(error) }; }
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error(`${name} did not complete: ${JSON.stringify(last)}`);
}
const quitApp = async name => {
  const current = await ax('describe');
  await ax('quit');
  await until(name, () => { try { process.kill(current.pid, 0); return false; } catch { return true; } }, Boolean, 30_000);
};
const installed = () => JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version;
// A new Terminal window: the account's login shell with launchd's PATH. The app puts its cotal command on it.
const terminalCotal = async () => (await execute(userInfo().shell, ['-l', '-i', '-c', 'cotal --version'], { env: { HOME: homedir(), USER: userInfo().username, TERM: 'xterm-256color', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, timeout: 60_000 })).stdout.trim();
let fixture, seat, manager;
let serviceInstalled = false;
let cleanupError;
try {
  assert.equal(existsSync(app), false, 'Hosted app destination must be absent');
  await run('/usr/bin/tar', ['-xzf', join(root, 'N.app.tar.gz'), '-C', '/Applications']);
  assert.equal(installed(), '0.164.8');
  const initial = await call('daemon', 'status');
  record('initial daemon status', initial);
  assert.equal(initial.ok, false, 'Default native service must be absent');
  assert.equal(initial.outcome, 'refused', 'Default native service must be absent');
  assert.equal(initial.error?.code, 'TARGET_UNAVAILABLE', 'Default native service must be absent');
  assert.equal(initial.error?.cause?.code, 'NOT_RUNNING', 'Default native service must be absent');
  const installation = await call('daemon', 'install'); assert.equal(installation.ok, true, JSON.stringify(installation)); serviceInstalled = true;
  const before = await until('installed launchd service N', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === '0.164.8');
  const lifetime = await import(pathToFileURL(join(runtime, 'dist/daemon/lifetime.js')).href);
  record('service N kernel lifetime', { pid: before.result.pid, birth: lifetime.processBirth(before.result.pid) });
  // A real shared fixture is imported unchanged from its reviewed source checkout so Settings is reachable on a connected space.
  assert.ok(process.env.COTAL_MAC_FIXTURE_ROOT, 'A reviewed shared-fixture checkout is required');
  const fixtureRoot = resolve(process.env.COTAL_MAC_FIXTURE_ROOT);
  assert.ok(fixtureRoot && existsSync(join(fixtureRoot, 'bin/smoke/_fixture-seat.mjs')), 'Shared fixture must exist at an explicit reviewed head');
  const fixtureHead = (await execute('git', ['rev-parse', 'HEAD'], { cwd: fixtureRoot })).stdout.trim();
  assert.match(fixtureHead, /^[a-f0-9]{40}$/);
  record('shared fixture source', { head: fixtureHead });
  const workspace = await import(pathToFileURL(join(runtime, 'node_modules/@cotal-ai/workspace/dist/index.js')).href);
  const { createFixtureSpace } = await import(pathToFileURL(join(fixtureRoot, 'bin/smoke/_fixture-space.mjs')).href);
  const { installFixtureSeat } = await import(pathToFileURL(join(fixtureRoot, 'bin/smoke/_fixture-seat.mjs')).href);
  fixture = await createFixtureSpace({ root: join(root, 'occupied'), machineHome: workspace.homeCotalDir(), runtime, node, env });
  seat = await installFixtureSeat({ root: join(root, 'occupied'), runtime, node, env, cwd: fixture.participant, space: fixture.space });
  manager = await fixture.startManager();
  await until('fixture Manager ready on service N', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === '0.164.8' && reply.result.managers?.some(item => item.space === fixture.space && item.state === 'answering' && item.connectors?.some(connector => connector.state === 'available')));
  await run('/usr/bin/open', ['-n', app]);
  const firstApp = await until('visible N app', () => ax('describe'), value => value.visible);
  record('app N kernel lifetime', { ...firstApp, birth: lifetime.processBirth(firstApp.pid) });
  await until('cotal command N in a new login shell', terminalCotal, text => text.includes('0.164.8'), 30_000);
  await ax('settings');
  await until('initial publication gap', () => ax('text', 'settings-update-summary'), text => text.includes('still being prepared'));
  if (closedWindow || closedPreference) {
    seat = undefined; // No agent runs in these cases, so cleanup has no seat to stop.
    await (closedPreference ? closedPreferenceCase : closedWindowCase)({ requests, record, ax, run, call, env, until, diagnostic, setMode: value => { mode = value; }, installed, target: '0.164.9', out, source: build.source, node, cli, app, firstApp, cotalHome: workspace.homeCotalDir() });
  } else {
  mode = 'valid';
  await ax('click', 'check-updates');
  await until('visible candidate remains uninstalled', () => ax('text', 'settings-update-summary'), text => text.includes('0.164.9') && text.includes('Download update'));
  assert.equal(installed(), '0.164.8');
  assert.equal(requests.filter(item => item.path === '/update.tar.gz').length, 0, 'A visible app does not repeatedly download');
  // Exercise shared preference through the actual public CLI, not a private settings fixture.
  assert.equal((await run(node, [cli, 'update', '--auto', 'off'])).includes('Automatic updates: off'), true);
  await quitApp('N app exited');
  await run('/usr/bin/open', ['-n', app, '--args', '--background']);
  await delay(5000);
  assert.equal(installed(), '0.164.8');
  assert.equal(requests.filter(item => item.path === '/update.tar.gz').length, 0);
  record('automatic off leaves N and no download', { version: installed() });
  await quitApp('background N app exited');
  mode = 'publication';
  await run('/usr/bin/open', ['-n', app]);
  await until('N visible for invalid input controls', () => ax('describe'), value => value.visible);
  assert.equal((await run(node, [cli, 'update', '--auto', 'on'])).includes('Automatic updates: on'), true);
  await ax('settings');
  mode = 'slow';
  await ax('click', 'check-updates');
  await until('slow candidate', () => ax('text', 'settings-update-summary'), text => text.includes('Download update'));
  let count = requests.filter(item => item.path === '/update.tar.gz').length;
  await ax('close');
  await until('hidden slow download started', async () => requests.filter(item => item.path === '/update.tar.gz').length, value => value > count);
  await run('/usr/bin/open', [app]);
  await until('Open during download immediately shows window', () => ax('describe'), value => value.visible, 10_000);
  assert.equal(installed(), '0.164.8');
  await ax('settings');
  await until('Open during download leaves verified N ready', () => ax('text', 'settings-update-summary'), text => text.includes('downloaded and verified'), 60_000);
  assert.equal(installed(), '0.164.8');
  record('Open during slowed automatic download', { version: installed() });
  await quitApp('N exited after slow download');
  mode = 'publication';
  await run('/usr/bin/open', ['-n', app]);
  await until('N visible before Quit download control', () => ax('describe'), value => value.visible);
  await ax('settings');
  mode = 'slow'; await ax('click', 'check-updates');
  await until('second slow candidate', () => ax('text', 'settings-update-summary'), text => text.includes('Download update'));
  count = requests.filter(item => item.path === '/update.tar.gz').length;
  await ax('close');
  await until('second hidden slow download started', async () => requests.filter(item => item.path === '/update.tar.gz').length, value => value > count);
  const downloading = await ax('describe');
  await ax('quit');
  await until('Quit during download exits N', () => { try { process.kill(downloading.pid, 0); return false; } catch { return true; } }, Boolean, 10_000);
  assert.equal(installed(), '0.164.8');
  mode = 'publication'; await run('/usr/bin/open', ['-n', app]);
  await until('N reopened after cancelled download', () => ax('describe'), value => value.visible);
  await ax('settings'); mode = 'valid'; await ax('click', 'check-updates');
  await until('candidate for permission control', () => ax('text', 'settings-update-summary'), text => text.includes('Download update'));
  async function bridgeStarts(seconds) {
    const owned = await ax('describe');
    const seen = new Set();
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
      const rows = await run('/bin/ps', ['-axo', 'pid=,ppid=,comm=']);
      for (const line of rows.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
        if (match && Number(match[2]) === owned.pid && match[3].endsWith('/cotal-node')) seen.add(Number(match[1]));
      }
      await delay(100);
    }
    return seen.size;
  }
  const ordinaryStatusStarts = await bridgeStarts(30);
  chmodSync(app, 0o500);
  try {
    await ax('close');
    const refusedStarts = await bridgeStarts(30);
    assert.ok(refusedStarts <= ordinaryStatusStarts + 3, `Standing hidden refusal adds no per-tick preference sidecar: baseline=${ordinaryStatusStarts}, refused=${refusedStarts}`);
    record('thirty-second hidden sidecar rate', { ordinaryStatusStarts, refusedStarts });
    await until('hidden permission refusal leaves N ready', async () => {
      // UI is opened only after the native automatic attempt has had time to complete.
      await delay(2000);
      const hidden = await ax('describe'); assert.equal(hidden.authorizationPrompt, false, 'Hidden automatic replacement must not show an authorization prompt');
      record('hidden permission observation', hidden);
      await run('/usr/bin/open', [app]); await ax('settings');
      return ax('text', 'settings-update-summary');
    }, text => text.includes('administrator permission'), 60_000);
    assert.equal(installed(), '0.164.8');
    record('unwritable automatic apply refused without authorization', { version: installed() });
  } finally { chmodSync(app, 0o755); }
  for (const control of ['missing-signature', 'bad-signature', 'interrupted', 'install-error']) {
    mode = control;
    const priorRequests = requests.filter(item => item.path === '/latest.json').length;
    await ax('click', 'check-updates');
    await until(`${control} manifest requested`, async () => requests.filter(item => item.path === '/latest.json').length, count => count > priorRequests);
    if (control !== 'missing-signature') {
      await ax('settings');
      await until(`${control} candidate`, () => ax('text', 'settings-update-summary'), text => text.includes('Download update'));
      const priorDownloads = requests.filter(item => item.path === '/update.tar.gz').length;
      await ax('click', 'restart-update');
      await until(`${control} native download requested`, async () => requests.filter(item => item.path === '/update.tar.gz').length, count => count > priorDownloads);
    }
    if (control === 'install-error') {
      await until('signed invalid installer is ready', () => ax('text', 'settings-update-summary'), text => text.includes('downloaded and verified'));
      await ax('click', 'restart-update');
    }
    const refusal = {
      'missing-signature': "Desktop update failed: Cotal couldn't read the update information for this release. Nothing was installed. It will retry at the next check.",
      'bad-signature': 'The downloaded update could not be verified.',
      interrupted: 'The download was interrupted.',
      'install-error': "Desktop update failed: The downloaded update isn't a valid installer. Nothing was installed. It will retry at the next check.",
    }[control];
    await until(`${control} native refusal`, () => ax('text', 'settings-update-summary'), text => text === refusal);
    assert.equal(installed(), '0.164.8');
    const healthy = await call('daemon', 'status');
    assert.equal(healthy.ok, true); assert.equal(healthy.result.version, '0.164.8');
    record(`${control} preserves running N`, { version: installed(), daemon: healthy.result.pid });
    if (control === 'bad-signature' || control === 'interrupted') {
      // The failed download offers Retry download. Restart the test app to check a different manifest.
      await quitApp(`N exited after ${control}`);
      mode = 'publication';
      await run('/usr/bin/open', ['-n', app]);
      await until(`N visible after ${control}`, () => ax('describe'), value => value.visible);
      await ax('settings');
      await until(`manifest reset after ${control}`, () => ax('text', 'settings-update-summary'), text => text.includes('still being prepared'));
    }
  }
  mode = 'valid';
  await ax('click', 'check-updates');
  await until('valid manifest after controls', () => ax('text', 'settings-update-summary'), text => text.includes('Download update'));
  const started = await seat.spawn(manager.instanceId); // A refusal here is a prerequisite failure, never a substituted seat.
  const seatBirth = lifetime.processBirth(started.pid);
  assert.ok(seatBirth, 'Actual PTY child birth must be readable');
  record('real joined PTY seat', { pid: started.pid, birth: seatBirth, name: started.name, manager: manager.instanceId });
  const occupiedDaemon = await until('occupied service N inventory', async () => {
    const reply = await call('daemon', 'status');
    if (!reply.ok) return undefined;
    const { pid, version, managers, agents } = reply.result;
    return { pid, version, managers: managers?.filter(item => item.space === fixture.space).map(({ instanceId, pid, state }) => ({ instanceId, pid, state })),
      agents: agents?.filter(row => row.space === fixture.space && row.state === 'read').map(row => ({ space: row.space, state: row.state, agents: row.agents.map(({ name, lifecycleUid, state, startedAt }) => ({ name, lifecycleUid, state, startedAt })) })) };
  }, item => item?.version === '0.164.8' && item.managers?.some(host => host.instanceId === manager.instanceId && host.state === 'answering') && item.agents?.some(row => row.agents.some(agent => agent.name === started.name && agent.state === 'running' && agent.lifecycleUid)));
  const occupiedManager = occupiedDaemon.managers.find(item => item.instanceId === manager.instanceId);
  assert.equal(occupiedManager.instanceId, manager.instanceId);
  const occupiedAgent = occupiedDaemon.agents.find(row => row.space === fixture.space && row.state === 'read')?.agents.find(item => item.name === started.name && item.state === 'running');
  assert.ok(occupiedAgent?.lifecycleUid, 'The joined agent must have an inventory identity');
  const preApplyApp = await ax('describe');
  await ax('settings');
  await until('Download action', () => ax('text', 'settings-update-summary'), text => text.includes('Download update'));
  if (!hiddenApply) {
    assert.ok((await run(node, [cli, 'update', '--auto', 'off'])).includes('Automatic updates: off'));
    await ax('click', 'check-updates');
    await until('manual update available with automatic updates off', () => ax('text', 'settings-update-summary'), text => text.includes('Automatic updates are off. Choose Download update.'));
    await ax('click', 'restart-update');
    await until('verified manual update', () => ax('text', 'settings-update-summary'), text => text.includes('downloaded and verified'));
    const count = path => requests.filter(item => item.path === path).length;
    const failCheck = async () => {
      mode = 'check-error';
      await ax('click', 'check-updates');
      await until('check fails while the verified update is held', () => ax('text', 'settings-update-summary'), text => text === "Desktop update failed: Cotal couldn't reach the update server. Nothing was installed. It will retry at the next check.");
    };
    // Each leg starts from a held verified candidate and a failed check, then presses Try again. Today an install ends the
    // sequence, so the legs are split by runner to show each one red: Apple silicon re-checks into a second failure, which
    // installs the held candidate; Intel first re-checks into "no update", which installs nothing, then into the same candidate.
    const legs = process.arch === 'arm64' ? ['check-error'] : ['current', 'valid'];
    for (const recheck of legs) {
      if (recheck !== legs[0]) {
        mode = 'valid';
        await ax('click', 'check-updates');
        await until('candidate offered again', () => ax('text', 'settings-update-summary'), text => text.includes('Automatic updates are off. Choose Download update.'));
        await ax('click', 'restart-update');
        await until('verified manual update again', () => ax('text', 'settings-update-summary'), text => text.includes('downloaded and verified'));
      }
      await failCheck();
      const checks = count('/latest.json'), downloads = count('/update.tar.gz');
      mode = recheck;
      await ax('click', 'restart-update');
      if (recheck === 'current') {
        const upToDate = await until('Try again after a failed check, no update offered', async () => ({ checks: count('/latest.json') - checks, version: installed(), summary: await ax('text', 'settings-update-summary') }),
          item => item.version !== '0.164.8' || (item.checks > 0 && item.summary === 'Automatic updates are off. You are up to date.'));
        assert.ok(upToDate.version === '0.164.8' && upToDate.checks > 0, `Try again after a failed check must check again and install nothing when no update is offered: ${JSON.stringify(upToDate)}`);
        await delay(5000);
        assert.equal(installed(), '0.164.8');
        assert.equal(count('/update.tar.gz'), downloads);
        record('failed check retried, no update offered, nothing installed', { ...upToDate, version: installed() });
        continue;
      }
      const retried = await until(`Try again after a failed check, re-check ${recheck}`, async () => ({ checks: count('/latest.json') - checks, version: installed(), replacedAt: installed() === '0.164.8' ? undefined : Date.now() }), item => item.version !== '0.164.8');
      const firstCheck = requests.filter(item => item.path === '/latest.json')[checks];
      assert.ok(firstCheck && firstCheck.mode === recheck && firstCheck.at < retried.replacedAt, `Try again after a failed check must read the manifest before it installs: ${JSON.stringify({ retried, firstCheck })}`);
      assert.equal(count('/update.tar.gz'), downloads, 'The held verified bytes are not downloaded again');
      record('failed check retried before install', { recheck, ...retried, firstCheck });
    }
    // The feed serves the release again for every later check; the Apple silicon leg ends with it dropping connections.
    mode = 'valid';
  }
  const retryInstalled = !hiddenApply;
  const windowSamples = [];
  let sampling = true;
  const sampleWindow = (async () => {
    while (sampling) {
      const snapshot = await ax('dump').catch(() => undefined);
      if (snapshot && snapshot.pid !== preApplyApp.pid) {
        // The status button also names the computer, so only the word in it is read.
        const sidebar = snapshot.nodes.find(item => item.id === 'status-word')?.text;
        const title = snapshot.nodes.find(item => item.id === 'connection-title')?.text;
        const description = snapshot.nodes.find(item => item.id === 'connection-description')?.text;
        const updated = snapshot.nodes.find(item => item.id === 'applied-update')?.text;
        // The per-space fixture's Home agent list does not reflect its inventory. The service read proves the agent survives instead.
        if (sidebar) {
          const content = { pid: snapshot.pid, sidebar, title, description, updated };
          const at = new Date().toISOString();
          const last = windowSamples.at(-1);
          if (last && Object.keys(content).every(key => last[key] === content[key])) {
            last.lastAt = at;
            last.count++;
          } else windowSamples.push({ ...content, firstAt: at, lastAt: at, count: 1 });
        }
      }
      await delay(100);
    }
  })();
  try {
    if (hiddenApply) await ax('close');
    else if (!retryInstalled) await ax('click', 'restart-update');
    await until('target app bundle replaced', async () => installed(), version => version === '0.164.9');
    const updated = await until('launchd service answers on target with a new process', async () => {
      const reply = await call('daemon', 'status');
      return reply.ok ? { version: reply.result.version, pid: reply.result.pid, state: reply.result.state } : undefined;
    }, item => item?.version === '0.164.9' && item.pid !== occupiedDaemon.pid && item.state === 'ready');
    const retained = await until('occupied agent host retained by target service', async () => {
      const reply = await call('daemon', 'status');
      const item = reply.ok && reply.result.version === '0.164.9' && reply.result.pid === updated.pid
        ? reply.result.managers?.find(item => item.space === fixture.space) : undefined;
      return item && { pid: item.pid, instanceId: item.instanceId, retained: item.retained, restarts: item.restarts, state: item.state, managerVersion: item.managerVersion };
    }, item => item?.instanceId === occupiedManager.instanceId && item.retained === true && item.restarts === 0 && item.state === 'answering');
    assert.equal(retained.pid, occupiedManager.pid);
    assert.equal(lifetime.processBirth(started.pid), seatBirth);
    const observedAgent = await until('retained agent still in inventory', async () => {
      const reply = await call('daemon', 'status');
      const item = reply.ok && reply.result.pid === updated.pid
        ? reply.result.agents?.find(row => row.space === fixture.space && row.state === 'read')?.agents.find(item => item.lifecycleUid === occupiedAgent.lifecycleUid) : undefined;
      return item && { name: item.name, lifecycleUid: item.lifecycleUid, state: item.state, startedAt: item.startedAt };
    }, item => item?.name === started.name && item.state === 'running');
    assert.equal(observedAgent.startedAt, occupiedAgent.startedAt);
    assert.equal(lifetime.processBirth(started.pid), seatBirth);
    record('seat survives service handover', { name: started.name, pid: started.pid, birth: seatBirth, daemon: updated.pid, manager: retained.instanceId });
    const targetApp = await until('target app restored visibility', () => ax('describe'), value => value.visible === !hiddenApply && value.pid !== firstApp.pid && value.pid !== preApplyApp.pid);
    if (hiddenApply) { await run('/usr/bin/open', [app]); await until('target shown after requested reopen', () => ax('describe'), value => value.visible && value.pid === targetApp.pid); }
    await until('connected target window sampled repeatedly', async () => windowSamples.filter(item => item.pid === targetApp.pid), samples => samples.reduce((count, sample) => count + sample.count, 0) >= 3 && samples.at(-1).sidebar === 'Working' && samples.at(-1).title === 'This computer is connected' && samples.at(-1).updated === 'Updated to Cotal 0.164.9.');
  } finally {
    sampling = false;
    await sampleWindow;
    record('target window samples', windowSamples);
  }
  const words = windowSamples.map(item => item.sidebar);
  const firstWorking = words.indexOf('Working');
  // Before the first answer nothing was lost yet, so the window says that it is checking.
  const checked = words.findIndex(word => word !== 'Checking');
  assert.ok(checked !== -1 && words.slice(checked).every(word => ['Working', 'Reconnecting'].includes(word)) && words.at(-1) === 'Working' && firstWorking !== -1 && words.slice(firstWorking).every(word => word === 'Working'),
    `The target window may show only Checking, then Reconnecting, then Working during handover: ${JSON.stringify(windowSamples)}`);
  await seat.stop(manager.instanceId); seat = undefined;
  manager = await until('target service and ready Manager', async () => {
    const reply = await call('daemon', 'status');
    const item = reply.ok && reply.result.version === '0.164.9' ? reply.result.managers?.find(item => item.space === fixture.space) : undefined;
    return item && { instanceId: item.instanceId, pid: item.pid, state: item.state, managerVersion: item.managerVersion, available: item.connectors?.some(connector => connector.state === 'available') };
  }, item => item?.managerVersion === '0.164.9' && item.state === 'answering' && item.available);
  seat = await installFixtureSeat({ root: join(root, 'occupied'), runtime, node, env, cwd: fixture.participant, space: fixture.space });
  const joined = await seat.spawn(manager.instanceId);
  assert.ok(lifetime.processBirth(joined.pid), 'A new agent joins on the updated host');
  record('agent joins target host', { name: joined.name, pid: joined.pid, manager: manager.instanceId });
  await seat.stop(manager.instanceId); seat = undefined;
  if (!hiddenApply) {
    await ax('settings');
    await ax('click', 'check-updates');
    await until('updated app still reports automatic updates are off', () => ax('text', 'settings-update-summary'), text => text === 'Automatic updates are off. You are up to date.');
    record('explicit replacement with automatic updates off', { version: installed() });
  }
  await quitApp('first target app exited');
  await run('/usr/bin/open', ['-n', app]);
  await until('second target start visible', () => ax('describe'), value => value.visible);
  const secondResult = await ax('dump');
  assert.ok(!secondResult.nodes.some(item => item.text.includes('Updated to Cotal 0.164.9.')), 'The result line is first-session only');
  record('second start result retired', { version: installed() });
  // Stand-in for a kill between the "installing" record and the result (updater.rs apply): the test writes the record an interrupted
  // install leaves, then launches the app. A real kill there cannot be timed without a hook in the app.
  const receiptFile = join(homedir(), 'Library/Application Support/ai.cotal.desktop/desktop-apply.json');
  const unfinished = async target => {
    await quitApp(`app exited before the unfinished ${target} record`);
    writeFileSync(receiptFile, JSON.stringify({ schema: 1, from: '0.164.8', target, phase: 'installing', reopen: true, relaunchPending: true, reason: null }), { mode: 0o600 });
    await run('/usr/bin/open', ['-n', app]);
    await until(`visible after the unfinished ${target} record`, () => ax('describe'), value => value.visible);
  };
  const shown = async () => {
    const nodes = (await ax('dump')).nodes;
    return { description: nodes.find(item => item.id === 'connection-description')?.text, applied: nodes.find(item => item.id === 'applied-update')?.text, installing: nodes.some(item => item.text.startsWith('Installing Cotal')) };
  };
  // A check that answers "current" retires a failed record (state/updates.ts), so the feed stays in its publication gap for these launches.
  mode = 'publication';
  for (const [target, expected] of [['0.164.9', 'Updated to Cotal 0.164.9.'], ['0.164.10', "Cotal 0.164.10 couldn't finish installing."], ['0.164.7', undefined]]) {
    await unfinished(target);
    if (expected) await until(`unfinished ${target} record settles`, shown, item => item.applied === expected || item.installing, 90_000);
    else await delay(10_000);
    const seen = await shown();
    record(`unfinished ${target} record on ${installed()}`, seen);
    assert.equal(seen.installing, false, `An install that stopped before its result is not shown as running: ${JSON.stringify(seen)}`);
    if (expected) assert.equal(seen.applied, expected, JSON.stringify(seen));
    else assert.ok(!seen.applied, `A record superseded by a newer build shows nothing: ${JSON.stringify(seen)}`);
    assert.equal(existsSync(receiptFile), false, 'The record is taken once');
  }
  assert.equal((await run(node, [cli, '--version'])).trim().includes('0.164.9'), true);
  record('cotal command after the update in a new login shell', await terminalCotal());
  assert.equal((await terminalCotal()).includes('0.164.9'), true);
  const inventory = JSON.parse(readFileSync(join(runtime, 'desktop-runtime.json'), 'utf8'));
  for (const file of inventory.files) assert.equal(createHash('sha256').update(readFileSync(join(runtime, file.path))).digest('hex'), file.sha256);
  const seeded = join(runtime, 'seeded-connectors');
  const connectorVersions = {};
  for (const name of readdirSync(seeded)) {
    const file = join(seeded, name, 'package.json');
    if (existsSync(file)) connectorVersions[name] = JSON.parse(readFileSync(file, 'utf8')).version;
  }
  assert.ok(Object.keys(connectorVersions).length >= 6);
  assert.ok(Object.values(connectorVersions).every(version => version === '0.164.9'));
  record('target bundled graph', { version: installed(), connectorVersions, checkedRuntimeFiles: inventory.files.length });
  writeFileSync(join(out, 'result.json'), JSON.stringify({ schema: 1, source: build.source, passed: true, debug: true, realLaunchd: true, realFixturePty: true, publication: false, applyMode: hiddenApply ? 'hidden-automatic' : 'explicit', controls: ['visible-waits', 'off', 'open-during-download', 'quit-during-download', 'hidden-permission-refusal', 'second-start-result-retired', 'missing-signature', 'bad-signature', 'interrupted-download', 'install-error', 'explicit-restart', 'occupied-seat', 'target-service-ready'] }, null, 2));
  }
} catch (error) {
  writeFileSync(join(out, 'failure.json'), JSON.stringify({ message: diagnostic(error), code: error.code ?? error.observation?.code, signal: error.signal ?? error.observation?.signal }, null, 2));
  try { writeFileSync(join(out, 'app-ax.json'), JSON.stringify(await ax('dump'), null, 2)); } catch (error) { writeFileSync(join(out, 'app-ax-error.txt'), diagnostic(error)); }
  throw error;
} finally {
  try { if (seat && manager) await seat.stop(manager.instanceId); } catch (error) { cleanupError = error; }
  try { await ax('quit'); } catch (error) { record('app quit observation', { reason: diagnostic(error) }); }
  try { if (serviceInstalled) { const removed = await call('daemon', 'uninstall', '--yes'); assert.equal(removed.ok, true, JSON.stringify(removed)); } } catch (error) { cleanupError ??= error; }
  try { await fixture?.close(); } catch (error) { cleanupError ??= error; }
  await new Promise(resolve => server.close(resolve));
  writeFileSync(join(out, 'requests.json'), JSON.stringify(requests, null, 2));
  writeFileSync(join(out, 'cleanup.json'), JSON.stringify({ confirmed: !cleanupError, reason: cleanupError && diagnostic(cleanupError) }, null, 2));
  if (cleanupError) throw cleanupError;
}
