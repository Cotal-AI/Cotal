import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { redactDiagnostic } from './hosted-consent-diagnostics.mjs';
import { desktopPayload, requireSuccess } from './aged-desktop-payload.mjs';
import { prepareUpdateParticipant } from '../implementations/auth/smoke/update-participant.fixture.ts';
import { ageRecords, brokerLatency, measureBrokerRtt } from '../implementations/auth/smoke/aged-upgrade-history.fixture.ts';

const legacyDesktopVersion = '0.192.0';
const legacyDesktopSha = '8e146cc4a349e8f16a0666c44d353a0bdc6c6dd1bfbf7c729a8f0ef63d1e05ec';
const desktopSourceVersion = '0.194.0';
const desktopSourceSha = '06f1d83a36e3ee369aa52fac35bcc6785e99452e537747f176c2c8ef0d9d0563';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const exec = promisify(execFile);
const result = call => JSON.parse(call.stdout || '{}').result;

const managerTag = (home, space) => digest(JSON.stringify([home, space])).slice(0, 20);

function agedSettings(options) {
  const integer = (name, fallback, min, max) => {
    const value = Number(options[name] ?? fallback);
    assert(Number.isInteger(value) && value >= min && value <= max, `invalid ${name}`);
    return value;
  };
  return {
    revisions: integer('history-revisions', 524_000, 10, 800_000), // Observed records-bucket sequence, with live keys to scan.
    runs: integer('workflow-runs', 240, 1, 2000), // Ten per day across about three weeks of daily operation.
    running: integer('running-workflows', 8, 1, 100), // A small interrupted fraction for take-back to inspect.
    registrations: integer('registered-managers', 6, 2, 20), // Includes the Manager hosted by this machine.
    rttMs: integer('broker-rtt-ms', 220, 1, 250), // Upper end of the reported 90–250 ms path.
    stableMs: integer('stable-ms', 180_000, 1000, 300_000), // Long enough to span multiple 90s launch budgets.
    readyMs: integer('ready-ms', 220_000, 5000, 400_000), // Observe two failed starts and the retry, even after update returns.
    hostedSpaces: integer('cli-hosted-spaces', 2, 1, 4), // Keep a small peer space alongside the large one on the same daemon.
    credentialRows: integer('retained-credential-rows', 480, 1, 1500), // Thirty batches of sixteen, with two broker requests per active row.
    predecessorGoals: integer('predecessor-goals', 55, 1, 200), // One serial status read per interrupted goal, about 12 seconds at 220 ms.
    runOperatorLifetimeSeconds: 60, // Stock issuer: implementations/auth/src/service-manager-runs.ts. No renewal during a scan.
  };
}

async function targetDesktop(ctx, sidecar, destination) {
  const { call, env, options, project, report, root } = ctx;
  if (!options.candidate) return desktopPayload(ctx, report.target, destination, undefined);
  const prefix = join(root, 'candidate-app');
  const runtime = join(destination, 'usr/lib/Cotal/runtime');
  const modules = join(prefix, 'node_modules'), appPackage = join(modules, 'cotal-ai');
  requireSuccess(await call('install verified candidate desktop closure', 'npm', ['install', '--prefix', prefix, `cotal-ai@${report.target}`, '--no-audit', '--no-fund'], undefined, { env, cwd: project }));
  assert.equal(json(join(appPackage, 'package.json')).version, report.target);
  mkdirSync(dirname(runtime), { recursive: true, mode: 0o700 });
  cpSync(appPackage, runtime, { recursive: true, verbatimSymlinks: true });
  cpSync(modules, join(runtime, 'node_modules'), { recursive: true, filter: source => source !== appPackage && source !== join(modules, '.bin') });
  cpSync(resolve(dirname(sidecar), '../lib/Cotal/runtime/node_modules/npm'), join(runtime, 'node_modules/npm'), { recursive: true, verbatimSymlinks: true });
  mkdirSync(join(destination, 'usr/bin'), { recursive: true });
  cpSync(sidecar, join(destination, 'usr/bin/cotal-node'));
  writeFileSync(join(runtime, 'desktop-runtime.json'), JSON.stringify({ schema: 1, version: report.target }));
  return { version: report.target, source: report.candidate.source, layout: 'candidate npm closure in app runtime layout' };
}

