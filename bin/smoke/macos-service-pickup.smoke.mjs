// Whether the installed macOS service picks up a newly installed agent application without a restart, on a disposable hosted runner.
// It installs the packed Cotal as a LaunchAgent with one hosted Manager, keeps one seat running on a stand-in connector, and runs one
// case per fixture connector: the application's program is put where the account's PATH reaches and the service's pinned PATH does
// not, or where both reach, then the pickup is asked for. Each case prints closed words only, never a path, an id or log content.
// The account's PATH comes from the runner's own login shell, so the run adds one `export PATH=` line to that shell's startup file
// and puts its bytes back in a finally that also runs on SIGINT and SIGTERM. A stand-in curl on that PATH serves the fixture
// installer, so no installer is downloaded and no provider account signs in.
//
// Run: node --import tsx bin/smoke/macos-service-pickup.smoke.mjs <packages> <output>, through .github/workflows/macos-service-pickup.yml.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, userInfo } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { resolveOnPath } from '@cotal-ai/workspace';
import { darwinLaunchdJob, processStartTime } from '@cotal-ai/seat';
import { prepareUpdateParticipant } from '../../implementations/auth/smoke/update-participant.fixture.ts';
import { configureCandidateRegistry } from '../../scripts/automatic-update-platform-baseline.mjs';
import { smokeTelemetryOff } from '../../packages/smoke-kit/src/telemetry-env.mjs';

const [packages, output] = process.argv.slice(2);
assert(packages && output);
assert.equal(process.platform, 'darwin');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const VERSION = '0.151.2';
const home = homedir();
const cotalHome = join(home, '.cotal');
assert(!existsSync(cotalHome), 'requires a clean disposable runner account');
const root = mkdtempSync(join(realpathSync(process.env.RUNNER_TEMP), 'service-pickup-'));
const prefix = join(root, 'prefix');
const entry = join(prefix, 'lib/node_modules/cotal-ai/dist/cotal.js');
const project = join(root, 'project');
const standIn = join(root, 'stand-in');
const proof = join(root, 'proof');
const results = join(root, 'results');
const account = join(root, 'account-bin');
const curlDir = join(root, 'curl-bin');
const installers = join(root, 'installers');
const proofHome = join(home, '.cotal-proof');
for (const path of [cotalHome, prefix, project, standIn, proof, results, account, curlDir, installers]) mkdirSync(path, { recursive: true, mode: 0o700 });
assert(!existsSync(proofHome), 'requires a clean disposable runner account');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_')));
Object.assign(env, { HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: join(home, '.config'), npm_config_prefix: prefix,
  npm_config_cache: join(root, 'cache'), PATH: `${join(prefix, 'bin')}:${env.PATH}` });
delete env.DO_NOT_TRACK;
const plist = join(home, 'Library/LaunchAgents/ai.cotal.daemon.plist');
const node = process.execPath;
const report = { cases: [] };
const exec = promisify(execFile);

/** One call. The step name is printed; its arguments and output are not. */
async function run(step, file, args, timeout = 420_000) {
  const startedAt = Date.now();
  const result = await exec(file, args, { cwd: project, env, timeout, maxBuffer: 8 * 1024 ** 2 })
    .then(({ stdout }) => ({ code: 0, stdout }), error => ({ code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '' }));
  console.log('STEP', step, result.code, `${Date.now() - startedAt}ms`);
  return result;
}
const cli = (step, ...args) => run(step, node, [entry, ...args]);
async function ok(step, ...args) {
  const row = await cli(step, ...args);
  assert.equal(row.code, 0, `${step} failed`);
  return JSON.parse(row.stdout).result;
}
async function until(get, test, ms) {
  const deadline = Date.now() + ms;
  let value;
  do {
    value = await get();
    if (test(value)) return value;
    await delay(500);
  } while (Date.now() < deadline);
  return value;
}

