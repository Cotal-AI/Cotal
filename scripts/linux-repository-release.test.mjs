// Which release the Linux repository gets, and which one a refresh checks it against. Runs the two workflows' own steps against a
// stand-in gh, curl and sleep: GitHub's answers move on one state with each sleep. The publication reads the served version with
// publish-linux-repository.sh, which check-linux-repository-site.sh runs for real, so a stand-in answers for it here. Needs bash,
// jq and node.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const WORKFLOWS = new URL('../.github/workflows/', import.meta.url);
const stepOf = (file, job) => parse(readFileSync(new URL(file, WORKFLOWS), 'utf8')).jobs[job].steps.find(step => step.id === 'release');
const publish = stepOf('desktop.yml', 'repository-publish');
const refresh = stepOf('linux-repository-refresh.yml', 'repository-refresh');
const posix = process.platform !== 'win32';

const GH = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const root = process.env.STUB_ROOT, args = process.argv.slice(2);
const lines = name => fs.existsSync(root + '/' + name) ? fs.readFileSync(root + '/' + name, 'utf8').split('\\n').filter(Boolean).length : 0;
const states = JSON.parse(fs.readFileSync(root + '/states.json', 'utf8'));
const state = states[Math.min(lines('sleeps'), states.length - 1)];
fs.appendFileSync(root + '/gh', args.join(' ') + '\\n');
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const answer = json => {
  if (json === undefined) { process.stderr.write('HTTP 502\\n'); process.exit(1); }
  const filter = flag('--jq') ?? flag('-q');
  if (!filter) { process.stdout.write(JSON.stringify(json)); process.exit(0); }
  const r = spawnSync('jq', ['-r', filter], { input: JSON.stringify(json), encoding: 'utf8' });
  process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status);
};
if (args[0] === 'release' && args[1] === 'view') answer(args[2].startsWith('--') ? { tagName: state.latest } : state.release);
else if (args[0] === 'run' && args[1] === 'list') answer(state.install === null ? [] : [{ databaseId: 7 }]);
else if (args[0] === 'api' && args[1].endsWith('/actions/runs/7/jobs?filter=latest')) answer({ jobs: [{ name: 'verify-install', status: state.install[0], conclusion: state.install[1] }] });
else if (args[0] === 'release' && args[1] === 'download') { for (const name of ['a.deb', 'a.rpm']) fs.writeFileSync(flag('--dir') + '/' + name, args[2]); }
else { process.stderr.write('unexpected gh call: ' + args.join(' ') + '\\n'); process.exit(2); }
`;
// The script's answer: the version, an empty line for an address nothing was ever published to, or a refusal.
const SERVED = `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_ROOT/script"
[[ $1 == served && -s $2 ]] || { echo "unexpected: $*" >&2; exit 2; }
[[ $SERVED != refused ]] || { echo 'The published repository holds apt, and this needs apt rpm/x86_64.' >&2; exit 1; }
printf '%s\\n' "$SERVED"
`;
// The published Packages file: its text, or the HTTP status of the answer without one. -f makes a missing file an error.
const CURL = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2), served = process.env.SERVED, code = /^[0-9]{3}$/.test(served) ? served : '200';
fs.appendFileSync(process.env.STUB_ROOT + '/curl', args.at(-1) + '\\n');
const text = code === '200' ? 'Package: cotal\\nVersion: ' + served + '\\nArchitecture: amd64\\n' : 'Not found\\n';
const out = args.includes('-o') ? args[args.indexOf('-o') + 1] : undefined;
if (code !== '200' && args[0].includes('f')) process.exit(22);
if (out) fs.writeFileSync(out, text); else process.stdout.write(text);
if (args.includes('-w')) process.stdout.write(code);
`;

function run(step, { served, states, tag = 'v9.8.10' }) {
  const root = mkdtempSync(join(tmpdir(), 'cotal-linux-release-'));
  try {
    mkdirSync(join(root, 'bin'));
    for (const [name, text] of [['gh', GH], ['curl', CURL], ['sleep', '#!/bin/bash\necho "$1" >> "$STUB_ROOT/sleeps"\n']]) {
      writeFileSync(join(root, 'bin', name), text);
      chmodSync(join(root, 'bin', name), 0o755);
    }
    mkdirSync(join(root, 'desktop/scripts'), { recursive: true });
    writeFileSync(join(root, 'desktop/scripts/publish-linux-repository.sh'), SERVED);
    writeFileSync(join(root, 'states.json'), JSON.stringify(states));
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], { encoding: 'utf8', cwd: root, env: {
      PATH: `${join(root, 'bin')}:${process.env.PATH}`, STUB_ROOT: root, SERVED: served, RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, 'output'),
      GITHUB_REPOSITORY: 'example/cotal', GH_REPO: 'example/cotal', TAG: tag, COMMIT: 'a'.repeat(40), PUBLIC_KEY: 'the pinned key', COTAL_LINUX_REPOSITORY_URL: 'https://example.invalid/',
    } });
    const read = name => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '';
    const count = name => read(name).split('\n').filter(Boolean).length;
    return { status: result.status, out: result.stdout + result.stderr, output: read('output').trim(), waits: count('sleeps'), asked: read('gh'), curl: read('curl'), script: read('script').trim() };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const DEB = 'Cotal_9.8.10_amd64.deb', RPM = 'Cotal-9.8.10-1.x86_64.rpm';
const held = (...names) => names.map(name => ({ name, state: 'uploaded', size: 1 }));
const PASSED = ['completed', 'success'], RUNNING = ['in_progress', null];
const ready = { release: { isDraft: false, isPrerelease: false, assets: held(DEB, RPM) }, install: PASSED };

