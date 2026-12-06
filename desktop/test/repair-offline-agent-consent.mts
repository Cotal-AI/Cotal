import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { daemonPaths } from '../../bin/daemon/endpoint.js';
import { managerViaDaemon, queryDaemon } from '../../bin/daemon/client.js';
import { recordedManagerInvocation } from '../../bin/daemon/manager-unit.js';
import { offlineHostedAgents } from '../../bin/daemon/manager-unit-offline.js';
import type { RepairPlan } from '../../bin/daemon/repair.js';
import { installFixtureSeat } from '../../bin/smoke/_fixture-seat.mjs';
import { withInstalledServiceSpace } from '../../bin/smoke/fixtures/installed-service-manager.js';
import { systemdUserUnitDirectory } from '../../implementations/cli/src/lib/service-systemd.js';
import { renderRepair, consents } from '../src/repair.js';
import { JSDOM } from 'jsdom';

const exec = promisify(execFile);
const root = resolve(process.env.FX_CASE!);
const daemonHome = join(process.env.HOME!, '.cotal');
const cliRuntime = resolve(process.env.FX_CLI!), appRuntime = resolve(process.env.FX_APP!);
const cli = join(cliRuntime, 'dist/cotal.js'), app = join(appRuntime, 'dist/cotal.js');
const paths = daemonPaths();
const tag = (value: string, length: number) => createHash('sha256').update(value).digest('hex').slice(0, length);
const service = 'cotal-daemon.service';
const workerPrefix = `cotal-daemon-worker-${tag(paths.lock, 12)}-*.service`;
const native = async (...args: string[]) => (await exec('/usr/bin/systemctl', ['--user', ...args], { timeout: 90_000 })).stdout.trim();
const uptime = async () => console.log((await exec('/usr/bin/uptime')).stdout.trim());
const unitPath = join(systemdUserUnitDirectory(), service), override = `${unitPath}.d`;
const loadState = () => native('show', service, '-p', 'LoadState', '--value').catch(error => {
  if (error.stdout.trim() === 'not-found') return 'not-found';
  throw error;
});
const pid = async (unit: string) => Number(await native('show', unit, '-p', 'MainPID', '--value'));
const alive = (agent: number) => { try { process.kill(agent, 0); return !/\) Z /.test(readFileSync(`/proc/${agent}/stat`, 'utf8')); } catch { return false; } };
const waitFor = async (check: () => boolean | Promise<boolean>, label: string) => {
  const until = Date.now() + 40_000;
  while (!await check()) { assert.ok(Date.now() < until, label); await delay(100); }
};
const run = (entry: string, verb: string, extra: string[] = []) => exec(process.execPath, [entry, 'daemon', verb, ...extra], { cwd: root, timeout: 120_000 });
function bridge(body: unknown): Promise<{ ok: boolean; result?: RepairPlan; error?: { code: string; native?: { code: string } } }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [app, 'daemon', 'desktop'], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'], timeout: 180_000 });
    let output = '';
    child.stdout.on('data', data => output += data);
    child.on('error', reject);
    child.on('close', code => {
      try {
        assert.equal(code, 0, output);
        const frames = output.trim().split('\n').map(line => JSON.parse(line));
        console.log('desktop bridge', JSON.stringify(body), JSON.stringify(frames.filter(frame => frame.event === 'result' || frame.event === 'repair-progress')));
        const result = frames.at(-1);
        assert.equal(result?.event, 'result');
        resolve(result);
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(body) + '\n');
  });
}

await uptime();
assert.equal(await loadState(), 'not-found');
assert.ok(!existsSync(unitPath) && !existsSync(override) && !existsSync(paths.socket));
mkdirSync(override, { recursive: true, mode: 0o700 });
writeFileSync(join(override, 'fixture.conf'), `[Service]\nKillSignal=SIGKILL\nEnvironment=${JSON.stringify(`TMPDIR=${process.env.TMPDIR}`)}\nEnvironment=COTAL_SKIP_CONNECTOR_SEED=1\n`);