/** The packed release and its scoped packages, served locally; anything else comes from the public registry. */
async function registry() {
  const builds = new Map(), packuments = new Map();
  const rows = [[join(packages, `hoisted-fix2-${VERSION}`), `cotal-ai-${VERSION}.tgz`],
    ...readdirSync(join(packages, `scoped-${VERSION}`)).map(name => [join(packages, `scoped-${VERSION}`, name), `cotal-ai-${name}-${VERSION}.tgz`])];
  for (const [directory, filename] of rows) {
    const archive = join(packages, filename);
    const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    builds.set(`/__fixture/${filename}`, archive);
    packuments.set(pkg.name, { pkg, path: `/__fixture/${filename}`, integrity: `sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}` });
  }
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (builds.has(pathname)) { createReadStream(builds.get(pathname)).pipe(response); return; }
    const parts = decodeURIComponent(pathname).slice(1).split('/');
    const name = parts[0].startsWith('@') ? parts.splice(0, 2).join('/') : parts.shift();
    const local = packuments.get(name);
    if (!local) {
      try {
        const upstream = await fetch(new URL(pathname, 'https://registry.npmjs.org'), { signal: AbortSignal.timeout(30_000) });
        response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream' });
        response.end(Buffer.from(await upstream.arrayBuffer()));
      } catch { if (!response.headersSent) response.writeHead(502); response.end('{}'); }
      return;
    }
    const version = { ...local.pkg, dist: { tarball: `${url}${local.path}`, integrity: local.integrity } };
    response.setHeader('content-type', 'application/json');
    if (parts.length && parts[0] !== 'latest' && parts[0] !== VERSION) { response.writeHead(404).end('{}'); return; }
    response.end(JSON.stringify(parts.length ? version : { name, 'dist-tags': { latest: VERSION }, versions: { [VERSION]: version } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise(resolve => server.close(resolve)) };
}

/** A seat that joins the space and stays until stopped. It records its start and any lost connection under its own name. */
function writeSeat() {
  const core = pathToFileURL(join(import.meta.dirname, '../node_modules/@cotal-ai/core/dist/index.js')).href;
  writeFileSync(join(root, 'seat.mjs'), `import {CotalEndpoint} from ${JSON.stringify(core)};
import {execFile} from 'node:child_process';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
const e=process.env, cmd=JSON.parse(e.COTAL_BEARER_CMD), log=${JSON.stringify(results)}+'/'+e.COTAL_NAME;
const bearer=()=>new Promise((resolve,reject)=>execFile(cmd[0],cmd.slice(1),(error,out)=>error?reject(error):resolve(out.trim())));
const endpoint=new CotalEndpoint({space:e.COTAL_SPACE,servers:e.COTAL_SERVERS,bearer,sentinelCreds:readFileSync(e.COTAL_SENTINEL_CREDS,'utf8'),
  card:{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,name:e.COTAL_NAME,kind:'agent'},lifecycleUid:e.COTAL_LIFECYCLE_UID,channels:[],consume:true});
endpoint.on('error',()=>{});
appendFileSync(log+'.events','start '+process.pid+'\\n');
endpoint.on('transport',state=>{if(!state.connected)appendFileSync(log+'.events','disconnect\\n');});
endpoint.on('message',(message,delivery)=>delivery.ack());
await endpoint.start();
writeFileSync(log+'.ready',String(process.pid),{mode:0o600});
for(const s of ['SIGINT','SIGTERM'])process.on(s,()=>endpoint.stop().finally(()=>process.exit(0)));`, { mode: 0o600 });
}

const seatEnv = `COTAL_SPACE:o.space,COTAL_SERVERS:o.servers,COTAL_NAME:o.name,COTAL_OWNER:o.userAuth.owner,COTAL_ACTOR:o.userAuth.actor,
    COTAL_SENTINEL_CREDS:o.userAuth.sentinelCredsPath,COTAL_BEARER_CMD:JSON.stringify(o.userAuth.bearerCmd),COTAL_LIFECYCLE_UID:o.lifecycleUid`;

/** The stand-in that keeps one seat running: node by its absolute path, so its launch needs nothing from PATH. */
function writeStandIn() {
  writeFileSync(join(standIn, 'package.json'), JSON.stringify({ name: 'cotal-pickup-stand-in', version: '1.0.0', type: 'module', main: 'index.js', peerDependencies: { '@cotal-ai/core': '*' } }));
  writeFileSync(join(standIn, 'index.js'), `import {registry} from '@cotal-ai/core';
registry.register({kind:'connector',name:'pickup-stand-in',requires:['node'],buildLaunch:o=>({command:${JSON.stringify(node)},args:[${JSON.stringify(join(root, 'seat.mjs'))}],
  env:{PATH:process.env.PATH??'',HOME:process.env.HOME??'',${seatEnv}}})});`);
}

// One connector per case, so a program one case pins never answers for another. `folder` is where the case puts its program:
// the account-only folder, or the folder its own install declares, which the service's pinned PATH holds from setup.
const CASES = [
  // P1 leaves its program in place for A1, which then removes it: A1's own program is one the service already reaches.
  { id: 'P1', name: 'proof-p1', route: 'list-refresh', folder: 'account', shape: 'standalone', leaveProgram: true },
  { id: 'A1', name: 'proof-a1', route: 'list-refresh', folder: 'declared', shape: 'standalone', thenRemove: 'P1' },
  { id: 'P2', name: 'proof-p2', route: 'in-app-install', folder: 'account', shape: 'standalone' },
  { id: 'W1', name: 'proof-w1', route: 'list-refresh', folder: 'account', shape: 'wrapper' },
  // The W1 control: the same account-only wrapper, with only its helper in its declared folder, which the service's PATH holds.
  { id: 'W1C', name: 'proof-w1c', route: 'list-refresh', folder: 'account', shape: 'wrapper', helperFolder: 'declared' },
  { id: 'C2', name: 'proof-c2', route: 'list-refresh', folder: 'declared', shape: 'standalone' },
  { id: 'C3', name: 'proof-c3', route: 'list-refresh', folder: 'declared', shape: 'standalone', pinnedAtBoot: true },
  { id: 'C1', name: 'proof-c1', route: 'list-refresh', folder: 'account', shape: 'standalone', idle: true },
];
const declaredDir = name => join(proofHome, name);
const SEEDED = ['claude', 'codex', 'opencode', 'jcode', 'hermes', 'uv', 'pi'];

/** The fixture connectors, in the launch shape pi and Claude Code use: the resolved binary, and launchEnv's environment. */
function writeProof() {
  const launch = pathToFileURL(join(import.meta.dirname, '../node_modules/@cotal-ai/connector-core/dist/launch.js')).href;
  writeFileSync(join(proof, 'package.json'), JSON.stringify({ name: 'cotal-pickup-proof', version: '1.0.0', type: 'module', main: 'index.js', peerDependencies: { '@cotal-ai/core': '*' } }));
  writeFileSync(join(proof, 'index.js'), `import {registry} from '@cotal-ai/core';
import {launchEnv} from ${JSON.stringify(launch)};
for (const name of ${JSON.stringify(CASES.map(c => c.name))}) registry.register({kind:'connector',name,requires:[name],
  install:{title:'Proof '+name.slice(6).toUpperCase(),maker:'Cotal fixture',installers:{darwin:{script:'https://proof.invalid/'+name,shell:'sh',binDir:'~/.cotal-proof/'+name}}},
  buildLaunch:o=>({command:o.resolvedBinaries?.[name]??name,args:[],env:{...launchEnv({}),${seatEnv}}})});`);
}

/** The case's program. A standalone one starts the seat by node's absolute path; a wrapper starts a helper by name first. */
function programText(c, label) {
  const seat = `exec ${JSON.stringify(node)} ${JSON.stringify(join(root, 'seat.mjs'))}`;
  const ran = `printf '%s' ${label} > ${JSON.stringify(join(results, `${c.id}.ran`))}`;
  if (c.shape === 'standalone') return `#!/bin/sh\n${ran}\n${seat}\n`;
  return `#!/bin/sh\n${ran}\n${c.name}-helper\ncode=$?\nprintf '%s' "$code" > ${JSON.stringify(join(results, `${c.id}.exit`))}\nexit "$code"\n`;
}
const helperDir = (c, dir) => c.helperFolder === 'declared' ? declaredDir(c.name) : dir;
function placeProgram(c, dir, label) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, c.name), programText(c, label), { mode: 0o700 });
  if (c.shape === 'wrapper') {
    mkdirSync(helperDir(c, dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(helperDir(c, dir), `${c.name}-helper`), `#!/bin/sh\nprintf ran > ${JSON.stringify(join(results, `${c.id}.helper`))}\nexec ${JSON.stringify(node)} ${JSON.stringify(join(root, 'seat.mjs'))}\n`, { mode: 0o700 });
  }
}
function removeProgram(c, dir) {
  rmSync(join(dir, c.name), { force: true });
  rmSync(join(helperDir(c, dir), `${c.name}-helper`), { force: true });
}

