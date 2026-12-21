import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareUpdateParticipant } from '../implementations/auth/smoke/update-participant.fixture.ts';
import { hostedManagerCommand, runDiagnosticCommand, verifyDesktopRuntime } from './automatic-update-platform-baseline.mjs';
import {
  unit, desktop, cli, harness, firstSeat, secondSeat, marker, parseJson,
  assertRehearsal, enumValue, uid, version, timestamp, pid, state, outcome,
  errorNames, errorCodes, bridgeCodes, readStatus, installConnector, attachFirstSeat, observeJournal, waitFor,
  desktopRequest, RehearsalCommandError, commandFailure, requireCall, readPid, cgroupPath, maskedCgroup, processIdentity,
  processStillPresent, countCgroupMembers,
} from './deb-package-helpers.mjs';

const versions = ['0.189.0', '0.199.7'];

const restartSentences = [
  "Cotal couldn't check which agents would stop, so the background service wasn't changed.",
  'The running agents could not be read, so the background service was not restarted.',
  "We couldn't tell what set it up.",
  'The background service is busy.',
  'No background service is set up.',
  'Another copy of Cotal runs the background service, so it was not restarted.',
  'The background service could not be restarted.',
  'The background service could not be restarted. Automatic start is off.',
  'The background service could not be restarted. Automatic start is still on.',
  'The background service restarted, but automatic start could not be read.',
  'The operation could not be completed, and no success is assumed. Settings shows the background service log.',
];

function restartReply({ command, reply }) {
  const nativeCode = enumValue(reply?.error?.native?.code, bridgeCodes);
  const code = command.typedCode;
  const replySentence = enumValue(reply?.error?.message, restartSentences);
  const action = nativeCode ?? code;
  const button = ['AGENTS_UNREADABLE', 'LIFECYCLE_BLOCKED'].includes(action) ? 'Check again'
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
  'Post-restart timestamps are relative to the restart command returning. An attachment opening is evidenced by receiving the fixture marker; new output requires a heartbeat written after the attempt began.',
];

function safeFailure(stage, error) {
  const command = error instanceof RehearsalCommandError ? error.command : undefined;
  return { stage, errorName: command?.errorName ?? enumValue(error?.name, errorNames) ?? 'Error',
    errorCode: enumValue(error?.code, errorCodes) ?? command?.code ?? null, ...(command ? { command } : {}),
    ...(error instanceof RehearsalCommandError && !command ? { reason: error.message } : {}) };
}

