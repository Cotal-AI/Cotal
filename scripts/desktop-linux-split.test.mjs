// The Linux desktop leg is several jobs, and the release job decides from the jobs list when Linux is finished.
// These checks run the release job's own attach loop against a stand-in gh, and read the workflow graph.
// They need bash, jq and node, and run on POSIX only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8'));
const publishedProof = parse(readFileSync(new URL('../.github/workflows/desktop-clean-computer.yml', import.meta.url), 'utf8'));
const posix = process.platform !== 'win32';

const PROOFS = ['linux-daemon', 'linux-systemd-installed', 'linux-systemd-hosted', 'linux-desktop-unit', 'linux-rpm-files', 'linux-rpm-command', 'linux-deb', 'linux-deb-service'];
const LINUX = ['linux-package', ...PROOFS, 'linux-stage'];
const MAC_PROOFS = ['mac-proofs (macos-15)', 'mac-proofs (macos-15-intel)'];
const MAC_STAGES = ['mac-stage (ARM64)', 'mac-stage (X64)'];
const MAC = ['mac-proofs', 'mac-stage'];
const attachStep = workflow.jobs.release.steps.find(step => step.name === "Attach each platform's installers as soon as they are staged");
const ARTIFACTS = ['desktop-release-Linux-X64', 'desktop-release-Windows-X64'];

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
const macJobs = (overrides = {}, withStage = true) => [...MAC_PROOFS, ...(withStage ? MAC_STAGES : [])].map(name => overrides[name] ?? [name, done, 'success']);
const nativeDone = [['native-build (macos-15, app,dmg)', done, 'success'], ['native-build (macos-15-intel, app,dmg)', done, 'success'], ['native-build (windows-2022, nsis,msi)', done, 'success'], ...macJobs()];
const nativeRunning = [['native-build (macos-15, app,dmg)', done, 'success'], ['native-build (macos-15-intel, app,dmg)', done, 'success'], ['native-build (windows-2022, nsis,msi)', 'in_progress'], ...macJobs()];
const linuxJobs = (overrides = {}, withStage = true) => LINUX.filter(name => withStage || name !== 'linux-stage')
  .map(name => overrides[name] ?? [name, done, 'success']);
const others = ['desktop-release-Windows-X64'];
const fullSentence = /::error::Builds ended without installers for: desktop-release-Linux-X64/;

test('the release job attaches Linux and Windows and leaves when both are staged', { skip: !posix }, () => {
  const run = runLoop([{ jobs: [...nativeDone, ...linuxJobs()], artifacts: ARTIFACTS }]);
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /All 2 platforms attached\./);
  assert.equal(run.uploads.length, 2);
  assert.equal(run.sleeps, 0);
});

