import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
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
assert(['baseline', 'retained', '0.192.0', '0.193.1', '0.195.0', 'slow-sign-in'].includes(mode));
assert(!offlineOperation || mode === 'retained' && ['stop', 'remove', 'sign-out'].includes(offlineOperation));
const slowSignIn = mode === 'slow-sign-in';
const signInDelaySeconds = Number(process.env.SIGN_IN_DELAY_SECONDS || 0);
assert(Number.isInteger(signInDelaySeconds) && signInDelaySeconds >= 0 && signInDelaySeconds <= 600, 'SIGN_IN_DELAY_SECONDS must be whole seconds from 0 to 600');
const recovering = process.env.RECOVER_AFTER_SETUP === 'true' || process.env.RECOVER_AFTER_SETUP === 'held';
const heldOutage = process.env.RECOVER_AFTER_SETUP === 'held';
const expiring = process.env.RECOVER_AFTER_SETUP === 'expired';
const tokenCredential = { expired: expiring, reads: 0 };
const signInDelay = { seconds: signInDelaySeconds };
const versionUnderTest = process.env.VERSION_UNDER_TEST;
const fromTree = slowSignIn && versionUnderTest === 'tree';
assert(!slowSignIn || fromTree || /^\d+\.\d+\.\d+$/.test(versionUnderTest ?? ''), 'slow-sign-in needs VERSION_UNDER_TEST: a published x.y.z, or tree for the checked-out build');
const underTest = fromTree ? '0.197.2' : versionUnderTest;
const published = /^\d/.test(mode);
const retained = mode === 'retained' || mode === '0.195.0';
const home = homedir();
const cotalHome = join(home, '.cotal');
assert(!existsSync(cotalHome), 'requires a clean disposable runner account');
const A = slowSignIn ? underTest : published ? mode : '0.151.2';
const B = slowSignIn ? underTest : mode === '0.195.0' ? '0.196.1' : published ? '0.193.2' : '0.151.3';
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
  const shown = args[0] === entry ? args.slice(1) : args;
  console.log('RUN', file, JSON.stringify(shown));
  const result = await exec(file, args, { cwd: project, env, timeout: 420_000, maxBuffer: 8 * 1024 ** 2 })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
  const row = { args, ...result, stdout: redactDiagnostic(result.stdout ?? ''), stderr: redactDiagnostic(result.stderr ?? ''), elapsedMs: Date.now() - startedAt };
  report.calls.push(row);
  console.log('END', JSON.stringify(shown), row.code, `${row.elapsedMs}ms`);
  return row;
}
const cli = (...args) => run(process.execPath, [entry, ...args]);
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
  for (const version of published || slowSignIn ? [B] : [A, B]) {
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
  writeFileSync(join(fixture, 'index.js'), `import {registry} from '@cotal-ai/core';${mode === '0.195.0' ? `
import {readFileSync} from 'node:fs';
const coreVersion=JSON.parse(readFileSync(new URL('../package.json',import.meta.resolve('@cotal-ai/core')),'utf8')).version;` : ''}
registry.register({kind:'connector',name:'hosted-proof',requires:['node'],buildLaunch:o=>{
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) if (key.startsWith('COTAL_')) delete cleanEnv[key];
  return {command:process.execPath,args:[${JSON.stringify(seat)}],env:{...cleanEnv,COTAL_SPACE:o.space,COTAL_SERVERS:o.servers,
    COTAL_NAME:o.name,COTAL_OWNER:o.userAuth.owner,COTAL_ACTOR:o.userAuth.actor,COTAL_SENTINEL_CREDS:o.userAuth.sentinelCredsPath,
    COTAL_BEARER_CMD:JSON.stringify(o.userAuth.bearerCmd),COTAL_LIFECYCLE_UID:o.lifecycleUid${mode === '0.195.0' ? ',COTAL_PROOF_CORE_VERSION:coreVersion' : ''}}};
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
writeFileSync(${mode === '0.195.0' ? `${JSON.stringify(root)}+'/'+(e.COTAL_NAME==='hosted_update_worker'?'seat-ready.json':'new-seat-ready.json')` : JSON.stringify(join(root, 'seat-ready.json'))},JSON.stringify({pid:process.pid${mode === '0.195.0' ? ',coreVersion:e.COTAL_PROOF_CORE_VERSION' : ''}}),{mode:0o600});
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
  const launch = retained ? managerJob(space, manager.pid) : undefined;
  return { service: { ...identity(service.pid), version: service.version }, manager: { ...identity(manager.pid), instance, ...(launch ? { launch } : {}), ...(mode === '0.195.0' ? { version: manager.managerVersion } : {}) },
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
  assert.deepEqual(events.filter(line => line.startsWith('start ')), [`start ${before.seat.pid}`]);
  if (retained) {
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

async function proveCandidateSeat(space, instance, before) {
  const original = json(join(root, 'seat-ready.json'));
  assert.equal(original.coreVersion, A);
  const spawned = await cli('spawn', '--agent', 'hosted-proof', '--on', instance, '--name', 'hosted_update_new', '--detach', '--no-events', '--space', space);
  ok(spawned);
  await until(() => existsSync(join(root, 'new-seat-ready.json')), Boolean);
  const fresh = json(join(root, 'new-seat-ready.json'));
  const seats = result(await cli('ps', '--on', instance, '--space', space, '--json')).items;
  const seat = seats.find(row => row.name === 'hosted_update_new');
  assert.equal(seat?.pid, fresh.pid);
  assert.notEqual(seat.id, before.seat.id);
  await exchange(peer, seat, 'candidate-seat');
  await exchange(peer, before.seat, 'original-seat-after-new');
  const manager = (await status()).managers.find(row => row.space === space);
  report.newSeat = { ...identity(fresh.pid), id: seat.id, coreVersion: fresh.coreVersion, managerVersion: manager.managerVersion, managerPid: manager.pid };
  console.log('NEW SEAT VERSION', JSON.stringify(report.newSeat));
  assert.equal(fresh.coreVersion, B, `new seat launched with core ${fresh.coreVersion}; candidate is ${B}`);
  console.log('PASS new seat runs the candidate version');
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

const SERVICE_LABEL = 'ai.cotal.daemon';
const OBSERVE_AFTER_READY_MS = 45_000;
const AFTER_SETUP_OBSERVE_MS = 240_000;
const TERMINAL_OBSERVE_MS = 90_000;
const HELD_OUTAGE_MS = 150_000;
// Setup reports every 10 s while it waits. The rest is the cell's own timing: stderr arrives in chunks and a line is stamped when this process reads it.
const LONGEST_SILENCE_MS = 12_000;

function serviceKey() {
  const job = darwinLaunchdJob(SERVICE_LABEL);
  const pid = job.state === 'loaded' ? job.job.pid : undefined;
  const start = pid ? processStartTime(pid) : undefined;
  return start ? `${pid}@${start}` : undefined;
}

async function launchdRuns() {
  const printed = await exec('/bin/launchctl', ['print', `gui/${process.getuid()}/${SERVICE_LABEL}`]).then(({ stdout }) => stdout, () => '');
  const match = /^\s*runs = (\d+)\s*$/m.exec(printed);
  return match ? Number(match[1]) : undefined;
}

function startSetup(space, lines) {
  const startedAt = Date.now();
  const args = [entry, 'daemon', 'setup', '--space', space, '--json'];
  console.log('RUN', process.execPath, JSON.stringify(args.slice(1)));
  const child = spawn(process.execPath, args, { cwd: project, env, timeout: 420_000 });
  let stdout = '', partial = '';
  const keep = text => {
    lines.push({ atMs: Date.now() - startedAt, text: redactDiagnostic(text) });
    console.log('SETUP LINE', `+${Date.now() - startedAt}ms`, redactDiagnostic(text));
  };
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => {
    const rows = (partial + chunk).split('\n');
    partial = rows.pop();
    rows.filter(Boolean).forEach(keep);
  });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => { if (partial) keep(partial); resolve({ code, stdout }); });
  });
  return { startedAt, exited };
}

async function observeAfterSetup(record, space, setupEndedAt, windowMs = AFTER_SETUP_OBSERVE_MS) {
  const timeline = record.afterSetup = { windowMs, samples: [] };
  for (const end = Date.now() + windowMs; Date.now() < end; await delay(10_000)) {
    const row = await cli('daemon', 'status', '--json');
    const service = row.code === 0 ? JSON.parse(row.stdout).result : undefined;
    const manager = service?.managers?.find(item => item.space === space);
    const sample = { afterSetupMs: Date.now() - setupEndedAt, statusCode: row.code, service: serviceKey() ?? null, managerState: manager?.state ?? null, reason: manager?.reason ?? null, next: manager?.next ?? null, restarts: manager?.restarts ?? null, startupFailure: manager?.startupFailure ?? null, startupCause: manager?.startupCause ?? null, connection: manager?.connection ?? null };
    timeline.samples.push(sample);
    if (sample.managerState === 'answering') { timeline.answeredByItselfAfterMs = sample.afterSetupMs; break; }
  }
  console.log('SLOW SIGN-IN AFTER SETUP', JSON.stringify({ answeredByItselfAfterMs: timeline.answeredByItselfAfterMs ?? null, samples: timeline.samples.length, services: [...new Set(timeline.samples.map(row => row.service))] }));
}

function judgeSlowSignIn(record, ready, final, space) {
  const manager = final?.managers.find(row => row.space === space);
  const keys = record.identities.map(row => row.key);
  const restarted = record.launchdRuns !== undefined && record.launchdRuns !== 1;
  const half = signInDelaySeconds * 500;
  const seen = record.lines.filter(row => record.timeToReadyMs - row.atMs >= half);
  const marks = [0, ...record.lines.map(row => row.atMs), record.timeToReadyMs];
  const silences = marks.slice(1).map((mark, index) => ({ fromMs: marks[index], toMs: mark, silentMs: mark - marks[index] }));
  record.longestSilence = silences.reduce((longest, row) => row.silentMs > longest.silentMs ? row : longest);
  record.progress = { seen: seen.length > 0, line: seen.at(-1)?.text, atMs: seen.at(-1)?.atMs, lineCount: record.lines.length };
  return {
    noRestart: { pass: keys.length === 1 && !restarted && String(final?.pid) === keys[0].split('@')[0], startCount: keys.length, launchdRuns: record.launchdRuns ?? 'unparsed', identities: keys },
    ready: { pass: ready?.state === 'answering' && manager?.state === 'answering' && manager.instanceId === ready.instanceId && final.version === underTest && record.timeToReadyMs >= signInDelaySeconds * 1000,
      setupCode: record.setupExit.code, timeToReadyMs: record.timeToReadyMs, managerState: manager?.state, version: final?.version },
    progressLine: { pass: record.progress.seen, ...record.progress },
    silence: { pass: record.longestSilence.silentMs <= LONGEST_SILENCE_MS, limitMs: LONGEST_SILENCE_MS, ...record.longestSilence },
  };
}

async function finishExpired(record, exit, setupEndedAt, space) {
  const readsAtEnd = tokenCredential.reads;
  await observeAfterSetup(record, space, setupEndedAt, TERMINAL_OBSERVE_MS);
  const intentFile = join(cotalHome, 'daemon', `space.${Buffer.from(space).toString('hex')}`, 'manager-host.json');
  const states = [...new Set(record.afterSetup.samples.map(row => row.managerState))];
  let doc;
  try { doc = JSON.parse(exit.stdout); } catch { doc = undefined; }
  record.tokenReads = { atSetupEnd: readsAtEnd, afterWindow: tokenCredential.reads };
  record.verdicts = {
    stopped: { pass: exit.code === 2 && doc?.outcome === 'refused' && doc.error?.code === 'LIFECYCLE_BLOCKED' && doc.error.cause?.code === 'CREDENTIAL_EXPIRED', code: exit.code, error: doc?.error?.code, cause: doc?.error?.cause?.code },
    says: { pass: /expired/.test(doc?.error?.message ?? ''), message: doc?.error?.message ?? null },
    noRetry: { pass: !existsSync(intentFile) && states.every(state => state === null || state === 'stopped'), intentFile: existsSync(intentFile), managerStates: states, tokenReads: record.tokenReads },
  };
  console.log('SLOW SIGN-IN EXPIRED VERDICTS', JSON.stringify(record.verdicts));
  const failed = Object.entries(record.verdicts).filter(([, row]) => !row.pass).map(([name]) => name);
  report.verdict = failed.length ? `expired credential handling failed: ${failed.join(', ')}` : 'an expired credential stopped setup with its reason and nothing kept retrying';
  assert.equal(failed.length, 0, report.verdict);
  console.log('GREEN', report.verdict);
}

async function holdOutage(record, setupEndedAt, space) {
  const held = record.heldOutage = { windowMs: HELD_OUTAGE_MS, samples: [] };
  for (const end = Date.now() + HELD_OUTAGE_MS; Date.now() < end; await delay(10_000)) {
    const row = await cli('daemon', 'status', '--json');
    const manager = row.code === 0 ? JSON.parse(row.stdout).result.managers?.find(item => item.space === space) : undefined;
    held.samples.push({ afterSetupMs: Date.now() - setupEndedAt, managerState: manager?.state ?? null, restarts: manager?.restarts ?? null, startupFailure: manager?.startupFailure ?? null, startupCause: manager?.startupCause ?? null, connection: manager?.connection ?? null, reason: manager?.reason ?? null });
  }
  const rows = held.samples.filter(row => row.managerState === 'restarting');
  held.restartingSamples = rows.length;
  held.maxRestarts = Math.max(0, ...held.samples.map(row => row.restarts ?? 0));
  held.withCause = rows.filter(row => row.startupCause === 'sign-in-unreachable').length;
  held.withoutCause = rows.length - held.withCause;
  console.log('SLOW SIGN-IN HELD OUTAGE', JSON.stringify({ restartingSamples: held.restartingSamples, withCause: held.withCause, withoutCause: held.withoutCause, maxRestarts: held.maxRestarts, states: [...new Set(held.samples.map(row => row.managerState))] }));
}

async function finishRecovery(record, exit, setupEndedAt, space) {
  if (heldOutage) await holdOutage(record, setupEndedAt, space);
  signInDelay.seconds = 0;
  record.switchedToFastAfterSetupMs = Date.now() - setupEndedAt;
  await observeAfterSetup(record, space, setupEndedAt);
  const keys = new Set([...record.identities.map(row => row.key), ...record.afterSetup.samples.map(row => row.service).filter(Boolean)]);
  const runs = await launchdRuns();
  const answered = record.afterSetup.answeredByItselfAfterMs;
  record.verdicts = {
    recovered: { pass: answered !== undefined, answeredByItselfAfterMs: answered ?? null, setupCode: exit.code },
    noRestart: { pass: keys.size === 1 && (runs === undefined || runs === 1), startCount: keys.size, launchdRuns: runs ?? 'unparsed' },
    setupPartial: { pass: exit.code === 4 && /OPERATION_PARTIAL/.test(exit.stdout), code: exit.code },
    ...(heldOutage ? { rowShown: { pass: record.heldOutage.restartingSamples >= 3 && record.heldOutage.withCause === record.heldOutage.restartingSamples && record.heldOutage.maxRestarts >= 2, ...record.heldOutage, samples: undefined } } : {}),
  };
  console.log('SLOW SIGN-IN RECOVERY VERDICTS', JSON.stringify(record.verdicts));
  const failed = Object.entries(record.verdicts).filter(([, row]) => !row.pass).map(([name]) => name);
  report.verdict = failed.length ? `sign-in recovery failed: ${failed.join(', ')}` : `the Manager answered by itself ${answered}ms after setup ended, with no second command`;
  assert.equal(failed.length, 0, report.verdict);
  console.log('GREEN', report.verdict);
}

async function slowSignInCase(space) {
  writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: true }), { mode: 0o600 });
  const lines = [], identities = new Map();
  const record = { signInDelaySeconds, version: underTest, tree: fromTree, lines, identities: [] };
  report.slowSignIn = record;
  const sample = at => {
    const key = serviceKey();
    if (key && !identities.has(key)) identities.set(key, at);
    record.identities = [...identities].map(([key, firstSeenMs]) => ({ key, firstSeenMs }));
  };
  ownsInstall = true;
  const setup = startSetup(space, lines);
  let exit;
  setup.exited.then(row => { exit = row; }, error => { exit = { code: String(error), stdout: '' }; });
  while (!exit) { sample(Date.now() - setup.startedAt); await delay(500); }
  const setupEndedAt = Date.now();
  record.timeToReadyMs = setupEndedAt - setup.startedAt;
  record.setupExit = { code: exit.code, stdout: redactDiagnostic(exit.stdout) };
  const ready = exit.code === 0 ? JSON.parse(exit.stdout).result.manager : undefined;
  console.log('SLOW SIGN-IN SETUP ENDED', JSON.stringify({ code: exit.code, timeToReadyMs: record.timeToReadyMs, delay: signInDelaySeconds }));
  if (recovering) return finishRecovery(record, exit, setupEndedAt, space);
  if (expiring) return finishExpired(record, exit, setupEndedAt, space);
  for (const end = Date.now() + OBSERVE_AFTER_READY_MS; Date.now() < end; await delay(500)) sample(Date.now() - setup.startedAt);
  const final = await status().catch(() => undefined);
  record.launchdRuns = await launchdRuns();
  record.verdicts = judgeSlowSignIn(record, ready, final, space);
  console.log('SLOW SIGN-IN VERDICTS', JSON.stringify(record.verdicts));
  await observeAfterSetup(record, space, setupEndedAt);
  const failed = Object.entries(record.verdicts).filter(([, row]) => !row.pass).map(([name]) => name);
  report.verdict = failed.length ? `slow sign-in failed: ${failed.join(', ')}` : `service started once and the Manager was ready in ${record.timeToReadyMs}ms with a ${signInDelaySeconds}s slow sign-in`;
  assert.equal(failed.length, 0, report.verdict);
  console.log('GREEN', report.verdict);
}

const npm = slowSignIn && !fromTree ? undefined : await registry();
const restoreRegistry = npm ? configureCandidateRegistry(home, npm.url) : () => {};
if (npm) env.npm_config_registry = npm.url;
let closeParticipant, reader, peer, watchLease, closeLeaseWatch, space, instance, ownsInstall;
try {
  assert.equal(darwinLaunchdJob('ai.cotal.daemon').state, 'absent');
  await qualifyLaunchd();
  const fromRegistry = published || slowSignIn && !fromTree;
  const source = fromRegistry ? `cotal-ai@${A}` : join(packages, `cotal-ai-${A}.tgz`);
  ok(await run('npm', ['install', '-g', '--ignore-scripts', '--no-audit', '--no-fund', source,
    ...(fromRegistry ? ['--registry=https://registry.npmjs.org/'] : [])]));
  assert.equal(result(await cli('telemetry', 'off', '--json')).source, 'file');
  ok(await cli('ext', 'seed'));
  closeParticipant = await prepareUpdateParticipant({ env, project, cotalHome, report, signInDelay, tokenCredential,
    ...(slowSignIn ? {} : { observeHostedManager: (leaseReader, messagingPeer, watch) => {
      reader = leaseReader;
      peer = messagingPeer;
      watchLease = watch;
    } }) });
  space = report.participant.space;
  writeConnector();
  ok(await cli('ext', 'add', fixture));
  if (slowSignIn) {
    await slowSignInCase(space);
  } else {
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
    if (retained) {
      await observeUpdate(reader, peer, report.before, async () => {
        await startScheduler();
        assert.equal(report.scheduler.result, `updating to ${B}`);
        return waitForReplacement(report.before.service, space, B);
      });
      report.after = await capture(space, instance, reader);
      console.log('OCCUPIED AFTER', JSON.stringify(report.after));
      assert.notEqual(report.after.service.start, report.before.service.start);
      assertContinued(report.before, report.after);
      if (mode === '0.195.0') {
        console.log('PASS original seat kept working through update');
        console.log('PASS automatic update replaced daemon and retained Manager and seat', JSON.stringify({ before: report.before, after: report.after }));
        await until(() => leaseEvents.at(-1), row => row?.revision > report.before.lease.revision, 45_000);
        assert(leaseEvents.every(row => row.operation === 'PUT' && row.lease.holder === report.before.lease.holder));
        await closeLeaseWatch();
        closeLeaseWatch = undefined;
        await proveCandidateSeat(space, instance, report.before);
        report.verdict = 'occupied automatic update preserved existing seat and new seat runs candidate';
        console.log('GREEN', report.verdict);
      } else {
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
      }
    } else {
      await observeUpdate(reader, peer, report.before, startScheduler);
      assert.match(report.scheduler.result, /waiting for idle Managers: running agents remain/);
      writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: true }));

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
  }
} catch (error) {
  report.failure = redactDiagnostic(String(error));
  console.error(error);
  throw error;
} finally {
  try {
    if (instance && mode === '0.195.0') await cli('stop', 'hosted_update_new', '--space', space, '--on', instance, '--json');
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
      finally { restoreRegistry(); await npm?.close(); }
    }
  }
}
