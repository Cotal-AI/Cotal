// Who may hold the Linux repository's signing subkey, and when the workflows that hold it run.
// Reads the two workflows as the repository holds them and runs their gate steps with stand-in settings. Needs bash.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const WORKFLOWS = new URL('../.github/workflows/', import.meta.url);
const desktop = parse(readFileSync(new URL('desktop.yml', WORKFLOWS), 'utf8'));
const refresh = parse(readFileSync(new URL('linux-repository-refresh.yml', WORKFLOWS), 'utf8'));
const NAMES = ['URL', 'PUBLIC_KEY', 'SIGNING_FINGERPRINT', 'SIGNING_SUBKEY'];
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
const flags = (present, cloudflare = true) => ({ ...Object.fromEntries(NAMES.map((name, i) => [`HAS_${name}`, present(i) ? 'true' : 'false'])), HAS_CLOUDFLARE: String(cloudflare) });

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
  const early = run(true, false, i => NAMES[i] === 'SIGNING_SUBKEY');
  assert.deepEqual([early.status, early.output], [0, 'refresh=false\n'], 'the signing secret alone configures no repository');
  for (const present of [() => true, i => i === 0]) {
    const r = run(true, false, present);
    assert.equal(r.status, 1, 'settings exist but the schedule is not active');
    assert.match(r.stdout, /::error::/);
    assert.equal(r.output, '');
  }
});

test('an active refresh fails with no repository variable, and without the signing secret', { skip: !posix }, () => {
  const gate = refresh.jobs['repository-refresh'].steps.find(step => step.id === 'gate');
  for (const scheduled of [true, false]) {
    for (const present of [() => false, i => NAMES[i] === 'SIGNING_SUBKEY']) {
      const r = runStep(gate, { SCHEDULED: String(scheduled), ACTIVE: 'true', ...flags(present) });
      assert.equal(r.status, 1, `scheduled=${scheduled}`);
      assert.match(r.stdout, /::error::/);
      assert.equal(r.output, '');
    }
  }
  const unsigned = runStep(gate, { SCHEDULED: 'true', ACTIVE: 'true', ...flags(i => NAMES[i] !== 'SIGNING_SUBKEY') });
  assert.deepEqual([unsigned.status, unsigned.output], [1, ''], 'a refresh that could not sign stops');
  assert.match(unsigned.stdout, /missing: COTAL_LINUX_REPOSITORY_SIGNING_SUBKEY$/m);
  const all = runStep(gate, { SCHEDULED: 'true', ACTIVE: 'true', ...flags(() => true) });
  assert.deepEqual([all.status, all.output], [0, 'refresh=true\n'], 'control: fully configured and active');
  const undeployable = runStep(gate, { SCHEDULED: 'true', ACTIVE: 'true', ...flags(() => true, false) });
  assert.equal(undeployable.status, 1, 'a refresh that could not deploy stops before it reads anything');
  assert.match(undeployable.stdout, /missing: CLOUDFLARE_API_TOKEN\/CLOUDFLARE_ACCOUNT_ID$/m);
});

// The package job holds no secret (desktop-linux-split.test.mjs), so it checks the three repository variables, the public signing
// fingerprint among them; the signing subkey is checked by the publish job, in the environment that holds it.
const VARIABLES = ['URL', 'PUBLIC_KEY', 'SIGNING_FINGERPRINT'];
test('a tag build of the Linux package fails before building when only some repository settings exist', { skip: !posix }, () => {
  const steps = desktop.jobs['linux-package'].steps;
  const gate = steps.find(step => step.id === 'repository');
  for (const name of VARIABLES) assert.equal(gate.env[`HAS_${name}`], `\${{ vars.COTAL_LINUX_REPOSITORY_${name} != '' }}`, name);
  const present = which => Object.fromEntries(VARIABLES.map((name, i) => [`HAS_${name}`, which(i) ? 'true' : 'false']));
  const run = (release, which) => runStep(gate, { RELEASE_BUILD: String(release), COTAL_LINUX_REPOSITORY_URL: '', COTAL_LINUX_REPOSITORY_PUBLIC_KEY: '', ...present(which) });
  const none = run(true, () => false);
  assert.deepEqual([none.status, none.output], [0, 'config=\n'], 'control: nothing configured builds the package with no updater');
  for (const missing of VARIABLES.keys()) {
    const r = run(true, i => i !== missing);
    assert.equal(r.status, 1, `${VARIABLES[missing]} missing on a tag build`);
    assert.match(r.stdout, new RegExp(`COTAL_LINUX_REPOSITORY_${VARIABLES[missing]}`));
    assert.equal(r.output, '', 'no overlay is chosen');
  }
});

