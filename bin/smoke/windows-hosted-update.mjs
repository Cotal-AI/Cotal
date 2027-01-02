/** Run only on a disposable Windows runner. The source and target are real npm installations. */
import '../../packages/smoke-kit/src/telemetry-env.mjs';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { mkSecretDir, writeSecretFileAtomic } from '@cotal-ai/core';
import { homeCotalDir, spaceSegment, win32ProcessBinding } from '@cotal-ai/workspace';
import { createFixtureSpace } from './_fixture-space.mjs';
import { installFixtureSeat } from './_fixture-seat.mjs';
import { connectorCopyRegistry, fixtureNpm } from './connector-copy-registry.mjs';

assert.equal(process.platform, 'win32');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.ok(!process.env.COTAL_HOME && !process.env.XDG_CONFIG_HOME, 'The scheduled task uses the actual profile');
const exec = promisify(execFile);
const archives = resolve(process.argv[2]);
const verdict = process.argv[3];
assert.ok(['defer', 'live'].includes(verdict));
const reportFile = resolve(process.argv[4]);
const published = process.argv[5] === 'fixture' ? undefined : process.argv[5];
const method = process.argv[6] ?? 'manual';
// Repair from a second installation moves the occupied service to that copy.
const moves = method.startsWith('move');
assert.ok(['manual', 'automatic', 'renewal-control', 'move', 'move-equal', 'move-late', 'move-restore', 'move-killed', 'move-app'].includes(method));
assert.ok(!moves || verdict === 'live');
// Asks this release, as published, for the hold only a newer service knows.
const older = '0.224.7';
const olderSetupSha256 = '3ca24d22b78dd6de76c96265b273ce46b16010d6dd4189dcb1c8fbdc8433961a';
// The native release can take several minutes. Its first stock renewal would confound the update observation.
const seatBearerSeconds = verdict === 'live' && method !== 'renewal-control' ? 900 : undefined;
assert.ok(!published || (method === 'move' ? published === older : verdict === 'defer' && ['0.192.0', '0.193.1'].includes(published)));
const scratch = mkdtempSync(join(process.env.LOCALAPPDATA, 'cu-'));
const machineHome = homeCotalDir();
const taskReceipt = join(machineHome, 'daemon', 'service-unit.json');
assert.ok(!existsSync(taskReceipt), 'Use a disposable profile with no installed background service');
mkSecretDir(machineHome);
writeFileSync(join(machineHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: false }), { flag: 'wx' });
const prefix = join(scratch, 'p');
const runtime = join(prefix, 'node_modules', 'cotal-ai');
const node = process.execPath;
const cli = join(runtime, 'dist', 'cotal.js');
const second = join(scratch, 'p2', 'node_modules', 'cotal-ai', 'dist', 'cotal.js');
let active = cli, activeNode = node;
const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) if (key.toUpperCase().startsWith('COTAL_')) delete cleanEnv[key];
const env = { ...cleanEnv, PATH: `${prefix}${delimiter}${process.env.PATH}`, npm_config_prefix: prefix,
  npm_config_cache: join(scratch, 'cache'), npm_config_fetch_retries: '0', DO_NOT_TRACK: '1' };
