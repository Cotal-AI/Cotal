import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { darwinLaunchdJob, processStartTime } from '@cotal-ai/seat';
import { prepareUpdateParticipant } from '../../implementations/auth/smoke/update-participant.fixture.ts';
import { configureCandidateRegistry } from '../../scripts/automatic-update-platform-baseline.mjs';
import { redactDiagnostic } from '../../scripts/hosted-consent-diagnostics.mjs';

const [packages, output] = process.argv.slice(2);
assert(packages && output);
assert.equal(process.platform, 'darwin');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const home = homedir();
const cotalHome = join(home, '.cotal');
assert(!existsSync(cotalHome), 'requires a clean disposable runner account');
assert.equal(darwinLaunchdJob('ai.cotal.daemon').state, 'absent');
const A = '0.151.2', B = '0.151.3';
const root = mkdtempSync(join(realpathSync(process.env.RUNNER_TEMP), 'hosted-update-'));
const prefix = join(root, 'prefix');
const pkg = join(prefix, 'lib/node_modules/cotal-ai');
const entry = join(pkg, 'dist/cotal.js');
const project = join(root, 'project');
const fixture = join(root, 'fixture');
for (const path of [cotalHome, prefix, project, fixture]) mkdirSync(path, { mode: 0o700 });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_')));
Object.assign(env, { HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: join(home, '.config'), npm_config_prefix: prefix,
  npm_config_cache: join(root, 'cache'), PATH: `${join(prefix, 'bin')}:${env.PATH}`, DO_NOT_TRACK: '1' });

const report = { calls: [], source: A, target: B };
const exec = promisify(execFile);
async function run(file, args) {
  const result = await exec(file, args, { cwd: project, env, timeout: 420_000, maxBuffer: 8 * 1024 ** 2 })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
  const row = { args, ...result, stdout: redactDiagnostic(result.stdout ?? ''), stderr: redactDiagnostic(result.stderr ?? '') };
  report.calls.push(row);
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

async function registry() {
  const builds = [A, B].map(version => {
    const archive = join(packages, `cotal-ai-${version}.tgz`);
    const integrity = `sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}`;
    return { version, archive, integrity, path: `/cotal-ai-${version}.tgz` };
  });
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    const build = builds.find(row => row.path === path);
    if (build) { createReadStream(build.archive).pipe(response); return; }
    if (path !== '/cotal-ai' && !path.startsWith('/cotal-ai/')) { response.writeHead(404).end('{}'); return; }
    const versions = Object.fromEntries(builds.map(({ version, integrity, path }) => [version, {
      ...json(join(packages, `hoisted-fix2-${version}`, 'package.json')),
      dist: { tarball: `${url}${path}`, integrity },
    }]));
    const exact = path.startsWith('/cotal-ai/');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(exact ? versions[path.split('/').at(-1)] : { name: 'cotal-ai', 'dist-tags': { latest: B }, versions }));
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
registry.register({kind:'connector',name:'hosted-proof',requires:['node'],buildLaunch:o=>({
  command:process.execPath,args:[${JSON.stringify(seat)}],env:{...process.env,COTAL_SPACE:o.space,COTAL_SERVERS:o.servers,
  COTAL_NAME:o.name,COTAL_OWNER:o.userAuth.owner,COTAL_ACTOR:o.userAuth.actor,COTAL_SENTINEL_CREDS:o.userAuth.sentinelCredsPath,
  COTAL_BEARER_CMD:JSON.stringify(o.userAuth.bearerCmd),COTAL_LIFECYCLE_UID:o.lifecycleUid}})});`);
  writeFileSync(seat, `import {CotalEndpoint} from ${JSON.stringify(core)};
import {execFile} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
const e=process.env, cmd=JSON.parse(e.COTAL_BEARER_CMD);
const bearer=()=>new Promise((resolve,reject)=>execFile(cmd[0],cmd.slice(1),(error,out)=>error?reject(error):resolve(out.trim())));
const endpoint=new CotalEndpoint({space:e.COTAL_SPACE,servers:e.COTAL_SERVERS,bearer,sentinelCreds:readFileSync(e.COTAL_SENTINEL_CREDS,'utf8'),
  card:{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,name:e.COTAL_NAME,kind:'agent'},lifecycleUid:e.COTAL_LIFECYCLE_UID,channels:[],consume:true});
endpoint.on('error',console.error);
await endpoint.start();
writeFileSync(${JSON.stringify(join(root, 'seat-ready.json'))},JSON.stringify({pid:process.pid}),{mode:0o600});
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
  return { service: { ...identity(service.pid), version: service.version }, manager: { ...identity(manager.pid), instance },
    seat: { ...identity(seats[0].pid), lifecycleUid: seats[0].lifecycleUid },
    lease: { holder: lease.info.holder, instance: lease.info.instanceId, revision: lease.revision, created: lease.created } };
}