test('Windows finishing while the Linux proofs still run does not end the wait', { skip: !posix }, () => {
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
  assert.equal(run.uploads.length, 2);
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

test('Windows still running keeps the wait even when Linux is staged', { skip: !posix }, () => {
  const early = { jobs: [...nativeRunning, ...linuxJobs()], artifacts: ['desktop-release-Linux-X64'] };
  const finished = { jobs: [...nativeDone, ...linuxJobs()], artifacts: ARTIFACTS };
  const run = runLoop([early, finished]);
  assert.equal(run.status, 0, run.out);
  assert.equal(run.sleeps, 1);
  assert.equal(run.uploads.length, 2);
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
    ['pnpm smoke:daemon-lost-home-recovery', 'linux-daemon'],
    ['COTAL_SMOKE_TEST_OWNED_STATE=0 pnpm exec tsx bin/smoke/update-linux-package.smoke.ts', 'linux-daemon'],
    ['COTAL_SMOKE_TEST_OWNED_STATE=1 pnpm exec tsx bin/smoke/update-linux-package.smoke.ts', 'linux-daemon'],
    ['--runtime-copy-only', 'linux-daemon'], ['--runtime-owner-only', 'linux-daemon'], ['daemon-pnpm-runtime.smoke.ts', 'linux-daemon'], ['pnpm smoke:daemon-desktop-agent-apps', 'linux-systemd-hosted'],
    ['pnpm --dir desktop test', 'linux-desktop-unit'], ['cargo test --locked', 'linux-desktop-unit'],
    ['smoke:daemon-installed-systemd', 'linux-systemd-installed'],
    ['daemon-manager-exit.smoke.ts', 'linux-systemd-hosted'], ['daemon-user-environment-size.smoke.ts', 'linux-systemd-hosted'], ['daemon-manager-progress.smoke.ts', 'linux-systemd-hosted'],
    ['daemon-worker-start-progress.smoke.ts', 'linux-systemd-hosted'], ['daemon-systemd-start-observer.smoke.ts', 'linux-systemd-hosted'], ['daemon-install-real.smoke.mjs', 'linux-systemd-hosted'],
    ['pnpm --dir desktop check:runtime', 'linux-package'], ['check-notarization.ps1', 'linux-package'], ['Build desktop packages', 'linux-package'], ['check-updater-release.mjs', 'linux-package'],
    ['Verify installed Linux RPM files and bundled CLI', 'linux-rpm-files'], ['Verify Linux launcher packaging', 'linux-deb'],
    ['Verify the cotal command from the Linux deb', 'linux-deb'], ['Verify the cotal command from the Linux rpm', 'linux-rpm-command'],
    ['Verify one Cotal and one background service from the Linux deb', 'linux-deb-service'],
  ];
  for (const [needle, job] of where) {
    const holders = LINUX.filter(name => textOf(name).includes(needle));
    assert.deepEqual(holders, [job], `${needle} runs once, in ${job}`);
  }
  for (const job of ['linux-systemd-installed', 'linux-systemd-hosted', 'linux-deb-service'])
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
  for (const name of ['linux-stage', 'linux-rpm-files', 'linux-rpm-command', 'linux-deb', 'linux-deb-service']) {
    assert.ok(workflow.jobs[name].needs.includes('linux-package') || [].concat(workflow.jobs[name].needs).includes('linux-package'), `${name} needs the package job`);
    assert.match(textOf(name), /sha256sum/, `${name} checks the digest of what it downloaded`);
  }
  assert.match(JSON.stringify(package_.outputs), /packages/, 'the package job publishes the digest the others check');
});

test('the checks on a clean computer run on the built packages and decide nothing about a release', () => {
  const checks = [
    ['clean-computer-linux', 'linux-package', 'desktop-validation-Linux-X64', /check-clean-computer\.sh "\$MODE"/],
  ];
  assert.deepEqual(Object.keys(workflow.jobs).filter(name => name.startsWith('clean-computer-')).sort(), checks.map(([name]) => name).sort());
  for (const [name, builder, artifact, script] of checks) {
    const job = workflow.jobs[name];
    assert.deepEqual(job.strategy.matrix.mode, ['first-install', 'older-version'], name);
    assert.match(textOf(name), script);
    assert.deepEqual(job.needs, [builder], name);
    assert.equal(job.steps.find(step => step.uses?.startsWith('actions/download-artifact@')).with.name, artifact);
    assert.ok(job.if.includes("!startsWith(github.ref, 'refs/tags/v')"), `${name} does not run on a version tag`);
    assert.ok(!job.if.includes("github.head_ref == 'changeset-release/main'"), name);
    assert.ok(!JSON.stringify(job).includes('secrets.') && job.permissions === undefined, name);
    for (const [other, { needs }] of Object.entries(workflow.jobs)) assert.ok(![].concat(needs ?? []).includes(name), `${other} does not wait for ${name}`);
    assert.doesNotMatch(name, /^(linux-|mac-|native-build)/, 'the release job counts jobs with these names');
  }
  assert.match(textOf('clean-computer-linux'), /sha256sum/, 'it checks the digest of what it downloaded');
});

test('published clean computer proofs are independent of release publication', () => {
  assert.deepEqual(publishedProof.on.workflow_run, { workflows: ['Desktop apps'], types: ['completed'] });
  assert.equal(publishedProof.on.workflow_dispatch.inputs.version.required, true);
  assert.deepEqual(publishedProof.permissions, { contents: 'read' });
  const { release, 'clean-computer': clean } = publishedProof.jobs;
  for (const guard of ["workflow_run.event == 'push'", "workflow_run.conclusion == 'success'", "head_branch, 'v'"])
    assert.ok(release.if.includes(guard), guard);
  for (const os of ['ubuntu-24.04', 'windows-2022', 'macos-15']) {
    assert.deepEqual(clean.strategy.matrix.include.filter(row => row.os === os).map(row => row.mode), ['first-install', 'older-version']);
    assert.match(clean.strategy.matrix.include.find(row => row.os === os && row.mode === 'older-version').old, /^[a-f0-9]{64}$/);
  }
  assert.equal(clean.strategy['fail-fast'], false);
  assert.equal(clean.concurrency['cancel-in-progress'], false);
  assert.equal(clean.concurrency.queue, 'max');
  assert.match(clean.concurrency.group, /matrix\.os == 'macos-15'/);
  assert.ok(clean.steps.some(step => step.run?.includes('/releases/download')));
  assert.ok(clean.steps.some(step => step.run?.includes('check-clean-computer-windows.ps1')));
  assert.ok(clean.steps.some(step => step.run?.includes('check-clean-computer.sh')));
  const firstSetup = publishedProof.jobs['first-setup'];
  assert.equal(firstSetup.needs, 'release');
  assert.deepEqual(firstSetup.strategy.matrix.os, ['windows-2022', 'ubuntu-24.04']);
  assert.deepEqual(firstSetup.strategy.matrix.agent, ['claude', 'codex']);
  assert.equal(firstSetup.strategy['fail-fast'], false);
  assert.equal(firstSetup.steps.filter(step => step.run?.includes('desktop/test/released-onboarding.mjs')).length, 2);
  assert.doesNotMatch(JSON.stringify(publishedProof), /secrets\.|contents":"write/);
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

test('the Linux package carries the system updater only when a repository address and key are both configured', () => {
  const steps = stepsOf('linux-package');
  const names = steps.map(step => step.name);
  const gate = steps.find(step => step.name === 'Choose whether the packages carry the system updater');
  const build = steps.find(step => step.name === 'Build desktop packages');
  assert.ok(gate && build, 'the gate and the build are both in the package job');
  assert.ok(names.indexOf('Choose whether the packages carry the system updater') < names.indexOf('Build desktop packages'), 'the gate runs before the build');
  // Besides the address, the key and the public signing fingerprint it reads only whether each repository variable exists, so a
  // release can refuse a partial set.
  assert.deepEqual(Object.keys(gate.env).sort(), ['COTAL_LINUX_REPOSITORY_PUBLIC_KEY', 'COTAL_LINUX_REPOSITORY_SIGNING_FINGERPRINT', 'COTAL_LINUX_REPOSITORY_URL', 'HAS_PUBLIC_KEY', 'HAS_SIGNING_FINGERPRINT', 'HAS_URL', 'RELEASE_BUILD'],
    'the gate reads the repository address, key and signing fingerprint, whether each repository variable exists, and whether this is a release build');
  assert.equal(gate.env.COTAL_LINUX_REPOSITORY_SIGNING_FINGERPRINT, '${{ vars.COTAL_LINUX_REPOSITORY_SIGNING_FINGERPRINT }}', 'the fingerprint is a public variable');
  assert.equal(gate.env.COTAL_LINUX_REPOSITORY_URL, '${{ vars.COTAL_LINUX_REPOSITORY_URL }}', 'the address comes from a variable, never a secret');
  assert.equal(gate.env.COTAL_LINUX_REPOSITORY_PUBLIC_KEY, '${{ vars.COTAL_LINUX_REPOSITORY_PUBLIC_KEY }}', 'the key comes from the variable the repository already names');
  assert.equal(gate.env.RELEASE_BUILD, "${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') }}");
  assert.match(gate.run, /\$RELEASE_BUILD == true && \$COTAL_LINUX_REPOSITORY_URL != https:\/\/\*[\s\S]*?exit 1/, 'a release build refuses any address that is not HTTPS');
  const text_ = readFileSync(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8');
  assert.ok(!/COTAL_LINUX_REPOSITORY_KEY\b/.test(text_), 'one name for the key');
  assert.ok(!/RUNNER_OS -eq 'Linux'/.test(text_), 'no Linux branch is left in the macOS and Windows build');
  assert.ok(!text_.includes('cotal-linux-repository.asc'), 'no step reads a key file another runner wrote');
  // The gate pins the public key the package carries, with the public fingerprint; it reads no secret, no updater signing key, and
  // never imports or signs with a key. The key check only lists the public key file.
  const text = JSON.stringify(gate) + JSON.stringify(build);
  for (const absent of ['secrets.', 'TAURI_SIGNING_', 'COTAL_UPDATER_PUBLIC_KEY', '--import', '--sign', '--clearsign', '--detach-sign', 'SIGNING_SUBKEY'])
    assert.ok(!text.includes(absent), `the Linux updater gate uses no ${absent}`);
  assert.match(gate.run, /bash desktop\/scripts\/check-linux-package-key\.sh "\$key" "\$COTAL_LINUX_REPOSITORY_SIGNING_FINGERPRINT"[\s\S]*exit 1[\s\S]*prepare-linux-repository\.mjs/,
    'the key is pinned before the overlay is made');
  const keyCheck = readFileSync(new URL('../desktop/scripts/check-linux-package-key.sh', import.meta.url), 'utf8');
  assert.doesNotMatch(keyCheck, /--import|--sign|--clearsign|--detach-sign|secret-key/, 'the key check imports and signs nothing');
  assert.match(gate.run, /prepare-linux-repository\.mjs "\$COTAL_LINUX_REPOSITORY_URL" "\$key"/, 'the gate makes the overlay only with the existing preparation script');
  assert.match(gate.run, /-z \$COTAL_LINUX_REPOSITORY_URL && -z \$COTAL_LINUX_REPOSITORY_PUBLIC_KEY[\s\S]*echo 'config=' >> "\$GITHUB_OUTPUT"[\s\S]*exit 0/, 'with neither, no overlay');
  assert.match(gate.run, /COTAL_LINUX_REPOSITORY_URL is missing[\s\S]*exit 1/, 'a key without an address fails, naming the address');
  assert.match(gate.run, /COTAL_LINUX_REPOSITORY_PUBLIC_KEY is missing[\s\S]*exit 1/, 'an address without a key fails, naming the key');
  assert.equal(build.env.REPOSITORY_CONFIG, '${{ steps.repository.outputs.config }}', 'the build takes the overlay only from the gate');
  assert.match(build.run, /\} else \{\s+\$args = @\('--dir', 'desktop', 'exec', 'tauri', 'build', '--bundles', 'deb,rpm'\)\s+& pnpm @args\s+\}/, 'with no repository the build line is the one it was');
});

test('the Linux repository is published only on a tag, after the stage job, by one writer, with no repository configured a skip', { skip: !posix }, () => {
  const job = workflow.jobs['repository-publish'];
  assert.equal(job.if, "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')");
  assert.deepEqual([...job.needs].sort(), ['linux-package', 'linux-stage'], 'every Linux check comes first, and no macOS or Windows job is waited for');
  assert.ok(!workflow.jobs['promote-release'].needs.includes('repository-publish'), 'promotion does not wait for the repository');
  assert.deepEqual(job.concurrency, { group: 'cotal-linux-repository', 'cancel-in-progress': false, queue: 'max' }, 'one writer at a time, and a waiting one is never dropped');
  const [gate, checkout, release, ...rest] = job.steps;
  assert.equal(gate.name, 'Choose whether the Linux repository is published');
  assert.match(checkout.uses, /^actions\/checkout@/, 'the version check runs the repository\'s own script');
  assert.deepEqual([checkout.if, release.id, release.if], ["steps.gate.outputs.publish == 'true'", 'release', "steps.gate.outputs.publish == 'true'"]);
  for (const step of [release, rest.find(({ name }) => name === 'Prepare the Linux repository site')])
    assert.equal(step.env.COTAL_LINUX_REPOSITORY_REFRESH, '${{ vars.COTAL_LINUX_REPOSITORY_REFRESH }}', `${step.name}: an address that serves nothing is a first publication only while the refresh is off`);
  for (const step of rest) assert.equal(step.if, "steps.release.outputs.publish == 'true'", `${step.name ?? step.uses} runs only for a release that step let through (linux-repository-release.test.mjs runs it)`);
  assert.ok(rest.some(step => step.name === 'Check these are the packages that were built' && step.env.PACKAGES === '${{ needs.linux-package.outputs.packages }}'), 'the digest check against the package job stays');
  const names = ['URL', 'PUBLIC_KEY', 'SIGNING_FINGERPRINT', 'SIGNING_SUBKEY'];
  assert.deepEqual(Object.keys(gate.env).sort(), [...names, 'CLOUDFLARE'].map(name => `HAS_${name}`).sort());
  assert.equal(gate.env.HAS_CLOUDFLARE, "${{ secrets.CLOUDFLARE_API_TOKEN != '' && secrets.CLOUDFLARE_ACCOUNT_ID != '' }}");
  for (const name of names)
    assert.match(gate.env[`HAS_${name}`], new RegExp(`^\\$\\{\\{ (vars|secrets)\\.COTAL_LINUX_REPOSITORY_${name} != '' \\}\\}$`), name);
  const gateRun = (values, cloudflare = true) => {
    const env = { ...process.env, HAS_CLOUDFLARE: String(cloudflare), GITHUB_OUTPUT: join(mkdtempSync(join(tmpdir(), 'cotal-gate-')), 'output') };
    names.forEach((name, i) => { env[`HAS_${name}`] = values[i] ? 'true' : 'false'; });
    const result = spawnSync('bash', ['-c', gate.run], { env, encoding: 'utf8' });
    const output = existsSync(env.GITHUB_OUTPUT) ? readFileSync(env.GITHUB_OUTPUT, 'utf8') : '';
    rmSync(dirname(env.GITHUB_OUTPUT), { recursive: true, force: true });
    return { status: result.status, stdout: result.stdout, output };
  };
  const none = gateRun(names.map(() => false));
  assert.deepEqual([none.status, none.output, none.stdout.trim().split('\n').length], [0, 'publish=false\n', 1], 'unconfigured: one line, then a skip');
  const early = gateRun(names.map(name => name === 'SIGNING_SUBKEY'));
  assert.deepEqual([early.status, early.output], [0, 'publish=false\n'], 'the signing secret alone configures no repository');
  const all = gateRun(names.map(() => true));
  assert.deepEqual([all.status, all.output], [0, 'publish=true\n']);
  const part = gateRun(names.map((_, i) => i !== 1 && i !== 3), false);
  assert.equal(part.status, 1);
  assert.match(part.stdout, /missing: COTAL_LINUX_REPOSITORY_PUBLIC_KEY COTAL_LINUX_REPOSITORY_SIGNING_SUBKEY CLOUDFLARE_API_TOKEN\/CLOUDFLARE_ACCOUNT_ID$/m, 'partly configured fails, naming each missing name');
  const text = JSON.stringify(job);
  for (const absent of ['TAURI_SIGNING_', 'COTAL_UPDATER_PUBLIC_KEY']) assert.ok(!text.includes(absent), `no ${absent}`);
  assert.deepEqual(job.permissions, { actions: 'read', contents: 'write' }, 'it reads the install check and adds the signed package to the release, and nothing more');
  // Each secret reaches only the step that needs it, and the deployment comes after the site is prepared and before it is read back.
  const holding = secret => job.steps.filter(step => step !== gate && JSON.stringify(step).includes(secret)).map(step => step.name);
  assert.deepEqual(holding('secrets.COTAL_LINUX_REPOSITORY_SIGNING_SUBKEY'), ['Sign the Linux repository with the signing subkey only']);
  assert.deepEqual(holding('secrets.CLOUDFLARE_'), ['Deploy the Linux repository site']);
  assert.deepEqual(holding('github.token'), ['Publish only a public, installable release that is not older than the published one', 'Fetch the published Linux packages', 'Prepare the Linux repository site']);
  const order = job.steps.map(step => step.name ?? step.uses.split('@')[0]);
  assert.deepEqual(order.slice(-5), ['Sign the Linux repository with the signing subkey only', 'Prepare the Linux repository site', 'actions/setup-node', 'Deploy the Linux repository site', 'Read the published Linux repository back']);
  const sign = job.steps.find(step => step.name === 'Sign the Linux repository with the signing subkey only');
  assert.match(sign.run, /check-linux-signing-subkey\.sh "\$RUNNER_TEMP\/linux-repository-public\.asc"[\s\S]*build-linux-repository\.sh/, 'the subkey is checked against the pinned key before it signs');
  assert.match(sign.run, /trap '[^']*rm -rf -- "\$GNUPGHOME"' EXIT/, 'the temporary keyring is removed');
  assert.match(sign.run, /printf '%s\\n' "\$PUBLIC_KEY" > "\$RUNNER_TEMP\/linux-repository-public\.asc"/, 'the pinned key file is written in this job');
  assert.ok(!workflow.jobs.release.steps.some(step => (step.run ?? '').includes('repository-publish')), 'the release job\'s wait is unchanged');
});

// Every workflow file, read as the repository holds them, so a job is found by what it references and not by its name.
const WORKFLOWS = new URL('../.github/workflows/', import.meta.url);
const allJobs = readdirSync(WORKFLOWS).filter(name => /\.ya?ml$/.test(name))
  .flatMap(file => Object.entries(parse(readFileSync(new URL(file, WORKFLOWS), 'utf8')).jobs ?? {}).map(([name, job]) => ({ file, name, job })));

test('only the publish job and the refresh job hold the Linux repository secrets, in every workflow', () => {
  const holders = allJobs.filter(({ job }) => /secrets\.COTAL_LINUX_REPOSITORY_/.test(JSON.stringify(job))).map(({ file, name }) => `${file}:${name}`).sort();
  assert.deepEqual(holders, ['desktop.yml:repository-publish', 'linux-repository-refresh.yml:repository-refresh']);
  for (const { file, name, job } of allJobs) {
    if (!/COTAL_LINUX_REPOSITORY_(SIGNING_SUBKEY|ESCALATION_URL)/.test(JSON.stringify(job))) continue;
    assert.ok(holders.includes(`${file}:${name}`), `${file}:${name} names a repository secret`);
  }
});

test('the refresh runs twice a week and on dispatch, by one writer, and an unconfigured schedule does nothing until it is activated', () => {
  const refresh = parse(readFileSync(new URL('linux-repository-refresh.yml', WORKFLOWS), 'utf8'));
  assert.deepEqual(refresh.on.schedule, [{ cron: '29 7 * * 2,5' }]);
  assert.ok('workflow_dispatch' in refresh.on);
  assert.equal(refresh.on.pull_request, undefined);
  assert.deepEqual(refresh.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(refresh.jobs), ['repository-refresh']);
  const job = refresh.jobs['repository-refresh'];
  assert.deepEqual(job.concurrency, workflow.jobs['repository-publish'].concurrency, 'the refresh and the publication share one group that never cancels');
  const gate = job.steps.find(step => step.id === 'gate');
  assert.equal(gate.env.ACTIVE, "${{ vars.COTAL_LINUX_REPOSITORY_REFRESH == 'true' }}");
  assert.equal(gate.env.SCHEDULED, "${{ github.event_name == 'schedule' }}");
  // An inactive schedule skips only while nothing is configured; with settings it fails (linux-repository-trust.test.mjs runs both).
  assert.match(gate.run, /^if \[\[ \$SCHEDULED == true && \$ACTIVE != true \]\]; then\n {2}if \(\( \$\{#missing\[@\]\} < 3 \)\); then\n[^\n]*::error::[^\n]*\n {4}exit 1\n {2}fi\n {2}echo '[^'\n]+'\n {2}echo 'refresh=false' >> "\$GITHUB_OUTPUT"\n {2}exit 0\nfi\n/m,
    'an inactive schedule with nothing configured prints one line and stops; with any setting it fails');
  const publishGate = workflow.jobs['repository-publish'].steps[0];
  const flags = env => Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('HAS_')));
  assert.deepEqual(flags(gate.env), flags(publishGate.env), 'the same names as the publication');
  assert.match(gate.run, /missing: \$\{missing\[\*\]\}"\n {2}exit 1/, 'partly configured fails, naming what is missing');
  const names = job.steps.map(step => step.name ?? step.uses);
  const at = name => names.indexOf(name);
  assert.ok(at('Check the published repository against the release') < at('Re-sign the APT metadata with the signing subkey only'));
  const sign = job.steps[at('Re-sign the APT metadata with the signing subkey only')];
  assert.equal(sign.if, "steps.check.outputs.refresh == 'true'", 'nothing is re-signed unless the check passed and the margin is reached');
  assert.match(sign.run, /check-linux-signing-subkey\.sh[\s\S]*refresh-linux-repository\.sh extend/);
  assert.equal(job.steps.find(step => step.id === 'check').env.COTAL_LINUX_RELEASE_TAG, '${{ steps.release.outputs.tag }}');
  const served = /served=\$\(field Version "\$index"\)\n {2}\[\[ \$served == "\$\{tag#v\}" \]\] \|\| fail "The repository serves Cotal \$served, not the released \$tag\./;
  assert.match(sign.run, /trap '[^']*rm -rf -- "\$GNUPGHOME"' EXIT/);
  const deployed = [at('Deploy the Linux repository site'), at('Read the refreshed Linux repository back')];
  assert.ok(at('Re-sign the APT metadata with the signing subkey only') < deployed[0] && deployed[0] < deployed[1], 'signed, deployed, then read back');
  for (const index of deployed) assert.equal(job.steps[index].if, "steps.check.outputs.refresh == 'true'");
  const publishDeploy = workflow.jobs['repository-publish'].steps.find(step => step.name === 'Deploy the Linux repository site');
  const target = step => step.with.command.match(/ --project-name=\S+ --branch=\S+$/)?.[0];
  assert.equal(target(publishDeploy), ' --project-name=cotal-linux-packages --branch=main');
  assert.equal(target(job.steps[deployed[0]]), target(publishDeploy), 'the refresh and the publication deploy to one site');
  const escalate = job.steps.at(-1);
  assert.equal(escalate.if, 'failure()');
  assert.equal(escalate.env.ESCALATION_URL, '${{ secrets.COTAL_LINUX_REPOSITORY_ESCALATION_URL }}');
  assert.match(escalate.run, /if \[\[ -z \$ESCALATION_URL \]\]; then echo '[^']+'; exit 0; fi/, 'skipped when no private address is set');
  assert.ok(!/discord/i.test(JSON.stringify(refresh)), 'nothing goes to Discord');
  const script = readFileSync(new URL('../desktop/scripts/refresh-linux-repository.sh', import.meta.url), 'utf8');
  assert.match(script, served, 'a repository serving another version than the chosen release fails with that reason, before anything is re-signed');
  assert.ok(script.indexOf('served=$(field Version') < script.indexOf('verify_rpm() {'), 'before the RPM side is read');
  assert.match(script, /^VALIDITY_SECONDS=\$\(\( 14 \* 86400 \)\)$/m);
  assert.match(script, /^MARGIN_SECONDS=\$\(\( 13 \* 86400 \)\)$/m, 'refresh at the second run after a refresh at the latest');
});

test('promotion waits for every Linux job, and the macOS and Windows build keeps its signing steps', () => {
  assert.deepEqual([...workflow.jobs['promote-release'].needs].sort(), ['native-build', 'release', 'release-mac', ...MAC, ...LINUX].sort());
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

// ---------------------------------------------------------------------------------------------------------
// The macOS leg: its source proofs run in jobs of their own beside the package build, and a stage job uploads the
// installers once the build and every proof have passed. A job of its own then attaches them to the release.
const TAG = "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')";

test('no Mac job is waited for, whatever became of it', { skip: !posix }, () => {
  const macs = ['native-build (macos-15, app,dmg)', 'native-build (macos-15-intel, app,dmg)', ...MAC_PROOFS];
  const windows = nativeDone.filter(job => job[0].startsWith('native-build (windows'));
  for (const state of [['queued'], ['in_progress'], [done, 'failure']]) {
    const run = runLoop([{ jobs: [...windows, ...macs.map(name => [name, ...state]), ...linuxJobs()], artifacts: ARTIFACTS }]);
    assert.equal(run.status, 0, `${state}: ${run.out}`);
    assert.deepEqual([run.sleeps, run.uploads.length], [0, 2], state.join(' '));
  }
  const failed = runLoop([{ jobs: [['native-build (windows-2022, nsis,msi)', done, 'failure'], ...macs.map(name => [name, 'queued']), ...linuxJobs()], artifacts: ['desktop-release-Linux-X64'] }]);
  assert.match(failed.out, /::error::Builds ended without installers for: desktop-release-Windows-X64/);
  assert.deepEqual([failed.status, failed.sleeps], [1, 0]);
});

test('the macOS installers are attached by a job that starts once they are staged, and the update file comes after them', { skip: !posix }, () => {
  const job = workflow.jobs['release-mac'];
  assert.deepEqual([[...job.needs].sort(), job.if, job.permissions], [['mac-stage', 'release'], TAG, { contents: 'write' }]);
  const names = job.steps.map(step => step.name ?? step.uses.split('@')[0]);
  assert.deepEqual(names, ['actions/download-artifact', 'Attach the macOS installers', 'Publish the app update feed', 'Report incomplete installer publication']);
  assert.ok(!stepsOf('release').some(step => step.name === 'Publish the app update feed'), 'the update file names the macOS bundles, so it never comes before them');
  const attach = (fails, staged = ['ARM64', 'X64']) => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-mac-attach-'));
    try {
      for (const arch of ['ARM64', 'X64']) {
        mkdirSync(join(root, `installers/desktop-release-macOS-${arch}/dmg`), { recursive: true });
        if (staged.includes(arch)) writeFileSync(join(root, `installers/desktop-release-macOS-${arch}/dmg/${arch}.dmg`), '');
      }
      mkdirSync(join(root, 'bin'));
      writeFileSync(join(root, 'bin/gh'), `#!/usr/bin/env bash\necho "$*" >> "$STUB_ROOT/calls"\n[ "$(wc -l < "$STUB_ROOT/calls")" -gt ${fails} ]\n`, { mode: 0o755 });
      writeFileSync(join(root, 'bin/sleep'), '#!/usr/bin/env bash\n', { mode: 0o755 });
      const run = spawnSync('bash', ['--noprofile', '--norc', '-c', job.steps[1].run], { cwd: root, encoding: 'utf8', timeout: 20_000, env: { PATH: `${join(root, 'bin')}:/usr/bin:/bin`, STUB_ROOT: root, TAG: 'v1.2.3' } });
      const calls = existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') : [];
      return { status: run.status, out: run.stdout + run.stderr, calls };
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
  const upload = arch => `release upload v1.2.3 --clobber installers/desktop-release-macOS-${arch}/dmg/${arch}.dmg`;
  const clean = attach(0);
  assert.deepEqual([clean.status, clean.calls], [0, [upload('ARM64'), upload('X64')]], clean.out);
  const twice = attach(2);
  assert.deepEqual([twice.status, twice.calls], [0, [upload('ARM64'), upload('ARM64'), upload('ARM64'), upload('X64')]], twice.out);
  const never = attach(99);
  assert.deepEqual([never.status, never.calls.length], [1, 3], never.out);
  assert.match(never.out, /::error::the upload of the installers from desktop-release-macOS-ARM64 failed 3 times/);
  assert.equal(attach(0, ['ARM64']).status, 1, 'an empty set of files is no release');
});

test('on a tag run none of the macOS jobs is skipped by its own condition', () => {
  for (const name of MAC) {
    const condition = workflow.jobs[name].if;
    const holds = condition === TAG || new Function('inputs', `return (${condition.replaceAll('github.event_name', 'push')});`)({}) === true;
    assert.ok(holds, `${name} runs on a tag push`);
  }
});

test('the macOS source proofs run in their own job on both Macs, and none is optional', () => {
  const job = workflow.jobs['mac-proofs'];
  assert.ok(job, 'job mac-proofs');
  assert.deepEqual(job.strategy.matrix.os, ['macos-15', 'macos-15-intel']);
  assert.equal(job['runs-on'], '${{ matrix.os }}');
  assert.equal(job.needs, undefined, 'the proofs start with the package build');
  // Each row: the command, and whether Windows keeps it in the native build.
  const proofs = [['pnpm smoke:daemon-transport', true], ['pnpm --dir desktop test', true], ['cargo test --locked', true], ['pnpm smoke:daemon-install-native', true], ['pnpm smoke:daemon-repair-takeover', true],
    ['--retained-app-connectors-only', false], ['pnpm smoke:daemon-desktop-agent-apps', false], ['cargo check --locked', false]];
  for (const [needle, windows] of proofs) {
    assert.equal(stepsOf('mac-proofs').filter(step => (step.run ?? '').includes(needle)).length, 1, `${needle} runs once in mac-proofs`);
    const native = stepsOf('native-build').filter(step => (step.run ?? '').includes(needle));
    if (windows) {
      assert.equal(native.length, 1, `${needle} stays in the native build for Windows`);
      assert.equal(native[0].if, "runner.os == 'Windows'", `${needle} no longer runs on the Macs in the native build`);
    } else assert.equal(native.length, 0, `${needle} left the native build`);
  }
  assert.ok(!JSON.stringify(job).includes('continue-on-error'), 'no optional step');
  const text = JSON.stringify(job);
  assert.ok(!text.includes('secrets.'), 'mac-proofs holds no secret');
  assert.ok(!/contents:\s*write|"contents":"write"/.test(text) && job.permissions === undefined, 'mac-proofs can not write');
});

test('the type check of the macOS updater branch runs on a runtime prepared in the proof job, unsigned', () => {
  const steps = stepsOf('mac-proofs');
  const at = needle => steps.findIndex(step => (step.run ?? '').includes(needle));
  assert.ok(at('seeded-connectors') >= 0 && at('prepare:runtime') > at('seeded-connectors') && at('cargo check --locked') > at('prepare:runtime'), 'seeded connectors, then the runtime, then the type check');
  assert.ok(!JSON.stringify(steps).includes('COTAL_RUNTIME_SIGNING'), 'the proof job signs nothing');
  assert.ok(!steps.some(step => (step.run ?? '').includes('check:runtime')), 'check:runtime stays where the packaged runtime is');
});

test('the native build keeps the packaging and stages only Windows, and records the digest of the macOS files right after the validation upload', () => {
  const steps = stepsOf('native-build');
  const names = steps.map(step => step.name);
  const upload = names.indexOf('Upload built desktop packages');
  assert.ok(upload >= 0);
  assert.equal(names[upload + 1], 'Record the digest of the built macOS files', 'the digest comes right after the validation upload');
  assert.equal(names[upload + 2], 'Upload the digest of the built macOS files');
  const digestUpload = steps[upload + 2];
  assert.equal(digestUpload.with.name, 'desktop-digest-${{ runner.os }}-${{ runner.arch }}');
  assert.equal(digestUpload.with['if-no-files-found'], 'error');
  for (const step of steps.slice(upload + 1, upload + 3)) assert.match(step.if, /runner\.os == 'macOS'/);
  const stage = steps.find(step => step.name === 'Stage release installers');
  assert.equal(stage.if, `runner.os == 'Windows' && ${TAG}`, 'the native build stages Windows only');
  for (const name of ['Prepare release signing', 'Build desktop packages', 'Notarize and staple the macOS disk image', 'Verify compiled updater release inputs', 'Verify the macOS bundle signature seals the whole app', 'Verify macOS window-scoped Dock presence, focus and reopen', 'Verify the cotal command from the macOS disk image', 'Remove temporary signing material'])
    assert.ok(names.includes(name), `native-build keeps ${name}`);
  assert.ok(names.indexOf('Verify macOS window-scoped Dock presence, focus and reopen') > upload && names.indexOf('Verify the cotal command from the macOS disk image') > upload, 'the two disk-image proofs stay in the job that stages');
});

test('an upload of the built files that fails is sent once more, and the job fails only when that fails too', () => {
  const steps = stepsOf('native-build'), named = name => steps.find(step => step.name === name), at = name => steps.indexOf(named(name));
  for (const [first, id] of [['Upload built desktop packages', 'packages'], ['Upload the digest of the built macOS files', 'digest']]) {
    const one = named(first), two = named(`${first} again`);
    assert.equal(one.id, id);
    assert.equal(one['continue-on-error'], true, `${first}: the first failure doesn't end the job`);
    assert.equal(two['continue-on-error'], undefined, `${first}: the second one does`);
    assert.equal(two.if, `steps.${id}.outcome == 'failure'`);
    assert.equal(two.uses, one.uses);
    assert.deepEqual(two.with, { ...one.with, overwrite: true }, 'the same files under the same name, also where the first try left a part');
    assert.ok(at(first) < at('Wait before the second upload') && at('Wait before the second upload') < at(`${first} again`));
    assert.match(named('Wait before the second upload').if, new RegExp(`steps\\.${id}\\.outcome == 'failure'`));
  }
});

test('the digest of the macOS files is recorded and uploaded only where an update bundle is built, the same condition that renames it', () => {
  // createUpdaterArtifacts is set only in the release branch of the build step, so the update bundle and its signature
  // exist on a tag build and nowhere else. A pull request, a candidate dispatch and the weekly run build neither.
  const steps = stepsOf('native-build');
  const rename = steps.find(step => step.name === 'Name the macOS update bundle after its disk image');
  const wanted = "runner.os == 'macOS' && steps.build.outputs.updater == 'true'";
  assert.equal(rename.if, wanted, 'the rename step is the condition to copy');
  for (const name of ['Record the digest of the built macOS files', 'Upload the digest of the built macOS files'])
    assert.equal(steps.find(step => step.name === name).if, wanted, `${name} runs only where the update bundle is built`);
});

test('the record step needs the update bundle and its signature, which is why it must not run where none is built', { skip: !posix || spawnSync('shasum', ['--version']).error }, () => {
  const steps = stepsOf('native-build');
  const record = steps.find(step => step.name === 'Record the digest of the built macOS files');
  const root = mkdtempSync(join(tmpdir(), 'desktop-digest-'));
  try {
    const bundle = join(root, 'desktop/src-tauri/target/release/bundle');
    mkdirSync(join(bundle, 'dmg'), { recursive: true });
    writeFileSync(join(bundle, 'dmg/Cotal_1.0.0_aarch64.dmg'), 'disk image');
    const run = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', record.run], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: join(root, 'tmp') } });
    assert.notEqual(run.status, 0, 'without an update bundle the record step fails, so it must not run off a tag');
    mkdirSync(join(bundle, 'macos'), { recursive: true });
    writeFileSync(join(bundle, 'macos/Cotal_1.0.0_aarch64.app.tar.gz'), 'update bundle');
    writeFileSync(join(bundle, 'macos/Cotal_1.0.0_aarch64.app.tar.gz.sig'), 'signature');
    const built = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', record.run], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: join(root, 'tmp') } });
    assert.equal(built.status, 0, `with the update bundle it records: ${built.stdout}${built.stderr}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('off a tag no job that stages or checks installers runs, so nothing waits for files only a tag build makes', () => {
  assert.equal(workflow.jobs['mac-stage'].if, TAG);
  assert.equal(workflow.jobs['linux-stage'].if, TAG);
  const steps = stepsOf('native-build');
  for (const name of ['Stage release installers', 'Name the macOS update bundle after its disk image', 'Record the digest of the built macOS files', 'Upload the digest of the built macOS files']) {
    const condition = steps.find(step => step.name === name).if;
    const offTag = new Function('runner', 'steps', 'push', `return (${condition.replaceAll('github.event_name', 'push').replace(/startsWith\([^)]*\)/g, 'false')});`);
    for (const os of ['macOS', 'Windows']) assert.equal(offTag({ os }, { build: { outputs: { updater: 'false' } } }, 'pull_request'), false, `${name} is skipped off a tag on ${os}`);
  }
});

test('the macOS stage job uploads the installers last, from the files that were built and checked', () => {
  const stage = workflow.jobs['mac-stage'];
  assert.ok(stage, 'job mac-stage');
  assert.deepEqual([...stage.needs].sort(), ['mac-proofs', 'native-build'], 'it waits for every macOS and Windows build and for every macOS proof');
  assert.equal(stage.if, TAG);
  assert.equal(stage['runs-on'], 'ubuntu-24.04');
  assert.deepEqual(stage.strategy.matrix.include.map(row => row.arch).sort(), ['ARM64', 'X64']);
  const text = JSON.stringify(stage);
  for (const absent of ['actions/checkout', 'pnpm ', 'cargo ', 'tauri build', 'secrets.', 'continue-on-error', 'contents: write']) assert.ok(!text.includes(absent), `no ${absent} in the stage job`);
  assert.equal(stage.permissions, undefined);
  const downloads = stage.steps.filter(step => step.uses?.startsWith('actions/download-artifact@')).map(step => step.with.name).sort();
  assert.deepEqual(downloads, ['desktop-digest-macOS-${{ matrix.arch }}', 'desktop-validation-macOS-${{ matrix.arch }}']);
  const upload = stage.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with.name, 'desktop-release-macOS-${{ matrix.arch }}');
  assert.equal(stage.steps.at(-1), upload, 'the upload is the last step');
  const check = stage.steps.findIndex(step => step.name === 'Check these are the files that were built');
  assert.ok(check > stage.steps.findIndex(step => step.uses?.startsWith('actions/download-artifact@')) && check < stage.steps.indexOf(upload), 'the check comes after the downloads and before the upload');
});

test('the digest records, and the stage job checks, the same selection of files that the stage upload would pick', () => {
  const selection = text => /find \. -type f (\\\([^)]*\\\))/.exec(text)?.[1];
  const record = stepsOf('native-build').find(step => step.name === 'Record the digest of the built macOS files');
  const check = stepsOf('mac-stage').find(step => step.name === 'Check these are the files that were built');
  const upload = stepsOf('mac-stage').find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.ok(selection(record?.run) && selection(record.run) === selection(check?.run), 'both use one find expression');
  for (const kind of ['*.dmg', '*.deb', '*.rpm', '*.msi', '*.exe', '*.app.tar.gz', '*.app.tar.gz.sig', '*-setup.exe.sig'])
    assert.ok(selection(check.run).includes(`'${kind}'`) && String(upload.with.path).includes(`/${kind}`), `${kind} is checked and uploaded`);
});

test('the stage job checks the digest: it passes the files that were built and refuses everything else', { skip: !posix || spawnSync('sha256sum', ['--version']).error }, () => {
  const check = stepsOf('mac-stage').find(step => step.name === 'Check these are the files that were built');
  assert.ok(check?.run, 'the check step');
  const files = { 'dmg/Cotal_1.0.0_aarch64.dmg': 'disk image', 'macos/Cotal_1.0.0_aarch64.app.tar.gz': 'update bundle', 'macos/Cotal_1.0.0_aarch64.app.tar.gz.sig': 'signature' };
  const scenario = mutate => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-stage-'));
    try {
      const bundle = join(root, 'desktop/src-tauri/target/release/bundle');
      for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(bundle, file)), { recursive: true }); writeFileSync(join(bundle, file), text); }
      mkdirSync(join(root, 'tmp/digest'), { recursive: true });
      const digest = join(root, 'tmp/digest/desktop-digest.txt');
      const made = spawnSync('bash', ['-c', `cd "${bundle}" && find . -type f \\( -name '*.dmg' -o -name '*.app.tar.gz' -o -name '*.app.tar.gz.sig' \\) | LC_ALL=C sort | xargs sha256sum > "${digest}"`]);
      assert.equal(made.status, 0, String(made.stderr));
      mutate({ bundle, digest, root });
      const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', check.run], { cwd: root, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH, RUNNER_TEMP: join(root, 'tmp') } });
      return { status: result.status, out: result.stdout + result.stderr };
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
  const ok = scenario(() => {});
  assert.equal(ok.status, 0, ok.out);
  const refused = {
    'a missing digest file': ({ digest }) => rmSync(digest),
    'an empty digest file': ({ digest }) => writeFileSync(digest, ''),
    'a missing entry': ({ digest }) => writeFileSync(digest, readFileSync(digest, 'utf8').split('\n').filter(Boolean).slice(1).join('\n') + '\n'),
    'an entry for a file that is not there': ({ digest }) => writeFileSync(digest, readFileSync(digest, 'utf8').replace('Cotal_1.0.0_aarch64.dmg', 'Cotal_1.0.0_gone.dmg')),
    'a changed file': ({ bundle }) => writeFileSync(join(bundle, 'macos/Cotal_1.0.0_aarch64.app.tar.gz'), 'replaced'),
    'a changed signature': ({ bundle }) => writeFileSync(join(bundle, 'macos/Cotal_1.0.0_aarch64.app.tar.gz.sig'), 'replaced'),
    'a second disk image the digest does not list': ({ bundle }) => writeFileSync(join(bundle, 'dmg/Cotal_1.0.0_x64.dmg'), 'another'),
    'an installer of another kind': ({ bundle }) => writeFileSync(join(bundle, 'dmg/Cotal_1.0.0_x64-setup.exe'), 'not a mac file'),
  };
  for (const [label, mutate] of Object.entries(refused)) {
    const run = scenario(mutate);
    assert.notEqual(run.status, 0, `${label} is refused`);
    assert.match(run.out, /::error::/, `${label}: the refusal says why`);
  }
});

test('promotion waits for the macOS jobs as well as every Linux job', () => {
  const needs = [...workflow.jobs['promote-release'].needs];
  for (const name of ['native-build', 'release', 'release-mac', ...MAC, ...LINUX]) assert.ok(needs.includes(name), `promote-release needs ${name}`);
  assert.equal(workflow.jobs.release.needs, undefined, 'the release job waits by its own loop, not by needs');
});

// ---------------------------------------------------------------------------------------------------------
// The Linux package update proof runs alone on its dispatch, and a run without its input starts the same jobs as before.
const PROOF_ONLY = "github.event_name == 'workflow_dispatch' && inputs.linux_package_update";
const DEFAULT_GUARD = "!inputs.codex_windows_preserve_files && !inputs.updater_closed_window && !inputs.updater_closed_window_preference && !inputs.updater_windows_resume_service && !inputs.updater_windows_idle_manager && (inputs.updater_windows_install_again == 'off' || !inputs.updater_windows_install_again)";
// The generated version PR skips the two browser suites (#13255).
const VERSION_PR_SKIP = "!(github.event_name == 'pull_request' && github.base_ref == 'main' && github.head_ref == 'changeset-release/main' && github.event.pull_request.head.repo.full_name == github.repository)";
// Each job's `if` without the proof input, as main has it. A job that runs by default gains the one negated term and nothing else.
const RECORDED = {
  'render': `${VERSION_PR_SKIP} && ${DEFAULT_GUARD}`,
  'mac-proofs': DEFAULT_GUARD,
  'linux-package': DEFAULT_GUARD,
  'linux-daemon': DEFAULT_GUARD,
  'linux-systemd-installed': DEFAULT_GUARD,
  'linux-systemd-hosted': DEFAULT_GUARD,
  'linux-desktop-unit': DEFAULT_GUARD,
  'linux-rpm-files': DEFAULT_GUARD,
  'linux-deb': DEFAULT_GUARD,
  'linux-rpm-command': DEFAULT_GUARD,
  'linux-deb-service': DEFAULT_GUARD,
  'clean-computer-linux': `!startsWith(github.ref, 'refs/tags/v') && ${DEFAULT_GUARD}`,
  'native-build': "!inputs.updater_closed_window && !inputs.updater_closed_window_preference && !inputs.updater_windows_resume_service && !inputs.updater_windows_idle_manager && (inputs.updater_windows_install_again == 'off' || !inputs.updater_windows_install_again)",
  'control-feedback': VERSION_PR_SKIP,
  'mac-stage': "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
  'linux-stage': "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
  'repository-publish': "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
  'updater-arm': "inputs.updater_apply",
  'updater-followup': "inputs.updater_apply",
  'updater-closed-window': "github.event_name == 'workflow_dispatch' && inputs.updater_closed_window",
  'updater-closed-window-preference': "github.event_name == 'workflow_dispatch' && inputs.updater_closed_window_preference",
  'updater-windows': "inputs.updater_apply || inputs.updater_windows_resume_service || inputs.updater_windows_idle_manager || inputs.updater_windows_automatic_agent_retry || inputs.updater_windows_install_again == 'automatic' || inputs.updater_windows_install_again == 'manual' || inputs.updater_windows_install_again == 'finish'",
  'release': "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
  'release-mac': "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
};
const DEFAULTS = Object.keys(RECORDED).filter(name => RECORDED[name] === undefined || RECORDED[name].startsWith('!'));
// A condition as GitHub reads it: the `${{ }}` wrapper of a folded block dropped and its line breaks read as spaces.
const bare = condition => condition === undefined ? undefined : condition.replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').replace(/\s+/g, ' ').trim();
// An ordinary pull request from a branch of this repository; the version PR's own branch is never simulated here.
const runs = (condition, event, inputs) => condition === undefined || new Function('inputs', 'github', 'startsWith', `return (${bare(condition)});`)(
  inputs, { event_name: event, ref: event === 'pull_request' ? 'refs/pull/1/merge' : 'refs/heads/branch', repository: 'Cotal-AI/Cotal',
    base_ref: event === 'pull_request' ? 'main' : '', head_ref: event === 'pull_request' ? 'branch' : '',
    event: event === 'pull_request' ? { pull_request: { head: { repo: { full_name: 'Cotal-AI/Cotal' } } } } : {} },
  (text, prefix) => String(text).startsWith(prefix)) === true;

test('the package update proof runs only on its own dispatch input', () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.linux_package_update.type, 'boolean');
  assert.equal(workflow.on.workflow_dispatch.inputs.linux_package_update.default, false);
  assert.equal(workflow.jobs['package-update-build'].if, PROOF_ONLY);
  assert.equal(workflow.jobs['package-update-proof'].if, PROOF_ONLY);
  assert.deepEqual(workflow.jobs['package-update-proof'].needs, ['package-update-build']);
  assert.deepEqual(workflow.jobs['package-update-proof'].strategy.matrix, { system: ['ubuntu', 'fedora', 'enterprise-linux'], route: ['timer', 'cli', 'app'] });
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name.startsWith('package-update-')) continue;
    assert.ok(!JSON.stringify(job.needs ?? []).includes('package-update-'), `${name} does not wait for the proof`);
  }
});

test('every job that runs by default gains only the negated proof term, and every other job keeps its condition', () => {
  assert.deepEqual(Object.keys(workflow.jobs).filter(name => !name.startsWith('package-update-') && name !== 'promote-release').sort(), Object.keys(RECORDED).sort());
  for (const name of DEFAULTS) {
    const expected = RECORDED[name] === undefined ? '!inputs.linux_package_update' : `!inputs.linux_package_update && ${RECORDED[name]}`;
    assert.equal(bare(workflow.jobs[name].if), expected, name);
  }
  for (const name of Object.keys(RECORDED).filter(name => !DEFAULTS.includes(name))) assert.equal(bare(workflow.jobs[name].if), RECORDED[name], name);
  assert.equal(workflow.jobs['promote-release'].if, undefined);
});

test('a pull request starts the same jobs as before, and the proof dispatch starts only the proof', () => {
  const started = (event, inputs) => Object.keys(workflow.jobs).filter(name => name !== 'promote-release' && runs(workflow.jobs[name].if, event, inputs)).sort();
  const before = Object.keys(RECORDED).filter(name => runs(RECORDED[name], 'pull_request', {})).sort();
  assert.deepEqual(before, [...DEFAULTS].sort());
  assert.deepEqual(started('pull_request', {}), before);
  assert.deepEqual(started('schedule', {}), [...DEFAULTS].sort());
  assert.deepEqual(started('workflow_dispatch', { linux_package_update: true }), ['package-update-build', 'package-update-proof', 'package-update-worker']);
});