let managerGlob: string | undefined;
let spawned: { pid: number } | undefined;
try {
  const installed = await run(cli, 'install', ['--json']);
  console.log('CLI install', installed.stdout.trim());
  assert.equal(await native('is-active', service), 'active');
  const ownerPid = await pid(service);
  assert.ok(ownerPid > 0);
  const telemetry = readFileSync(`/proc/${ownerPid}/environ`, 'utf8').split('\0').find(entry => entry.startsWith('DO_NOT_TRACK='));
  console.log('Owner telemetry', ownerPid, telemetry);
  assert.equal(telemetry, 'DO_NOT_TRACK=1');
  await withInstalledServiceSpace('fx12319', daemonHome, root, ['supervise', 'spawn'], async space => {
    await uptime();
    managerGlob = `cotal-manager-${tag(JSON.stringify([daemonHome, space]), 20)}-*.service`;
    const seat = await installFixtureSeat({ root, runtime: cliRuntime, node: process.execPath, env: process.env, cwd: root, space });
    const manager = await managerViaDaemon({ paths }, { op: 'manager-start', space });
    assert.ok('space' in manager && manager.state === 'answering' && manager.instanceId, JSON.stringify(manager));
    const invocation = recordedManagerInvocation(daemonHome, space, paths);
    assert.ok(invocation);
    const managerPid = await pid(invocation.unit);
    assert.equal(managerPid, manager.pid);
    const agent = await seat.spawn(manager.instanceId);
    spawned = agent;
    console.log('Before failure', JSON.stringify({ ownerPid, managerPid, unit: invocation.unit, agent: agent.name, agentPid: agent.pid, space }));
    assert.ok(alive(agent.pid));
    try {
      // Stop only this fixture's owner with SIGKILL, without allowing its auto-restart or graceful shutdown.
      await uptime();
      await native('stop', service);
      assert.equal(await pid(service), 0);
      rmSync(override, { recursive: true });
      await native('daemon-reload');
      assert.equal(await native('is-active', invocation.unit), 'active');
      await assert.rejects(() => queryDaemon({ paths }), { code: 'NOT_RUNNING' });
      const inventory = await offlineHostedAgents(paths, daemonHome);
      console.log('Service down, offline Manager inventory', JSON.stringify(inventory));
      assert.ok(inventory.some(row => row.state === 'read' && row.agents.some(entry => entry.name === agent.name && entry.state === 'running')));
      assert.ok(alive(agent.pid));

      await uptime();
      const planned = await bridge({ op: 'repair-plan' });
      assert.equal(planned.ok, true);
      assert.ok(planned.result);
      const plan = planned.result;
      const dom = new JSDOM(`<section id="repair-panel"><h1 id="repair-title"></h1><ol id="repair-steps"></ol><p id="repair-consent"></p><ul id="repair-agents"></ul><button id="repair-cancel"></button><button id="repair-apply"></button></section>`);
      globalThis.document = dom.window.document;
      const el = (id: string) => document.getElementById(id)!;
      renderRepair(el('repair-panel'), plan);
      console.log('Rendered Repair:', JSON.stringify({ label: el('repair-apply').textContent, consent: el('repair-consent').textContent, agentsHidden: el('repair-agents').hidden, agents: [...el('repair-agents').children].map(el => el.textContent) }));
      const failures: string[] = [];
      const owner = plan.steps.find(step => step.step === 'service-owner');
      if (el('repair-agents').hidden || el('repair-agents').children.length !== 1 ||
        !el('repair-agents').textContent?.includes(`${agent.name} (fixture-seat) in ${space}`))
        failures.push('The Repair plan must name the running agent in a visible list.');
      if (!el('repair-consent').textContent?.endsWith("This agent stops and doesn't start again by itself:"))
        failures.push('The Repair plan must show the one-agent consent sentence.');
      await uptime();
      // Re-create the digest of the nameless takeover offered by older app versions.
      const namelessSteps = plan.steps.map(step => step === owner ? { ...step, agents: [], agentsUnknown: undefined } : step);
      const digest = createHash('sha256').update(JSON.stringify(namelessSteps.map(({ step, outcome, consent, owner, agents, agentsUnknown, space, spaces, disconnected, ownFailure, finishDisconnect, damagedServiceIdentity }) => ({ step, outcome, consent, owner, agents, agentsUnknown, space, spaces, disconnected, ownFailure, finishDisconnect, damagedServiceIdentity })))).digest('hex');
      const applied = await bridge({ op: 'repair-apply', digest, consent: consents(plan) });
      const after = { ownerPid: await pid(service), managerState: await native('show', invocation.unit, '-p', 'ActiveState', '--value').catch(error => error.stdout.trim()), managerAlive: alive(managerPid), agentAlive: alive(agent.pid) };
      console.log('After applying Repair:', JSON.stringify(after));
      if (!after.managerAlive || !after.agentAlive)
        failures.push('Applying takeover with approval for an empty list must leave the agent and its host running.');
      if (failures.length) assert.fail(failures.join('\n'));
      assert.equal(applied.ok, false, 'The nameless plan must be refused.');
      assert.equal(applied.error?.native?.code, 'PLAN_CHANGED');
      assert.equal(after.ownerPid, 0, 'A refused takeover must leave the background service stopped.');
      const approved = await bridge({ op: 'repair-apply', digest: plan.digest, consent: consents(plan) });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      assert.ok(await pid(service) > 0, 'An approved takeover starts the replacement background service.');
      assert.ok(!alive(managerPid) && !alive(agent.pid), 'An approved takeover stops the named agent and its host.');
    } finally {
      if (alive(agent.pid)) await seat.stop(manager.instanceId).catch(error => console.error('fixture seat stop:', error.message));
      seat.release();
    }
  }, daemonHome, daemonHome);
} finally {
  if (existsSync(override)) {
    rmSync(override, { recursive: true });
    await native('daemon-reload');
  }
  if (await loadState() !== 'not-found') {
    const receipt = join(paths.state, 'service-unit.json');
    const entry = existsSync(unitPath) && readFileSync(unitPath, 'utf8').includes(app) ? app : cli;
    if (existsSync(receipt)) await run(entry, 'uninstall', ['--yes', '--json']).catch(error => console.error('uninstall failed:', error.stdout, error.stderr));
    if (await loadState() !== 'not-found') await native('disable', '--now', service);
  }
  await native('stop', workerPrefix);
  if (managerGlob) await native('stop', managerGlob);
  rmSync(unitPath, { force: true });
  await native('daemon-reload');
  assert.equal(await loadState(), 'not-found');
  if (existsSync(paths.socket)) {
    const row = JSON.parse(readFileSync(paths.lock, 'utf8'));
    const socket = lstatSync(paths.socket, { bigint: true });
    assert.ok(socket.isSocket() && !alive(row.pid));
    assert.equal(String(socket.ino), String(row.socket.ino));
    assert.equal(String(socket.dev), String(row.socket.dev));
    rmSync(paths.socket);
  }
  if (spawned) await waitFor(() => !alive(spawned!.pid), 'fixture agent exited after teardown');
  console.log('Fixture unit removed.');
}
