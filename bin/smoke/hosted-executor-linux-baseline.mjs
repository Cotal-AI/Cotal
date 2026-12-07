// Diagnostic for the pre-fronted Manager. Requires a built checkout, NATS on PATH and a
// disposable systemd user whose Cotal service and connector config do not exist.
// Build archives with COTAL_TEST_UPGRADE_FIXTURE_SCOPE=true node
// bin/smoke/build-daemon-upgrade-fixture.mjs <releases> --workspace-source.
// Only the archives are needed afterwards; discard the generated unpacked fixture copies.
// node --import tsx bin/smoke/hosted-executor-linux-baseline.mjs <releases> <new-cell-dir> <idle|occupied|gap|executor-death-idle|executor-death-occupied> --real-systemd
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {userInfo} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import * as core from '@cotal-ai/core';
import {connectUserControlOrThrow, liveUpdateClosureOwner, resolveControlTarget, userViewAuthOrThrow} from '@cotal-ai/workspace';
import {openTerminalSession} from '@cotal-ai/workspace/attach';
import {processBirth} from '../daemon/lifetime.ts';
import {daemonManagerRoot} from '../daemon/manager-root.ts';
import {prepareUpdateParticipant} from '../../implementations/auth/smoke/update-participant.fixture.ts';
import {configureCandidateRegistry} from '../../scripts/automatic-update-platform-baseline.mjs';
import {registryFromUpgradeFixtures} from './hosted-executor-registry.mjs';

const {dialerFor, invokeCommand, issuedUserCaller, partsToText, resolveService, standaloneConnectOpts} = core;

const exec = promisify(execFile);
const [fixtures, work, cell, native] = process.argv.slice(2).map((text, index) => index < 2 ? resolve(text) : text);
assert(process.platform === 'linux' && process.getuid() > 0 && native === '--real-systemd',
  'Use --real-systemd only from a disposable non-root Linux user with an empty Cotal service and config.');
const occupied = cell === 'occupied' || cell === 'executor-death-occupied';
const gap = cell === 'gap';
const failure = cell === 'executor-death-idle' || cell === 'executor-death-occupied';
const expectExecutor = process.argv.includes('--expect-executor');
const nativeContinuity = process.argv.includes('--native-continuity');
const continuityEvidence = process.env.HOSTED_EXECUTOR_EVIDENCE_DIR;
const startupClosure = process.argv.includes('--startup-closure');
const stockSuccessor = process.argv.includes('--stock-successor');
const bootClaude = process.argv.includes('--boot-claude');
const refuseClaude = process.argv.includes('--refuse-claude');
const watchListings = nativeContinuity || process.argv.includes('--watch-listings');
assert(occupied || cell === 'idle' || gap || failure);
assert(!watchListings || cell === 'occupied', '--watch-listings requires the occupied update cell');
assert(!nativeContinuity || expectExecutor, '--native-continuity requires --expect-executor');
assert(!startupClosure || (cell === 'idle' && expectExecutor), '--startup-closure requires idle and --expect-executor');
assert(!stockSuccessor || startupClosure, '--stock-successor requires --startup-closure');
assert(!bootClaude || (cell === 'idle' && expectExecutor && !startupClosure), '--boot-claude requires the idle executor cell');
assert(!refuseClaude || bootClaude, '--refuse-claude requires --boot-claude');
const A = '0.151.2', B = '0.151.3';
const home = userInfo().homedir, cotalHome = join(home, '.cotal'), project = join(work, 'project');
const prefix = join(work, 'prefix'), connector = join(work, 'connector');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_')));
const config = join(home, '.config');
assert.equal(env.HOME, home);
assert.equal(process.env.COTAL_HOME, undefined);
assert.equal(env.XDG_CONFIG_HOME, undefined);
const lockOwner = process.env.HOSTED_EXECUTOR_LOCK_OWNER;
assert(lockOwner && !/\s/.test(lockOwner), 'set HOSTED_EXECUTOR_LOCK_OWNER to the name used to acquire the service lock');
assert.equal(readFileSync(join(home, 'SERVICE.lock/owner'), 'utf8').trim().split(/\s+/)[0], lockOwner);
Object.assign(env, {TMPDIR: join(work, 'tmp'),
  npm_config_prefix: prefix, npm_config_cache: join(work, 'npm-cache'), DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off',
  npm_config_userconfig: join(work, '.npmrc'), npm_config_globalconfig: join(work, 'global.npmrc'),
  npm_config_fund: 'false', npm_config_audit: 'false', PATH: `${join(prefix, 'bin')}:${env.PATH}`});
const unit = 'cotal-daemon.service';
const unitFile = join(config, 'systemd/user', unit);
const ctl = async (...argv) => (await exec('/usr/bin/systemctl', ['--user', '--no-pager', ...argv], {timeout: 100_000})).stdout.trim();
const disk = () => exec('du', ['-sm', resolve(fixtures, '..'), join(config, 'cotal')]).then(({stdout}) => {
  const rows = stdout.trim().split('\n');
  const mib = rows.reduce((sum, row) => sum + Number(row.split('\t')[0]), 0);
  console.log(cell, 'DISK MiB', mib);
  assert(mib < 5 * 1024, stdout);
});
const free = Number((await exec('df', ['-B1', '--output=avail', config]).catch(() => exec('df', ['-B1', '--output=avail', process.env.HOME]))).stdout.trim().split('\n').at(-1));
assert(free >= 5 * 1024 ** 3, `Only ${free} bytes free before starting the cell`);
const keys = ['TMPDIR', 'npm_config_prefix', 'npm_config_cache', 'npm_config_registry', 'npm_config_userconfig', 'npm_config_globalconfig', 'DO_NOT_TRACK', 'COTAL_TELEMETRY'];
assert.equal(await ctl('show', '-p', 'LoadState', '--value', unit), 'not-found');
const beforeEnv = await ctl('show-environment');
for (const key of keys) assert(!beforeEnv.split('\n').some(line => line.startsWith(`${key}=`)), `systemd already owns ${key}`);
assert(!existsSync(work));
for (const path of [cotalHome, join(config, 'cotal'), unitFile]) {
  assert(!lstatSync(path, {throwIfNoEntry: false}), `disposable user already has ${path}`);
}
const claudeConfig = [join(home, '.claude'), join(home, '.claude.json'), join(home, '.cotal-setup.lock')];
if (startupClosure || bootClaude) for (const path of claudeConfig) assert(!lstatSync(path, {throwIfNoEntry: false}), `disposable user already has ${path}`);
for (const dir of [project, prefix, connector, env.TMPDIR]) mkdirSync(dir, {recursive: true, mode: 0o700});
const registry = await registryFromUpgradeFixtures(fixtures, A, B);
env.npm_config_registry = registry.url;
const restoreRegistry = configureCandidateRegistry(work, registry.url);
const entry = join(prefix, 'lib/node_modules/cotal-ai/dist/cotal.js');
const observedPids = new Map();
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => writeFileSync(file, JSON.stringify(value), {mode: 0o600});
async function run(binary, args, timeout = 420_000) {
  try { return (await exec(binary, args, {cwd: project, env, timeout, maxBuffer: 8 * 1024 ** 2})).stdout; }
  catch (error) { throw new Error(`${binary === process.execPath ? 'cotal' : binary} ${args.slice(binary === process.execPath ? 1 : 0).join(' ')}: ${error.code}\n${error.stdout}\n${error.stderr}`); }
}
const cli = (...args) => run(process.execPath, [entry, ...args]);
const json = async (...args) => JSON.parse(await run(process.execPath, [entry, ...args, '--json'], nativeContinuity ? 30_000 : 420_000)).result;
const status = () => json('daemon', 'status');
async function until(get, test, ms = 100_000, interval = 500) {
  const end = Date.now() + ms;
  let observed, failure;
  do {
    try { observed = await get(); if (test(observed)) return observed; } catch (error) { failure = error; }
    await delay(interval);
  } while (Date.now() < end);
  if (nativeContinuity) {
    const diagnostic = {timedOutStage: continuity.stage, budgetMs: ms, lastReadError: failure?.name};
    recordContinuity('timed-out', diagnostic);
    throw new Error(`Timed out in ${diagnostic.timedOutStage}; last observed continuity state: ${JSON.stringify(continuity.lastState)}`);
  }
  throw new Error(`Timed out; last observation ${JSON.stringify(observed) ?? failure}`);
}

