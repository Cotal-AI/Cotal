import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { daemonPaths } from '../../bin/daemon/endpoint.js';
import type { RepairPlan } from '../../bin/daemon/repair.js';
import { systemdUserUnitDirectory } from '../../implementations/cli/src/lib/service-systemd.js';

const exec = promisify(execFile);
const root = resolve(process.env.FX_CASE!);
const cliRuntime = resolve(process.env.FX_CLI!);
const cli = join(cliRuntime, 'dist/cotal.js');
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
const run = (entry: string, verb: string, extra: string[] = []) => exec(process.execPath, [entry, 'daemon', verb, ...extra], { cwd: root, timeout: 120_000 });
function bridge<T = unknown>(body: unknown): Promise<{ ok: boolean; result?: T }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'daemon', 'desktop'], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'], timeout: 180_000 });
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

try {
  const installed = await run(cli, 'install', ['--json']);
  console.log('CLI install', installed.stdout.trim());
  assert.equal(await native('is-active', service), 'active');
  const ownerPid = await pid(service);
  assert.ok(ownerPid > 0);
  const telemetry = readFileSync(`/proc/${ownerPid}/environ`, 'utf8').split('\0').find(entry => entry.startsWith('DO_NOT_TRACK='));
  console.log('Owner telemetry', ownerPid, telemetry);
  assert.equal(telemetry, 'DO_NOT_TRACK=1');
  const marker = join(paths.state, 'service-stopped-by-you');
  const state = async () => ({ pid: await pid(service), autostart: await native('show', service, '-p', 'UnitFileState', '--value'), marker: existsSync(marker) });
  async function settingsStop() {
    const preview = await bridge<{ lines: unknown[] }>({ op: 'stop' });
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.deepEqual(preview.result?.lines, []);
    const stopped = await bridge({ op: 'stop', confirm: true, agents: [] });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.deepEqual(await state(), { pid: 0, autostart: 'disabled', marker: true });
  }
  await settingsStop();
  console.log('After Settings Stop:', JSON.stringify(await state()));
  const preview = await bridge<RepairPlan>({ op: 'repair-plan' });
  assert.ok(preview.ok && preview.result);
  assert.ok(preview.result.steps.some(step => step.consent === 'start-stopped'));
  const applied = await bridge({ op: 'repair-apply', digest: preview.result.digest, consent: ['start-stopped'] });
  assert.equal(applied.ok, true);
  const repair = await state();
  console.log('After Repair:', JSON.stringify(repair));
  assert.ok(repair.pid > 0);
  await settingsStop();
  const started = await bridge({ op: 'start' });
  assert.equal(started.ok, true);
  const settings = await state();
  console.log('After Settings Start:', JSON.stringify(settings));
  assert.ok(settings.pid > 0);
  assert.equal(settings.autostart, 'enabled');
  assert.equal(settings.marker, false);
  assert.equal(repair.autostart, 'enabled', 'Repair should re-enable automatic start');
  assert.equal(repair.marker, false, 'Repair should clear the intentional-stop marker');

} finally {
  if (await loadState() !== 'not-found') {
    const receipt = join(paths.state, 'service-unit.json');
    if (existsSync(receipt)) await run(cli, 'uninstall', ['--yes', '--json']).catch(error => console.error('uninstall failed:', error.stdout, error.stderr));
    if (await loadState() !== 'not-found') await native('disable', '--now', service);
  }
  await native('stop', workerPrefix);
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
  console.log('Fixture unit removed.');
}