function unitStartKind(source, daemonHome, sourceVersion) {
  const lines = [...source.matchAll(/^ExecStart=(.+)$/gm)];
  if (lines.length !== 1) return 'other';
  const argv = [...lines[0][1].matchAll(/"((?:\\.|[^"\\])*)"|([^\s"]+)/g)]
    .map(match => (match[1] ?? match[2]).replace(/\\([\\"])/g, '$1').replaceAll('%%', '%').replaceAll('$$', '$'));
  if (argv.length < 4 || argv.at(-3) !== `${desktop}/dist/cotal.js` || argv.at(-2) !== 'daemon' || argv.at(-1) !== 'serve'
    || !argv.slice(1, -3).every(arg => /^--[A-Za-z][A-Za-z0-9-]*(?:=[^\s"]*)?$/.test(arg))) return 'other';
  if (sourceVersion === versions[0] && argv[0] === '/usr/bin/cotal-node') return 'packaged runtime';
  if (sourceVersion !== versions[1]) return 'other';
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

async function rehearse({ root, call, invoke, record, setStage, env, project, restart, sourceVersion }) {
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
    await observeReplacement({ root, call, invoke, record, setStage, socket, space, instanceId, originalSeat, attachment, openAttachment, spawnSeat, restart, sourceVersion });
  } finally {
    try { attachment?.close(); }
    finally { await closeParticipant?.(); }
  }
}

async function installPackage(call, target) {
  const result = await requireCall(`install desktop ${target}`, call('sudo', ['-n', 'env', 'DO_NOT_TRACK=1', 'COTAL_TELEMETRY=off', 'dpkg', '--install',
    join(process.env.DEB_REHEARSAL_DOWNLOADS, `Cotal_${target}_amd64.deb`)], 120_000).then(row => ({ ...row, program: 'dpkg' })));
  return { stage: `dpkg install ${target}`, startedAt: result.startedAt, finishedAt: result.finishedAt, ...outcome(result) };
}

async function observeRestartInputs(root, call, socket, space) {
  const [native, observed] = await Promise.all([
    call('systemctl', ['--user', 'show', unit, '--property=KillMode,ControlGroup,MainPID']),
    readStatus(socket),
  ]);
  const properties = Object.fromEntries(native.stdout.split('\n').filter(line => line.includes('=')).map(line => line.split('=', 2)));
  const mainPid = pid(properties.MainPID);
  const cgroup = mainPid ? cgroupPath(mainPid) : null;
  const manager = observed.status?.managers?.find(row => row.space === space);
  const processes = { manager: processIdentity(pid(manager?.pid)) ?? null, firstSeat: processIdentity(readPid(join(root, `${firstSeat}.pid`))) ?? null,
    secondSeat: processIdentity(readPid(join(root, `${secondSeat}.pid`))) ?? null };
  return { killMode: enumValue(properties.KillMode, ['control-group', 'mixed', 'process', 'none']),
    cgroupMembers: cgroup && cgroup === properties.ControlGroup ? countCgroupMembers(cgroup) : null,
    mainPidInUnitCgroup: cgroup === null || !properties.ControlGroup ? null : cgroup === properties.ControlGroup,
    processes, cgroups: Object.fromEntries(Object.entries({ daemon: processIdentity(mainPid), ...processes }).map(([name, process]) => {
      const path = process ? cgroupPath(process.pid) : null;
      return [name, { path: maskedCgroup(path), inServiceUnit: path && cgroup ? path === cgroup || path.startsWith(`${cgroup}/`) : null }];
    })) };
}

async function restartAction(call, record, restart, seatLifecycles) {
  if (restart === 'systemctl') {
    const command = await call('systemctl', ['--user', 'restart', unit], 180_000);
    record({ stage: 'explicit unit restart', ...outcome(command) });
    return { command, reviewed: [] };
  }
  const requested = await desktopRequest(call, { op: 'restart' });
  const result = requested.reply?.result;
  const lines = result?.state === 'needs-confirm' && Array.isArray(result.lines) ? result.lines : [];
  const ids = lines.map(line => line?.id);
  const validIds = result?.state === 'needs-confirm' && ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512);
  // The app sends its reviewed IDs back in order. Evidence describes each ID by position/kind
  // and length; its opaque bytes never leave the request. Match seats by their exact fixture IDs.
  const reviewed = lines.map((line, index) => {
    const id = line?.id;
    const [kind, ...parts] = typeof id === 'string' ? id.split(':') : [];
    const lifecycle = parts.at(-1);
    const seat = kind === 'agent' ? Object.entries(seatLifecycles).find(([, value]) => value && value === lifecycle)?.[0] ?? null : null;
    return { index, kind: enumValue(kind, ['agent', 'host']), idBytes: typeof id === 'string' ? Buffer.byteLength(id) : null, seat };
  });
  record({ stage: 'desktop restart review', ...restartReply(requested),
    request: { op: 'restart' }, review: enumValue(result?.state, ['needs-confirm', 'restarted']), listedCount: validIds ? ids.length : null, reviewed });
  if (requested.reply?.ok !== true || !validIds) return { command: requested.command, reviewed };
  const confirmed = await desktopRequest(call, { op: 'restart', confirm: true, agents: ids });
  record({ stage: 'desktop restart confirmation', ...restartReply(confirmed),
    request: { op: 'restart', confirm: true, agents: reviewed }, review: enumValue(confirmed.reply?.result?.state, ['needs-confirm', 'restarted']) });
  return { command: confirmed.command, reviewed };
}

async function observeReplacement({ root, call, invoke, record, setStage, socket, space, instanceId, originalSeat, attachment, openAttachment, spawnSeat, restart, sourceVersion }) {
  let cursor, original;
  async function snapshot(stage, live = false) {
    setStage(stage);
    const [native, cached, journal] = await Promise.all([
      call('systemctl', ['--user', 'show', unit, '--property=MainPID,ActiveState,ExecMainStartTimestampMonotonic']),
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
    const row = { stage, at: new Date().toISOString(), unit: { state: state(properties.ActiveState), ...identity },
      sameProcess: identity.pid !== null && identity.pid === original?.pid && identity.startMicros !== null && identity.startMicros === original?.startMicros,
      serviceAnswers: cached.serviceAnswers, serviceError: cached.error ?? null, reportedVersion: version(cached.status?.version),
      serviceStartedAt: timestamp(cached.status?.startedAt), managerState: state(manager?.state), managerInstanceId: uid(manager?.instanceId),
      inventoryState: state(inventory?.state), inventoryAt: timestamp(inventory?.observedAt), seatState: state(seat?.state), seatLifecycle: uid(seat?.lifecycleUid),
      firstSeat: { listed: listed(seat), state: state(seat?.state), lifecycle: uid(seat?.lifecycleUid) },
      secondSeat: { listed: listed(second), state: state(second?.state), lifecycle: uid(second?.lifecycleUid) },
      sameSeat: originalSeat && inventory?.state === 'read' ? originalSeat === uid(seat?.lifecycleUid) : null,
      attachment: { ...attachment.result, open: attachment.result.markerSeen && !attachment.result.ended }, journal: journal.rows };
    record(row);
    return row;
  }
  const before = await snapshot('initial service and first seat');
  assertRehearsal(before.reportedVersion === sourceVersion && before.unit.pid && before.managerInstanceId === instanceId, 'initial service or Manager baseline unavailable');
  if (sourceVersion !== versions[1]) {
    setStage('install replacement package');
    const installed = await installPackage(call, versions[1]);
    record(installed);
    const replacedAt = Date.parse(installed.finishedAt);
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
  setStage('probe live Manager models');
  const models = await invoke(['models', '--harness', harness, '--refresh', '--on', instanceId, '--space', space, '--json']);
  record({ stage: 'live Manager models read', ...outcome(models), fixtureModel: parseJson(models.stdout)?.result?.items?.some(item => item.models?.some(model => model.id === 'rehearsal-model')) ?? false });
  setStage('probe live Manager second spawn');
  const launched = await spawnSeat(secondSeat);
  record({ stage: 'live Manager second spawn', ...outcome(launched) });
  if (sourceVersion === versions[1]) await requireCall('start second fake seat for same-version fixture', Promise.resolve(launched));
  const seatInventory = await snapshot('seat inventory before restart', true);
  const seatLifecycles = { firstSeat: seatInventory.firstSeat.lifecycle ?? originalSeat, secondSeat: seatInventory.secondSeat.lifecycle ?? uid(parseJson(launched.stdout)?.result?.lifecycleUid) };
  setStage('observe process identities before restart');
  const beforeRestart = await observeRestartInputs(root, call, socket, space);
  record({ stage: 'before explicit restart', ...beforeRestart });
  setStage('restart desktop native unit');
  const restarted = await restartAction(call, record, restart, seatLifecycles);
  const restartedAt = Date.parse(restarted.command.finishedAt);
  await sampleRestart({ snapshot, record, beforeRestart, restartedAt, openAttachment, instanceId, reviewed: restarted.reviewed, seatLifecycles });
  setStage('restart desktop native unit');
  if (restart === 'systemctl') await requireCall('restart desktop native unit', Promise.resolve(restarted.command));
}

async function sampleRestart({ snapshot, record, beforeRestart, restartedAt, openAttachment, instanceId, reviewed, seatLifecycles }) {
  for (const seconds of [10, 60, 120]) {
    await delay(Math.max(0, restartedAt + seconds * 1000 - Date.now()));
    const present = Object.fromEntries(Object.entries(beforeRestart.processes).map(([name, process]) => [name, processStillPresent(process)]));
    const observed = await snapshot(`${seconds}s after restart attempt`, true);
    observed.observedAfterMs = Date.parse(observed.at) - restartedAt;
    observed.sameProcessesAlive = present;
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
        record({ stage: 'post-restart attachment attempt', attachment: { ...attachment.result, opened: attachment.result.markerSeen } });
      } finally { attachment.close(); }
    }
  }
}

async function main() {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.GITHUB_REF_TYPE === 'branch' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
    && process.platform === 'linux' && process.arch === 'x64' && process.getuid() > 0, 'use only the disposable hosted Linux dispatch');
  assert(process.env.DO_NOT_TRACK === '1' && process.env.COTAL_TELEMETRY === 'off');
  const restart = enumValue(process.env.DEB_REHEARSAL_RESTART, ['systemctl', 'desktop']);
  const sourceVersion = enumValue(process.env.DEB_REHEARSAL_SOURCE, versions);
  assert(restart, 'select a rehearsal restart variant');
  assert(sourceVersion, 'select a rehearsal source version');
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
    await rehearse({ root, call, invoke: argv => call(cli, argv, 175_000), record, setStage, env, project, restart, sourceVersion });
  } catch (error) {
    // Write only our fixed labels and numeric/enum command evidence. Fixture exception text and
    // process output stay out of the evidence even when the runner fails before observations.
    writeFileSync(join(output, 'failure.txt'), `${JSON.stringify(safeFailure(stage, error), null, 2)}\n`, { mode: 0o600 });
    process.exitCode = 1;
  } finally {
    writeFileSync(join(output, 'observations.json'), `${JSON.stringify({ sourceVersion, targetVersion: versions[1], restart, notes: restartNotes, rows }, null, 2)}\n`, { mode: 0o600 });
    const columns = ['stage', 'startCommandKind', 'unit', 'sameProcess', 'serviceAnswers', 'serviceError', 'reportedVersion', 'serviceStartedAt', 'managerState', 'managerInstanceId',
      'firstSeat', 'secondSeat', 'sameSeat', 'attachment', 'journal', 'killMode', 'cgroupMembers', 'processes', 'cgroups', 'sameProcessesAlive', 'observedAfterMs',
      'exit', 'outcome', 'code', 'nativeCode', 'replySentence', 'button', 'fixtureModel', 'review', 'listedCount', 'request', 'reviewedAfter'];
    const table = [columns, columns.map(() => '---'), ...rows.map(row => columns.map(key => row[key] == null ? '—' : JSON.stringify(row[key])))].map(cells => `| ${cells.join(' | ')} |`).join('\n');
    const markdown = `## Restart variant: ${sourceVersion} → ${versions[1]}, ${restart}\n\n${table}\n\n${restartNotes.map(note => `- ${note}`).join('\n')}\n`;
    writeFileSync(join(output, 'observations.md'), markdown, { mode: 0o600 });
    console.log(markdown);
  }
}

await main();