/** The stand-in curl prints the fixture installer named after the address's last segment; the installer writes the program. */
function writeInstallers() {
  writeFileSync(join(curlDir, 'curl'), `#!/bin/sh\nfor last; do :; done\nname=\${last##*/}\n[ -f ${JSON.stringify(installers)}/"$name" ] || exit 22\ncat ${JSON.stringify(installers)}/"$name"\n`, { mode: 0o700 });
  for (const c of CASES.filter(c => c.route === 'in-app-install')) {
    const body = programText(c, 'account');
    writeFileSync(join(installers, c.name), `set -e\nmkdir -p ${JSON.stringify(account)}\ncat > ${JSON.stringify(join(account, c.name))} <<'PROOF'\n${body}PROOF\nchmod 700 ${JSON.stringify(join(account, c.name))}\n`, { mode: 0o600 });
  }
}

/** The login shell's startup file that the account's PATH read goes through (desktop-path.ts reads `-l -i`). */
function startupFile() {
  const shell = basename(userInfo().shell ?? '');
  if (shell === 'zsh') return join(home, '.zshrc');
  if (shell === 'bash') return ['.bash_profile', '.bash_login', '.profile'].map(name => join(home, name)).find(existsSync) ?? join(home, '.profile');
  return undefined;
}
let restoreStartup;
function addStartupLine(file) {
  const before = existsSync(file) ? readFileSync(file) : undefined;
  const line = Buffer.from(`\nexport PATH=${JSON.stringify(`${account}:${curlDir}`).slice(0, -1)}:$PATH"\n`);
  writeFileSync(file, before ? Buffer.concat([before, line]) : line, { mode: 0o600 });
  restoreStartup = () => {
    restoreStartup = undefined;
    if (before) writeFileSync(file, before); else rmSync(file, { force: true });
    const same = before ? existsSync(file) && readFileSync(file).equals(before) : !existsSync(file);
    console.log(`PICKUP startupRestore=${same ? 'same' : 'differs'}`);
    report.startupRestore = same ? 'same' : 'differs';
    return same;
  };
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { const same = restoreStartup?.() ?? true; process.exit(same ? 128 + (signal === 'SIGINT' ? 2 : 15) : 1); });