if (process.env.COTAL_TELEMETRY !== undefined) env.COTAL_TELEMETRY = process.env.COTAL_TELEMETRY;
const report = { head: process.env.GITHUB_SHA, verdict, published };
const note = (key, value) => {
  report[key] = value;
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(`${key}: ${JSON.stringify(value)}`);
};
const options = { cwd: scratch, env, windowsHide: true, timeout: 420_000, maxBuffer: 8 * 1024 * 1024 };
const run = async (args, cwd = scratch) => {
  try { return { code: 0, ...await exec(activeNode, [active, ...args], { ...options, cwd }) }; }
  catch (error) { return { code: error.code ?? null, stdout: error.stdout, stderr: error.stderr }; }
};
const daemon = async (verb, ...args) => {
  const result = await run(['daemon', verb, '--json', ...args]);
  assert.equal(result.code, 0, `${verb}: ${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout).result;
};
const settings = { cwd: scratch, env };
const registry = await connectorCopyRegistry(archives, scratch, env, Boolean(published));
const sourceVersion = published ?? registry.before;
const publishedEnv = { ...env, npm_config_registry: 'https://registry.npmjs.org/' };
env.npm_config_registry = registry.registry;
Object.assign(process.env, env);
const native = win32ProcessBinding();
const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const birth = pid => {
  assert.ok(Number.isInteger(pid) && pid > 0);
  const pin = native.pinProcess(pid);
  try { assert.ok(!pin.exited()); return pin.token; }
  finally { pin.close(); }
};

let fixture, seat, seatProcess, originalManager;
async function observeTask(unit, pid) {
  const command = `
    $ErrorActionPreference='Stop'
    $scheduler=New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    $task=$scheduler.GetFolder('\\').GetTask($env:PROOF_TASK)
    $instances=@($task.GetInstances(0) | ForEach-Object {
      @{ instance=$_.InstanceGuid; enginePid=$_.EnginePID; state=$_.State }
    })
    $action=Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $env:PROOF_PID)
    if (!$action) { throw 'Scheduled action process does not exist' }
    @{ enabled=$task.Enabled; logonType=$task.Definition.Principal.LogonType; runLevel=$task.Definition.Principal.RunLevel;
       instances=$instances; actionPid=$action.ProcessId; parentPid=$action.ParentProcessId; session=$action.SessionId } | ConvertTo-Json -Compress
  `;
  const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    ...options, env: { ...env, PROOF_TASK: unit, PROOF_PID: String(pid) }, timeout: 20_000,
  });
  const task = JSON.parse(stdout);
  assert.equal(task.enabled, true);
  assert.equal(task.logonType, 3);
  assert.equal(task.runLevel, 0);
  assert.equal(task.instances.length, 1);
  assert.equal(task.actionPid, pid);
  return task;
}

async function observe() {
  const status = await daemon('status');
  const manager = status.managers.find(row => row.space === fixture.space);
  assert.equal(manager.state, 'answering');
  assert.equal(manager.instanceId, originalManager.instanceId);
  const agents = status.agents.find(row => row.space === fixture.space);
  assert.equal(agents.state, 'read');
  assert.equal(agents.agents.length, 1);
  assert.equal(agents.agents[0].name, seatProcess.name);
  assert.equal(agents.agents[0].state, 'running');
  const { holder, instanceId, pid, root } = await fixture.readManagerLease(manager.instanceId);
  assert.ok(holder);
  assert.equal(instanceId, manager.instanceId);
  assert.equal(pid, manager.pid);
  return { service: { pid: status.pid, birth: birth(status.pid), version: status.version },
    manager: { pid, birth: birth(pid), instanceId }, seat: { pid: seatProcess.pid, birth: birth(seatProcess.pid), id: agents.agents[0].id, lifecycleUid: agents.agents[0].lifecycleUid },
    lease: { holder, instanceId, pid, root } };
}

async function observeManagerJob(identities) {
  const tool = `
    import { pathToFileURL } from 'node:url';
    import { join } from 'node:path';
    const [runtime, home, space] = process.argv.slice(1);
    const load = name => import(pathToFileURL(join(runtime, 'dist', 'daemon', name)));
    const { daemonPaths } = await load('endpoint.js');
    const { windowsManagerHost: host, custodianRequest } = await load('manager-host-win32.js');
    const ticket = host.readRecord(host.location(home, space, daemonPaths()).file);
    const where = host.location(home, space, daemonPaths(), ticket);
    const manager = host.readRecord(where.identity);
    await host.verify(where, manager, ticket);
    const { members } = await custodianRequest(where, manager, ticket, 'verify');
    process.stdout.write(JSON.stringify({ unit: where.unit, invocation: manager.invocation, custodian: manager.native, members }));
  `;
  const { stdout } = await exec(node, ['--input-type=module', '-e', tool, runtime, machineHome, fixture.space], options);
  const job = JSON.parse(stdout);
  assert.ok(job.members.includes(identities.manager.pid));
  assert.ok(job.members.includes(identities.seat.pid));
  assert.ok(!job.members.includes(identities.service.pid));
  assert.ok(!job.members.includes(job.custodian.pid));
  assert.equal(birth(job.custodian.pid), job.custodian.birth);
  return job;
}

async function compareRetainedNodeNames(argv, cwd) {
  const [renamed, entry] = argv;
  const stock = join(dirname(renamed), 'node.exe');
  if (renamed.toLowerCase() === stock.toLowerCase()) return;
  copyFileSync(renamed, stock, 1);
  const modules = join(dirname(entry), '..', '..', 'node_modules', '@cotal-ai');
  const inputs = [
    ['node startup', 'process.stdout.write(process.execPath)', []],
    ['workspace process addon', 'require(process.argv[1])', [join(modules, 'workspace', 'build', 'Release', `win32-${process.arch}`, 'creation.node')]],
    ['seat peer addon', 'require(process.argv[1])', [join(modules, 'seat', 'build', 'Release', `win32-${process.arch}`, 'peercred.node')]],
  ];
  try {
    const observations = [];
    for (const [label, script, args] of inputs) for (const executable of [renamed, stock]) {
      try {
        const answer = await exec(executable, ['-e', script, ...args], { ...options, cwd, timeout: 15_000 });
        observations.push({ label, executable, code: 0, stdout: answer.stdout });
      } catch (error) {
        observations.push({ label, executable, code: error.code, stderr: error.stderr });
      }
    }
    note('retainedNodeNames', observations);
  } finally { unlinkSync(stock); }
}

async function exchangeAcrossUpdate(seatId, update) {
  const { exchangeMessage, transport } = await fixture.openPeer();
  const exchanges = [];
  async function exchange() {
    const text = `hosted-update:${exchanges.length + 1}`;
    const started = Date.now();
    assert.equal(await exchangeMessage(seatId, text), `${seatProcess.pid}:${text}`);
    exchanges.push({ sequence: exchanges.length + 1, started, answered: Date.now() });
  }
  await exchange();
  let settled = false;
  const updating = update().finally(() => { settled = true; });
  try {
    while (!settled) { await exchange(); await delay(350); }
  } finally {
    note('probeTransport', transport);
    if (existsSync(seat.transport)) note('seatTransport', readFileSync(seat.transport, 'utf8'));
    await updating;
  }
  await exchange();
  assert.ok(exchanges.length >= 3, 'A mesh exchange must occur during the update attempt');
  note('meshExchanges', { first: exchanges[0], last: exchanges.at(-1), count: exchanges.length,
    longestMs: Math.max(...exchanges.map(row => row.answered - row.started)) });
  if (existsSync(seat.transport)) note('seatTransport', readFileSync(seat.transport, 'utf8'));
  return updating;
}

function makeAutomaticUpdateDue(version) {
  const now = Date.now();
  writeSecretFileAtomic(join(machineHome, 'update-check.json'), JSON.stringify({
    v: 1, latest: version, attemptedAt: now, checkedAt: now, firstSeenAt: now - 7_200_000,
  }));
  writeSecretFileAtomic(join(machineHome, 'update-attempt.json'), JSON.stringify({
    version, failures: 0, result: 'due fixture release', next: 0,
  }));
  writeSecretFileAtomic(join(machineHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: true, notify: true }));
}

async function waitForAutomaticDeferral(version) {
  makeAutomaticUpdateDue(version);
  const deadline = Date.now() + 90_000;
  for (;;) {
    const status = await daemon('status');
    if (/waiting for idle Managers: running agents remain/i.test(status.update?.lastResult ?? '')) return status.update;
    assert.ok(Date.now() < deadline, `Automatic admission did not defer: ${JSON.stringify(status.update)}`);
    await delay(1000);
  }
}

async function automaticUpdate() {
  const config = join(process.env.USERPROFILE, '.npmrc');
  const original = existsSync(config) ? readFileSync(config) : undefined;
  writeFileSync(config, Buffer.concat([original ?? Buffer.alloc(0), Buffer.from(`\nregistry=${registry.registry}\n`)]));
  makeAutomaticUpdateDue(registry.after);
  try {
    const deadline = Date.now() + 420_000;
    let previous;
    for (;;) {
      const current = await daemon('status').catch(() => undefined);
      const stamp = { pid: current?.pid ?? null, version: current?.version ?? null,
        startedAt: current?.startedAt ?? null, activation: current?.generation?.waiting ?? null };
      if (JSON.stringify(stamp) !== previous) {
        previous = JSON.stringify(stamp);
        note(`automaticServiceAt${Date.now()}`, stamp);
      }
      if (current?.version === registry.after && current.managers?.some(row => row.instanceId === originalManager.instanceId && row.state === 'answering')) {
        return { code: 0, stdout: current.update?.lastResult ?? '' };
      }
      assert.ok(Date.now() < deadline, `Automatic update did not activate: ${JSON.stringify(current?.update)}`);
      await delay(800);
    }
  } finally {
    writeSecretFileAtomic(join(machineHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: false }));
    if (original) writeFileSync(config, original); else unlinkSync(config);
  }
}

/** Only the second copy is changed: its service can't start, its Repair dies before it starts the task, or its Repair stops for a while after its hold. */
function breakSecond() {
  const source = readFileSync(second, 'utf8'), at = source.indexOf('\n') + 1;
  const restore = "if (process.argv.includes('serve')) process.exit(71);";
  const killed = `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
if (process.env.TEST_KILL_BEFORE_RUN === '1') {
  const real = childProcess.spawnSync;
  childProcess.spawnSync = (file, args, ...rest) => { if (args?.[0] === '/Run') process.kill(process.pid, 'SIGKILL'); return real(file, args, ...rest); };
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
  writeFileSync(second, `${source.slice(0, at)}${{ 'move-restore': restore, 'move-killed': killed, 'move-late': paused }[method]}\n${source.slice(at)}`);
}

const spawnSecond = () => run(['spawn', '--harness', 'fixture-seat', '--on', originalManager.instanceId, '--name', 'second_worker', '--detach', '--no-events', '--space', fixture.space, '--json'], fixture.participant);
async function stopSecond() {
  assert.equal((await run(['stop', 'second_worker', '--on', originalManager.instanceId, '--space', fixture.space, '--json'], fixture.participant)).code, 0);
}

/** Repair stops after its hold and before it publishes: first past the hold's 120 seconds, then for a moment. Returns the second Repair. */
async function moveLate(before, { apply, review, plan, definition, oldDefinition, record }) {
  const gate = env.TEST_PAUSE_AFTER_HOLD = join(scratch, 'repair-held');
  const paused = async (reviewed, meanwhile) => {
    const repair = apply(reviewed);
    for (const until = Date.now() + 120_000; !existsSync(gate); await delay(250)) assert.ok(Date.now() < until, 'Repair did not reach its hold');
    await meanwhile(Date.now());
    unlinkSync(gate);
    return repair;
  };
  let held, refusedAtMs, admittedAtMs;
  const late = await paused(plan, async heldAt => {
    held = await spawnSecond();
    await delay(Math.max(0, heldAt + 105_000 - Date.now()));
    while (!admittedAtMs) {
      const code = (await spawnSecond()).code, at = Date.now() - heldAt;
      if (code === 0) admittedAtMs = at; else refusedAtMs = at;
      assert.ok(at < 240_000, 'The Manager took no new agent after the hold ran out');
      await delay(500);
    }
  });
  note('lateRepair', { held, refusedAtMs, admittedAtMs, repair: late, serviceBirth: birth(before.service.pid) });
  assert.notEqual(held.code, 0, 'The held Manager takes no new agent');
  assert.ok(admittedAtMs > 100_000, 'The Manager takes a new agent only once the hold has run out');
  assert.equal(birth(before.service.pid), before.service.birth, 'A Repair whose hold ran out must not stop the service');
  assert.notEqual(late.code, 0);
  assert.match(`${late.stdout}${late.stderr}`, /PLAN_CHANGED/);
  assert.ok(readFileSync(definition).equals(oldDefinition));
  assert.ok(!existsSync(record), 'The refused move leaves no record');
  await stopSecond();
  return paused(await review(), () => delay(5000));
}

/** A released service doesn't know the wider hold. It refuses the field, and Repair then offers only a move that names the agents it stops. */
async function askOlderService(before) {
  const definition = join(machineHome, 'daemon', 'service-task.xml'), oldDefinition = readFileSync(definition);
  await fixtureNpm(['install', '-g', '--prefix', join(scratch, 'p2'), '--ignore-scripts', `cotal-ai@${registry.after}`], settings);
  const part = name => import(pathToFileURL(join(scratch, 'p2', 'node_modules', 'cotal-ai', 'dist', 'daemon', name)).href);
  const { openVerified, readLine } = await part('client.js'), { daemonPaths } = await part('endpoint.js');
  const socket = await openVerified({ paths: daemonPaths() });
  socket.write(`${JSON.stringify({ v: 1, id: 'older', op: 'daemon-retain-stop', holdChanges: true })}\n`);
  const reply = JSON.parse(await readLine(socket, 75_000));
  note('olderService', reply);
  assert.equal(reply.error?.code, 'UNKNOWN_FIELD');
  // The connection is still open: had the field placed a hold, no new agent could start.
  const added = await spawnSecond();
  note('newAgent', added);
  assert.equal(added.code, 0);
  await stopSecond();
  socket.destroy();
  active = second;
  const plan = await daemon('repair');
  note('repairPlan', plan);
  const step = plan.steps.find(row => row.step === 'service-owner');
  assert.equal(step.consent, 'takeover');
  assert.ok(!step.keepsAgents);
  assert.match(step.change, /1 agent stops/);
  const refused = await run(['daemon', 'repair', '--apply', plan.digest, '--json']);
  note('withoutApproval', refused);
  assert.notEqual(refused.code, 0);
  active = cli;
  assert.deepEqual(await observe(), before);
  assert.ok(readFileSync(definition).equals(oldDefinition));
  assert.ok(!existsSync(join(machineHome, 'daemon', 'service-source-edit.json')));
  note('result', `${published}: the service refused the wider hold without effects, and Repair asks before it stops agents`);
}

async function moveService(before) {
  const state = join(machineHome, 'daemon'), record = join(state, 'service-source-edit.json'), definition = join(state, 'service-task.xml');
  const oldDefinition = readFileSync(definition);
  await fixtureNpm(['install', '-g', '--prefix', join(scratch, 'p2'), '--ignore-scripts', `cotal-ai@${method === 'move-equal' ? registry.before : registry.after}`], settings);
  if (!['move', 'move-equal'].includes(method)) breakSecond();
  active = second;
  const review = async () => { const plan = await daemon('repair'); note(`repairPlan${Date.now()}`, plan); return plan; };
  const apply = plan => run(['daemon', 'repair', '--apply', plan.digest, '--yes', '--json']);
  const plan = await review();
  const step = plan.steps.find(row => row.step === 'service-owner');
  assert.equal(step.consent, 'takeover');
  assert.equal(step.keepsAgents, true, 'Repair must offer to keep the running agent');
  assert.equal(step.change, 'Use this app for the background service. Running agents keep running.');
  const moved = await exchangeAcrossUpdate(before.seat.id, async () => {
    if (method === 'move-late') return moveLate(before, { apply, review, plan, definition, oldDefinition, record });
    if (method !== 'move-killed') return apply(plan);
    env.TEST_KILL_BEFORE_RUN = '1';
    const cut = await apply(plan);
    delete env.TEST_KILL_BEFORE_RUN;
    note('interruptedRepair', cut);
    assert.notEqual(cut.code, 0);
    assert.equal(JSON.parse(readFileSync(record, 'utf8')).retainedMove.phase, 'committed');
    assert.equal(birth(before.manager.pid), before.manager.birth);
    assert.equal(birth(before.seat.pid), before.seat.birth);
    const cutAt = Date.now();
    for (;;) {
      if ((await daemon('status').catch(() => undefined))?.version === registry.after) break;
      assert.ok(Date.now() - cutAt < 120_000, 'The task did not start the new service by itself');
      await delay(1000);
    }
    note('startedByItsTriggerMs', Date.now() - cutAt);
    const recovery = await review();
    assert.equal(recovery.steps[0].resumesMove, true);
    return apply(recovery);
  });
  note('repair', moved);
  const restored = method === 'move-restore';
  if (restored) assert.match(`${moved.stdout}${moved.stderr}`, /RETAINED_MOVE_RESTORED/);
  else assert.equal(moved.code, 0);
  if (restored) active = cli;
  const after = await observe();
  note('after', after);
  const receipt = JSON.parse(readFileSync(taskReceipt, 'utf8'));
  note('afterTask', await observeTask(receipt.unit, after.service.pid));
  assert.deepEqual(after.manager, before.manager);
  assert.deepEqual(after.seat, before.seat);
  assert.deepEqual(after.lease, before.lease);
  assert.notEqual(after.service.birth, before.service.birth);
  assert.equal(after.service.version, restored || method === 'move-equal' ? registry.before : registry.after);
  const bytes = readFileSync(definition);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), receipt.unitSha256);
  assert.equal(bytes.equals(oldDefinition), restored);
  assert.equal(bytes.toString('utf16le').includes(join(scratch, 'p2')), !restored, 'The recorded task runs the intended copy');
  assert.ok(!existsSync(record), 'The move record is settled');
  // The kept Manager takes new agents again.
  const added = await spawnSecond();
  note('newAgent', added);
  assert.equal(added.code, 0);
  await stopSecond();
  note('result', `${method}: Repair kept the original Manager, agent and lease`);
}