const workerPids = async () => {
  const rows = await ctl('list-units', '--state=active', '--no-legend', '--plain', 'cotal-daemon-worker-*.service');
  return Promise.all(rows.split('\n').filter(Boolean).map(async row => {
    const name = row.trim().split(/\s/)[0];
    assert.equal(await ctl('show', '-p', 'BindsTo', '--value', name), unit);
    return ctl('show', '-p', 'MainPID', '--value', name);
  }));
};
function identity(pid) {
  const start = processBirth(Number(pid));
  assert(start, `PID ${pid} has no kernel start time`);
  observedPids.set(Number(pid), start);
  return {pid: Number(pid), start};
}
function proveTelemetry(pid) {
  const expected = ['DO_NOT_TRACK=1', 'COTAL_TELEMETRY=off'];
  const values = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  for (const setting of expected) assert(values.includes(setting), `daemon PID ${pid} is missing ${setting}`);
  console.log(cell, 'DAEMON ENV', pid, ...expected);
}
let space, instance, reader, peer, watchLease, closeParticipant, ownsService, ownsEnvironment;
const report = {};
const continuity = {stage: 'setup', lastState: {}, lastWrittenAt: 0};
const initial = 'hosted_update_worker', fresh = 'hosted_update_new';
const successorSeat = 'hosted_update_successor';
const ready = name => join(work, `${name}.json`);
const spawn = name => cli('spawn', '--agent', 'hosted-proof', '--on', instance, '--name', name, '--detach', '--no-events', '--space', space);
const seats = async () => (await json('ps', '--on', instance, '--space', space)).items;
async function exchange(seat, sequence) {
  let answer;
  const text = `hosted-proof:${sequence}`;
  const hear = (message, delivery) => { if (message.from.id === seat.id) answer = message; delivery.ack(); };
  peer.on('message', hear);
  try {
    const sent = await peer.unicast(seat.id, text);
    await until(() => answer, row => row?.replyTo === sent.id, 5000);
    assert.equal(partsToText(answer.parts), `${seat.pid}:${text}`);
  } finally { peer.off('message', hear); }
}
function writeConnector() {
  write(join(connector, 'package.json'), {name:'cotal-hosted-update-fixture', version:'1.0.0', type:'module', main:'index.js', peerDependencies:{'@cotal-ai/core':'*'}});
  writeFileSync(join(connector,'index.js'), `import {registry} from '@cotal-ai/core';
import {fileURLToPath} from 'node:url';
registry.register({kind:'connector',name:'hosted-proof',requires:['node'],buildLaunch:o=>{
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_')));
  return {command:process.execPath,args:[fileURLToPath(new URL('./seat.mjs',import.meta.url))],env:{...env,
    COTAL_TELEMETRY:'off',COTAL_SPACE:o.space,COTAL_SERVERS:o.servers,COTAL_NAME:o.name,COTAL_OWNER:o.userAuth.owner,
    COTAL_ACTOR:o.userAuth.actor,COTAL_SENTINEL_CREDS:o.userAuth.sentinelCredsPath,
    COTAL_BEARER_CMD:JSON.stringify(o.userAuth.bearerCmd),COTAL_LIFECYCLE_UID:o.lifecycleUid}};
}});`);
  writeFileSync(join(connector,'seat.mjs'), `import {execFile} from 'node:child_process';
import {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {CotalEndpoint,partsToText} from '@cotal-ai/core';
const e=process.env, cmd=JSON.parse(e.COTAL_BEARER_CMD);
const coreEntry=import.meta.resolve('@cotal-ai/core');
const events=${JSON.stringify(join(work, 'seat-events.log'))};
const note=(kind,extra={})=>appendFileSync(events,JSON.stringify({kind,pid:process.pid,at:Date.now(),...extra})+'\\n');
const bearer=()=>new Promise((resolve,reject)=>{
  note('bearer-start');
  execFile(cmd[0],cmd.slice(1),(error,out)=>{
    note('bearer-end',{ok:!error});
    if(error)reject(error);else resolve(out.trim());
  });
});
const endpoint=new CotalEndpoint({space:e.COTAL_SPACE,servers:e.COTAL_SERVERS,bearer,sentinelCreds:readFileSync(e.COTAL_SENTINEL_CREDS,'utf8'),
  card:{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,name:e.COTAL_NAME,kind:'agent'},lifecycleUid:e.COTAL_LIFECYCLE_UID,channels:[],consume:true});
endpoint.on('error',console.error);
note('start');
endpoint.on('transport',state=>note(state.connected?'connect':'disconnect'));
endpoint.on('message',(message,delivery)=>{
  const text=partsToText(message.parts);
  if(!text.startsWith('hosted-proof:')){delivery.ack();return;}
  void endpoint.unicast(message.from.id,process.pid+':'+text,{replyTo:message.id}).then(()=>delivery.ack());
});
await endpoint.start();
if (${nativeContinuity}) {
  process.stdin.setEncoding('utf8');
  let pending='';
  process.stdin.on('data', chunk=>{
    pending+=chunk;
    for (let end; (end=pending.indexOf('\\n'))>=0;) {
      const line=pending.slice(0,end).trim();
      pending=pending.slice(end+1);
      if(/^terminal-probe:\\d+$/.test(line))process.stdout.write('terminal-reply:'+line.split(':')[1]+'\\n');
    }
  });
}
const coreVersion=JSON.parse(readFileSync(new URL('../package.json',coreEntry),'utf8')).version;
writeFileSync(${JSON.stringify(work)}+'/'+e.COTAL_NAME+'.json',JSON.stringify({pid:process.pid,coreVersion,coreEntry}),{mode:0o600});
const finish=setInterval(()=>{
  if(!existsSync(${JSON.stringify(join(work, 'proof-complete'))}))return;
  clearInterval(finish);
  void endpoint.stop().finally(()=>process.exit(0));
},250);
for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>endpoint.stop().finally(()=>process.exit(0)));`);
}

async function capture(service) {
  const manager = service.managers.find(row => row.space === space);
  assert.equal(manager.state, 'answering');
  assert.equal(manager.instanceId, instance);
  const lease = await reader.readOwnManagerLease(instance);
  assert.equal(lease?.info.pid, manager.pid);
  const inventory = await seats();
  assert.equal(inventory.length, occupied ? 1 : 0);
  const live = inventory[0];
  const executor = expectExecutor ? await proveExecutor(manager, live) : undefined;
  return {owner: identity(service.pid), workers: (await workerPids()).map(identity), daemonVersion: service.version,
    manager: {...identity(manager.pid), version: manager.managerVersion, instance, lease: lease.info.holder, executor},
    ...(live ? {seat: {...identity(live.pid), id: live.id, lifecycleUid: live.lifecycleUid, core: read(ready(initial)).coreVersion}} : {seats: 0})};
}

