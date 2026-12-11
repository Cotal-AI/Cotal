/** Updates from a real published release with two running agents under its hosted Manager, on a
 *  disposable machine (Linux, a systemd user manager and a private home). Test-only.
 *
 *  node --import tsx scripts/old-release-update-rig.mjs --cell <A|B|C|D> --source 0.192.0 \
 *    --candidate <dir from `node scripts/automatic-update-platform-baseline.mjs --pack <dir> --version B`> \
 *    --output <evidence dir> [--exchange answering|stalled]
 *
 *  A, B: "a checkout-shaped CLI on 0.192.0". The published tarball, installed with npm, then laid out
 *  the way 0.192.0 recognises a source checkout (seed/paths.ts:122-127): its package moved to
 *  `<dir>/bin` beside an empty `pnpm-workspace.yaml`, and run as `node <dir>/bin/dist/cotal.js`.
 *  This stands in for the checkout CLI until the reporting Mac's own `cotal` is known.
 *  C: `npm i -g` of the candidate over the running source, then `cotal update` on the new code.
 *  D: a plain `npm i -g` of the source (staged on Linux and macOS), then `cotal update --self`.
 *  The rig refuses to run unless COTAL_DISPOSABLE_MACHINE=1 and the account has no ~/.cotal yet: the systemd
 *  user service it installs runs with the account's real HOME, so the account itself must be disposable. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isMainEntry } from './main-entry.mjs';
import { candidateRegistry, configureCandidateRegistry } from './automatic-update-platform-baseline.mjs';

const BUDGET_MS = 120_000;
const exchangeSentence = 'did not answer the continuity exchange';
const promptLine = 'Stop these agents and continue the update? [y/N]';

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    assert(argv[i].startsWith('--') && argv[i + 1] !== undefined, 'use --name value arguments');
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

/** The lines of `text` that are `expected`, in that order, each after the one before. */
export function linesInOrder(text, expected) {
  let at = 0;
  for (const line of expected) {
    const found = text.indexOf(line, at);
    if (found < 0) return { ok: false, missing: line, after: text.slice(at, at + 400) };
    at = found + line.length;
  }
  return { ok: true };
}

