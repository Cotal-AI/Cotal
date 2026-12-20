// Helpers shared by the scripts that install the desktop's Linux package over a running service on a disposable hosted
// runner. Moved unchanged from deb-over-running-service.mjs.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const unit = 'cotal-daemon.service';
export const desktop = '/usr/lib/Cotal/runtime';
export const cli = '/usr/lib/Cotal/bin/cotal';
export const harness = 'upgrade-standin';
export const firstSeat = 'deb_proof_worker';
export const secondSeat = 'deb_proof_second';
export const marker = 'deb-rehearsal-seat-ready';

export function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

export function assertRehearsal(condition, message) {
  if (!condition) throw new RehearsalCommandError(message);
}

export const enumValue = (value, allowed) => allowed.includes(value) ? value : null;
export const uid = value => typeof value === 'string' && /^[a-z0-9]{26,32}$/.test(value) ? value : null;
export const version = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) ? value : null;
export const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : null;
export const pid = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
export const state = value => enumValue(value, ['active', 'inactive', 'activating', 'deactivating', 'failed', 'ready', 'starting', 'answering', 'restarting', 'refused', 'stopping', 'stopped', 'running', 'exited', 'read', 'unreadable']);

export function outcome(call) {
  const parsed = parseJson(call.stdout);
  return { ...replyOutcome(parsed), exit: call.exit, signal: enumValue(call.signal, ['SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGINT', 'SIGHUP', 'SIGSEGV', 'SIGPIPE']),
    timedOut: call.timeout, truncated: call.truncated,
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

export const errorNames = ['Error', 'AssertionError', 'TypeError', 'RangeError', 'SyntaxError', 'AggregateError', 'RehearsalCommandError'];
export const errorCodes = ['ERR_ASSERTION', 'ENOENT', 'EACCES', 'EPERM', 'EEXIST', 'ENOSPC', 'EADDRINUSE', 'ECONNREFUSED', 'ECONNRESET',
  'ETIMEDOUT', 'EPIPE', 'ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE'];
export const bridgeCodes = ['BAD_FIELD', 'NOT_RUNNING', 'NOT_ANSWERING', 'NO_RUNTIME_DIR', 'UNSUPPORTED_PLATFORM', 'PEER_UID_MISMATCH',
  'PEER_NOT_LOCK_OWNER', 'DAEMON_LOST', 'UNAVAILABLE', 'CONFLICT', 'DEPENDENCY_UNAVAILABLE', 'LIFECYCLE_BLOCKED', 'PERMISSION_DENIED',
  'AGENTS_UNREADABLE', 'IDENTITY_UNREADABLE', 'SERVICE_ABSENT', 'SERVICE_KEPT', 'RESTART_STOPPED', 'RESTART_FAILED', 'UNKNOWN_OP'];

export function readStatus(socket, op = 'status-watch') {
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

export function installConnector(root, env, sourceVersion) {
  const fixture = join(root, 'connector');
  mkdirSync(fixture, { mode: 0o700 });
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'cotal-deb-rehearsal-fixture', version: sourceVersion, type: 'module', main: 'index.js', peerDependencies: { '@cotal-ai/core': '*' } }));
  // Keep the seat's client code outside the replaced installation; only the desktop and Manager
  // under observation should be affected by dpkg. The fixture uses the same local bearer exchange
  // as the baseline's hosted seat without printing the exchange's output.
  const core = pathToFileURL(join(import.meta.dirname, '../packages/core/dist/index.js')).href;
  const seat = join(fixture, 'seat.mjs');
  writeFileSync(seat, `import { CotalEndpoint } from ${JSON.stringify(core)};
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const e = process.env;
const command = JSON.parse(e.COTAL_BEARER_CMD);
const bearer = () => new Promise((resolve, reject) => execFile(command[0], command.slice(1), (error, stdout) => error ? reject(new Error('fixture bearer exchange failed')) : resolve(stdout.trim())));
const endpoint = new CotalEndpoint({ space: e.COTAL_SPACE, servers: e.COTAL_SERVERS, bearer,
  sentinelCreds: readFileSync(e.COTAL_SENTINEL_CREDS, 'utf8'), lifecycleUid: e.COTAL_LIFECYCLE_UID,
  card: { owner: e.COTAL_OWNER, actor: e.COTAL_ACTOR, name: e.COTAL_NAME, role: 'worker', kind: 'agent' },
  channels: [], consume: false, registerPresence: true });
endpoint.on('error', () => console.error('fixture endpoint error'));
await endpoint.start();
if ([${JSON.stringify(firstSeat)}, ${JSON.stringify(secondSeat)}].includes(e.COTAL_NAME)) {
  writeFileSync(join(${JSON.stringify(root)}, e.COTAL_NAME + '.pid'), String(process.pid), { mode: 0o600 });
}
const heartbeat = () => console.log(${JSON.stringify(marker)} + ':' + Date.now());
heartbeat();
setInterval(heartbeat, 1000);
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

export function attachFirstSeat(env, cwd, space, instanceId) {
  // Give the real CLI a terminal; retain that attachment across dpkg and the explicit restart.
  const child = spawn('script', ['-qefc', `${cli} attach ${firstSeat} --space ${space} --on ${instanceId} --no-reconnect`, '/dev/null'],
    { env, cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const openedAt = Date.now();
  const result = { markerSeen: false, newOutput: false, exit: null, signal: null, ended: false };
  let tail = '';
  const consume = bytes => {
    const text = tail + bytes.toString();
    if (text.includes(marker)) result.markerSeen = true;
    for (const match of text.matchAll(new RegExp(`${marker}:(\\d{13})(?=\\D)`, 'g'))) {
      if (Number(match[1]) > openedAt) result.newOutput = true;
    }
    tail = text.slice(-(marker.length + 15));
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

export async function observeJournal(run, cursor) {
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

export async function waitFor(read, ready, budgetMs) {
  const deadline = Date.now() + budgetMs;
  let value;
  do {
    value = await read();
    if (ready(value)) break;
    await delay(1000);
  } while (Date.now() < deadline);
  return value;
}

export async function desktopRequest(call, body) {
  const command = await call('sh', ['-c', 'printf \'%s\\n\' "$2" | "$1" daemon desktop', 'desktop-bridge', cli, JSON.stringify(body)], 175_000);
  const reply = command.stdout.split('\n').map(parseJson).find(row => row?.event === 'result');
  const typedCode = enumValue(reply?.error?.code, bridgeCodes) ?? replyOutcome(reply).code;
  return { command: { ...command, program: 'cotal', typedCode }, reply };
}

export class RehearsalCommandError extends Error {
  name = 'RehearsalCommandError';
}

export function commandFailure(label, result) {
  const error = new RehearsalCommandError(label);
  error.command = { program: result.program, label, ...outcome(result),
    exitSignal: enumValue(result.signal, ['SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGINT', 'SIGHUP', 'SIGSEGV', 'SIGPIPE']),
    errorName: enumValue(result.errorName, errorNames),
    code: result.typedCode ?? enumValue(result.errorCode, errorCodes) ?? outcome(result).code };
  return error;
}

export async function requireCall(label, pending) {
  const result = await pending;
  if (result.exit !== 0 || result.timeout || result.truncated) throw commandFailure(label, result);
  return result;
}

export function readPid(file) {
  try { return pid(readFileSync(file, 'utf8').trim()); } catch { return null; }
}

export function cgroupPath(processId) {
  try { return /^0::(\/.*)$/m.exec(readFileSync(`/proc/${processId}/cgroup`, 'utf8'))?.[1] ?? null; }
  catch { return null; }
}

export function maskedCgroup(path) {
  if (!path) return null;
  return path.split('/').map(part => {
    if (/^user-\d+\.slice$/.test(part)) return 'user-<uid>.slice';
    if (/^user@\d+\.service$/.test(part)) return 'user@<uid>.service';
    if (/^session-.*\.scope$/.test(part)) return 'session-<session>.scope';
    if (/^(?:user|app|system|init)\.slice$/.test(part) || part === '' || part === unit) return part;
    if (/^cotal-(?:manager|daemon-worker)-[a-f0-9-]+\.service$/.test(part)) return part.replace(/-[a-f0-9-]+\.service$/, '-<instance>.service');
    if (/^cotal-[a-z-]+-[a-f0-9-]+\.scope$/.test(part)) return part.replace(/-[a-f0-9-]+\.scope$/, '-<instance>.scope');
    if (part.endsWith('.slice')) return '<slice>.slice';
    if (part.endsWith('.service')) return '<unit>.service';
    if (part.endsWith('.scope')) return '<scope>.scope';
    return '<group>';
  }).join('/');
}

export function processIdentity(processId) {
  if (!processId) return null;
  try {
    const stat = readFileSync(`/proc/${processId}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    // Field 22, counted from field 3 after skipping the parenthesized comm name.
    if (!/^\d+$/.test(fields[19] ?? '') || fields[0] === 'Z' || fields[0] === 'X') return null;
    return { pid: processId, startTicks: fields[19] };
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ESRCH' ? null : undefined;
  }
}

export function processStillPresent(before) {
  if (!before) return null;
  const after = processIdentity(before.pid);
  return after === undefined ? null : after?.startTicks === before.startTicks;
}

export function countCgroupMembers(group) {
  if (!/^\/[^\n\0]*$/.test(group ?? '') || group.split('/').includes('..') || group === '/') return null;
  const members = new Set();
  function collect(dir) {
    for (const id of readFileSync(join(dir, 'cgroup.procs'), 'utf8').split(/\s+/)) if (pid(id)) members.add(id);
    for (const child of readdirSync(dir, { withFileTypes: true })) if (child.isDirectory()) collect(join(dir, child.name));
  }
  try { collect(join('/sys/fs/cgroup', group)); return members.size; } catch { return null; }
}
