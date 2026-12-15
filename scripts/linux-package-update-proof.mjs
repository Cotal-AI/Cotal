// Moves an installed Linux .deb from N to N+1 through the package's own system worker on a disposable hosted runner,
// with the desktop's user service and a hosted Manager running, and reads whether they take up N+1 by themselves.
// The timer route also runs one fake seat. Everything printed is a fixed word, a count or a stage label.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareUpdateParticipant } from '../implementations/auth/smoke/update-participant.fixture.ts';
import { hostedManagerCommand, runDiagnosticCommand } from './automatic-update-platform-baseline.mjs';
import {
  unit, cli, harness, firstSeat, parseJson, assertRehearsal, enumValue, uid, version, pid, errorNames, errorCodes,
  readStatus, installConnector, waitFor, desktopRequest, RehearsalCommandError, commandFailure, requireCall, readPid,
  processIdentity, processStillPresent,
} from './deb-package-helpers.mjs';

const routes = ['timer', 'cli', 'app'];
const readingTimes = [0, 5, 15, 30, 60, 120, 300];
const port = 18395;
const updaterFiles = ['/usr/lib/Cotal/package-update', '/usr/lib/Cotal/cotal.sources', '/usr/share/keyrings/cotal-archive.asc',
  '/usr/lib/systemd/system/cotal-package-update@.service', '/usr/lib/systemd/system/cotal-package-update.timer',
  '/usr/share/polkit-1/rules.d/49-cotal-package-update.rules'];