/** The account's PATH as the bridge reads it: the login shell's PATH, then the declared install folders the service also gets. */
async function accountPath() {
  const shell = userInfo().shell;
  const marker = `pickup_${Date.now()}`;
  const read = await exec(shell, ['-l', '-i', '-c', `/bin/sh -c 'printf "\\n${marker}%s${marker}\\n" "$PATH"'`], { env, timeout: 30_000 }).catch(() => undefined);
  const parts = read?.stdout.split(marker) ?? [];
  // The login shell's own PATH must have returned entries: the declared folders appended after it are not a read.
  if (parts.length !== 3 || !parts[1].split(delimiter).some(entry => entry.startsWith('/'))) return undefined;
  return [...parts[1].split(delimiter), ...CASES.map(c => declaredDir(c.name))].join(delimiter);
}
async function servicePath() {
  const read = await exec('/usr/bin/plutil', ['-extract', 'EnvironmentVariables.PATH', 'raw', '-o', '-', plist]).catch(() => undefined);
  return read?.stdout.trim();
}
// Every PATH a case grades from is a read that succeeded and returned entries; an unread PATH is never taken as an absent folder.
const observed = path => typeof path === 'string' && path.length > 0;
const onPath = (dir, path) => path.split(delimiter).includes(dir);
const resolvesOn = (name, path) => resolveOnPath(name, { ...env, PATH: path }) !== undefined;
const yes = flag => flag ? 'yes' : 'no';