async function proveExecutor(manager, live) {
  const managerLog = join(daemonManagerRoot(space, cotalHome), 'manager.log');
  const match = await until(() => [...readFileSync(managerLog, 'utf8').matchAll(/manager execution: front pid (\d+) version ([\d.]+); executor pid (\d+) version ([\d.]+)/g)].find(row => Number(row[1]) === manager.pid), Boolean, 10_000);
  assert(match, 'front and executor must identify themselves');
  const [, front, frontVersion, executor, executorVersion] = match;
  assert.equal(Number(front), manager.pid);
  assert.equal(frontVersion, manager.managerVersion);
  assert.equal(executorVersion, frontVersion);
  const info = await exec('ps', ['-o', 'ppid=', '-p', executor]);
  assert.equal(Number(info.stdout.trim()), manager.pid);
  if (startupClosure || bootClaude) {
    const keys = readFileSync(`/proc/${executor}/environ`, 'utf8').split('\0').map(value => value.split('=', 1)[0]);
    assert(!keys.some(key => /^COTAL_(UPDATE_CLOSURE_|DAEMON_WORKER_|DAEMON_NATIVE_SERVICE$)/.test(key)),
      'the hosted executor must never inherit closure or native-owner authority');
  }
  if (live) {
    const parents = await exec('ps', ['-o', 'ppid=', '-p', String(live.pid)]);
    assert.equal(Number(parents.stdout.trim()), Number(executor), 'the Linux executor owns the seat process');
  }
  console.log(cell, 'EXECUTION', JSON.stringify({front: identity(front), frontVersion, executor: identity(executor), executorVersion, seatPid: live?.pid}));
  return identity(executor);
}

async function observeExecutorDeath(before) {
  const manager = (await status()).managers.find(row => row.space === space);
  const executor = await proveExecutor(manager, before.seat);
  if (before.seat) await exchange(before.seat, 'before-executor-death');
  console.log(cell, 'CALLER BEFORE EXECUTOR DEATH', JSON.stringify(await callerPs()));
  assert.equal(processBirth(executor.pid), executor.start);
  process.kill(executor.pid, 'SIGKILL');
  await until(() => processBirth(before.manager.pid), birth => birth !== before.manager.start, 30_000);
  const during = callerPs();
  void during.catch(() => {});
  if (before.seat) await until(() => processBirth(before.seat.pid), birth => birth !== before.seat.start, 30_000);
  const after = await until(status, row => row.managers.some(manager => manager.space === space && manager.state === 'answering' && manager.pid !== before.manager.pid), 180_000, 1000);
  const replacement = after.managers.find(row => row.space === space);
  assert.equal(replacement.instanceId, instance);
  identity(replacement.pid);
  await proveExecutor(replacement);
  console.log(cell, 'CALLER AFTER OLD FRONT EXIT', JSON.stringify(await during));
  const recovered = await callerPs();
  console.log(cell, 'CALLER AFTER RECOVERY', JSON.stringify(recovered));
  assert.deepEqual(recovered, { outcome: 'answered', seats: [] });
  await spawn(fresh);
  await until(() => existsSync(ready(fresh)), Boolean);
  const seat = (await seats()).find(row => row.name === fresh);
  identity(seat.pid);
  await exchange(seat, 'after-executor-death');
  console.log(cell, 'RECOVERED', JSON.stringify({before: before.manager.pid, after: replacement.pid, seat: seat.pid}));
}

async function callerPs() {
  try {
    return {outcome: 'answered', seats: (await seats()).map(({name, pid}) => ({name, pid}))};
  } catch (error) {
    const code = error.message.match(/"code"\s*:\s*"([\w-]+)"/)?.[1];
    if (!code) throw error;
    return {outcome: 'refused', code};
  }
}

async function observeGap(before) {
  const published = join(work, 'published');
  await run('npm', ['install', '-g', '--prefix', published, '--registry=https://registry.npmjs.org/', '--ignore-scripts', 'cotal-ai@0.195.0']);
  const oldCli = join(published, 'lib/node_modules/cotal-ai/dist/cotal.js');
  const oldCore = await import(join(published, 'lib/node_modules/cotal-ai/node_modules/@cotal-ai/core/dist/index.js'));
  assert.equal((await run(process.execPath, [oldCli, '--version'])).split('\n')[0], 'cotal-ai 0.195.0');
  const connect = async api => {
    const t = await resolveControlTarget({space}, 'control-caller-privileged', instance, {onRefusal: 'throw', readOnly: true});
    const opts = api.standaloneConnectOpts({tls: false, sentinelCreds: t.auth.sentinelCreds, bearer: t.auth.bearer});
    const nc = await api.dialerFor(t.server)({servers:t.server, ...opts, maxReconnectAttempts: 0});
    const caller = await api.issuedUserCaller(nc, space, String(opts.name), t.auth.epCaller);
    const service = await api.resolveService(nc, space, 'manager', caller, {instanceId: instance, commands: ['ps', 'spawn']});
    return {nc, service, api};
  };
  const callers = await Promise.all([connect(core), connect(oldCore)]);
  const events = [];
  const closeWatch = await watchLease(instance, row => events.push({operation: row.operation, pid: row.lease?.pid, at: performance.now()}));
  const invoke = async ({nc, service, api}, command, args) => {
    try { return await api.invokeCommand(nc, space, service, command, args, {deadlineMs: 3000}); }
    catch (error) { return {code: error.code, outcome: error.outcome, message: error.message}; }
  };
  try {
    await until(() => events, rows => rows.some(row => row.pid === before.manager.pid));
    for (const caller of callers) assert.equal((await invoke(caller, 'ps')).reply.ok, true);
    const units = await ctl('list-units', '--state=active', '--no-legend', '--plain', 'cotal-manager-*.service');
    const name = units.trim().split(/\s/)[0];
    assert.equal(await ctl('show', '-p', 'MainPID', '--value', name), String(before.manager.pid));
    await ctl('stop', name);
    const received = await Promise.all(callers.map(async (caller, index) => ({
      ps: await invoke(caller, 'ps'),
      spawn: await invoke(caller, 'spawn', {name:'default', agent:'hosted-proof', identity:`gap_probe_${index}`}),
    })));
    const requestsCompleted = performance.now();
    const after = await until(status, row => row.managers.some(mgr => mgr.space === space && mgr.state === 'answering' && mgr.pid !== before.manager.pid));
    const replacement = after.managers.find(mgr => mgr.space === space);
    assert.equal(replacement.instanceId, instance);
    const stale = await Promise.all(callers.map(caller => invoke(caller, 'ps')));
    const deleted = events.find(row => row.operation !== 'PUT');
    const acquired = events.find(row => row.pid === replacement.pid);
    assert(deleted && acquired, JSON.stringify(events));
    assert(requestsCompleted < acquired.at, 'both calls must settle before the successor lease publication');
    for (const row of received) {
      assert.equal(row.ps.code, 'unavailable');
      assert.equal(row.ps.outcome, 'not-executed');
      assert.ok(['not-executed', 'unknown'].includes(row.spawn.outcome), JSON.stringify(row.spawn));
    }
    for (const row of stale) assert.equal(row.code, 'expired');
    console.log('gap OBSERVED', JSON.stringify({leaseGapMs: Math.round(acquired.at - deleted.at), before: before.manager.pid, after: replacement.pid, current: received[0], published195: received[1], staleAfter: stale}));
  } finally {
    await closeWatch();
    await Promise.all(callers.map(({nc}) => nc.close()));
  }
}

async function observeUpdate(before) {
  if (!nativeContinuity) return runUpdate(before);
  const leaseWatch = await watchRetainedLease(before.manager);
  try {
    const retained = await runUpdate(before);
    await leaseWatch.finish();
    await proveSuccessor(retained);
  } finally { await leaseWatch.close(); }
}

