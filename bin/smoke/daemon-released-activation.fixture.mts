/** Drive the unmodified released updater against a guarded candidate and a private hosted Manager. */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const repo = process.cwd();
const at = (path: string) => pathToFileURL(join(repo, path)).href;
const { candidateRegistry } = await import(at('scripts/automatic-update-platform-baseline.mjs'));
const { daemonPaths } = await import(at('bin/dist/daemon/endpoint.js')) as typeof import('../daemon/endpoint.js');
const { queryDaemon, managerViaDaemon } = await import(at('bin/dist/daemon/client.js')) as typeof import('../daemon/client.js');
const { killAndAwaitExit } = await import('@cotal-ai/smoke-kit');
const { processBirth } = await import(at('bin/dist/daemon/lifetime.js')) as typeof import('../daemon/lifetime.js');
const { resolveControlTarget } = await import('@cotal-ai/workspace');
const { askManager } = await import('@cotal-ai/workspace/control');
type LaunchStatus = { agentCount: number; stopImpact?: { reservedLaunches?: number } };
type ManagedRow = { name: string; pid: number; lifecycleUid: string };
const [prefix, candidate, root] = process.argv.slice(2);
assert(prefix && candidate && root);
assert(process.env.TMPDIR, 'run with a private TMPDIR');
const scratch = realpathSync(process.env.TMPDIR);
assert(realpathSync(prefix).startsWith(`${scratch}${sep}`), 'use a disposable source prefix inside TMPDIR');
const entry = join(prefix, 'lib/node_modules/cotal-ai/dist/cotal.js');
const versionExpected = '0.183.1';
const home = join(root, 'h'), cotalHome = join(home, '.cotal'), project = join(root, 'p'), config = join(home, '.config'), runtime = join(root, 'r'), bin = join(root, 'bin');
for (const dir of [join(cotalHome, 'daemon'), project, config, runtime, bin, join(root, 'tmp')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const userRuntime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`;
for (const name of ['systemd', 'bus']) {
  const source = join(userRuntime, name);
  if (existsSync(source)) symlinkSync(source, join(runtime, name));
}
const paths = daemonPaths({ XDG_RUNTIME_DIR: runtime }, cotalHome);
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_')));
const env = { ...clean, HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, TMPDIR: join(root, 'tmp'), PATH: `${bin}:${prefix}/bin:${clean.PATH}`, npm_config_prefix: prefix, NO_COLOR: '1', COTAL_NO_UPDATE_CHECK: '1', COTAL_SKIP_CONNECTOR_SEED: '1', DO_NOT_TRACK: '1' };
const processes = new Set<ChildProcess>();
function start(args: string[], timeout = 480_000) {
  const child = spawn(process.execPath, [entry, ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' });
  processes.add(child);
  let output = '', stdout = '', stderr = '';
  child.stdout!.on('data', chunk => { stdout = (stdout + String(chunk)).slice(-256_000); output = (output + String(chunk)).slice(-256_000); });
  child.stderr!.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-40_000); output = (output + String(chunk)).slice(-256_000); });
  const finished = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', code => { processes.delete(child); resolve(code); }); });
  return { child, finished, timeout, text: () => output, stdout: () => stdout, stderr: () => stderr };
}
async function run(args: string[], expected = 0, timeout?: number) {
  const cli = start(args, timeout);
  const code = await cli.finished;
  assert.equal(code, expected, `${args.join(' ')}: signal=${cli.child.signalCode ?? 'none'} fixture ceiling=${cli.timeout}ms\n${cli.text()}`);
  return cli.text();
}

async function timePendingCommand(activationPath: string): Promise<void> {
  const times = { pending: [] as number[], control: [] as number[] };
  const sample = async (kind: keyof typeof times) => {
    if (kind === 'control') renameSync(activationPath, `${activationPath}.timing`);
    try {
      const start = performance.now();
      assert.match(await run(['version', '--json']), /"version"/);
      times[kind].push(performance.now() - start);
    } finally {
      if (kind === 'control') renameSync(`${activationPath}.timing`, activationPath);
    }
  };
  await sample('pending'); await sample('control');
  times.pending.length = times.control.length = 0;
  for (let index = 0; index < 10; index++) {
    if (index % 2 === 0) { await sample('pending'); await sample('control'); }
    else { await sample('control'); await sample('pending'); }
  }
  const median = (samples: number[]) => { const sorted = [...samples].sort((a, b) => a - b); return (sorted[4]! + sorted[5]!) / 2; };
  const overhead = times.pending.map((ms, index) => ms - times.control[index]!);
  console.log(`PENDING COMMAND TIMING n=10 pendingMedian=${median(times.pending).toFixed(1)}ms controlMedian=${median(times.control).toFixed(1)}ms pairedOverheadMedian=${median(overhead).toFixed(1)}ms`);
}
async function until<T>(label: string, read: () => T | undefined | Promise<T | undefined>, timeout = 30_000): Promise<T> {
  const limit = Date.now() + timeout;
  do { const value = await read(); if (value !== undefined) return value; await sleep(100); } while (Date.now() < limit);
  throw new Error(`deadline: ${label}`);
}
let daemon: ReturnType<typeof start> | undefined;
const status = async () => { const result = await queryDaemon({ paths, timeoutMs: 1500 }); assert(result.ok, JSON.stringify(result)); return result.result; };
async function startDaemon() {
  daemon = start(['daemon', 'serve'], 1_200_000);
  await until('owned daemon readiness', async () => {
    assert.equal(daemon!.child.exitCode, null, daemon!.text());
    return (await status().catch(() => undefined))?.pid === daemon!.child.pid ? true : undefined;
  });
}
const operations: string[] = [];
const observations: string[] = [];
const supervisor = createServer(async (request, response) => {
  try {
    const op = request.url;
    if (op?.startsWith('/show/')) { observations.push(op); response.end(String(daemon?.child.pid ?? 0)); return; }
    if (op === '/stop') { operations.push('stop'); assert(daemon); await killAndAwaitExit(daemon.child); }
    else if (op === '/start') { operations.push('start'); await startDaemon(); }
    else { response.writeHead(404).end(); return; }
    response.end('ok');
  } catch (e) { response.writeHead(500).end(String(e)); }
});
await new Promise<void>(resolve => supervisor.listen(0, '127.0.0.1', resolve));
const port = (supervisor.address() as {port: number}).port;
const unit = 'cotal-daemon.service', unitPath = join(config, 'systemd/user', unit);
mkdirSync(join(config, 'systemd/user'), { recursive: true, mode: 0o700 });
const argv = [process.execPath, '--max-semi-space-size=1', entry, 'daemon', 'serve'];
const bytes = `ExecStart=${argv.map(value => JSON.stringify(value)).join(' ')}\nOOMPolicy=continue\n`;
writeFileSync(unitPath, bytes, { mode: 0o600 });
writeFileSync(join(paths.state, 'service-unit.json'), JSON.stringify({ v: 1, unit, unitPath, unitSha256: createHash('sha256').update(bytes).digest('hex'), installedAt: new Date().toISOString() }), { mode: 0o600 });
const supervisorUrl = `http://127.0.0.1:${port}`;
writeFileSync(join(bin, 'systemctl'), `#!${process.execPath}
(async()=>{
  const a=process.argv.slice(2).filter(s=>!['--no-ask-password','--no-pager'].includes(s));
  if(a.join(' ')==='--user show-environment'){console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)});return;}
  if(a[0]!=='--user'||a[2]!==${JSON.stringify(unit)})process.exit(99);
  if(a[1]==='show'&&a[3]==='--all'){
    const pid=Number(await (await fetch(${JSON.stringify(supervisorUrl + '/show/systemctl')})).text());
    const fields={Id:${JSON.stringify(unit)},LoadState:'loaded',FragmentPath:${JSON.stringify(unitPath)},DropInPaths:'',NeedDaemonReload:'no',Transient:'no',MainPID:pid,ControlPID:0,ActiveState:'active',SubState:'running',UnitFileState:'enabled',InvocationID:'1'.repeat(32),WorkingDirectory:'',Job:0};
    if(a.length!==4+Object.keys(fields).length||Object.keys(fields).some(key=>!a.includes('--property='+key)))process.exit(99);
    for(const [key,value] of Object.entries(fields))console.log(key+'='+value);
    return;
  }
  if(!['start','stop'].includes(a[1])||a.length!==3)process.exit(99);
  const response=await fetch(${JSON.stringify(supervisorUrl)}+'/'+a[1]);
  if(!response.ok)throw Error(await response.text());
})();\n`, { mode: 0o700 });
writeFileSync(join(bin, 'busctl'), `#!${process.execPath}
(async()=>{
  const args=process.argv.slice(2);
  if(args.join(' ')!==${JSON.stringify(`--user --no-pager --timeout=5s --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1/unit/cotal_2ddaemon_2eservice org.freedesktop.systemd1.Service ExecStartEx ExecStopEx ExecStopPostEx`)})process.exit(99);
  const pid=Number(await (await fetch(${JSON.stringify(supervisorUrl + '/show/busctl')})).text());
  for(const data of [[[${JSON.stringify(argv[0])},${JSON.stringify(argv)},[],0,0,0,0,pid,0,0]],[],[]])console.log(JSON.stringify({type:'a(sasasttttuii)',data}));
})();\n`, { mode: 0o700 });
const connector = join(root, 'connector'), proof = join(root, 'seat.json'), joinGate = join(root, 'join');
mkdirSync(connector, { mode: 0o700 });
writeFileSync(join(connector, 'package.json'), JSON.stringify({ name: 'cotal-release-budget-fixture', version: '1.0.0', main: 'index.js', type: 'module', peerDependencies: { '@cotal-ai/core': '*' } }));
const nestedCore = join(prefix, 'lib/node_modules/cotal-ai/node_modules/@cotal-ai/core/dist/index.js');
const core = existsSync(nestedCore) ? nestedCore : join(prefix, 'lib/node_modules/@cotal-ai/core/dist/index.js');
const seat = join(root, 'seat.mjs');
writeFileSync(seat, `import { CotalEndpoint } from ${JSON.stringify(pathToFileURL(core).href)}; import { execFile } from 'node:child_process'; import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'; import { setTimeout } from 'node:timers/promises';
const c=JSON.parse(process.argv[2]); const proof=${JSON.stringify(proof)}; writeFileSync(proof+'.new',JSON.stringify({pid:process.pid,lifecycleUid:c.lifecycleUid}),{mode:0o600}); renameSync(proof+'.new',proof);
const end=Date.now()+1000000; while(!existsSync(${JSON.stringify(joinGate)})) { if(Date.now()>end) throw new Error('fixture seat never released'); await setTimeout(100); }
const argv=JSON.parse(c.bearerCmd); const bearer=()=>new Promise((resolve,reject)=>execFile(argv[0],argv.slice(1),(e,out)=>e?reject(e):resolve(out.trim())));
const ep=new CotalEndpoint({space:c.space,servers:c.servers,bearer,sentinelCreds:readFileSync(c.sentinelCredsPath,'utf8'),lifecycleUid:c.lifecycleUid,channels:[],consume:false,card:{owner:c.owner,actor:c.actor,name:c.name,kind:'agent'}}); ep.on('error',()=>{}); await ep.start(); setInterval(()=>{},1000);\n`);
writeFileSync(join(connector, 'index.js'), `import {registry} from '@cotal-ai/core'; registry.register({kind:'connector',name:'release-budget-fixture',requires:['node'],readinessTimeoutMs:1020000,buildLaunch:o=>({command:${JSON.stringify(process.execPath)},args:[${JSON.stringify(seat)},JSON.stringify({space:o.space,servers:o.servers,name:o.name,lifecycleUid:o.lifecycleUid,owner:o.userAuth.owner,actor:o.userAuth.actor,bearerCmd:JSON.stringify(o.userAuth.bearerCmd),sentinelCredsPath:o.userAuth.sentinelCredsPath})],env:{PATH:process.env.PATH,HOME:process.env.HOME,XDG_CONFIG_HOME:process.env.XDG_CONFIG_HOME,COTAL_HOME:process.env.COTAL_HOME}})});\n`);
let closeParticipant: (() => Promise<void>) | undefined, registry: Awaited<ReturnType<typeof candidateRegistry>> | undefined;
const launchControl = new AbortController();
let completed = false;
try {
  assert.equal((await run(['--version'])).split('\n')[0], `cotal-ai ${versionExpected}`);
  await run(['update', '--auto', 'off']);
  await run(['ext', 'add', connector]);
  registry = await candidateRegistry(candidate, 'B', 'https://registry.npmjs.org/');
  const version = registry.identity.version;
  const participant = spawn(process.execPath, [...process.execArgv, '--input-type=module', '-e', `
    import { prepareUpdateParticipant } from ${JSON.stringify(at('implementations/auth/smoke/update-participant.fixture.ts'))};
    const report = {};
    const close = await prepareUpdateParticipant({ env: process.env, project: process.cwd(), cotalHome: process.env.COTAL_HOME, report });
    console.log('RELEASE_BUDGET_PARTICIPANT ' + report.participant.space);
    process.stdin.resume();
    process.stdin.once('end', () => void close().catch(error => { console.error(error); process.exitCode = 1; }));
  `], { cwd: project, env, stdio: ['pipe', 'pipe', 'inherit'] });
  participant.stdin.on('error', () => {});
  let participantOutput = '';
  participant.stdout.on('data', chunk => { participantOutput = (participantOutput + String(chunk)).slice(-8192); });
  const participantDone = new Promise<void>(resolve => participant.once('close', () => resolve()));
  closeParticipant = async () => {
    participant.stdin.end();
    await Promise.race([participantDone, sleep(10_000, undefined, { ref: false })]);
    if (participant.exitCode === null && participant.signalCode === null) await killAndAwaitExit(participant);
  };
  const space = await until('private signed-in participant', () => {
    assert.equal(participant.exitCode, null, participantOutput);
    return /^RELEASE_BUDGET_PARTICIPANT (\S+)$/m.exec(participantOutput)?.[1];
  });
  Object.assign(process.env, { HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: config, TMPDIR: env.TMPDIR });
  process.chdir(project);
  await startDaemon();
  const before = await managerViaDaemon({ paths }, { op: 'manager-start', space });
  assert('instanceId' in before && before.state === 'answering' && before.instanceId && before.pid, JSON.stringify(before));
  const initialDaemon = await status();
  assert.equal(initialDaemon.version, versionExpected);
  const oldDaemon = initialDaemon.pid;
  const instanceId = before.instanceId;
  const control = { versionSkew: (text: string) => text, roster: async () => [] };
  const target = () => resolveControlTarget({ space }, 'control-caller-privileged', instanceId, { onRefusal: 'throw', readOnly: true });
  const call = async <T = unknown,>(op: string, args?: Record<string, unknown>, timeout = 5_000): Promise<T> => {
    const resolved = await target();
    const answer = await askManager(control, space, resolved.server, op, args, resolved.auth, 'owner', timeout, { instanceId, signal: launchControl.signal });
    assert(answer.ok, JSON.stringify(answer));
    return answer.data as T;
  };
  let launchSettled = false, launchFailure: unknown;
  const launch = call('start', { name: 'release_budget', agent: 'release-budget-fixture', events: false, persona: { prompt: 'Verify the released updater budget.', subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, 1_020_000)
    .then(() => { launchSettled = true; }, error => { launchSettled = true; launchFailure = error; });
  const row = await until('live pending seat', () => {
    if (launchFailure) throw launchFailure;
    return existsSync(proof) ? JSON.parse(readFileSync(proof, 'utf8')) : undefined;
  });
  const birth = processBirth(row.pid);
  assert(birth && row.lifecycleUid);
  const pending = await call<LaunchStatus>('managerStatus');
  assert.equal(pending.agentCount, 1, JSON.stringify(pending));
  assert.equal(pending.stopImpact?.reservedLaunches, 1, JSON.stringify(pending));
  console.log('RELEASED FIRST HOP old daemon answers with one real pending launch');
  Object.assign(env, { npm_config_registry: registry!.url });
  const startedAt = performance.now();
  const first = await run(['update', '--self', '--space', space], 0, 900_000);
  const elapsedMs = Math.round(performance.now() - startedAt);
  const reason = 'a hosted spawn is still in progress; run `cotal update` after it settles and its agents finish';
  const sentence = `machine daemon activation deferred: ${reason}; software update finished`;
  assert.equal(first.split('\n').filter(line => line === sentence).length, 1, first);
  assert.doesNotMatch(first, /Waiting for a hosted spawn to settle|COTAL_PREINSTALL_PROGRESS/);
  assert.equal((await run(['--version'])).split('\n')[0], `cotal-ai ${version}`);
  assert.equal(launchSettled, false, `the launch was still awaiting readiness after the released caller exited: ${launchFailure ?? ''}`);
  assert(!existsSync(joinGate));
  assert.equal(processBirth(row.pid), birth);
  assert.equal((await status()).pid, oldDaemon);
  assert.deepEqual(operations, []);
  await until('released daemon observed its durable deferral', () => daemon?.text().includes(`installed CLI ${version} activation deferred: ${reason}`) ? true : undefined, 10_000);
  console.log(`RELEASED FIRST HOP exit=0 elapsedMs=${elapsedMs}\n${sentence}`);
  const activationPath = join(cotalHome, `update-activation-${createHash('sha256').update(entry).digest('hex')}.json`);
  assert(existsSync(activationPath));
  if (process.argv.includes('--measure-pending')) await timePendingCommand(activationPath);
  assert.deepEqual(operations, []);
  assert.match(await run(['version']), new RegExp(`^cotal-ai ${version.replaceAll('.', '\\.')}`, 'm'));
  assert.equal(processBirth(row.pid), birth);
  assert.equal((await status()).pid, oldDaemon);
  assert.deepEqual(operations, []);
  const manualRetry = await run(['update', '--self', '--space', space], 0, 480_000);
  assert.match(manualRetry, /machine daemon activation is still waiting: a hosted spawn is still in progress; run `cotal update` after it settles and its agents finish/);
  assert.equal(manualRetry.split('Waiting for a hosted spawn to settle').length, 2, manualRetry);
  assert.doesNotMatch(manualRetry, /COTAL_PREINSTALL_PROGRESS|machine daemon: activated installed Cotal/);
  assert.equal(launchSettled, false, String(launchFailure ?? 'launch settled during the retry'));
  assert.equal((await call<LaunchStatus>('managerStatus')).stopImpact?.reservedLaunches, 1);
  assert.equal(processBirth(row.pid), birth);
  assert.equal((await status()).pid, oldDaemon);
  assert.deepEqual(operations, []);
  console.log('RELEASED COMBINED manual self-update deferred at the bounded pending launch without printing a transport marker');
  writeFileSync(joinGate, 'ready\n');
  await launch;
  if (launchFailure) throw launchFailure;
  const inventory = async () => {
    const row = (await call<ManagedRow[]>('ps')).find(item => item.name === 'release_budget');
    assert(row, 'the hosted seat must remain in inventory');
    return row;
  };
  const beforeRetry = await inventory();
  assert.equal(beforeRetry.lifecycleUid, row.lifecycleUid);
  assert.equal(beforeRetry.pid, row.pid);
  assert.match(await run(['version']), /cotal-ai /);
  assert.equal((await status()).pid, oldDaemon);
  assert.deepEqual(operations, []);
  const retry = await run(['update']);
  assert.match(retry, /machine daemon activation deferred: running agents were not stopped; run `cotal update` after they finish; software update finished/);
  const afterRetry = await inventory();
  assert.equal(afterRetry.lifecycleUid, row.lifecycleUid);
  assert.equal(afterRetry.pid, beforeRetry.pid);
  assert.equal(processBirth(row.pid), birth);
  assert.equal((await status()).pid, oldDaemon);
  assert.deepEqual(operations, []);
  console.log('RELEASED FOLLOWUP active hosted seat kept exact pid/start and lifecycle\n' + retry.split('\n').find(line => line.includes('machine daemon activation deferred:')));
  await call('stop', { name: 'release_budget' }, 20_000);
  await until('explicitly stopped seat exits', () => processBirth(row.pid) !== birth ? true : undefined);
  await until('manager confirms settled empty custody', async () => {
    const row = await call<LaunchStatus>('managerStatus');
    const local = await status();
    const agents = local.agents?.find((inventory: { space: string }) => inventory.space === space);
    return row.agentCount === 0 && row.stopImpact?.reservedLaunches === 0 && agents?.state === 'read' && agents.agents.length === 0 ? true : undefined;
  });
  const ordinary = start(['version', '--json']);
  assert.equal(await ordinary.finished, 0, ordinary.text());
  const ordinaryResult = JSON.parse(ordinary.stdout());
  assert.match(ordinary.stderr(), new RegExp(`^Activating installed Cotal ${version.replaceAll('.', '\\.')}: this update was deferred for a hosted launch and the background service appears idle\\.$`, 'm'));
  assert.equal(ordinary.stderr().split('Activating installed Cotal').length, 2);
  assert.doesNotMatch(ordinary.stderr(), /Could not finish activating/);
  assert.equal(ordinaryResult.result.version, version);
  assert.equal(ordinaryResult.error, undefined);
  const activated = await status();
  assert.equal(activated.version, version, JSON.stringify({ observations, operations, diagnostics: ordinary.stderr(), managers: activated.managers, daemon: daemon?.text().slice(-4000) }));
  assert.notEqual(activated.pid, oldDaemon);
  assert.deepEqual(operations, ['stop', 'start']);
  assert(!existsSync(activationPath));
  console.log('RELEASED FOLLOWUP one ordinary version command announced activation and removed the deferral record after seat exit:', version);
  completed = true;
} finally {
  launchControl.abort();
  writeFileSync(joinGate, 'cleanup\n');
  for (const child of processes) await killAndAwaitExit(child);
  try {
    const requests = await registry?.close();
    if (completed) {
      const cliArchive = `__candidate/cotal-ai-${registry!.identity.version}.tgz`;
      assert(requests?.some(({ path }: { path: string }) => path === cliArchive), `release journey did not fetch ${cliArchive}`);
      console.log('RELEASED PACK the updater downloaded the private CLI archive');
    }
  } finally {
    try { await closeParticipant?.(); } finally { await new Promise<void>(resolve => supervisor.close(() => resolve())); }
  }
}
