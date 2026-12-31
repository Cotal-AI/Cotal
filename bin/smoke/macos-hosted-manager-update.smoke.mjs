import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { partsToText } from '@cotal-ai/core';
import { darwinLaunchdJob, processStartTime } from '@cotal-ai/seat';
import { prepareUpdateParticipant } from '../../implementations/auth/smoke/update-participant.fixture.ts';
import { configureCandidateRegistry } from '../../scripts/automatic-update-platform-baseline.mjs';
import { redactDiagnostic } from '../../scripts/hosted-consent-diagnostics.mjs';

const [packages, output, mode = 'baseline', offlineOperation] = process.argv.slice(2);
assert(packages && output);
assert.equal(process.platform, 'darwin');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert(['baseline', 'retained', 'move', 'move-equal', 'move-late', 'move-restore', 'move-killed', '0.192.0', '0.193.1'].includes(mode));
// Repair from a second installation moves the occupied service to that copy.
const moves = mode.startsWith('move');
const retains = mode === 'retained' || moves;
assert(!offlineOperation || mode === 'retained' && ['stop', 'remove', 'sign-out'].includes(offlineOperation));
const published = /^\d/.test(mode);
const home = homedir();
const cotalHome = join(home, '.cotal');
assert(!existsSync(cotalHome), 'requires a clean disposable runner account');
const A = published ? mode : '0.151.2';
const B = published ? '0.193.2' : '0.151.3';
const root = mkdtempSync(join(realpathSync(process.env.RUNNER_TEMP), 'hosted-update-'));
const prefix = join(root, 'prefix');
const pkg = join(prefix, 'lib/node_modules/cotal-ai');
const entry = join(pkg, 'dist/cotal.js');
const project = join(root, 'project');
const fixture = join(root, 'fixture');
for (const path of [cotalHome, prefix, project, fixture]) mkdirSync(path, { mode: 0o700 });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_')));
Object.assign(env, { HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: join(home, '.config'), npm_config_prefix: prefix,
  npm_config_cache: join(root, 'cache'), PATH: `${join(prefix, 'bin')}:${env.PATH}` });
delete env.DO_NOT_TRACK;

const report = { calls: [], source: A, target: B, mode, ...(offlineOperation ? { offlineOperation } : {}), testedHead: process.env.GITHUB_SHA };
const exec = promisify(execFile);
async function run(file, args) {
  const startedAt = Date.now();
  const shown = args[0] === entry || args[0] === second ? args.slice(1) : args;
  console.log('RUN', file, JSON.stringify(shown));
  const result = await exec(file, args, { cwd: project, env, timeout: 420_000, maxBuffer: 8 * 1024 ** 2 })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
  const row = { args, ...result, stdout: redactDiagnostic(result.stdout ?? ''), stderr: redactDiagnostic(result.stderr ?? ''), elapsedMs: Date.now() - startedAt };
  report.calls.push(row);
  console.log('END', JSON.stringify(shown), row.code, `${row.elapsedMs}ms`);
  return row;
}
const second = join(root, 'second/lib/node_modules/cotal-ai/dist/cotal.js');
let active = entry;
const cli = (...args) => run(process.execPath, [active, ...args]);
function ok(row) {
  assert.equal(row.code, 0, JSON.stringify(row));
  return row.stdout;
}
const result = row => JSON.parse(ok(row)).result;
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const status = async () => result(await cli('daemon', 'status', '--json'));
function identity(pid) {
  const start = processStartTime(pid);
  assert(start, `PID ${pid} has no kernel start time`);
  return { pid, start };
}
async function until(get, test, ms = 90_000) {
  const deadline = Date.now() + ms;
  let value;
  do {
    value = await get();
    if (test(value)) return value;
    await delay(500);
  } while (Date.now() < deadline);
  assert.fail(`Timed out: ${JSON.stringify(value)}`);
}