async function watchRetainedLease(manager) {
  let last, count = 0, maxGap = 0;
  const ttl = core.MANAGER_LEASE_TTL_MS;
  const close = await watchLease(instance, ({operation, revision, created, lease}) => {
    assert.equal(operation, 'PUT', 'retained lease received a delete or purge');
    assert.equal(lease.instanceId, instance);
    assert.equal(lease.holder, manager.lease);
    assert.equal(lease.pid, manager.pid);
    assert.equal(processBirth(lease.pid), manager.start, 'lease PID must keep its kernel birth token');
    assert(Number.isFinite(created), 'lease entry has a broker write timestamp');
    if (last) {
      assert(revision > last.revision, 'lease revisions must strictly rise');
      const gap = created - last.created;
      assert(gap >= 0 && gap <= ttl, `retained lease write gap ${gap}ms exceeded bucket TTL ${ttl}ms`);
      maxGap = Math.max(maxGap, gap);
    }
    last = {revision, created};
    count++;
  });
  let closed = false;
  const stop = async () => { if (!closed) { closed = true; await close(); } };
  try { await until(() => count, value => value > 0, ttl); }
  catch (error) { await stop(); throw error; }
  return {
    close: stop,
    async finish() {
      const revision = last.revision;
      await until(() => last.revision, value => value > revision, ttl);
      await stop();
      assert(count > 1, 'lease watch must observe at least one renewal');
      recordContinuity('lease-continuity', {leaseWrites: count, maxLeaseGapMs: maxGap, leaseTtlMs: ttl});
    },
  };
}

async function runUpdate(before) {
  const attempt = join(cotalHome, 'update-attempt.json');
  if (!nativeContinuity) write(attempt, {version: B, next: Date.now() + 3_600_000, result: 'fixture held', failures: 0});
  let exchanges = 0;
  let listingPairs = 0;
  let pending = true;
  if (occupied) await exchange(before.seat, 'before');
  const mesh = watchListings ? await meshListings() : undefined;
  let terminal;
  try { terminal = nativeContinuity ? await openTerminal() : undefined; }
  catch (error) { await mesh?.close(); throw error; }
  const listings = mesh ? (async () => {
    while (pending) {
      await settleChecks([
        requireLiveListing('CLI', seats, before.seat),
        requireLiveListing('mesh', mesh.list, before.seat),
      ]);
      listingPairs++;
      await delay(nativeContinuity ? 3000 : 250);
    }
  })() : Promise.resolve();
  void listings.catch(() => {});
  const samples = occupied ? (async () => {
    while (pending) {
      await exchange(before.seat, ++exchanges);
      if (terminal) await terminal.check(exchanges);
      await delay(nativeContinuity ? 3000 : 750);
    }
  })() : Promise.resolve();
  void samples.catch(() => {});
  let service;
  let releaseDue;
  let updateError;
  try {
    if (startupClosure) { await observeStartupClosure(before); return; }
    write(join(cotalHome, 'update-settings.json'), {v: 1, auto: true, notify: true});
    await until(status, row => row?.update?.automatic === true && !/verifying native service ownership/.test(row.update.lastResult));
    if (nativeContinuity) {
      recordContinuity('registry-discovery', {serviceVersion: before.daemonVersion, managerVersion: before.manager.version, managerPid: before.manager.pid, seatPid: before.seat.pid});
      const initialAttempt = read(attempt);
      // The scheduler checks the registry before applying its randomized attempt time.
      const discovered = await until(status, row => row.update?.latest === B, 180_000);
      assert.equal(discovered.version, A);
      const check = await until(() => read(join(cotalHome, 'update-check.json')), row => row.latest === B && Number.isFinite(row.firstSeenAt));
      releaseDue = check.firstSeenAt + 3_600_000;
      assert(initialAttempt.next <= releaseDue, 'initial scheduling jitter must fit within the registry hold');
      assert.equal((await status()).version, A);
      console.log(cell, 'REGISTRY HOLD', JSON.stringify({firstSeenAt: check.firstSeenAt, initialNext: initialAttempt.next, releaseDue}));
      recordContinuity('hold', {releaseDue, initialNext: initialAttempt.next});
    } else {
      const now = Date.now();
      write(join(cotalHome, 'update-check.json'), {v: 1, latest: B, checkedAt: now, attemptedAt: now, firstSeenAt: now - 3_601_000});
      write(attempt, {version: B, next: 0, result: 'fixture due', failures: 0});
      const scheduled = await until(() => read(attempt), row => row.result !== 'fixture due');
      console.log(cell, 'SCHEDULER', JSON.stringify({result:scheduled.result,at:Date.now()}));
    }
    service = await until(async () => {
      const row = await status();
      const observedAt = Date.now();
      const scheduler = nativeContinuity ? read(attempt) : undefined;
      if (nativeContinuity) {
        const manager = row.managers?.find(candidate => candidate.space === space);
        recordContinuity(observedAt < releaseDue ? 'hold' : 'daemon-activation', {
          serviceVersion: row.version, managerState: manager?.state, managerVersion: manager?.managerVersion, managerPid: manager?.pid,
          seatPid: before.seat.pid, seatAlive: processBirth(before.seat.pid) === before.seat.start, exchanges, listingPairs,
          updateResult: safeAttemptState(scheduler?.result), updateNext: scheduler?.next, updateFailures: scheduler?.failures,
        });
      }
      return {row, observedAt, scheduler};
    }, ({row, observedAt, scheduler}) => {
      // Return early if the hold is violated so the assertion below reports it without retrying.
      if (releaseDue !== undefined && observedAt < releaseDue && (row.version === B || scheduler.result === `updating to ${B}`)) return true;
      return row?.version === B && row.managers?.some(manager => manager.space === space && manager.state === 'answering');
    }, nativeContinuity ? Math.max(1, releaseDue + 660_000 - Date.now()) : 660_000, 2_000);
    assert(releaseDue === undefined || service.observedAt >= releaseDue, 'automatic activation must respect the registry hold');
    service = service.row;
  } catch (error) {
    updateError = error;
    recordContinuity('failed', {failedStage: continuity.stage, errorClass: error.name});
    throw error;
  } finally {
    pending = false;
    let probeError;
    try { await settleChecks([samples, listings]); }
    catch (error) { probeError = error; }
    try {
      if (!updateError && !probeError) await terminal?.check(exchanges + 1);
    } finally {
      const closed = await Promise.allSettled([terminal?.close(), mesh?.close()]);
      for (const result of closed) if (result.status === 'rejected') console.error(cell, 'PROBE CLOSE FAILED', result.reason?.name);
    }
    if (probeError && !updateError) throw probeError;
  }
  if (watchListings) console.log(cell, 'COMPLETE LISTING PAIRS', listingPairs);
  if (occupied) {
    await exchange(before.seat, 'after');
    const events = readFileSync(join(work, 'seat-events.log'), 'utf8').trim().split('\n').map(JSON.parse);
    console.log(cell, 'SEAT TRANSPORT AND RENEWAL', JSON.stringify(events));
    checkSeatTransport(events.filter(event => event.pid === before.seat.pid));
    console.log(cell, 'DAEMON ACTIVATED AT', Date.now());
  }
  recordContinuity('worker-handoff', {serviceVersion: service.version, exchanges, listingPairs});
  await until(workerPids, rows => rows.length === 1 && Number(rows[0]) !== before.workers[0].pid);
  const after = await capture(service);
  recordContinuity('retained-manager-verified', {serviceVersion: service.version, managerVersion: after.manager.version, seatAlive: true, exchanges, listingPairs});
  await disk();
  console.log(cell, 'AFTER', JSON.stringify({...after, exchanges}));
  assert.deepEqual(after.owner, before.owner);
  assert.notDeepEqual(after.workers, before.workers);
  assert.deepEqual(after.manager, before.manager);
  assert.deepEqual(after.seat, before.seat);
  if (nativeContinuity) {
    const observed = await meshListings();
    try { assert.equal(observed.epoch, mesh.epoch, 'the retained front keeps its public epoch'); }
    finally { await observed.close(); }
  }
  recordContinuity('launch-on-retained-manager', {managerVersion: after.manager.version});
  await spawn(fresh);
  await until(() => existsSync(ready(fresh)), Boolean);
  const newSeat = read(ready(fresh));
  if (before.seat) assert.notEqual(newSeat.pid, before.seat.pid);
  const entry = (await seats()).find(row => row.name === fresh);
  assert.equal(entry?.pid, newSeat.pid);
  identity(entry.pid);
  await exchange(entry, 'new');
  console.log(cell, 'NEW SEAT', JSON.stringify({...newSeat, managerVersion: after.manager.version, managerPid: after.manager.pid}));
  assert.equal(newSeat.coreVersion, A, 'baseline keeps using the old connector core');
  await until(() => read(attempt), row => row.result === `updated to ${B}`, 120_000, 1000);
  return after.manager;
}

