// The v<version> tag is made when publish ends, the Release is cut as a draft or a new release after the registry
// check, and GitHub Latest moves only for a verified release with all seven desktop files. Each changed step's own shell
// runs here against a stand-in gh. They need bash, jq and node, and run on POSIX only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const read = name => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
const changesets = parse(read('changesets.yml'));
const desktop = parse(read('desktop.yml'));
const posix = process.platform !== 'win32';
const stepNamed = (workflow, job, name) => workflow.jobs[job]?.steps?.find(step => step.name === name);
const tagStep = changesets.jobs['release-tag']?.steps?.find(step => step.name === 'Create the version tag');
const cutStep = stepNamed(changesets, 'verify-install', 'Cut the GitHub Release');
const promoteStep = stepNamed(desktop, 'promote-release', 'Mark the complete release as GitHub Latest');

const VERSION = '9.8.7';
const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const PAT = 'pat-for-the-stand-in';
const ASSETS = [`Cotal_${VERSION}_amd64.deb`, `Cotal-${VERSION}-1.x86_64.rpm`, `Cotal_${VERSION}_aarch64.dmg`, `Cotal_${VERSION}_x64.dmg`,
  `Cotal_${VERSION}_x64-setup.exe`, `Cotal_${VERSION}_x64_en-US.msi`, 'desktop-latest.json'];
const assets = ({ missing, size = 12 } = {}) => ASSETS.filter(name => name !== missing).map(name => ({ name, state: 'uploaded', size: name.endsWith('.rpm') ? size : 12 }));
const release = (isDraft, list = assets()) => ({ isDraft, isPrerelease: false, assets: list });
const ref = (sha, type = 'commit', name = `v${VERSION}`) => ({ ref: `refs/tags/${name}`, object: { type, sha } });