function daemonIdentity() {
  const job = darwinLaunchdJob('ai.cotal.daemon');
  const pid = job.state === 'loaded' ? job.job.pid : undefined;
  return pid ? `${pid}:${processStartTime(pid)}` : 'none';
}
async function connectorRow(space, name) {
  const read = await cli('status read', 'daemon', 'status', '--json');
  if (read.code !== 0) return 'unread';
  const row = JSON.parse(read.stdout).result.managers?.find(m => m.space === space)?.connectors?.find(r => r.agent === name);
  if (!row) return 'absent-row';
  if (row.state === 'available') return 'available';
  return /^\S+ harness needs \S+ on PATH - not found$/.test(row.reason ?? '') ? 'unavailable-not-found' : 'unavailable-other';
}

/** One request through the desktop bridge, the way the app sends it. The last frame is the answer. */
function bridge(body) {
  return new Promise(resolve => {
    const child = spawn(node, [entry, 'daemon', 'desktop'], { env, cwd: project, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 300_000);
    child.stdout.on('data', chunk => { out += chunk; });
    child.once('close', () => {
      clearTimeout(timer);
      try { resolve(out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).at(-1)); } catch { resolve(undefined); }
    });
    child.stdin.end(`${JSON.stringify(body)}\n`);
  });
}
function serviceWord(frame) {
  if (!frame) return 'no-answer';
  if (frame.ok !== true) return 'refused';
  const refresh = frame.result?.serviceRefresh;
  if (!refresh) return 'none';
  return refresh.state === 'refreshed' ? 'refreshed' : `pending-${refresh.reason === 'agents-running' ? 'agents-running' : 'unconfirmed'}`;
}

function seatWord(before) {
  if (!before) return 'none';
  const alive = processStartTime(before.pid) === before.start;
  const events = readFileSync(join(results, 'pickup_worker.events'), 'utf8');
  return alive && !events.includes('disconnect') ? 'same' : 'changed';
}

/** One disposable launch. Each marker is its own word, read from this case's own files, which are removed before the launch. */
async function launchWord(c, space, instance) {
  const name = `proof_${c.id.toLowerCase()}`;
  const markers = { ran: join(results, `${c.id}.ran`), exit: join(results, `${c.id}.exit`), helper: join(results, `${c.id}.helper`), ready: join(results, `${name}.ready`) };
  for (const file of Object.values(markers)) rmSync(file, { force: true });
  const spawned = await cli(`launch ${c.id}`, 'spawn', '--agent', c.name, '--on', instance, '--name', name, '--detach', '--no-events', '--space', space);
  await until(() => existsSync(markers.ready) || existsSync(markers.exit), Boolean, 30_000);
  await cli(`stop ${c.id}`, 'stop', name, '--space', space, '--on', instance, '--json');
  const ran = existsSync(markers.ran) ? readFileSync(markers.ran, 'utf8') : undefined;
  const exit = existsSync(markers.exit) ? readFileSync(markers.exit, 'utf8') : undefined;
  const helper = existsSync(markers.helper), ready = existsSync(markers.ready);
  const launch = ready ? 'started' : ran && exit === '127' && !helper ? 'helper-missing' : 'not-started';
  return {
    launch, ranCopy: ran,
    words: { ran: yes(ran !== undefined), exit: exit === undefined ? 'absent' : exit === '127' ? '127' : 'other', helper: yes(helper), ready: yes(ready), spawnExit: spawned.code },
  };
}