function safeAttemptState(value) {
  if (typeof value !== 'string') return undefined;
  if (/^(?:updated|updating) to [\d.]+$/.test(value) || ['waiting for release hold', 'not checked', 'up to date'].includes(value)) return value;
  if (/activation.*deferred|waiting for/i.test(value)) return 'deferred-or-waiting';
  if (/failed|refused|error/i.test(value)) return 'failure';
  return 'other';
}

function recordContinuity(stage, fields) {
  if (!nativeContinuity) return;
  const at = Date.now();
  const changedStage = stage !== continuity.stage;
  continuity.stage = stage;
  Object.assign(continuity.lastState, fields);
  if (!changedStage && at - continuity.lastWrittenAt < 15_000) return;
  continuity.lastWrittenAt = at;
  const line = JSON.stringify({at, stage, ...continuity.lastState});
  console.log(cell, 'CONTINUITY', line);
  if (continuityEvidence) appendFileSync(join(continuityEvidence, 'continuity.log'), `${line}\n`, {mode: 0o600});
}

function checkSeatTransport(events) {
  for (const [index, event] of events.entries()) {
    if (event.kind !== 'disconnect') continue;
    const bearer = events[index - 1];
    const reconnected = events[index + 1];
    assert(nativeContinuity && bearer?.kind === 'bearer-end' && bearer.ok && event.at - bearer.at <= 3000 &&
      reconnected?.kind === 'connect' && reconnected.at - event.at <= 3000, 'incumbent disconnected outside a witnessed bearer renewal');
  }
}

async function settleChecks(checks) {
  const results = await Promise.allSettled(checks);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
}

function exposeClaudeStub() {
  const marker = join(work, 'claude-wake.json');
  const calls = join(work, 'claude-calls.log');
  const plugin = join(cotalHome, 'claude-plugin', 'cotal');
  writeFileSync(join(prefix, 'bin', 'claude'), `#!${process.execPath}
const {appendFileSync,existsSync,writeFileSync}=require('node:fs');
const [family, group, verb, ...args]=process.argv.slice(2);
const marker=${JSON.stringify(marker)}, plugin=${JSON.stringify(plugin)};
appendFileSync(${JSON.stringify(calls)},JSON.stringify({at:Date.now(),pid:process.pid,parent:process.ppid,family:['--version','plugin','mcp'].includes(family)?family:'other',group:['marketplace','list','install','update','add','remove'].includes(group)?group:'other'})+'\\n',{mode:0o600});
if(family==='--version'){console.log('2.1.327 (Claude Code)');return;}
if(family==='plugin'){
  if(group==='marketplace'&&verb==='list')console.log('[]');
  else if(group==='list')console.log(JSON.stringify(existsSync(plugin+'/.claude-plugin/plugin.json')?[{id:'cotal@cotal-mesh',scope:'user',enabled:true,readFromFolder:plugin}]:[]));
  else if(!['install','update','marketplace'].includes(group))process.exitCode=2;
  return;
}
if(family==='mcp'&&group==='add'){
  if (${refuseClaude}) { console.error('fixture refused wake registration'); process.exitCode=2; return; }
  const [command,...argv]=args.slice(args.indexOf('--')+1);
  writeFileSync(${JSON.stringify(join(home, '.claude.json'))},JSON.stringify({mcpServers:{cotal:{command,args:argv}}}),{mode:0o600});
  writeFileSync(marker,JSON.stringify({at:Date.now()}),{mode:0o600});
  return;
}

process.exitCode=2;`, {mode: 0o700, flag: 'wx'});
  return marker;
}

function proveOrdinaryClaude(before) {
  const calls = readFileSync(join(work, 'claude-calls.log'), 'utf8').trim().split('\n').map(JSON.parse);
  const writes = calls.filter(call => call.family === 'mcp' && call.group === 'add');
  if (refuseClaude) {
    // Setup can restart the first idle Manager after a failed wake; it returns the second pair.
    const firstParent = writes[0]?.parent;
    assert.equal(writes.filter(call => call.parent === firstParent).length, 1, 'the first boot parent attempts Claude wake registration once');
    const capturedBoot = writes.findIndex(call => call.parent === before.manager.pid);
    assert(capturedBoot > 0, 'the captured front attempts wake registration after the first boot');
    assert.equal(writes.filter(call => call.parent === before.manager.pid).length, 1, 'the captured front attempts Claude wake registration once');
    const priorRetries = new Set(writes.slice(1, capturedBoot).map(call => call.parent));
    assert(priorRetries.size <= 1 && !priorRetries.has(before.manager.executor.pid), 'earlier retries belong to one other process');
    // Internal daemon probes can trigger any number of serial retries for a failed wake.
    for (const retry of writes.slice(capturedBoot + 1)) assert.equal(retry.parent, before.manager.executor.pid, 'late Claude wake retries run in the captured executor after its front');
  } else {
    // Successful wake registration makes Claude available before late retries are eligible.
    assert.equal(writes[0]?.parent, before.manager.pid, 'boot Claude wake registration runs from the front');
    assert.equal(writes.length, 1, 'boot attempts Claude wake registration once');
  }
  assert.equal(existsSync(join(work, 'claude-wake.json')), !refuseClaude);
  console.log(cell, 'ORDINARY CLAUDE BOOT', JSON.stringify({front: before.manager.pid, registrations: writes.length, refused: refuseClaude}));
}

async function observeStartupClosure(before) {
  const recovery = join(cotalHome, 'update-recovery.json');
  assert.equal((await seats()).length, 0, 'startup-closure may signal only an empty Manager');
  const trace = startupTrace(recovery, join(cotalHome, 'update-attempt.json'));
  trace();
  // The bounded automatic updater leaves activation to the daemon after it releases the lock.
  // The operator's updater waits for the installed daemon generation while it holds the closure.
  let updateFinished = false;
  let updateFailure;
  const stop = new AbortController();
  const observations = watchStartupAttempts(trace, stop.signal);
  const update = cli('update', '--self').catch(error => { updateFailure = error; }).finally(() => { updateFinished = true; });
  try { await witnessStartupClosure(before, trace, () => updateFinished); }
  finally {
    await update;
    stop.abort();
    await observations;
  }
  assert(!updateFailure, `operator update exited without completing: ${updateFailure?.message.split('\n')[0]}`);
}