/** The installed app's folder: its published launcher and Node beside the second copy's runtime. */
async function layOutApp() {
  const app = join(scratch, 'app'), setup = join(scratch, 'setup.exe');
  const answer = await fetch(`https://github.com/Cotal-AI/Cotal/releases/download/v${older}/Cotal_${older}_x64-setup.exe`);
  assert.ok(answer.ok, `published setup: ${answer.status}`);
  const bytes = Buffer.from(await answer.arrayBuffer());
  assert.equal(createHash('sha256').update(bytes).digest('hex'), olderSetupSha256);
  writeFileSync(setup, bytes);
  await exec('7z', ['x', '-y', `-o${app}`, setup, 'cotal-desktop.exe', 'node.exe'], options);
  cpSync(join(scratch, 'p2', 'node_modules', 'cotal-ai'), join(app, 'runtime'), { recursive: true });
  writeFileSync(join(app, 'runtime', 'desktop-runtime.json'), JSON.stringify({ schema: 1, version: registry.after }));
  return [join(app, 'node.exe'), join(app, 'runtime', 'dist', 'cotal.js')];
}

/** The app's task starts its launcher, and the service is that launcher's child. Repair moves the service there and back out again. */
async function moveThroughApp(before) {
  const state = join(machineHome, 'daemon');
  await fixtureNpm(['install', '-g', '--prefix', join(scratch, 'p2'), '--ignore-scripts', `cotal-ai@${registry.after}`], settings);
  let from = before;
  for (const [target, copy] of [['app', await layOutApp()], ['cli', [node, second]]]) {
    [activeNode, active] = copy;
    const plan = await daemon('repair');
    note(`${target}Plan`, plan);
    assert.equal(plan.steps.find(row => row.step === 'service-owner').keepsAgents, true, 'Repair must offer to keep the running agent');
    const moved = await exchangeAcrossUpdate(from.seat.id, () => run(['daemon', 'repair', '--apply', plan.digest, '--yes', '--json']));
    note(`${target}Repair`, moved);
    assert.equal(moved.code, 0);
    const after = await observe(), receipt = JSON.parse(readFileSync(taskReceipt, 'utf8'));
    const task = await observeTask(receipt.unit, after.service.pid);
    note(`${target}After`, { ...after, task });
    assert.deepEqual([after.manager, after.seat, after.lease], [before.manager, before.seat, before.lease]);
    assert.notEqual(after.service.birth, from.service.birth);
    assert.equal(after.service.version, registry.after);
    const definition = readFileSync(join(state, 'service-task.xml'), 'utf16le');
    assert.equal(definition.includes('cotal-desktop.exe</Command>'), target === 'app');
    assert.equal(definition.includes(join(scratch, 'p2')), target === 'cli');
    assert.equal(task.instances[0].enginePid, target === 'app' ? task.parentPid : after.service.pid);
    assert.ok(!existsSync(join(state, 'service-source-edit.json')), 'The move record is settled');
    from = after;
  }
  const added = await spawnSecond();
  note('newAgent', added);
  assert.equal(added.code, 0);
  await stopSecond();
  note('result', `${method}: the service moved to the app's launcher and back with the original Manager, agent and lease`);
}

