import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { prepareUpdateParticipant } from '../implementations/auth/smoke/update-participant.fixture.ts';
import { hostedManagerCommand, runDiagnosticCommand, verifyDesktopRuntime } from './automatic-update-platform-baseline.mjs';

const unit = 'cotal-daemon.service';
const desktop = '/usr/lib/Cotal/runtime';
const cli = '/usr/lib/Cotal/bin/cotal';
const harness = 'upgrade-standin';
const firstSeat = 'deb_proof_worker';
const marker = 'deb-rehearsal-seat-ready';
const versions = ['0.189.0', '0.199.7'];

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function assertRehearsal(condition, message) {
  if (!condition) throw new RehearsalCommandError(message);
}

const enumValue = (value, allowed) => allowed.includes(value) ? value : null;
const uid = value => typeof value === 'string' && /^[a-z0-9]{26,32}$/.test(value) ? value : null;
const version = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) ? value : null;
const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : null;
const pid = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const state = value => enumValue(value, ['active', 'inactive', 'activating', 'deactivating', 'failed', 'ready', 'starting', 'answering', 'restarting', 'refused', 'stopping', 'stopped', 'running', 'exited', 'read', 'unreadable']);

function outcome(call) {
  const parsed = parseJson(call.stdout);
  return { ...replyOutcome(parsed), exit: call.exit, timedOut: call.timeout, truncated: call.truncated,
    stdoutBytes: Buffer.byteLength(call.stdout), stderrBytes: Buffer.byteLength(call.stderr) };
}

function replyOutcome(parsed) {
  const code = parsed?.error?.code;
  return {
    outcome: enumValue(parsed?.outcome, ['ok', 'success', 'refused', 'failed', 'unknown', 'partial']),
    code: enumValue(code, ['USAGE_INVALID', 'TARGET_NOT_FOUND', 'TARGET_UNAVAILABLE', 'OPERATION_FAILED', 'OPERATION_UNKNOWN',
      'OPERATION_PARTIAL', 'LIFECYCLE_BLOCKED', 'DEPENDENCY_UNAVAILABLE', 'PERMISSION_DENIED', 'SCHEMA_INVALID', 'UNSUPPORTED', 'CONFLICT', 'INTERNAL']),
  };
}

const errorNames = ['Error', 'AssertionError', 'TypeError', 'RangeError', 'SyntaxError', 'AggregateError', 'RehearsalCommandError'];
const errorCodes = ['ERR_ASSERTION', 'ENOENT', 'EACCES', 'EPERM', 'EEXIST', 'ENOSPC', 'EADDRINUSE', 'ECONNREFUSED', 'ECONNRESET',
  'ETIMEDOUT', 'EPIPE', 'ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE'];
const bridgeCodes = ['BAD_FIELD', 'NOT_RUNNING', 'NOT_ANSWERING', 'NO_RUNTIME_DIR', 'UNSUPPORTED_PLATFORM', 'PEER_UID_MISMATCH',
  'PEER_NOT_LOCK_OWNER', 'DAEMON_LOST', 'UNAVAILABLE', 'CONFLICT', 'DEPENDENCY_UNAVAILABLE', 'LIFECYCLE_BLOCKED', 'PERMISSION_DENIED'];

function safeFailure(stage, error) {
  const command = error instanceof RehearsalCommandError ? error.command : undefined;
  return { stage, errorName: command?.errorName ?? enumValue(error?.name, errorNames) ?? 'Error',
    errorCode: enumValue(error?.code, errorCodes) ?? command?.code ?? null, ...(command ? { command } : {}),
    ...(error instanceof RehearsalCommandError && !command ? { reason: error.message } : {}) };
}

function readStatus(socket, op = 'status-watch') {
  return new Promise(resolve => {
    const client = createConnection(socket);
    const id = randomUUID().replaceAll('-', '');
    let response = '';
    const finish = result => { client.destroy(); resolve(result); };
    client.setTimeout(8000, () => finish({ serviceAnswers: false, error: 'timeout' }));
    client.once('error', () => finish({ serviceAnswers: false, error: 'socket error' }));
    client.once('close', () => finish({ serviceAnswers: false, error: 'closed without reply' }));
    client.once('connect', () => client.write(`${JSON.stringify({ v: 1, id, op })}\n`));
    client.setEncoding('utf8').on('data', chunk => {
      response += chunk;
      if (response.length > 1024 * 1024) return finish({ serviceAnswers: false, error: 'reply too large' });
      const end = response.indexOf('\n');
      if (end === -1) return;
      const reply = parseJson(response.slice(0, end));
      if (reply?.id !== id) return finish({ serviceAnswers: false, error: 'unmatched reply' });
      finish({ serviceAnswers: true, ...(reply.ok && (op === 'status' || reply.event === 'status') ? { status: reply.result } : { error: 'status refused' }) });
    });
  });
}