// The key the package carries is checked in the package job's gate, before the build: exactly one public key, holding the named
// signing subkey. gpg here is a stand-in that lists each fixture key as gpg --with-colons would, and node a stand-in for the
// preparation script, so the cell runs the gate's own text with no keyring; the real gpg runs in "Verify Linux package
// repository signatures" (check-linux-repository.sh).
const SUBKEY = 'B'.repeat(40);
const GPG_STANDIN = `#!/bin/bash
key=\${@: -1}
pub='pub:-:255:22:AAAAAAAAAAAAAAAA:1700000000:1700086400::-:::cC:::::ed25519:::0:'
fpr() { printf 'fpr:::::::::%s:\\n' "$1"; }
sub='sub:-:255:22:BBBBBBBBBBBBBBBB:1700000000:1700086400:::::s:::::ed25519::'
encsub='sub:-:255:18:BBBBBBBBBBBBBBBB:1700000000:1700086400:::::e:::::cv25519::'
case $(cat -- "$key") in
  *TWO*) echo "$pub"; fpr ${'A'.repeat(40)}; echo "$sub"; fpr ${SUBKEY}; echo "$pub"; fpr ${'C'.repeat(40)} ;;
  *NOSUB*) echo "$pub"; fpr ${'A'.repeat(40)} ;;
  *ENCRYPT*) echo "$pub"; fpr ${'A'.repeat(40)}; echo "$encsub"; fpr ${SUBKEY} ;;
  *) echo "$pub"; fpr ${'A'.repeat(40)}; echo "$sub"; fpr ${SUBKEY} ;;
esac
`;
const NODE_STANDIN = '#!/bin/bash\n: > "$RUNNER_TEMP/tauri.conf.json"; echo "$RUNNER_TEMP/tauri.conf.json"\n';

function runGate(keyText) {
  const gate = desktop.jobs['linux-package'].steps.find(step => step.id === 'repository');
  const dir = mkdtempSync(join(tmpdir(), 'cotal-package-key-'));
  for (const [name, body] of [['gpg', GPG_STANDIN], ['node', NODE_STANDIN]]) { writeFileSync(join(dir, name), body); chmodSync(join(dir, name), 0o755); }
  const env = { PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'), RELEASE_BUILD: 'true',
    COTAL_LINUX_REPOSITORY_URL: 'https://example.invalid/cotal', COTAL_LINUX_REPOSITORY_PUBLIC_KEY: keyText,
    COTAL_LINUX_REPOSITORY_SIGNING_FINGERPRINT: SUBKEY, ...flags(() => true) };
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', gate.run], { cwd: new URL('..', import.meta.url), env, encoding: 'utf8' });
  const output = existsSync(env.GITHUB_OUTPUT) ? readFileSync(env.GITHUB_OUTPUT, 'utf8') : '';
  rmSync(dir, { recursive: true, force: true });
  return { status: result.status, stdout: result.stdout + result.stderr, output };
}

test('the package gate refuses a package key that is not one public key holding the named subkey able to sign', { skip: !posix }, () => {
  const good = runGate('-----BEGIN PGP PUBLIC KEY BLOCK-----\nONE\n-----END PGP PUBLIC KEY BLOCK-----');
  assert.equal(good.status, 0, `control: one key with the subkey is accepted\n${good.stdout}`);
  assert.match(good.output, /^config=\S+/);
  for (const [label, marker] of [['two key blocks', 'TWO'], ['a key without the named subkey', 'NOSUB'], ['the named subkey able only to encrypt', 'ENCRYPT']]) {
    const r = runGate(`-----BEGIN PGP PUBLIC KEY BLOCK-----\n${marker}\n-----END PGP PUBLIC KEY BLOCK-----`);
    assert.equal(r.status, 1, label);
    assert.equal(r.output, '', `${label}: no overlay is chosen`);
  }
});

// The overlay script reads the key file itself, so it also refuses more than one armored block, whatever runs it.
test('the overlay script refuses a key file with more than one armored block', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cotal-prepare-'));
  const block = body => `-----BEGIN PGP PUBLIC KEY BLOCK-----\n${body}\n-----END PGP PUBLIC KEY BLOCK-----`;
  const prepare = text => {
    writeFileSync(join(dir, 'key.asc'), text);
    return spawnSync(process.execPath, [new URL('../desktop/scripts/prepare-linux-repository.mjs', import.meta.url).pathname, 'https://example.invalid/cotal', join(dir, 'key.asc')], { encoding: 'utf8' }).status;
  };
  try {
    assert.equal(prepare(block('ONE')), 0, 'control: one block');
    assert.notEqual(prepare(`${block('ONE')}\n${block('TWO')}`), 0, 'two blocks');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