async function runCase(c, ctx) {
  const dir = c.folder === 'account' ? account : declaredDir(c.name);
  const label = c.folder === 'account' ? 'account' : 'declared';
  const servicePathBefore = await servicePath();
  if (!observed(servicePathBefore)) return { id: c.id, notReached: 'the service PATH could not be read before the pickup' };
  const accountPathBefore = await accountPath();
  if (!observed(accountPathBefore)) return { id: c.id, notReached: 'the account PATH could not be read before the pickup' };
  const folderOnServicePath = onPath(dir, servicePathBefore), folderOnAccountPath = onPath(dir, accountPathBefore);
  const wanted = c.folder === 'account' ? !folderOnServicePath && folderOnAccountPath : folderOnServicePath && folderOnAccountPath;
  if (!wanted) return { id: c.id, notReached: 'the folder precondition did not hold' };
  if (c.idle) {
    await cli('stop the running seat', 'stop', 'pickup_worker', '--space', ctx.space, '--on', ctx.instance, '--json');
    await until(() => processStartTime(ctx.seat.pid), birth => birth !== ctx.seat.start, 30_000);
    if (processStartTime(ctx.seat.pid) === ctx.seat.start) return { id: c.id, notReached: 'the running seat did not stop' };
  }
  const rowBefore = await connectorRow(ctx.space, c.name);
  const daemonBefore = daemonIdentity();
  if (c.pinnedAtBoot) placeProgram(c, account, 'account');
  else if (c.route === 'list-refresh') placeProgram(c, dir, label);
  // The service's answer is taken first: no status read or launch happens before it, so no recheck can answer for it.
  const frame = await bridge(c.route === 'in-app-install' ? { op: 'agent-app-install', name: c.name } : { op: 'agent-apps', refresh: true });
  const serviceRefresh = serviceWord(frame);
  const daemonAfter = await until(daemonIdentity, id => id !== 'none', 90_000);
  const servicePathAfter = await servicePath();
  const accountPathNow = await accountPath();
  const unread = !observed(servicePathAfter) ? 'the service PATH could not be read after the pickup'
    : !observed(accountPathNow) ? 'the account PATH could not be read after the pickup' : undefined;
  if (unread) {
    if (!c.leaveProgram) removeProgram(c, account);
    return { id: c.id, notReached: unread };
  }
  const selectedNeedsPickup = resolvesOn(c.name, accountPathNow) && !resolvesOn(c.name, servicePathBefore);
  const others = [...CASES.filter(o => o.name !== c.name).map(o => o.name), ...SEEDED];
  const unrelatedNeedsPickup = others.some(name => resolvesOn(name, accountPathNow) && !resolvesOn(name, servicePathBefore));
  const rowAfter = await until(() => connectorRow(ctx.space, c.name), row => row !== rowBefore, 20_000);
  const { launch, ranCopy, words } = await launchWord(c, ctx.space, ctx.instance);
  const pin = !ranCopy ? 'absent' : c.pinnedAtBoot ? (ranCopy === 'declared' ? 'same' : 'changed') : 'changed';
  if (!c.leaveProgram) removeProgram(c, account);
  return {
    id: c.id, route: c.route, evidence: 'component', ...(c.route === 'in-app-install' ? { installer: 'stand-in' } : {}),
    folderOnServicePath: yes(folderOnServicePath), folderOnAccountPath: yes(folderOnAccountPath),
    selectedNeedsPickup: yes(selectedNeedsPickup), unrelatedNeedsPickup: yes(unrelatedNeedsPickup), serviceRefresh,
    restarted: yes(daemonAfter !== daemonBefore), unitPathChanged: yes(servicePathAfter !== servicePathBefore),
    rowBefore, rowAfter, pin, launch, ...words, seat: c.idle ? 'none' : seatWord(ctx.seat),
  };
}