function installConnector(root, env) {
  const fixture = join(root, 'connector');
  mkdirSync(fixture, { mode: 0o700 });
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'cotal-deb-rehearsal-fixture', version: versions[0], type: 'module', main: 'index.js', peerDependencies: { '@cotal-ai/core': '*' } }));
  // Keep the seat's client code outside the replaced installation; only the desktop and Manager
  // under observation should be affected by dpkg. The fixture uses the same local bearer exchange
  // as the baseline's hosted seat without printing the exchange's output.
  const core = pathToFileURL(join(import.meta.dirname, '../packages/core/dist/index.js')).href;
  const seat = join(fixture, 'seat.mjs');
  writeFileSync(seat, `import { CotalEndpoint } from ${JSON.stringify(core)};
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
const e = process.env;
const command = JSON.parse(e.COTAL_BEARER_CMD);
const bearer = () => new Promise((resolve, reject) => execFile(command[0], command.slice(1), (error, stdout) => error ? reject(new Error('fixture bearer exchange failed')) : resolve(stdout.trim())));
const endpoint = new CotalEndpoint({ space: e.COTAL_SPACE, servers: e.COTAL_SERVERS, bearer,
  sentinelCreds: readFileSync(e.COTAL_SENTINEL_CREDS, 'utf8'), lifecycleUid: e.COTAL_LIFECYCLE_UID,
  card: { owner: e.COTAL_OWNER, actor: e.COTAL_ACTOR, name: e.COTAL_NAME, role: 'worker', kind: 'agent' },
  channels: [], consume: false, registerPresence: true });
endpoint.on('error', () => console.error('fixture endpoint error'));
await endpoint.start();
console.log(${JSON.stringify(marker)});
setInterval(() => {}, 1000);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => endpoint.stop().finally(() => process.exit(0)));
`);
  writeFileSync(join(fixture, 'index.js'), `import { registry } from '@cotal-ai/core';
registry.register({ kind: 'connector', name: ${JSON.stringify(harness)}, requires: ['node'],
  listModels: () => ({ source: 'rehearsal fixture', models: [{ id: 'rehearsal-model' }] }),
  buildLaunch: o => ({ command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(seat)}], env: {
    PATH: ${JSON.stringify(env.PATH)}, HOME: ${JSON.stringify(env.HOME)}, DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off',
    COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers), COTAL_OWNER: o.userAuth.owner, COTAL_ACTOR: o.userAuth.actor,
    COTAL_SENTINEL_CREDS: o.userAuth.sentinelCredsPath, COTAL_BEARER_CMD: JSON.stringify(o.userAuth.bearerCmd),
    COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid),
  } }),
});
`);
  return fixture;
}