const receiptReasons = ['', 'available', 'signature', 'locked', 'network', 'metadata', 'install', 'unsupported'];
// Each counted line is the daemon's own, matched by a fixed part of its text.
const journalLines = [
  ['generation changed', /installed CLI generation changed to /],
  ['activation deferred', / activation deferred: /],
  ['activation pending: waiting for seats', / activation pending: waiting for \d+ seat\(s\)/],
  ['activation pending: other reason', / activation pending: (?!waiting for \d+ seat\(s\))/],
  ['no verified native launch marker', /no verified native launch marker/],
  ['update still finishing', /this daemon's update is still finishing/],
  ['private runtime copy refused', /Private runtime copy refused/],
  ['hosted Managers retained', /restarting native service with hosted Managers retained/],
  ['stopping owned children', /stopping owned children for native service restart/],
  ['activated worker', /daemon: activated worker \S+ with machine connections retained/],
];

function ask(socket, body) {
  return new Promise(resolve => {
    const client = createConnection(socket);
    const id = randomUUID().replaceAll('-', '');
    let response = '';
    const finish = reply => { client.destroy(); resolve(reply); };
    client.setTimeout(15_000, () => finish(undefined));
    client.once('error', () => finish(undefined));
    client.once('close', () => finish(undefined));
    client.once('connect', () => client.write(`${JSON.stringify({ v: 1, id, ...body })}\n`));
    client.setEncoding('utf8').on('data', chunk => {
      response += chunk;
      const end = response.indexOf('\n');
      if (end !== -1) finish(parseJson(response.slice(0, end)));
    });
  });
}

async function hostedWorkflows(socket) {
  const reply = await ask(socket, { op: 'managers-prepare-restart', checkWorkflowsOnly: true });
  if (reply?.ok === true) return 'none';
  return reply?.error?.code === 'GENERATION_PENDING' ? 'active' : 'unread';
}

async function installedVersion(call) {
  const result = await call('dpkg-query', ['-W', '-f=${db:Status-Status} ${Version}', 'cotal']);
  const [status, value] = result.stdout.trim().split(' ');
  return status === 'installed' ? version(value) : null;
}

function readReceipt(name) {
  try { return parseJson(readFileSync(join('/var/lib/cotal-package-update', name), 'utf8')); } catch { return undefined; }
}

async function reading(call, socket, space) {
  const [native, live, workers] = await Promise.all([
    call('systemctl', ['--user', 'show', unit, '--property=MainPID,ExecMainStartTimestampMonotonic']),
    readStatus(socket, 'status'),
    call('systemctl', ['--user', 'list-units', '--plain', '--no-legend', '--all', 'cotal-daemon-worker-*.service']),
  ]);
  const properties = Object.fromEntries(native.stdout.split('\n').filter(line => line.includes('=')).map(line => line.split('=', 2)));
  const manager = live.status?.managers?.find(row => row.space === space);
  const inventory = live.status?.agents?.find(row => row.space === space);
  const seat = inventory?.state === 'read' ? inventory.agents.find(row => row.name === firstSeat) : undefined;
  return {
    service: { pid: pid(properties.MainPID), start: /^\d+$/.test(properties.ExecMainStartTimestampMonotonic ?? '') ? properties.ExecMainStartTimestampMonotonic : null },
    serviceVersion: version(live.status?.version), managerPresent: Boolean(manager), managerVersion: version(manager?.managerVersion),
    managerInstance: uid(manager?.instanceId), manager: processIdentity(pid(manager?.pid)) ?? null,
    inventoryRead: inventory?.state === 'read', seatLifecycle: uid(seat?.lifecycleUid),
    pinRefused: typeof live.status?.runtimeNotice === 'string' && live.status.runtimeNotice.includes('Private runtime copy refused'),
    workerUnits: workers.stdout.split('\n').filter(line => /^cotal-daemon-worker-[a-f0-9]+-[a-f0-9]+\.service\s+loaded\s+active\s/.test(line)).length,
  };
}

function words(versions, before, now, withSeat) {
  const versionWord = value => value === versions.source ? 'old' : value === versions.target ? 'new' : value ? 'other' : 'absent';
  const managerAlive = processStillPresent(before.manager);
  const seatAlive = withSeat ? processStillPresent(before.seat) : null;
  return {
    service: versionWord(now.serviceVersion),
    serviceRestarted: now.service.pid === null ? 'unknown' : now.service.pid !== before.service.pid || now.service.start !== before.service.start ? 'yes' : 'no',
    manager: !now.managerPresent ? 'absent' : now.managerVersion ? versionWord(now.managerVersion) : 'unreported',
    managerRestarted: managerAlive === false || (now.managerInstance && now.managerInstance !== before.managerInstance) ? 'yes' : managerAlive ? 'no' : 'unknown',
    seatLifecycle: !withSeat || !now.seatLifecycle ? 'none' : !now.inventoryRead ? 'unread' : now.seatLifecycle === before.seatLifecycle ? 'same' : 'changed',
    seatAlive: !withSeat ? 'none' : seatAlive === true ? 'yes' : seatAlive === false ? 'no' : 'unknown',
    daemonPath: now.workerUnits > 0 ? 'worker' : 'plain',
  };
}

const line = (label, w) => `${label}: service ${w.service}, restarted ${w.serviceRestarted}; manager ${w.manager}, restarted ${w.managerRestarted}; `
  + `seat lifecycle ${w.seatLifecycle}, alive ${w.seatAlive}; daemon path ${w.daemonPath}`;

async function move(route, call, say) {
  if (route === 'timer') {
    const app = await call('pgrep', ['-x', 'cotal-desktop']);
    say(`app: ${app.exit === 1 ? 'closed' : 'open'}`);
    assertRehearsal(app.exit === 1, 'the timer route needs the app closed');
    const started = await call('sudo', ['-n', 'systemctl', 'start', 'cotal-package-update@scheduled.service'], 1_900_000);
    say(`route timer: scheduled unit exit ${started.exit}`);
    return;
  }
  const asUser = await call('systemctl', ['--system', '--no-ask-password', 'start', 'cotal-package-update@install.service'], 1_900_000);
  say(`button call as user: exit ${asUser.exit}`);
  if (asUser.exit === 0) return;
  const asRoot = await call('sudo', ['-n', 'systemctl', '--system', '--no-ask-password', 'start', 'cotal-package-update@install.service'], 1_900_000);
  say(`button unit started as root: exit ${asRoot.exit}`);
  say('polkit rule: not exercised (no local active session on a hosted runner)');
}

async function countJournal(call, since) {
  const result = await call('sudo', ['-n', 'journalctl', `_UID=${process.getuid()}`, '--since', `@${Math.floor(since / 1000)}`, '-o', 'cat', '--no-pager'], 60_000);
  if (result.exit !== 0 || result.truncated) return null;
  const text = result.stdout.split('\n');
  return Object.fromEntries(journalLines.map(([name, pattern]) => [name, text.filter(row => pattern.test(row)).length]));
}

function grade(route, counts, rows) {
  const withSeat = route === 'timer';
  const moved = counts && (counts['activated worker'] + counts['hosted Managers retained'] + (withSeat ? 0 : counts['stopping owned children'])) > 0;
  const held = rows.some(({ w }) => w.service === 'new' && (!withSeat || (w.seatLifecycle === 'same' && w.seatAlive === 'yes')));
  if (moved && held) return 'PASS';
  const last = rows.at(-1)?.w;
  const reason = !counts ? 'journal unread'
    : counts['no verified native launch marker'] > 0 ? (last?.daemonPath === 'worker' ? 'verifyOwner' : 'not owned')
    : counts['private runtime copy refused'] > 0 || rows.some(row => row.pinRefused) ? 'pin refused'
    : counts['activation pending: waiting for seats'] > 0 ? 'branch 3'
    : counts['generation changed'] === 0 && last?.service === 'old' ? 'blocked'
    : 'unexplained';
  return `FAIL (${reason})`;
}

async function prove({ route, versions, root, project, env, call, invoke, say, setStage }) {
  const cotalHome = env.COTAL_HOME;
  const socket = join(env.XDG_RUNTIME_DIR, 'cotal/daemon.sock');
  const fixtureReport = {};
  const packages = join(process.env.RUNNER_TEMP, 'proof/packages');
  let closeParticipant, server;
  try {
    setStage('check unused user unit');
    const initial = await requireCall('read unit load state', call('systemctl', ['--user', 'show', unit, '--property=LoadState']));
    assertRehearsal(/^LoadState=not-found$/m.test(initial.stdout), 'the proof requires an unused user unit');
    setStage('install N');
    await requireCall('install N', call('sudo', ['-n', 'env', 'DO_NOT_TRACK=1', 'COTAL_TELEMETRY=off', 'dpkg', '--install', join(packages, `Cotal_${versions.source}_amd64.deb`)], 300_000));
    const installedBefore = await installedVersion(call);
    say(`package before: ${installedBefore === versions.source ? 'N' : 'other'}`);
    const missing = updaterFiles.filter(file => !existsSync(file));
    say(`updater files: ${missing.length === 0 ? 'present' : `${missing.length} missing`}`);
    assertRehearsal(installedBefore === versions.source && missing.length === 0, 'N or its updater files are not installed');
    // The route starts the timer's unit itself; a timer run during the setup would move the package too early.
    await requireCall('stop the updater timer', call('sudo', ['-n', 'systemctl', 'stop', 'cotal-package-update.timer']));
    setStage('serve the loopback repository');
    server = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', join(process.env.RUNNER_TEMP, 'proof/repository')], { stdio: 'ignore' });
    const served = await waitFor(() => fetch(`http://127.0.0.1:${port}/apt/dists/stable/InRelease`).then(response => response.ok, () => false), Boolean, 20_000);
    assertRehearsal(served, 'the loopback repository did not answer');
    setStage('prepare loopback participant');
    closeParticipant = await prepareUpdateParticipant({ env, project, cotalHome, report: fixtureReport, label: 'package-update-proof' });
    const { space } = fixtureReport.participant;
    assert.match(space, /^[A-Za-z0-9_-]{1,64}$/);
    setStage('register fixture connector');
    await requireCall('register fixture connector', invoke(['ext', 'add', installConnector(root, env, versions.source)]));
    await requireCall('disable telemetry in the service profile', invoke(['telemetry', 'off', '--json']));
    setStage('plan desktop native unit');
    const plan = parseJson((await requireCall('plan desktop native unit', invoke(['daemon', 'install', '--dry-run', '--json']))).stdout)?.result;
    assertRehearsal(plan?.unit === unit && plan.state === 'would-install', 'unexpected desktop unit plan');
    mkdirSync(`${plan.unitPath}.d`, { mode: 0o700, recursive: true });
    writeFileSync(join(`${plan.unitPath}.d`, 'proof.conf'), '[Service]\nEnvironment=DO_NOT_TRACK=1 COTAL_TELEMETRY=off\n', { flag: 'wx' });
    setStage('install desktop native unit');
    const installed = await desktopRequest(call, { op: 'install' });
    if (installed.command.exit !== 0 || installed.command.timeout || installed.reply?.ok !== true) throw commandFailure('desktop bridge install request', installed.command);
    setStage('start hosted Manager');
    const setup = parseJson((await requireCall('start hosted Manager', invoke(hostedManagerCommand(space)))).stdout)?.result;
    const instanceId = uid(setup?.manager?.instanceId);
    assertRehearsal(setup?.manager?.state === 'answering' && instanceId, 'the hosted Manager did not answer');
    const withSeat = route === 'timer';
    if (withSeat) {
      setStage('start the fake seat');
      await requireCall('start the fake seat', invoke(['spawn', '--harness', harness, '--on', instanceId, '--name', firstSeat, '--detach', '--no-events', '--space', space, '--json']));
      const running = observed => observed.status?.agents?.find(row => row.space === space)?.agents?.some(row => row.name === firstSeat && row.state === 'running') === true;
      assertRehearsal(running(await waitFor(() => readStatus(socket, 'status'), running, 60_000)), 'the fake seat is not listed as running');
      assertRehearsal(await waitFor(() => readPid(join(root, `${firstSeat}.pid`)), Boolean, 60_000), 'the fake seat did not start');
    }
    setStage('read hosted workflows');
    const workflows = await hostedWorkflows(socket);
    say(`hosted workflows: ${workflows}`);
    assertRehearsal(workflows !== 'active', 'a hosted workflow would hold the move by design');
    setStage('read before');
    const before = await reading(call, socket, space);
    before.seat = withSeat ? processIdentity(readPid(join(root, `${firstSeat}.pid`))) ?? null : null;
    assertRehearsal(before.serviceVersion === versions.source && before.service.pid && before.managerInstance === instanceId, 'the service or Manager baseline is unavailable');
    say(line('before', words(versions, before, before, withSeat)));
    setStage(`move N to N+1 by the ${route} route`);
    const since = Date.now();
    await move(route, call, say);
    const movedAt = Date.now();
    const installedAfter = await installedVersion(call);
    say(`package after: ${installedAfter === versions.target ? 'N+1' : installedAfter === versions.source ? 'N' : 'other'}`);
    const receipt = readReceipt('receipt.json');
    const versionMark = value => value === versions.source ? 'N' : value === versions.target ? 'N+1' : 'other';
    say(`receipt: phase ${enumValue(receipt?.phase, ['installing', 'installed', 'failed']) ?? 'unread'}, reason ${enumValue(receipt?.reason, receiptReasons) || 'none'}, `
      + `from ${versionMark(receipt?.from)}, to ${versionMark(receipt?.target)}`);
    const applied = readReceipt('applied.json');
    say(`applied record: ${!applied ? 'absent' : JSON.stringify(applied) === JSON.stringify(receipt) ? 'equal to the receipt' : 'different'}`);
    setStage('read after the move');
    const rows = [];
    for (const seconds of readingTimes) {
      await delay(Math.max(0, movedAt + seconds * 1000 - Date.now()));
      const now = await reading(call, socket, space);
      const w = words(versions, before, now, withSeat);
      rows.push({ w, pinRefused: now.pinRefused });
      say(line(`at ${seconds} s`, w));
    }
    setStage('count the daemon journal');
    const counts = await countJournal(call, since);
    if (!counts) say('journal: unread');
    else for (const [name, count] of Object.entries(counts)) say(`journal ${name}: ${count}`);
    say('branch 2 (activation blocked): not observable from the log');
    const result = grade(route, counts, rows);
    say(`claim: ${withSeat ? 'service new and seat same' : 'service new'}: ${result}`);
    if (result !== 'PASS') process.exitCode = 1;
  } finally {
    server?.kill();
    await closeParticipant?.();
  }
}

async function main() {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
    && process.platform === 'linux' && process.arch === 'x64' && process.getuid() > 0, 'use only the disposable hosted Linux dispatch');
  assert(process.env.DO_NOT_TRACK === '1' && process.env.COTAL_TELEMETRY === 'off');
  const route = enumValue(process.env.PROOF_ROUTE, routes);
  const versions = { source: version(process.env.PROOF_SOURCE), target: version(process.env.PROOF_TARGET) };
  assert(route && versions.source && versions.target && versions.source !== versions.target, 'select a route and the two versions');
  const output = join(process.env.RUNNER_TEMP, 'package-update-evidence');
  mkdirSync(output, { mode: 0o700, recursive: true });
  const lines = [];
  const say = text => { lines.push(text); console.log(text); };
  let stage = 'initialize the proof';
  const setStage = name => { stage = name; };
  say(`route ${route}`);
  try {
    if (route === 'cli') {
      say('route cli: NOT REACHED (the package route of cotal update is not on this head)');
      return;
    }
    const root = mkdtempSync('/tmp/cotal-update-proof-');
    const project = join(root, 'project');
    const env = { ...process.env, COTAL_HOME: join(process.env.HOME, '.cotal'), XDG_CONFIG_HOME: join(process.env.HOME, '.config'), TMPDIR: root };
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    mkdirSync(join(project, '.cotal'), { mode: 0o700, recursive: true });
    const call = async (file, argv, timeoutMs = 20_000) => ({ ...await runDiagnosticCommand(file, argv, { cwd: project, env, timeoutMs }), program: basename(file) });
    await prove({ route, versions, root, project, env, call, invoke: argv => call(cli, argv, 175_000), say, setStage });
  } catch (error) {
    // Only fixed stage labels and typed codes leave the runner; exception text and process output do not.
    const command = error instanceof RehearsalCommandError ? error.command : undefined;
    say(`stopped at: ${stage}`);
    say(`error: ${command?.errorName ?? enumValue(error?.name, errorNames) ?? 'Error'}, code ${enumValue(error?.code, errorCodes) ?? command?.code ?? 'none'}`
      + (error instanceof RehearsalCommandError ? `, reason ${error.message}` : ''));
    process.exitCode = 1;
  } finally {
    writeFileSync(join(output, 'observations.md'), `${lines.map(text => `- ${text}`).join('\n')}\n`, { mode: 0o600 });
  }
}

await main();