async function qualifyLaunchd(use) {
  const label = `ai.cotal.test.manager.${randomBytes(16).toString('hex')}`;
  const domain = `gui/${process.getuid()}`;
  const source = join(root, `${label}.plist`);
  const ready = join(root, `${label}.json`);
  const script = join(root, `${label}.mjs`);
  const str = text => `<string>${text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</string>`;
  const argv = [process.execPath, script, project, ready];
  writeFileSync(script, `import {writeFileSync} from 'node:fs';
const [cwd, ready]=process.argv.slice(2);process.chdir(cwd);
writeFileSync(ready,JSON.stringify({argv:process.argv,pid:process.pid,cwd:process.cwd(),parent:process.ppid}));
setInterval(()=>{},1000);`, { mode: 0o600 });
  writeFileSync(source, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key>${str(label)}
<key>Program</key>${str(argv[0])}<key>ProgramArguments</key><array>${argv.map(str).join('')}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><false/><key>Umask</key><integer>63</integer>
</dict></plist>`, { mode: 0o600 });
  assert.equal(darwinLaunchdJob(label).state, 'absent');
  try {
    ok(await run('/bin/launchctl', ['bootstrap', domain, source]));
    await until(() => existsSync(ready), Boolean, 10_000);
    const observed = json(ready);
    const dictionary = darwinLaunchdJob(label);
    const list = ok(await run('/bin/launchctl', ['list'])).split('\n').filter(line => line.endsWith(`\t${label}`));
    const nativeIdentity = identity(observed.pid);
    const probe = { label, dictionary, list, process: observed, birth: nativeIdentity.start };
    (report.launchdProbes ??= []).push(probe);
    console.log('LAUNCHD MANAGER DEFINITION PROBE', JSON.stringify(probe));
    assert.deepEqual(observed.argv, argv);
    assert.equal(observed.cwd, project);
    assert.equal(observed.parent, 1);
    await use?.(label, nativeIdentity);
    assert.equal(darwinLaunchdJob(label).job?.pid, nativeIdentity.pid);
    assert.equal(processStartTime(nativeIdentity.pid), nativeIdentity.start);
  } finally {
    const job = darwinLaunchdJob(label);
    if (job.state !== 'absent') {
      assert.equal(job.state, 'loaded');
      assert.equal(job.job.program, argv[0]);
      assert.deepEqual(job.job.programArguments, argv);
      ok(await run('/bin/launchctl', ['bootout', `${domain}/${label}`]));
      await until(() => darwinLaunchdJob(label), row => row.state === 'absent', 10_000);
    }
  }
  assert.equal(darwinLaunchdJob(label).state, 'absent');
  console.log('LAUNCHD PROBE ABSENCE CONFIRMED', label);
}

async function registry() {
  const builds = new Map(), packuments = new Map();
  for (const version of published ? [B] : [A, B]) {
    const rootPackage = join(packages, `hoisted-fix2-${version}`);
    const scope = join(packages, `scoped-${version}`);
    const rows = [[rootPackage, `cotal-ai-${version}.tgz`],
      ...readdirSync(scope).map(name => [join(scope, name), `cotal-ai-${name}-${version}.tgz`])];
    for (const [directory, filename] of rows) {
      const archive = join(packages, filename);
      const path = `/__fixture/${filename}`;
      const integrity = `sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}`;
      const entry = json(join(directory, 'package.json'));
      assert.equal(entry.version, version);
      builds.set(path, archive);
      if (!packuments.has(entry.name)) packuments.set(entry.name, []);
      packuments.get(entry.name).push({ entry, path, integrity });
    }
  }
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const archive = builds.get(pathname);
    if (archive) { createReadStream(archive).pipe(response); return; }
    const parts = decodeURIComponent(pathname).slice(1).split('/');
    const name = parts[0].startsWith('@') ? parts.splice(0, 2).join('/') : parts.shift();
    const local = packuments.get(name);
    if (!local) {
      try {
        assert.equal(request.method, 'GET');
        const upstream = new URL(pathname, 'https://registry.npmjs.org');
        assert.equal(upstream.origin, 'https://registry.npmjs.org');
        const result = await fetch(upstream, { signal: AbortSignal.timeout(30_000) });
        response.writeHead(result.status, { 'content-type': result.headers.get('content-type') ?? 'application/octet-stream' });
        response.end(Buffer.from(await result.arrayBuffer()));
      } catch (error) {
        if (!response.headersSent) response.writeHead(502);
        response.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    const versions = Object.fromEntries(local.map(({ entry, integrity, path }) => [entry.version, { ...entry, dist: { tarball: `${url}${path}`, integrity } }]));
    const selected = parts[0] === 'latest' ? versions[B] : versions[parts[0]];
    response.setHeader('content-type', 'application/json');
    if (parts.length && !selected) { response.writeHead(404).end('{}'); return; }
    response.end(JSON.stringify(parts.length ? selected : { name, 'dist-tags': { latest: B }, versions }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise(resolve => server.close(resolve)) };
}

function writeConnector() {
  const core = pathToFileURL(join(import.meta.dirname, '../node_modules/@cotal-ai/core/dist/index.js')).href;
  const seat = join(fixture, 'seat.mjs');
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'cotal-hosted-update-fixture', version: '1.0.0', type: 'module', main: 'index.js', peerDependencies: { '@cotal-ai/core': '*' } }));
  writeFileSync(join(fixture, 'index.js'), `import {registry} from '@cotal-ai/core';
registry.register({kind:'connector',name:'hosted-proof',requires:['node'],buildLaunch:o=>{
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) if (key.startsWith('COTAL_')) delete cleanEnv[key];
  return {command:process.execPath,args:[${JSON.stringify(seat)}],env:{...cleanEnv,COTAL_SPACE:o.space,COTAL_SERVERS:o.servers,
    COTAL_NAME:o.name,COTAL_OWNER:o.userAuth.owner,COTAL_ACTOR:o.userAuth.actor,COTAL_SENTINEL_CREDS:o.userAuth.sentinelCredsPath,
    COTAL_BEARER_CMD:JSON.stringify(o.userAuth.bearerCmd),COTAL_LIFECYCLE_UID:o.lifecycleUid}};
}});`);
  writeFileSync(seat, `import {CotalEndpoint, partsToText} from ${JSON.stringify(core)};