test('a public release that holds both Linux packages is published without the macOS and Windows installers', { skip: !posix }, () => {
  for (const [label, served] of [['the first publication', ''], ['over an older release', '9.8.9'], ['the same release again', '9.8.10']]) {
    const r = run(publish, { served, states: [ready] });
    assert.deepEqual([r.status, r.output, r.waits], [0, 'publish=true', 0], `${label}: ${r.out}`);
    assert.ok(!/latest(?!=)|dmg|exe|msi/.test(r.asked.replace('filter=latest', '')), `${label}: GitHub Latest is not asked for`);
    assert.match(r.script, /^served \S+\/linux-repository-public\.asc apt rpm\/x86_64$/, `${label}: both parts of the signed repository are read`);
    assert.equal(r.curl, '', `${label}: nothing unsigned is read`);
  }
});

test('an older release than the published one, and a prerelease, are skipped', { skip: !posix }, () => {
  for (const served of ['9.8.11', '9.10.0', '10.0.0']) {
    const r = run(publish, { served, states: [ready] });
    assert.deepEqual([r.status, r.output, r.asked], [0, 'publish=false', ''], `${served}: ${r.out}`);
    assert.match(r.out, new RegExp(`already serves Cotal ${served.replaceAll('.', '\\.')}, which is newer than v9\\.8\\.10`));
  }
  const early = run(publish, { served: '9.8.9', states: [{ ...ready, release: { ...ready.release, isPrerelease: true } }] });
  assert.deepEqual([early.status, early.output], [0, 'publish=false'], early.out);
});

test('the release cut, the install check and the attached packages are waited for', { skip: !posix }, () => {
  const draft = { ...ready.release, isDraft: true, assets: [] };
  const r = run(publish, { served: '9.8.9', states: [
    { release: draft, install: RUNNING }, { release: undefined, install: RUNNING }, { release: draft, install: PASSED }, { release: { ...ready.release, assets: [] }, install: PASSED },
    { release: { ...ready.release, assets: held(DEB) }, install: PASSED }, { release: { ...ready.release, assets: [...held(DEB), { name: RPM, state: 'starter', size: 0 }] }, install: PASSED },
    ready] });
  assert.deepEqual([r.status, r.output, r.waits], [0, 'publish=true', 6], r.out);
});

test('a release that never becomes ready ends red and says what is missing', { skip: !posix }, () => {
  for (const [state, why] of [
    [{ ...ready, release: { ...ready.release, isDraft: true } }, 'release v9.8.10 is still a draft'],
    [{ ...ready, release: { ...ready.release, assets: held(DEB) } }, `release v9.8.10 does not hold ${RPM} yet`],
    [{ ...ready, release: undefined }, 'release v9.8.10 could not be read'],
    [{ ...ready, release: { ...ready.release, isDraft: undefined } }, 'GitHub did not say whether release v9.8.10 is public'],
    [{ ...ready, release: { ...ready.release, isPrerelease: undefined } }, 'GitHub did not say whether release v9.8.10 is public'],
    [{ ...ready, install: null }, 'the install check for this commit has not succeeded yet (not found)'],
    [{ ...ready, install: RUNNING }, 'the install check for this commit has not succeeded yet (in_progress -)'],
  ]) {
    const r = run(publish, { served: '9.8.9', states: [state] });
    assert.deepEqual([r.status, r.output, r.waits], [1, '', 39], `${why}: ${r.out}`);
    assert.ok(r.out.includes(`::error::Waited ten minutes, and ${why}.`), r.out);
  }
});

test('a public release whose install check failed is refused at once, and so is a repository whose version is not known', { skip: !posix }, () => {
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    const r = run(publish, { served: '9.8.9', states: [{ ...ready, install: ['completed', conclusion] }] });
    assert.deepEqual([r.status, r.output, r.waits], [1, '', 0], r.out);
    assert.match(r.out, new RegExp(`install check for this commit did not succeed \\(verify-install: completed ${conclusion}\\)`));
  }
  const unknown = run(publish, { served: 'refused', states: [ready] });
  assert.deepEqual([unknown.status, unknown.output, unknown.asked], [1, '', ''], unknown.out);
  assert.match(unknown.out, /holds apt, and this needs apt rpm\/x86_64/);
  assert.match(unknown.out, /^::error::The version the repository serves is not known\. The Linux repository is unchanged/m);
});

test('a refresh checks a repository ahead of GitHub Latest against the release it serves, and one behind against Latest', { skip: !posix }, () => {
  const states = [{ latest: 'v9.8.10', release: { isDraft: false, isPrerelease: false } }];
  for (const [served, chosen] of [['9.8.10', 'v9.8.10'], ['9.8.11', 'v9.8.11'], ['9.10.0', 'v9.10.0'], ['9.8.9', 'v9.8.10']]) {
    const r = run(refresh, { served, states });
    assert.deepEqual([r.status, r.output], [0, `tag=${chosen}`], `${served}: ${r.out}`);
    assert.match(r.asked, new RegExp(`^release download ${chosen.replaceAll('.', '\\.')} `, 'm'));
  }
  for (const [served, state] of [['9.8.11', { ...states[0], release: { isDraft: true, isPrerelease: false } }], ['9.8.11', { ...states[0], release: { isDraft: false, isPrerelease: true } }],
    ['9.8.11', { ...states[0], release: {} }],
    ['not-a-version', states[0]], ['404', states[0]], ['503', states[0]]]) {
    const r = run(refresh, { served, states: [state] });
    assert.notEqual(r.status, 0, `${served}: ${r.out}`);
    assert.equal(r.output, '');
    assert.ok(!r.asked.includes('release download'), 'nothing is downloaded');
  }
});