export async function runCell(options) {
  assert.equal(process.env.COTAL_DISPOSABLE_MACHINE, '1', 'REFUSED: this rig installs a native user service; run it only on a disposable machine with COTAL_DISPOSABLE_MACHINE=1');
  assert.equal(process.platform, 'linux', 'the rig drives a systemd user service; it runs on Linux only');
  assert(process.getuid() > 0, 'run as an ordinary user, not root');
  const cell = options.cell;
  assert(['A', 'B', 'C', 'D'].includes(cell), '--cell must be A, B, C or D');
  const source = options.source ?? '0.192.0';
  assert.match(source, /^\d+\.\d+\.\d+$/);
  const exchangeMode = options.exchange ?? 'answering';
  assert(['answering', 'stalled'].includes(exchangeMode), '--exchange must be answering or stalled');
  const output = resolve(options.output ?? join(tmpdir(), 'old-release-update-evidence'));
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const id = `old-release-${source}-cell-${cell}-${exchangeMode}`;
  // The user service reads the account's real HOME, so the CLI must use the same one.
  const home = homedir();
  assert(!existsSync(join(home, '.cotal')) && !existsSync(join(home, '.config/cotal')), 'REFUSED: this account already has Cotal state; use a fresh disposable account');
  const root = mkdtempSync(join(tmpdir(), 'cotal-old-release-'));
  const prefix = join(root, 'prefix'), project = join(root, 'project');
  for (const dir of [prefix, project, join(home, '.cotal'), join(root, 'tmp')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    TMPDIR: join(root, 'tmp'), COTAL_HOME: join(home, '.cotal'), XDG_CONFIG_HOME: join(home, '.config'),
    npm_config_prefix: prefix, npm_config_cache: join(root, 'npm-cache'), DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off', NO_COLOR: '1' };
  const report = { id, cell, source, exchangeMode, root, calls: [], checks: [], startedAt: new Date().toISOString() };
  const transcript = [];
  const save = () => writeFileSync(join(output, `${id}.json`), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  const check = (name, passed, observed) => { report.checks.push({ name, passed, ...(passed ? {} : { observed }) }); console.log(`${passed ? '  ✓' : '  ✗ FAIL:'} ${name}`); };

  // A prompt needs a terminal (0.192.0 update-entry.ts:727), so a call that answers one runs under `script`.
  function call(label, file, argv, { timeout = 300_000, input, answer, callEnv = env } = {}) {
    return new Promise(done => {
      const started = Date.now();
      const quoted = [file, ...argv].map(value => `'${String(value).replaceAll("'", "'\\''")}'`).join(' ');
      const child = answer
        ? spawn('script', ['-q', '-e', '-c', quoted, '/dev/null'], { cwd: project, env: callEnv, stdio: ['pipe', 'pipe', 'pipe'] })
        : spawn(file, argv, { cwd: project, env: callEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '', answered = false;
      const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
      child.stdout.on('data', bytes => {
        stdout += bytes;
        if (answer && !answered && stdout.includes(answer.when)) {
          answered = true;
          report.promptSeenAt = Date.now();
          setTimeout(() => { report.promptAnsweredAt = Date.now(); child.stdin.write(answer.with); }, answer.afterMs);
        }
      });
      child.stderr.on('data', bytes => { stderr += bytes; });
      if (input !== undefined) child.stdin.end(input);
      child.once('close', (exit, signal) => {
        clearTimeout(timer);
        const row = { label, argv, exit, signal, elapsedMs: Date.now() - started, stdout, stderr };
        report.calls.push(row);
        transcript.push(`$ ${label}: ${[file, ...argv].join(' ')}\n${stdout}${stderr}[exit ${exit}${signal ? ` ${signal}` : ''}, ${row.elapsedMs} ms]\n`);
        writeFileSync(join(output, `${id}.log`), transcript.join('\n'), { mode: 0o600 });
        done(row);
      });
    });
  }
  const ok = (row, what) => { assert.equal(row.exit, 0, `${what}: ${row.stdout}${row.stderr}`); return row; };

  let cleanup = [];
  try {
    // The published source, with npm's own integrity check against the registry's record.
    const sourceInstall = ok(await call('install published source', 'npm', ['install', '-g', '--prefix', prefix, `cotal-ai@${source}`, '--no-audit', '--no-fund']), 'source install');
    report.sourceInstall = { exit: sourceInstall.exit };
    const installed = join(prefix, 'lib/node_modules/cotal-ai');
    assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version, source);
    let cli;
    if (cell === 'A' || cell === 'B') {
      const checkout = join(root, 'checkout');
      mkdirSync(checkout, { mode: 0o700 });
      cpSync(installed, join(checkout, 'bin'), { recursive: true, verbatimSymlinks: true });
      writeFileSync(join(checkout, 'pnpm-workspace.yaml'), 'packages: []\n');
      cli = join(checkout, 'bin/dist/cotal.js');
      report.launchShape = 'checkout-shaped CLI on the published release bytes (stand-in for a source checkout)';
    } else {
      cli = join(installed, 'dist/cotal.js');
      env.PATH = [join(prefix, 'bin'), env.PATH].join(delimiter);
      report.launchShape = 'plain npm -g install, run through its bin launcher';
    }
    const cotal = (label, argv, opts) => cell === 'A' || cell === 'B'
      ? call(label, process.execPath, [cli, ...argv], opts)
      : call(label, join(prefix, 'bin/cotal'), argv, opts);
    // The service keeps only PATH from this run, so the opt-out is saved without the environment's own.
    const { DO_NOT_TRACK: _dnt, COTAL_TELEMETRY: _level, ...trackingEnv } = env;
    ok(await cotal('save telemetry opt-out', ['telemetry', 'off', '--json'], { callEnv: trackingEnv }), 'telemetry');

    // The real space: an auth service, its exchange proxy with a gate, an IdP, and a delivery daemon.
    let gate;
    const { prepareUpdateParticipant } = await import(pathToFileURL(resolve(import.meta.dirname, '../implementations/auth/smoke/update-participant.fixture.ts')).href);
    const closeParticipant = await prepareUpdateParticipant({ env, project, cotalHome: env.COTAL_HOME, report, label: 'old-release',
      exchangeGate: (request, response) => gate ? gate(request, response) : Promise.resolve(false) });
    cleanup.push(closeParticipant);
    const space = report.participant.space;

    // A stand-in connector whose seats are real processes under the hosted Manager.
    const fixture = writeSeatFixture(root, join(installed, 'node_modules/@cotal-ai/core/dist/index.js'), source);
    // Preparation only: a checkout-shaped CLI may write the seed store when told it is a sandbox.
    if (cell === 'A' || cell === 'B') env.COTAL_ALLOW_CHECKOUT_SEED = '1';
    ok(await cotal('seed published connectors', ['ext', 'seed']), 'seed');
    ok(await cotal('register stand-in connector', ['ext', 'add', fixture]), 'stand-in');
    cleanup.push(async () => { rmSync(join(home, '.cotal'), { recursive: true, force: true }); rmSync(join(home, '.config/cotal'), { recursive: true, force: true }); });
    const setup = ok(await cotal('start daemon-hosted Manager', ['daemon', 'setup', '--space', space, '--json']), 'daemon setup');
    cleanup.push(async () => { await cotal('uninstall native service', ['daemon', 'uninstall', '--yes', '--json']); });
    const manager = JSON.parse(setup.stdout).result.manager;
    assert.equal(manager?.state, 'answering', 'the hosted Manager answers before the update');
    report.manager = { instanceId: manager.instanceId };
    if (cell === 'A' || cell === 'B') delete env.COTAL_ALLOW_CHECKOUT_SEED;
    for (const name of ['research', 'research_2']) {
      ok(await cotal(`spawn ${name}`, ['spawn', '--agent', 'upgrade-standin', '--on', manager.instanceId, '--name', name, '--detach', '--no-events', '--space', space]), `spawn ${name}`);
    }
    const seats = async label => {
      const ps = ok(await cotal(label, ['ps', '--on', manager.instanceId, '--space', space, '--json']), label);
      const items = JSON.parse(ps.stdout).result.items ?? [];
      return items.map(item => ({ name: item.identity?.name ?? item.name, pid: item.execution?.pid ?? item.pid ?? null,
        lifecycleUid: item.identity?.lifecycleUid ?? item.lifecycleUid ?? null }))
        .map(seat => ({ ...seat, start: seat.pid ? processStart(seat.pid) : null }));
    };
    const before = await seats('agents before the update');
    report.seatsBefore = before;
    assert.equal(before.length, 2, 'two agents run before the update');
    assert(before.every(seat => seat.pid && seat.start), 'both agents have a live process before the update');
    const sameAgents = after => after.length === 2 && before.every(seat => after.some(row => row.name === seat.name && row.pid === seat.pid && row.start === seat.start && processStart(seat.pid) === seat.start));

    // The candidate built from this tree, served by a registry that also proxies the public one.
    const registry = await candidateRegistry(resolve(options.candidate), 'B', 'https://registry.npmjs.org/');
    cleanup.push(() => registry.close());
    env.npm_config_registry = registry.url;
    const restoreNpmrc = configureCandidateRegistry(home, registry.url);
    cleanup.push(async () => restoreNpmrc());
    report.target = registry.identity.version;

    let exchanges = 0;
    const gateForUpdate = () => {
      exchanges = 0;
      gate = exchangeMode === 'stalled'
        ? async (_request, response) => { exchanges++; await new Promise(done => response.once('close', done)); return true; }
        : async () => { exchanges++; return false; };
    };

    if (cell === 'A' || cell === 'B') {
      // The person answers after the update has spent its shared budget (A), or at once (B).
      // B goes on to reconcile the seed from the checkout-shaped CLI, which needs the sandbox opt-in.
      if (cell === 'B') env.COTAL_ALLOW_CHECKOUT_SEED = '1';
      gateForUpdate();
      const update = await cotal('cotal update --self', ['update', '--self'], { timeout: 600_000,
        answer: { when: promptLine, with: 'y\n', afterMs: cell === 'A' ? BUDGET_MS + 5_000 : 0 } });
      const text = update.stdout + update.stderr;
      report.update = { exit: update.exit, elapsedMs: update.elapsedMs, exchanges };
      gate = async () => false;
      check(`${cell}: the hosted census and the prompt print in the reported order`, linesInOrder(text, [
        `hosted Manager ${space}: instance ${manager.instanceId} answered; 2 seat(s)`,
        `These agents cannot survive this update: ${space}: research (idle`,
        'research_2 (idle',
        promptLine,
      ]).ok, linesInOrder(text, [`hosted Manager ${space}: instance`, 'These agents cannot survive this update', promptLine]));
      if (cell === 'A') {
        check('A: exit 1 with the continuity sentence after a late answer', update.exit === 1 && text.includes('running manager continuity check') && text.includes(exchangeSentence), { exit: update.exit, text: text.slice(-1200) });
        check('A: no retry line, as in the report', !text.includes('is not answering the continuity exchange; retrying'), text.slice(-1200));
        check('A: both agents still run as the same processes', sameAgents(await seats('agents after A')), report);
        check('A: the CLI is still the source release', (await cotal('version after A', ['--version'])).stdout.startsWith(`cotal-ai ${source}`), report.calls.at(-1));
      } else {
        report.observedB = { exit: update.exit, tail: text.slice(-2000) };
        report.observedB.version = (await cotal('version after B', ['--version'])).stdout.trim();
        report.observedB.agents = await seats('agents after B').catch(error => ({ error: error.message }));
        console.log('B recorded:', JSON.stringify({ exit: update.exit, version: report.observedB.version }));
      }
    } else if (cell === 'C') {
      const npmInstall = await call('npm i -g the candidate over the running source', 'npm', ['install', '-g', '--prefix', prefix, `cotal-ai@${report.target}`, '--no-audit', '--no-fund']);
      check('C: npm install exits 0', npmInstall.exit === 0, npmInstall);
      const version = await cotal('version after npm install', ['--version']);
      check('C: cotal --version is the candidate', version.stdout.startsWith(`cotal-ai ${report.target}`), version);
      check('C: both agents still run as the same processes after npm install', sameAgents(await seats('agents after npm install')), report);
      const daemonStatus = await cotal('service status after npm install', ['daemon', 'status', '--json']);
      report.serviceAfterNpm = daemonStatus.stdout;
      check('C: the next cotal command works', (await cotal('next cotal command', ['status', '--json'])).exit === 0, report.calls.at(-1));
      gateForUpdate();
      const reconcile = await cotal('cotal update on the new code', ['update'], { timeout: 600_000 });
      const text = reconcile.stdout + reconcile.stderr;
      report.update = { exit: reconcile.exit, elapsedMs: reconcile.elapsedMs, exchanges };
      gate = async () => false;
      if (exchangeMode === 'answering') {
        check('C answering: cotal update exits 0', reconcile.exit === 0, text.slice(-1500));
      } else {
        // Today this fails after one exchange's own budget. Step 1 changes it to exit 0.
        check('C stalled: cotal update exits 0 with the host stalled', reconcile.exit === 0, { exit: reconcile.exit, elapsedMs: reconcile.elapsedMs, text: text.slice(-1500) });
        check('C stalled: no claim that the update cannot finish', !text.includes(exchangeSentence) && !text.includes('running manager continuity check'), text.slice(-1500));
      }
      check(`C ${exchangeMode}: both agents still run as the same processes`, sameAgents(await seats('agents after cotal update')), report);
    } else {
      gateForUpdate();
      const update = await cotal('cotal update --self', ['update', '--self'], { timeout: 600_000, answer: { when: promptLine, with: 'n\n', afterMs: 0 } });
      const text = update.stdout + update.stderr;
      report.update = { exit: update.exit, elapsedMs: update.elapsedMs, exchanges, prompted: report.promptSeenAt !== undefined };
      gate = async () => false;
      check(`D ${exchangeMode}: no stop prompt`, report.promptSeenAt === undefined, text.slice(-1500));
      check(`D ${exchangeMode}: the staged install line comes first`, text.includes(`installing cotal-ai@${report.target} beside the running version`), text.slice(0, 1500));
      check(`D ${exchangeMode}: exit 0 and activation deferred while agents run`, update.exit === 0 && text.includes('machine daemon activation deferred'), { exit: update.exit, text: text.slice(-1500) });
      check(`D ${exchangeMode}: no continuity failure`, !text.includes(exchangeSentence), text.slice(-1500));
      const version = await cotal('version after D', ['--version']);
      check(`D ${exchangeMode}: cotal --version is the candidate`, version.stdout.startsWith(`cotal-ai ${report.target}`), version);
      check(`D ${exchangeMode}: both agents still run as the same processes`, sameAgents(await seats('agents after D')), report);
      const status = await cotal('service status after D', ['daemon', 'status', '--json']);
      report.serviceAfterUpdate = status.stdout;
      const service = status.exit === 0 ? JSON.parse(status.stdout).result : undefined;
      check(`D ${exchangeMode}: the service stays on the source while agents run, and says why`, service?.version === source && typeof service?.generation?.waiting === 'string', service);
      check(`D ${exchangeMode}: the next cotal command works`, (await cotal('next cotal command', ['status', '--json'])).exit === 0, report.calls.at(-1));
      // The service switches by itself once no agent runs.
      for (const name of ['research', 'research_2']) ok(await cotal(`stop ${name}`, ['stop', name, '--on', manager.instanceId, '--space', space, '--yes']), `stop ${name}`);
      let activated;
      for (let i = 0; i < 120 && !activated; i++) {
        const row = await cotal('service status after the agents end', ['daemon', 'status', '--json']);
        const result = row.exit === 0 ? JSON.parse(row.stdout).result : undefined;
        if (result?.version === report.target && result.state === 'ready') activated = result;
        else await delay(2_000);
      }
      check(`D ${exchangeMode}: the service activates the candidate once no agent runs`, activated !== undefined, report.calls.at(-1));
    }
  } catch (error) {
    report.error = error.stack ?? String(error);
    console.log(`  ✗ FAIL: rig error: ${error.message}`);
  } finally {
    for (const step of cleanup.reverse()) {
      try { await step(); } catch (error) { (report.cleanupErrors ??= []).push(error.message); }
    }
    report.finishedAt = new Date().toISOString();
    report.passed = !report.error && report.checks.every(row => row.passed);
    save();
    if (!report.passed) for (const row of report.calls) console.log(`--- ${row.label} [exit ${row.exit}]\n${row.stdout}${row.stderr}`);
    rmSync(root, { recursive: true, force: true });
  }
  console.log(`OLD RELEASE UPDATE ${id}: ${report.passed ? 'OK' : 'FAILED'} (${report.checks.filter(row => row.passed).length} passed, ${report.checks.filter(row => !row.passed).length} failed)`);
  return report;
}

/** The stand-in connector: each seat is a real process that joins the space through the Manager's
 *  bearer command and stays until it is stopped. */
function writeSeatFixture(root, coreEntry, version) {
  const fixture = join(root, 'seat-fixture');
  mkdirSync(fixture, { mode: 0o700 });
  const core = pathToFileURL(coreEntry).href;
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'cotal-upgrade-native-fixture', version, type: 'module', main: 'index.js', peerDependencies: { '@cotal-ai/core': '*' } }));
  const seat = join(fixture, 'seat.mjs');
  writeFileSync(seat, `import {CotalEndpoint} from ${JSON.stringify(core)};import {readFileSync} from 'node:fs';import {execFile} from 'node:child_process';const e=process.env;const cmd=JSON.parse(e.COTAL_BEARER_CMD);const bearer=()=>new Promise((resolve,reject)=>execFile(cmd[0],cmd.slice(1),(error,stdout)=>error?reject(error):resolve(stdout.trim())));const ep=new CotalEndpoint({space:e.COTAL_SPACE,servers:e.COTAL_SERVERS,bearer,sentinelCreds:readFileSync(e.COTAL_SENTINEL_CREDS,'utf8'),card:{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,name:e.COTAL_NAME,role:'worker',kind:'agent'},lifecycleUid:e.COTAL_LIFECYCLE_UID,channels:[],consume:false,registerPresence:true});ep.on('error',console.error);await ep.start();setInterval(()=>{},1000);for(const s of ['SIGINT','SIGTERM'])process.on(s,()=>ep.stop().finally(()=>process.exit(0)));`);
  writeFileSync(join(fixture, 'index.js'), `import {registry} from '@cotal-ai/core';registry.register({kind:'connector',name:'upgrade-standin',requires:['node'],buildLaunch:o=>({command:process.execPath,args:[${JSON.stringify(seat)}],env:{...process.env,COTAL_SPACE:o.space,COTAL_SERVERS:String(o.servers),COTAL_OWNER:o.userAuth.owner,COTAL_ACTOR:o.userAuth.actor,COTAL_SENTINEL_CREDS:o.userAuth.sentinelCredsPath,COTAL_BEARER_CMD:JSON.stringify(o.userAuth.bearerCmd),COTAL_NAME:o.name,COTAL_LIFECYCLE_UID:String(o.lifecycleUid)}})});`);
  return fixture;
}

function processStart(pid) {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19]; } catch { return null; }
}

if (isMainEntry(import.meta.url)) {
  const report = await runCell(args(process.argv.slice(2)));
  process.exitCode = report.passed ? 0 : 1;
}
