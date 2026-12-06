import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const version = '0.197.1';
const root = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP, 'app-request-')));
const home = join(root, 'home');
const daemonHome = join(root, 'daemon');
const prefix = join(root, 'npm');
const output = join(process.env.RUNNER_TEMP, 'app-request-timing.json');
const report = { version, platform: process.platform, node: process.version, samples: {}, warmup: {}, result: 'pending' };
const save = () => writeFileSync(output, JSON.stringify(report, null, 2));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('COTAL_')));
Object.assign(env, { DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off', COTAL_HOME: home, XDG_CONFIG_HOME: join(root, 'config'), npm_config_cache: join(root, 'cache') });
for (const dir of [home, daemonHome, prefix, env.XDG_CONFIG_HOME]) mkdirSync(dir, { mode: 0o700 });
const execute = promisify(execFile);
const run = (file, args, options = {}) => execute(file, args, { env, cwd: root, windowsHide: true, timeout: 180_000, maxBuffer: 4 * 1024 * 1024, ...options });
const npmCandidates = [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')];
const npm = npmCandidates.find(existsSync);
assert.ok(npm, 'The setup-node installation must include npm');
const packageRoot = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', 'cotal-ai');
const cli = join(packageRoot, 'dist', 'cotal.js');
const args = ['daemon', 'desktop', '--daemon-home', daemonHome];

function request(body) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(process.execPath, [cli, ...args], { env, cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let firstByte, resultAt, result;
    let partial = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Desktop request timed out')); }, 150_000);
    child.stdout.on('data', bytes => {
      firstByte ??= performance.now();
      partial += bytes.toString('utf8');
      if (partial.length > 256 * 1024) { child.kill(); reject(new Error('Desktop frame exceeded timing limit')); return; }
      let newline;
      while ((newline = partial.indexOf('\n')) >= 0) {
        const line = partial.slice(0, newline);
        partial = partial.slice(newline + 1);
        try {
          const frame = JSON.parse(line);
          if (frame.event === 'result') { resultAt = performance.now(); result = frame; }
        } catch (error) { child.kill(); reject(error); }
      }
    });
    child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString('utf8')).slice(-2000); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0 || !result || firstByte === undefined || resultAt === undefined) { reject(new Error(`Bridge exited ${code}: ${stderr}`)); return; }
      resolve({ firstByteMs: firstByte - started, firstByteToResultMs: resultAt - firstByte, resultToExitMs: performance.now() - resultAt, totalMs: performance.now() - started, result });
    });
    child.stdin.on('error', reject);
    // The app writes one newline-delimited request and leaves stdin open until the helper exits.
    child.stdin.write(JSON.stringify(body) + '\n');
  });
}

function summary(samples, field) {
  const sorted = samples.map(sample => sample[field]).sort((a, b) => a - b);
  return [0.5, 0.95, 1].map(q => Math.round(sorted[Math.ceil(q * sorted.length) - 1] * 10) / 10);
}
function observe(body, frame) {
  assert.equal(frame.v, 1);
  assert.equal(frame.ok, true, JSON.stringify(frame.error));
  if (body.op === 'status') {
    assert.equal(frame.result.state, 'ready');
    assert.equal(frame.result.version, version);
    return { state: frame.result.state, version: frame.result.version, managers: frame.result.managers?.length ?? 0, account: frame.result.account?.mode };
  }
  if (body.op === 'spaces') {
    assert.ok(Array.isArray(frame.result.spaces));
    return { spaces: frame.result.spaces.length };
  }
  assert.equal(frame.result.space, body.space);
  return { state: frame.result.state };
}

let installed = false;
try {
  await run(process.execPath, [npm, 'install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', `cotal-ai@${version}`]);
  assert.equal(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version, version);
  if (process.platform === 'win32') {
    const user = (await run('whoami.exe', ['/user', '/fo', 'csv', '/nh'])).stdout.trim().split(',').at(-1).replaceAll('"', '');
    assert.match(user, /^S-1-[\d-]+$/);
    await run('icacls.exe', [daemonHome, '/inheritance:r', '/grant:r', `*${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
  }
  await run(process.execPath, [cli, 'daemon', 'install', '--daemon-home', daemonHome, '--json']);
  installed = true;
  const deadline = Date.now() + 60_000;
  for (;;) {
    const ready = await request({ op: 'status' });
    if (ready.result.ok && ready.result.result?.state === 'ready') { report.firstReadyMs = ready.totalMs; break; }
    if (Date.now() >= deadline) throw new Error('Installed background service did not answer');
    await delay(500);
  }
  for (const body of [{ op: 'status' }, { op: 'spaces', refresh: false }, { op: 'service-status', space: 'timing-unregistered' }]) {
    const warm = await request(body);
    report.warmup[body.op] = warm.totalMs;
    const samples = report.samples[body.op] = [];
    for (let i = 0; i < 30; i++) {
      const { result, ...timings } = await request(body);
      samples.push({ ...timings, observation: observe(body, result) });
      save();
    }
  }
  const table = Object.entries(report.samples).map(([op, samples]) => ({ op, count: samples.length, 'start→first p50/p95/max ms': summary(samples, 'firstByteMs').join('/'), 'first→result p50/p95/max ms': summary(samples, 'firstByteToResultMs').join('/'), 'result→exit p50/p95/max ms': summary(samples, 'resultToExitMs').join('/'), 'total p50/p95/max ms': summary(samples, 'totalMs').join('/'), result: JSON.stringify(samples[0].observation) }));
  console.log(`${process.platform}: released ${version}, one fresh process per request, no GUI`);
  console.table(table);
  report.table = table;
  report.result = 'passed';
} catch (error) {
  report.result = 'failed';
  report.error = error.message;
  throw error;
} finally {
  try {
    if (installed || existsSync(join(daemonHome, 'service-unit.json'))) await run(process.execPath, [cli, 'daemon', 'uninstall', '--daemon-home', daemonHome, '--yes', '--json']);
    report.cleanup = 'confirmed';
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) { report.cleanup = error.message; throw error; }
  finally { save(); }
}