async function watchStartupAttempts(trace, signal) {
  const file = join(work, 'manager-startup-attempts.log');
  const root = daemonManagerRoot(space, cotalHome);
  const record = join(root, '..', 'manager-unit.json.pid.exit');
  const log = join(root, 'manager.log');
  let prior;
  let logState = {offset: 0, pending: '', launches: new Map()};
  while (!signal.aborted) {
    try {
      const journal = trace();
      const current = (await status()).managers.find(row => row.space === space);
      const pid = current?.pid;
      const birth = pid ? processBirth(pid) : undefined;
      if (birth) observedPids.set(pid, birth);
      logState = readStartupLog(log, logState);
      let nativeExit;
      try {
        const {pid, birth, code, stderr} = read(record);
        nativeExit = {pid, birth, code, reason: wakeReason(stderr)};
      } catch (error) { nativeExit = error.code === 'ENOENT' ? 'missing' : 'unreadable'; }
      const executor = logState.launches.get(pid);
      const claude = current?.connectors?.find(connector => connector.agent === 'claude');
      if (executor && !executor.birth) executor.birth = processBirth(executor.pid);
      if (executor?.birth) observedPids.set(executor.pid, executor.birth);
      const row = {state: current?.state, pid, birth, restarts: current?.restarts, managerVersion: current?.managerVersion, executor,
        frontClosureWaitObservedAt: logState.frontClosureWaitObservedAt,
        executorClosureWaitObservedAt: logState.executorClosureWaitObservedAt,
        claudeState: claude?.state, claudeReason: wakeReason(claude?.reason),
        startupPhase: current?.startupPhase?.kind, startupProgress: current?.startup?.progress,
        lastLine: startupLineClass(current?.startup?.lastLine),
        refusalCode: current?.state === 'refused' ? current.startupFailure : undefined,
        refusalReason: current?.state === 'refused' ? refusalReasonClass(current.lastRefusal ?? current.reason) : undefined,
        lastExit: exitReasonClass(current?.lastExit), nativeExit, ownerPid: journal?.owner?.pid,
        closureLive: Boolean(journal && liveUpdateClosureOwner(journal))};
      const snapshot = JSON.stringify(row);
      if (snapshot !== prior) {
        prior = snapshot;
        appendFileSync(file, `${JSON.stringify({at: Date.now(), ...row})}\n`, {mode:0o600});
      }
    } catch { /* A daemon status gap is observable on the next successful sample. */ }
    await delay(500, undefined, {signal}).catch(error => { if (!signal.aborted) throw error; });
  }
}

function readStartupLog(path, state) {
  let log;
  try { log = readFileSync(path, 'utf8'); } catch { return state; }
  const text = log.length < state.offset ? log : state.pending + log.slice(state.offset);
  const lines = text.split('\n');
  state.pending = lines.pop();
  state.offset = log.length;
  for (const line of lines) {
    if (/^waiting for a Cotal update to finish\s*$/.test(line)) state.frontClosureWaitObservedAt = Date.now();
    if (/^executor stderr: waiting for a Cotal update to finish\s*$/.test(line)) state.executorClosureWaitObservedAt = Date.now();
    const execution = /manager execution: front pid (\d+) version ([\d.]+); executor pid (\d+) version ([\d.]+)/.exec(line);
    if (execution) {
      const [, front, frontVersion, executor, version] = execution;
      state.launches.set(Number(front), {pid: Number(executor), version, frontVersion, at: Date.now()});
    }
  }
  return state;
}

function startupLineClass(line) {
  if (!line) return undefined;
  const known = [
    [/^manager startup: requesting remote authority/, 'authority-prepare'],
    [/^manager startup: activating registered instance/, 'authority-activate'],
    [/^manager registration: verifying/, 'artifact-verify-start'],
    [/^manager registration: verified \d+ of \d+ contract artifacts/, 'artifact-verify-progress'],
    [/^manager registration: contract artifacts verified/, 'registration-acquire'],
    [/^manager registration: revoked/, 'registration-revoke'],
    [/^manager registration: verified eviction/, 'registration-evict'],
    [/^manager startup: connecting the supervisor endpoint/, 'supervisor-connect'],
    [/^manager startup: acquiring the instance liveness lease/, 'lease-acquire'],
    [/^manager startup: binding the service endpoint/, 'endpoint-bind'],
    [/^manager startup: reconciling predecessor goals/, 'predecessor-reconcile'],
    [/^manager startup: examined/, 'predecessor-reconcile-progress'],
  ];
  return known.find(([pattern]) => pattern.test(line))?.[1] ?? 'other';
}

function refusalReasonClass(reason) {
  if (!reason) return undefined;
  if (/cleanup identity|cleanup.*registration/i.test(reason)) return 'cleanup-authority';
  if (/generation|another release/i.test(reason)) return 'generation';
  if (/sign.in|session|logged/i.test(reason)) return 'session';
  if (/permission|forbidden|403/i.test(reason)) return 'permission';
  if (/broker|space unavailable/i.test(reason)) return 'broker-or-space';
  return wakeReason(reason);
}

function exitReasonClass(reason) {
  if (!reason) return undefined;
  if (/no startup progress/i.test(reason)) return 'startup-silence';
  if (/exited \(code \d+\)|exited \(SIG[A-Z]+\)|exited cleanly/i.test(reason)) return reason.match(/exited (?:\((?:code \d+|SIG[A-Z]+)\)|cleanly)/i)[0];
  return wakeReason(reason);
}

async function witnessStartupClosure(before, trace, updateFinished) {
  let updater;
  await until(() => {
    const row = trace();
    if (updateFinished()) return true;
    if (row?.phase !== 'verified-ready' || row.installed !== B || !liveUpdateClosureOwner(row)) return false;
    updater = row;
    return true;
  }, Boolean, 420_000, 25);
  assert(updater, 'operator update ended without a witnessed live verified-ready closure');
  assert(liveUpdateClosureOwner(updater), 'the updater released the closure before this cell could force a fresh start');
  const marker = exposeClaudeStub();
  assert.equal(processBirth(before.manager.pid), before.manager.start);
  process.kill(before.manager.pid, 'SIGTERM');
  console.log(cell, 'VERIFIED CLOSURE AT IDLE FRONT EXIT', JSON.stringify({updaterPid: updater.owner.pid, front: before.manager.pid}));
  const after = await until(async () => { trace(); return status(); }, row => row.version === B && row.managers.some(mgr => mgr.space === space && mgr.pid && mgr.pid !== before.manager.pid), 90_000, 200);
  const replacement = after.managers.find(mgr => mgr.space === space);
  identity(replacement.pid);
  assert.equal(replacement.managerVersion, B);
  if (!stockSuccessor) await proveExecutor(replacement);
  let outcome;
  try {
    outcome = await until(() => ({wake: existsSync(marker), closure: liveUpdateClosureOwner(updater)}), ({wake, closure}) => {
      // Releasing the lock without reaching the stock wake path is the failure, not a successful retry.
      return wake || !closure;
    }, 90_000, 100);
  } finally { await reportWakeEvidence(replacement, marker); }
  assert(outcome.wake && outcome.closure, 'fresh hosted Manager did not perform stock Claude wake setup under the verified update closure');
  const readyState = await until(status, row => row.managers.some(mgr => mgr.space === space && mgr.pid === replacement.pid && mgr.state === 'answering' && mgr.connectors?.some(connector => connector.agent === 'claude' && connector.state === 'available')), 90_000);
  assert.equal(readyState.version, B);
  console.log(cell, 'CLOSURE STARTUP READY', JSON.stringify({updaterPid: updater.owner.pid, managerPid: replacement.pid, wake: read(marker)}));
}