function service(ctx, owner, session, invoke, sys, env = ctx.env) {
  const { call, root } = ctx;
  const managedHome = session ?? env.COTAL_HOME;
  const args = session ? ['--daemon-home', session] : [];
  const command = (label, verb, extra = []) => invoke(label, ['daemon', verb, ...args, ...extra, '--json']);
  const spaces = [];
  let plan, override;
  const workerPattern = `cotal-daemon-worker-${digest(join(managedHome, ...(session ? [] : ['daemon']), 'daemon.lock')).slice(0, 12)}-*.service`;
  async function install() {
    mkdirSync(join(managedHome, 'daemon'), { recursive: true, mode: 0o700 });
    const planned = result(requireSuccess(await command(`plan ${owner} native unit`, 'install', ['--dry-run'])));
    const expected = session ? `cotal-daemon-${digest(session).slice(0, 16)}.service` : 'cotal-daemon.service';
    assert.equal(planned.unit, expected);
    assert.equal(basename(planned.unitPath), expected);
    assert.equal(planned.mechanism, 'systemd-user');
    assert(!existsSync(planned.unitPath) && !existsSync(`${planned.unitPath}.d`), 'fixture needs an unused unit');
    assert.match((await sys('check unused unit', ['show', expected, '--property=LoadState'])).stdout, /^LoadState=not-found/m);
    plan = planned;
    override = `${plan.unitPath}.d`;
    mkdirSync(override, { recursive: true, mode: 0o700 });
    const isolated = Object.entries(env).filter(([key]) => /^(HOME|TMPDIR|XDG_(CONFIG|CACHE|DATA|STATE)_HOME|DO_NOT_TRACK|COTAL_(HOME|TELEMETRY)|npm_config_(cache|registry|prefix))$/.test(key) && (key !== 'COTAL_HOME' || session));
    writeFileSync(join(override, 'fixture.conf'), `[Service]\nWorkingDirectory=${root}\n${isolated.map(([key, value]) => `Environment=${JSON.stringify(`${key}=${value}`)}`).join('\n')}\n`, { flag: 'wx' });
    requireSuccess(await command(`install ${owner} native unit`, 'install'));
    requireSuccess(await sys(`verify ${owner} native service is active`, ['is-active', plan.unit]));
    const observed = await nativeStatus();
    assert(observed.pid > 0 && /^[a-f0-9]{32}$/.test(observed.invocation), 'native service has a systemd-owned process');
    return observed;
  }
  async function nativeStatus() {
    const observed = requireSuccess(await sys(`read ${owner} native service state`, ['show', plan.unit, '--property=ActiveState,MainPID,NRestarts,InvocationID,FragmentPath']));
    const properties = Object.fromEntries(observed.stdout.trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    assert.equal(properties.FragmentPath, plan.unitPath);
    return { unit: plan.unit, state: properties.ActiveState, pid: Number(properties.MainPID), invocation: properties.InvocationID, restarts: Number(properties.NRestarts) };
  }
  async function cleanup() {
    if (!plan) return;
    requireSuccess(await sys(`stop ${owner} native service`, ['stop', plan.unit]));
    const patterns = [workerPattern, ...spaces.map(space => `cotal-manager-${managerTag(managedHome, space)}-*.service`)];
    for (const pattern of patterns) {
      const prefix = pattern.slice(0, pattern.indexOf('*'));
      const listed = requireSuccess(await sys('find cell-owned transient units', ['list-units', '--all', '--plain', '--no-legend', pattern]));
      for (const line of listed.stdout.trim().split('\n').filter(Boolean)) {
        const unit = line.trim().split(/\s+/)[0];
        assert.match(unit, new RegExp(`^${prefix}[a-f0-9]+\\.service$`));
        requireSuccess(await sys('stop cell-owned transient unit', ['stop', unit]));
      }
      const deadline = Date.now() + 5000;
      for (;;) {
        const remaining = requireSuccess(await sys('confirm cell-owned transient units removed', ['list-units', '--all', '--plain', '--no-legend', pattern]));
        if (!remaining.stdout.trim()) break;
        assert(Date.now() < deadline, 'systemd did not collect the stopped transient unit');
        await delay(250);
      }
    }
    if (existsSync(plan.unitPath)) requireSuccess(await command(`uninstall ${owner} native unit`, 'uninstall', ['--yes']));
    if (existsSync(override)) {
      rmSync(join(override, 'fixture.conf'));
      requireSuccess(await call('remove empty fixture override directory', 'rmdir', [override]));
    }
    requireSuccess(await sys('reload user units after fixture removal', ['daemon-reload']));
    assert(!existsSync(plan.unitPath) && !existsSync(override));
    const removed = await sys('confirm fixture unit removed', ['show', plan.unit, '--property=LoadState,MainPID']);
    assert.match(removed.stdout, /^LoadState=not-found$/m);
    assert.match(removed.stdout, /^MainPID=0$/m);
  }
  return { owner, managedHome, session, spaces, install, nativeStatus, cleanup, command, get unit() { return plan?.unit; }, invoke };
}

async function startManager(ctx, service, space) {
  const entry = join(ctx.pkg, 'dist/daemon');
  const { managerViaDaemon } = await import(pathToFileURL(join(entry, 'client.js')));
  const { daemonPaths, daemonPathsFor } = await import(pathToFileURL(join(entry, 'endpoint.js')));
  const paths = service.session ? daemonPathsFor(service.session, ctx.env) : daemonPaths(ctx.env, service.managedHome);
  service.spaces.push(space);
  return managerViaDaemon({ paths, timeoutMs: 155_000 }, { op: 'manager-start', space });
}

async function observeManagers(ctx, services, config) {
  const { check, report } = ctx;
  const started = Date.now(), deadline = started + config.readyMs;
  const samples = [], first = new Map(), latest = new Map();
  const firstTarget = new Map(), restarts = new Map();
  let stableSince, machineIdentity, uninterrupted = true;
  do {
    const observed = await Promise.all(services.map(async host => {
      const [response, native] = await Promise.all([host.command(`${host.owner} post-update hosted status`, 'status'), host.nativeStatus()]);
      const status = response.exit === 0 ? result(response) : undefined;
      return { owner: host.owner, version: status?.version, daemonPid: status?.pid, daemonStartedAt: status?.startedAt, managers: status?.managers ?? [],
        native, answered: status?.agents?.filter(row => row.state === 'read').map(row => row.space) ?? [] };
    }));
    const at = Date.now();
    samples.push({ elapsedMs: at - started, observed });
    let ready = true;
    for (const [index, observation] of observed.entries()) {
      const host = services[index];
      if (observation.version === report.target && !firstTarget.has(host.owner)) firstTarget.set(host.owner, at - started);
      if (observation.version !== report.target || observation.managers.length !== host.spaces.length || observation.native.state !== 'active' || observation.native.pid !== observation.daemonPid) ready = false;
      for (const space of host.spaces) {
        const row = observation.managers.find(manager => manager.space === space);
        if (row) {
          latest.set(space, row);
          restarts.set(space, Math.max(restarts.get(space) ?? 0, row.restarts));
        }
        // The small-space counter has incremented without a corresponding native exit. Keep it in
        // evidence, and require the same answering PID throughout the window for every space.
        // A Manager that moved by itself carries the restart count of its move.
        const requireZeroRestarts = !report.agedState.spaces.small.includes(space);
        const expectedRestarts = report.agedState.idleMove?.moved?.[space]?.restarts ?? 0;
        if (observation.version !== report.target || row?.managerVersion !== report.target || row.state !== 'answering' || !row.pid || !row.instanceId || (requireZeroRestarts && row.restarts !== expectedRestarts) || !observation.answered.includes(space)) { ready = false; continue; }
        const prior = first.get(space);
        if (!prior) first.set(space, { pid: row.pid, instanceId: row.instanceId, daemonPid: observation.daemonPid,
          sampledAfterMs: at - started, answeredAfterDaemonStartMs: Date.parse(row.observedAt) - Date.parse(observation.daemonStartedAt) });
        else if (prior.pid !== row.pid || prior.instanceId !== row.instanceId || prior.daemonPid !== observation.daemonPid) uninterrupted = false;
      }
    }
    const nativeIdentity = JSON.stringify(observed.map(row => row.native));
    if (stableSince && (!ready || nativeIdentity !== machineIdentity)) uninterrupted = false;
    if (ready && !stableSince) { stableSince = at; machineIdentity = nativeIdentity; }
    if (stableSince && at - stableSince >= config.stableMs) break;
    if (!stableSince && at >= deadline) break;
    await delay(5000);
  } while (true);
  report.agedState.samples = samples;
  report.agedState.firstReady = Object.fromEntries(first);
  report.agedState.firstTarget = Object.fromEntries(firstTarget);
  const stable = uninterrupted && !!stableSince && stableSince <= deadline && Date.now() - stableSince >= config.stableMs;
  report.agedState.stableSinceMs = stableSince ? stableSince - started : null;
  report.agedState.restartCounts = Object.fromEntries(restarts);
  check('aged hosted Managers answer continuously without a restart', stable, {
    firstReady: report.agedState.firstReady,
    restartCounts: report.agedState.restartCounts,
    last: Object.fromEntries([...latest].map(([space, { state, pid, reason, lastExit }]) => [space, { state, pid, reason, lastExit }])),
  });
  await archiveManagerLogs(ctx, services, 'final');
  const connectors = services.flatMap(host => host.spaces.map(space => {
    const row = latest.get(space);
    return { space, managerVersion: row?.managerVersion, claude: row?.connectors?.find(item => item.agent === 'claude') };
  }));
  report.agedState.connectors = connectors;
  check('aged hosted Managers use their own connector generation', connectors.every(row => row.managerVersion === report.target && row.claude?.state === 'available'), connectors);
  const host = services[0];
  const seats = [];
  for (const space of host.spaces) {
    const instance = stable ? first.get(space)?.instanceId : undefined;
    seats.push({ space, instance, started: !!instance && await verifySeat(host, space, instance) });
  }
  check('CLI-hosted target Managers start seats', seats.every(seat => seat.started), seats);
}

async function archiveManagerLogs({ output, env, project, report }, services, stage) {
  const logs = [];
  const since = `@${Math.floor(Date.parse(report.startedAt) / 1000)}`;
  for (const host of services) for (const space of host.spaces) {
    const file = join(host.managedHome, 'daemon', `space.${Buffer.from(space).toString('hex')}`, 'manager/manager.log');
    const tag = managerTag(host.managedHome, space);
    const journal = await exec('journalctl', ['--user', '--no-pager', '--output=short-iso', '--unit', `cotal-manager-${tag}-*.service`, '--since', since], { env, cwd: project, timeout: 15_000, maxBuffer: 1024 * 1024 })
      .catch(error => {
        if (error.code === 1 && /No data available/.test(error.stderr)) return { stdout: '' };
        throw error;
      });
    const text = redactDiagnostic([`${file}.1`, file].filter(path => existsSync(path)).map(path => readFileSync(path, 'utf8')).concat(journal.stdout).join('\n'));
    const artifact = `aged-${stage}-${host.owner}-${space}.log`;
    writeFileSync(join(output, artifact), text, { flag: 'wx', mode: 0o600 });
    logs.push({ space, artifact, sha256: digest(text) });
  }
  (report.agedState.logs ??= {})[stage] = logs;
  (report.agedState.startupTimeline ??= {})[stage] = Object.fromEntries(logs.map(({ space, artifact }) => [space,
    readFileSync(join(output, artifact), 'utf8').split('\n').filter(line => /requesting remote authority|activating registered instance|remote manager service endpoint activated|goal-index boot reconcile|manager up|boot reconcile failed|no startup progress|Started cotal-manager-|Main process exited|Sent signal SIG(?:TERM|KILL)/.test(line)),
  ]));
}

async function verifySeat(host, space, instance) {
  const name = 'aged_upgrade_seat';
  const at = ['--on', instance, '--space', space];
  const seat = await host.invoke('start real seat after aged upgrade', ['spawn', '--agent', 'claude', '--name', name, '--detach', '--no-events', ...at, '--json']);
  try {
    const ps = await host.invoke('read launched seat after aged upgrade', ['ps', ...at, '--json']);
    const body = ps.exit === 0 ? result(ps) : undefined;
    return seat.exit === 0 && body?.items?.some(row => row.name === name) === true
      && body.managers?.some(row => row.instanceId === instance && row.state === 'answered') === true;
  } finally {
    if (seat.exit === 0) requireSuccess(await host.invoke('stop cell-owned seat', ['stop', name, ...at, '--json']));
  }
}

// A kept Manager that hosts nothing moves to the installed version by itself: a quiet minute, then the move.
const idleMoveWaitMs = 330_000;

async function readHostRows(host) {
  const status = result(requireSuccess(await host.command('read hosted generations after automatic update', 'status')));
  return status.managers?.filter(row => host.spaces.includes(row.space)) ?? [];
}

async function restartRetainedManagers(ctx, host, update) {
  if (update.exit !== 0) return;
  const { source, target } = ctx.report;
  const onSource = rows => rows.filter(row => row.managerVersion === source && row.managerVersion !== target);
  const first = onSource(await readHostRows(host));
  if (!first.length) return;
  const idleMove = ctx.report.agedState.idleMove = { waitedFrom: new Date().toISOString(), before: Object.fromEntries(first.map(row => [row.space, { instanceId: row.instanceId, restarts: row.restarts }])), moved: {} };
  const started = Date.now();
  let rows = await readHostRows(host);
  // A row still moving is neither kept nor moved yet, so the wait covers it too.
  while ((onSource(rows).length || rows.some(row => row.state !== 'answering')) && Date.now() - started < idleMoveWaitMs) {
    await delay(5000);
    rows = await readHostRows(host);
    for (const row of rows) if (idleMove.before[row.space] && row.managerVersion === target && row.state === 'answering') idleMove.moved[row.space] = { instanceId: row.instanceId, restarts: row.restarts };
  }
  idleMove.elapsedMs = Date.now() - started;
  // A Manager that moved by itself keeps its instance id and counts exactly one restart more.
  for (const [space, after] of Object.entries(idleMove.moved)) {
    const before = idleMove.before[space];
    assert.equal(after.instanceId, before.instanceId, `${space}: the moved Manager must keep its instance id`);
    assert.equal(after.restarts, before.restarts + 1, `${space}: the move must count exactly one restart`);
  }
  const retained = onSource(rows);
  if (!retained.length) return;
  // Occupied rows stay on their version. Keep the installed target, sign-in and aged broker while replacing them.
  ctx.report.agedState.operatorRestart = { retained, startedAt: new Date().toISOString() };
  requireSuccess(await host.command('operator stops native CLI service', 'stop', ['--yes']));
  requireSuccess(await host.command('operator starts native CLI service', 'start'));
}

export async function prepareAgedUpgrade(ctx) {
  const { env, root, project, cotalHome, options, call, cotal, check, report, adoptCleanup } = ctx;
  const params = agedSettings(options);
  assert(params.running <= params.runs && params.revisions > 3 * params.runs + params.registrations);
  const proof = report.agedState = { parameters: params };
  console.log(`Aged-state parameters: ${JSON.stringify(params)}`);
  const actions = [];
  const cleanup = async () => {
    const errors = [];
    for (const action of actions.reverse()) try { await action(); } catch (error) { errors.push(error.message); }
    assert.deepEqual(errors, [], 'aged-state cleanup');
  };
  adoptCleanup(cleanup);
  const scope = { env, cwd: project };
  const sys = (label, args) => call(label, 'systemctl', ['--user', '--no-pager', '--no-ask-password', ...args], 120_000, scope);
  requireSuccess(await sys('verify disposable systemd user manager', ['show', '--property=Version']));

  const claudeDir = join(root, 'applications');
  mkdirSync(claudeDir, { mode: 0o700 });
  writeFileSync(join(claudeDir, 'claude'), `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('2.1.330 (Claude Code)'); process.exit(0); }
if (argv[0] === 'plugin') { console.log('[]'); process.exit(0); }
const config = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]);
console.log('WARNING: Loading development channels');
process.stdin.once('data', () => {
  console.log('messages from server:cotal inject directly in this session');
  console.log('(shift+tab to cycle)');
  const { command, args } = config.mcpServers.cotal;
  const seat = spawn(command, args, { stdio: ['pipe', 'ignore', 'inherit'] });
  seat.once('exit', code => process.exit(code ?? 1));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => seat.kill(signal));
});
`, { mode: 0o700 });
  writeFileSync(join(env.HOME, '.claude.json'), JSON.stringify({ mcpServers: { cotal: { command: 'cotal', args: [] } } }), { mode: 0o600 });
  env.PATH = `${claudeDir}:${env.PATH}`;
  requireSuccess(await cotal('disable competing automatic update during aged-state preparation', ['update', '--auto', 'off']));

  const app = join(root, 'desktop');
  const appEntry = join(app, 'usr/lib/Cotal/runtime/dist/cotal.js');
  const appNode = join(app, 'usr/bin/cotal-node');
  // Keep the shared connector config, but the explicit app service must not adopt a CLI transaction.
  const appEnv = { ...env, COTAL_HOME: join(root, 'desktop-cotal-home') };
  const appInvoke = (label, args) => call(label, appNode, [appEntry, ...args], undefined, { ...scope, env: appEnv });
  proof.legacyDesktop = await desktopPayload(ctx, legacyDesktopVersion, app, legacyDesktopSha);
  requireSuccess(await appInvoke('seed released legacy desktop into the shared connector folder', ['ext', 'seed']));
  assert.equal(json(join(ctx.config, 'seed/stamp.json')).generation, legacyDesktopVersion);
  rmSync(app, { recursive: true });
  proof.desktopSource = await desktopPayload(ctx, desktopSourceVersion, app, desktopSourceSha);
  requireSuccess(await appInvoke('seed released desktop after the old CLI', ['ext', 'seed']));
  const sourceConnectorRoot = async invoke => result(requireSuccess(await invoke('read source connector selection', ['ext', '--json']))).root;
  proof.sourceConnectorRoots = { cli: await sourceConnectorRoot(cotal), desktop: await sourceConnectorRoot(appInvoke) };
  assert.notEqual(proof.sourceConnectorRoots.cli, proof.sourceConnectorRoots.desktop, 'desktop and CLI must have independent connector selections');
  const forNativeCli = (label, args) => {
    const nativeEnv = { ...env };
    delete nativeEnv.COTAL_HOME; // CLI and systemd resolve the private HOME supplied by the cell's unit.
    return call(label, process.execPath, [ctx.cli, ...args], undefined, { ...scope, env: nativeEnv });
  };
  const appHome = join(root, 'desktop-service');
  const cliService = service(ctx, 'cli', undefined, forNativeCli, sys);
  const appService = service(ctx, 'desktop', appHome, appInvoke, sys, appEnv);
  const hosts = [cliService, appService];
  let activeRtt = 0, agedSpace, appSpace, proxy, seed;
  const smallSpaces = [];
  const participant = { env, project, cotalHome, report: {} };
  actions.push(await prepareUpdateParticipant({ ...participant, label: 'aged',
    participantRoute: async broker => proxy = await brokerLatency(broker, () => activeRtt), prepareRecords: context => { agedSpace = context.space; seed = context; return Promise.resolve(); } }));
  for (let index = 1; index < params.hostedSpaces; index++) {
    actions.push(await prepareUpdateParticipant({ ...participant, report: {}, label: `small-${index}`, prepareRecords: context => { smallSpaces.push(context.space); return Promise.resolve(); } }));
  }
  actions.push(await prepareUpdateParticipant({ ...participant, env: appEnv, cotalHome: appEnv.COTAL_HOME,
    report: {}, label: 'desktop-control', sessionHome: appHome, prepareRecords: context => { appSpace = context.space; return Promise.resolve(); } }));
  proof.spaces = { aged: agedSpace, small: smallSpaces, desktop: appSpace };
  actions.push(cliService.cleanup);
  proof.nativeBefore = [await cliService.install()];
  proof.before = await Promise.all([agedSpace, ...smallSpaces].map(space => startManager(ctx, cliService, space)));
  assert(proof.before.every(row => row.state === 'answering' && row.instanceId && row.connectors?.some(connector => connector.agent === 'claude' && connector.state === 'available')), `released CLI Managers must answer with the seeded connector: ${JSON.stringify(proof.before)}`);
  // The desktop seed is exercised before the update. Bring its hosted control space up after replacing
  // the app: this isolates its connector diagnosis from the long scan in the existing CLI host.
  proof.history = await ageRecords(seed, params, proof.before[0].instanceId);
  check('aged state has retained records and registered peers', proof.history.sequence >= params.revisions && proof.history.peerRegistrations.length === params.registrations - 1, proof.history);
  cleanup.beforeUpdate = async () => {
    activeRtt = params.rttMs;
    proof.measuredRttMs = await measureBrokerRtt(proxy.url, seed.auth);
    assert(proof.measuredRttMs >= params.rttMs - 5, 'broker RTT was not applied');
    proof.batchRequestsBeforeUpdate = proxy.recordsBatchRequests;
  };
  cleanup.automaticUpdate = async () => observeAutomaticUpdate(ctx, cliService);
  cleanup.afterUpdate = async update => {
    await archiveManagerLogs(ctx, [cliService], 'activation');
    await restartRetainedManagers(ctx, cliService, update);
    const next = join(root, 'desktop-next');
    proof.desktopTarget = await targetDesktop(ctx, appNode, next);
    renameSync(app, join(root, 'desktop-previous'));
    renameSync(next, app);
    requireSuccess(await appInvoke('seed the updated app runtime', ['ext', 'seed']));
    actions.push(appService.cleanup);
    proof.desktopNative = await appService.install();
    proof.desktopStart = await startManager(ctx, appService, appSpace);
    await observeManagers(ctx, hosts, params);
    proof.batchRequestsAfterUpdate = proxy.recordsBatchRequests;
    check('aged CLI and desktop use verified systemd services', true, [...proof.nativeBefore, proof.desktopNative]);
  };
  return cleanup;
}

/** Use the native daemon's normal tick after the recorded public release hold has elapsed. */
async function observeAutomaticUpdate(ctx, host) {
  const { cotal, cotalHome, report } = ctx;
  const checkFile = join(cotalHome, 'update-check.json');
  const attemptFile = join(cotalHome, 'update-attempt.json');
  const attemptLog = join(cotalHome, 'update-attempt.log');
  const checked = requireSuccess(await cotal('check for the aged upgrade target', ['update', '--check', '--json']));
  assert.equal(result(checked)?.latest, report.target);
  const cacheDeadline = Date.now() + 40_000;
  while (!existsSync(checkFile) && Date.now() < cacheDeadline) await delay(500);
  const observed = json(checkFile);
  assert.equal(observed.latest, report.target, 'the released updater must observe the frozen target');
  const twoHoursAgo = Date.now() - 7_200_000;
  const attempt = json(attemptFile);
  // Keep the 24-hour registry check fresh; only the one-hour release hold and next tick are due.
  for (const [file, value] of [[checkFile, { ...observed, firstSeenAt: twoHoursAgo }], [attemptFile, { ...attempt, next: twoHoursAgo }]]) {
    writeFileSync(`${file}.fixture`, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(`${file}.fixture`, file);
  }
  requireSuccess(await cotal('enable the aged machine automatic updater', ['update', '--auto', 'on']));
  const updateStarted = Date.now();
  const deadline = updateStarted + 480_000;
  const activationStatus = [];
  report.agedState.activationStatus = activationStatus;
  let latest;
  let text;
  do {
    await delay(5000);
    latest = json(attemptFile);
    text = existsSync(attemptLog) ? readFileSync(attemptLog, 'utf8') : '';
    const response = await host.command('observe native automatic update target', 'status');
    const state = response.exit === 0 ? result(response) : undefined;
    activationStatus.push({ elapsedMs: Date.now() - updateStarted, version: state?.version, managers: state?.managers });
    if (latest.result === `updated to ${report.target}` || latest.result === `repaired and updated to ${report.target}`) {
      if (state?.version !== report.target) continue;
      report.agedState.automaticUpdate = { elapsedMs: Date.now() - updateStarted, attempt: latest };
      return { exit: 0, stdout: text, stderr: '' };
    }
    if (!/^(?:updating to |finishing pending update restore$)/.test(latest.result)
      && (latest.failures > attempt.failures || /refus|fail|ended with/i.test(latest.result))) break;
  } while (Date.now() < deadline);
  report.agedState.automaticUpdate = { elapsedMs: Date.now() - updateStarted, attempt: latest };
  return { exit: 1, stdout: text ?? '', stderr: latest?.result ?? 'automatic updater did not finish' };
}