async function crashService(service) {
  const tree = native.processTree(service.pid, service.birth);
  try {
    const root = tree.find(row => row.pid === service.pid);
    assert.ok(root && root.token === service.birth && !root.exited());
    root.terminate();
    const deadline = Date.now() + 10_000;
    while (!root.exited() && Date.now() < deadline) await delay(50);
    assert.ok(root.exited(), 'Only the recorded background service was terminated');
  } finally { for (const row of tree) row.close(); }
}

async function reAdoptAfterCrash(before) {
  await crashService(before.service);
  const deadline = Date.now() + 150_000;
  for (;;) {
    const current = await daemon('status').catch(() => undefined);
    const manager = current?.managers?.find(row => row.space === fixture.space);
    if (current?.pid !== before.service.pid && manager?.state === 'answering') {
      const after = await observe();
      assert.deepEqual(after.manager, before.manager);
      assert.deepEqual(after.seat, before.seat);
      assert.deepEqual(after.lease, before.lease);
      note('afterCrash', after);
      return after;
    }
    assert.ok(Date.now() < deadline, 'The scheduled service did not recover and adopt its Manager');
    await delay(500);
  }
}

async function offlineOperation(before, task, operation) {
  const schtasks = join(process.env.SystemRoot, 'System32', 'schtasks.exe');
  await exec(schtasks, ['/Change', '/TN', task, '/DISABLE'], options);
  await crashService(before.service);
  assert.equal(birth(before.manager.pid), before.manager.birth);
  assert.equal(birth(before.seat.pid), before.seat.birth);
  const managerPin = native.pinProcess(before.manager.pid);
  const seatPin = native.pinProcess(before.seat.pid);
  const unrelated = spawn(node, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  try {
    const unrelatedBirth = birth(unrelated.pid);
    const result = await operation();
    assert.ok(managerPin.exited() && seatPin.exited());
    assert.equal(birth(unrelated.pid), unrelatedBirth);
    seatProcess = undefined;
    return { result, unrelatedPid: unrelated.pid, unrelatedBirth, manager: before.manager, seat: before.seat };
  } finally { managerPin.close(); seatPin.close(); unrelated.kill(); }
}

async function hostAgain() {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const status = await daemon('status').catch(() => undefined);
    if (status?.state === 'ready') break;
    assert.ok(Date.now() < deadline, 'The scheduled service did not publish its authenticated endpoint');
    await delay(500);
  }
  originalManager = await fixture.startManager();
  seatProcess = await seat.spawn(originalManager.instanceId);
  return observe();
}