function attachFirstSeat(env, cwd, space, instanceId) {
  // Give the real CLI a terminal; retain that attachment across dpkg and the explicit restart.
  const child = spawn('script', ['-qefc', `${cli} attach ${firstSeat} --space ${space} --on ${instanceId} --no-reconnect`, '/dev/null'],
    { env, cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const result = { markerSeen: false, exit: null, signal: null, ended: false };
  let tail = '';
  const consume = bytes => {
    const text = tail + bytes.toString();
    if (text.includes(marker)) result.markerSeen = true;
    tail = text.slice(-marker.length);
  };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  child.stdin.on('error', () => {});
  child.once('error', () => { result.ended = true; });
  child.once('close', (exit, signal) => Object.assign(result, { ended: true, exit, signal }));
  return { result, close() { child.stdin.destroy(); if (!result.ended && child.pid) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  } } };
}

const journalMessages = [
  'Starting Cotal machine daemon...', 'Started Cotal machine daemon.', 'Stopping Cotal machine daemon...',
  'Stopped Cotal machine daemon.', 'cotal-daemon.service: Deactivated successfully.',
];

async function observeJournal(run, cursor) {
  const result = await run('journalctl', ['--user', '--unit', unit, '--output=json', '--show-cursor', '--no-pager', ...(cursor ? ['--after-cursor', cursor] : [])]);
  if (result.exit !== 0 || result.truncated) return { rows: { ...outcome(result), entries: null, lastLines: [] }, cursor };
  const lines = result.stdout.split('\n').filter(Boolean);
  const entries = lines.map(parseJson).filter(Boolean);
  const next = lines.at(-1)?.match(/^-- cursor: ([A-Za-z0-9;=:-]+)$/)?.[1] ?? entries.at(-1)?.__CURSOR;
  // Keep the last lines in order. Only fixed systemd messages can be copied, and only from
  // systemd itself; arbitrary product log text is represented by its metadata and length.
  const lastLines = entries.slice(-5).map(entry => {
    const text = typeof entry.MESSAGE === 'string' ? entry.MESSAGE : '';
    return { micros: /^\d{12,18}$/.test(entry.__REALTIME_TIMESTAMP) ? entry.__REALTIME_TIMESTAMP : null,
      priority: /^[0-7]$/.test(entry.PRIORITY) ? entry.PRIORITY : null, pid: pid(entry._PID),
      message: entry._COMM === 'systemd' && journalMessages.includes(text) ? text : null, messageBytes: Buffer.byteLength(text) };
  });
  return { rows: { entries: entries.length, lastLines }, cursor: typeof next === 'string' ? next : cursor };
}

async function waitFor(read, ready, budgetMs) {
  const deadline = Date.now() + budgetMs;
  let value;
  do {
    value = await read();
    if (ready(value)) break;
    await delay(1000);
  } while (Date.now() < deadline);
  return value;
}

async function rehearse({ root, call, invoke, record, setStage, env, project }) {
  const cotalHome = env.COTAL_HOME;
  const fixtureReport = {};
  let closeParticipant, attachment;
  const socket = join(env.XDG_RUNTIME_DIR, 'cotal/daemon.sock');
  try {
    setStage('check unused user unit');
    const initial = await requireCall('read unit load state', call('systemctl', ['--user', 'show', unit, '--property=LoadState']));
    assertRehearsal(/^LoadState=not-found$/m.test(initial.stdout), 'rehearsal requires an unused user unit');
    setStage('install source package');
    record(await installPackage(call, versions[0]));
    setStage('verify installed source runtime manifest');
    verifyDesktopRuntime(desktop, versions[0]);
    setStage('prepare loopback participant');
    closeParticipant = await prepareUpdateParticipant({ env, project, cotalHome, report: fixtureReport, label: 'deb-proof' });
    const { space } = fixtureReport.participant;
    assert.match(space, /^[A-Za-z0-9_-]{1,64}$/);
    setStage('register fixture connector');
    await requireCall('register fixture connector', invoke(['ext', 'add', installConnector(root, env)]));
    setStage('disable service telemetry');
    await requireCall('disable telemetry in the service profile', invoke(['telemetry', 'off', '--json']));
    setStage('plan desktop native unit');
    const plan = parseJson((await requireCall('plan desktop native unit', invoke(['daemon', 'install', '--dry-run', '--json']))).stdout)?.result;
    assertRehearsal(plan?.unit === unit && plan.state === 'would-install' && plan.unitPath === join(env.XDG_CONFIG_HOME, 'systemd/user', unit), 'unexpected desktop unit plan');
    mkdirSync(`${plan.unitPath}.d`, { mode: 0o700, recursive: true });
    writeFileSync(join(`${plan.unitPath}.d`, 'rehearsal.conf'), '[Service]\nEnvironment=DO_NOT_TRACK=1 COTAL_TELEMETRY=off\n', { flag: 'wx' });
    // Send the install request the desktop sends over its one-request stdio bridge.
    setStage('install desktop native unit');
    const installed = await call('sh', ['-c',
      'printf \'%s\\n\' \'{"op":"install"}\' | "$1" daemon desktop', 'desktop-install', cli], 175_000);
    const installResult = installed.stdout.split('\n').map(parseJson).find(row => row?.event === 'result');
    const bridgeCode = enumValue(installResult?.error?.code, bridgeCodes) ?? replyOutcome(installResult).code;
    if (installed.exit !== 0 || installed.timeout || installed.truncated || installResult?.ok !== true) {
      throw commandFailure('desktop bridge install request', { ...installed, program: 'cotal', typedCode: bridgeCode });
    }
    const source = readFileSync(plan.unitPath, 'utf8');
    assertRehearsal(source.includes('/usr/bin/cotal-node') && source.includes(`${desktop}/dist/cotal.js`), 'user unit must launch the installed desktop runtime');
    setStage('start hosted Manager');
    const setup = parseJson((await requireCall('start hosted Manager', invoke(hostedManagerCommand(space)))).stdout)?.result;
    const instanceId = uid(setup?.manager?.instanceId);
    assertRehearsal(setup?.manager?.state === 'answering' && instanceId, 'initial hosted Manager did not answer');
    const spawnSeat = name => invoke(['spawn', '--harness', harness, '--on', instanceId, '--name', name, '--detach', '--no-events', '--space', space, '--json']);
    setStage('start first fake seat');
    const first = await requireCall('start first fake seat', spawnSeat(firstSeat));
    const originalSeat = uid(parseJson(first.stdout)?.result?.lifecycleUid);
    setStage('attach to first fake seat');
    attachment = attachFirstSeat(env, project, space, instanceId);
    await waitFor(() => attachment.result, result => result.markerSeen || result.ended, 20_000);
    assertRehearsal(attachment.result.markerSeen && !attachment.result.ended, 'initial terminal attachment did not see the fake seat');
    await observeReplacement({ call, invoke, record, setStage, socket, space, instanceId, originalSeat, attachment, spawnSeat });
  } finally {
    try { attachment?.close(); }
    finally { await closeParticipant?.(); }
  }
}

class RehearsalCommandError extends Error {
  name = 'RehearsalCommandError';
}

function commandFailure(label, result) {
  const error = new RehearsalCommandError(label);
  error.command = { program: result.program, label, ...outcome(result),
    exitSignal: enumValue(result.signal, ['SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGINT', 'SIGHUP', 'SIGSEGV', 'SIGPIPE']),
    errorName: enumValue(result.errorName, errorNames),
    code: result.typedCode ?? enumValue(result.errorCode, errorCodes) ?? outcome(result).code };
  return error;
}

async function requireCall(label, pending) {
  const result = await pending;
  if (result.exit !== 0 || result.timeout || result.truncated) throw commandFailure(label, result);
  return result;
}

async function installPackage(call, target) {
  const result = await requireCall(`install desktop ${target}`, call('sudo', ['-n', 'env', 'DO_NOT_TRACK=1', 'COTAL_TELEMETRY=off', 'dpkg', '--install',
    join(process.env.DEB_REHEARSAL_DOWNLOADS, `Cotal_${target}_amd64.deb`)], 120_000).then(row => ({ ...row, program: 'dpkg' })));
  return { stage: `dpkg install ${target}`, startedAt: result.startedAt, finishedAt: result.finishedAt, ...outcome(result) };
}

async function observeReplacement({ call, invoke, record, setStage, socket, space, instanceId, originalSeat, attachment, spawnSeat }) {
  let cursor, original;
  async function snapshot(stage) {
    setStage(stage);
    const [native, cached, journal] = await Promise.all([
      call('systemctl', ['--user', 'show', unit, '--property=MainPID,ActiveState,ExecMainStartTimestampMonotonic']),
      readStatus(socket), observeJournal(call, cursor),
    ]);
    cursor = journal.cursor;
    const properties = Object.fromEntries(native.stdout.split('\n').filter(line => line.includes('=')).map(line => line.split('=', 2)));
    const manager = cached.status?.managers?.find(row => row.space === space);
    const inventory = cached.status?.agents?.find(row => row.space === space);
    const seat = inventory?.agents?.find(row => row.name === firstSeat);
    const identity = { pid: pid(properties.MainPID), startMicros: /^\d+$/.test(properties.ExecMainStartTimestampMonotonic) ? properties.ExecMainStartTimestampMonotonic : null };
    if (stage === 'before dpkg') { original = identity; originalSeat ??= uid(seat?.lifecycleUid); }
    const row = { stage, at: new Date().toISOString(), unit: { state: state(properties.ActiveState), ...identity },
      sameProcess: identity.pid !== null && identity.pid === original?.pid && identity.startMicros !== null && identity.startMicros === original?.startMicros,
      serviceAnswers: cached.serviceAnswers, serviceError: cached.error ?? null, reportedVersion: version(cached.status?.version),
      serviceStartedAt: timestamp(cached.status?.startedAt), managerState: state(manager?.state), managerInstanceId: uid(manager?.instanceId),
      inventoryState: state(inventory?.state), inventoryAt: timestamp(inventory?.observedAt), seatState: state(seat?.state), seatLifecycle: uid(seat?.lifecycleUid),
      sameSeat: originalSeat && inventory?.state === 'read' ? originalSeat === uid(seat?.lifecycleUid) : null,
      attachment: { ...attachment.result, open: attachment.result.markerSeen && !attachment.result.ended }, journal: journal.rows };
    record(row);
    return row;
  }
  const before = await snapshot('before dpkg');
  assertRehearsal(before.reportedVersion === versions[0] && before.unit.pid && before.managerInstanceId === instanceId, 'initial service or Manager baseline unavailable');
  setStage('install replacement package');
  const installed = await installPackage(call, versions[1]);
  record(installed);
  const replacedAt = Date.parse(installed.finishedAt);
  await snapshot('immediately after dpkg');
  await delay(Math.max(0, 120_000 - (Date.now() - replacedAt)));
  await snapshot('two minutes after dpkg');
  // Use the ordinary live status operation directly. The CLI status wrapper can repair a unit
  // whose executable is missing, which would add a service change to this observation.
  setStage('probe live daemon status');
  const status = await readStatus(socket, 'status');
  record({ stage: 'live daemon status read', serviceAnswers: status.serviceAnswers, serviceError: status.error ?? null,
    reportedVersion: version(status.status?.version), managerState: state(status.status?.managers?.find(row => row.space === space)?.state) });
  setStage('probe live Manager models');
  const models = await invoke(['models', '--harness', harness, '--refresh', '--on', instanceId, '--space', space, '--json']);
  record({ stage: 'live Manager models read', ...outcome(models), fixtureModel: parseJson(models.stdout)?.result?.items?.some(item => item.models?.some(model => model.id === 'rehearsal-model')) ?? false });
  setStage('probe live Manager second spawn');
  const launched = await spawnSeat('deb_proof_second');
  record({ stage: 'live Manager second spawn', ...outcome(launched) });
  setStage('restart desktop native unit');
  const restarted = await call('systemctl', ['--user', 'restart', unit], 180_000);
  record({ stage: 'explicit unit restart', ...outcome(restarted) });
  if (restarted.exit === 0) {
    await waitFor(() => readStatus(socket), row => row.status?.managers?.some(manager => manager.space === space && manager.state === 'answering'), 90_000);
  }
  await snapshot('after explicit restart');
  setStage('restart desktop native unit');
  await requireCall('restart desktop native unit', Promise.resolve(restarted));
}

async function main() {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.GITHUB_REF_TYPE === 'branch' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
    && process.platform === 'linux' && process.arch === 'x64' && process.getuid() > 0, 'use only the disposable hosted Linux dispatch');
  assert(process.env.DO_NOT_TRACK === '1' && process.env.COTAL_TELEMETRY === 'off');
  const root = mkdtempSync('/tmp/cotal-deb-');
  const project = join(root, 'project');
  const output = join(process.env.RUNNER_TEMP, 'deb-rehearsal-evidence');
  const env = { ...process.env, COTAL_HOME: join(process.env.HOME, '.cotal'), XDG_CONFIG_HOME: join(process.env.HOME, '.config'), TMPDIR: root };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  mkdirSync(join(project, '.cotal'), { mode: 0o700, recursive: true });
  mkdirSync(output, { mode: 0o700, recursive: true });
  const call = async (file, argv, timeoutMs = 20_000) => ({
    ...await runDiagnosticCommand(file, argv, { cwd: project, env, timeoutMs }), program: basename(file),
  });
  const rows = [];
  const record = row => rows.push(row);
  let stage = 'initialize rehearsal';
  const setStage = name => { stage = name; };
  try {
    await rehearse({ root, call, invoke: argv => call(cli, argv, 175_000), record, setStage, env, project });
  } catch (error) {
    // Write only our fixed labels and numeric/enum command evidence. Fixture exception text and
    // process output stay out of the evidence even when the runner fails before observations.
    writeFileSync(join(output, 'failure.txt'), `${JSON.stringify(safeFailure(stage, error), null, 2)}\n`, { mode: 0o600 });
    process.exitCode = 1;
  } finally {
    writeFileSync(join(output, 'observations.json'), `${JSON.stringify({ versions, rows }, null, 2)}\n`, { mode: 0o600 });
    const columns = ['stage', 'unit', 'sameProcess', 'serviceAnswers', 'serviceError', 'reportedVersion', 'serviceStartedAt', 'managerState', 'managerInstanceId', 'seatState', 'sameSeat', 'attachment', 'journal', 'exit', 'outcome', 'code', 'fixtureModel'];
    const table = [columns, columns.map(() => '---'), ...rows.map(row => columns.map(key => row[key] == null ? '—' : JSON.stringify(row[key])))].map(cells => `| ${cells.join(' | ')} |`).join('\n');
    writeFileSync(join(output, 'observations.md'), `${table}\n`, { mode: 0o600 });
    console.log(table);
  }
}

await main();