async function reportWakeEvidence(manager, marker) {
  const evidence = {at: Date.now(), managerPid: manager.pid, wake: existsSync(marker), stubCalls: existsSync(join(work, 'claude-calls.log'))};
  try {
    const manifest = read(join(config, 'cotal', 'extensions', 'extensions.json'));
    evidence.defaultManifestDeclaresClaude = manifest.extensions.some(ext => ext.pkg === '@cotal-ai/connector-claude-code' && ext.provides?.some(ref => ref.kind === 'connector' && ref.name === 'claude'));
  } catch { evidence.defaultManifestDeclaresClaude = 'unavailable'; }
  try {
    const config = read(join(home, '.claude.json'));
    evidence.declaredUserMcp = Boolean(config?.mcpServers?.cotal);
  } catch { evidence.declaredUserMcp = false; }
  try {
    const snapshot = await status();
    const row = snapshot.managers.find(mgr => mgr.space === space);
    const claude = row?.connectors?.find(connector => connector.agent === 'claude');
    Object.assign(evidence, {state: row?.state, startupPhase: row?.startupPhase?.kind, claudeListed: Boolean(claude),
      claudeState: claude?.state, claudeReason: wakeReason(claude?.reason)});
  } catch { evidence.status = 'unavailable'; }
  try {
    const values = readFileSync(`/proc/${manager.pid}/environ`, 'utf8').split('\0');
    evidence.frontHasDelegation = ['OWNER', 'START', 'NONCE', 'TRANSACTION'].every(key => values.some(value => value.startsWith(`COTAL_UPDATE_CLOSURE_${key}=`)));
    evidence.stubOnFrontPath = values.find(value => value.startsWith('PATH='))?.slice(5).split(':').includes(join(prefix, 'bin'));
  } catch { evidence.frontEnvironment = 'unavailable'; }
  write(join(work, 'claude-wake-evidence.json'), evidence);
  console.log(cell, 'CLAUDE WAKE EVIDENCE', JSON.stringify(evidence));
}

function wakeReason(reason) {
  if (!reason) return undefined;
  if (/update closure|update is in progress/i.test(reason)) return 'update-closure';
  if (/did not confirm the result/i.test(reason)) return 'unconfirmed-executor-result';
  if (/Claude wake channel setup failed/i.test(reason)) return 'wake-setup-failed';
  if (/claude.*(?:PATH|not (?:found|installed))|(?:PATH|cannot find).*claude/i.test(reason)) return 'harness-unavailable';
  return 'other';
}

function startupTrace(recovery, attempt) {
  const file = join(work, 'startup-closure.log');
  let previous;
  const note = fields => {
    const snapshot = JSON.stringify(fields);
    if (snapshot === previous) return;
    previous = snapshot;
    const line = JSON.stringify({at: Date.now(), journal: recovery, ...fields});
    console.log(cell, 'CLOSURE TRACE', line);
    appendFileSync(file, `${line}\n`, {mode: 0o600});
  };
  return () => {
    let row, journalState, attemptState;
    try { row = read(recovery); journalState = row === null ? 'cleared' : 'present'; }
    catch (error) { journalState = error.code === 'ENOENT' ? 'missing' : 'unreadable'; }
    try {
      const {result, next, failures} = read(attempt);
      // Only expose known scheduler states; arbitrary failure text is not evidence here.
      const state = /^(?:updated|updating) to [\d.]+$/.test(result) || ['fixture held', 'fixture due', 'not checked'].includes(result) ? result : 'other';
      attemptState = {state, next, failures};
    } catch (error) { attemptState = error.code === 'ENOENT' ? 'missing' : 'unreadable'; }
    note({journalState, phase: row?.phase, installed: row?.installed, target: row?.target, recordedAt: row?.recordedAt,
      ownerPid: row?.owner?.pid, ownerBirth: row?.owner?.start, closureLive: Boolean(row && liveUpdateClosureOwner(row)), attemptState});
    return row;
  };
}

async function openTerminal() {
  const opened = await openTerminalSession({space, name: initial}, {
    control: {versionSkew: text => text, roster: async () => []}, notice() {},
  });
  assert(opened.ok, opened.message);
  const {transport, close} = opened.session;
  let ready = false, ended = false, output = '';
  transport.onReady(() => { ready = true; });
  transport.onEnd(() => { ended = true; });
  transport.onData(bytes => { output = (output + bytes.toString()).slice(-8192); });
  try { await until(() => ready, Boolean, 10_000); } catch (error) { await close(); throw error; }
  return {close, async check(sequence) {
    assert(!ended, 'the original attach session ended');
    output = '';
    transport.send(Buffer.from(`terminal-probe:${sequence}\n`));
    await until(() => output, value => value.includes(`terminal-reply:${sequence}\r\n`) || value.includes(`terminal-reply:${sequence}\n`), 5000);
    assert(!ended, 'the original attach session ended');
  }};
}

async function proveSuccessor(manager) {
  recordContinuity('seat-drain', {managerPid: manager.pid});
  writeFileSync(join(work, 'proof-complete'), '');
  await until(seats, rows => rows.length === 0);
  for (const name of [initial, fresh]) {
    const pid = read(ready(name)).pid;
    await until(() => processBirth(pid), birth => birth !== observedPids.get(pid));
  }
  rmSync(join(work, 'proof-complete'));
  // Produce an ordinary supervised exit at zero seats. Never signal an occupied Manager.
  assert.equal(processBirth(manager.pid), manager.start);
  process.kill(manager.pid, 'SIGTERM');
  recordContinuity('natural-successor', {seatAlive: false});
  const next = await until(status, row => row.managers.some(mgr => mgr.space === space && mgr.state === 'answering' && mgr.pid !== manager.pid));
  const replacement = next.managers.find(mgr => mgr.space === space);
  assert.equal(replacement.instanceId, instance);
  assert.equal(replacement.managerVersion, B);
  await proveExecutor(replacement);
  await spawn(successorSeat);
  await until(() => existsSync(ready(successorSeat)), Boolean);
  const seat = (await seats()).find(row => row.name === successorSeat);
  identity(seat.pid);
  await exchange(seat, 'successor');
  assert.equal(read(ready(successorSeat)).coreVersion, B);
  console.log(cell, 'SUCCESSOR CORE', JSON.stringify(read(ready(successorSeat))));
  recordContinuity('complete', {managerVersion: replacement.managerVersion, managerPid: replacement.pid, successorCore: B});
}

async function meshListings() {
  if (nativeContinuity) return renewingMeshListings();
  const target = await resolveControlTarget({space}, 'control-caller-privileged', instance, {onRefusal: 'throw', readOnly: true});
  const opts = standaloneConnectOpts({tls: false, sentinelCreds: target.auth.sentinelCreds, bearer: target.auth.bearer});
  const nc = await dialerFor(target.server)({servers: target.server, ...opts, maxReconnectAttempts: 0});
  let closing = false;
  let closedReason;
  void nc.closed().then(reason => {
    closedReason = reason?.name ?? 'normal close';
    if (!closing) console.log(cell, 'MESH LISTING CONNECTION CLOSED', JSON.stringify({at: Date.now(), reason: closedReason}));
  });
  try {
    const caller = await issuedUserCaller(nc, space, String(opts.name), target.auth.epCaller);
  const service = await resolveService(nc, space, 'manager', caller, {instanceId: instance, commands: ['ps']});
    return {
      epoch: service.responder.epoch,
      close() { closing = true; return nc.close(); },
      async list() {
        assert(!nc.isClosed(), `mesh listing connection closed before fixture cleanup: ${closedReason ?? 'reason unavailable'}`);
        const {reply} = await invokeCommand(nc, space, service, 'ps', undefined, {deadlineMs: 3000});
        assert(reply.ok, `mesh ps refused: ${reply.code}`);
        return reply.data;
      },
    };
  } catch (error) { await nc.close(); throw error; }
}