try {
  if (published) await fixtureNpm(['install', '-g', `cotal-ai@${sourceVersion}`], { cwd: scratch, env: publishedEnv });
  else await fixtureNpm(['install', '-g', '--ignore-scripts', `cotal-ai@${sourceVersion}`], settings);
  const { DO_NOT_TRACK: _doNotTrack, COTAL_TELEMETRY: _telemetry, ...trackingEnv } = env;
  const optOut = await exec(node, [cli, 'telemetry', 'off', '--json'], { ...options, env: trackingEnv });
  assert.equal(JSON.parse(optOut.stdout).result.source, 'file');
  fixture = await createFixtureSpace({ root: join(scratch, 'f'), machineHome, runtime, node, env, seatBearerSeconds });
  seat = await installFixtureSeat({ root: join(scratch, 'f'), runtime, node, env, cwd: fixture.participant, space: fixture.space, echo: verdict === 'live', seatBearerUrl: fixture.seatBearerUrl });
  const installed = await daemon('install');
  const receipt = JSON.parse(readFileSync(taskReceipt, 'utf8'));
  assert.equal(receipt.mechanism, 'scheduled-task');
  assert.equal(installed.unit, receipt.unit);
  note('nativeTask', { unit: receipt.unit, mechanism: receipt.mechanism });
  const deadline = Date.now() + 90_000;
  for (;;) {
    try { assert.equal((await daemon('status')).version, sourceVersion); break; }
    catch (error) { if (Date.now() >= deadline) throw error; await delay(500); }
  }
  originalManager = await fixture.startManager();
  seatProcess = await seat.spawn(originalManager.instanceId);
  const before = await observe();
  note('before', before);
  note('beforeTask', await observeTask(receipt.unit, before.service.pid));
  const beforeJob = verdict === 'live' ? await observeManagerJob(before) : undefined;
  if (beforeJob) note('beforeManagerJob', beforeJob);
  if (moves) await (published ? askOlderService : method === 'move-app' ? moveThroughApp : moveService)(before);
  else if (method === 'renewal-control') {
    await delay(250_000);
    const after = await observe();
    assert.deepEqual(after, before);
    const events = readFileSync(seat.transport, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    note('renewalControl', { before, after, events });
    const first = events.find(event => event.connected === true);
    const drop = events.find(event => event.connected === false);
    const fresh = events.filter(event => event.bearerExpires).at(1);
    assert.ok(first && drop && fresh && fresh.at <= drop.at, 'The no-update seat did not record renewal before the transport edge');
    assert.ok(events.some(event => event.connected === true && event.at > drop.at), 'The seat did not reconnect');
    process.exitCode = 0;
  } else {
  const apply = () => run(['update', '--self', '--plain'], fixture.participant);
  const update = verdict === 'live' ? await exchangeAcrossUpdate(before.seat.id, method === 'automatic' ? automaticUpdate : apply) : await apply();
  note('update', update);
  const after = await observe();
  note('after', after);
  note('afterTask', await observeTask(receipt.unit, after.service.pid));
  assert.deepEqual(after.manager, before.manager);
  assert.deepEqual(after.seat, before.seat);
  assert.deepEqual(after.lease, before.lease);
  if (verdict === 'defer') {
    assert.ok(update.code === 1 || update.code === 2, 'The old installation must refuse or defer');
    assert.match(`${update.stdout}\n${update.stderr}`, /cannot preserve running agents|waiting for agents to stop|legacy manager custody/i);
    assert.deepEqual(after.service, before.service);
    assert.equal(JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version, sourceVersion);
    note('result', 'custody deferral; original service, Manager, agent and lease verified live');
    try { note('automaticDeferral', await waitForAutomaticDeferral(registry.after)); }
    finally { writeSecretFileAtomic(join(machineHome, 'update-settings.json'), JSON.stringify({ v: 1, auto: false, notify: false })); }
    const afterAutomatic = await observe();
    assert.deepEqual(afterAutomatic, before);
    note('afterAutomatic', afterAutomatic);
    if (published) {
      // This fixture process completes its own work after the occupied case has been established.
      // The update request does not stop or signal it.
      seat.release();
      const pin = native.pinProcess(before.seat.pid);
      try {
        assert.equal(pin.token, before.seat.birth);
        const deadline = Date.now() + 30_000;
        while (!pin.exited() && Date.now() < deadline) await delay(250);
        assert.ok(pin.exited(), 'Legacy fixture work must finish before the separate idle update');
      } finally { pin.close(); }
      seatProcess = undefined;
      const idle = await apply();
      note('idleUpdate', idle);
      assert.equal(idle.code, 0);
      const current = await daemon('status');
      assert.equal(current.version, registry.after);
      assert.notEqual(current.pid, before.service.pid);
      note('idleActivation', { version: current.version, pid: current.pid, birth: birth(current.pid) });
    }
  } else {
    assert.equal(update.code, 0);
    assert.equal(after.service.version, registry.after);
    assert.notEqual(after.service.pid, before.service.pid);
    assert.notEqual(after.service.birth, before.service.birth);
    const afterJob = await observeManagerJob(after);
    const identityOf = ({ unit, invocation, custodian }) => ({ unit, invocation, custodian });
    assert.deepEqual(identityOf(afterJob), identityOf(beforeJob));
    note('afterManagerJob', afterJob);
    const transport = existsSync(seat.transport) ? readFileSync(seat.transport, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    assert.ok(transport.every(event => event.connected !== false), 'The seat transport disconnected during the update attempt');
    const bearers = transport.filter(event => event.bearerExpires);
    assert.equal(bearers.length, 1, 'No seat bearer renewal may occur during the update measurement');
    const [{ bearerIssued, bearerExpires }] = bearers;
    assert.equal(bearerExpires - bearerIssued, seatBearerSeconds);
    assert.ok(Date.now() < (bearerIssued + seatBearerSeconds / 2) * 1000, 'Update finished outside the renewal-free window');
    note('seatBearerLifetimeSeconds', seatBearerSeconds);
    // npm's package keeps its version, and the new one lies beside it.
    const store = join(prefix, '.cotal-generations');
    const versionIn = root => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
    const kept = readdirSync(store).filter(name => /^[a-f0-9]{32}$/.test(name)).map(name => versionIn(join(store, name, 'cotal-ai')));
    note('versions', { npm: versionIn(runtime), kept });
    assert.deepEqual({ npm: versionIn(runtime), kept }, { npm: sourceVersion, kept: [registry.after] });
    for (const args of [['update', '--self', '--plain'], ['update', '--plain']]) {
      const again = await run(args, fixture.participant);
      note(`again: ${args.join(' ')}`, again);
      assert.equal(again.code, 0);
    }
    assert.deepEqual(await observe(), after, 'An update that finds nothing newer changes no process');
    note('result', 'live activation; original Manager, agent and lease verified live');
    const recovered = await reAdoptAfterCrash(after);
    const identity = join(machineHome, 'daemon', spaceSegment(fixture.space), 'manager-task.json.pid');
    const saved = readFileSync(identity);
    const unrelated = spawn(node, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
    try {
      const otherBirth = birth(unrelated.pid);
      assert.notEqual(otherBirth, recovered.manager.birth);
      await crashService(recovered.service);
      writeSecretFileAtomic(identity, JSON.stringify({ ...JSON.parse(saved), pid: unrelated.pid }));
      await daemon('start');
      const result = await daemon('status');
      assert.ok(!result.managers?.some(row => row.pid === unrelated.pid));
      assert.equal(birth(unrelated.pid), otherBirth);
      note('pidReuseRejected', { pid: unrelated.pid, oldBirth: recovered.manager.birth, actualBirth: otherBirth });
    } finally { writeSecretFileAtomic(identity, saved); unrelated.kill(); }
    const deadline = Date.now() + 45_000;
    for (;;) {
      const current = await observe().catch(() => undefined);
      if (current) {
        const stopped = await offlineOperation(current, receipt.unit, () => daemon('stop', '--yes'));
        assert.ok(stopped.result.agents.includes(current.seat.id.split('.').at(-1)));
        note('offlineStop', stopped);
        break;
      }
      assert.ok(Date.now() < deadline, 'Manager did not reattach after restoring the true record');
      await delay(500);
    }
    await daemon('start');
    const beforeRemove = await hostAgain();
    note('offlineRemove', await offlineOperation(beforeRemove, receipt.unit, () => daemon('uninstall', '--yes')));
    assert.ok(!existsSync(taskReceipt));
    await daemon('install');
    const beforeSignOut = await hostAgain();
    const signedOut = await offlineOperation(beforeSignOut, receipt.unit, async () => {
      const reply = await run(['logout', '--idp', fixture.idpUrl, '--local', '--stop-agents', '--json']);
      assert.equal(reply.code, 0, `${reply.stdout}\n${reply.stderr}`);
      return JSON.parse(reply.stdout).result;
    });
    assert.equal(signedOut.result.localLoginCleared, true);
    assert.equal(signedOut.result.serverRevoked, false);
    note('offlineSignOut', signedOut);
  }
  }
} catch (error) {
  if (fixture) {
    const space = join(machineHome, 'daemon', spaceSegment(fixture.space));
    const manager = join(space, 'manager');
    const diagnostics = [join(machineHome, 'daemon', 'daemon.log'), join(space, 'manager-task.json.failure'), join(space, 'manager-task.json.startup.log'),
      ...(existsSync(manager) ? readdirSync(manager).filter(name => /^manager(?:-[a-f0-9]+)?\.log$/.test(name)).map(name => join(manager, name)) : [])];
    for (const file of diagnostics) if (existsSync(file)) note(`diagnostic ${file}`, readFileSync(file, 'utf8').slice(-4000));
    const ticketFile = join(space, 'manager-task.json');
    if (existsSync(ticketFile)) {
      const { name, argv, cwd } = JSON.parse(readFileSync(ticketFile, 'utf8')).native.task;
      const command = `$task=Get-ScheduledTask -TaskName $env:PROOF_TASK -ErrorAction Stop; $info=$task | Get-ScheduledTaskInfo; @{state=[string]$task.State;result=$info.LastTaskResult;lastRun=$info.LastRunTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress`;
      try {
        const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], { ...options, env: { ...env, PROOF_TASK: name }, timeout: 15_000 });
        note('managerTaskFailure', { name, argv, cwd, task: JSON.parse(stdout) });
      } catch (taskError) { note('managerTaskFailure', { name, argv, cwd, error: taskError.message }); }
      try { await compareRetainedNodeNames(argv, cwd); }
      catch (probeError) { note('retainedNodeNamesError', probeError.message); }
    }
  }
  throw error;
} finally {
  try {
    // Cleanup occurs only after the update has returned and all continuity observations were made.
    if (seatProcess) await seat.stop(originalManager.instanceId);
  } finally {
    try { if (existsSync(taskReceipt)) await daemon('uninstall', '--yes'); }
    finally { await fixture?.close(); await registry.close(); }
  }
}