// One stand-in gh for all three steps. It answers from state.json and applies each call's own jq filter, so the
// filters in the shell are the ones under test. Every call is logged; a release edit that publishes changes the state.
const ghStandIn = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const root = process.env.STUB_ROOT;
const args = process.argv.slice(2);
fs.appendFileSync(root + '/calls', JSON.stringify(args) + '\\n');
const calls = fs.readFileSync(root + '/calls', 'utf8').trim().split('\\n').map(line => JSON.parse(line));
const state = JSON.parse(fs.readFileSync(root + '/state.json', 'utf8'));
const save = () => fs.writeFileSync(root + '/state.json', JSON.stringify(state));
const count = test => calls.filter(test).length;
const filterOf = () => { const at = args.findIndex(arg => arg === '--jq' || arg === '-q'); return at < 0 ? undefined : args[at + 1]; };
const out = json => {
  const filter = filterOf();
  if (!filter) return process.stdout.write(JSON.stringify(json) + '\\n');
  const r = spawnSync('jq', ['-r', filter], { input: JSON.stringify(json), encoding: 'utf8' });
  process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status);
};
const fail = text => { process.stderr.write(text + '\\n'); process.exit(1); };
const [a, b] = args;
if (a === 'api' && /\\/git\\/matching-refs\\/tags\\//.test(b)) {
  const afterFailure = state.createRef === 'fail' && count(call => call[0] === 'api' && call[1].endsWith('/git/refs')) > 0;
  out(afterFailure && state.refsAfterFailure ? state.refsAfterFailure : state.refs);
} else if (a === 'api' && b.endsWith('/git/refs')) {
  if (state.createRef === 'fail') fail('gh: Reference already exists (HTTP 422)');
  process.stdout.write('{}\\n');
} else if (a === 'release' && b === 'view') {
  const afterFailure = state.createRelease === 'fail' && count(call => call[0] === 'release' && call[1] === 'create') > 0;
  const shown = afterFailure && state.releaseAfterFailure !== undefined ? state.releaseAfterFailure : state.release;
  if (shown === null) fail('release not found');
  out(shown);
} else if (a === 'release' && b === 'create') {
  if (state.createRelease === 'fail') fail('gh: tag exists on a draft release (HTTP 422)');
} else if (a === 'release' && b === 'edit') {
  if (args.includes('--draft=false')) { const shown = state.release ?? state.releaseAfterFailure; if (shown) shown.isDraft = false; save(); }
} else if (a === 'release' && b === 'list') out([{ tagName: 'v9.8.7', isDraft: true }, { tagName: 'v9.8.6', isDraft: false }, { tagName: 'cotal-ai@9.8.6', isDraft: false }]);
else if (a === 'api' && b.includes('/releases/generate-notes')) process.stdout.write('Generated PR notes\\n');
else if (a === 'api' && b === 'graphql') process.stdout.write(String(state.latest ?? '') + '\\n');
else if (a === 'run' && b === 'list') { if (state.runListFails) fail('gh: HTTP 403 Resource not accessible by integration'); out(state.run ? [{ databaseId: state.run }] : []); }
else if (a === 'api' && /\\/actions\\/runs\\/\\d+\\/jobs/.test(b)) {
  if (state.jobsFail) fail('gh: HTTP 403 Resource not accessible by integration');
  const reads = count(call => call[0] === 'api' && /\\/actions\\/runs\\/\\d+\\/jobs/.test(call[1]));
  const row = state.jobs[Math.min(reads, state.jobs.length) - 1];
  out({ jobs: row === 'none' ? [] : [{ name: 'verify-install', status: row.split(' ')[0], conclusion: row.split(' ')[1] === '-' ? null : row.split(' ')[1] }] });
} else fail('unexpected gh call: ' + args.join(' '));
`;

function run(step, state, env = {}) {
  const root = mkdtempSync(join(tmpdir(), 'release-tag-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    mkdirSync(join(root, 'work', 'bin'), { recursive: true });
    writeFileSync(join(root, 'work', 'bin', 'package.json'), JSON.stringify({ version: VERSION }));
    const put = (name, text) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); };
    put('gh', ghStandIn);
    put('sleep', '#!/usr/bin/env bash\necho "$*" >> "$STUB_ROOT/sleeps"\nif [ "$(wc -l < "$STUB_ROOT/sleeps")" -gt 100 ]; then echo "the step never ended" >&2; exit 99; fi\n');
    writeFileSync(join(root, 'state.json'), JSON.stringify(state));
    writeFileSync(join(root, 'step.sh'), step.run);
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', join(root, 'step.sh')], {
      cwd: join(root, 'work'), encoding: 'utf8', timeout: 60_000,
      env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, RUNNER_TEMP: root, STUB_ROOT: root, GH_TOKEN: PAT,
        GITHUB_REPOSITORY: 'owner/repo', GH_REPO: 'owner/repo', GITHUB_SHA: SHA, SHA, COMMIT: SHA, TAG: `v${VERSION}`, ...env },
    });
    const lines = file => existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8').split('\n').filter(Boolean) : [];
    const calls = lines('calls').map(line => JSON.parse(line));
    return { status: result.status, out: result.stdout + result.stderr, calls, sleeps: lines('sleeps').length,
      did: (...words) => calls.filter(call => words.every((word, i) => call[i] === word)),
      edited: flag => calls.some(call => call[0] === 'release' && call[1] === 'edit' && call.includes(flag)) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const noToken = result => assert.ok(!JSON.stringify(result.calls).includes(PAT), 'the token is on no command line');

// ---------------------------------------------------------------------------------------------------------------------
// The tag job's step.
test('the version tag is created at the published commit when none exists', { skip: !posix }, () => {
  assert.ok(tagStep, 'the release-tag job has a "Create the version tag" step');
  for (const refs of [[], [ref(OTHER, 'commit', `v${VERSION}0`)]]) {
    const result = run(tagStep, { refs, createRef: 'ok' });
    assert.equal(result.status, 0, result.out);
    const created = result.did('api').filter(call => call[1].endsWith('/git/refs'));
    assert.equal(created.length, 1);
    assert.ok(created[0].includes(`ref=refs/tags/v${VERSION}`) && created[0].includes(`sha=${SHA}`), JSON.stringify(created[0]));
    noToken(result);
  }
});

test('a tag that already points at the published commit is left alone', { skip: !posix }, () => {
  assert.ok(tagStep);
  const result = run(tagStep, { refs: [ref(SHA)], createRef: 'ok' });
  assert.equal(result.status, 0, result.out);
  assert.equal(result.did('api').filter(call => call[1].endsWith('/git/refs')).length, 0, 'no create call');
});

test('a tag at another commit, or an annotated tag, fails loud and changes nothing', { skip: !posix }, () => {
  assert.ok(tagStep);
  for (const refs of [[ref(OTHER)], [ref(SHA, 'tag')]]) {
    const result = run(tagStep, { refs, createRef: 'ok' });
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, new RegExp(`v${VERSION.replaceAll('.', '\\.')} already exists as a`));
    assert.equal(result.did('api').filter(call => call[1].endsWith('/git/refs')).length, 0, 'nothing was created');
  }
});

test('a tag made by another writer between the read and the create is accepted only at the same commit', { skip: !posix }, () => {
  assert.ok(tagStep);
  const same = run(tagStep, { refs: [], createRef: 'fail', refsAfterFailure: [ref(SHA)] });
  assert.equal(same.status, 0, same.out);
  const other = run(tagStep, { refs: [], createRef: 'fail', refsAfterFailure: [ref(OTHER)] });
  assert.equal(other.status, 1, other.out);
  const gone = run(tagStep, { refs: [], createRef: 'fail', refsAfterFailure: [] });
  assert.equal(gone.status, 1, gone.out);
});

// ---------------------------------------------------------------------------------------------------------------------
// The Release cut.
const base = { refs: [], latest: '' };
test('a release that does not exist is created as today, public and not Latest', { skip: !posix }, () => {
  const result = run(cutStep, { ...base, release: null, createRelease: 'ok' });
  assert.equal(result.status, 0, result.out);
  const created = result.did('release', 'create');
  assert.equal(created.length, 1);
  assert.ok(created[0].includes('--latest=false'), JSON.stringify(created[0]));
  assert.ok(!created[0].includes('--draft'), 'never a draft');
  assert.equal(result.did('release', 'edit').length, 0);
  noToken(result);
});

test('the notes are compared with the previous public version release, never with the draft of this version', { skip: !posix }, () => {
  const result = run(cutStep, { ...base, release: release(true), createRelease: 'ok' });
  const notes = result.did('api').find(call => call[1].endsWith('/releases/generate-notes'));
  assert.ok(notes, 'the notes were generated');
  assert.ok(notes.includes('previous_tag_name=v9.8.6'), JSON.stringify(notes));
  assert.ok(!notes.includes('previous_tag_name=v9.8.7'));
});

test('a release that is already public is left alone', { skip: !posix }, () => {
  const result = run(cutStep, { ...base, release: release(false), createRelease: 'ok' });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /already exists/);
  assert.equal(result.did('release', 'create').length + result.did('release', 'edit').length, 0);
});

test('a draft is given the notes and published, not Latest, and no second release is made', { skip: !posix }, () => {
  const result = run(cutStep, { ...base, release: release(true, assets({ missing: 'desktop-latest.json' })), createRelease: 'ok' });
  assert.equal(result.status, 0, result.out);
  assert.equal(result.did('release', 'create').length, 0);
  const publish = result.did('release', 'edit').filter(call => call.includes('--draft=false'));
  assert.equal(publish.length, 1, result.out);
  assert.ok(publish[0].includes('--latest=false') && publish[0].includes('--notes-file') && publish[0].includes(`v${VERSION}`), JSON.stringify(publish[0]));
  noToken(result);
});

test('a published draft with all seven desktop files becomes Latest by the promotion rule, and with fewer does not', { skip: !posix }, () => {
  const seven = run(cutStep, { ...base, release: release(true), createRelease: 'ok' });
  assert.equal(seven.status, 0, seven.out);
  assert.ok(seven.edited('--latest'), 'seven files: Latest');
  assert.ok(seven.calls.findIndex(call => call.includes('--draft=false')) < seven.calls.findIndex(call => call.at(-1) === '--latest'), 'published first');
  const cases = [['one file missing', release(true, assets({ missing: 'desktop-latest.json' }))], ['a file with no bytes', release(true, assets({ size: 0 }))],
    ['a file still uploading', release(true, assets().map(row => row.name.endsWith('.msi') ? { ...row, state: 'starter' } : row))]];
  for (const [label, shown] of cases) {
    const fewer = run(cutStep, { ...base, release: shown, createRelease: 'ok' });
    assert.equal(fewer.status, 0, `${label}: ${fewer.out}`);
    assert.ok(!fewer.calls.some(call => call[0] === 'release' && call[1] === 'edit' && call.at(-1) === '--latest'), `${label}: no Latest`);
    assert.equal(fewer.did('release', 'edit').filter(call => call.includes('--draft=false')).length, 1, `${label}: still published`);
  }
});

test('a prerelease that is published is never made Latest', { skip: !posix }, () => {
  const result = run(cutStep, { ...base, release: { ...release(true), isPrerelease: true }, createRelease: 'ok' });
  assert.equal(result.status, 0, result.out);
  assert.equal(result.did('release', 'edit').filter(call => call.includes('--draft=false')).length, 1);
  assert.ok(!result.calls.some(call => call[0] === 'release' && call[1] === 'edit' && call.at(-1) === '--latest'));
  assert.match(result.out, /is a draft or prerelease\. GitHub Latest is unchanged/);
});

test('Latest only moves forward when the draft is published', { skip: !posix }, () => {
  const newer = run(cutStep, { ...base, release: release(true), latest: 'v9.8.10', createRelease: 'ok' });
  assert.equal(newer.status, 0, newer.out);
  assert.ok(!newer.calls.some(call => call[0] === 'release' && call[1] === 'edit' && call.at(-1) === '--latest'));
  assert.match(newer.out, /stays GitHub Latest/);
  const older = run(cutStep, { ...base, release: release(true), latest: 'v9.8.6', createRelease: 'ok' });
  assert.ok(older.edited('--latest'));
});

test('a draft that appears between the check and the create is published, not failed on', { skip: !posix }, () => {
  const result = run(cutStep, { ...base, release: null, createRelease: 'fail', releaseAfterFailure: release(true, assets({ missing: 'desktop-latest.json' })) });
  assert.equal(result.status, 0, result.out);
  assert.equal(result.did('release', 'create').length, 1);
  assert.equal(result.did('release', 'edit').filter(call => call.includes('--draft=false')).length, 1);
  const gone = run(cutStep, { ...base, release: null, createRelease: 'fail', releaseAfterFailure: null });
  assert.equal(gone.status, 1, 'a failed create with no release behind it still fails');
});

// ---------------------------------------------------------------------------------------------------------------------
// The promotion guard. The step already leaves a draft alone; it now also needs a verified registry install.
const promoted = { release: release(false), latest: '', run: 4242 };
test('promotion proceeds when the Changesets run for the commit has a verify-install job that succeeded', { skip: !posix }, () => {
  const result = run(promoteStep, { ...promoted, jobs: ['completed success'] });
  assert.equal(result.status, 0, result.out);
  assert.ok(result.edited('--latest'));
  assert.equal(result.sleeps, 0);
  const asked = result.did('run', 'list')[0];
  assert.ok(asked.includes('changesets.yml') && asked.includes(SHA), JSON.stringify(asked));
});

test('a public, complete release is not promoted when the install check completed without success, and the job is red', { skip: !posix }, () => {
  const states = [['failed', { jobs: ['completed failure'] }], ['cancelled', { jobs: ['completed cancelled'] }], ['skipped', { jobs: ['completed skipped'] }]];
  for (const [label, extra] of states) {
    const result = run(promoteStep, { ...promoted, ...extra });
    assert.equal(result.status, 1, `${label}: ${result.out}`);
    assert.ok(!result.edited('--latest'), label);
    assert.match(result.out, /::error::Release v9\.8\.7 is public and has all seven installers, and was left off GitHub Latest because the install check for its commit did not succeed/, label);
    assert.match(result.out, new RegExp(`verify-install: completed ${label === 'failed' ? 'failure' : label}`), label);
    assert.match(result.out, /GitHub Latest is unchanged/, label);
    assert.equal(result.sleeps, 0, `${label}: a settled answer is not waited on`);
  }
});

test('success is the only way the promotion step ends green after its draft exit', { skip: !posix }, () => {
  const outcomes = [{ jobs: ['completed success'] }, { jobs: ['completed failure'] }, { jobs: ['completed cancelled'] }, { jobs: ['completed skipped'] }, { jobs: ['in_progress -'] },
    { jobs: ['none'] }, { run: '', jobs: ['none'] }, { runListFails: true, jobs: ['none'] }, { jobsFail: true, jobs: ['none'] }];
  const green = outcomes.filter(extra => run(promoteStep, { ...promoted, ...extra }).status === 0).map(extra => JSON.stringify(extra));
  assert.deepEqual(green, [JSON.stringify({ jobs: ['completed success'] })]);
});

test('promotion waits for a verify-install job that is still running, then follows its answer', { skip: !posix }, () => {
  const success = run(promoteStep, { ...promoted, jobs: ['in_progress -', 'in_progress -', 'completed success'] });
  assert.equal(success.status, 0, success.out);
  assert.equal(success.sleeps, 2);
  assert.ok(success.edited('--latest'));
  const failure = run(promoteStep, { ...promoted, jobs: ['queued -', 'completed failure'] });
  assert.equal(failure.status, 1, failure.out);
  assert.equal(failure.sleeps, 1);
  assert.ok(!failure.edited('--latest'));
  assert.match(failure.out, /left off GitHub Latest because the install check for its commit did not succeed/);
});

test('a verify-install job still running after ten reads ends the job red, with Latest unchanged', { skip: !posix }, () => {
  const never = run(promoteStep, { ...promoted, jobs: ['in_progress -'] });
  assert.equal(never.status, 1, never.out);
  assert.ok(!never.edited('--latest'));
  assert.equal(never.sleeps, 9, 'ten reads, thirty seconds apart');
  assert.equal(never.did('api').filter(call => /\/jobs/.test(call[1])).length, 10);
  assert.match(never.out, /::error::Release v9\.8\.7 is not promoted/);
  assert.match(never.out, /verify-install was still running/);
  assert.match(never.out, /GitHub Latest is unchanged/);
});

test('a run or job that cannot be found or read ends the job red, with Latest unchanged', { skip: !posix }, () => {
  const reasons = [[{ run: '' }, /no Changesets run was found for the commit/], [{ jobs: ['none'] }, /the run has no verify-install job/],
    [{ runListFails: true }, /the run list could not be read/], [{ jobsFail: true, jobs: ['none'] }, /the jobs of the run could not be read/]];
  for (const [extra, reason] of reasons) {
    const result = run(promoteStep, { ...promoted, jobs: ['none'], ...extra });
    assert.equal(result.status, 1, `${JSON.stringify(extra)}: ${result.out}`);
    assert.ok(!result.edited('--latest'), JSON.stringify(extra));
    assert.match(result.out, reason, JSON.stringify(extra));
    assert.match(result.out, /::error::Release v9\.8\.7 is not promoted/, JSON.stringify(extra));
    assert.match(result.out, /GitHub Latest is unchanged/, JSON.stringify(extra));
    assert.equal(result.sleeps, 9, `${JSON.stringify(extra)}: a read that may be late is tried ten times`);
  }
});

test('a read that fails once and then answers is not the end', { skip: !posix }, () => {
  const result = run(promoteStep, { ...promoted, jobs: ['none', 'completed success'] });
  assert.equal(result.status, 0, result.out);
  assert.equal(result.sleeps, 1);
  assert.ok(result.edited('--latest'));
});

test('promotion still leaves a draft alone without asking about the install check, and still needs all seven files', { skip: !posix }, () => {
  const draft = run(promoteStep, { ...promoted, release: release(true), jobs: ['completed success'] });
  assert.equal(draft.status, 0, draft.out);
  assert.match(draft.out, /is a draft or prerelease/);
  assert.equal(draft.did('run', 'list').length, 0, 'a draft is settled before any run is read');
  const missing = run(promoteStep, { ...promoted, release: release(false, assets({ missing: 'desktop-latest.json' })), jobs: ['completed success'] });
  assert.equal(missing.status, 1, missing.out);
  assert.match(missing.out, /missing uploaded asset desktop-latest\.json/);
  const newer = run(promoteStep, { ...promoted, latest: 'v9.8.10', jobs: ['completed success'] });
  assert.equal(newer.status, 0, newer.out);
  assert.ok(!newer.edited('--latest'));
});

// ---------------------------------------------------------------------------------------------------------------------
// One rule in two files.
const body = step => step.run.split('\n').map(line => line.trim()).filter(Boolean);
const between = (lines, from, to) => lines.slice(lines.findIndex(line => line.startsWith(from)), lines.findIndex((line, i, all) => i > all.findIndex(row => row.startsWith(from)) && line === to) + 1);

test('the cut step and the promotion step carry the same list of desktop files and the same Latest rule', () => {
  assert.ok(cutStep && promoteStep);
  const [cut, promote] = [body(cutStep), body(promoteStep)];
  const list = lines => between(lines, 'expected=(', '"Cotal_${version}_x64-setup.exe" "Cotal_${version}_x64_en-US.msi" desktop-latest.json)');
  assert.equal(list(promote).length, 3, 'the promotion list is three lines');
  assert.deepEqual(list(cut), list(promote), 'one list of seven files');
  const rule = lines => between(lines, '# Installer runs for different versions', 'fi');
  assert.ok(rule(promote).length > 5);
  assert.deepEqual(rule(cut), rule(promote), 'one Latest rule');
  const present = lines => lines.filter(line => line.includes('any(.assets[]; .name == $name and .state == "uploaded" and .size > 0)'));
  assert.deepEqual(present(cut), present(promote), 'one test for an attached file');
  const prerelease = lines => lines.filter(line => line.includes(".isDraft or .isPrerelease"));
  assert.equal(prerelease(promote).length, 1);
  assert.deepEqual(prerelease(cut), prerelease(promote), 'one draft-or-prerelease test: Latest never goes to either');
});

// ---------------------------------------------------------------------------------------------------------------------
// The graph and the permissions.
test('the tag job follows publish with read permission only and holds the only new use of the token', () => {
  const job = changesets.jobs['release-tag'];
  assert.ok(job, 'the release-tag job exists');
  assert.equal(job.needs, 'publish');
  assert.equal(job.if, "needs.publish.outputs.published == 'true'");
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.equal(job.environment, undefined);
  assert.equal(job.steps[0].with['persist-credentials'], false);
  assert.equal(job.steps.filter(step => JSON.stringify(step).includes('secrets.GH_PAT')).length, 1, 'the PAT is in one step');
  assert.equal(tagStep.env.GH_TOKEN, '${{ secrets.GH_PAT }}');
  assert.ok(!/GH_TOKEN|GH_PAT|secrets\./.test(tagStep.run), 'the token is read by gh from its environment, not placed on a command line');
  for (const other of Object.values(changesets.jobs)) {
    const needs = [].concat(other.needs ?? []);
    assert.ok(!needs.includes('release-tag'), 'nothing waits for the tag job: the desktop run is started by the tag, not by this workflow');
  }
});

test('the publish job and the install check keep their own shape', () => {
  const publish = changesets.jobs.publish;
  assert.deepEqual(publish.permissions, { contents: 'write', actions: 'read', 'id-token': 'write' });
  assert.equal(publish.environment, 'npm-publish');
  assert.ok(!JSON.stringify(publish).includes('GH_PAT'), 'no PAT in the publish job');
  assert.ok(!JSON.stringify(publish).includes('release-tag'));
  assert.equal(changesets.jobs['verify-install'].needs, 'publish');
  assert.equal(changesets.jobs['verify-install'].if, "needs.publish.outputs.published == 'true'");
  const steps = changesets.jobs['verify-install'].steps.map(step => step.name);
  assert.ok(steps.indexOf('Verify direct closure and registry installation') < steps.indexOf('Cut the GitHub Release'), 'the registry check comes before the cut');
  assert.equal(cutStep.env.GH_TOKEN, '${{ secrets.GH_PAT }}');
  assert.deepEqual(desktop.jobs['promote-release'].permissions, { actions: 'read', contents: 'write' }, 'promote-release reads the Changesets run with actions: read and writes only the release');
  assert.deepEqual(desktop.jobs.release.permissions, { actions: 'read', contents: 'write' }, 'the release job holds the same two');
  assert.deepEqual(desktop.permissions, { contents: 'read' });
});