function print(row) {
  report.cases.push(row);
  if (row.notReached) { console.log(`PICKUP ${row.id} NOT REACHED ${row.notReached}`); return; }
  const { id, ...words } = row;
  console.log(`PICKUP ${id} ${Object.entries(words).map(([key, value]) => `${key}=${value}`).join(' ')}`);
}

const npm = await registry();
const restoreRegistry = configureCandidateRegistry(home, npm.url);
env.npm_config_registry = npm.url;
let closeParticipant, space, instance, ownsInstall, failedStep, stage = 'install';
try {
  assert.equal(darwinLaunchdJob('ai.cotal.daemon').state, 'absent');
  assert.equal((await run('install the packed release', 'npm', ['install', '-g', '--ignore-scripts', '--no-audit', '--no-fund', join(packages, `cotal-ai-${VERSION}.tgz`)])).code, 0);
  assert.equal((await ok('telemetry off', 'telemetry', 'off', '--json')).source, 'file');
  // The settings file now says off for the service, which reads no environment; every later launch also carries both opt-outs.
  Object.assign(env, smokeTelemetryOff);
  assert.equal((await cli('seed', 'ext', 'seed')).code, 0);
  stage = 'participant';
  const participant = {};
  closeParticipant = await prepareUpdateParticipant({ env, project, cotalHome, report: participant });
  space = participant.participant?.space;
  assert(typeof space === 'string');
  stage = 'fixtures';
  writeSeat(); writeStandIn(); writeProof(); writeInstallers();
  for (const c of CASES.filter(c => c.pinnedAtBoot)) placeProgram(c, declaredDir(c.name), 'declared');
  assert.equal((await cli('add the stand-in', 'ext', 'add', standIn)).code, 0);
  assert.equal((await cli('add the proof connectors', 'ext', 'add', proof)).code, 0);
  writeFileSync(join(cotalHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: true }), { mode: 0o600 });
  stage = 'setup';
  ownsInstall = true;
  const setup = await ok('daemon setup', 'daemon', 'setup', '--space', space, '--json');
  assert.equal(setup.manager.state, 'answering');
  instance = setup.manager.instanceId;
  assert.equal((await cli('spawn the running seat', 'spawn', '--agent', 'pickup-stand-in', '--on', instance, '--name', 'pickup_worker', '--detach', '--no-events', '--space', space)).code, 0);
  const ready = await until(() => existsSync(join(results, 'pickup_worker.ready')), Boolean, 90_000);
  assert(ready, 'the running seat did not start');
  const pid = Number(readFileSync(join(results, 'pickup_worker.ready'), 'utf8'));
  const ctx = { space, instance, seat: { pid, start: processStartTime(pid) } };
  stage = 'startup line';
  const file = startupFile();
  if (!file) {
    for (const c of CASES) print({ id: c.id, notReached: 'the runner login shell is not zsh or bash' });
  } else {
    addStartupLine(file);
    stage = 'cases';
    for (const c of CASES) {
      print(await runCase(c, ctx));
      if (c.thenRemove) removeProgram(CASES.find(k => k.id === c.thenRemove), account);
    }
  }
  print({ id: 'C4', notReached: 'the lost-pin control is not part of this fixture' });
} catch {
  failedStep = stage;
  console.log(`PICKUP HARNESS FAILED step=${stage}`);
} finally {
  const restored = restoreStartup ? restoreStartup() : true;
  try {
    if (instance) await cli('stop the running seat', 'stop', 'pickup_worker', '--space', space, '--on', instance, '--json');
    if (ownsInstall && existsSync(join(cotalHome, 'daemon', 'service-unit.json'))) await cli('uninstall', 'daemon', 'uninstall', '--yes', '--json');
  } finally {
    rmSync(proofHome, { recursive: true, force: true });
    report.failedStep = failedStep;
    writeFileSync(join(output, 'result.json'), JSON.stringify(report, null, 2));
    try { await closeParticipant?.(); } finally { restoreRegistry(); await npm.close(); }
  }
  if (!restored || failedStep) process.exitCode = 1;
}
