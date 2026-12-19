// Who may hold the Linux repository's signing subkey and storage secrets, and when the workflows that hold them run.
// Reads the two workflows as the repository holds them and runs their gate steps with stand-in settings. Needs bash.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const WORKFLOWS = new URL('../.github/workflows/', import.meta.url);
const desktop = parse(readFileSync(new URL('desktop.yml', WORKFLOWS), 'utf8'));
const refresh = parse(readFileSync(new URL('linux-repository-refresh.yml', WORKFLOWS), 'utf8'));
const NAMES = ['URL', 'PUBLIC_KEY', 'SIGNING_FINGERPRINT', 'BUCKET', 'ENDPOINT', 'SIGNING_SUBKEY', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'];
const posix = process.platform !== 'win32';

/** Runs a step's script with `env`, as GitHub runs a bash step, and returns its exit, stdout and GITHUB_OUTPUT. */
function runStep(step, env) {
  const dir = mkdtempSync(join(tmpdir(), 'cotal-repository-trust-'));
  const output = join(dir, 'output');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run],
    { env: { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: output, ...env }, encoding: 'utf8' });
  const written = existsSync(output) ? readFileSync(output, 'utf8') : '';
  rmSync(dir, { recursive: true, force: true });
  return { status: result.status, stdout: result.stdout + result.stderr, output: written };
}
const flags = present => Object.fromEntries(NAMES.map((name, i) => [`HAS_${name}`, present(i) ? 'true' : 'false']));

test('the two jobs that hold the repository secrets run only in the linux-repository environment', () => {
  assert.equal(desktop.jobs['repository-publish'].environment, 'linux-repository');
  assert.equal(refresh.jobs['repository-refresh'].environment, 'linux-repository');
});

test('a refresh refuses any ref but main before it checks anything out', { skip: !posix }, () => {
  const steps = refresh.jobs['repository-refresh'].steps;
  const guard = steps.findIndex(step => step.id === 'ref');
  const checkout = steps.findIndex(step => String(step.uses ?? '').startsWith('actions/checkout@'));
  assert.ok(guard >= 0 && guard < checkout, 'the ref check runs before the checkout');
  const step = steps[guard];
  assert.equal(step.env.REF, '${{ github.ref }}');
  assert.equal(step.if, undefined, 'the check runs on every event');
  assert.equal(runStep(step, { REF: 'refs/heads/main' }).status, 0);
  for (const ref of ['refs/heads/feature', 'refs/heads/main-copy', 'refs/tags/v1.0.0', 'refs/pull/1/merge', '']) {
    const r = runStep(step, { REF: ref });
    assert.equal(r.status, 1, ref);
    assert.match(r.stdout, /::error::/, ref);
  }
});

test('a scheduled refresh that is not active fails while any repository setting exists', { skip: !posix }, () => {
  const gate = refresh.jobs['repository-refresh'].steps.find(step => step.id === 'gate');
  const run = (scheduled, active, present) => runStep(gate, { SCHEDULED: String(scheduled), ACTIVE: String(active), ...flags(present) });
  const idle = run(true, false, () => false);
  assert.deepEqual([idle.status, idle.output], [0, 'refresh=false\n'], 'nothing configured and not active: a quiet skip');
  for (const present of [() => true, i => i === 0]) {
    const r = run(true, false, present);
    assert.equal(r.status, 1, 'settings exist but the schedule is not active');
    assert.match(r.stdout, /::error::/);
    assert.equal(r.output, '');
  }
});

test('an active refresh with no repository setting fails', { skip: !posix }, () => {
  const gate = refresh.jobs['repository-refresh'].steps.find(step => step.id === 'gate');
  for (const scheduled of [true, false]) {
    const r = runStep(gate, { SCHEDULED: String(scheduled), ACTIVE: 'true', ...flags(() => false) });
    assert.equal(r.status, 1, `scheduled=${scheduled}`);
    assert.match(r.stdout, /::error::/);
    assert.equal(r.output, '');
  }
  const all = runStep(gate, { SCHEDULED: 'true', ACTIVE: 'true', ...flags(() => true) });
  assert.deepEqual([all.status, all.output], [0, 'refresh=true\n'], 'control: fully configured and active');
});

// The package job holds no secret and reads no signing setting (desktop-linux-split.test.mjs), so it checks the four other
// repository variables; the signing fingerprint and the three secrets are checked by the publish job, in their environment.
const VARIABLES = ['URL', 'PUBLIC_KEY', 'BUCKET', 'ENDPOINT'];
test('a tag build of the Linux package fails before building when only some repository settings exist', { skip: !posix }, () => {
  const steps = desktop.jobs['linux-package'].steps;
  const gate = steps.find(step => step.id === 'repository');
  for (const name of VARIABLES) assert.equal(gate.env[`HAS_${name}`], `\${{ vars.COTAL_LINUX_REPOSITORY_${name} != '' }}`, name);
  const present = which => Object.fromEntries(VARIABLES.map((name, i) => [`HAS_${name}`, which(i) ? 'true' : 'false']));
  const run = (release, which) => runStep(gate, { RELEASE_BUILD: String(release), COTAL_LINUX_REPOSITORY_URL: '', COTAL_LINUX_REPOSITORY_PUBLIC_KEY: '', ...present(which) });
  const none = run(true, () => false);
  assert.deepEqual([none.status, none.output], [0, 'config=\n'], 'control: nothing configured builds the package with no updater');
  for (const missing of [0, 1, 2, 3]) {
    const r = run(true, i => i !== missing);
    assert.equal(r.status, 1, `${VARIABLES[missing]} missing on a tag build`);
    assert.match(r.stdout, new RegExp(`COTAL_LINUX_REPOSITORY_${VARIABLES[missing]}`));
    assert.equal(r.output, '', 'no overlay is chosen');
  }
});
