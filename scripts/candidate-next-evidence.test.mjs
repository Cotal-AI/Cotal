import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, lstatSync, realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {execFile} from 'node:child_process';
import {captureDaemonDiagnostics} from './daemon-cell-diagnostics.mjs';
import {evaluateManualDaemonState} from './daemon-manual-acceptance.mjs';
import {matchSource16410Refusal, source16410Refusals} from './source-16410-refusal.mjs';
import {candidateSourceIdentity, hostedManagerRestored, intermediateWholeMachine, manualNpmOfflineLaunchPassed, verifyCandidateNextEvidence} from './candidate-next-evidence.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const write = (path, value) => writeFileSync(path, JSON.stringify(value), {mode: 0o600});

test('offline manual npm launch requires success, a stderr remedy, all seven built-ins and a stale runtime refusal', () => {
  const previous = '1.2.2', target = '1.2.3';
  const packages = ['connector-claude-code', 'connector-opencode', 'connector-codex', 'connector-hermes', 'connector-jcode', 'pi', 'web', 'tmux'];
  const extensions = packages.map(name => ({pkg: `@cotal-ai/${name}`, version: name === 'tmux' ? previous : target}));
  const command = {exit: 0, signal: null, timeout: false, stderr: `! Could not reconcile @cotal-ai/tmux@${previous} to ${target} after npm's registry attempts. Run \`cotal update\` when the registry is reachable.\n`};
  const tmux = {name: 'tmux', state: 'installed', package: '@cotal-ai/tmux', reachable: null, error: `@cotal-ai/tmux is ${previous} and this cotal is ${target} - run \`cotal update --self\` to reconcile this installation`};
  const runtimes = {exit: 4, signal: null, timeout: false, stdout: JSON.stringify({result: {items: [tmux]}})};
  const evidence = {command, runtimes, extensions, installedExtensions: extensions};
  assert.equal(manualNpmOfflineLaunchPassed(evidence, previous, target), true);
  for (const changed of [
    {command: {...command, exit: 2}},
    {command: {...command, stdout: command.stderr, stderr: ''}},
    {command: {...command, stderr: command.stderr.replace(/Run.*/, '')}},
    {installedExtensions: extensions.slice(1)},
    {extensions: [{...extensions[0], version: previous}, ...extensions.slice(1)]},
    {runtimes: {...runtimes, stdout: JSON.stringify({result: {items: [{...tmux, error: null}]}})}},
  ]) assert.equal(manualNpmOfflineLaunchPassed({...evidence, ...changed}, previous, target), false);
});

function hostedCapture(output, stage, at, change = () => {}) {
  const evidence = {space: 'proof-space',
    status: {exit: 0, signal: null, timeout: false, stderr: '', stdout: JSON.stringify({result: {state: 'ready', version: '1.2.3', managers: [{space: 'proof-space', state: 'answering', instanceId: 'current-manager'}]}})},
    seats: {exit: 0, signal: null, timeout: false, stderr: '', stdout: JSON.stringify({result: {kind: 'seats', items: [], managers: [{instanceId: 'current-manager', state: 'answered'}]}})}};
  change(evidence);
  const bytes = Buffer.from(JSON.stringify({status: evidence.status, seats: evidence.seats}));
  const artifact = `${stage.replaceAll(' ', '-')}-${Math.random().toString(16).slice(2)}.txt`;
  writeFileSync(join(output, artifact), bytes, {mode: 0o600, flag: 'wx'});
  evidence.commands = {artifact, bytes: bytes.length, sha256: hash(bytes)};
  const calls = [
    {label: `${stage} hosted Manager status`, argv: ['cli', 'daemon', 'status', '--space', evidence.space, '--json'], ...evidence.status},
    {label: `${stage} hosted Manager seats`, argv: ['cli', 'ps', '--on', 'current-manager', '--space', evidence.space, '--json'], ...evidence.seats},
  ].map(call => ({...call, startedAt: at, finishedAt: at}));
  return {evidence, calls, output, target: '1.2.3', stage, after: at, before: at};
}

function archiveHostedObservations(f) {
  const {evidence, output} = f;
  const bytes = Buffer.from(JSON.stringify({status: evidence.status, seats: evidence.seats,
    ...(evidence.observations ? {observations: evidence.observations} : {})}));
  writeFileSync(join(output, evidence.commands.artifact), bytes, {mode: 0o600});
  evidence.commands.bytes = bytes.length;
  evidence.commands.sha256 = hash(bytes);
}

function hostedObservations(attempts = 2, {
  output = realpathSync(mkdtempSync(join(tmpdir(), 'hosted-observations-'))),
  start = Date.parse('2026-11-14T18:00:00.000Z'),
} = {}) {
  const iso = offset => new Date(start + offset).toISOString();
  const f = hostedCapture(output, 'between hops', iso(0));
  const statusCall = f.calls[0], seatsCall = f.calls[1];
  f.evidence.timeoutMs = 180000;
  f.evidence.observationWindow = {startedAt: start, deadline: start + 180000};
  f.evidence.observations = Array.from({length: attempts}, (_, index) => {
    const status = structuredClone(f.evidence.status);
    const retryAfterMs = index === attempts - 1 ? 0 : 1000;
    if (retryAfterMs) {
      const body = JSON.parse(status.stdout);
      body.result.managers[0].state = 'starting';
      body.result.managers[0].reason = '✗ actor cli of owner u_qdvahusrmtf2a7iyw3oyzwk45q is over its limit of 60 connects a minute - retry in 1s - only actor "cli" is limited, not the account\'s other actors';
      status.stdout = JSON.stringify(body);
    }
    return {status, observedAt: start + index * 1100 + 100, retryAfterMs};
  });
  f.calls = f.evidence.observations.map((observation, index) => ({...statusCall, ...observation.status,
    label: `${f.stage} hosted Manager status${index ? ` retry ${index}` : ''}`,
    startedAt: iso(index * 1100), finishedAt: iso(index * 1100 + 100)}));
  const end = attempts * 1100;
  f.calls.push({...seatsCall, startedAt: iso(end), finishedAt: iso(end + 100)});
  f.before = iso(end + 100);
  archiveHostedObservations(f);
  return f;
}

test('hosted observations accept archived single answer and two attempts with the stated 1 s delay', () => {
  for (const attempts of [1, 2]) {
    const f = hostedObservations(attempts);
    const before = JSON.stringify(f);
    assert.deepEqual(hostedManagerRestored(f), {passed: true, space: 'proof-space', instanceId: 'current-manager'});
    assert.equal(JSON.stringify(f), before);
    assert.deepEqual(JSON.parse(readFileSync(join(f.output, f.evidence.commands.artifact))), {
      status: f.evidence.status, seats: f.evidence.seats, observations: f.evidence.observations,
    });
  }
});

test('hosted observations reject a changed STARTING reason even when archive and actual call agree', () => {
  for (const reason of ['unreachable', 'actor manager of owner proof_owner is over its limit of 60 connects a minute - retry in 1s - only actor "cli" is limited, not the account\'s other actors', undefined]) {
    const f = hostedObservations();
    const status = f.evidence.observations[0].status;
    const body = JSON.parse(status.stdout);
    body.result.managers[0].reason = reason;
    status.stdout = f.calls[0].stdout = JSON.stringify(body);
    archiveHostedObservations(f);
    assert.throws(() => hostedManagerRestored(f), /unmeasured hosted Manager STARTING reason/);
  }
});