const npm = await registry();
const restoreRegistry = configureCandidateRegistry(home, npm.url);
env.npm_config_registry = npm.url;
let closeParticipant, reader, space, instance;
try {
  ok(await run('npm', ['install', '-g', '--ignore-scripts', '--no-audit', '--no-fund', join(packages, `cotal-ai-${A}.tgz`)]));
  ok(await cli('telemetry', 'off', '--json'));
  ok(await cli('ext', 'seed'));
  closeParticipant = await prepareUpdateParticipant({ env, project, cotalHome, report, observeHostedManager: endpoint => { reader = endpoint; } });
  space = report.participant.space;
  writeConnector();
  ok(await cli('ext', 'add', fixture));
  writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: true }), { mode: 0o600 });
  const setup = result(await cli('daemon', 'setup', '--space', space, '--json'));
  assert.equal(setup.manager.state, 'answering');
  instance = setup.manager.instanceId;
  ok(await cli('spawn', '--agent', 'hosted-proof', '--on', instance, '--name', 'hosted_update_worker', '--detach', '--no-events', '--space', space));
  await until(() => existsSync(join(root, 'seat-ready.json')), Boolean);
  report.before = await capture(space, instance, reader);
  console.log('OCCUPIED BEFORE', JSON.stringify(report.before));

  const now = Date.now();
  writeFileSync(join(cotalHome, 'update-check.json'), JSON.stringify({ v: 1, latest: B, checkedAt: now, attemptedAt: now, firstSeenAt: now - 3_601_000 }), { mode: 0o600 });
  const attempt = join(cotalHome, 'update-attempt.json');
  writeFileSync(attempt, JSON.stringify({ version: B, next: 0, result: 'fixture due', failures: 0 }), { mode: 0o600 });
  writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: true, notify: true }), { mode: 0o600 });
  report.scheduler = await until(() => json(attempt), row => row.result !== 'fixture due');
  console.log('OCCUPIED SCHEDULER', JSON.stringify(report.scheduler));
  assert.match(report.scheduler.result, /waiting for idle Managers: running agents remain/);
  writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: true }));

  report.update = await cli('update', '--self');
  console.log('OCCUPIED MANUAL UPDATE', JSON.stringify(report.update));
  assert.match(report.update.stdout + report.update.stderr, /activation deferred|SEATS_ACTIVE|running agents|waiting for \d+ seat/i);
  report.after = await capture(space, instance, reader);
  console.log('OCCUPIED AFTER', JSON.stringify(report.after));
  assert.deepEqual(report.after.service, report.before.service);
  assert.deepEqual(report.after.manager, report.before.manager);
  assert.deepEqual(report.after.seat, report.before.seat);
  assert.deepEqual({ ...report.after.lease, revision: 0, created: 0 }, { ...report.before.lease, revision: 0, created: 0 });
  report.verdict = 'occupied update deferred; same LaunchAgent service, Manager, seat and Manager lease holder';
  console.log('RED', report.verdict);
} finally {
  try {
    if (instance) await cli('stop', 'hosted_update_worker', '--space', space, '--on', instance, '--json');
    if (darwinLaunchdJob('ai.cotal.daemon').state === 'loaded') ok(await cli('daemon', 'uninstall', '--yes', '--json'));
  } finally {
    if (existsSync(join(cotalHome, 'daemon', 'daemon.log'))) {
      writeFileSync(join(output, 'daemon.log'), redactDiagnostic(readFileSync(join(cotalHome, 'daemon', 'daemon.log'), 'utf8')));
    }
    writeFileSync(join(output, 'result.json'), JSON.stringify(report, null, 2));
    try { await closeParticipant?.(); }
    finally { restoreRegistry(); await npm.close(); }
  }
}
