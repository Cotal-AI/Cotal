// The Linux desktop leg is several jobs, and the release job decides from the jobs list when Linux is finished.
// These checks run the release job's own attach loop against a stand-in gh, and read the workflow graph.
// They need bash, jq and node, and run on POSIX only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8'));
const posix = process.platform !== 'win32';

const PROOFS = ['linux-daemon', 'linux-systemd-installed', 'linux-systemd-hosted', 'linux-desktop-unit', 'linux-rpm-files', 'linux-rpm-command', 'linux-deb'];
const LINUX = ['linux-package', ...PROOFS, 'linux-stage'];
const attachStep = workflow.jobs.release.steps.find(step => step.name === "Attach each platform's installers as soon as they are staged");
const ARTIFACTS = ['desktop-release-Linux-X64', 'desktop-release-Windows-X64', 'desktop-release-macOS-X64', 'desktop-release-macOS-ARM64'];

const stepsOf = name => workflow.jobs[name]?.steps ?? [];
const textOf = name => stepsOf(name).map(step => `${step.name ?? ''}\n${step.run ?? ''}\n${step.uses ?? ''}`).join('\n');

// ---------------------------------------------------------------------------------------------------------
// The attach loop. A scenario is a list of states; the loop moves to the next state each time it sleeps.
// A state lists the jobs the run shows and the artifacts that exist. The stand-in applies the loop's own jq
// filters to that JSON, so the filters under test are the real ones.
const ghStandIn = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const root = process.env.STUB_ROOT;
const args = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(root + '/scenario.json', 'utf8'));
const tick = fs.existsSync(root + '/sleeps') ? fs.readFileSync(root + '/sleeps', 'utf8').split('\\n').filter(Boolean).length : 0;
const state = scenario[Math.min(tick, scenario.length - 1)];
const filter = () => args[args.indexOf('-q') + 1];
const jq = json => { const r = spawnSync('jq', ['-r', filter()], { input: JSON.stringify(json), encoding: 'utf8' }); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status); };
if (args[0] === 'release' && (args[1] === 'view' || args[1] === 'create')) process.exit(0);
if (args[0] === 'release' && args[1] === 'upload') {
  fs.appendFileSync(root + '/uploads', args.slice(4).map(file => require('node:path').basename(file)).join('\\n') + '\\n');
  process.exit(0);
}
if (args[0] === 'api' && /\\/attempts\\/\\d+\\/jobs$/.test(args[1])) jq({ jobs: state.jobs.map(([name, status, conclusion]) => ({ name, status, conclusion: conclusion ?? null })) });
else if (args[0] === 'api' && args[1].includes('/artifacts?name=')) {
  const name = decodeURIComponent(args[1].split('name=')[1]);
  jq({ artifacts: state.artifacts.includes(name) ? [{ id: 100 + ${JSON.stringify(ARTIFACTS)}.indexOf(name), expired: false, created_at: '2026-01-01T00:00:00Z' }] : [] });
} else { process.stderr.write('unexpected gh call: ' + args.join(' ') + '\\n'); process.exit(2); }
`;

function runLoop(scenario) {
  const root = mkdtempSync(join(tmpdir(), 'desktop-loop-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const put = (name, text) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); };
    put('gh', ghStandIn);
    put('sleep', '#!/usr/bin/env bash\necho "$*" >> "$STUB_ROOT/sleeps"\nif [ "$(wc -l < "$STUB_ROOT/sleeps")" -gt 200 ]; then echo "the loop never ended" >&2; exit 99; fi\n');
    put('curl', '#!/usr/bin/env bash\nwhile [ "$#" -gt 0 ]; do if [ "$1" = -o ]; then printf zip > "$2"; exit 0; fi; shift; done\nexit 2\n');
    put('unzip', '#!/usr/bin/env bash\nzip=$2; dir=$4; name=$(basename "$zip" .zip); mkdir -p "$dir"; printf pkg > "$dir/$name.pkg"\n');
    writeFileSync(join(root, 'scenario.json'), JSON.stringify(scenario));
    const result = spawnSync('bash', ['--noprofile', '--norc', '-c', attachStep.run], {
      cwd: root, encoding: 'utf8', timeout: 60_000,
      env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, STUB_ROOT: root, GH_TOKEN: 'token-for-the-stand-in', GH_REPO: 'owner/repo', TAG: 'v1.2.3', RUN_ID: '7', RUN_ATTEMPT: '1' },
    });
    const lines = file => existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8').split('\n').filter(Boolean) : [];
    return { status: result.status, out: result.stdout + result.stderr, sleeps: lines('sleeps').length, uploads: lines('uploads') };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const done = 'completed';
const nativeDone = [['native-build (macos-15)', done, 'success'], ['native-build (macos-15-intel)', done, 'success'], ['native-build (windows-2022)', done, 'success']];
const nativeRunning = [['native-build (macos-15)', done, 'success'], ['native-build (macos-15-intel)', done, 'success'], ['native-build (windows-2022)', 'in_progress']];
const linuxJobs = (overrides = {}, withStage = true) => LINUX.filter(name => withStage || name !== 'linux-stage')
  .map(name => overrides[name] ?? [name, done, 'success']);
const others = ['desktop-release-Windows-X64', 'desktop-release-macOS-X64', 'desktop-release-macOS-ARM64'];
const fullSentence = /::error::Builds ended without installers for: desktop-release-Linux-X64/;

test('the release job attaches all four platforms and leaves when each one is staged', { skip: !posix }, () => {
  const run = runLoop([{ jobs: [...nativeDone, ...linuxJobs()], artifacts: ARTIFACTS }]);
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /All 4 platforms attached\./);
  assert.equal(run.uploads.length, 4);
  assert.equal(run.sleeps, 0);
});

test('Windows and macOS finishing while the Linux proofs still run does not end the wait', { skip: !posix }, () => {
  const proofsRunning = linuxJobs({ 'linux-daemon': ['linux-daemon', 'in_progress'], 'linux-stage': ['linux-stage', 'queued'] });
  const finished = { jobs: [...nativeDone, ...linuxJobs()], artifacts: ARTIFACTS };
  const run = runLoop([{ jobs: [...nativeDone, ...proofsRunning], artifacts: others }, { jobs: [...nativeDone, ...proofsRunning], artifacts: others }, finished]);
  assert.equal(run.status, 0, run.out);
  assert.equal(run.sleeps, 2, 'it waited for the Linux stage job');
  assert.equal(run.uploads.at(-1), 'desktop-release-Linux-X64.pkg');
});

test('the gap before the stage job is created is not the end of Linux', { skip: !posix }, () => {
  const gap = { jobs: [...nativeDone, ...linuxJobs({}, false)], artifacts: others };
  const finished = { jobs: [...nativeDone, ...linuxJobs()], artifacts: ARTIFACTS };
  const run = runLoop([gap, gap, finished]);
  assert.equal(run.status, 0, run.out);
  assert.equal(run.sleeps, 2);
  assert.equal(run.uploads.length, 4);
});

test('a skipped stage job ends the wait with the existing sentence', { skip: !posix }, () => {
  const run = runLoop([{ jobs: [...nativeDone, ...linuxJobs({ 'linux-stage': ['linux-stage', done, 'skipped'] })], artifacts: others }]);
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, fullSentence);
  assert.equal(run.sleeps, 0);
});

test('a Linux job that completed with any conclusion but success ends the wait without waiting for the stage job', { skip: !posix }, () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'neutral', 'action_required', 'stale']) {
    const run = runLoop([{ jobs: [...nativeDone, ...linuxJobs({ 'linux-daemon': ['linux-daemon', done, conclusion] }, false)], artifacts: others }]);
    assert.equal(run.status, 1, `${conclusion}: ${run.out}`);
    assert.match(run.out, fullSentence, conclusion);
    assert.equal(run.sleeps, 0, conclusion);
  }
});

test('a Linux job that is still running, or that succeeded, does not end the wait by itself', { skip: !posix }, () => {
  const running = linuxJobs({ 'linux-deb': ['linux-deb', 'in_progress'] }, false);
  const finished = { jobs: [...nativeDone, ...linuxJobs()], artifacts: ARTIFACTS };
  const run = runLoop([{ jobs: [...nativeDone, ...running], artifacts: others }, finished]);
  assert.equal(run.status, 0, run.out);
  assert.equal(run.sleeps, 1);
});

test('on a tag run none of the Linux jobs is skipped by its own condition, and only a tag run reads the loop', () => {
  // A dispatch mode that builds only part of the platforms skips jobs by their `if`. The attach loop runs only in a tag
  // push, where every input is empty, so none of the nine can be skipped there and a skipped job cannot end a wait wrongly.
  const tagRun = "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')";
  assert.equal(workflow.jobs.release.if, tagRun);
  for (const name of LINUX) {
    const condition = workflow.jobs[name].if;
    const holds = condition === tagRun || new Function('inputs', `return (${condition.replaceAll('github.event_name', 'push')});`)({}) === true;
    assert.ok(holds, `${name} runs on a tag push`);
  }
});

test('Windows and macOS still running keeps the wait even when Linux is staged', { skip: !posix }, () => {
  const early = { jobs: [...nativeRunning, ...linuxJobs()], artifacts: ['desktop-release-Linux-X64', 'desktop-release-macOS-X64', 'desktop-release-macOS-ARM64'] };
  const finished = { jobs: [...nativeDone, ...linuxJobs()], artifacts: ARTIFACTS };
  const run = runLoop([early, finished]);
  assert.equal(run.status, 0, run.out);
  assert.equal(run.sleeps, 1);
  assert.equal(run.uploads.length, 4);
});

// ---------------------------------------------------------------------------------------------------------
// The graph.
test('the Linux leg is its own jobs and the native build keeps only macOS and Windows', () => {
  for (const name of Object.keys(workflow.jobs).filter(name => name.startsWith('linux-')))
    assert.equal(workflow.jobs[name].uses, undefined, `${name} calls no reusable workflow, so the jobs list names it by its key`);
  for (const name of LINUX) assert.ok(workflow.jobs[name], `job ${name}`);
  assert.deepEqual(Object.keys(workflow.jobs).filter(name => name.startsWith('linux-')).sort(), [...LINUX].sort());
  const matrix = workflow.jobs['native-build'].strategy.matrix.include;
  assert.ok(!String(matrix).includes('ubuntu'), 'no Linux row is left in the native build matrix');
  for (const name of Object.keys(workflow.jobs).filter(name => name.startsWith('linux-')))
    assert.equal(workflow.jobs[name]['runs-on'], 'ubuntu-24.04', name);
});

test('every Linux proof still runs, once, in a job the stage job waits for, and none is optional', () => {
  const where = [
    ['pnpm smoke:daemon-transport', 'linux-daemon'], ['pnpm smoke:daemon-install-native', 'linux-daemon'], ['pnpm smoke:daemon-repair-takeover', 'linux-daemon'],
    ['--runtime-copy-only', 'linux-daemon'], ['--runtime-owner-only', 'linux-daemon'], ['daemon-pnpm-runtime.smoke.ts', 'linux-daemon'], ['pnpm smoke:daemon-desktop-agent-apps', 'linux-systemd-hosted'],
    ['pnpm --dir desktop test', 'linux-desktop-unit'], ['cargo test --locked', 'linux-desktop-unit'],
    ['smoke:daemon-installed-systemd', 'linux-systemd-installed'],
    ['daemon-manager-exit.smoke.ts', 'linux-systemd-hosted'], ['daemon-user-environment-size.smoke.ts', 'linux-systemd-hosted'], ['daemon-manager-progress.smoke.ts', 'linux-systemd-hosted'],
    ['daemon-worker-start-progress.smoke.ts', 'linux-systemd-hosted'], ['daemon-systemd-start-observer.smoke.ts', 'linux-systemd-hosted'], ['daemon-install-real.smoke.mjs', 'linux-systemd-hosted'],
    ['pnpm --dir desktop check:runtime', 'linux-package'], ['check-notarization.ps1', 'linux-package'], ['Build desktop packages', 'linux-package'], ['check-updater-release.mjs', 'linux-package'],
    ['Verify installed Linux RPM files and bundled CLI', 'linux-rpm-files'], ['Verify Linux launcher packaging', 'linux-deb'],
    ['Verify the cotal command from the Linux deb', 'linux-deb'], ['Verify the cotal command from the Linux rpm', 'linux-rpm-command'],
  ];
  for (const [needle, job] of where) {
    const holders = LINUX.filter(name => textOf(name).includes(needle));
    assert.deepEqual(holders, [job], `${needle} runs once, in ${job}`);
  }
  for (const job of ['linux-systemd-installed', 'linux-systemd-hosted'])
    assert.ok(textOf(job).includes('Prepare the disposable Linux user manager'), `${job} has its own user manager`);
  const stage = workflow.jobs['linux-stage'];
  assert.deepEqual([...stage.needs].sort(), LINUX.filter(name => name !== 'linux-stage').sort(), 'the stage job waits for every other Linux job');
  for (const name of LINUX) assert.ok(!JSON.stringify(workflow.jobs[name]).includes('continue-on-error'), `${name} has no optional step`);
});

test('the stage job uploads the packages that were built and the proofs saw, and nothing else', () => {
  const stage = workflow.jobs['linux-stage'];
  assert.equal(stage.if, "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')");
  const text = JSON.stringify(stage);
  for (const absent of ['actions/checkout', 'pnpm ', 'cargo ', 'tauri build', 'secrets.']) assert.ok(!text.includes(absent), `no ${absent} in the stage job`);
  const upload = stage.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with.name, 'desktop-release-${{ runner.os }}-${{ runner.arch }}');
  assert.equal(stage.steps.at(-1), upload, 'the upload is the last step');
  const download = stage.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with.name, 'desktop-validation-Linux-X64');
  const package_ = workflow.jobs['linux-package'];
  const validation = package_.steps.find(step => step.uses?.startsWith('actions/upload-artifact@') && step.with.name === 'desktop-validation-${{ runner.os }}-${{ runner.arch }}');
  assert.ok(validation, 'the package job keeps the validation artifact name');
  for (const name of ['linux-stage', 'linux-rpm-files', 'linux-rpm-command', 'linux-deb']) {
    assert.ok(workflow.jobs[name].needs.includes('linux-package') || [].concat(workflow.jobs[name].needs).includes('linux-package'), `${name} needs the package job`);
    assert.match(textOf(name), /sha256sum/, `${name} checks the digest of what it downloaded`);
  }
  assert.match(JSON.stringify(package_.outputs), /packages/, 'the package job publishes the digest the others check');
});

test('no Linux job holds a secret or can write', () => {
  // The Linux packages are never signed, so no Linux job needs a credential. The macOS and Windows build keeps the
  // signing steps and their secrets as they are.
  for (const name of LINUX) {
    const text = JSON.stringify(workflow.jobs[name]);
    assert.ok(!text.includes('secrets.'), `${name} holds no secret`);
    assert.ok(!/contents:\s*write|"contents":"write"/.test(text), `${name} has no write permission`);
    assert.equal(workflow.jobs[name].permissions, undefined, `${name} asks for no permission of its own`);
  }
  assert.deepEqual(workflow.permissions, { contents: 'read' });
});

test('the Linux build passes its bundle list as an argument array, as the build step it came from did', () => {
  const build = stepsOf('linux-package').find(step => step.name === 'Build desktop packages');
  assert.match(build.run, /\$args = @\('--dir', 'desktop', 'exec', 'tauri', 'build', '--bundles', 'deb,rpm'\)\s+& pnpm @args/);
  assert.ok(!/--bundles deb,rpm/.test(build.run), 'no bare comma list on a native command line');
});

test('promotion waits for every Linux job, and the macOS and Windows build keeps its signing steps', () => {
  assert.deepEqual([...workflow.jobs['promote-release'].needs].sort(), ['native-build', 'release', ...LINUX].sort());
  const native = stepsOf('native-build').map(step => step.name);
  for (const name of ['Prepare release signing', 'Build desktop packages', 'Remove temporary signing material', 'Check notarization credential selection', 'Notarize and staple the macOS disk image', 'Verify compiled updater release inputs'])
    assert.ok(native.includes(name), `native-build keeps ${name}`);
  // check-notarization.ps1 reads the workflow and requires each of these lines exactly once.
  const text = readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8');
  for (const line of ["throw 'Configure one complete notarization credential set.'", 'Get-ChildItem Env:APPLE_* | Where-Object { -not $_.Value } | Remove-Item'])
    assert.equal(text.split('\n').filter(row => row.includes(line)).length, 1, line);
  const names = stepsOf('linux-package').map(step => step.name);
  assert.equal(names[0], 'Refuse a version tag whose commit is not on main', 'the tag check still comes before anything is checked out');
  assert.ok(names.indexOf('Build desktop packages') > names.indexOf('Check notarization credential selection'));
});