test('hosted observations require the complete archive and bind every actual status call', () => {
  const cases = [
    ['missing observations', f => { delete f.evidence.observations; }],
    ['missing first refusal', f => { f.evidence.observations.shift(); }],
    ['missing actual call', f => { f.calls.shift(); }],
    ['additional actual call', f => { f.calls.splice(1, 0, structuredClone(f.calls[0])); }],
    ['changed actual reply', f => { f.calls[0].stderr = 'unbound'; }],
    ['changed actual argv', f => { f.calls[0].argv[4] = 'other-space'; }],
    ['missing retry index', f => { f.calls[1].label = `${f.stage} hosted Manager status retry 2`; }],
    ['false stated delay', f => { f.evidence.observations[0].retryAfterMs = 1; }],
    ['final status differs', f => { f.evidence.status.stderr = 'unbound'; }],
  ];
  for (const [name, change] of cases) {
    const f = hostedObservations();
    change(f);
    archiveHostedObservations(f);
    assert.throws(() => hostedManagerRestored(f), assert.AssertionError, name);
  }
  const f = hostedObservations();
  f.evidence.observations[0].observedAt++;
  assert.throws(() => hostedManagerRestored(f), assert.AssertionError, 'archive must retain observation timestamps');
});

test('hosted observations reject early retry, widened deadlines and invalid call or observation timestamps', () => {
  const cases = [
    ['early retry', f => { f.calls[1].startedAt = new Date(f.evidence.observations[0].observedAt + 999).toISOString(); }],
    ['widened timeout', f => { f.evidence.timeoutMs++; f.evidence.observationWindow.deadline++; }],
    ['widened deadline', f => { f.evidence.observationWindow.deadline++; }],
    ['at deadline', f => { f.evidence.observations[1].observedAt = f.evidence.observationWindow.deadline; }],
    ['observation before call finished', f => { f.evidence.observations[0].observedAt--; }],
    ['call before window', f => { f.calls[0].startedAt = new Date(f.evidence.observationWindow.startedAt - 1).toISOString(); }],
    ['reversed first call', f => { f.calls[0].finishedAt = new Date(f.evidence.observationWindow.startedAt - 1).toISOString(); }],
    ['invalid first call time', f => { f.calls[0].startedAt = 'invalid'; }],
    ['final call after before', f => { f.before = f.calls[1].startedAt; }],
    ['seats before after', f => { f.calls.at(-1).startedAt = new Date(Date.parse(f.after) - 1).toISOString(); }],
  ];
  for (const [name, change] of cases) {
    const f = hostedObservations();
    change(f);
    archiveHostedObservations(f);
    assert.throws(() => hostedManagerRestored(f), assert.AssertionError, name);
  }
});

test('hosted observations bind the initial refusal to the same after-update time boundary', () => {
  const f = hostedObservations();
  f.after = new Date(f.evidence.observationWindow.startedAt + 1).toISOString();
  assert.throws(() => hostedManagerRestored(f), /predates.*update/);
});

test('hosted Manager helper reopens replies and rejects missing, stale, relabeled and altered receipts', () => {
  const output = realpathSync(mkdtempSync(join(tmpdir(), 'hosted-evidence-')));
  const f = hostedCapture(output, 'between hops', '2026-11-14T18:00:00.000Z');
  assert.deepEqual(hostedManagerRestored(f), {passed: true, space: 'proof-space', instanceId: 'current-manager'});
  for (const change of [
    v => { delete v.evidence; },
    v => { delete v.evidence.commands; },
    v => { v.evidence.commands.artifact = 'missing.txt'; },
    v => { v.evidence.commands.sha256 = '0'.repeat(64); },
    v => { v.evidence.status.stdout = '{}'; },
    v => { v.calls.pop(); },
    v => { v.calls.push(structuredClone(v.calls[0])); },
    v => { v.calls[0].label = 'after update hosted Manager status'; },
    v => { v.calls[0].argv[2] = 'setup'; },
    v => { v.calls[1].argv[3] = 'old-manager'; },
    v => { v.calls[0].stdout = '{}'; },
    v => { v.calls[0].startedAt = '2026-11-14T17:59:59.000Z'; },
    v => { v.calls[1].finishedAt = '2026-11-14T18:00:01.000Z'; },
  ]) {
    const value = structuredClone(f); change(value);
    assert.throws(() => hostedManagerRestored(value));
  }
});

test('hosted Manager helper rejects unknown outcomes, unready Managers and false empty-seat evidence', () => {
  const output = realpathSync(mkdtempSync(join(tmpdir(), 'hosted-state-')));
  for (const change of [
    e => { e.status.exit = 2; },
    e => { e.status.signal = 'SIGTERM'; },
    e => { e.seats.timeout = true; },
    e => { e.seats.exit = null; },
    e => { e.status.stdout = e.status.stdout.replace('ready', 'stopped'); },
    e => { e.status.stdout = e.status.stdout.replace('1.2.3', '1.2.2'); },
    e => { e.status.stdout = e.status.stdout.replace('answering', 'starting'); },
    e => { const v = JSON.parse(e.status.stdout); v.result.managers = []; e.status.stdout = JSON.stringify(v); },
    e => { const v = JSON.parse(e.status.stdout); v.result.managers.push(v.result.managers[0]); e.status.stdout = JSON.stringify(v); },
    e => { const v = JSON.parse(e.seats.stdout); v.result.items = [{name: 'upgrade_proof_worker'}]; e.seats.stdout = JSON.stringify(v); },
    e => { e.seats.stdout = e.seats.stdout.replace('answered', 'unreachable'); },
    e => { e.seats.stdout = e.seats.stdout.replace('current-manager', 'old-manager'); },
    e => { const v = JSON.parse(e.seats.stdout); delete v.result.items; e.seats.stdout = JSON.stringify(v); },
  ]) {
    const value = hostedCapture(output, 'between hops', '2026-11-14T18:00:00.000Z', change);
    let passed = false;
    try { passed = hostedManagerRestored(value).passed; } catch (error) { assert(error instanceof assert.AssertionError); }
    assert.equal(passed, false);
  }
});
function installed() {
  const pkg = mkdtempSync(join(tmpdir(), 'candidate-source-'));
  mkdirSync(join(pkg, 'dist'), {mode: 0o700});
  const cli = join(pkg, 'dist/cotal.js');
  write(join(pkg, 'package.json'), {name: 'cotal-ai', version: '1.2.3'});
  writeFileSync(cli, '// synthetic candidate A entry\n', {mode: 0o600});
  const files = Object.fromEntries(['package.json', 'dist/cotal.js'].map(name => [name, hash(readFileSync(join(pkg, name)))]));
  const loadedRoot = join(pkg, 'node_modules/@cotal-ai/cli');
  mkdirSync(join(loadedRoot, 'dist'), {recursive: true, mode: 0o700});
  write(join(loadedRoot, 'package.json'), {name: '@cotal-ai/cli', version: '1.2.3', type: 'module', exports: {'./update': {import: './dist/update.js'}}});
  writeFileSync(join(loadedRoot, 'dist/update.js'), 'export const synthetic = true;\n', {mode: 0o600});
  const loadedFiles = Object.fromEntries(['package.json', 'dist/update.js'].map(name => [name, hash(readFileSync(join(loadedRoot, name)))]));
  return {pkg, cli, argv: [cli, 'update', '--self'], identity: {sourceVersion: '1.2.3', sourcePackages: [{name: 'cotal-ai', files}, {name: '@cotal-ai/cli', files: loadedFiles}]}};
}
test('candidate source binds real installed package, entry, version and argv without changing bytes', () => {
  const f = installed();
  const before = ['package.json', 'dist/cotal.js'].map(name => readFileSync(join(f.pkg, name)));
  assert.deepEqual(candidateSourceIdentity(f), {path: realpathSync(f.cli), sha256: hash(before[1]), packageSha256: hash(before[0]), name: 'cotal-ai', version: '1.2.3', argv: f.argv, loadedCli: {path: realpathSync(join(f.pkg, 'node_modules/@cotal-ai/cli/dist/update.js')), member: 'dist/update.js', sha256: f.identity.sourcePackages[1].files['dist/update.js'], packageSha256: f.identity.sourcePackages[1].files['package.json'], name: '@cotal-ai/cli', version: '1.2.3'}});
  for (const change of [
    v => { v.identity.sourcePackages[0].files['dist/cotal.js'] = '0'.repeat(64); },
    v => { v.identity.sourcePackages[0].files['package.json'] = '0'.repeat(64); },
    v => { v.identity.sourceVersion = '1.2.2'; },
    v => { v.identity.sourcePackages = []; },
    v => { v.identity.sourcePackages.pop(); },
    v => { v.identity.sourcePackages[1].files['package.json'] = 'bad'; },
    v => { v.identity.sourcePackages[1].files['dist/update.js'] = 'bad'; },
    v => { v.argv = [f.cli, 'update']; },
  ]) {
    const value = structuredClone(f); change(value);
    assert.throws(() => candidateSourceIdentity(value));
  }
  assert.deepEqual(['package.json', 'dist/cotal.js'].map(name => readFileSync(join(f.pkg, name))), before);
});

