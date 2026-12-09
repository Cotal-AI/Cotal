import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { setupSpaceStreams } from '@cotal-ai/core';
import { prepareUpdateParticipant } from '../implementations/auth/smoke/update-participant.fixture.ts';
import { hostedManagerCommand, runDiagnosticCommand, verifyDesktopRuntime } from './automatic-update-platform-baseline.mjs';

const unit = 'cotal-daemon.service';
const desktop = '/usr/lib/Cotal/runtime';
const cli = '/usr/lib/Cotal/bin/cotal';
const harness = 'upgrade-standin';
const firstSeat = 'deb_proof_worker';
const secondSeat = 'deb_proof_second';
const marker = 'deb-rehearsal-seat-ready';
const defaultTargetVersion = '0.199.7';
const olderServiceAppVersion = '0.201.1';
const sourceStartKinds = { '0.189.0': 'packaged runtime', '0.199.7': 'launcher' };
const desktopSelfUpdateRefusal = 'this Cotal runtime belongs to the desktop app; npm self-update would separate it from its bundled runtime';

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

const errorNames = ['Error', 'AssertionError', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'AggregateError', 'RehearsalCommandError'];
const errorCodes = ['ERR_ASSERTION', 'ENOENT', 'EACCES', 'EPERM', 'EEXIST', 'ENOSPC', 'EADDRINUSE', 'ECONNREFUSED', 'ECONNRESET',
  'ETIMEDOUT', 'EPIPE', 'ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE'];
const bridgeCodes = ['BAD_FIELD', 'NOT_RUNNING', 'NOT_ANSWERING', 'NO_RUNTIME_DIR', 'UNSUPPORTED_PLATFORM', 'PEER_UID_MISMATCH',
  'PEER_NOT_LOCK_OWNER', 'DAEMON_LOST', 'UNAVAILABLE', 'CONFLICT', 'DEPENDENCY_UNAVAILABLE', 'LIFECYCLE_BLOCKED', 'PERMISSION_DENIED',
  'AGENTS_UNREADABLE', 'IDENTITY_UNREADABLE', 'SERVICE_ABSENT', 'SERVICE_KEPT', 'RESTART_STOPPED', 'RESTART_FAILED', 'REMOVE_FAILED',
  'STOP_NOT_SENT', 'AGENTS_CHANGED', 'LOCK_HELD', 'RESTART_ADMISSION_UNSUPPORTED', 'UNKNOWN_OP'];

const restartSentences = [
  ...['restart without stopping its agents', 'remove without stopping its agents', 'stop'].flatMap(action =>
    ['', ' (0.189.0)'].map(version => `The background service is on an older version${version} that this app can't ${action}. Nothing was changed, and its agents keep running.`)),
  "Cotal couldn't check which agents would stop, so the background service wasn't changed.",
  'The running agents could not be read, so the background service was not restarted.',
  'The running agents could not be read, so the background service was not removed.',
  'The running agents could not be read, so the background service was not stopped.',
  'The running agents could not be read again, so the background service was not stopped.',
  'The background service could not be asked to exit, so it was not stopped.',
  'The daemon changed while its stop was prepared, so it was not stopped.',
  'The background service was not stopped. Automatic start is still on.',
  'Automatic start was turned off, and it could not be turned back on. The background service is still running.',
  "We couldn't tell what set it up.",
  'The background service is busy.',
  'No background service is set up.',
  'Another copy of Cotal runs the background service, so it was not restarted.',
  'The background service could not be removed.',
  'The background service could not be restarted.',
  'The background service could not be restarted. Automatic start is off.',
  'The background service could not be restarted. Automatic start is still on.',
  'The background service restarted, but automatic start could not be read.',
  'The operation could not be completed, and no success is assumed. Settings shows the background service log.',
];

function restartReply({ command, reply }, op) {
  const nativeCode = enumValue(reply?.error?.native?.code, bridgeCodes);
  const code = command.typedCode;
  const replySentence = enumValue(reply?.error?.message, restartSentences);
  const action = nativeCode ?? code;
  const stopRetry = ['STOP_NOT_SENT', 'AGENTS_UNREADABLE'].includes(nativeCode) || ['TARGET_UNAVAILABLE', 'LOCK_HELD', 'LIFECYCLE_BLOCKED'].includes(code);
  const button = nativeCode === 'RESTART_ADMISSION_UNSUPPORTED' ? null : op === 'stop' ? stopRetry ? 'Stop again' : null
    : ['AGENTS_UNREADABLE', 'LIFECYCLE_BLOCKED'].includes(action) ? 'Check again'
    : action === 'RESTART_STOPPED' ? 'Start service' : action === 'SERVICE_ABSENT' ? 'Set up again' : action ? 'Repair' : null;
  return { ...outcome(command), code, nativeCode, replySentence, button };
}