import {execFile} from 'node:child_process';
import {appendFileSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
const e=process.env, cmd=JSON.parse(e.COTAL_BEARER_CMD);
const bearer=()=>new Promise((resolve,reject)=>execFile(cmd[0],cmd.slice(1),(error,out)=>error?reject(error):resolve(out.trim())));
const endpoint=new CotalEndpoint({space:e.COTAL_SPACE,servers:e.COTAL_SERVERS,bearer,sentinelCreds:readFileSync(e.COTAL_SENTINEL_CREDS,'utf8'),
  card:{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,name:e.COTAL_NAME,kind:'agent'},lifecycleUid:e.COTAL_LIFECYCLE_UID,channels:[],consume:true});
endpoint.on('error',console.error);
const events=${JSON.stringify(join(root, 'seat-events.log'))};
appendFileSync(events,'start '+process.pid+'\\n');
endpoint.on('transport',state=>{if(!state.connected)appendFileSync(events,'disconnect '+process.pid+' '+Date.now()+'\\n');});
endpoint.on('message',(message,delivery)=>{
  const text=partsToText(message.parts);
  if(!text.startsWith('hosted-proof:')){delivery.ack();return;}
  void endpoint.unicast(message.from.id,process.pid+':'+text,{replyTo:message.id}).then(()=>delivery.ack());
});
await endpoint.start();
if(e.COTAL_NAME==='hosted_update_worker')writeFileSync(${JSON.stringify(join(root, 'seat-ready.json'))},JSON.stringify({pid:process.pid}),{mode:0o600});
const work=setInterval(()=>{
  if(existsSync(${JSON.stringify(join(root, 'task-completed'))})){
    clearInterval(work);
    void endpoint.stop().finally(()=>process.exit(0));
  }
},250);
for(const s of ['SIGINT','SIGTERM'])process.on(s,()=>endpoint.stop().finally(()=>process.exit(0)));`);
}

async function capture(space, instance, reader) {
  const service = await status();
  const manager = service.managers.find(row => row.space === space);
  assert.equal(manager.state, 'answering');
  assert.equal(manager.instanceId, instance);
  const seats = result(await cli('ps', '--on', instance, '--space', space, '--json')).items;
  assert.equal(seats.length, 1);
  assert.equal(seats[0].name, 'hosted_update_worker');
  assert.equal(seats[0].pid, json(join(root, 'seat-ready.json')).pid);
  const job = darwinLaunchdJob('ai.cotal.daemon');
  assert.equal(job.state, 'loaded');
  assert.equal(job.job.pid, service.pid);
  const lease = await reader.readOwnManagerLease(instance);
  assert(lease, 'Manager must hold its broker lease');
  assert.equal(lease.info.instanceId, instance);
  assert.equal(lease.info.pid, manager.pid);
  const launch = retains ? managerJob(space, manager.pid) : undefined;
  return { service: { ...identity(service.pid), version: service.version }, manager: { ...identity(manager.pid), instance, ...(launch ? { launch } : {}) },
    seat: { ...identity(seats[0].pid), id: seats[0].id, lifecycleUid: seats[0].lifecycleUid },
    lease: { holder: lease.info.holder, instance: lease.info.instanceId, revision: lease.revision, created: lease.created } };
}

function managerJob(space, pid) {
  const ticketPath = join(cotalHome, 'daemon', `space.${Buffer.from(space).toString('hex')}`, 'manager-unit.json');
  const ticket = json(ticketPath);
  const label = ticket.native.label;
  const job = darwinLaunchdJob(label);
  assert.equal(job.state, 'loaded');
  assert.equal(job.job.pid, pid);
  return { label, program: job.job.program, args: job.job.programArguments };
}

async function exchange(peer, seat, sequence) {
  const text = `hosted-proof:${sequence}`;
  const replies = new Map();
  const hear = (message, delivery) => {
    if (message.from.id === seat.id) replies.set(message.replyTo, partsToText(message.parts));
    delivery.ack();
  };
  peer.on('message', hear);
  const start = Date.now();
  try {
    const sent = await peer.unicast(seat.id, text);
    assert.equal(await until(() => replies.get(sent.id), Boolean, 5000), `${seat.pid}:${text}`);
    return { sequence, sentAt: start, answeredAt: Date.now() };
  } finally { peer.off('message', hear); }
}

async function observeUpdate(reader, peer, before, runUpdate) {
  const samples = [];
  (report.samples ??= []).push(samples);
  let finished = false;
  let update;
  let watchError;
  const watch = (async () => {
    let sequence = 0;
    do {
      const sample = await exchange(peer, before.seat, ++sequence);
      const lease = await reader.readOwnManagerLease(before.manager.instance);
      assert.equal(lease?.info.holder, before.lease.holder);
      assert.equal(lease?.info.instanceId, before.lease.instance);
      samples.push({ ...sample, leaseRevision: lease.revision, serviceAlive: processStartTime(before.service.pid) === before.service.start });
      await delay(500);
    } while (!finished);
  })().catch(error => { watchError = error; });
  try {
    await Promise.race([until(() => samples.length, n => n > 0, 10_000), watch]);
    if (watchError) throw watchError;
    update = await runUpdate();
  } finally { finished = true; await watch; }
  if (watchError) throw watchError;
  samples.push(await exchange(peer, before.seat, 'after'));
  assert(samples.length >= 2, 'requires observations throughout the update window');
  const events = readFileSync(join(root, 'seat-events.log'), 'utf8').trimEnd().split('\n');
  (report.seatTransport ??= []).push(events);
  const starts = events.filter(line => line.startsWith('start '));
  assert.equal(starts[0], `start ${before.seat.pid}`);
  // The agent that proves the hold ran out is the only other one.
  assert.equal(starts.length, mode === 'move-late' ? 2 : 1);
  if (retains) {
    const cut = samples.findIndex(row => row.serviceAlive === false);
    assert(cut > 0, 'must sample the native service transition');
    const first = samples[cut - 1].sentAt;
    const last = samples.at(-1).answeredAt;
    assert(!events.some(line => line.startsWith('disconnect ') && Number(line.split(' ')[2]) >= first && Number(line.split(' ')[2]) <= last),
      'seat transport disconnected during service replacement');
  }
  return update;
}

async function waitForReplacement(before, space, version) {
  return until(async () => {
    const row = await cli('daemon', 'status', '--space', space, '--json');
    return row.code === 0 ? JSON.parse(row.stdout).result : undefined;
  }, row => row?.version === version && row.pid !== before.pid && row.managers?.some(manager => manager.space === space && manager.state === 'answering'), 180_000);
}

function assertContinued(before, after) {
  assert.deepEqual(after.manager, before.manager);
  assert.deepEqual(after.seat, before.seat);
  assert.equal(after.lease.holder, before.lease.holder);
  assert.equal(after.lease.instance, before.lease.instance);
}

async function offlineStop(mode, snapshot, idp) {
  const label = 'ai.cotal.daemon';
  const target = `gui/${process.getuid()}/${label}`;
  const daemon = darwinLaunchdJob(label);
  assert.equal(daemon.job?.pid, snapshot.service.pid);
  assert.equal(processStartTime(snapshot.service.pid), snapshot.service.start);
  ok(await run('/bin/launchctl', ['bootout', target]));
  await until(() => darwinLaunchdJob(label), row => row.state === 'absent');
  await until(() => processStartTime(snapshot.service.pid), birth => birth !== snapshot.service.start);
  assert.equal(processStartTime(snapshot.manager.pid), snapshot.manager.start);
  assert.equal(processStartTime(snapshot.seat.pid), snapshot.seat.start);

  if (mode === 'stop') {
    const preview = await cli('daemon', 'stop', '--json');
    assert.notEqual(preview.code, 0);
    assert.match(preview.stdout + preview.stderr, /hosted_update_worker/);
    ok(await cli('daemon', 'stop', '--yes', '--json'));
  } else if (mode === 'remove') {
    ok(await cli('daemon', 'uninstall', '--yes', '--json'));
  } else {
    const preview = await cli('logout', '--idp', idp, '--json');
    assert.notEqual(preview.code, 0);
    assert.match(preview.stdout + preview.stderr, /AGENTS_RUNNING|hosted_update_worker/);
    ok(await cli('logout', '--idp', idp, '--local', '--stop-agents', '--json'));
  }
  await until(() => processStartTime(snapshot.manager.pid), birth => birth !== snapshot.manager.start);
  await until(() => processStartTime(snapshot.seat.pid), birth => birth !== snapshot.seat.start);
  assert.equal(darwinLaunchdJob(snapshot.manager.launch.label).state, 'absent');
  assert.equal(darwinLaunchdJob(label).state, 'absent');
  console.log('OFFLINE MANAGER RETIRED', JSON.stringify({ mode, manager: snapshot.manager, seat: snapshot.seat }));
}

async function rejectStalePid(space, snapshot, other) {
  const file = join(cotalHome, 'daemon', `space.${Buffer.from(space).toString('hex')}`, 'manager-unit.json.pid');
  const original = readFileSync(file, 'utf8');
  const record = JSON.parse(original);
  assert.equal(record.pid, snapshot.manager.pid);
  assert.equal(record.birth, snapshot.manager.start);
  assert.notEqual(other.start, record.birth);
  // Model the stale record left by PID reuse: the number names a live unrelated process now.
  writeFileSync(file, JSON.stringify({ ...record, pid: other.pid }));
  try {
    assert.equal(processStartTime(snapshot.service.pid), snapshot.service.start);
    process.kill(snapshot.service.pid, 'SIGKILL');
    const restarted = await until(async () => {
      const row = await cli('daemon', 'status', '--json');
      return row.code === 0 ? JSON.parse(row.stdout).result : undefined;
    }, row => row?.version === snapshot.service.version && row.pid !== snapshot.service.pid &&
      row.agents?.some(observation => observation.space === space && observation.state === 'unreadable'));
    assert(!restarted.managers.some(row => row.pid === other.pid || row.space === space && row.state === 'answering'));
    assert.equal(processStartTime(other.pid), other.start);
    assert.equal(processStartTime(snapshot.manager.pid), snapshot.manager.start);
    console.log('STALE PID REFUSED', JSON.stringify({ unrelated: other, recordedBirth: record.birth, daemon: identity(restarted.pid) }));
  } finally { writeFileSync(file, original); }
  return waitForReplacement(snapshot.service, space, snapshot.service.version);
}

/** Only the second copy is changed: its service can't start, its Repair dies once the old job is unloaded, or its Repair stops for a while after its hold. */
function breakSecond() {
  const source = readFileSync(second, 'utf8');
  const at = source.indexOf('\n') + 1;
  const restore = "if (process.argv.includes('serve') && process.ppid === 1) process.exit(71);";
  const killed = `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
if (process.env.TEST_KILL_BEFORE_LOAD === '1') {
  const real = childProcess.spawnSync;
  childProcess.spawnSync = (file, args, ...rest) => { if (args?.[0] === 'bootstrap') process.kill(process.pid, 'SIGKILL'); return real(file, args, ...rest); };
  syncBuiltinESMExports();
}`;
  const paused = `import heldFiles from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
if (process.env.TEST_PAUSE_AFTER_HOLD) {
  const gate = process.env.TEST_PAUSE_AFTER_HOLD, real = heldFiles.renameSync, idle = new Int32Array(new SharedArrayBuffer(4));
  let first = true;
  heldFiles.renameSync = (from, to) => {
    real(from, to);
    if (!first || !String(to).endsWith('service-source-edit.json')) return;
    first = false;
    heldFiles.writeFileSync(gate, '');
    while (heldFiles.existsSync(gate)) Atomics.wait(idle, 0, 0, 100);
  };
  syncBuiltinESMExports();
}`;
  writeFileSync(second, source.slice(0, at) + { 'move-restore': restore, 'move-killed': killed, 'move-late': paused }[mode] + '\n' + source.slice(at));
}

/** Repair stops after its hold and before it publishes: first past the hold's 120 seconds, then for a moment. Returns the second Repair. */
async function moveLate({ apply, review, plan, plist, oldPlist, record }) {
  const gate = env.TEST_PAUSE_AFTER_HOLD = join(root, 'repair-held');
  const paused = async (reviewed, meanwhile) => {
    const repair = apply(reviewed);
    await until(() => existsSync(gate), Boolean);
    await meanwhile(Date.now());
    rmSync(gate);
    return repair;
  };
  const spawn = () => cli('spawn', '--agent', 'hosted-proof', '--on', instance, '--name', 'hosted_late_worker', '--detach', '--no-events', '--space', space, '--json');
  let held, refusedAtMs, admittedAtMs;
  const late = await paused(plan, async heldAt => {
    held = await spawn();
    await delay(Math.max(0, heldAt + 105_000 - Date.now()));
    admittedAtMs = await until(async () => {
      const row = await spawn(), at = Date.now() - heldAt;
      if (row.code === 0) return at;
      refusedAtMs = at;
      return 0;
    }, Boolean, 120_000);
  });
  const { pid, start } = report.before.service;
  report.late = { held: held.code, heldAnswer: held.stdout + held.stderr, refusedAtMs, admittedAtMs, repair: late, service: { pid, start, now: processStartTime(pid) } };
  console.log('LATE REPAIR', JSON.stringify(report.late));
  assert.notEqual(held.code, 0, 'the held Manager takes no new agent');
  assert(admittedAtMs > 100_000, 'the Manager takes a new agent only once the hold has run out');
  assert.equal(processStartTime(pid), start, 'a Repair whose hold ran out must not stop the service');
  assert.notEqual(late.code, 0);
  assert.match(late.stdout + late.stderr, /PLAN_CHANGED/);
  assert.equal(readFileSync(plist, 'utf8'), oldPlist);
  assert(!existsSync(record), 'the refused move leaves no record');
  ok(await cli('stop', 'hosted_late_worker', '--space', space, '--on', instance, '--json'));
  return paused(await review(), () => delay(5000));
}

async function moveService() {
  const service = 'ai.cotal.daemon', record = join(cotalHome, 'daemon/service-source-edit.json');
  const plist = join(home, 'Library/LaunchAgents', `${service}.plist`), receipt = join(cotalHome, 'daemon/service-unit.json');
  const oldPlist = readFileSync(plist, 'utf8');
  ok(await run('npm', ['install', '-g', '--prefix', join(root, 'second'), '--ignore-scripts', '--no-audit', '--no-fund', join(packages, `cotal-ai-${mode === 'move-equal' ? A : B}.tgz`)]));
  if (!['move', 'move-equal'].includes(mode)) breakSecond();
  active = second;
  const review = async () => { const plan = result(await cli('daemon', 'repair', '--json')); console.log('REPAIR PLAN', JSON.stringify(plan)); return plan; };
  const apply = plan => cli('daemon', 'repair', '--apply', plan.digest, '--yes', '--json');
  const plan = await review();
  const step = plan.steps.find(row => row.step === 'service-owner');
  assert.equal(step.consent, 'takeover');
  assert.equal(step.keepsAgents, true, 'Repair must offer to keep the running agent');
  assert.equal(step.change, 'Use this app for the background service. Running agents keep running.');
  report.move = await observeUpdate(reader, peer, report.before, async () => {
    if (mode === 'move-killed') {
      env.TEST_KILL_BEFORE_LOAD = '1';
      const cut = await apply(plan);
      delete env.TEST_KILL_BEFORE_LOAD;
      assert.notEqual(cut.code, 0);
      assert.equal(darwinLaunchdJob(service).state, 'absent', 'Repair died before it loaded the new job');
      assert.equal(JSON.parse(readFileSync(record, 'utf8')).retainedMove.phase, 'committed');
      assert.equal(processStartTime(report.before.manager.pid), report.before.manager.start);
      assert.equal(processStartTime(report.before.seat.pid), report.before.seat.start);
      const recovery = await review();
      assert.equal(recovery.steps[0].resumesMove, true);
      return apply(recovery);
    }
    if (mode === 'move-late') return moveLate({ apply, review, plan, plist, oldPlist, record });
    return apply(plan);
  });
  console.log('REPAIR', JSON.stringify(report.move));
  const restored = mode === 'move-restore';
  if (restored) assert.match(report.move.stdout + report.move.stderr, /RETAINED_MOVE_RESTORED/);
  else ok(report.move);
  if (restored) active = entry;
  report.after = await capture(space, instance, reader);
  console.log('OCCUPIED AFTER', JSON.stringify(report.after));
  assertContinued(report.before, report.after);
  assert.notEqual(report.after.service.start, report.before.service.start);
  assert.equal(report.after.service.version, restored || mode === 'move-equal' ? A : B);
  const loaded = darwinLaunchdJob(service).job.programArguments;
  assert.equal(loaded.some(arg => arg.startsWith(join(root, 'second'))), !restored, 'launchd runs the intended copy');
  const newPlist = readFileSync(plist, 'utf8');
  assert.equal(newPlist === oldPlist, restored);
  assert.equal(json(receipt).unitSha256, createHash('sha256').update(newPlist).digest('hex'));
  assert(!existsSync(record), 'the move record is settled');
  // The kept Manager takes new agents again.
  const added = result(await cli('spawn', '--agent', 'hosted-proof', '--on', instance, '--name', 'hosted_second_worker', '--detach', '--no-events', '--space', space, '--json'));
  console.log('NEW AGENT', JSON.stringify(added));
  assert.equal(result(await cli('ps', '--on', instance, '--space', space, '--json')).items.length, 2);
  ok(await cli('stop', 'hosted_second_worker', '--space', space, '--on', instance, '--json'));
}

const npm = await registry();
const restoreRegistry = configureCandidateRegistry(home, npm.url);
env.npm_config_registry = npm.url;
let closeParticipant, reader, peer, watchLease, closeLeaseWatch, space, instance, ownsInstall;
try {
  assert.equal(darwinLaunchdJob('ai.cotal.daemon').state, 'absent');
  await qualifyLaunchd();
  const source = published ? `cotal-ai@${A}` : join(packages, `cotal-ai-${A}.tgz`);
  ok(await run('npm', ['install', '-g', '--ignore-scripts', '--no-audit', '--no-fund', source,
    ...(published ? ['--registry=https://registry.npmjs.org/'] : [])]));
  assert.equal(result(await cli('telemetry', 'off', '--json')).source, 'file');
  ok(await cli('ext', 'seed'));
  closeParticipant = await prepareUpdateParticipant({ env, project, cotalHome, report, observeHostedManager: (leaseReader, messagingPeer, watch) => {
    reader = leaseReader;
    peer = messagingPeer;
    watchLease = watch;
  } });
  space = report.participant.space;
  writeConnector();
  ok(await cli('ext', 'add', fixture));
  writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: true }), { mode: 0o600 });
  const plan = result(await cli('daemon', 'install', '--dry-run', '--json'));
  assert.equal(plan.state, 'would-install');
  assert.equal(plan.unit, 'ai.cotal.daemon');
  ownsInstall = true;
  const setup = result(await cli('daemon', 'setup', '--space', space, '--json'));
  assert.equal(setup.manager.state, 'answering');
  instance = setup.manager.instanceId;
  ok(await cli('spawn', '--agent', 'hosted-proof', '--on', instance, '--name', 'hosted_update_worker', '--detach', '--no-events', '--space', space));
  await until(() => existsSync(join(root, 'seat-ready.json')), Boolean);
  report.before = await capture(space, instance, reader);
  const leaseEvents = report.leaseEvents = [];
  closeLeaseWatch = await watchLease(instance, row => leaseEvents.push({ ...row, observedAt: Date.now() }));
  await until(() => leaseEvents.at(-1), row => row?.lease?.holder === report.before.lease.holder, 10_000);
  console.log('OCCUPIED BEFORE', JSON.stringify(report.before));

  const attempt = join(cotalHome, 'update-attempt.json');
  const startScheduler = async () => {
    writeFileSync(attempt, JSON.stringify({ version: B, next: Date.now() + 3_600_000, result: 'fixture held', failures: 0 }), { mode: 0o600 });
    writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: true, notify: true }), { mode: 0o600 });
    await until(status, row => row.update?.automatic === true && !/verifying native service ownership/.test(row.update.lastResult));
    const now = Date.now();
    writeFileSync(join(cotalHome, 'update-check.json'), JSON.stringify({ v: 1, latest: B, checkedAt: now, attemptedAt: now, firstSeenAt: now - 3_601_000 }), { mode: 0o600 });
    writeFileSync(attempt, JSON.stringify({ version: B, next: 0, result: 'fixture due', failures: 0 }), { mode: 0o600 });
    report.scheduler = await until(() => json(attempt), row => row.result !== 'fixture due');
    console.log('OCCUPIED SCHEDULER', JSON.stringify(report.scheduler));
  };
  if (moves) {
    await moveService();
    assert(leaseEvents.every(row => row.operation === 'PUT' && row.lease.holder === report.before.lease.holder));
    await closeLeaseWatch();
    closeLeaseWatch = undefined;
    report.verdict = `${mode}: Repair kept the Manager, its seat and the mesh lease`;
    console.log('GREEN', report.verdict);
  } else if (mode === 'retained') {
    await observeUpdate(reader, peer, report.before, async () => {
      await startScheduler();
      assert.equal(report.scheduler.result, `updating to ${B}`);
      return waitForReplacement(report.before.service, space, B);
    });
    report.after = await capture(space, instance, reader);
    console.log('OCCUPIED AFTER', JSON.stringify(report.after));
    assert.notEqual(report.after.service.start, report.before.service.start);
    assertContinued(report.before, report.after);
    await observeUpdate(reader, peer, report.after, async () => {
      assert.equal(processStartTime(report.after.service.pid), report.after.service.start);
      process.kill(report.after.service.pid, 'SIGKILL');
      return waitForReplacement(report.after.service, space, B);
    });
    report.recovered = await capture(space, instance, reader);
    console.log('KEEPALIVE ADOPTED', JSON.stringify(report.recovered));
    assert.notEqual(report.recovered.service.start, report.after.service.start);
    assertContinued(report.after, report.recovered);
    await until(() => leaseEvents.at(-1), row => row?.revision > report.before.lease.revision, 45_000);
    assert(leaseEvents.every(row => row.operation === 'PUT' && row.lease.holder === report.before.lease.holder));
    await closeLeaseWatch();
    closeLeaseWatch = undefined;
    if (offlineOperation) {
      await qualifyLaunchd(async (_label, other) => {
        await rejectStalePid(space, report.recovered, other);
        const adopted = await capture(space, instance, reader);
        assertContinued(report.recovered, adopted);
        await offlineStop(offlineOperation, adopted, report.participant.idp);
      });
      instance = undefined;
    }
    report.verdict = 'occupied automatic update and KeepAlive restart preserved Manager, seat and mesh lease';
    console.log('GREEN', report.verdict);
  } else {
    await observeUpdate(reader, peer, report.before, startScheduler);
    assert.match(report.scheduler.result, /waiting for idle Managers: running agents remain/);
    writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: true }), { mode: 0o600 });

    report.update = await observeUpdate(reader, peer, report.before, () => cli('update', '--self'));
    console.log('OCCUPIED MANUAL UPDATE', JSON.stringify(report.update));
    assert.match(report.update.stdout + report.update.stderr, /activation deferred|SEATS_ACTIVE|running agents|waiting for \d+ seat/i);
    report.after = await capture(space, instance, reader);
    console.log('OCCUPIED AFTER', JSON.stringify(report.after));
    assert.deepEqual(report.after.service, report.before.service);
    assertContinued(report.before, report.after);
    assert(leaseEvents.every(row => row.operation === 'PUT' && row.lease.holder === report.before.lease.holder));
    await closeLeaseWatch();
    closeLeaseWatch = undefined;
    report.verdict = 'occupied update deferred; same LaunchAgent service, Manager, seat and Manager lease holder';
    console.log('RED', report.verdict);
    if (published) {
      assert.equal(ok(await cli('--version')).split(/\r?\n/, 1)[0], `cotal-ai ${B}`, 'update must publish B before work is allowed to finish');
      writeFileSync(join(root, 'task-completed'), 'fixture task completed');
      await until(() => processStartTime(report.before.seat.pid), value => value !== report.before.seat.start);
      const activated = await waitForReplacement(report.before.service, space, B);
      report.afterNaturalDrain = { ...identity(activated.pid), version: activated.version };
      console.log('LEGACY ACTIVATED AFTER TASK COMPLETED', JSON.stringify(report.afterNaturalDrain));
      instance = undefined;
    }
  }
} catch (error) {
  report.failure = redactDiagnostic(String(error));
  console.error(error);
  throw error;
} finally {
  try {
    if (instance) await cli('stop', 'hosted_update_worker', '--space', space, '--on', instance, '--json');
    if (ownsInstall && existsSync(join(cotalHome, 'daemon', 'service-unit.json'))) ok(await cli('daemon', 'uninstall', '--yes', '--json'));
  } finally {
    if (existsSync(join(cotalHome, 'daemon', 'daemon.log'))) {
      writeFileSync(join(output, 'daemon.log'), redactDiagnostic(readFileSync(join(cotalHome, 'daemon', 'daemon.log'), 'utf8')));
    }
    if (space) {
      const state = join(cotalHome, 'daemon', `space.${Buffer.from(space).toString('hex')}`);
      for (const [file, name] of [[join(state, 'manager-launchd.log'), 'manager-launchd.log'], [join(state, 'manager/manager.log'), 'manager.log']]) {
        if (existsSync(file)) writeFileSync(join(output, name), redactDiagnostic(readFileSync(file, 'utf8').slice(-16384)));
      }
    }
    writeFileSync(join(output, 'result.json'), JSON.stringify(report, null, 2));
    try { await closeLeaseWatch?.(); }
    finally {
      try { await closeParticipant?.(); }
      finally { restoreRegistry(); await npm.close(); }
    }
  }
}
