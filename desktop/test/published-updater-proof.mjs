import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.ok(['darwin', 'win32'].includes(process.platform));
const windows = process.platform === 'win32';
const previous = process.env.PREVIOUS_VERSION;
const target = process.env.TARGET_VERSION;
assert.match(previous, /^\d+\.\d+\.\d+$/);
assert.match(target, /^\d+\.\d+\.\d+$/);
assert.notEqual(previous, target);
const out = join(process.env.RUNNER_TEMP, 'published-updater-result');
const scratch = join(process.env.RUNNER_TEMP, 'published-updater-work');
mkdirSync(out, { recursive: true });
mkdirSync(scratch);
const app = windows ? join(process.env.LOCALAPPDATA, 'Cotal') : '/Applications/Cotal.app';
const executable = windows ? join(app, 'cotal-desktop.exe') : join(app, 'Contents/MacOS/cotal-desktop');
const node = windows ? join(app, 'node.exe') : join(app, 'Contents/MacOS/cotal-node');
const runtime = windows ? join(app, 'runtime') : join(app, 'Contents/Resources/runtime');
const cli = join(runtime, 'dist', 'cotal.js');
const repo = fileURLToPath(new URL('../../', import.meta.url));
const execute = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(COTAL_|TAURI_SIGNING_|GH_TOKEN$|GITHUB_TOKEN$)/i.test(key)));
Object.assign(env, { DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off' });
const records = [];
function record(name, value) {
  records.push({ name, value, at: new Date().toISOString() });
  writeFileSync(join(out, 'observations.json'), JSON.stringify(records, null, 2));
  console.log(`[published-update] ${name}`);
}
const run = async (file, args, options = {}) => (await execute(file, args, { env, timeout: 240_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...options })).stdout;
async function call(...args) {
  let raw;
  try { raw = await run(node, [cli, ...args, '--json']); }
  catch (error) { if (!error.stdout?.trim()) throw error; raw = error.stdout; }
  const envelope = JSON.parse(raw);
  return { ...envelope, ok: envelope.outcome === 'ok' };
}
async function until(name, observe, accept, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    try { last = await observe(); if (accept(last)) { record(name, last); return last; } }
    catch (error) { last = { error: error.message }; }
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error(`${name} did not complete: ${JSON.stringify(last)}`);
}
const ps = windows ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe') : '';
async function ui(operation, ...args) {
  const driver = join(repo, 'desktop/test', windows ? 'win-updater-driver.ps1' : 'mac-updater-driver.swift');
  const raw = windows
    ? await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', driver, '-AppPath', executable, '-Operation', operation, ...(args.length ? ['-TargetId', args[0]] : [])])
    : await run('/usr/bin/swift', [driver, app, operation, ...args]);
  const result = JSON.parse(raw);
  return windows && operation === 'text' ? result.text : result;
}
const installed = () => JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version;
// A failed PowerShell helper reports its whole command line, and the script travels as base64: keep the readable part.
const readable = text => String(text).replace(/-EncodedCommand [A-Za-z0-9+/=]{20,}/g, match => `-EncodedCommand <script of ${match.length - 16} characters>`);
// The installed service's own reply does not carry the helper's stderr. This runs the same kind of scheduler read from
// the cell, so the next red has an exit code, a duration and stderr to compare with the service's twenty-second limit.
async function schedulerProbe() {
  const script = "$ErrorActionPreference='Stop';$s=New-Object -ComObject Schedule.Service;$s.Connect();@($s.GetFolder('\\').GetTasks(1)).Count";
  const startedAt = Date.now();
  try {
    const { stdout } = await execute(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { env, timeout: 60_000, windowsHide: true });
    return { exitCode: 0, milliseconds: Date.now() - startedAt, tasks: stdout.trim() };
  } catch (error) {
    return { exitCode: error.code ?? null, signal: error.signal ?? null, milliseconds: Date.now() - startedAt, stderr: String(error.stderr ?? '').trim().slice(0, 1000) };
  }
}
async function startFixtureManager() {
  const attempts = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const startedAt = Date.now();
    try {
      const started = await fixture.startManager();
      record('fixture Manager started', { attempt, milliseconds: Date.now() - startedAt, earlierAttempts: attempts });
      return started;
    } catch (error) {
      attempts.push({ attempt, milliseconds: Date.now() - startedAt, message: readable(error.message).slice(0, 1500) });
      record('fixture Manager start failed', attempts.at(-1));
    }
  }
  const probe = windows ? await schedulerProbe() : undefined;
  record('scheduler read from the cell', probe);
  throw new Error(`The fixture Manager did not start on the installed ${previous} service in two attempts: ${JSON.stringify({ attempts, probe })}`);
}
const processBirth = async pid => (await run(node, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(join(runtime, 'dist/daemon/lifetime.js')).href)}); process.stdout.write(String(m.processBirth(${Number(pid)}) ?? ''));`])).trim();
const setupResult = () => {
  if (!windows) return null;
  try { return JSON.parse(readFileSync(join(process.env.LOCALAPPDATA, 'CotalSetup/result.json'), 'utf8')); }
  catch { return null; }
};

async function observeUpdate({ before, row, originalAgent, identities, peer, first }) {
  const serviceSamples = [{ at: new Date().toISOString(), value: before }], agentSamples = [], windowSamples = [];
  let done = false;
  const safe = async fn => { try { return await fn(); } catch (error) { return { error: error.message }; } };
  const monitor = async (samples, observe, interval) => {
    while (!done) {
      const startedAt = new Date().toISOString();
      const value = await safe(observe);
      samples.push({ startedAt, at: new Date().toISOString(), value });
      await delay(interval);
    }
  };
  const monitors = [
    monitor(serviceSamples, () => call('daemon', 'status'), 500),
    monitor(agentSamples, async () => {
      const text = `hosted-update:${Date.now()}`;
      return { answered: await peer.exchangeMessage(originalAgent.id, text) === `${started.pid}:${text}` };
    }, 350),
    monitor(windowSamples, () => ui('dump'), 1000),
  ];
  let setup, version, pressError;
  try {
    try { record('occupied update requested', await ui('click', 'restart-update')); }
    catch (error) { pressError = error; }
    const deadline = Date.now() + 240_000;
    do {
      version = await safe(installed);
      setup = setupResult();
      if (pressError) break;
      if (setup?.toVersion === target && setup.code !== 0) break;
      const latest = serviceSamples.at(-1)?.value;
      if (version === target && latest?.ok && latest.result?.state === 'ready' && latest.result.version === target) break;
      await delay(500);
    } while (Date.now() < deadline);
    await delay(3000);
  } finally { done = true; await Promise.all(monitors); }
  const after = await safe(() => call('daemon', 'status'));
  const afterRow = after.result?.managers?.find(item => item.space === fixture.space);
  const afterAgent = after.result?.agents?.find(item => item.space === fixture.space)?.agents?.find(item => item.id === originalAgent.id);
  const afterIds = await Promise.all([after.result?.pid, afterRow?.pid, started.pid].map(async pid => ({ pid, birth: pid ? await safe(() => processBirth(pid)) : null })));
  const lastOld = serviceSamples.filter(sample => sample.value.ok && sample.value.result?.pid === identities[0].pid).at(-1)?.at;
  const firstNew = serviceSamples.find(sample => sample.value.ok && sample.value.result?.pid !== identities[0].pid)?.at;
  const repairSeen = windowSamples.some(sample => JSON.stringify(sample.value).includes("Couldn't restart the background service."));
  const gap = { lastOldAnswer: lastOld ?? null, firstNewAnswer: firstNew ?? null, milliseconds: lastOld && firstNew ? Date.parse(firstNew) - Date.parse(lastOld) : null, repairSeen };
  record('service answer gap', gap);
  console.log(`PUBLISHED_UPDATE_SERVICE_GAP: ${JSON.stringify(gap)}`);
  const finalApp = await safe(() => ui('describe'));
  const same = (index) => identities[index].pid === afterIds[index].pid && identities[index].birth === afterIds[index].birth;
  const finalEcho = await safe(async () => await peer.exchangeMessage(originalAgent.id, 'hosted-update:after') === `${started.pid}:hosted-update:after`);
  const verdicts = [
    { part: 'APP', green: version === target && finalApp.visible && finalApp.pid !== first.pid, before: { version: previous, app: first }, after: { version, app: finalApp }, reason: setup?.code === 20 ? 'setup refused, code 20, agents running' : undefined },
    { part: 'AGENT', green: same(2) && afterAgent?.lifecycleUid === originalAgent.lifecycleUid && finalEcho === true && agentSamples.every(sample => sample.value.answered === true), before: { ...identities[2], id: originalAgent.id, lifecycleUid: originalAgent.lifecycleUid }, after: { ...afterIds[2], id: afterAgent?.id, lifecycleUid: afterAgent?.lifecycleUid, finalEcho, missedExchanges: agentSamples.filter(sample => sample.value.answered !== true).length } },
    { part: 'MANAGER', green: same(1) && afterRow?.instanceId === row.instanceId && afterRow?.state === 'answering', before: { ...identities[1], instanceId: row.instanceId }, after: { ...afterIds[1], instanceId: afterRow?.instanceId, state: afterRow?.state } },
    { part: 'SERVICE', green: same(0) && after.ok && after.result?.state === 'ready' && version === target, before: { ...identities[0], version: before.result.version }, after: { ...afterIds[0], version: after.result?.version, state: after.result?.state } },
  ];
  for (const verdict of verdicts) console.log(`PUBLISHED_UPDATE_${verdict.part}_${verdict.green ? 'GREEN' : 'RED'}: ${JSON.stringify(verdict)}`);
  writeFileSync(join(out, 'continuity.json'), JSON.stringify({ verdicts, serviceSamples, agentSamples, windowSamples, gap, setup }, null, 2));
  const red = verdicts.filter(verdict => !verdict.green);
  if (pressError) { stage = 'prerequisite'; throw pressError; }
  assert.equal(red.length, 0, red.map(verdict => `${verdict.part}: ${verdict.reason ?? JSON.stringify({ before: verdict.before, after: verdict.after })}`).join('; '));
}

async function publishedInstaller() {
  const name = windows ? `Cotal_${previous}_x64-setup.exe` : `Cotal_${previous}_${process.arch === 'arm64' ? 'aarch64' : 'x64'}.app.tar.gz`;
  const metadata = JSON.parse(await run('gh', ['api', `repos/Cotal-AI/Cotal/releases/tags/v${previous}`], { env: process.env }));
  const asset = metadata.assets.find(item => item.name === name);
  assert.ok(!metadata.draft && asset, 'Previous public release asset is missing');
  assert.match(asset.digest, /^sha256:[a-f0-9]{64}$/);
  const destination = join(scratch, name);
  await run('gh', ['release', 'download', `v${previous}`, '--repo', 'Cotal-AI/Cotal', '--pattern', name, '--dir', scratch], { env: process.env });
  const digest = createHash('sha256').update(readFileSync(destination)).digest('hex');
  assert.equal(`sha256:${digest}`, asset.digest, 'Published asset digest mismatch');
  record('verified published installer', { name, digest });
  const feed = await fetch('https://github.com/Cotal-AI/Cotal/releases/latest/download/desktop-latest.json');
  assert.ok(feed.ok, `Published feed unavailable: ${feed.status}`);
  const manifest = await feed.json();
  assert.equal(manifest.version.replace(/^v/, ''), target, 'Real feed does not publish the requested target');
  return destination;
}

async function fixtureHelpers() {
  // Keep fixture dependencies outside the replaceable install. Use the shipped package graph,
  // alongside the existing test-only helper sources, without building any package.
  const root = join(scratch, 'fixture');
  mkdirSync(root);
  cpSync(join(runtime, 'node_modules'), join(root, 'node_modules'), { recursive: true });
  const kit = join(root, 'smoke-kit');
  cpSync(join(repo, 'packages/smoke-kit'), kit, { recursive: true });
  mkdirSync(join(scratch, 'scripts'));
  cpSync(join(repo, 'scripts/mutation-command-safety.mjs'), join(scratch, 'scripts/mutation-command-safety.mjs'));
  symlinkSync(kit, join(root, 'node_modules/@cotal-ai/smoke-kit'), windows ? 'junction' : 'dir');
  for (const name of ['_fixture-space.mjs', '_fixture-seat.mjs']) cpSync(join(repo, 'bin/smoke', name), join(root, name));
  const workspace = await import(pathToFileURL(join(root, 'node_modules/@cotal-ai/workspace/dist/index.js')).href);
  const { createFixtureSpace } = await import(pathToFileURL(join(root, '_fixture-space.mjs')).href);
  const { installFixtureSeat } = await import(pathToFileURL(join(root, '_fixture-seat.mjs')).href);
  return { workspace, createFixtureSpace, installFixtureSeat };
}

let fixture, seat, manager, serviceInstalled, appInstalled, started, primaryError;
let stage = 'prerequisite';
try {
  assert.equal(existsSync(app), false, 'Hosted destination must be absent');
  const installer = await publishedInstaller();
  if (windows) await run(installer, ['/S']);
  else await run('/usr/bin/tar', ['-xzf', installer, '-C', '/Applications']);
  appInstalled = true;
  assert.equal(installed(), previous);
  const config = JSON.parse(await run(executable, ['--updater-config']));
  assert.deepEqual(config.endpoints, ['https://github.com/Cotal-AI/Cotal/releases/latest/download/desktop-latest.json']);
  assert.equal(config.test, false);
  const initial = await call('daemon', 'status');
  assert.equal(initial.error?.cause?.code, 'NOT_RUNNING');
  assert.equal((await call('daemon', 'install')).ok, true);
  serviceInstalled = true;
  await until('previous service ready', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === previous && reply.result.state === 'ready');
  const { workspace, createFixtureSpace, installFixtureSeat } = await fixtureHelpers();
  fixture = await createFixtureSpace({ root: join(scratch, 'occupied'), machineHome: workspace.homeCotalDir(), runtime, node, env });
  seat = await installFixtureSeat({ root: join(scratch, 'occupied'), runtime, node, env, cwd: fixture.participant, space: fixture.space, echo: true });
  manager = await startFixtureManager();
  started = await seat.spawn(manager.instanceId);
  const before = await until('occupied fixture ready', () => call('daemon', 'status'), reply => reply.ok && reply.result.managers?.some(item => item.space === fixture.space && item.instanceId === manager.instanceId && item.state === 'answering'));
  const row = before.result.managers.find(item => item.instanceId === manager.instanceId);
  const originalAgent = before.result.agents?.find(item => item.space === fixture.space)?.agents?.find(item => item.name === started.name);
  assert.ok(originalAgent?.id, 'Joined fixture agent must appear in daemon inventory');
  const peer = await fixture.openPeer();
  assert.equal(await peer.exchangeMessage(originalAgent.id, 'hosted-update:before'), `${started.pid}:hosted-update:before`);
  const identities = await Promise.all([before.result.pid, row.pid, started.pid].map(async pid => ({ pid, birth: await processBirth(pid) })));
  for (const identity of identities) assert.ok(identity.birth);
  record('occupied process identities before update', identities);
  if (windows) { const child = spawn(executable, [], { env, detached: true, stdio: 'ignore' }); child.unref(); }
  else await run('/usr/bin/open', ['-n', app]);
  const first = await until('previous app visible', () => ui('describe'), value => value.visible);
  await ui('settings');
  await ui('click', 'check-updates');
  await until('published target offered', () => ui('text', 'settings-update-summary'), text => text.includes(target) && text.includes('Download update'));
  await ui('click', 'restart-update');
  await until('published target downloaded and verified', () => ui('text', 'settings-update-summary'), text => text.includes(target) && text.includes('downloaded and verified'));
  stage = 'product';
  await observeUpdate({ before, row, originalAgent, identities, peer, first });
} catch (error) {
  primaryError = error;
  let screen;
  if (appInstalled) { try { screen = await ui('dump'); } catch { /* The app may not be running. */ } }
  const setup = windows && existsSync(join(process.env.LOCALAPPDATA, 'CotalSetup/result.json')) ? readFileSync(join(process.env.LOCALAPPDATA, 'CotalSetup/result.json'), 'utf8') : undefined;
  writeFileSync(join(out, 'failure.json'), JSON.stringify({ stage, message: error.message, screen, setup }, null, 2));
  console.error(`${stage === 'product' ? 'PUBLISHED_UPDATE_PRODUCT_RED' : 'PUBLISHED_UPDATE_CELL_RED'}: ${error.message}`);
  throw error;
} finally {
  const cleanup = [];
  for (const action of [async () => { if (started) await seat.stop(manager.instanceId); }, async () => { if (appInstalled) await ui('quit'); }, async () => { if (serviceInstalled) assert.equal((await call('daemon', 'uninstall', '--yes')).ok, true); }, async () => fixture?.close()]) {
    try { await action(); } catch (error) { cleanup.push(error.message); }
  }
  record('cleanup', cleanup);
  if (cleanup.length && !primaryError) throw new Error(`PUBLISHED_UPDATE_CELL_RED: cleanup: ${cleanup.join('; ')}`);
}
console.log('PUBLISHED_UPDATE_GREEN: target installed; original service, Manager and joined agent survived');