const restartNotes = [
  '[Read, v0.199.7] Package install: desktop/src-tauri/installers/command-line/linux-postinst:1–11 only arranges the CLI link; it does not stop agents or start the service.',
  '[Read, v0.199.7] Opening the app on Linux reads status and checks releases; no restart is requested for an already-answering service (desktop/src/main.ts:320–350,1799–1804,2470–2492,2569–2580). The app’s status watch polls that service (:1744).',
  '[Read, v0.199.7] App Restart lists agents and asks for confirmation against the same IDs; it then holds new admissions and requests a native restart. There is no separate keep-agents option (desktop/src/service-manage.ts:246–263; bin/daemon/service-manage.ts:145–167,360–400,419–445).',
  '[Read, v0.199.7] Restart review copy is composed by desktop/src/service-manage.ts:50–58,96–98,171–177. On refusal, :85–94,252–260 maps AGENTS_UNREADABLE or LIFECYCLE_BLOCKED to Check again and shows the daemon sentence after the filtering in desktop/src/model.ts:652–668. Only an observed exact allow-listed sentence is copied; null means none was retained.',
  '[Read, v0.199.7] App Install refuses an already-answering older service and stops no agents; it can install/start when no daemon answers (bin/daemon/desktop.ts:833–850). App Start and packaged CLI daemon start request start without restarting a running unit (desktop.ts:273–278; command.ts:1018–1026,1052).',
  '[Read, v0.199.7] App Repair and packaged CLI daemon repair share the plan/apply path. For a same-copy mismatch Repair proposes restarting only when idle; apply asks the old daemon to prepare before native restart. Moving from another installation asks for takeover and warns agents stop (bin/daemon/desktop.ts:808–811; command.ts:1060; repair.ts:263–310,564–589,650–668).',
  '[Read, v0.199.7] Packaged CLI npm self-update refuses and changes no agents; desktop automatic npm installation is disabled (implementations/cli/src/commands/update.ts:380–382; bin/daemon/auto-update.ts:75–85,113–115).',
  '[Read, v0.199.7] App/CLI Setup checks the existing installation before sign-in. On a same-copy mismatch it asks hosted Managers to prepare an idle restart or reports pending; an incompatible other copy is refused rather than restarted (bin/daemon/desktop.ts:814–831; setup.ts:153–226,531–540,600).',
  '[Read, v0.199.7] Packaged daemon install leaves an existing recorded unit installed; daemon status reads the daemon and can repair a missing program, not a version mismatch with the same files present (bin/daemon/command.ts:276–288,518–540; install.ts:399–418,789–800). Explicit daemon stop asks before ending hosted work; a stop followed by start is different from starting an already-running service (command.ts:222–272,1018–1027).',
  '[Read, v0.199.7] The installed-generation activation helper prefers hosted handoff and otherwise waits while seats exist (bin/daemon/command.ts:731–742). This is an update handoff path; no such handoff is requested by the Debian package script.',
  '[Read, v0.189.0] The old protocol does not list service-hold-admission (bin/daemon/protocol.ts:25). An app Restart refusal is recorded without falling back to systemctl.',
  '[Read, v0.199.7] App Remove uses a separate review and confirmation with the same returned IDs (desktop/src/service-manage.ts:246–263; bin/daemon/service-manage.ts:466–498). This variant uses only that flow, with no fallback removal or service command.',
  '[Read, v0.199.7] App Stop sends the reviewed IDs unchanged (desktop/src/main.ts:2247–2257; bin/daemon/desktop.ts:273–303). Stop refusal copy is filtered at desktop.ts:584–611, and desktop/src/model.ts:680–689 maps a retryable result to Stop again. The Stop variant does not invoke that retry.',
  '[Read, v0.201.1] The older-service Restart, Remove and Stop cases use the installed app bridge. The app displays the fixed older-service reply sentence without a retry button when the bridge supplies RESTART_ADMISSION_UNSUPPORTED (bin/daemon/service-manage.ts:155–173; bin/daemon/desktop.ts:584–599; desktop/src/service-manage.ts:85–95,251–264; desktop/src/model.ts:689–695). The rehearsal records the bridge reply, with no GUI rendering or retry.',
  'The no-restart variant installs a newer package after both original seats start. Each timed sample reads status and models and submits one distinct additional fake-seat start; those probe seats are left alone. No service restart, stop or activation is requested. Worker versions are read from the immutable retained runtime of each observed worker, separately from the service-reported version.',
  'The deleted-foreign-host variant leaves an independently running supervisor whose scratch package and launch directory were removed. Both no-restart variants run the same separately installed npm CLI in the service home after sampling. The update record contains exit status, output byte counts, and two fixed phrase checks across stdout and stderr. The desktop refusal in v0.200.0 applies to explicit self-updates.',
  'The post-update sample keeps the original process, seat and attachment baselines. The version comparison uses live status immediately before and after the CLI update, and is unknown if either version is unreadable.',
  'Manager process relation compares PID and start ticks, independently of the instance ID. A new answering daemon with the same Manager process demonstrates continued ownership of the original process; a different Manager process does not. The retained field is reported separately when present.',
  'Samples are timed from the selected action returning, or from sending SIGKILL to the verified unit MainPID. The SIGKILL variant does not request a restart or stop. An attachment opening is evidenced by receiving the fixture marker; new output requires a heartbeat written after the attempt began.',
  'Original attachment samples report the local client separately from received heartbeats. A running local client alone does not establish a live connection to the seat; a timestamped heartbeat records seat output, not whether the connection stayed open afterwards.',
];

