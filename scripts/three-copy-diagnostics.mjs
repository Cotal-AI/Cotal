import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareUpdateParticipant } from '../implementations/auth/smoke/update-participant.fixture.ts';

const agentName = 'three_copy_probe';

function command(file, args, { env, cwd, input, timeout = 15_000 }) {
  return new Promise(resolve => {
    const child = execFile(file, args, { env, cwd, timeout }, (error, stdout, stderr) => {
      resolve({ exit: error?.code ?? (error ? null : 0), signal: error?.signal ?? null, stdout, stderr,
        ...(error?.killed ? { timedOut: true } : {}) });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function latestFrame(stdout) {
  const lines = (stdout ?? '').trim().split('\n');
  try { return JSON.parse(lines.at(-1)); } catch { return undefined; }
}

function writeStandIn(work, shellPackage) {
  const fixture = join(work, 'stand-in');
  mkdirSync(fixture, { mode: 0o700 });
  const seat = join(fixture, 'seat.mjs');
  const trace = join(work, 'seat-transport.ndjson');
  const core = pathToFileURL(join(shellPackage, 'node_modules/@cotal-ai/core/dist/index.js')).href;
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({
    name: 'cotal-three-copy-stand-in', version: '1.0.0', type: 'module', main: 'index.js',
    peerDependencies: { '@cotal-ai/core': '*' },
  }));
  writeFileSync(join(fixture, 'index.js'), `
import { registry } from '@cotal-ai/core';
registry.register({
  kind: 'connector', name: 'upgrade-standin', requires: ['node'],
  buildLaunch(opts) {
    return { command: process.execPath, args: [${JSON.stringify(seat)}], env: {
      ...process.env, COTAL_SPACE: opts.space, COTAL_SERVERS: String(opts.servers),
      COTAL_OWNER: opts.userAuth.owner, COTAL_ACTOR: opts.userAuth.actor,
      COTAL_SENTINEL_CREDS: opts.userAuth.sentinelCredsPath,
      COTAL_BEARER_CMD: JSON.stringify(opts.userAuth.bearerCmd),
      COTAL_NAME: opts.name, COTAL_LIFECYCLE_UID: opts.lifecycleUid,
    } };
  },
});
`);
  writeFileSync(seat, `
import { CotalEndpoint } from ${JSON.stringify(core)};
import { appendFileSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
const e = process.env;
const [file, ...args] = JSON.parse(e.COTAL_BEARER_CMD);
const bearer = () => new Promise((resolve, reject) => {
  execFile(file, args, (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
});
const ep = new CotalEndpoint({
  space: e.COTAL_SPACE, servers: e.COTAL_SERVERS, bearer,
  sentinelCreds: readFileSync(e.COTAL_SENTINEL_CREDS, 'utf8'),
  card: { owner: e.COTAL_OWNER, actor: e.COTAL_ACTOR, name: e.COTAL_NAME, role: 'worker', kind: 'agent' },
  lifecycleUid: e.COTAL_LIFECYCLE_UID, channels: [], consume: false, registerPresence: true,
});
ep.on('error', console.error);
ep.on('transport', ({ connected }) => appendFileSync(${JSON.stringify(trace)}, JSON.stringify({
  at: Date.now(), connected, pid: process.pid, lifecycleUid: e.COTAL_LIFECYCLE_UID,
}) + '\\n', { mode: 0o600 }));
await ep.start();
setInterval(() => {}, 1_000);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => ep.stop().finally(() => process.exit(0)));
`);
  return { fixture, trace };
}

async function waitForAgent(observe, trace) {
  const deadline = Date.now() + 30_000;
  do {
    const snapshot = await observe();
    if (snapshot.seat?.lifecycleUid && snapshot.seat.status !== 'offline' && existsSync(trace)) return snapshot;
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error('The fixture agent did not join the loopback mesh');
}

async function record(work, report) {
  const home = process.env.HOME;
  const project = join(work, 'project');
  const tmp = join(work, 'tmp');
  mkdirSync(join(project, '.cotal'), { recursive: true, mode: 0o700 });
  mkdirSync(tmp, { mode: 0o700 });
  const env = { ...process.env, COTAL_HOME: join(home, '.cotal'), TMPDIR: tmp, COTAL_NO_UPDATE_CHECK: '1' };
  const context = { env, cwd: project };
  const shell = join(home, '.local/bin/cotal');
  const npm = join(work, 'npm-global/bin/cotal');
  const shellPackage = join(home, '.local/share/cotal/lib/node_modules/cotal-ai');
  const desktop = '/usr/bin/cotal';
  const probeRoot = join(work, 'adoption-probe');
  const probe = join(probeRoot, 'usr/bin/cotal-node');
  const probeEntry = join(probeRoot, 'usr/lib/Cotal/runtime/dist/cotal.js');
  const { fixture, trace } = writeStandIn(work, shellPackage);
  const receiptPath = join(env.COTAL_HOME, 'daemon/service-unit.json');

  function run(file, args, options) {
    return command(file, args, { ...context, ...options });
  }
  async function setup(label, args, options) {
    const result = await run(shell, args, options);
    report.setup[label] = result;
    assert.equal(result.exit, 0, `${label} did not complete`);
    return latestFrame(result.stdout)?.result;
  }
  async function versions() {
    const flags = ['--version'];
    return {
      resolvedBare: await run('/bin/bash', ['--noprofile', '--norc', '-c', 'command -v cotal']),
      bare: await run('/bin/bash', ['--noprofile', '--norc', '-c', 'cotal --version']),
      shell: await run(shell, flags), desktop: await run(desktop, flags), npm: await run(npm, flags),
    };
  }
  async function service() {
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    const native = await run('systemctl', ['--user', 'show', receipt.unit,
      '--property=ExecStart,MainPID,InvocationID,ActiveState,FragmentPath']);
    const pid = /^MainPID=([1-9][0-9]*)$/m.exec(native.stdout)?.[1];
    let activeArgv;
    if (pid) {
      try { activeArgv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); }
      catch (error) { activeArgv = { unreadable: error.code }; }
    }
    const status = await run(shell, ['daemon', 'status', '--json']);
    return { receipt: { unit: receipt.unit, path: receipt.unitPath, sha256: receipt.unitSha256 }, native, activeArgv, status };
  }
  async function observeAgent(space) {
    const roster = await run(shell, ['who', '--all', '--space', space, '--json']);
    const result = latestFrame(roster.stdout)?.result;
    return { exit: roster.exit, view: result?.view, seat: result?.items?.find(item => item.name === agentName),
      ...(result ? {} : { diagnostic: roster }) };
  }

  const telemetryEnv = { ...env };
  delete telemetryEnv.DO_NOT_TRACK;
  await setup('telemetry', ['telemetry', 'off', '--json'], { env: telemetryEnv });
  await setup('disable automatic updates', ['update', '--auto', 'off']);
  await setup('seed shell connectors', ['ext', 'seed'], { timeout: 180_000 });
  const claudeBin = join(work, 'claude-bin');
  mkdirSync(claudeBin, { mode: 0o700 });
  // Match the native matrix's offline Claude discovery; this is never the launched agent.
  writeFileSync(join(claudeBin, 'claude'), `#!/bin/sh
case "$1 $2 $3" in
  "--version  ") echo "2.1.330 (Claude Code)" ;;
  "plugin list --json") echo "[]" ;;
  *) exit 1 ;;
esac
`, { flag: 'wx', mode: 0o700 });
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { cotal: { command: 'cotal', args: [] } } }),
    { flag: 'wx', mode: 0o600 });
  env.PATH = `${env.PATH}:${claudeBin}`;
  await setup('register stand-in connector', ['ext', 'add', fixture], { timeout: 120_000 });

  // Reuse the matrix's real loopback auth, delivery and participant fixture.
  const closeParticipant = await prepareUpdateParticipant({ env, project, cotalHome: env.COTAL_HOME, report });
  try {
    const space = report.participant.space;
    const manager = await setup('native service and hosted Manager', ['daemon', 'setup', '--space', space, '--json'], { timeout: 180_000 });
    assert.equal(manager?.manager?.state, 'answering', 'the native service must host an answering Manager');
    await setup('start agent', ['spawn', '--agent', 'upgrade-standin', '--on', manager.manager.instanceId,
      '--name', agentName, '--detach', '--no-events', '--space', space]);
    report.agent = { before: await waitForAgent(() => observeAgent(space), trace) };
    report.before = { versions: await versions(), service: await service() };
    const input = '{"op":"command-line"}\n';
    const startedAt = Date.now();
    const installedApp = await run(desktop, ['daemon', 'desktop'], { input });
    const extractedApp = await run(probe, [probeEntry, 'daemon', 'desktop'], { input });
    const finishedAt = Date.now();
    const extractedResponse = latestFrame(extractedApp.stdout);
    const results = extractedResponse?.result?.launchers;
    report.adoption = {
      installedApp: { version: '0.189.0', ...installedApp, response: latestFrame(installedApp.stdout) },
      extractedApp: { version: '0.197.1', ...extractedApp, response: extractedResponse,
        perLauncher: [shell, desktop, npm].map(launcher => ({
          launcher, returned: Array.isArray(results) ? results.find(row => row.launcher === launcher) ?? null : null,
        })) },
    };
    report.after = { versions: await versions(), service: await service() };
    report.agent.after = await observeAgent(space);
    report.agent.transport = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    report.agent.observationWindow = { startedAt, finishedAt };
    const before = report.agent.before.seat;
    const after = report.agent.after.seat;
    const edges = report.agent.transport.filter(event => event.lifecycleUid === before.lifecycleUid);
    const enteredConnected = edges.filter(event => event.at <= startedAt).at(-1)?.connected;
    const dropped = edges.some(event => !event.connected && event.at >= startedAt);
    const sameAgent = after?.lifecycleUid === before.lifecycleUid && after?.status !== 'offline';
    report.agent.stayedConnected = dropped ? false : report.agent.after.view !== 'current' || enteredConnected === undefined
      ? null : enteredConnected && sameAgent;
  } finally {
    try {
      // The exact fixture-created unit is stopped only after observations are complete.
      if (existsSync(receiptPath)) {
        const { unit } = JSON.parse(readFileSync(receiptPath, 'utf8'));
        report.cleanup = await run('systemctl', ['--user', 'stop', unit], { timeout: 100_000 });
      }
    } finally { await closeParticipant(); }
  }
}

assert.equal(process.platform, 'linux');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch');
const work = join(process.env.RUNNER_TEMP, 'three-copy-diagnostics');
assert.equal(process.argv[2], work);
const report = { source: process.env.GITHUB_SHA, setup: {}, startedAt: new Date().toISOString() };
try {
  await record(work, report);
} catch (error) {
  report.failure = error.message;
  throw error;
} finally {
  report.finishedAt = new Date().toISOString();
  writeFileSync(join(work, 'evidence/report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
}