async function renewingMeshListings() {
  const connection = await connectUserControlOrThrow({space, readOnly: true});
  const mint = () => userViewAuthOrThrow(connection, 'manager-caller', {managerInstanceId: instance});
  let epoch, active;
  async function rotate() {
    const auth = await mint();
    const opts = standaloneConnectOpts({tls: connection.tls, sentinelCreds: auth.sentinelCreds, bearer: auth.bearer});
    const nc = await dialerFor(connection.server)({servers: connection.server, ...opts, maxReconnectAttempts: 0, timeout: 5000});
    let closing = false;
    const close = () => { closing = true; return nc.close(); };
    void nc.closed().then(error => {
      if (!closing) console.log(cell, 'MESH LISTING CONNECTION CLOSED', JSON.stringify({at: Date.now(), reason: error?.name ?? 'normal close'}));
    });
    try {
      const caller = await issuedUserCaller(nc, space, String(opts.name), {owner: auth.owner, actor: auth.actor, uid: auth.lifecycleUid});
      const service = await resolveService(nc, space, 'manager', caller, {instanceId: instance, commands: ['ps'], deadlineMs: 3000});
      epoch ??= service.responder.epoch;
      assert.equal(service.responder.epoch, epoch, 'mesh listing responder epoch changed during caller renewal');
      const previous = active;
      active = {nc, service, close, renewAt: Date.now() + 240_000};
      await previous?.close();
      console.log(cell, 'MESH LISTING CALLER RENEWED', JSON.stringify({at: Date.now(), epoch}));
    } catch (error) { await close(); throw error; }
  }
  const listings = {
    get epoch() { return epoch; },
    close() { return active?.close(); },
    async list() {
      if (Date.now() >= active.renewAt) await rotate();
      const {reply, responder} = await invokeCommand(active.nc, space, active.service, 'ps', undefined, {deadlineMs: 3000});
      assert(reply.ok, `mesh ps refused: ${reply.error?.code ?? 'unknown'}`);
      assert.equal(responder.instanceId, instance);
      epoch ??= responder.epoch;
      assert.equal(responder.epoch, epoch, 'mesh listing responder epoch changed');
      return reply.data;
    },
  };
  try { await rotate(); await listings.list(); return listings; }
  catch (error) { await listings.close(); throw error; }
}

async function requireLiveListing(source, list, expected) {
  const rows = await list();
  assert(Array.isArray(rows), `${source} ps returned no inventory`);
  assert(rows.some(({pid}) => pid === expected.pid),
    `${source} ps omitted incumbent PID ${expected.pid}; seats=${rows.length}; incumbentAlive=${processBirth(expected.pid) === expected.start}`);
}

try {
  ownsEnvironment = true;
  await ctl('set-environment', ...keys.map(key => `${key}=${env[key]}`));
  await run('npm', ['install', '-g', '--ignore-scripts', '--no-audit', '--no-fund', join(fixtures, `cotal-ai-${A}.tgz`)]);
  assert.equal((await cli('--version')).split('\n')[0], `cotal-ai ${A}`);
  await cli('ext', 'seed');
  if (bootClaude) exposeClaudeStub();
  closeParticipant = await prepareUpdateParticipant({env: {...env, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: config}, project, cotalHome, report,
    label: `hosted-executor-${cell}`, sessionLifetimeSeconds: nativeContinuity ? 7200 : undefined,
    observeHostedManager: (r, p, w) => {reader = r; peer = p; watchLease = w;}});
  ({space} = report.participant);
  writeConnector();
  await cli('ext', 'add', connector);
  write(join(cotalHome, 'update-settings.json'), {v: 1, auto: false, notify: !nativeContinuity && !startupClosure});
  const plan = await json('daemon', 'install', '--dry-run');
  assert.equal(plan.unit, unit);
  assert.equal(plan.state, 'would-install');
  ownsService = true;
  try { await json('daemon', 'install'); }
  catch (error) {
    if (!error.message.includes('"code":"OPERATION_UNKNOWN"') || !existsSync(join(cotalHome, 'daemon', 'service-unit.json'))) throw error;
    // The CLI's request budget is shorter than Type=notify. Observe the submitted unit, without
    // reissuing the install or starting the service again.
    await until(() => ctl('show', '-p', 'ActiveState', '--value', unit), state => state === 'active', 50_000);
  }
  proveTelemetry(await ctl('show', '-p', 'MainPID', '--value', unit));
  const setup = await json('daemon', 'setup', '--space', space);
  assert.equal(setup.manager.state, 'answering', JSON.stringify(setup.manager));
  instance = setup.manager.instanceId;
  if (occupied) {
    await spawn(initial);
    await until(() => existsSync(ready(initial)), Boolean);
  }
  assert.equal(await ctl('is-active', unit), 'active');
  const before = await capture(await status());
  await disk();
  assert.equal(before.daemonVersion, A);
  assert.equal(before.manager.version, A);
  assert.equal(before.workers.length, 1);
  if (occupied) assert.equal(before.seat.core, A);
  console.log(cell, 'BEFORE', JSON.stringify(before));
  if (bootClaude) {
    const claude = setup.manager.connectors?.find(connector => connector.agent === 'claude');
    assert.equal(claude?.state, refuseClaude ? 'unavailable' : 'available');
    if (refuseClaude) assert.match(claude?.reason ?? '', /Claude wake channel setup failed/);
    proveOrdinaryClaude(before);
  } else if (failure) await observeExecutorDeath(before);
  else if (gap) await observeGap(before);
  else await observeUpdate(before);
} finally {
  const errors = [];
  async function cleanup(step) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  try {
    if (instance) {
      writeFileSync(join(work, 'proof-complete'), '');
      for (const name of [successorSeat, fresh, initial]) {
        if (existsSync(ready(name))) {
          const pid = read(ready(name)).pid;
          const start = observedPids.get(pid) ?? processBirth(pid);
          if (start) await until(() => processBirth(pid), birth => birth !== start, 30_000);
        }
      }
    }
    if (ownsService) {
      await cleanup(async () => {
        if (await ctl('show', '-p', 'LoadState', '--value', unit) === 'not-found' && !existsSync(unitFile)) return;
        try { await cli('daemon', 'uninstall', '--yes', '--json'); }
        catch (error) {
          console.error(error.message);
          await ctl('stop', unit);
          await ctl('disable', unit);
          rmSync(unitFile, {force: true});
          await ctl('daemon-reload');
        }
      });
    }
    assert.equal(await ctl('show', '-p', 'LoadState', '--value', unit), 'not-found', 'fixture unit must be absent');
    await cleanup(() => closeParticipant?.());
    for (const [pid, start] of observedPids) {
      await until(() => processBirth(pid), birth => birth !== start, 30_000);
    }
    console.log(cell, 'PIDS GONE', ...observedPids.keys());
    restoreRegistry();
    if (process.env.HOSTED_EXECUTOR_KEEP_CELL !== '1') rmSync(work, {recursive: true});
    rmSync(join(config, 'cotal'), {recursive: true, force: true});
    rmSync(cotalHome, {recursive: true, force: true});
    if (startupClosure || bootClaude) for (const path of claudeConfig) rmSync(path, {recursive: true, force: true});
    console.log(cell, 'REMOVED', cotalHome, join(config, 'cotal'));
  } finally {
    if (ownsEnvironment) await ctl('unset-environment', ...keys);
    if (ownsEnvironment) await ctl('daemon-reload');
    await registry.close();
  }
  if (errors.length) throw new AggregateError(errors, 'native fixture cleanup failed');
  console.log(cell, 'CLEAN');
}