function maskedSetupStderr(stderr, root, env) {
  if (!stderr) return null;
  if (/-----BEGIN |-----END /i.test(stderr)) return '<key or credential block withheld>';
  let text = stderr.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const privateValues = [root, env.HOME, env.COTAL_HOME, ...Object.entries(env)
    .filter(([name]) => /token|secret|password|credential|(?:^|_)key(?:_|$)/i.test(name)).map(([, value]) => value)];
  for (const value of [...new Set(privateValues.filter(value => value && value.length >= 4))].sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(value, '<redacted>');
  }
  // Keep the diagnostic prose and fixed flags; omit command fragments and mutable values.
  return text.replace(/^.*(?:command(?: line)?(?: failed)?\s*:|spawn(?:Sync)?\s|npm (?:error|ERR!) command\b|\bexec(?:File)?\s*:|(?:^|[\s/])(?:cotal(?:-node|\.js)?|node|npm|npx|sudo|bash|sh|kill)\s+(?:--?\S|[a-z][\w-]*(?:\s|$))).*$/gim, '<command line withheld>')
    .replace(/`[^`\n]*`/g, '<quoted argument>')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi, '<address>')
    .replace(/[^\s<>"'`]+@(?:\[[0-9a-f:]+\]|[\w.-]+):\d+/gi, '<address>')
    .replace(/\/(?:home|root|tmp)\b[^\s<>"'`]*/g, '<path>')
    .replace(/\b(?:bearer|basic)\s+\S+/gi, '<authorization>')
    .replace(/(["']?\b(?:token|secret|password|passwd|authorization|credential|api[-_ ]?key)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, '$1<redacted>')
    .replace(/\b(?:gh[pousr]_|github_pat_)[\w-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b[A-Za-z0-9_+/=-]{24,}(?:\.[A-Za-z0-9_+/=-]+)*/g, '<token>')
    .trim().slice(0, 2048) || null;
}

function safeFailure(stage, error, root, env) {
  const command = error instanceof RehearsalCommandError ? error.command : undefined;
  const raw = typeof error?.message === 'string' ? error.message : '';
  const missingBinding = error instanceof ReferenceError && /^[A-Za-z_$][\w$]{0,63} is not defined$/.test(raw);
  const fsFailure = /^(ENOENT|EACCES|EPERM|EEXIST|ENOSPC): (no such file or directory|permission denied|operation not permitted|file already exists|no space left on device), (open|read|stat|lstat|mkdir|unlink|rmdir|realpath|scandir|rename)\b/.exec(raw);
  const commandExit = /^(?:Command failed|spawn(?:Sync)?)\b/.test(raw);
  const message = error instanceof RehearsalCommandError ? raw : missingBinding ? raw
    : fsFailure ? `${fsFailure[1]}: ${fsFailure[2]}, ${fsFailure[3]} <path>`
    : commandExit ? 'Command failed: <command and output withheld>' : null;
  return { stage, errorName: command?.errorName ?? enumValue(error?.name, errorNames) ?? 'Error',
    errorCode: enumValue(error?.code, errorCodes) ?? command?.code ?? null, ...(command ? { command } : {}),
    message: message ?? '<unclassified message withheld>', messageBytes: Buffer.byteLength(raw),
    ...(command ? { stderr: command.truncated ? '<truncated stderr withheld>' : maskedSetupStderr(error.stderr, root, env) } : {}) };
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

function installConnector(root, env, sourceVersion) {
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

function attachFirstSeat(env, cwd, space, instanceId) {
  // Give the real CLI a terminal; retain that attachment across dpkg and the explicit restart.
  const child = spawn('script', ['-qefc', `${cli} attach ${firstSeat} --space ${space} --on ${instanceId} --no-reconnect`, '/dev/null'],
    { env, cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const openedAt = Date.now();
  const result = { markerSeen: false, newOutput: false, lastHeartbeatAt: null, exit: null, signal: null, ended: false };
  let tail = '';
  const consume = bytes => {
    const text = tail + bytes.toString();
    if (text.includes(marker)) result.markerSeen = true;
    for (const match of text.matchAll(new RegExp(`${marker}:(\\d{13})(?=\\D)`, 'g'))) {
      const at = Number(match[1]);
      if (at > openedAt) result.newOutput = true;
      if (at > (result.lastHeartbeatAt ?? 0)) result.lastHeartbeatAt = at;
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

function originalAttachment(attachment, since = null, now = Date.now()) {
  const { markerSeen, lastHeartbeatAt, ended, exit, signal } = attachment.result;
  return { localClientOpen: !ended, markerSeen, exit, signal,
    lastHeartbeatAt: lastHeartbeatAt === null ? null : new Date(lastHeartbeatAt).toISOString(),
    heartbeatAgeMs: lastHeartbeatAt === null ? null : now - lastHeartbeatAt,
    outputSinceBoundary: since === null ? null : lastHeartbeatAt !== null && lastHeartbeatAt > since };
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

async function desktopRequest(call, body) {
  const command = await call('sh', ['-c', 'printf \'%s\\n\' "$2" | "$1" daemon desktop', 'desktop-bridge', cli, JSON.stringify(body)], 175_000);
  const reply = command.stdout.split('\n').map(parseJson).find(row => row?.event === 'result');
  const typedCode = enumValue(reply?.error?.code, bridgeCodes) ?? replyOutcome(reply).code;
  return { command: { ...command, program: 'cotal', typedCode }, reply };
}

function unitStartKind(source, daemonHome, sourceVersion) {
  const lines = [...source.matchAll(/^ExecStart=(.+)$/gm)];
  if (lines.length !== 1) return 'other';
  const argv = [...lines[0][1].matchAll(/"((?:\\.|[^"\\])*)"|([^\s"]+)/g)]
    .map(match => (match[1] ?? match[2]).replace(/\\([\\"])/g, '$1').replaceAll('%%', '%').replaceAll('$$', '$'));
  if (argv.length < 4 || argv.at(-3) !== `${desktop}/dist/cotal.js` || argv.at(-2) !== 'daemon' || argv.at(-1) !== 'serve'
    || !argv.slice(1, -3).every(arg => /^--[A-Za-z][A-Za-z0-9-]*(?:=[^\s"]*)?$/.test(arg))) return 'other';
  if (sourceStartKinds[sourceVersion] === 'packaged runtime' && argv[0] === '/usr/bin/cotal-node') return 'packaged runtime';
  if (sourceStartKinds[sourceVersion] !== 'launcher') return 'other';
  // v0.199.7 retains the Node executable, but ExecStart still names the installed JS entry.
  // Match the exact retained path, mode, owner and bytes to this package's bundled Node.
  const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
  const packagedHash = digest('/usr/bin/cotal-node');
  const retained = join(daemonHome, 'service-node', `${packagedHash}-node`);
  if (argv[0] !== retained) return 'other';
  const stat = lstatSync(retained);
  return stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700 && stat.nlink === 1
    && realpathSync(retained) === retained && digest(retained) === packagedHash ? 'launcher' : 'other';
}

async function rehearse({ root, call, invoke, record, setStage, env, project, restart, sourceVersion, targetVersion }) {
  const cotalHome = env.COTAL_HOME;
  const fixtureReport = {};
  let closeParticipant, attachment;
  const socket = join(env.XDG_RUNTIME_DIR, 'cotal/daemon.sock');
  try {
    setStage('check unused user unit');
    const initial = await requireCall('read unit load state', call('systemctl', ['--user', 'show', unit, '--property=LoadState']));
    assertRehearsal(/^LoadState=not-found$/m.test(initial.stdout), 'rehearsal requires an unused user unit');
    setStage('install source package');
    record(await installPackage(call, sourceVersion));
    setStage('verify installed source runtime manifest');
    verifyDesktopRuntime(desktop, sourceVersion);
    setStage('prepare loopback participant');
    closeParticipant = await prepareUpdateParticipant({ env, project, cotalHome, report: fixtureReport, label: 'deb-proof' });
    const { space } = fixtureReport.participant;
    assert.match(space, /^[A-Za-z0-9_-]{1,64}$/);
    setStage('register fixture connector');
    await requireCall('register fixture connector', invoke(['ext', 'add', installConnector(root, env, sourceVersion)]));
    setStage('disable service telemetry');
    await requireCall('disable telemetry in the service profile', invoke(['telemetry', 'off', '--json']));
    setStage('plan desktop native unit');
    const plan = parseJson((await requireCall('plan desktop native unit', invoke(['daemon', 'install', '--dry-run', '--json']))).stdout)?.result;
    assertRehearsal(plan?.unit === unit && plan.state === 'would-install' && plan.unitPath === join(env.XDG_CONFIG_HOME, 'systemd/user', unit), 'unexpected desktop unit plan');
    mkdirSync(`${plan.unitPath}.d`, { mode: 0o700, recursive: true });
    writeFileSync(join(`${plan.unitPath}.d`, 'rehearsal.conf'), '[Service]\nEnvironment=DO_NOT_TRACK=1 COTAL_TELEMETRY=off\n', { flag: 'wx' });
    // Send the install request the desktop sends over its one-request stdio bridge.
    setStage('install desktop native unit');
    const installed = await desktopRequest(call, { op: 'install' });
    if (installed.command.exit !== 0 || installed.command.timeout || installed.command.truncated || installed.reply?.ok !== true) {
      throw commandFailure('desktop bridge install request', installed.command);
    }
    setStage('verify desktop native unit start shape');
    const source = readFileSync(plan.unitPath, 'utf8');
    const startCommandKind = unitStartKind(source, join(realpathSync(cotalHome), 'daemon'), sourceVersion);
    record({ stage: 'installed desktop native unit', startCommandKind });
    assertRehearsal(startCommandKind !== 'other', 'user unit must launch the installed desktop runtime');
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
    const openAttachment = instance => attachFirstSeat(env, project, space, instance);
    await observeReplacement({ root, call, invoke, record, setStage, socket, space, instanceId, originalSeat, attachment, openAttachment, spawnSeat, restart, sourceVersion, targetVersion, unitPath: plan.unitPath, cotalHome, env });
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
  error.stderr = result.stderr;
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

function readPid(file) {
  try { return pid(readFileSync(file, 'utf8').trim()); } catch { return null; }
}

function cgroupPath(processId) {
  try { return /^0::(\/.*)$/m.exec(readFileSync(`/proc/${processId}/cgroup`, 'utf8'))?.[1] ?? null; }
  catch { return null; }
}

function maskedCgroup(path) {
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

function processIdentity(processId) {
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

function processStillPresent(before) {
  if (!before) return null;
  const after = processIdentity(before.pid);
  return after === undefined ? null : after?.startTicks === before.startTicks;
}

function countCgroupMembers(group) {
  if (!/^\/[^\n\0]*$/.test(group ?? '') || group.split('/').includes('..') || group === '/') return null;
  const members = new Set();
  function collect(dir) {
    for (const id of readFileSync(join(dir, 'cgroup.procs'), 'utf8').split(/\s+/)) if (pid(id)) members.add(id);
    for (const child of readdirSync(dir, { withFileTypes: true })) if (child.isDirectory()) collect(join(dir, child.name));
  }
  try { collect(join('/sys/fs/cgroup', group)); return members.size; } catch { return null; }
}

async function observeRestartInputs(root, call, socket, space) {
  const [native, observed] = await Promise.all([
    call('systemctl', ['--user', 'show', unit, '--property=Restart,KillMode,ControlGroup,MainPID']),
    readStatus(socket),
  ]);
  const properties = Object.fromEntries(native.stdout.split('\n').filter(line => line.includes('=')).map(line => line.split('=', 2)));
  const mainPid = pid(properties.MainPID);
  const cgroup = mainPid ? cgroupPath(mainPid) : null;
  const manager = observed.status?.managers?.find(row => row.space === space);
  const processes = { manager: processIdentity(pid(manager?.pid)) ?? null, firstSeat: processIdentity(readPid(join(root, `${firstSeat}.pid`))) ?? null,
    secondSeat: processIdentity(readPid(join(root, `${secondSeat}.pid`))) ?? null };
  return { restartPolicy: enumValue(properties.Restart, ['no', 'on-success', 'on-failure', 'on-abnormal', 'on-abort', 'on-watchdog', 'always']),
    killMode: enumValue(properties.KillMode, ['control-group', 'mixed', 'process', 'none']),
    cgroupMembers: cgroup && cgroup === properties.ControlGroup ? countCgroupMembers(cgroup) : null,
    mainPidInUnitCgroup: cgroup === null || !properties.ControlGroup ? null : cgroup === properties.ControlGroup,
    daemonProcess: processIdentity(mainPid) ?? null,
    processes, cgroups: Object.fromEntries(Object.entries({ daemon: processIdentity(mainPid), ...processes }).map(([name, process]) => {
      const path = process ? cgroupPath(process.pid) : null;
      return [name, { path: maskedCgroup(path), inServiceUnit: path && cgroup ? path === cgroup || path.startsWith(`${cgroup}/`) : null }];
    })) };
}

async function restartAction(call, record, restart, seatLifecycles, before, socket) {
  if (restart === 'systemctl') {
    const command = await call('systemctl', ['--user', 'restart', unit], 180_000);
    record({ stage: 'explicit unit restart', ...outcome(command) });
    return { command, reviewed: [] };
  }
  if (restart === 'sigkill') return killService(call, record, before, socket);
  const op = restart === 'remove' ? 'remove-service' : restart === 'stop' ? 'stop' : 'restart';
  const label = `desktop ${restart === 'desktop' ? 'restart' : restart}`;
  const requested = await desktopRequest(call, { op });
  const result = requested.reply?.result;
  const lines = result?.state === 'needs-confirm' && Array.isArray(result.lines) ? result.lines : [];
  const ids = lines.map(line => line?.id);
  const validIds = result?.state === 'needs-confirm' && Array.isArray(result.lines)
    && ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512);
  // The app sends its reviewed IDs back in order. Evidence describes each ID by position/kind
  // and length; its opaque bytes never leave the request. Match seats by their exact fixture IDs.
  const reviewed = lines.map((line, index) => {
    const id = line?.id;
    const [kind, ...parts] = typeof id === 'string' ? id.split(':') : [];
    const lifecycle = parts.at(-1);
    const seat = kind === 'agent' ? Object.entries(seatLifecycles).find(([, value]) => value && value === lifecycle)?.[0] ?? null : null;
    return { index, kind: enumValue(kind, ['agent', 'host']), idBytes: typeof id === 'string' ? Buffer.byteLength(id) : null, seat };
  });
  const replyStates = ['needs-confirm', 'restarted', 'removed', 'stopped', 'absent', 'kept'];
  record({ stage: `${label} review`, ...restartReply(requested, op),
    request: { op }, review: enumValue(result?.state, replyStates), listedCount: validIds ? ids.length : null, reviewed });
  if (requested.reply?.ok !== true || !validIds) return { command: requested.command, reviewed };
  const confirmed = await desktopRequest(call, { op, confirm: true, agents: ids });
  record({ stage: `${label} confirmation`, ...restartReply(confirmed, op),
    request: { op, confirm: true, agents: reviewed }, review: enumValue(confirmed.reply?.result?.state, replyStates) });
  return { command: confirmed.command, reviewed };
}

async function killService(call, record, before, socket) {
  const [native, observed] = await Promise.all([
    call('systemctl', ['--user', 'show', unit, '--property=MainPID,ActiveState,ControlGroup']),
    readStatus(socket),
  ]);
  const properties = Object.fromEntries(native.stdout.split('\n').filter(line => line.includes('=')).map(line => line.split('=', 2)));
  const pinned = processIdentity(before.unit.pid);
  assertRehearsal(native.exit === 0 && properties.ActiveState === 'active' && pinned && pinned.startTicks === before.daemonProcess?.startTicks
    && pinned.pid === pid(properties.MainPID) && pinned.pid === pid(observed.status?.pid)
    && properties.ControlGroup && cgroupPath(pinned.pid) === properties.ControlGroup, 'could not verify the owned unit MainPID before SIGKILL');
  const command = await call('kill', ['-KILL', '--', String(pinned.pid)]);
  record({ stage: 'SIGKILL to verified service MainPID', pid: pinned.pid, startTicks: pinned.startTicks, ...outcome(command) });
  await requireCall('send SIGKILL to verified MainPID', Promise.resolve(command));
  return { command, reviewed: [] };
}

async function observeWorkers(call, cotalHome) {
  const result = await call('systemctl', ['--user', 'list-units', '--all', '--type=service', '--no-legend', '--plain', 'cotal-daemon-worker-*.service']);
  if (result.exit !== 0 || result.truncated) return { state: 'unreadable', units: [] };
  const names = result.stdout.split('\n').map(line => line.trim().split(/\s+/, 1)[0])
    .filter(name => /^cotal-daemon-worker-[a-f0-9]{12}-[a-f0-9]{16}\.service$/.test(name));
  const units = await Promise.all(names.map(async name => {
    const shown = await call('systemctl', ['--user', 'show', name, '--property=MainPID,ActiveState']);
    const properties = Object.fromEntries(shown.stdout.split('\n').filter(line => line.includes('=')).map(line => line.split('=', 2)));
    const identity = processIdentity(pid(properties.MainPID));
    let runtimeVersion = null;
    try {
      if (identity) {
        const executable = readlinkSync(`/proc/${identity.pid}/exe`);
        const retained = dirname(executable);
        if (basename(executable) === 'cotal-node' && /^[a-f0-9]{64}$/.test(basename(retained))
          && dirname(retained) === join(realpathSync(cotalHome), 'daemon', 'daemon-runtimes')) {
          runtimeVersion = version(parseJson(readFileSync(join(retained, 'runtime/package.json'), 'utf8'))?.version);
          if (!processStillPresent(identity)) runtimeVersion = null;
        }
      }
    } catch { /* The worker may have retired between the unit read and runtime observation. */ }
    return { state: state(properties.ActiveState), process: identity ?? null, runtimeVersion };
  }));
  return { state: 'read', units };
}

async function observeReplacement({ root, call, invoke, record, setStage, socket, space, instanceId, originalSeat, attachment, openAttachment, spawnSeat, restart, sourceVersion, targetVersion, unitPath, cotalHome, env }) {
  let cursor, original, attachmentBoundary = null;
  async function snapshot(stage, live = false) {
    setStage(stage);
    const [native, cached, journal] = await Promise.all([
      call('systemctl', ['--user', 'show', unit, '--property=MainPID,ActiveState,LoadState,ExecMainStartTimestampMonotonic,NRestarts']),
      readStatus(socket, live ? 'status' : 'status-watch'), observeJournal(call, cursor),
    ]);
    cursor = journal.cursor;
    const properties = Object.fromEntries(native.stdout.split('\n').filter(line => line.includes('=')).map(line => line.split('=', 2)));
    const manager = cached.status?.managers?.find(row => row.space === space);
    const inventory = cached.status?.agents?.find(row => row.space === space);
    const seat = inventory?.agents?.find(row => row.name === firstSeat);
    const second = inventory?.agents?.find(row => row.name === secondSeat);
    const listed = value => inventory?.state === 'read' ? value !== undefined : null;
    const identity = { pid: pid(properties.MainPID), startMicros: /^\d+$/.test(properties.ExecMainStartTimestampMonotonic) ? properties.ExecMainStartTimestampMonotonic : null };
    if (original === undefined) { original = identity; originalSeat ??= uid(seat?.lifecycleUid); }
    const row = { stage, at: new Date().toISOString(), unit: { state: state(properties.ActiveState), ...identity,
      load: enumValue(properties.LoadState, ['loaded', 'not-found', 'masked', 'error']),
      restarts: /^\d+$/.test(properties.NRestarts) ? Number(properties.NRestarts) : null },
      unitFilePresent: existsSync(unitPath), daemonProcess: processIdentity(identity.pid) ?? null, managerProcess: processIdentity(pid(manager?.pid)) ?? null,
      sameProcess: identity.pid !== null && identity.pid === original?.pid && identity.startMicros !== null && identity.startMicros === original?.startMicros,
      serviceAnswers: cached.serviceAnswers, serviceError: cached.error ?? null, reportedVersion: version(cached.status?.version),
      generation: { installed: version(cached.status?.generation?.installed), running: version(cached.status?.generation?.running) },
      serviceStartedAt: timestamp(cached.status?.startedAt), managerState: state(manager?.state), managerInstanceId: uid(manager?.instanceId),
      managerRetained: typeof manager?.retained === 'boolean' ? manager.retained : null,
      inventoryState: state(inventory?.state), inventoryAt: timestamp(inventory?.observedAt), seatState: state(seat?.state), seatLifecycle: uid(seat?.lifecycleUid),
      firstSeat: { listed: listed(seat), state: state(seat?.state), lifecycle: uid(seat?.lifecycleUid) },
      secondSeat: { listed: listed(second), state: state(second?.state), lifecycle: uid(second?.lifecycleUid) },
      sameSeat: originalSeat && inventory?.state === 'read' ? originalSeat === uid(seat?.lifecycleUid) : null,
      attachment: originalAttachment(attachment, attachmentBoundary), journal: journal.rows };
    record(row);
    return row;
  }
  const before = await snapshot('initial service and first seat');
  assertRehearsal(before.reportedVersion === sourceVersion && before.unit.pid && before.managerInstanceId === instanceId, 'initial service or Manager baseline unavailable');
  if (['observe', 'observe-with-deleted-foreign-host'].includes(restart)) {
    setStage('enter no-restart observation setup');
    return observeWithoutRestart({ root, call, invoke, record, setStage, socket, space, instanceId, openAttachment, spawnSeat, snapshot, targetVersion, cotalHome,
      setAttachmentBoundary: at => { attachmentBoundary = at; }, env, sourceVersion, foreign: restart === 'observe-with-deleted-foreign-host' });
  }
  const olderServiceAction = targetVersion === olderServiceAppVersion;
  let launched;
  if (olderServiceAction) {
    setStage('start second original seat before app package replacement');
    launched = await requireCall('start second fake seat on the old service', spawnSeat(secondSeat));
    record({ stage: 'second fake seat started before app package replacement', ...outcome(launched) });
  }
  if (sourceVersion !== targetVersion) {
    setStage('install replacement package');
    const installed = await installPackage(call, targetVersion);
    record(installed);
    const replacedAt = Date.parse(installed.finishedAt);
    attachmentBoundary = replacedAt;
    await snapshot('immediately after dpkg');
    await delay(Math.max(0, 120_000 - (Date.now() - replacedAt)));
    await snapshot('two minutes after dpkg');
  }
  // Use the ordinary live status operation directly. The CLI status wrapper can repair a unit
  // whose executable is missing, which would add a service change to this observation.
  setStage('probe live daemon status');
  const status = await readStatus(socket, 'status');
  record({ stage: 'live daemon status read', serviceAnswers: status.serviceAnswers, serviceError: status.error ?? null,
    reportedVersion: version(status.status?.version), managerState: state(status.status?.managers?.find(row => row.space === space)?.state) });
  if (!olderServiceAction) {
    setStage('probe live Manager models');
    const models = await invoke(['models', '--harness', harness, '--refresh', '--on', instanceId, '--space', space, '--json']);
    record({ stage: 'live Manager models read', ...outcome(models), fixtureModel: parseJson(models.stdout)?.result?.items?.some(item => item.models?.some(model => model.id === 'rehearsal-model')) ?? false });
    setStage('probe live Manager second spawn');
    launched = await spawnSeat(secondSeat);
    record({ stage: 'live Manager second spawn', ...outcome(launched) });
    if (sourceVersion === targetVersion || restart === 'sigkill') await requireCall('start second fake seat before service action', Promise.resolve(launched));
  }
  const seatInventory = await snapshot('seat inventory before service action', true);
  const seatLifecycles = { firstSeat: seatInventory.firstSeat.lifecycle ?? originalSeat, secondSeat: seatInventory.secondSeat.lifecycle ?? uid(parseJson(launched.stdout)?.result?.lifecycleUid) };
  setStage('observe process identities before service action');
  const beforeRestart = await observeRestartInputs(root, call, socket, space);
  record({ stage: 'before service action', ...beforeRestart });
  if (olderServiceAction) {
    assertRehearsal(seatInventory.reportedVersion === sourceVersion && seatInventory.sameProcess
      && processRelation(seatInventory.daemonProcess, beforeRestart.daemonProcess) === 'same'
      && seatInventory.managerInstanceId === instanceId && seatInventory.firstSeat.listed && seatInventory.secondSeat.listed
      && seatInventory.firstSeat.lifecycle && seatInventory.secondSeat.lifecycle && Object.values(beforeRestart.processes).every(Boolean)
      && seatInventory.attachment.localClientOpen && seatInventory.attachment.outputSinceBoundary,
      'original service, both seats and the original terminal must be observed before the app request');
  }
  setStage('perform selected service action');
  const restarted = await restartAction(call, record, restart, seatLifecycles, { unit: seatInventory.unit, daemonProcess: beforeRestart.daemonProcess }, socket);
  const restartedAt = Date.parse(restarted.command.finishedAt);
  attachmentBoundary = restartedAt;
  await sampleRestart({ snapshot, record, beforeRestart, restartedAt, openAttachment, instanceId, reviewed: restarted.reviewed, seatLifecycles, preAction: seatInventory });
  setStage('restart desktop native unit');
  if (restart === 'systemctl') await requireCall('restart desktop native unit', Promise.resolve(restarted.command));
}

async function observeWithoutRestart({ root, call, invoke, record, setStage, socket, space, instanceId, openAttachment, spawnSeat, snapshot, targetVersion, cotalHome, setAttachmentBoundary, env, sourceVersion, foreign }) {
  setStage('start second original seat before package replacement');
  await requireCall('start second original fake seat', spawnSeat(secondSeat));
  const before = await snapshot('both original seats before dpkg', true);
  const identities = await observeRestartInputs(root, call, socket, space);
  record({ stage: 'process identities before replacement', ...identities, workers: await observeWorkers(call, cotalHome) });
  assertRehearsal(before.firstSeat.listed && before.secondSeat.listed && Object.values(identities.processes).every(Boolean), 'original seats and Manager must be observed before dpkg');
  let leftover;
  try {
    const commandLine = await installReconciliationCli(root, call, setStage, targetVersion);
    if (foreign) leftover = await startDeletedForeignManager({ root, setStage, record, env, sourceVersion });
    setStage('install replacement package without restarting');
    const installed = await installPackage(call, targetVersion);
    record(installed);
    const replacedAt = Date.parse(installed.finishedAt);
    setAttachmentBoundary(replacedAt);
    const sample = (stage, probeName) => sampleReplacement({ stage, probeName, call, invoke, space, instanceId, snapshot, cotalHome, before, identities, replacedAt, leftover });
    await observeReplacementWindow({ record, instanceId, openAttachment, sample, replacedAt });
    setStage('run installed command-line update after observations');
    const preUpdateVersion = version((await readStatus(socket, 'status')).status?.version);
    const result = await call(process.execPath, [commandLine, 'update', '--plain'], 175_000);
    record({ stage: 'installed command-line update --plain', ...updateProbeOutcome(result),
      ...(leftover ? { foreignManager: { ...leftover.identity, sameProcessAlive: processStillPresent(leftover.identity) } } : {}) });
    const { status, probes } = await sample('after installed command-line update', 'after_update');
    status.preUpdateReportedVersion = preUpdateVersion;
    status.reportedVersionChangedAcrossUpdate = preUpdateVersion && status.reportedVersion ? preUpdateVersion !== status.reportedVersion : null;
    await probes;
  } finally { await leftover?.close(); }
}

async function installReconciliationCli(root, call, setStage, targetVersion) {
  setStage('install isolated command-line copy for final update probe');
  const prefix = join(root, 'command-line');
  await requireCall('install released command-line package', call('npm', ['install', '--global', '--prefix', prefix,
    '--ignore-scripts', '--no-audit', '--no-fund', `cotal-ai@${targetVersion}`], 175_000));
  const pkg = join(prefix, 'lib/node_modules/cotal-ai');
  assertRehearsal(parseJson(readFileSync(join(pkg, 'package.json'), 'utf8'))?.version === targetVersion, 'unexpected command-line package version');
  return join(pkg, 'dist/cotal.js');
}

async function reserveLoopbackPort() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

function startPrivateChild(file, args, env, cwd, readyPattern) {
  const child = spawn(file, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const result = { ready: false, ended: false, stderrBytes: 0, exit: null, signal: null };
  let tail = '';
  const consume = bytes => {
    const text = tail + bytes.toString();
    if (readyPattern.test(text)) result.ready = true;
    tail = text.slice(-1024);
  };
  child.stdout.on('data', consume);
  child.stderr.on('data', bytes => { result.stderrBytes += bytes.length; consume(bytes); });
  const closed = new Promise(resolve => {
    child.once('error', () => { result.ended = true; resolve(); });
    child.once('close', (exit, signal) => { Object.assign(result, { ended: true, exit, signal }); resolve(); });
  });
  return { child, result, async close() {
    if (!result.ended) child.kill('SIGTERM');
    let timer;
    try { await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, 6000); })]); }
    finally { clearTimeout(timer); }
    if (!result.ended) { child.kill('SIGKILL'); await closed; }
  } };
}

async function startDeletedForeignManager({ root, setStage, record, env, sourceVersion }) {
  setStage('unpack isolated foreign desktop package');
  const foreign = mkdtempSync(join(root, 'foreign-'));
  const home = join(foreign, 'home'), unpacked = join(foreign, 'package'), project = join(unpacked, 'project');
  const isolated = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:COTAL_|XDG_|NODE_OPTIONS$|NODE_PATH$|DBUS_SESSION_BUS_ADDRESS$|npm_config_)/i.test(key)));
  Object.assign(isolated, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, '.cotal'),
    XDG_CONFIG_HOME: join(home, 'config'), XDG_RUNTIME_DIR: join(home, 'run'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
    XDG_STATE_HOME: join(home, 'state'), TMPDIR: join(home, 'tmp'), COTAL_SKIP_CONNECTOR_SEED: '1', NO_COLOR: '1', DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off' });
  for (const dir of [join(isolated.COTAL_HOME, 'meshes'), unpacked, ...Object.entries(isolated).filter(([key]) => key.startsWith('XDG_') || key === 'TMPDIR').map(([, value]) => value)])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  const run = async (file, argv, cwd = foreign) => ({
    ...await runDiagnosticCommand(file, argv, { cwd, env: isolated, timeoutMs: 120_000 }), program: basename(file),
  });
  await requireCall('unpack released foreign Debian package', run('dpkg-deb', ['--extract', join(process.env.DEB_REHEARSAL_DOWNLOADS, `Cotal_${sourceVersion}_amd64.deb`), unpacked]));
  mkdirSync(join(project, '.cotal'), { recursive: true, mode: 0o700 });
  const node = join(unpacked, 'usr/bin/cotal-node'), entry = join(unpacked, 'usr/lib/Cotal/runtime/dist/cotal.js');
  const space = 'foreign-deleted-host', server = `nats://127.0.0.1:${await reserveLoopbackPort()}`;
  let broker, manager;
  const close = async () => { try { await manager?.close(); } finally { await broker?.close(); } };
  try {
    setStage('start isolated foreign broker');
    const port = new URL(server).port;
    broker = startPrivateChild('nats-server', ['-a', '127.0.0.1', '-p', port, '-js', '-sd', join(home, 'broker')], isolated, home, /Server is ready/);
    await waitFor(() => broker.result, value => value.ready || value.ended, 10_000);
    assertRehearsal(broker.result.ready && !broker.result.ended, 'foreign fixture broker did not become ready');
    setStage('provision isolated open space streams');
    // Registration checks for the named JetStream space after it verifies broker connectivity.
    await setupSpaceStreams({ servers: server, space });
    setStage('register isolated open space');
    await requireCall('register isolated open space', run(node, [entry, 'meshes', 'add', space, '--server', server, '--root', project, '--mode', 'open'], project));
    setStage('start foreign Manager from unpacked CLI');
    manager = startPrivateChild(node, [entry, 'supervise', '--space', space, '--server', server], isolated, project, /manager up/);
    await waitFor(() => manager.result, value => value.ready || value.ended, 60_000);
    const identity = processIdentity(manager.child.pid);
    assertRehearsal(manager.result.ready && !manager.result.ended && identity, 'foreign fixture Manager did not become ready');
    setStage('delete only the owned foreign package and launch directory');
    assertRehearsal(realpathSync(unpacked) === unpacked && dirname(unpacked) === foreign, 'foreign package path was not owned');
    rmSync(unpacked, { recursive: true });
    assertRehearsal(!existsSync(unpacked) && processStillPresent(identity), 'foreign Manager did not survive deletion of its unpacked tree');
    record({ stage: 'foreign Manager survives deletion', foreignManager: { ...identity, sameProcessAlive: true } });
    return { identity, close };
  } catch (error) { await close(); throw error; }
}

function updateProbeOutcome(result) {
  const contains = phrase => result.stdout.includes(phrase) || result.stderr.includes(phrase);
  return { ...outcome(result), hasNoProvenCliEntry: contains('has no proven CLI entry'),
    hasDesktopSelfUpdateRefusal: contains(desktopSelfUpdateRefusal) };
}

async function sampleReplacement({ stage, probeName, call, invoke, space, instanceId, snapshot, cotalHome, before, identities, replacedAt, leftover }) {
  const sampledAt = Date.now();
  const present = Object.fromEntries(Object.entries(identities.processes).map(([name, process]) => [name, processStillPresent(process)]));
  const workerRead = observeWorkers(call, cotalHome);
  const status = await snapshot(stage, true);
  status.observedAfterMs = sampledAt - replacedAt;
  status.sameProcessesAlive = present;
  if (leftover) status.foreignManager = { ...leftover.identity, sameProcessAlive: processStillPresent(leftover.identity) };
  status.serviceProcessRelation = processRelation(identities.daemonProcess, status.daemonProcess);
  status.workers = await workerRead;
  status.originalSeatsListed = Object.fromEntries(['firstSeat', 'secondSeat'].map(seat => [seat,
    status[seat].listed == null ? null : Boolean(status[seat].listed && before[seat].lifecycle && status[seat].lifecycle === before[seat].lifecycle)]));
  const pin = status.managerInstanceId ?? instanceId;
  const probes = Promise.all([
    invoke(['models', '--harness', harness, '--refresh', '--on', pin, '--space', space, '--json'], 30_000),
    invoke(['spawn', '--harness', harness, '--on', pin, '--name', `deb_probe_${probeName}`, '--detach', '--no-events', '--space', space, '--json'], 35_000),
  ]).then(([models, launched]) => {
    status.modelsProbe = { ...outcome(models), fixtureModel: parseJson(models.stdout)?.result?.items?.some(item => item.models?.some(model => model.id === 'rehearsal-model')) ?? false };
    status.spawnProbe = outcome(launched);
  });
  return { status, probes };
}

async function observeReplacementWindow({ record, instanceId, openAttachment, sample, replacedAt }) {
  const pending = [];
  let final;
  for (const seconds of [10, 60, 120, 240, 360]) {
    await delay(Math.max(0, replacedAt + seconds * 1000 - Date.now()));
    const { status, probes } = await sample(`${seconds}s after dpkg without restart`, seconds);
    // Keep an unresponsive command from shifting the next scheduled observation.
    pending.push(probes);
    final = status;
  }
  const attachment = openAttachment(final.managerInstanceId ?? instanceId);
  try {
    await waitFor(() => attachment.result, result => result.newOutput || result.ended, 10_000);
    record({ stage: 'fresh attachment after six-minute observation', attachment: { ...attachment.result, opened: attachment.result.markerSeen } });
  } finally { attachment.close(); }
  await Promise.all(pending);
}

function processRelation(before, after) {
  if (!before || !after) return null;
  return before.pid === after.pid && before.startTicks === after.startTicks ? 'same' : 'different';
}

async function sampleRestart({ snapshot, record, beforeRestart, restartedAt, openAttachment, instanceId, reviewed, seatLifecycles, preAction }) {
  for (const seconds of [10, 60, 120]) {
    await delay(Math.max(0, restartedAt + seconds * 1000 - Date.now()));
    const present = Object.fromEntries(Object.entries(beforeRestart.processes).map(([name, process]) => [name, processStillPresent(process)]));
    const observed = await snapshot(`${seconds}s after service action`, true);
    observed.observedAfterMs = Date.parse(observed.at) - restartedAt;
    observed.sameProcessesAlive = present;
    observed.serviceProcessRelation = processRelation(beforeRestart.daemonProcess, observed.daemonProcess);
    observed.originalSeatsListed = Object.fromEntries(['firstSeat', 'secondSeat'].map(seat => [seat,
      observed[seat].listed == null || !seatLifecycles[seat] ? null : observed[seat].listed && observed[seat].lifecycle === seatLifecycles[seat]]));
    observed.serviceChanged = observed.unit.pid !== preAction.unit.pid || observed.unit.startMicros !== preAction.unit.startMicros;
    observed.unitFileChanged = observed.unitFilePresent !== preAction.unitFilePresent;
    observed.managerProcessRelation = processRelation(beforeRestart.processes.manager, observed.managerProcess);
    observed.reviewedAfter = reviewed.map(({ index, kind, seat }) => {
      const current = seat ? observed[seat] : null;
      const same = current?.lifecycle && current.lifecycle === seatLifecycles[seat];
      if (kind === 'host') return { index, kind, seat, listed: observed.serviceAnswers ? observed.managerState !== null : null, state: observed.managerState };
      return { index, kind, seat, listed: current?.listed == null ? null : Boolean(current.listed && same), state: same ? current.state : null };
    });
    if (seconds === 10) {
      const attachment = openAttachment(observed.managerInstanceId ?? instanceId);
      try {
        await waitFor(() => attachment.result, result => result.newOutput || result.ended, 10_000);
        record({ stage: 'fresh attachment after service action', attachment: { ...attachment.result, opened: attachment.result.markerSeen } });
      } finally { attachment.close(); }
    }
  }
}

async function main() {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.GITHUB_REF_TYPE === 'branch' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
    && process.platform === 'linux' && process.arch === 'x64' && process.getuid() > 0, 'use only the disposable hosted Linux dispatch');
  assert(process.env.DO_NOT_TRACK === '1' && process.env.COTAL_TELEMETRY === 'off');
  const restart = enumValue(process.env.DEB_REHEARSAL_RESTART, ['systemctl', 'desktop', 'sigkill', 'remove', 'observe', 'stop', 'observe-with-deleted-foreign-host']);
  const sourceVersion = enumValue(process.env.DEB_REHEARSAL_SOURCE, Object.keys(sourceStartKinds));
  const observing = ['observe', 'observe-with-deleted-foreign-host'].includes(restart);
  const olderServiceAction = sourceVersion === '0.189.0' && ['desktop', 'remove', 'stop'].includes(restart);
  const targetVersion = observing ? '0.200.0' : olderServiceAction ? olderServiceAppVersion : defaultTargetVersion;
  assert(restart, 'select a rehearsal restart variant');
  assert(sourceVersion, 'select a rehearsal source version');
  assert(!['remove', 'stop'].includes(restart) || sourceVersion === '0.189.0', 'Stop and Remove use the old running service');
  assert(!observing || sourceVersion === '0.199.7', 'the no-restart variant uses the newer running service');
  assert(process.env.DEB_REHEARSAL_TARGET === targetVersion, 'unexpected target release for selected action');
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
    await rehearse({ root, call, invoke: (argv, timeoutMs = 175_000) => call(cli, argv, timeoutMs), record, setStage, env, project, restart, sourceVersion, targetVersion });
  } catch (error) {
    // Unknown exception text can embed process arguments or credentials.
    writeFileSync(join(output, 'failure.txt'), `${JSON.stringify(safeFailure(stage, error, root, env), null, 2)}\n`, { mode: 0o600 });
    process.exitCode = 1;
  } finally {
    writeFileSync(join(output, 'observations.json'), `${JSON.stringify({ sourceVersion, targetVersion, restart, notes: restartNotes, rows }, null, 2)}\n`, { mode: 0o600 });
    const columns = ['stage', 'startCommandKind', 'unit', 'sameProcess', 'serviceAnswers', 'serviceError', 'reportedVersion', 'serviceStartedAt', 'managerState', 'managerInstanceId',
      'firstSeat', 'secondSeat', 'sameSeat', 'attachment', 'journal', 'restartPolicy', 'killMode', 'cgroupMembers', 'daemonProcess', 'processes', 'cgroups',
      'sameProcessesAlive', 'managerProcess', 'managerProcessRelation', 'managerRetained', 'serviceChanged', 'unitFileChanged', 'observedAfterMs',
      'generation', 'serviceProcessRelation', 'workers', 'originalSeatsListed', 'foreignManager', 'modelsProbe', 'spawnProbe', 'exit', 'outcome', 'code', 'nativeCode', 'replySentence', 'button',
      'stdoutBytes', 'stderrBytes', 'timedOut', 'truncated', 'hasNoProvenCliEntry', 'hasDesktopSelfUpdateRefusal',
      'preUpdateReportedVersion', 'reportedVersionChangedAcrossUpdate',
      'fixtureModel', 'review', 'listedCount', 'request', 'reviewedAfter'];
    const table = [columns, columns.map(() => '---'), ...rows.map(row => columns.map(key => row[key] == null ? '—' : JSON.stringify(row[key])))].map(cells => `| ${cells.join(' | ')} |`).join('\n');
    const markdown = `## Service action: ${sourceVersion} → ${targetVersion}, ${restart}\n\n${table}\n\n${restartNotes.map(note => `- ${note}`).join('\n')}\n`;
    writeFileSync(join(output, 'observations.md'), markdown, { mode: 0o600 });
    console.log(markdown);
  }
}

await main();