// Real filesystem/socket/process capture, but synthetic supervisor and public CLI replies.
// No native service or published archive acceptance is claimed by this fixture.
async function capture(t, {recovery, stage = 'between-hops'} = {}) {
  assert.equal(process.platform, 'linux');
  const temporaryHome = mkdtempSync(join(tmpdir(), 'candidate-state-'));
  const home = realpathSync(temporaryHome);
  const dirs = Object.fromEntries(['output', 'cotalHome', 'daemonHome', 'config', 'pkg', 'globalRoot', 'tmp'].map(key => [key, join(home, key)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, {mode: 0o700});
  const socketPath = join(temporaryHome, 'daemon.sock');
  const server = createServer(peer => peer.destroy());
  server.listen(socketPath); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const socket = lstatSync(socketPath);
  const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8');
  const start = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
  write(join(dirs.pkg, 'package.json'), {name: 'cotal-ai', version: '1.2.3'});
  write(join(dirs.daemonHome, 'daemon.lock'), {pid: process.pid, start, socket: {path: join(home, 'daemon.sock'), dev: socket.dev, ino: socket.ino}});
  if (recovery !== undefined) write(join(dirs.cotalHome, 'update-recovery.json'), recovery);
  const run = (stdout, bounds) => new Promise(resolve => {
    execFile(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(stdout)})`], {cwd: home, env: {PATH: '/usr/bin:/bin', HOME: home, COTAL_HOME: dirs.cotalHome, XDG_CONFIG_HOME: dirs.config, TMPDIR: dirs.tmp}, timeout: bounds.timeoutMs, maxBuffer: bounds.maxBuffer, encoding: 'utf8'}, (error, stdout, stderr) => resolve({exit: error ? error.code : 0, stdout, stderr}));
  });
  const diagnostics = await captureDaemonDiagnostics({...dirs, home, platform: 'linux', id: 'candidate', stage, startedAt: new Date().toISOString(), plan: {globalRoot: dirs.globalRoot, unit: 'cotal-daemon.service'}, run: (_file, _args, bounds) => run(`LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=${process.pid}\n`, bounds), daemonStatus: bounds => run(JSON.stringify({result: {state: 'ready', pid: process.pid, version: '1.2.3'}}), bounds)});
  return {diagnostics, output: dirs.output, target: '1.2.3', platform: 'linux', status: {exit: 0, stdout: JSON.stringify({result: {state: 'ready', version: '1.2.3', update: {lastResult: 'completed', restartEvidence: {prepared: false}}}})}, updateCheck: {exit: 0, timeout: false, signal: null}};
}
test('intermediate capture requires ready A, no pause, clear fence and successful public update check', async t => {
  const f = await capture(t);
  const before = JSON.stringify(f);
  assert.equal(evaluateManualDaemonState({...f, diagnostics: {...f.diagnostics, stage: 'after-update'}}).passed, true);
  assert.equal(intermediateWholeMachine(f).passed, true);
  for (const change of [
    v => { v.status = undefined; },
    v => { v.status.exit = 1; },
    v => { v.status.stdout = JSON.stringify({result: {state: 'stopped', version: '1.2.3'}}); },
    v => { v.status.stdout = v.status.stdout.replace('1.2.3', '1.2.2'); },
    v => { v.status.stdout = v.status.stdout.replace('completed', 'paused'); },
    v => { v.status.stdout = v.status.stdout.replace('false', 'true'); },
    v => { v.status.stdout = JSON.stringify({result: {state: 'ready', version: '1.2.3', update: {lastResult: 'completed'}}}); },
    v => { v.updateCheck = undefined; },
    v => { v.updateCheck.exit = 1; },
    v => { v.updateCheck.timeout = true; },
    v => { v.updateCheck.signal = 'SIGTERM'; },
    v => { v.diagnostics.observations = v.diagnostics.observations.filter(row => row.kind !== 'daemon-status'); },
  ]) {
    const value = structuredClone(f); change(value);
    assert.equal(intermediateWholeMachine(value).passed, false);
  }
  assert.equal(JSON.stringify(f), before);
});
test('intermediate capture fails closed on real archived unresolved recovery', async t => {
  assert.equal(intermediateWholeMachine(await capture(t, {recovery: {phase: 'paused'}})).passed, false);
});
test('hosted consent chain requires both timed Manager stages and exact first-hop consent', async t => {
  const f = await capture(t, {stage: 'after-update'}), source = installed();
  const at = f.diagnostics.capturedAt;
  const pair = {...source.identity, source: 'synthetic-sha', sourceManifestSha256: 'source-manifest', targetManifestSha256: 'target-manifest', targetVersion: '1.2.3'};
  const contract = source16410Refusals.find(row => row.platform === 'linux' && row.layout === 'npm');
  const firstUpdate = {exit: 2, signal: null, timeout: false,
    stdout: 'this 0.164.10 process remains loaded until the verified global copy takes over\n'
      + 'machine daemon: waiting up to 120s for Cotal 1.2.3 and its hosted Managers before the continuity check\n'
      + '✓ cotal-ai@1.2.3 installed globally and reconciled\n', stderr: contract.trailer};
  const secondUpdate = {exit: 0, signal: null, timeout: false, stdout: '', stderr: ''};
  const middle = hostedCapture(f.output, 'between hops', at);
  const last = hostedCapture(f.output, 'after update', at);
  const bytes = Buffer.from(JSON.stringify({status: f.status, updateCheck: f.updateCheck}));
  const commands = {artifact: 'hosted-between-hop-commands.txt', bytes: bytes.length, sha256: hash(bytes)};
  writeFileSync(join(f.output, commands.artifact), bytes, {mode: 0o600});
  const agentBefore = JSON.stringify({result: {kind: 'seats', items: [{name: 'upgrade_proof_worker'}], managers: [{instanceId: 'initial-manager', state: 'answered'}]}});
  const report = {candidateNext: pair, candidateSourceInvocation: candidateSourceIdentity(source), source: '0.164.10', target: '1.2.3', agentHost: 'daemon', agentBefore,
    participant: {space: 'proof-space'}, managerHost: {mode: 'daemon-hosted', space: 'proof-space', instanceId: 'initial-manager'},
    calls: [
      {label: 'confirm daemon-hosted seat', argv: [source.cli, 'ps', '--on', 'initial-manager', '--space', 'proof-space', '--json'], exit: 0, signal: null, timeout: false, stdout: agentBefore, stderr: '', startedAt: at, finishedAt: at},
      {label: 'upgrade under test', argv: [source.cli, 'update', '--self', '--stop-agents'], ...firstUpdate, startedAt: at, finishedAt: at},
      {label: 'between hops public daemon status', argv: [source.cli, 'daemon', 'status', '--json'], ...f.status, startedAt: at, finishedAt: at},
      {label: 'between hops public update check', argv: [source.cli, 'update', '--check'], ...f.updateCheck, startedAt: at, finishedAt: at},
      ...middle.calls,
      {label: 'candidate second hop under test', argv: source.argv, ...secondUpdate, startedAt: at, finishedAt: at},
      ...last.calls,
    ],
    nextHop: {mode: 'source-0.164.10', finalTargetVersion: '1.2.3',
      firstHop: {update: firstUpdate, refusal: matchSource16410Refusal({platform: 'linux', layout: 'npm', sourceVersion: '0.164.10', targetVersion: '1.2.3', update: firstUpdate})},
      intermediate: {status: f.status, updateCheck: f.updateCheck, commands, hostedManager: middle.evidence},
      secondHop: {update: secondUpdate, hostedManager: last.evidence}},
    daemonDiagnostics: {'between-hops': f.diagnostics, 'after-update': f.diagnostics}};
  const args = {report, cell: {scenario: 'agent-stop-consent', sourceSHA: pair.source, platform: 'linux', channel: 'npm'}, output: f.output, sourceManifestSha256: pair.sourceManifestSha256, targetManifestSha256: pair.targetManifestSha256};
  assert.deepEqual(verifyCandidateNextEvidence(args), {sourceIdentity: true, firstRefusal: true, intermediateWhole: true, nextHopSuccess: true, hostedManagerRestored: true});
  const retryMiddle = hostedObservations(2, {output: f.output, start: Date.parse(at)});
  const retryReport = structuredClone(report);
  retryReport.nextHop.intermediate.hostedManager = retryMiddle.evidence;
  retryReport.calls.splice(4, 2, ...retryMiddle.calls);
  for (const call of retryReport.calls.slice(7)) {
    call.startedAt = retryMiddle.before;
    call.finishedAt = retryMiddle.before;
  }
  assert.deepEqual(verifyCandidateNextEvidence({...args, report: retryReport}), {sourceIdentity: true, firstRefusal: true, intermediateWhole: true, nextHopSuccess: true, hostedManagerRestored: true});
  for (const change of [
    v => { v.calls.splice(5, 0, {label: 'repair installation', argv: ['cli', 'daemon', 'setup']}); },
    v => { v.calls.splice(5, 0, {label: 'unarchived status', argv: ['cli', 'daemon', 'status', '--space', 'proof-space', '--json']}); },
    v => { v.calls.splice(5, 1); },
    v => { v.calls.push(structuredClone(v.calls[4])); },
    v => { v.calls[4].startedAt = new Date(Date.parse(at) - 1).toISOString(); },
  ]) {
    const value = structuredClone(retryReport);
    change(value);
    assert.throws(() => verifyCandidateNextEvidence({...args, report: value}));
  }
  for (const change of [
    v => { v.calls[1].argv.pop(); },
    v => { v.calls[1].argv[0] = 'other-installed-entry'; },
    v => { v.calls.shift(); },
    v => { v.calls.push(structuredClone(v.calls[0])); },
    v => { v.calls[0].exit = 1; },
    v => { v.calls[0].signal = 'SIGTERM'; },
    v => { v.calls[0].timeout = true; },
    v => { v.agentBefore = '{}'; },
    v => { v.calls[0].argv[3] = 'other-manager'; },
    v => { v.calls[0].finishedAt = '2099-01-01T00:00:00.000Z'; },
    v => { v.calls.splice(3, 0, {label: 'repair installation', argv: ['cli', 'daemon', 'setup']}); },
    v => { v.calls.splice(2, 1); },
    v => { delete v.calls[1].startedAt; },
    v => { v.calls[1].startedAt = '2099-01-01T00:00:00.000Z'; },
    v => { delete v.calls[6].finishedAt; },
    v => { v.calls[6].finishedAt = '2000-01-01T00:00:00.000Z'; },
    v => { v.calls[2].startedAt = '2000-01-01T00:00:00.000Z'; },
    v => { v.calls[3].finishedAt = '2000-01-01T00:00:00.000Z'; },
    v => { v.calls[3].finishedAt = '2099-01-01T00:00:00.000Z'; },
    v => { v.calls[2].argv = [source.cli, 'daemon', 'setup', '--json']; },
    v => { v.calls[3].argv = [source.cli, 'update', '--self']; },
    v => { v.calls[2].stdout = '{}'; },
    v => { v.calls[3].stderr = 'different receipt'; },
    v => { v.calls[3].exit = 1; },
    v => { [v.calls[2], v.calls[3]] = [v.calls[3], v.calls[2]]; },
    ...[
      inventory => { inventory.items = []; },
      inventory => { inventory.items.push({name: 'other-worker'}); },
      inventory => { inventory.items[0].name = 'other-worker'; },
      inventory => { inventory.managers[0].state = 'unreachable'; },
      inventory => { inventory.managers[0].instanceId = 'foreign-manager'; },
    ].map(change => v => {
      const inventory = JSON.parse(v.agentBefore); change(inventory.result);
      v.agentBefore = JSON.stringify(inventory); v.calls[0].stdout = v.agentBefore;
    }),
    v => { v.agentHost = 'standalone'; },
    v => { v.participant.space = 'other-space'; },
    v => { delete v.nextHop.intermediate.hostedManager; },
    v => { delete v.nextHop.secondHop.hostedManager; },
    v => { v.nextHop.secondHop.hostedManager.commands.sha256 = '0'.repeat(64); },
    v => { v.calls[4].label = 'relabeled'; },
    v => { v.calls[4].startedAt = '2000-01-01T00:00:00.000Z'; },
    v => { v.calls.at(-1).startedAt = '2000-01-01T00:00:00.000Z'; },
  ]) {
    const value = structuredClone(report); change(value);
    assert.throws(() => verifyCandidateNextEvidence({...args, report: value}));
  }
  for (const stage of ['intermediate', 'secondHop']) {
    const value = structuredClone(report);
    const replacement = hostedCapture(f.output, stage === 'intermediate' ? 'between hops' : 'after update', at, evidence => {
      const inventory = JSON.parse(evidence.seats.stdout);
      inventory.result.items = [{name: 'upgrade_proof_worker'}];
      evidence.seats.stdout = JSON.stringify(inventory);
    });
    value.nextHop[stage].hostedManager = replacement.evidence;
    value.calls = value.calls.map(call => replacement.calls.find(other => other.label === call.label) ?? call);
    const result = verifyCandidateNextEvidence({...args, report: value});
    assert.equal(result.hostedManagerRestored, false);
    assert.equal(result.nextHopSuccess, false);
    assert.equal(result.intermediateWhole, stage !== 'intermediate');
  }
});
test('candidate evidence binds captured artifacts, public command receipts and default measured refusal', async t => {
  const f = await capture(t, {stage: 'after-update'}), source = installed();
  const pair = {...source.identity, source: 'synthetic-sha', sourceManifestSha256: 'source-manifest', targetManifestSha256: 'target-manifest', targetVersion: '1.2.3'};
  const report = {candidateNext: pair, candidateSourceInvocation: candidateSourceIdentity(source), source: '1.2.3', target: '1.2.3', calls: [{label: 'upgrade under test', argv: source.argv, exit: 0, signal: null, timeout: false}], nextHop: {mode: 'candidate', finalTargetVersion: '1.2.3', secondHop: {update: {exit: 0, signal: null, timeout: false}}}, daemonDiagnostics: {'after-update': f.diagnostics}};
  const args = {report, cell: {sourceSHA: pair.source, platform: 'linux', channel: 'npm'}, output: f.output, sourceManifestSha256: pair.sourceManifestSha256, targetManifestSha256: pair.targetManifestSha256};
  const before = JSON.stringify(report);
  assert.deepEqual(verifyCandidateNextEvidence(args), {sourceIdentity: true, firstRefusal: false, intermediateWhole: true, nextHopSuccess: true});
  assert.equal(JSON.stringify(report), before);
  for (const change of [
    v => { v.candidateSourceInvocation.sha256 = 'bad'; },
    v => { v.candidateSourceInvocation.version = '1.2.2'; },
    v => { v.candidateSourceInvocation.argv = ['cli', 'update']; },
    v => { v.candidateSourceInvocation.loadedCli.sha256 = 'bad'; },
    v => { v.candidateSourceInvocation.loadedCli.version = '1.2.2'; },
    v => { v.calls = []; },
    v => { v.calls.push(structuredClone(v.calls[0])); },
    v => { v.calls[0].stdout = 'diverged'; },
    v => { v.calls[0].stderr = 'diverged'; },
    v => { v.calls[0].argv = [source.cli, 'update']; },
    v => { v.calls[0].argv = ['wrong-entry', 'update', '--self']; },
    v => { v.calls[0].exit = 1; },
    v => { v.calls[0].signal = 'SIGTERM'; },
    v => { v.calls[0].timeout = true; },
  ]) { const value = structuredClone(report); change(value); assert.throws(() => verifyCandidateNextEvidence({...args, report: value})); }
  const chain = structuredClone(report);
  chain.source = '0.164.10'; chain.nextHop.mode = 'source-0.164.10';
  chain.calls[0].label = 'candidate second hop under test';
  chain.nextHop.firstHop = {update: {exit: 1, signal: null, timeout: false, stdout: 'synthetic', stderr: ''}, refusal: {passed: true}};
  assert.throws(() => verifyCandidateNextEvidence({...args, report: chain}));
  // Generated measured structure only, never a native original or acceptance claim.
  const measured = source16410Refusals.find(row => row.platform === 'linux' && row.layout === 'npm');
  const update = {exit: 2, signal: null, timeout: false,
    stdout: 'this 0.164.10 process remains loaded until the verified global copy takes over\n'
      + 'machine daemon: waiting up to 120s for Cotal 1.2.3 and its hosted Managers before the continuity check\n'
      + '✓ cotal-ai@1.2.3 installed globally and reconciled\n', stderr: measured.trailer};
  chain.calls[0].startedAt = f.diagnostics.capturedAt;
  chain.calls.push({label: 'upgrade under test', argv: ['synthetic-source-cli', 'update', '--self'], ...update, finishedAt: f.diagnostics.capturedAt});
  chain.nextHop.firstHop = {update, refusal: matchSource16410Refusal({platform: 'linux', layout: 'npm', sourceVersion: '0.164.10', targetVersion: '1.2.3', update})};
  const commandBytes = Buffer.from(JSON.stringify({status: f.status, updateCheck: f.updateCheck}));
  const commands = {artifact: 'between-hop-commands.txt', bytes: commandBytes.length, sha256: hash(commandBytes)};
  writeFileSync(join(f.output, commands.artifact), commandBytes, {mode: 0o600});
  chain.nextHop.intermediate = {status: f.status, updateCheck: f.updateCheck, commands};
  chain.daemonDiagnostics['between-hops'] = f.diagnostics;
  assert.deepEqual(verifyCandidateNextEvidence({...args, report: chain}), {sourceIdentity: true, firstRefusal: true, intermediateWhole: true, nextHopSuccess: true});
  for (const change of [
    v => { v.calls.pop(); },
    v => { v.calls.push(structuredClone(v.calls[1])); },
    v => { v.calls[1].stdout += 'diverged'; },
    v => { v.calls[1].argv = ['synthetic-source-cli', 'update']; },
    v => { v.calls[1].finishedAt = new Date(Date.parse(f.diagnostics.capturedAt) + 1).toISOString(); },
    v => { v.calls[0].startedAt = new Date(Date.parse(f.diagnostics.capturedAt) - 1).toISOString(); },
    v => { delete v.nextHop.intermediate.commands; },
    v => { v.nextHop.intermediate.commands.sha256 = '0'.repeat(64); },
    v => { v.nextHop.intermediate.commands.bytes += 1; },
    v => { v.nextHop.intermediate.status.stdout = v.nextHop.intermediate.status.stdout.replace('completed', 'different embedded result'); },
    v => { v.nextHop.intermediate.updateCheck.exit = 1; },
  ]) {
    const changed = structuredClone(chain); change(changed);
    assert.throws(() => verifyCandidateNextEvidence({...args, report: changed}));
  }
  chain.nextHop.firstHop.update.stderr += 'changed';
  chain.calls[1].stderr = chain.nextHop.firstHop.update.stderr;
  assert.throws(() => verifyCandidateNextEvidence({...args, report: chain}), /terminal refusal/);
  chain.nextHop.firstHop.refusal = {passed: true};
  assert.throws(() => verifyCandidateNextEvidence({...args, report: chain}), /terminal refusal/);

  // Follow-on C actions: self, npm, installer
  for (const followOnAction of ['self', 'npm', 'installer']) {
    const follow = structuredClone(report);
    follow.layout = followOnAction === 'installer' ? 'installer' : 'npm';
    follow.candidateNext.followOnVersion = '1.2.3';
    follow.candidateNext.followOnManifestSha256 = 'follow-on-manifest';
    follow.calls[0].startedAt = f.diagnostics.capturedAt;
    follow.calls[0].finishedAt = f.diagnostics.capturedAt;
    follow.nextHop.intermediate = {status: f.status, updateCheck: f.updateCheck, commands};
    follow.daemonDiagnostics['between-hops'] = f.diagnostics;
    const okCall = {exit: 0, signal: null, timeout: false, stdout: '', stderr: ''};
    follow.nextHop.followOn = {action: followOnAction, targetVersion: '1.2.3', ...(followOnAction === 'npm' ? {npmInstall: okCall} : {}), update: okCall};
    if (followOnAction === 'self') {
      follow.calls.push({label: 'candidate follow-on self update under test', argv: source.argv, ...okCall, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt});
    } else if (followOnAction === 'npm') {
      const bareVersion = {exit: 0, signal: null, timeout: false, stdout: 'cotal-ai 1.2.3\n  Reconciliation pending: Run `cotal update` to reconcile this home\'s extensions.\n', stderr: ''};
      const reconciledVersion = {exit: 0, signal: null, timeout: false, stdout: 'cotal-ai 1.2.3\n', stderr: ''};
      const bareRuntimes = {exit: 0, signal: null, timeout: false, stdout: JSON.stringify({result: {items: [{name: 'tmux', state: 'installed', package: '@cotal-ai/tmux', reachable: null, error: `@cotal-ai/tmux is ${follow.candidateNext.targetVersion} and this cotal is 1.2.3 - run \`cotal update --self\` to reconcile this installation`}]}}), stderr: ''};
      const reconciledRuntimes = {exit: 0, signal: null, timeout: false, stdout: JSON.stringify({result: {items: [{name: 'tmux', state: 'installed', package: '@cotal-ai/tmux', reachable: true, error: null}]}}), stderr: ''};
      const bareDaemonStatus = {exit: 0, signal: null, timeout: false, stdout: JSON.stringify({result: {state: 'ready', version: '1.2.3', pid: process.pid}}), stderr: ''};
      const bareRoute = {name: 'cotal-ai', version: '1.2.3', selectedCliVersion: '1.2.3', packageManagerRecordVersion: '1.2.3', updateRoute: 'in-place'};
      const builtinPkgs = ['connector-claude-code', 'connector-opencode', 'connector-codex', 'connector-hermes', 'connector-jcode', 'pi', 'web'];
      const cExtensions = [{pkg: '@cotal-ai/tmux', version: '1.2.3'}, ...builtinPkgs.map(name => ({pkg: `@cotal-ai/${name}`, version: '1.2.3'}))];
      const bExtensions = cExtensions.map(row => ({...row, version: follow.candidateNext.targetVersion}));
      const offlineLaunch = {...okCall, stderr: `! Could not reconcile @cotal-ai/tmux@${follow.candidateNext.targetVersion} to 1.2.3 after npm's registry attempts. Run \`cotal update\` when the registry is reachable.\n`};
      const offlineRuntimes = {...bareRuntimes, exit: 4};
      const offlineExtensions = [bExtensions[0], ...cExtensions.slice(1)];
      const bareBytes = Buffer.from(JSON.stringify({
        version: bareVersion,
        daemonStatus: bareDaemonStatus,
        runtimes: bareRuntimes,
        route: bareRoute,
        recovery: null,
        extensions: bExtensions,
        installedExtensions: bExtensions,
        launchGateOffline: {
          command: offlineLaunch, runtimes: offlineRuntimes,
          extensions: offlineExtensions, installedExtensions: offlineExtensions,
        },
        launchGateReconcile: {
          command: okCall,
          version: reconciledVersion,
          runtimes: reconciledRuntimes,
          extensions: cExtensions,
          installedExtensions: cExtensions,
        },
        scheduledReconcile: {
          pendingBefore: bareVersion,
          attempt: {version: '1.2.3', failures: 0, result: 'updated to 1.2.3', next: Date.now() + 86400000},
          version: reconciledVersion,
          runtimes: reconciledRuntimes,
          daemonStatus: bareDaemonStatus,
          extensions: cExtensions,
          installedExtensions: cExtensions,
        },
      }));
      writeFileSync(join(f.output, 'bare-manual-npm.txt'), bareBytes, {mode: 0o600});
      follow.nextHop.followOn.bareNpmObservation = {passed: true, commands: {artifact: 'bare-manual-npm.txt', bytes: bareBytes.length, sha256: hash(bareBytes)}};
      follow.calls.push(
        {label: 'manual npm install follow-on target', argv: ['install', '-g', '--prefix', '/prefix', 'cotal-ai@1.2.3'], ...okCall, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
        {label: 'bare manual npm CLI version observation', argv: [source.cli, '--version'], ...bareVersion, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
        {label: 'bare manual npm daemon status', argv: [source.cli, 'daemon', 'status', '--json'], ...bareDaemonStatus, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
        {label: 'bare manual npm launch gate when registry unreachable', argv: [source.cli, 'space', 'forget', 'manual-npm-gate-offline'], ...offlineLaunch, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
        {label: 'bare manual npm runtimes while registry unreachable', argv: [source.cli, 'runtimes', '--json'], ...offlineRuntimes, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
        {label: 'bare manual npm launch gate reconciles official extensions', argv: [source.cli, 'space', 'forget', 'manual-npm-gate-online'], ...okCall, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
        {label: 'reconcile manual npm follow-on target', argv: source.argv, ...okCall, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      );
    } else {
      follow.candidateInstaller = {source: pair.source, sha256: 'installer-hash'};
      follow.calls.push({label: 'candidate follow-on source installer', argv: ['/follow-on/installer.sh', '--version', '1.2.3', '--no-setup', '--no-modify-path'], ...okCall, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt});
    }
    const followArgs = {...args, report: follow, cell: {...args.cell, channel: follow.layout, followOnAction}, followOnManifestSha256: 'follow-on-manifest'};
    assert.deepEqual(verifyCandidateNextEvidence(followArgs), {sourceIdentity: true, firstRefusal: false, intermediateWhole: true, nextHopSuccess: true, followOnSuccess: true, ...(followOnAction === 'npm' ? {bareManualNpm: true} : {})});
    assert.throws(() => verifyCandidateNextEvidence({...followArgs, followOnManifestSha256: 'wrong-manifest'}));
    const missingCall = structuredClone(follow);
    missingCall.calls.pop();
    assert.throws(() => verifyCandidateNextEvidence({...followArgs, report: missingCall}));
    if (followOnAction === 'npm') {
      const silentStale = structuredClone(follow);
      const staleVersion = {exit: 0, signal: null, timeout: false, stdout: 'cotal-ai 1.2.3\n', stderr: ''};
      const staleExtensions = Array.from({length: 8}, (_, i) => ({pkg: `@cotal-ai/ext-${i}`, version: '1.2.2'}));
      const staleDaemonStatus = {exit: 0, signal: null, timeout: false, stdout: JSON.stringify({result: {state: 'ready', version: '1.2.3', pid: process.pid}}), stderr: ''};
      const staleRoute = {name: 'cotal-ai', version: '1.2.3', selectedCliVersion: '1.2.3', packageManagerRecordVersion: '1.2.3', updateRoute: 'in-place'};
      const staleBytes = Buffer.from(JSON.stringify({version: staleVersion, daemonStatus: staleDaemonStatus, route: staleRoute, recovery: null, extensions: staleExtensions, installedExtensions: staleExtensions}));
      writeFileSync(join(f.output, 'stale-manual-npm.txt'), staleBytes, {mode: 0o600});
      silentStale.nextHop.followOn.bareNpmObservation = {passed: false, commands: {artifact: 'stale-manual-npm.txt', bytes: staleBytes.length, sha256: hash(staleBytes)}};
      silentStale.calls.find(row => row.label === 'bare manual npm CLI version observation').stdout = staleVersion.stdout;
      const staleResult = verifyCandidateNextEvidence({...followArgs, report: silentStale});
      assert.equal(staleResult.bareManualNpm, false);
      assert.equal(staleResult.followOnSuccess, false);
      assert.equal(staleResult.nextHopSuccess, false);
    }
  }

  // Stopped-daemon manual-repair cells
  {
    const stopped = structuredClone(report);
    const stopCmd = {exit: 0, signal: null, timeout: false, stdout: '', stderr: ''};
    const stoppedStatus = {exit: 2, signal: null, timeout: false, stdout: '', stderr: 'not running'};
    const stoppedBytes = Buffer.from(JSON.stringify({stopCommand: stopCmd, statusWhileStopped: stoppedStatus}));
    writeFileSync(join(f.output, 'stopped-daemon-before-update.txt'), stoppedBytes, {mode: 0o600});
    stopped.stoppedDaemonBeforeUpdate = {passed: true, unit: 'cotal-daemon.service', stopCommand: stopCmd, statusWhileStopped: stoppedStatus, commands: {artifact: 'stopped-daemon-before-update.txt', bytes: stoppedBytes.length, sha256: hash(stoppedBytes)}};
    stopped.calls = [
      {label: 'stop native daemon before manual repair', argv: ['systemctl', '--user', 'stop', 'cotal-daemon.service'], ...stopCmd, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {label: 'stopped daemon status before manual repair', argv: [source.cli, 'daemon', 'status', '--json'], ...stoppedStatus, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {...stopped.calls[0], startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
    ];
    const stoppedArgs = {...args, report: stopped, cell: {...args.cell, scenario: 'candidate-next-stopped-daemon-self', stoppedDaemonBeforeUpdate: true}};
    assert.deepEqual(verifyCandidateNextEvidence(stoppedArgs), {sourceIdentity: true, firstRefusal: false, intermediateWhole: true, nextHopSuccess: true, stoppedDaemonBeforeUpdate: true});
    const runningBefore = structuredClone(stopped);
    const badStatus = {exit: 0, signal: null, timeout: false, stdout: '{}', stderr: ''};
    const badBytes = Buffer.from(JSON.stringify({stopCommand: stopCmd, statusWhileStopped: badStatus}));
    writeFileSync(join(f.output, 'running-daemon-before-update.txt'), badBytes, {mode: 0o600});
    runningBefore.stoppedDaemonBeforeUpdate.commands = {artifact: 'running-daemon-before-update.txt', bytes: badBytes.length, sha256: hash(badBytes)};
    runningBefore.calls[1].exit = 0;
    runningBefore.calls[1].stdout = '{}';
    runningBefore.calls[1].stderr = '';
    const badResult = verifyCandidateNextEvidence({...stoppedArgs, report: runningBefore});
    assert.equal(badResult.stoppedDaemonBeforeUpdate, false);
    assert.equal(badResult.nextHopSuccess, false);
  }

  // Disabled-daemon manual-update cell
  {
    const disabled = structuredClone(report);
    const disableCmd = {exit: 0, signal: null, timeout: false, stdout: '', stderr: ''};
    const disabledStatus = {exit: 2, signal: null, timeout: false, stdout: '', stderr: 'not running'};
    const showBefore = {exit: 0, signal: null, timeout: false, stdout: 'LoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=disabled\nMainPID=0\n', stderr: ''};
    const showAfter = {exit: 0, signal: null, timeout: false, stdout: 'LoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=disabled\nMainPID=0\n', stderr: ''};
    const beforeBytes = Buffer.from(JSON.stringify({disableCommand: disableCmd, statusWhileDisabled: disabledStatus, unitShowBefore: showBefore}));
    const afterBytes = Buffer.from(JSON.stringify({status: disabledStatus, unitShowAfter: showAfter, updateReportsDisabledNotStarted: true, remainsDisabledAndStopped: true}));
    writeFileSync(join(f.output, 'disabled-daemon-before-update.txt'), beforeBytes, {mode: 0o600});
    writeFileSync(join(f.output, 'disabled-daemon-after-update.txt'), afterBytes, {mode: 0o600});
    disabled.disabledDaemonBeforeUpdate = {passed: true, unit: 'cotal-daemon.service', disableCommand: disableCmd, statusWhileDisabled: disabledStatus, unitShowBefore: showBefore, commands: {artifact: 'disabled-daemon-before-update.txt', bytes: beforeBytes.length, sha256: hash(beforeBytes)}};
    disabled.disabledDaemonAfterUpdate = {status: disabledStatus, unitShowAfter: showAfter, updateReportsDisabledNotStarted: true, remainsDisabledAndStopped: true, commands: {artifact: 'disabled-daemon-after-update.txt', bytes: afterBytes.length, sha256: hash(afterBytes)}};
    const updateCall = {...disabled.calls[0], stdout: 'machine daemon: cotal-daemon.service: service is disabled; not started\n', stderr: '', startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt};
    disabled.nextHop.secondHop.update = {exit: 0, signal: null, timeout: false, stdout: updateCall.stdout, stderr: ''};
    disabled.calls = [
      {label: 'disable native daemon before manual update', argv: ['systemctl', '--user', 'disable', '--now', 'cotal-daemon.service'], ...disableCmd, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {label: 'disabled daemon status before manual update', argv: [source.cli, 'daemon', 'status', '--json'], ...disabledStatus, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {label: 'disabled unit show before manual update', argv: ['systemctl', '--user', 'show', 'cotal-daemon.service'], ...showBefore, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      updateCall,
      {label: 'native status after', argv: [source.cli, 'daemon', 'status', '--json'], ...disabledStatus, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {label: 'disabled unit show after manual update', argv: ['systemctl', '--user', 'show', 'cotal-daemon.service'], ...showAfter, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
    ];
    const disabledArgs = {...args, report: disabled, cell: {...args.cell, scenario: 'candidate-next-disabled-daemon-self', disabledDaemonBeforeUpdate: true}};
    assert.deepEqual(verifyCandidateNextEvidence(disabledArgs), {sourceIdentity: true, firstRefusal: false, intermediateWhole: true, nextHopSuccess: true, disabledDaemonBeforeUpdate: true});
    const startedAnyway = structuredClone(disabled);
    startedAnyway.calls[3].stdout = 'started disabled unit\n';
    startedAnyway.nextHop.secondHop.update.stdout = 'started disabled unit\n';
    const badDisabled = verifyCandidateNextEvidence({...disabledArgs, report: startedAnyway});
    assert.equal(badDisabled.disabledDaemonBeforeUpdate, false);
    assert.equal(badDisabled.nextHopSuccess, false);

    // Darwin disabled-daemon manual-update cell (with bootout + print-disabled)
    const darwinDisabled = structuredClone(report);
    const darwinStopCmd = {exit: 0, signal: null, timeout: false, stdout: '', stderr: ''};
    const darwinShowBefore = {exit: 0, signal: null, timeout: false, stdout: 'disabled services = {\n\t"ai.cotal.daemon" => true\n}\n', stderr: ''};
    const darwinShowAfter = {exit: 0, signal: null, timeout: false, stdout: 'disabled services = {\n\t"ai.cotal.daemon" => disabled\n}\n', stderr: ''};
    const darwinBeforeBytes = Buffer.from(JSON.stringify({disableCommand: disableCmd, stopCommand: darwinStopCmd, statusWhileDisabled: disabledStatus, unitShowBefore: darwinShowBefore}));
    const darwinAfterBytes = Buffer.from(JSON.stringify({status: disabledStatus, unitShowAfter: darwinShowAfter, updateReportsDisabledNotStarted: true, remainsDisabledAndStopped: true}));
    writeFileSync(join(f.output, 'darwin-disabled-before.txt'), darwinBeforeBytes, {mode: 0o600});
    writeFileSync(join(f.output, 'darwin-disabled-after.txt'), darwinAfterBytes, {mode: 0o600});
    darwinDisabled.disabledDaemonBeforeUpdate = {passed: true, unit: 'ai.cotal.daemon', disableCommand: disableCmd, stopCommand: darwinStopCmd, statusWhileDisabled: disabledStatus, unitShowBefore: darwinShowBefore, commands: {artifact: 'darwin-disabled-before.txt', bytes: darwinBeforeBytes.length, sha256: hash(darwinBeforeBytes)}};
    darwinDisabled.disabledDaemonAfterUpdate = {status: disabledStatus, unitShowAfter: darwinShowAfter, updateReportsDisabledNotStarted: true, remainsDisabledAndStopped: true, commands: {artifact: 'darwin-disabled-after.txt', bytes: darwinAfterBytes.length, sha256: hash(darwinAfterBytes)}};
    const darwinUpdateCall = {...darwinDisabled.calls[0], stdout: 'machine daemon: ai.cotal.daemon: service is disabled; not started\n', stderr: '', startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt};
    darwinDisabled.nextHop.secondHop.update = {exit: 0, signal: null, timeout: false, stdout: darwinUpdateCall.stdout, stderr: ''};
    darwinDisabled.calls = [
      {label: 'disable native daemon before manual update', argv: ['/bin/launchctl', 'disable', 'gui/501/ai.cotal.daemon'], ...disableCmd, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {label: 'stop native daemon before manual update', argv: ['/bin/launchctl', 'bootout', 'gui/501/ai.cotal.daemon'], ...darwinStopCmd, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {label: 'disabled daemon status before manual update', argv: [source.cli, 'daemon', 'status', '--json'], ...disabledStatus, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {label: 'disabled unit show before manual update', argv: ['/bin/launchctl', 'print-disabled', 'gui/501'], ...darwinShowBefore, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      darwinUpdateCall,
      {label: 'native status after', argv: [source.cli, 'daemon', 'status', '--json'], ...disabledStatus, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {label: 'disabled unit show after manual update', argv: ['/bin/launchctl', 'print-disabled', 'gui/501'], ...darwinShowAfter, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
    ];
    const darwinArgs = {...args, report: darwinDisabled, cell: {...args.cell, platform: 'darwin', scenario: 'candidate-next-disabled-daemon-self', disabledDaemonBeforeUpdate: true}};
    assert.deepEqual(verifyCandidateNextEvidence(darwinArgs), {sourceIdentity: true, firstRefusal: false, intermediateWhole: true, nextHopSuccess: true, disabledDaemonBeforeUpdate: true});
  }

  // Stopped desktop-beside-CLI manual-update cell
  {
    const desktop = structuredClone(report);
    const runtimePath = '/released-desktop/usr/lib/Cotal/runtime';
    const entryPath = '/released-desktop/usr/lib/Cotal/runtime/dist/cotal.js';
    desktop.desktop = {runtime: runtimePath, entry: entryPath};
    const stopCmd = {exit: 0, signal: null, timeout: false, stdout: '', stderr: ''};
    const stoppedStatus = {exit: 2, signal: null, timeout: false, stdout: '', stderr: 'not running'};
    const showAfter = {exit: 0, signal: null, timeout: false, stdout: 'LoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=enabled\nMainPID=0\n', stderr: ''};
    const stoppedBytes = Buffer.from(JSON.stringify({stopCommand: stopCmd, statusWhileStopped: stoppedStatus}));
    const afterBytes = Buffer.from(JSON.stringify({status: stoppedStatus, unitShowAfter: showAfter, updateNamesDesktopOwner: true, remainsStopped: true}));
    writeFileSync(join(f.output, 'stopped-desktop-before-update.txt'), stoppedBytes, {mode: 0o600});
    writeFileSync(join(f.output, 'stopped-desktop-after-update.txt'), afterBytes, {mode: 0o600});
    desktop.stoppedDaemonBeforeUpdate = {passed: true, unit: 'cotal-daemon.service', stopCommand: stopCmd, statusWhileStopped: stoppedStatus, commands: {artifact: 'stopped-desktop-before-update.txt', bytes: stoppedBytes.length, sha256: hash(stoppedBytes)}};
    desktop.stoppedDesktopAfterUpdate = {status: stoppedStatus, unitShowAfter: showAfter, updateNamesDesktopOwner: true, remainsStopped: true, commands: {artifact: 'stopped-desktop-after-update.txt', bytes: afterBytes.length, sha256: hash(afterBytes)}};
    const updateCall = {...desktop.calls[0], stdout: `machine daemon: the background service belongs to another Cotal installation (${entryPath}). This update did not start or stop it.\n`, stderr: '', startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt};
    desktop.nextHop.secondHop.update = {exit: 0, signal: null, timeout: false, stdout: updateCall.stdout, stderr: ''};
    desktop.calls = [
      {label: 'stop native daemon before manual repair', argv: ['systemctl', '--user', 'stop', 'cotal-daemon.service'], ...stopCmd, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {label: 'stopped daemon status before manual repair', argv: [source.cli, 'daemon', 'status', '--json'], ...stoppedStatus, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      updateCall,
      {label: 'native status after', argv: [source.cli, 'daemon', 'status', '--json'], ...stoppedStatus, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
      {label: 'desktop unit show after CLI update', argv: ['systemctl', '--user', 'show', 'cotal-daemon.service'], ...showAfter, startedAt: f.diagnostics.capturedAt, finishedAt: f.diagnostics.capturedAt},
    ];
    const desktopArgs = {...args, report: desktop, cell: {...args.cell, scenario: 'candidate-next-stopped-desktop-self', stoppedDaemonBeforeUpdate: true, desktopBesideCli: true}};
    assert.deepEqual(verifyCandidateNextEvidence(desktopArgs), {sourceIdentity: true, firstRefusal: false, intermediateWhole: true, nextHopSuccess: true, stoppedDaemonBeforeUpdate: true, stoppedDesktopBesideCli: true});
    const unnamedOwner = structuredClone(desktop);
    unnamedOwner.calls[2].stdout = 'did not name owner\n';
    unnamedOwner.nextHop.secondHop.update.stdout = 'did not name owner\n';
    const badDesktop = verifyCandidateNextEvidence({...desktopArgs, report: unnamedOwner});
    assert.equal(badDesktop.stoppedDesktopBesideCli, false);
    assert.equal(badDesktop.nextHopSuccess, false);
  }
});
