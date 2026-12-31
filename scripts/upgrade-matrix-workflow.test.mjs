import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { parse } from 'yaml';
import { planRelease, splitJobsMatrix } from './upgrade-matrix-plan.mjs';
import { expectedTrustRemedy } from './project-trust-upgrade.mjs';
import { knownRefusals } from './upgrade-matrix-refusals.mjs';
import { matchSource16410Refusal, source16410Refusals } from './source-16410-refusal.mjs';
import { manualNpmProbeFixture } from './candidate-manual-npm-test-fixture.mjs';
import { endedSeatAssertion, retainedSeatAssertion } from './hosted-consent-seat.mjs';
const text = readFileSync(new URL('../.github/workflows/automatic-update-platforms.yml', import.meta.url), 'utf8');
const workflow = parse(text);
const summary = workflow.jobs['release-summary'].steps.find(s => s.name === 'Verify expected coordinate census and assertion contract').run;
const program = summary.split("<<'NODE'\n")[1].split('\nNODE')[0];
test('the cells outside arm64 Macs start together and the arm64 Mac cells run at most four at a time', () => {
  const plan = planRelease({ inputs: { phase: 'candidate', source_sha: 'a'.repeat(40), target_version: '0.195.1', profile: 'bounded' } }, { eventName: 'workflow_dispatch', sourceVersion: '0.195.0' });
  const { armMac, other } = splitJobsMatrix(plan.cells);
  const cells = workflow.jobs['release-cells'];
  const arm = workflow.jobs['release-cells-arm-mac'];
  assert.equal(plan.matrix.include.length, 56);
  assert.equal(other.include.length, 38);
  assert.equal(cells.strategy['max-parallel'], 56);
  assert(cells.strategy['max-parallel'] >= other.include.length, 'the uncapped job must not wait');
  assert.equal(arm.strategy['max-parallel'], 4);
  assert(armMac.include.length > arm.strategy['max-parallel'], 'the cap must bind');
  assert.deepEqual(cells.needs, ['select', 'release-pack', 'release-next']);
  assert.deepEqual(arm.needs, cells.needs);
  assert.equal(arm.if, cells.if);
  assert(cells.if.startsWith('${{ !cancelled() && '), 'cancelling the run must end the queued cells of both jobs');
  assert(cells.if.includes("needs.select.outputs.applicable == 'true'"), 'a plan with no cells must skip both jobs before their matrices are read');
  assert.equal(cells.strategy['fail-fast'], false);
  assert.equal(arm.strategy['fail-fast'], false);
  assert.equal(cells['runs-on'], '${{ matrix.runner }}');
  assert.equal(arm['runs-on'], cells['runs-on']);
  assert.equal(arm.name, cells.name);
  assert.equal(arm['timeout-minutes'], cells['timeout-minutes']);
  assert.equal(cells.strategy.matrix, '${{ fromJSON(needs.select.outputs.matrix-other) }}');
  assert.equal(arm.strategy.matrix, '${{ fromJSON(needs.select.outputs.matrix-arm-mac) }}');
  assert.equal(cells.concurrency, undefined);
  assert.equal(arm.concurrency['cancel-in-progress'], false, 'a started cell always finishes');
  assert.equal(arm.concurrency.queue, undefined, 'a newer release replaces the cell that waits');
  assert.equal(arm.concurrency.group, "${{ github.event_name == 'workflow_run' && format('upgrade-published-{0}', matrix.id) || format('upgrade-{0}-{1}', matrix.id, github.run_id) }}");
  assert(plan.matrix.include.some(cell => cell.platform === 'darwin'));
  assert(plan.matrix.include.some(cell => cell.platform === 'linux'));
  assert(plan.matrix.include.some(cell => cell.platform === 'win32'));
  assert.equal(workflow.jobs['release-native'].strategy['max-parallel'], 3);
});
test('both cell jobs run the same steps, every required cell is in exactly one matrix, and the summary waits for both', () => {
  const cells = workflow.jobs['release-cells'];
  const arm = workflow.jobs['release-cells-arm-mac'];
  assert(cells.steps.length > 0);
  assert.deepEqual(arm.steps, cells.steps, 'the two cell jobs must run the same step list');
  assert.equal(text.match(/^    steps: &cell-steps$/gm)?.length, 1);
  assert.equal(text.match(/^    steps: \*cell-steps$/gm)?.length, 1);
  for (const phase of ['candidate', 'published']) {
    const plan = planRelease({ inputs: { phase, source_sha: 'a'.repeat(40), target_version: '0.195.1', profile: 'bounded' } }, { eventName: 'workflow_dispatch', sourceVersion: '0.195.0' });
    const { armMac, other } = splitJobsMatrix(plan.cells);
    const ids = [...armMac.include, ...other.include].map(cell => cell.id);
    assert.equal(new Set(ids).size, ids.length, 'a cell is in both matrices');
    assert.deepEqual([...ids].sort(), [...plan.expectedIDs].sort(), 'every required cell is in exactly one matrix');
  }
  const needs = workflow.jobs['release-summary'].needs;
  for (const name of ['select', 'release-native', 'release-native-arm-mac', 'release-native-arm-mac-retry', 'release-pack', 'release-next', 'release-cells', 'release-cells-arm-mac']) assert(needs.includes(name), `release-summary must need ${name}`);
  assert.equal(needs.length, 8);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === 'release-summary') continue;
    const dependencies = [job.needs ?? []].flat();
    assert(!dependencies.includes('release-cells-arm-mac'), `${name} would wait for the capped arm64 Mac job`);
  }
});
test('no darwin arm64 cell can land in the uncapped job, and no other cell in the capped one', () => {
  assert.deepEqual(Object.keys(workflow.jobs.select.outputs).filter(key => key.startsWith('matrix')).sort(), ['matrix-arm-mac', 'matrix-other']);
  const script = workflow.jobs.select.steps.find(s => s.id === 'plan').with.script;
  assert(script.includes("'matrix-arm-mac': JSON.stringify(matrices.armMac)"));
  assert(script.includes("'matrix-other': JSON.stringify(matrices.other)"));
  assert(!script.includes('jobsMatrix'), 'the selector must publish the split matrices only');
  assert(!script.includes('head_commit'), 'the planned cells must not depend on a commit message, so no switch can empty a matrix');
  for (const phase of ['candidate', 'published']) {
    for (const version of ['0.195.1', '0.164.7']) {
      const plan = planRelease({ inputs: { phase, source_sha: 'a'.repeat(40), target_version: version, profile: 'bounded' } }, { eventName: 'workflow_dispatch', sourceVersion: version === '0.195.1' ? '0.195.0' : '0.164.6' });
      const { armMac, other } = splitJobsMatrix(plan.cells);
      const uncapped = other.include.filter(cell => cell.platform === 'darwin' || cell.runner === 'macos-15');
      assert.deepEqual(uncapped.map(cell => cell.id), [], 'a darwin arm64 cell is in the uncapped job');
      assert(armMac.include.every(cell => cell.runner === 'macos-15'));
      for (const cell of plan.cells.filter(cell => cell.required && cell.runner === 'macos-15')) assert(armMac.include.some(row => row.id === cell.id), `${cell.id} is not in the capped job`);
    }
  }
});
test('the arm64 Mac builder is retried once in the same run, only when it got no machine', () => {
  const native = workflow.jobs['release-native'];
  const first = workflow.jobs['release-native-arm-mac'];
  const retry = workflow.jobs['release-native-arm-mac-retry'];
  const arm = { platform: 'darwin', arch: 'arm64', runner: 'macos-15' };
  assert(!native.strategy.matrix.include.some(row => row.runner === 'macos-15'), 'the arm64 Mac builder is in the shared matrix');
  assert.equal(native.strategy.matrix.include.length, 5);
  for (const job of [first, retry]) {
    assert.deepEqual(job.strategy.matrix.include, [arm]);
    assert.equal(job['runs-on'], native['runs-on']);
    assert.equal(job['timeout-minutes'], native['timeout-minutes']);
    assert.deepEqual(job.steps, native.steps, 'every builder runs the same steps');
    assert.equal(job.permissions, undefined);
    assert.equal(job.environment, undefined);
  }
  assert.equal(text.match(/^    steps: &native-steps$/gm)?.length, 1);
  assert.equal(text.match(/^    steps: \*native-steps$/gm)?.length, 2);
  assert.equal(native.steps[0].id, 'acquired');
  assert.equal(native.steps[0].run, 'echo "acquired=true" >> "$GITHUB_OUTPUT"');
  assert.equal(native.steps[0].if, undefined, 'the marker must be the first step and always run');
  assert.equal(first.outputs.acquired, '${{ steps.acquired.outputs.acquired }}');
  assert.equal(first.needs, 'select');
  assert.equal(first.if, native.if);
  assert.deepEqual(retry.needs, ['select', 'release-native-arm-mac']);
  assert.equal(retry.if, "${{ !cancelled() && needs.select.result == 'success' && needs.select.outputs.applicable == 'true' && needs.release-native-arm-mac.outputs.acquired != 'true' }}");
  assert(!retry.if.includes("'cancelled'"), 'the result of a job the host gave no machine is not documented');
  const uploads = native.steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'));
  for (const step of uploads) {
    assert.equal(step.with['if-no-files-found'], 'error');
    assert.equal(step.with.overwrite, undefined, 'a retry must not replace an upload');
  }
  const waiting = Object.entries(workflow.jobs).filter(([, job]) => [job.needs ?? []].flat().includes('release-native-arm-mac')).map(([name]) => name);
  assert.deepEqual(waiting.sort(), ['release-native-arm-mac-retry', 'release-pack', 'release-summary']);
});
test('the pack runs on either arm64 Mac builder and never after a cancel, and nothing after it is skipped by the unused one', () => {
  const pack = workflow.jobs['release-pack'];
  assert.deepEqual(pack.needs, ['select', 'release-native', 'release-native-arm-mac', 'release-native-arm-mac-retry']);
  assert.equal(pack.if, "${{ !cancelled() && needs.select.result == 'success' && needs.select.outputs.applicable == 'true' && needs.release-native.result == 'success' && (needs.release-native-arm-mac.result == 'success' || needs.release-native-arm-mac-retry.result == 'success') }}");
  const next = workflow.jobs['release-next'];
  assert.deepEqual(next.needs, ['select', 'release-native', 'release-pack']);
  assert(next.if.startsWith("${{ !cancelled() && needs.select.result == 'success' && needs.select.outputs.applicable == 'true' && needs.release-native.result == 'success' && needs.release-pack.result == 'success' && "));
  assert(next.if.endsWith(" }}"));
  for (const job of [pack, next]) {
    const assemble = job.steps.find(step => step.name === 'Assemble and guard the complete source-matched native closure');
    assert(assemble.run.includes('node scripts/seat-assemble-natives.mjs'));
    assert(assemble.run.includes('node scripts/workspace-assemble-natives.mjs'));
    assert.equal(assemble.env.SEAT_NATIVE_DARWIN_ARM64, '${{ runner.temp }}/release-natives/release-seat-darwin-arm64/peercred.node');
    assert.equal(assemble.env.WORKSPACE_NATIVE_DARWIN_ARM64, '${{ runner.temp }}/release-natives/release-workspace-darwin-arm64');
    assert.equal(job.steps.find(step => step.with?.pattern === 'release-*')?.uses.startsWith('actions/download-artifact@'), true);
  }
  const record = workflow.jobs['release-summary'].steps.find(step => step.name === 'Record the arm64 Mac builder and its retry');
  assert.equal(record.if, 'always()');
  // The host refuses a workflow that calls a status function outside an `if:`.
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const part of [job.env, job.outputs, ...(job.steps ?? []).flatMap(step => [step.env, step.with, step.run])]) {
      assert(!/\b(?:cancelled|success|failure|always)\(\)/.test(JSON.stringify(part ?? '')), `${name} calls a status function outside an if`);
    }
  }
  assert.equal(record.env.FIRST_RESULT, '${{ needs.release-native-arm-mac.result }}');
  assert.equal(record.env.FIRST_ACQUIRED, '${{ needs.release-native-arm-mac.outputs.acquired }}');
  assert.equal(record.env.RETRY_RESULT, '${{ needs.release-native-arm-mac-retry.result }}');
  const notice = "The first builder stays a cancelled job, so this run's conclusion reads cancelled or failure even when every cell passed. Read this job's result and the coordinate census below instead.";
  const lines = record.run.split('\n');
  const at = lines.findIndex(line => line.includes(notice));
  assert(at > 0, 'the summary must say how to read a run whose arm64 Mac builder was retried');
  assert.equal(lines.filter(line => line.includes(notice)).length, 1);
  const opened = lines.slice(0, at).findLastIndex(line => line.trim().startsWith('if '));
  assert.equal(lines[opened].trim(), 'if [ "$RETRY_RESULT" = success ]; then', 'the notice is written only after a retry that succeeded');
  assert(!lines.slice(opened + 1, at).some(line => /^\s*(fi|else|elif)\b/.test(line)), 'the notice must sit inside that condition');
  assert(lines.slice(at + 1).some(line => line.trim() === 'fi'));
  const census = workflow.jobs['release-summary'].steps;
  assert(census.indexOf(record) < census.findIndex(step => step.name === 'Verify expected coordinate census and assertion contract'), 'the census the notice points to comes after it');
});
test('paired next-hop builders are explicit in both phases and stamp B and C before building', () => {
  assert(!workflow.jobs['release-native'].if.includes("phase == 'candidate'"));
  assert(!workflow.jobs['release-next'].if.includes("phase == 'candidate'"));
  const pack = workflow.jobs['release-pack'];
  const ordinary = pack.steps.find(step => step.name === 'Pack exact candidate version using the guarded harness packer');
  assert.equal(ordinary.if, "needs.select.outputs.phase == 'candidate'");
  const published = pack.steps.find(step => step.name === 'Fetch exact published A package closure without rebuilding');
  assert.equal(published.if, "needs.select.outputs.phase == 'published'");
  assert.equal(published.run, 'node scripts/fetch-published-candidate.mjs --version "$TARGET_VERSION" --source "$SOURCE_SHA" --source-root "$GITHUB_WORKSPACE/product" --output "$RUNNER_TEMP/release-candidate"');
  const next = workflow.jobs['release-next'];
  assert(next.steps.some(step => step.with?.path === 'product' && step.with.ref.includes('needs.select.outputs.source')));
  assert(!next.steps.some(step => step.run?.includes('pnpm --workspace-concurrency 3 build')));
  assert(next.steps.some(step => step.run?.includes('node scripts/pack-candidate-next.mjs --source-root')));
  assert(next.steps.some(step => step.run?.includes('--offset 2000')));
  assert.equal(workflow.jobs['release-cells'].strategy['max-parallel'], 56);
  for (const job of ['release-native', 'release-pack', 'release-next']) assert(workflow.jobs[job]);
});
test('Corepack Node fallback runs on the frozen source independently of the upgrade coordinates', () => {
  const job = workflow.jobs['release-corepack-node-fallback'];
  assert.equal(job.needs, 'select');
  // The frozen-source probe belongs to the release matrix, not the focused push modes.
  assert.equal(job.if, [
    "needs.select.outputs.applicable == 'true'",
    ...['windows-job-only', 'windows-baseline-only', 'mac-controls-only', 'mac-transition-only', 'scheduler-only', 'installer-only']
      .map(mode => `!contains(github.event.head_commit.message, '[${mode}]')`),
  ].join(' && '));
  assert.equal(job.steps[0].with.ref, '${{ needs.select.outputs.source }}');
  assert.equal(job.steps[0].with['persist-credentials'], false);
  assert(job.steps.some(step => step.run?.includes('node bin/smoke/update-registry-arrival.smoke.mjs corepack-node-fallback')));
});
test('paired routes preserve ordinary published arguments and bind artifact receipts', () => {
  const cells = workflow.jobs['release-cells'];
  const run = cells.steps.find(step => step.name === 'Run one real product upgrade coordinate').run;
  assert(run.includes("'source-0.164.10-daemon-self-chain': 'daemon'"));
  assert(run.includes("'candidate-next-stopped-daemon-self': 'daemon'"));
  assert(run.includes("'candidate-next-disabled-daemon-self': 'daemon'"));
  assert(run.includes("'candidate-next-stopped-desktop-self': 'daemon'"));
  assert(run.includes("'candidate-next-second-self': 'daemon'"));
  assert(run.includes("'candidate-next-manual-npm': 'daemon'"));
  assert(run.includes("'candidate-next-installer-rerun': 'daemon'"));
  assert(run.includes("'--next-hop-source', cell.chain ? '0.164.10' : 'candidate'"));
  assert(run.includes("'--next-hop-phase', process.env.PHASE"));
  assert(run.includes("if (cell.stoppedDaemonBeforeUpdate) args.push('--stopped-daemon-before-update', 'true')"));
  assert(run.includes("if (cell.disabledDaemonBeforeUpdate) args.push('--disabled-daemon-before-update', 'true')"));
  assert(run.includes("if (cell.desktopBesideCli) args.push('--desktop-runtime'"));
  assert(run.includes("'--next-hop-final-target', cell.finalTargetVersion"));
  assert(run.includes("} else if (process.env.PHASE === 'candidate')"));
  assert(run.includes('cell.finalTargetVersion ?? cell.targetVersion'));
  const download = cells.steps.find(step => step.with?.['artifact-ids'] === '${{ needs.release-next.outputs.artifact }}');
  assert(download.if.includes('matrix.chain == true'));
  assert(download.if.includes("matrix.scenario == 'candidate-next-foreign-config-recovery'"));
  assert(run.includes("'candidate-next-foreign-config-recovery': 'recovery'"));
  assert(run.includes("['foreign-config-recovery', 'candidate-next-foreign-config-recovery'].includes(cell.scenario)) args.push('--foreign-config-snapshot', 'true')"));
  assert(run.includes("if (['project-trust-migration', 'project-trust-migration-0.182.1'].includes(cell.scenario)) args.push('--project-trust-migration', 'true')"));
  assert(program.includes("'project-trust-migrated'"));
  assert(program.includes('verifyProjectTrustEvidence'));
  for (const name of ['candidate-next-origin.json', 'EXPECTED_NEXT_ARTIFACT', 'EXPECTED_NEXT_DIGEST', 'EXPECTED_FOLLOW_ON_ARTIFACT', 'EXPECTED_FOLLOW_ON_DIGEST', 'sourceManifestSha256', 'targetManifestSha256', 'followOnManifestSha256', 'verifyCandidateNextEvidence', "'candidate-source-identity'", "'candidate-next-target'", "'next-hop-success'", "'stopped-daemon-before-update'", "'disabled-daemon-before-update'", "'stopped-desktop-beside-cli'", "'follow-on-target'", "'follow-on-success'", "'exact-source-refusal'", "'intermediate-whole-machine'"]) assert(program.includes(name), name);
});
test('ordinary landing push cannot admit the legacy priority cascade', () => {
  const condition = workflow.jobs.priority.if;
  const evaluate = message => Function('github', 'contains', `return (${condition});`)(
    { event_name: 'push', event: { head_commit: { message } } }, (text, part) => text.includes(part));
  assert.equal(evaluate('test: qualify version heads and published upgrades continuously'), false);
  assert.equal(evaluate('test: explicit diagnostic [matrix-diagnostics]'), true);
  assert.equal(evaluate('test: corrected native [windows-job-only]'), false);
  assert.equal(workflow.jobs['desktop-beside-cli'].needs, 'priority');
  assert(workflow.jobs['desktop-beside-cli'].if.includes("needs.priority.result == 'success' || needs.priority.result == 'failure'"));
});
test('durable events run without privileged PR execution, and only a replaced pull request head is cancelled', () => {
  assert.deepEqual(workflow.on.pull_request.types, ['opened', 'synchronize', 'reopened']);
  assert.equal(workflow.on.pull_request.paths, undefined);
  assert.deepEqual(workflow.on.workflow_run, { workflows: ['Changesets'], types: ['completed'] });
  assert.equal(workflow.on.pull_request_target, undefined);
  assert.deepEqual(workflow.concurrency, {
    group: "upgrade-matrix-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.run_id }}",
    'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
  });
  assert.deepEqual(workflow.permissions, { contents: 'read', actions: 'read' });
  const select = workflow.jobs.select.steps.find(s => s.id === 'plan').with.script;
  for (const token of ['changeset-release/main', 'upgrade-publication', 'publication.sourceSHA', 'publication.runId', "actual.path, '.github/workflows/changesets.yml'"]) assert(select.includes(token), token);
  for (const name of ['release-native', 'release-native-arm-mac', 'release-native-arm-mac-retry']) {
    const steps = workflow.jobs[name].steps;
    assert.equal(steps[0].id, 'acquired', `${name} must record that it got a machine before anything else`);
    assert.equal(steps[0].uses, undefined);
    assert(steps[1].uses.startsWith('actions/checkout@'), `${name} must check out right after the marker`);
    assert(steps[1].with.ref.includes('needs.select.outputs.source'));
  }
  assert(workflow.jobs['release-pack'].steps.some(s => s.with?.path === 'product' && s.with.ref.includes('needs.select.outputs.source')));
  assert(workflow.jobs['release-summary'].if.includes('always()'));
  assert.equal(workflow.jobs['release-cells'].strategy['fail-fast'], false);
  assert.equal(workflow.jobs['release-cells']['timeout-minutes'], "${{ matrix.platform == 'win32' && startsWith(matrix.scenario, 'project-trust-migration') && 45 || matrix.scenario == 'aged-state' && 60 || 30 }}");
});
const censusRoots = new Set();
test.after(() => {
  for (const root of censusRoots) rmSync(root, { recursive: true, force: true });
});

function fixture(change = () => {}, { scenario = 'configured', channel = 'npm', sourceVersion = '0.164.6', targetVersion = '0.164.7', phase = 'candidate', corrupt = false, mayReportSkip = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'census-guard-'));
  censusRoots.add(root);
  const base = planRelease({ inputs: { phase: 'candidate', source_sha: 'a'.repeat(40), target_version: targetVersion, profile: 'bounded' } }, { eventName: 'workflow_dispatch', sourceVersion });
  base.phase = phase;
  for (const cell of base.cells) cell.phase = phase;
  const cell = base.cells.find(c => c.id === `linux-${channel}-${scenario}`);
  if (mayReportSkip) cell.mayReportSkip = true;
  const plan = { ...base, cells: [cell] };
  const directory = join(root, 'upgrade-results', `upgrade-cell-${cell.id}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 }); mkdirSync(join(root, 'upgrade-plan'), { mode: 0o700 });
  const names = ['CLI version is target', 'selected CLI reports target', 'every recorded extension is at target', 'recorded extension package versions match target', 'every prior extension remains recorded', 'cotal status exits zero', 'no paused recovery record', 'no manual step or refusal'];
  const harnessSource = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' }).trim();
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const harnessSha256 = digest(execFileSync('git', ['show', harnessSource + ':scripts/automatic-update-platform-baseline.mjs'], { cwd: new URL('..', import.meta.url) }));
  const data = { cell: structuredClone(cell), origin: { source: plan.sourceSHA, artifact: '42', digest: 'sha256:fixed' }, report: { id: `candidate-B-linux-${sourceVersion}-${channel}-configured-self`, tier: 'candidate-B (synthetic registry, real native processes)', platform: 'linux', source: sourceVersion, sourceRequested: sourceVersion, harnessSource, harnessSha256, cleanupSafety: { passed: true }, target: plan.targetVersion, layout: channel, state: 'configured', method: 'self', result: 'passed', environment: { hostedDisposable: true, registryOverridden: true }, candidate: { source: plan.sourceSHA, direction: 'B' }, extensionsBefore: Array.from({ length: 8 }, (_, i) => ({ pkg: `extension-${i}` })), assertions: names.map(name => ({ name, passed: true })), calls: [] } };
  change(data, directory);
  writeFileSync(join(root, 'upgrade-plan/plan.json'), JSON.stringify(plan));
  writeFileSync(join(directory, 'coordinate.json'), JSON.stringify(data.cell));
  writeFileSync(join(directory, 'candidate-origin.json'), JSON.stringify(data.origin));
  if (data.nextOrigin) writeFileSync(join(directory, 'candidate-next-origin.json'), JSON.stringify(data.nextOrigin));
  writeFileSync(join(directory, data.report.id + '.json'), JSON.stringify(data.report));
  writeFileSync(join(directory, data.report.id + '.log'), 'recorded transcript\n');
  writeFileSync(join(directory, data.report.id + '.sha256'), [data.report.id + '.json', data.report.id + '.log'].map(name => `${digest(readFileSync(join(directory, name)))}  ${name}\n`).join(''));
  if (corrupt) writeFileSync(join(directory, data.report.id + '.log'), 'tampered transcript\n');
  writeFileSync(join(root, 'summary.mjs'), program
    .replace("'./scripts/upgrade-matrix-plan.mjs'", JSON.stringify(new URL('./upgrade-matrix-plan.mjs', import.meta.url).href))
    .replace("'./scripts/upgrade-matrix-refusals.mjs'", JSON.stringify(new URL('./upgrade-matrix-refusals.mjs', import.meta.url).href))
    .replace("'./scripts/candidate-next-evidence.mjs'", JSON.stringify(new URL('./candidate-next-evidence.mjs', import.meta.url).href))
    .replace("'./scripts/project-trust-upgrade.mjs'", JSON.stringify(new URL('./project-trust-upgrade.mjs', import.meta.url).href))
    .replace("'./scripts/daemon-manual-acceptance.mjs'", JSON.stringify(new URL('./daemon-manual-acceptance.mjs', import.meta.url).href))
    .replace("'./scripts/hosted-consent-seat.mjs'", JSON.stringify(new URL('./hosted-consent-seat.mjs', import.meta.url).href)));
  const env = { ...process.env, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: join(root, 'summary.md'), EXPECTED_CANDIDATE_ARTIFACT: '42', EXPECTED_CANDIDATE_DIGEST: 'sha256:fixed', EXPECTED_NEXT_ARTIFACT: '43', EXPECTED_NEXT_DIGEST: 'sha256:next', EXPECTED_FOLLOW_ON_ARTIFACT: '44', EXPECTED_FOLLOW_ON_DIGEST: 'sha256:follow', EXPECTED_HARNESS_SOURCE: harnessSource };
  try { execFileSync(process.execPath, [join(root, 'summary.mjs')], { env, stdio: 'pipe', cwd: new URL('..', import.meta.url) }); return { exit: 0, root }; }
  catch (error) { return { exit: error.status, stderr: error.stderr.toString(), root }; }
}
function manualServiceEvidence(data, directory) {
  const capturedAt = '2026-11-14T11:00:00.000Z';
  const observations = [{ kind: 'roots', state: 'observed' }];
  const archive = (kind, value, state = 'archived') => {
    const bytes = Buffer.from(JSON.stringify(value));
    const artifact = `manual-${kind}.txt`;
    writeFileSync(join(directory, artifact), bytes, { mode: 0o600 });
    observations.push({ kind, state, artifact, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), ...(kind === 'daemon-status' || kind === 'systemctl-show' ? { exit: 0 } : {}), ...(kind === 'installed-version' ? { version: data.cell.targetVersion } : {}) });
  };
  archive('daemon-status', { startedAt: capturedAt, finishedAt: capturedAt, exit: 0, timedOut: false, truncated: false, signal: null, stdout: JSON.stringify({ result: { state: 'ready', version: data.cell.targetVersion, pid: 1234 } }) }, 'observed');
  archive('systemctl-show', { exit: 0, timedOut: false, truncated: false, signal: null, stdout: 'LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=1234\n' }, 'observed');
  archive('installed-version', { name: 'cotal-ai', version: data.cell.targetVersion });
  archive('daemon.lock', { record: { pid: 1234, socket: { dev: 1, ino: 2 } }, ownerProcess: { state: 'observed', startMatches: true, processState: 'S' } });
  archive('socket', { dev: 1, ino: 2, mtimeMs: Date.parse(capturedAt) });
  for (const kind of ['update-recovery.json', 'update-recovery-observed.json', '.extensions.lock', '.extensions.lock.update', '.extensions.lock.npm-child', '.cotal-update.lock', '.cotal-update-child']) observations.push({ kind, state: 'missing' });
  Object.assign(data.report, { state: 'daemon', daemonDiagnostics: { 'after-update': { stage: 'after-update', capturedAt, observations } } });
  data.report.environment.nativeServiceRequested = true;
  data.report.calls = [{ label: 'native install', exit: 0 }, { label: 'upgrade under test', exit: 0, argv: ['update', '--self'] }];
  data.report.assertions.push({ name: 'manual native service starts at source with scheduler disabled', passed: true }, { name: 'independent manual service final state', passed: true });
}
test('actual summary regrades manual native final state in both phases', () => {
  for (const phase of ['candidate', 'published']) {
    const result = fixture((data, directory) => {
      manualServiceEvidence(data, directory);
      if (phase === 'published') { data.report.tier = 'published'; data.report.environment.registryOverridden = false; delete data.report.candidate; }
    }, { scenario: 'daemon-self', phase });
    assert.equal(result.exit, 0, result.stderr);
  }
});
test('manual service success text and booleans cannot waive missing, paused or tampered final state', () => {
  for (const mutate of [
    data => { delete data.report.daemonDiagnostics; },
    data => { data.report.daemonDiagnostics['after-update'].observations.find(row => row.kind === 'update-recovery.json').state = 'archived'; },
    data => { data.report.daemonDiagnostics['after-update'].observations.find(row => row.kind === 'daemon-status').sha256 = '0'.repeat(64); },
    data => { data.report.calls = data.report.calls.filter(call => call.label !== 'native install'); },
    data => { data.report.daemonDiagnostics['after-update'].observations.find(row => row.kind === 'systemctl-show').state = 'failed'; },
    data => { data.report.daemonDiagnostics['after-update'].observations.find(row => row.kind === 'socket').state = 'missing'; },
  ]) {
    const result = fixture((data, directory) => { manualServiceEvidence(data, directory); mutate(data); }, { scenario: 'daemon-self' });
    assert.notEqual(result.exit, 0, 'independent final state must fail closed');
  }
});
test('manual service route is daemon state, self method, native Linux preparation and no scheduler proof', () => {
  const run = workflow.jobs['release-cells'].steps.find(step => step.name === 'Run one real product upgrade coordinate').run;
  assert(run.includes("'daemon-self': 'daemon'"));
  assert(workflow.jobs['release-cells'].steps.find(step => step.name === 'Prepare disposable Linux user manager').if.includes("matrix.scenario == 'daemon-self'"));
  assert(run.includes("cell.platform === 'darwin' && method === 'scheduler'"));
  assert(program.includes('evaluateManualDaemonState({ diagnostics: report.daemonDiagnostics'));
});
function archivePairManifests(data, directory, a, b, c) {
  const names = JSON.parse(readFileSync(new URL('../.changeset/config.json', import.meta.url))).fixed.flat().sort();
  const sides = [['source', 'candidate-source-manifest.json', a], ['target', 'candidate-next-manifest.json', b], ...(c ? [['followOn', 'candidate-follow-on-manifest.json', c]] : [])];
  for (const [side, filename, version] of sides) {
    const packages = names.map((name, index) => ({ name, version, archive: `package-${index}.tgz`, sha256: 'e'.repeat(64), files: { 'package.json': 'c'.repeat(64), 'dist/cotal.js': 'd'.repeat(64) } }));
    const bytes = JSON.stringify({ source: data.cell.sourceSHA, packages });
    writeFileSync(join(directory, filename), bytes, { mode: 0o600 });
    const sha = createHash('sha256').update(bytes).digest('hex');
    data.nextOrigin[side + 'ManifestSha256'] = sha;
    data.report.candidateNext[side + 'ManifestSha256'] = sha;
    data.report.candidateNext[side + 'Packages'] = packages;
    data.report.candidateNext[side + 'Archives'] = packages.map(({ name, sha256 }) => ({ name, sha256 }));
  }
}
function freshNextEvidence(data, directory, nativeService = true) {
  const a = data.cell.sourceVersion, b = data.cell.targetVersion;
  const sourceManifestSha256 = 'a'.repeat(64), targetManifestSha256 = 'b'.repeat(64);
  data.report.source = a;
  data.report.sourceRequested = a;
  data.report.target = b;
  data.report.candidate = { source: data.cell.sourceSHA, direction: 'A' };
  data.report.candidateNext = { source: data.cell.sourceSHA, sourceVersion: a, targetVersion: b, sourceManifestSha256, targetManifestSha256, sourcePackages: [{ name: 'cotal-ai', files: { 'package.json': 'c'.repeat(64), 'dist/cotal.js': 'd'.repeat(64) } }] };
  data.report.candidateSourceInvocation = { name: 'cotal-ai', version: a, sha256: 'd'.repeat(64), packageSha256: 'c'.repeat(64), argv: ['/owned/dist/cotal.js', 'update', '--self'] };
  data.report.nextHop = { mode: 'candidate', sourceVersion: a, firstTargetVersion: a, finalTargetVersion: b, secondHop: { update: { exit: 0, timeout: false, signal: null } } };
  data.nextOrigin = { source: data.cell.sourceSHA, artifact: '43', digest: 'sha256:next', sourceManifestSha256, targetManifestSha256 };
  data.report.candidateSourceInvocation.loadedCli = { name: '@cotal-ai/cli', version: a, packageSha256: 'c'.repeat(64), sha256: 'd'.repeat(64), member: 'dist/cotal.js' };
  archivePairManifests(data, directory, a, b);
  if (nativeService) manualServiceEvidence(data, directory);
  else data.report.calls.push({ label: 'upgrade under test', exit: 0 });
  Object.assign(data.report.calls.find(call => call.label === 'upgrade under test'), { argv: ['/owned/dist/cotal.js', 'update', '--self'], signal: null, timeout: false });
}
test('paired recovery summary requires foreign snapshot retention without a native service', () => {
  for (const phase of ['candidate', 'published']) for (const retained of [true, false]) {
    const result = fixture((data, directory) => {
      freshNextEvidence(data, directory, false);
      Object.assign(data.report, { state: 'recovery', extensionsBefore: [] });
      if (retained) data.report.assertions.push({ name: 'foreign snapshot bytes remain untouched', passed: true });
    }, { scenario: 'candidate-next-foreign-config-recovery', phase });
    assert.equal(result.exit, retained ? 0 : 1, result.stderr);
    if (!retained) assert.match(readFileSync(join(result.root, 'summary.md'), 'utf8'), /foreign-snapshot-retained/);
  }
});
test('interrupted snapshot summary requires cleanup and preservation evidence', () => {
  const assertions = ['interrupted snapshot is reclaimed by the selected updater', 'unrelated snapshot-shaped directory stays intact'];
  for (const missing of [undefined, ...assertions]) {
    const result = fixture(data => {
      for (const name of assertions) if (name !== missing) data.report.assertions.push({ name, passed: true });
    }, { scenario: 'interrupted-snapshot-copy' });
    assert.equal(result.exit, missing ? 1 : 0, result.stderr);
    if (missing) assert.match(readFileSync(join(result.root, 'summary.md'), 'utf8'), /interrupted-snapshot-reclaimed/);
  }
});
function followOnEvidence(data, directory, route = 'in-place') {
  const a = data.cell.sourceVersion, b = data.cell.targetVersion, c = data.cell.finalTargetVersion;
  freshNextEvidence(data, directory);
  data.report.target = c;
  data.report.candidateNext.followOnVersion = c;
  data.nextOrigin.followOnArtifact = '44';
  data.nextOrigin.followOnDigest = 'sha256:follow';
  archivePairManifests(data, directory, a, b, c);
  const middleDirectory = join(directory, 'middle');
  mkdirSync(middleDirectory);
  manualServiceEvidence(data, middleDirectory);
  const middle = structuredClone(data.report.daemonDiagnostics['after-update']);
  for (const row of middle.observations) if (row.artifact) {
    const name = 'middle-' + row.artifact;
    copyFileSync(join(middleDirectory, row.artifact), join(directory, name));
    row.artifact = name;
  }
  const finalCell = { ...data.cell, targetVersion: c };
  const originalCell = data.cell;
  data.cell = finalCell;
  manualServiceEvidence(data, directory);
  data.cell = originalCell;
  if (route === 'staged' && data.cell.followOnAction === 'self') {
    const obs = data.report.daemonDiagnostics['after-update'].observations.find(row => row.kind === 'installed-version');
    const stagedRecord = {
      name: 'cotal-ai',
      version: c,
      selectedCliVersion: c,
      packageManagerRecordVersion: a,
      updateRoute: 'staged',
      generationId: `gen-${c}`,
      inventorySha256: '1'.repeat(64),
      activeDescriptorSha256: '2'.repeat(64),
      stagedProgramSha256: '3'.repeat(64),
    };
    const bytes = Buffer.from(JSON.stringify(stagedRecord));
    writeFileSync(join(directory, obs.artifact), bytes, { mode: 0o600 });
    obs.bytes = bytes.length;
    obs.sha256 = createHash('sha256').update(bytes).digest('hex');
    obs.selectedCliVersion = c;
    obs.packageManagerRecordVersion = a;
    obs.updateRoute = 'staged';
  }
  data.report.daemonDiagnostics['between-hops'] = middle;
  const firstHopCall = data.report.calls.find(call => call.label === 'upgrade under test');
  Object.assign(firstHopCall, { argv: ['/owned/dist/cotal.js', 'update', '--self'], signal: null, timeout: false, startedAt: '2026-11-14T10:59:58.000Z', finishedAt: '2026-11-14T10:59:59.000Z' });
  const startedAt = '2026-11-14T10:59:57.000Z';
  const status = { exit: 0, timeout: false, signal: null, stdout: JSON.stringify({ result: { state: 'ready', version: b, pid: 1234, startedAt, update: { lastResult: 'updated', restartEvidence: { prepared: false } } } }) };
  const updateCheck = { exit: 0, timeout: false, signal: null };
  const commandBytes = JSON.stringify({ status, updateCheck });
  writeFileSync(join(directory, 'between-commands.txt'), commandBytes, { mode: 0o600 });
  const commands = { artifact: 'between-commands.txt', bytes: Buffer.byteLength(commandBytes), sha256: createHash('sha256').update(commandBytes).digest('hex') };
  const followUpdate = { exit: 0, signal: null, timeout: false, stdout: '', stderr: '' };
  data.report.nextHop = {
    mode: 'candidate',
    sourceVersion: a,
    firstTargetVersion: a,
    finalTargetVersion: c,
    secondHop: { update: { exit: 0, timeout: false, signal: null } },
    intermediate: { status, updateCheck, commands },
    followOn: { action: data.cell.followOnAction, targetVersion: c, ...(data.cell.followOnAction === 'npm' ? { npmInstall: followUpdate } : {}), update: followUpdate },
  };
  if (data.cell.followOnAction === 'self') {
    data.report.calls.push({ label: 'candidate follow-on self update under test', startedAt: '2026-11-14T11:00:01.000Z', finishedAt: '2026-11-14T11:00:02.000Z', argv: ['/owned/dist/cotal.js', 'update', '--self'], ...followUpdate });
  } else if (data.cell.followOnAction === 'npm') {
    const bareDaemonStatus = { exit: 0, signal: null, timeout: false, stdout: JSON.stringify({ result: { state: 'ready', version: c, pid: 1234, startedAt } }), stderr: '' };
    const bareRoute = { name: 'cotal-ai', version: c, selectedCliVersion: c, packageManagerRecordVersion: c, updateRoute: 'in-place' };
    const probes = manualNpmProbeFixture({previous: b, target: c, cli: '/owned/dist/cotal.js', ready: bareDaemonStatus,
      before: status, calls: data.report.calls, at: '2026-11-14T11:00:01.000Z', ok: followUpdate});
    data.report.registryRequests = [probes.service.request];
    for (const call of data.report.calls) {
      if ((call.label.startsWith('native manual npm ') && !call.label.endsWith('before install')) || call.label.includes('scheduled reconciliation') || call.label === 'bare manual npm extension root') {
        call.startedAt = call.finishedAt = '2026-11-14T11:00:02.000Z';
      }
    }
    const bareBytes = JSON.stringify({
      ...probes,
      daemonStatus: bareDaemonStatus,
      route: bareRoute,
      recovery: null,
    });
    writeFileSync(join(directory, 'bare-manual-npm.txt'), bareBytes, { mode: 0o600 });
    data.report.nextHop.followOn.bareNpmObservation = {
      passed: true,
      commands: { artifact: 'bare-manual-npm.txt', bytes: Buffer.byteLength(bareBytes), sha256: createHash('sha256').update(bareBytes).digest('hex') },
    };
    data.report.calls.push(
      { label: 'manual npm install follow-on target', startedAt: '2026-11-14T11:00:01.000Z', finishedAt: '2026-11-14T11:00:02.000Z', argv: ['install', '-g', '--prefix', '/prefix', `cotal-ai@${c}`, '--no-audit', '--no-fund'], ...followUpdate },
      { label: 'bare manual npm CLI version observation', startedAt: '2026-11-14T11:00:02.000Z', finishedAt: '2026-11-14T11:00:02.000Z', argv: ['/owned/dist/cotal.js', '--version'], ...probes.version },
      { label: 'bare manual npm daemon status', startedAt: '2026-11-14T11:00:02.000Z', finishedAt: '2026-11-14T11:00:02.000Z', argv: ['/owned/dist/cotal.js', 'daemon', 'status', '--json'], ...bareDaemonStatus },
      { label: 'reconcile manual npm follow-on target', startedAt: '2026-11-14T11:00:02.000Z', finishedAt: '2026-11-14T11:00:03.000Z', argv: ['/owned/dist/cotal.js', 'update', '--self'], ...followUpdate },
    );
    data.report.assertions.push({ name: 'bare manual npm install reaches target in-place and names any pending extension reconciliation', passed: true });
    if (data.cell.platform === 'linux') data.report.assertions.push({ name: 'native worker reconciles online before publishing the npm generation', passed: true });
  } else {
    data.report.candidateInstaller = { source: data.cell.sourceSHA, sha256: '4'.repeat(64) };
    data.report.calls.push({ label: 'candidate follow-on source installer', startedAt: '2026-11-14T11:00:01.000Z', finishedAt: '2026-11-14T11:00:02.000Z', argv: ['/follow-on/installer.sh', '--version', c, '--no-setup', '--no-modify-path'], ...followUpdate });
  }
  data.report.assertions = [...new Map([
    ...data.report.assertions,
    { name: 'follow-on target matches packed artifact', passed: true },
    { name: 'follow-on action exits successfully', passed: true },
  ].map(row => [row.name, row])).values()];
}
test('actual summary accepts all three follow-on scenarios across phases and route modes', () => {
  for (const phase of ['candidate', 'published']) {
    for (const [scenario, channel] of [
      ['candidate-next-second-self', 'npm'],
      ['candidate-next-manual-npm', 'npm'],
      ['candidate-next-installer-rerun', 'installer'],
    ]) {
      const result = fixture((data, directory) => followOnEvidence(data, directory, 'in-place'), { scenario, channel, phase });
      assert.equal(result.exit, 0, result.stderr);
    }
    const stagedSecondSelf = fixture((data, directory) => followOnEvidence(data, directory, 'staged'), { scenario: 'candidate-next-second-self', channel: 'npm', phase });
    assert.equal(stagedSecondSelf.exit, 0, stagedSecondSelf.stderr);
  }
});
test('manual npm summary requires an executed isolated refusal and native worker observation', () => {
  for (const label of ['isolated manual npm stale runtimes', 'native manual npm status during held tmux request']) {
    const result = fixture((data, directory) => {
      followOnEvidence(data, directory);
      data.report.calls = data.report.calls.filter(call => call.label !== label);
    }, {scenario: 'candidate-next-manual-npm', channel: 'npm'});
    assert.notEqual(result.exit, 0, label);
  }
});
test('actual paired summary accepts candidate-owned B only with both receipts and independent final state', () => {
  for (const phase of ['candidate', 'published']) {
    const result = fixture(freshNextEvidence, { scenario: 'candidate-next-daemon-self', phase });
    assert.equal(result.exit, 0, result.stderr);
  }
});
test('paired summary rejects wrong B origin, entry hash, timeout, exit 3 and absent final capture', () => {
  for (const mutate of [
    data => { data.nextOrigin.artifact = 'foreign'; },
    data => { data.nextOrigin.targetManifestSha256 = 'f'.repeat(64); },
    data => { data.nextOrigin.targetManifestSha256 = data.report.candidateNext.targetManifestSha256 = 'f'.repeat(64); },
    data => { data.report.candidateNext.sourcePackages.find(row => row.name === 'cotal-ai').files['dist/cotal.js'] = data.report.candidateSourceInvocation.sha256 = 'f'.repeat(64); },
    data => { data.report.candidateSourceInvocation.sha256 = 'f'.repeat(64); },
    data => { data.report.nextHop.secondHop.update.timeout = true; },
    data => { data.report.nextHop.secondHop.update.exit = 3; },
    data => { delete data.report.daemonDiagnostics; },
  ]) {
    const result = fixture((data, directory) => { freshNextEvidence(data, directory); mutate(data); }, { scenario: 'candidate-next-daemon-self' });
    assert.notEqual(result.exit, 0);
  }
});
function chainEvidence(data, directory) {
  const a = data.cell.targetVersion, b = data.cell.finalTargetVersion;
  freshNextEvidence(data, directory);
  data.report.source = data.report.sourceRequested = '0.164.10';
  data.report.target = b;
  data.report.candidateNext.sourceVersion = a;
  data.report.candidateNext.targetVersion = b;
  data.report.candidateSourceInvocation.version = a;
  data.report.candidateSourceInvocation.loadedCli.version = a;
  archivePairManifests(data, directory, a, b);
  // Keep separate archived native captures for A and B, including their hashes.
  const middleDirectory = join(directory, 'middle');
  mkdirSync(middleDirectory);
  manualServiceEvidence(data, middleDirectory);
  const middle = structuredClone(data.report.daemonDiagnostics['after-update']);
  for (const row of middle.observations) if (row.artifact) {
    const name = 'middle-' + row.artifact;
    copyFileSync(join(middleDirectory, row.artifact), join(directory, name));
    row.artifact = name;
  }
  // The final capture must describe B, not the first-hop target A.
  const finalCell = { ...data.cell, targetVersion: b };
  const originalCell = data.cell;
  data.cell = finalCell;
  manualServiceEvidence(data, directory);
  data.cell = originalCell;
  data.report.daemonDiagnostics['between-hops'] = middle;
  const contract = source16410Refusals.find(row => row.platform === 'linux' && row.layout === 'npm');
  const first = { exit: 2, signal: null, timeout: false, stdout: `synthetic fixture reconciliation progress\nthis 0.164.10 process remains loaded until the verified global copy takes over\nmachine daemon: waiting up to 120s for Cotal ${a} and its hosted Managers before the continuity check\n✓ cotal-ai@${a} installed globally and reconciled\n`, stderr: contract.trailer };
  const refusal = matchSource16410Refusal({ platform: 'linux', layout: 'npm', sourceVersion: '0.164.10', targetVersion: a, update: first });
  data.report.nextHop = { mode: 'source-0.164.10', sourceVersion: '0.164.10', firstTargetVersion: a, finalTargetVersion: b, firstHop: { update: first, refusal }, intermediate: { status: { exit: 0, stdout: JSON.stringify({ result: { state: 'ready', version: a, update: { lastResult: 'updated', restartEvidence: { prepared: false } } } }) }, updateCheck: { exit: 0, timeout: false, signal: null } }, secondHop: { update: { exit: 0, timeout: false, signal: null } } };
  const commandBytes = JSON.stringify({ status: data.report.nextHop.intermediate.status, updateCheck: data.report.nextHop.intermediate.updateCheck });
  writeFileSync(join(directory, 'between-commands.txt'), commandBytes, { mode: 0o600 });
  data.report.nextHop.intermediate.commands = { artifact: 'between-commands.txt', bytes: Buffer.byteLength(commandBytes), sha256: createHash('sha256').update(commandBytes).digest('hex') };
  data.report.assertions = [...new Map(data.report.assertions.map(row => [row.name, row])).values()];
  Object.assign(data.report.calls.find(call => call.label === 'upgrade under test'), first, { finishedAt: '2026-11-14T10:59:59.000Z' });
  data.report.calls.push({ label: 'candidate second hop under test', startedAt: '2026-11-14T11:00:01.000Z', argv: ['/owned/dist/cotal.js', 'update', '--self'], exit: 0, signal: null, timeout: false });
}
function hostedChainEvidence(data, directory) {
  chainEvidence(data, directory);
  const {report, cell} = data;
  const space = 'prepared-hosted-space';
  report.state = 'agent'; report.agentHost = 'daemon';
  report.managerHost = {mode: 'daemon-hosted', space, instanceId: 'initial-manager'};
  report.agentBefore = JSON.stringify({result: {kind: 'seats', items: [{name: 'upgrade_proof_worker'}], managers: [{instanceId: 'initial-manager', state: 'answered'}]}});
  report.participant = {space, remote: true, localManagerStarted: false};
  report.cleanup = 'receipt-guarded native removal confirmed';
  const first = report.calls.find(call => call.label === 'upgrade under test');
  first.argv = ['/owned/dist/cotal.js', 'update', '--self', '--stop-agents'];
  first.startedAt = '2026-11-14T10:59:58.000Z';
  report.calls.unshift({label: 'confirm daemon-hosted seat', argv: ['cli', 'ps', '--on', 'initial-manager', '--space', space, '--json'], startedAt: '2026-11-14T10:59:57.000Z', finishedAt: '2026-11-14T10:59:57.000Z', exit: 0, signal: null, timeout: false, stdout: report.agentBefore});
  report.calls.find(call => call.label === 'candidate second hop under test').finishedAt = '2026-11-14T11:00:02.000Z';
  report.calls.splice(report.calls.indexOf(first) + 1, 0,
    {label: 'between hops public daemon status', argv: ['cli', 'daemon', 'status', '--json'], startedAt: '2026-11-14T11:00:00.000Z', finishedAt: '2026-11-14T11:00:00.000Z', ...report.nextHop.intermediate.status},
    {label: 'between hops public update check', argv: ['cli', 'update', '--check'], startedAt: '2026-11-14T11:00:00.000Z', finishedAt: '2026-11-14T11:00:00.000Z', ...report.nextHop.intermediate.updateCheck});
  for (const [stage, version, time, hop] of [
    ['between hops', cell.targetVersion, '2026-11-14T11:00:00.000Z', report.nextHop.intermediate],
    ['after update', cell.finalTargetVersion, '2026-11-14T11:00:03.000Z', report.nextHop.secondHop],
  ]) {
    const instanceId = stage === 'between hops' ? 'manager-A' : 'manager-B';
    const status = {exit: 0, signal: null, timeout: false, stderr: '', stdout: JSON.stringify({result: {state: 'ready', version, managers: [{space, state: 'answering', instanceId}]}})};
    const seats = {exit: 0, signal: null, timeout: false, stderr: '', stdout: JSON.stringify({result: {kind: 'seats', items: [], managers: [{instanceId, state: 'answered'}]}})};
    const bytes = Buffer.from(JSON.stringify({status, seats}));
    const artifact = stage.replaceAll(' ', '-') + '-manager.txt';
    writeFileSync(join(directory, artifact), bytes, {mode: 0o600});
    hop.hostedManager = {space, status, seats, commands: {artifact, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')}};
    const commands = [{label: `${stage} hosted Manager status`, argv: ['cli', 'daemon', 'status', '--space', space, '--json'], startedAt: time, finishedAt: time, ...status},
      {label: `${stage} hosted Manager seats`, argv: ['cli', 'ps', '--on', instanceId, '--space', space, '--json'], startedAt: time, finishedAt: time, ...seats}];
    if (stage === 'between hops') report.calls.splice(report.calls.findIndex(call => call.label === 'candidate second hop under test'), 0, ...commands);
    else report.calls.push(...commands);
  }
  report.assertions.push({name: 'hosted Manager restored after both update hops', passed: true}, {name: endedSeatAssertion, passed: true}, {name: 'owned daemon-hosted Manager stop succeeds', passed: true});
}
test('actual summary accepts hosted consent source chain only with both restored Manager captures', () => {
  for (const phase of ['candidate', 'published']) {
    const result = fixture(hostedChainEvidence, {scenario: 'agent-stop-consent', sourceVersion: '0.164.10', targetVersion: '0.164.11', phase});
    assert.equal(result.exit, 0, result.stderr);
    const census = JSON.parse(readFileSync(join(result.root, 'upgrade-results/census.json')));
    assert.equal(census.passed.length, 1);
    assert.equal(census.knownRefusals.length, 0);
  }
});
test('actual hosted summary regrades every rate-limited observation and the original deadline', () => {
  function retryEvidence(data, directory) {
    hostedChainEvidence(data, directory);
    const evidence = data.report.nextHop.intermediate.hostedManager;
    const original = data.report.calls.find(call => call.label === 'between hops hosted Manager status');
    const retry = {...original, label: 'between hops hosted Manager status retry 1'};
    const body = JSON.parse(original.stdout);
    body.result.managers[0].state = 'starting';
    body.result.managers[0].reason = '✗ actor cli of owner u_qdvahusrmtf2a7iyw3oyzwk45q is over its limit of 60 connects a minute - retry in 1s - only actor "cli" is limited, not the account\'s other actors';
    const refusal = {exit: 0, signal: null, timeout: false, stderr: '', stdout: JSON.stringify(body)};
    Object.assign(original, refusal, {startedAt: '2026-11-14T11:00:00.000Z', finishedAt: '2026-11-14T11:00:00.000Z'});
    retry.startedAt = retry.finishedAt = '2026-11-14T11:00:01.000Z';
    const seatsCall = data.report.calls.find(call => call.label === 'between hops hosted Manager seats');
    seatsCall.startedAt = seatsCall.finishedAt = '2026-11-14T11:00:01.000Z';
    const second = data.report.calls.find(call => call.label === 'candidate second hop under test');
    second.startedAt = second.finishedAt = '2026-11-14T11:00:02.000Z';
    data.report.calls.splice(data.report.calls.indexOf(original) + 1, 0, retry);
    evidence.timeoutMs = 180000;
    evidence.observationWindow = {startedAt: Date.parse(original.startedAt), deadline: Date.parse(original.startedAt) + 180000};
    evidence.observations = [{status: refusal, observedAt: Date.parse(original.finishedAt), retryAfterMs: 1000}, {status: evidence.status, observedAt: Date.parse(retry.finishedAt), retryAfterMs: 0}];
    const bytes = Buffer.from(JSON.stringify({status: evidence.status, seats: evidence.seats, observations: evidence.observations}));
    writeFileSync(join(directory, evidence.commands.artifact), bytes, {mode: 0o600});
    evidence.commands.bytes = bytes.length;
    evidence.commands.sha256 = createHash('sha256').update(bytes).digest('hex');
  }
  const options = {scenario: 'agent-stop-consent', sourceVersion: '0.164.10', targetVersion: '0.164.11'};
  const good = fixture(retryEvidence, options);
  assert.equal(good.exit, 0, good.stderr);
  for (const change of [
    d => { d.report.nextHop.intermediate.hostedManager.timeoutMs = 180001; },
    d => { d.report.calls.find(c => c.label.endsWith('status retry 1')).startedAt = '2026-11-14T11:00:00.999Z'; },
    d => { d.report.nextHop.intermediate.hostedManager.observations.shift(); },
    d => { d.report.calls.find(c => c.label === 'between hops hosted Manager status').stdout = '{}'; },
  ]) {
    const result = fixture((data, directory) => { retryEvidence(data, directory); change(data); }, options);
    assert.notEqual(result.exit, 0);
  }
});

test('actual hosted consent summary rejects absent, wrong, stale or unbound Manager evidence', () => {
  for (const change of [
    d => { delete d.report.agentBefore; },
    d => { d.report.calls.splice(d.report.calls.findIndex(c => c.label === 'candidate second hop under test'), 0, {label: 'repair installation', argv: ['cli', 'daemon', 'setup'], exit: 0}); },
    d => { d.report.calls.find(c => c.label === 'upgrade under test').argv[0] = '/other/dist/cotal.js'; },
    d => { delete d.report.nextHop.intermediate.hostedManager; },
    d => { delete d.report.nextHop.secondHop.hostedManager; },
    d => { d.report.participant.space = 'other-space'; },
    d => { d.report.nextHop.intermediate.hostedManager.commands.sha256 = '0'.repeat(64); },
    d => { d.report.nextHop.secondHop.hostedManager = structuredClone(d.report.nextHop.intermediate.hostedManager); },
    d => { d.report.calls.find(c => c.label === 'between hops hosted Manager status').startedAt = '2026-11-14T10:00:00.000Z'; },
    d => { d.report.calls.find(c => c.label === 'after update hosted Manager seats').stdout = '{}'; },
    d => { d.report.calls.find(c => c.label === 'upgrade under test').argv.pop(); },
    d => { d.report.nextHop.secondHop.update.exit = 2; d.report.calls.find(c => c.label === 'candidate second hop under test').exit = 2; },
    d => { d.report.assertions = d.report.assertions.filter(a => a.name !== endedSeatAssertion); },
  ]) {
    const result = fixture((data, directory) => { hostedChainEvidence(data, directory); change(data); }, {scenario: 'agent-stop-consent', sourceVersion: '0.164.10', targetVersion: '0.164.11'});
    assert.notEqual(result.exit, 0);
  }
});

test('actual summary counts complete source chain as genuine without waiving the raw first-hop refusal', () => {
  for (const phase of ['candidate', 'published']) {
    const result = fixture(chainEvidence, { scenario: 'source-0.164.10-daemon-self-chain', phase });
    assert.equal(result.exit, 0, result.stderr);
    const census = JSON.parse(readFileSync(join(result.root, 'upgrade-results/census.json')));
    assert.equal(census.passed.length, 1);
    assert.equal(census.knownRefusals.length, 0);
    assert.equal(census.upgradeAcceptance, true);
  }
});
test('chain summary rejects unhealthy intermediate machine and changed measured refusal or second hop', () => {
  for (const mutate of [
    data => { const status = JSON.parse(data.report.nextHop.intermediate.status.stdout); status.result.update.restartEvidence.prepared = true; data.report.nextHop.intermediate.status.stdout = JSON.stringify(status); },
    data => { const status = JSON.parse(data.report.nextHop.intermediate.status.stdout); status.result.update.lastResult = 'paused'; data.report.nextHop.intermediate.status.stdout = JSON.stringify(status); },
    data => { data.report.daemonDiagnostics['between-hops'].observations.find(row => row.kind === 'update-recovery.json').state = 'archived'; },
    data => { delete data.report.nextHop.intermediate.updateCheck; },
    data => { data.report.calls.find(call => call.label === 'candidate second hop under test').startedAt = '2026-11-14T10:59:00.000Z'; },
    data => { data.report.calls.find(call => call.label === 'upgrade under test').stdout += 'different actual call'; },
    data => { delete data.report.nextHop.intermediate.commands; },
    data => { data.report.candidateSourceInvocation.loadedCli.sha256 = 'f'.repeat(64); },
    data => { data.report.nextHop.firstHop.update.signal = 'SIGTERM'; },
    data => { data.report.nextHop.firstHop.update.exit = 3; },
    data => { data.report.nextHop.firstHop.update.stderr += 'extra trailer\n'; },
    data => { data.report.nextHop.secondHop.update.timeout = true; data.report.calls.find(call => call.label === 'candidate second hop under test').timeout = true; },
  ]) {
    const result = fixture((data, directory) => { chainEvidence(data, directory); mutate(data); }, { scenario: 'source-0.164.10-daemon-self-chain' });
    assert.notEqual(result.exit, 0);
  }
});
test('paired summary cannot pass ordinary evidence relabelled as candidate-own-next in either phase', () => {
  for (const phase of ['candidate', 'published']) {
    const result = fixture(data => {
      data.report.source = data.cell.sourceVersion;
      data.report.sourceRequested = data.cell.sourceVersion;
      data.report.target = data.cell.targetVersion;
    }, { scenario: 'candidate-next-daemon-self', phase });
    assert.notEqual(result.exit, 0);
  }
});
test('pinned source chain cannot pass without second-hop and whole-machine evidence', () => {
  for (const phase of ['candidate', 'published']) {
    const result = fixture(data => {
      data.report.source = data.cell.sourceVersion;
      data.report.sourceRequested = data.cell.sourceVersion;
      data.report.target = data.cell.finalTargetVersion;
    }, { scenario: 'source-0.164.10-daemon-self-chain', phase });
    assert.notEqual(result.exit, 0);
  }
});
test('actual workflow census accepts precisely matching configured evidence', () => assert.equal(fixture().exit, 0));
test('actual workflow census records a preflight abort as failed and rejects a pass without a source', () => {
  const options = { scenario: 'candidate-next-second-self', phase: 'published' };
  const earlyAbort = ({ cell, report }) => {
    delete report.source;
    delete report.candidate;
    Object.assign(report, { state: 'daemon', sourceRequested: cell.sourceVersion, result: 'failed', target: '0.195.0', assertions: [], refusal: 'public target changed before paired published action' });
  };
  const aborted = fixture(earlyAbort, options);
  assert.equal(aborted.exit, 1);
  assert.equal(aborted.stderr, '');
  const census = JSON.parse(readFileSync(join(aborted.root, 'upgrade-results/census.json'), 'utf8'));
  assert.equal(census.acceptance, false);
  assert.deepEqual(census.knownRefusals, []);
  assert.deepEqual(census.failures, ['linux-npm-candidate-next-second-self: missing or non-passing result']);
  const falsePass = fixture(data => { earlyAbort(data); data.report.result = 'passed'; }, options);
  assert.equal(falsePass.exit, 1);
  assert.match(falsePass.stderr, /undefined/);
});
test('actual workflow census refuses fresh report relabelled configured', () => assert.notEqual(fixture(d => { d.report.state = 'fresh'; d.report.extensionsBefore = []; }).exit, 0));
test('actual workflow census refuses wrong immutable artifact identity', () => assert.notEqual(fixture(d => { d.origin.artifact = 'foreign'; }).exit, 0));
test('actual workflow census refuses changed coordinate metadata', () => assert.notEqual(fixture(d => { d.cell.scenario = 'fresh'; }).exit, 0));
test('actual census binds rolling source and rejects raw source, harness or digest skew', () => {
  assert.equal(fixture(() => {}, { sourceVersion: '0.164.7', targetVersion: '0.164.8' }).exit, 0);
  for (const change of [d => { d.report.source = '0.164.6'; }, d => { d.report.sourceRequested = 'latest'; }, d => { d.report.candidate.source = 'b'.repeat(40); }, d => { d.report.harnessSha256 = '0'.repeat(64); }, d => { delete d.report.cleanupSafety; }]) assert.notEqual(fixture(change, { sourceVersion: '0.164.7', targetVersion: '0.164.8' }).exit, 0);
  assert.notEqual(fixture(() => {}, { corrupt: true }).exit, 0);
});
function containerRefusalEvidence(data) {
  const entry = knownRefusals.find(entry => entry.id === 'linux-npm-container-manager');
  const space = 'update-participant-a-1794633286189';
  const owner = 'u_wdhhojionrz2rav4mearesx4ou';
  const stdout = entry.stdout.replaceAll('{{space}}', space);
  const stderr = entry.stderr.replaceAll('{{owner}}', owner);
  const update = { exit: entry.exit, signal: null, timeout: false, stdout, stderr };
  Object.assign(data.report, { result: 'failed', state: 'configured', participant: { remote: true, localManagerStarted: false, space, owner }, update });
  data.report.extensionsBefore = Array.from({ length: 8 }, (_, i) => ({ pkg: `@cotal-ai/extension-${i}`, version: data.cell.sourceVersion }));
  data.report.extensionsAfter = structuredClone(data.report.extensionsBefore);
  data.report.assertions = [...entry.failedAssertions.map(name => ({ name, passed: false, observed: name === 'upgrade exits successfully' ? update : name === 'CLI version is target' ? data.cell.sourceVersion : undefined })), ...entry.requiredAssertions.map(name => ({ name, passed: true }))];
}
test('actual summary accepts only exact safe listed red and keeps full upgrade acceptance false', () => {
  for (const phase of ['candidate', 'published']) {
    const result = fixture(data => {
      containerRefusalEvidence(data);
      if (phase === 'published') { data.report.tier = 'published'; data.report.environment.registryOverridden = false; delete data.report.candidate; }
    }, { scenario: 'container-manager', phase });
    assert.equal(result.exit, 0, result.stderr);
    const census = JSON.parse(readFileSync(join(result.root, 'upgrade-results/census.json')));
    assert.equal(census.acceptance, true);
    assert.equal(census.upgradeAcceptance, false);
    assert.equal(census.passed.length, 0);
    assert.equal(census.knownRefusals[0].issue, 'https://github.com/Cotal-AI/Cotal/issues/6785');
  }
});
test('actual summary accepts standalone-stop-consent as a genuine pass with no known refusal', () => {
  for (const phase of ['candidate', 'published']) {
    const result = fixture(data => {
      data.report.state = 'agent';
      data.report.agentHost = 'standalone';
      data.report.calls = [{ argv: ['update', '--self', '--stop-agents'], exit: 0 }];
      data.report.assertions.push({ name: 'owned local stack cleanup succeeds', passed: true });
      if (phase === 'published') { data.report.tier = 'published'; data.report.environment.registryOverridden = false; delete data.report.candidate; }
    }, { scenario: 'standalone-stop-consent', sourceVersion: '0.164.16', targetVersion: '0.164.17', phase });
    assert.equal(result.exit, 0, result.stderr);
    const census = JSON.parse(readFileSync(join(result.root, 'upgrade-results/census.json')));
    assert.equal(census.acceptance, true);
    assert.equal(census.upgradeAcceptance, true);
    assert.deepEqual(census.passed, ['linux-npm-standalone-stop-consent']);
    assert.equal(census.knownRefusals.length, 0);
  }
});
test('actual summary refuses listed green, changed refusal, extra failure and missing cleanup', () => {
  for (const mutate of [d => { d.report.result = 'passed'; }, d => { d.report.update.stdout += 'changed\n'; }, d => { d.report.assertions.push({ name: 'extra failure', passed: false }); }, d => { d.report.cleanupSafety.passed = false; }, d => { d.report.candidate.source = 'b'.repeat(40); }]) {
    const result = fixture(d => { containerRefusalEvidence(d); mutate(d); }, { scenario: 'container-manager' });
    assert.notEqual(result.exit, 0);
  }
  const unknown = fixture(d => { d.report.result = 'failed'; });
  assert.notEqual(unknown.exit, 0);
});
test('daemon consent summary uses daemon cleanup proof and cannot inherit standalone refusal', () => {
  const result = fixture(d => {
    d.report.state = 'agent'; d.report.agentHost = 'daemon';
    d.report.cleanup = 'receipt-guarded native removal confirmed';
    d.report.calls = [{ argv: ['update', '--self', '--stop-agents'], exit: 0 }];
    d.report.assertions.push({ name: 'owned daemon-hosted Manager stop succeeds', passed: true });
  }, { scenario: 'agent-stop-consent' });
  assert.equal(result.exit, 0, result.stderr);
});
test('retaining daemon consent summary requires the original seat on an answering Manager', () => {
  const options = {scenario: 'agent-stop-consent', sourceVersion: '0.197.1', targetVersion: '0.197.2'};
  const retained = d => {
    const {report} = d;
    const space = 'hosted-space';
    const seat = { name: 'upgrade_proof_worker', id: 'owner.worker', lifecycleUid: 'original-lifecycle', status: 'running' };
    const inventory = (instanceId, items) => JSON.stringify({result: {kind: 'seats', items, managers: [{instanceId, state: 'answered'}]}});
    report.state = 'agent'; report.agentHost = 'daemon';
    report.cleanup = 'receipt-guarded native removal confirmed';
    report.calls = [{argv: ['update', '--self', '--stop-agents'], exit: 0}];
    report.agentBefore = inventory('old-manager', [seat]);
    report.managerHost = {space, after: {exit: 0, stdout: inventory('new-manager', [seat])}, statusAfter: {exit: 0, stdout: JSON.stringify({result: {managers: [{space, state: 'answering', instanceId: 'new-manager'}]}})},
      turn: {before: 'answered', versionRead: 'reached', versionReads: 2, afterManagerTarget: 'answered-once', replyFrom: 'stand-in', nativeSession: 'not exercised',
        liveWorkerMove: 'not reached', liveWorkerMoveReason: 'the seat is a stand-in the live mover does not move',
        versions: {before: {serviceGeneration: 'source', managerVersion: 'source', standInCore: 'source', extensionSetOnDisk: 'source'},
          after: {serviceGeneration: 'target', managerVersion: 'target', standInCore: 'source', extensionSetOnDisk: 'target'}}}};
    report.assertions.push({name: retainedSeatAssertion, passed: true}, {name: 'owned daemon-hosted Manager stop succeeds', passed: true});
  };
  assert.equal(fixture(retained, options).exit, 0);
  for (const change of [
    d => { d.report.assertions.find(a => a.name === retainedSeatAssertion).name = endedSeatAssertion; },
    d => { const result = JSON.parse(d.report.managerHost.after.stdout); result.result.items[0].lifecycleUid = 'replacement'; d.report.managerHost.after.stdout = JSON.stringify(result); },
    d => { const result = JSON.parse(d.report.managerHost.after.stdout); result.result.items = []; d.report.managerHost.after.stdout = JSON.stringify(result); },
    d => { const status = JSON.parse(d.report.managerHost.statusAfter.stdout); status.result.managers[0].state = 'starting'; d.report.managerHost.statusAfter.stdout = JSON.stringify(status); },
  ]) assert.notEqual(fixture(data => { retained(data); change(data); }, options).exit, 0);
  for (const change of [
    d => { delete d.report.managerHost.turn; },
    d => { d.report.managerHost.turn.afterManagerTarget = 'no-answer'; },
    d => { d.report.managerHost.turn.liveWorkerMove = 'moved'; },
    d => { d.report.managerHost.turn.versionRead = 'timeout'; },
    d => { d.report.managerHost.turn.versions.after.managerVersion = 'unread'; },
  ]) assert.notEqual(fixture(data => { retained(data); change(data); }, options).exit, 0, 'the retained seat must answer a turn on each side of the reached target');
});
test('cell evidence is counted for secret-shaped strings and uploaded only when both counts are zero', () => {
  for (const name of ['release-cells', 'release-cells-arm-mac']) {
    const steps = workflow.jobs[name].steps;
    const upload = steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@') && step.with?.path === '${{ runner.temp }}/upgrade-evidence');
    const count = steps.findIndex(step => step.id === 'secret-count');
    assert(upload >= 0, `${name} uploads the cell evidence`);
    assert(count >= 0 && count < upload, `${name} counts secret-shaped strings before the evidence upload`);
    assert.equal(steps[count].if, 'always()');
    assert.equal(steps[count].run.trim(), 'node scripts/evidence-secret-count.mjs "$RUNNER_TEMP/upgrade-evidence"');
    assert.equal(steps[upload].if, "always() && steps.secret-count.outcome == 'success'");
  }
});
test('actual workflow census refuses missing manual/recovery/status requirements', () => {
  for (const name of ['no manual step or refusal', 'no paused recovery record', 'cotal status exits zero']) assert.notEqual(fixture(d => { d.report.assertions = d.report.assertions.filter(a => a.name !== name); }).exit, 0);
});
test('actual workflow census re-grades project-trust-migration artifact and rejects missing or tampered evidence', () => {
  const buildEvidence = directory => d => {
    const rootPrefix = '/private/cell/projects/';
    const makeLaunch = mode => ({ mode, env: 'forwarded-project-env-10672', permissionMode: 'default', mcpServers: ['cotal', 'trustProbe'], probe: 'MCP ran' });
    const makeRefusal = root => {
      const expectedRemedy = expectedTrustRemedy(root);
      return {
        canonicalRoot: root,
        expectedRemedy,
        probeExit: 1,
        probeOutput: `refused at ${root}; run \`${expectedRemedy}\``,
        probeLogCreated: false,
        plainExit: 1,
        plainOutput: `refused at ${root}; run \`${expectedRemedy}\``,
        plainLogCreated: false,
      };
    };
    const pinned = d.cell.scenario === 'project-trust-migration-0.182.1';
    const evidence = {
      platform: 'linux',
      sourceVersion: d.cell.sourceVersion,
      targetVersion: d.cell.targetVersion,
      trustCase: pinned ? 'source-without-trust' : 'source-already-trusted',
      preUpdate: { seedAbsentBeforeUpdate: pinned, ...(pinned ? {} : { trustUnchanged: true }), statusFirst: makeLaunch('foreground'), spawnFirst: makeLaunch('foreground'), symlink: makeLaunch('foreground'), spellings: { platform: 'linux', notRun: 'path spellings beyond the symlink run on Windows only' } },
      statusFirst: { canonicalRoot: `${rootPrefix}s1`, seedAbsentAfterUpdateBeforeStatus: pinned, seedRecordedByStatus: true, ...(pinned ? {} : { trustUnchanged: true }), trustedRoots: [`${rootPrefix}s1`], foreground: makeLaunch('foreground'), managed: makeLaunch('managed'), managedSeatJoined: true },
      spawnFirst: { profileHome: `${rootPrefix}h-spawn`, canonicalRoot: `${rootPrefix}s2`, seedAbsentBeforeSpawn: pinned, storeAbsentBeforeSpawn: pinned, seedRecordedBySpawn: true, ...(pinned ? {} : { trustUnchanged: true }), trustedRoots: [`${rootPrefix}s2`], foreground: makeLaunch('foreground') },
      preparedStatusFirst: { canonicalRoot: `${rootPrefix}p1`, seedAbsentBeforeStatus: pinned, seedRecordedByStatus: true, ...(pinned ? {} : { trustUnchanged: true }), trustedRoots: [`${rootPrefix}p1`], foreground: makeLaunch('foreground') },
      preparedUpFirst: { canonicalRoot: `${rootPrefix}p2`, seedAbsentBeforeUp: pinned, seedRecordedByUp: true, ...(pinned ? {} : { trustUnchanged: true }), trustedRoots: [`${rootPrefix}p2`], foreground: makeLaunch('foreground') },
      symlink: { profileHome: `${rootPrefix}h-link`, linkPath: `${rootPrefix}link`, canonicalRoot: `${rootPrefix}real`, seedAbsentBeforeSpawn: pinned, ...(pinned ? {} : { trustUnchanged: true }), trustedRoots: [`${rootPrefix}real`], foreground: makeLaunch('foreground') },
      refusals: { legacyUnregisteredWithPeers: makeRefusal(`${rootPrefix}u1`), postUpdateCreated: makeRefusal(`${rootPrefix}u2`), legacyUnregisteredEmptyHome: makeRefusal(`${rootPrefix}u3`) },
      cleanup: { stacksStopped: true },
    };
    const artifact = `${d.report.id}-project-trust-migration.json`;
    const bytes = Buffer.from(JSON.stringify(evidence, null, 2) + '\n', 'utf8');
    writeFileSync(join(directory, artifact), bytes, { mode: 0o600 });
    d.report.projectTrustMigration = { artifact, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    d.report.assertions.push({ name: 'existing project trust migrates and untrusted projects still refuse', passed: true });
    d.report.calls = [
      { label: 'install published source', argv: ['install'], exit: 0 },
      { label: 'project-trust pre-update status-first spawn', argv: ['spawn'], exit: 0 },
      { label: 'project-trust pre-update spawn-first spawn', argv: ['spawn'], home: `${rootPrefix}h-spawn`, exit: 0 },
      { label: 'project-trust pre-update symlink spawn', argv: ['spawn'], home: `${rootPrefix}h-link`, exit: 0 },
      { label: 'upgrade under test', argv: ['update', '--self'], exit: 0 },
      { label: 'project-trust status-first status', argv: ['status', '--plain'], exit: 0 },
      { label: 'project-trust status-first foreground spawn', argv: ['spawn'], exit: 0 },
      { label: 'project-trust status-first managed spawn', argv: ['spawn', '--detach'], exit: 0 },
      { label: 'project-trust spawn-first foreground spawn', argv: ['spawn'], home: `${rootPrefix}h-spawn`, exit: 0 },
      { label: 'project-trust prepared-status-first status', argv: ['status', '--plain'], exit: 0 },
      { label: 'project-trust prepared-status-first foreground spawn', argv: ['spawn'], exit: 0 },
      { label: 'project-trust prepared-up-first stack up', argv: ['up'], exit: 0 },
      { label: 'project-trust prepared-up-first foreground spawn', argv: ['spawn'], exit: 0 },
      { label: 'project-trust symlink foreground spawn', argv: ['spawn'], home: `${rootPrefix}h-link`, exit: 0 },
    ];
  };
  const okRun = fixture((d, directory) => buildEvidence(directory)(d), { scenario: 'project-trust-migration', sourceVersion: '0.183.0', targetVersion: '0.184.0' });
  assert.equal(okRun.exit, 0, okRun.stderr);
  const pinnedRun = fixture((d, directory) => buildEvidence(directory)(d), { scenario: 'project-trust-migration-0.182.1', sourceVersion: '0.182.1', targetVersion: '0.183.0' });
  assert.equal(pinnedRun.exit, 0, pinnedRun.stderr);
  const missingAssertion = fixture((d, directory) => {
    buildEvidence(directory)(d);
    d.report.assertions = d.report.assertions.filter(a => a.name !== 'existing project trust migrates and untrusted projects still refuse');
  }, { scenario: 'project-trust-migration', sourceVersion: '0.183.0', targetVersion: '0.184.0' });
  assert.notEqual(missingAssertion.exit, 0);
  const tamperedArtifact = fixture((d, directory) => {
    buildEvidence(directory)(d);
    writeFileSync(join(directory, d.report.projectTrustMigration.artifact), '{"tampered":true}\n');
  }, { scenario: 'project-trust-migration-0.182.1', sourceVersion: '0.182.1', targetVersion: '0.183.0' });
  assert.notEqual(tamperedArtifact.exit, 0);
});
function trustCensusEvidence(cell) {
  const separator = cell.platform === 'win32' ? '\\' : '/';
  const prefix = `${separator}cell${separator}projects${separator}`;
  const pinned = cell.scenario === 'project-trust-migration-0.182.1';
  const launch = mode => ({ mode, env: 'forwarded-project-env-10672', permissionMode: 'default', mcpServers: ['cotal', 'trustProbe'], probe: 'MCP ran' });
  const refusal = project => {
    const canonicalRoot = `${prefix}${project}`;
    const expectedRemedy = expectedTrustRemedy(canonicalRoot, cell.platform);
    return { canonicalRoot, expectedRemedy, probeExit: 1, probeOutput: `refused at ${canonicalRoot}; run \`${expectedRemedy}\``, probeLogCreated: false, plainExit: 1, plainOutput: `refused at ${canonicalRoot}; run \`${expectedRemedy}\``, plainLogCreated: false };
  };
  const kept = pinned ? {} : { trustUnchanged: true };
  const spellings = cell.platform === 'win32'
    ? { platform: 'win32', canonical: `${prefix}status`, spellings: Object.fromEntries(['driveLower', 'leafUpper', 'trailingSeparator', 'forwardSlash', 'shortName', 'windowsSymlink'].map(name => [name, { ran: true, canonical: `${prefix}status` }])) }
    : { platform: cell.platform, notRun: 'path spellings beyond the symlink run on Windows only' };
  return {
    evidence: {
      platform: cell.platform, sourceVersion: cell.sourceVersion, targetVersion: cell.targetVersion,
      trustCase: pinned ? 'source-without-trust' : 'source-already-trusted',
      preUpdate: { seedAbsentBeforeUpdate: pinned, ...kept, statusFirst: launch('foreground'), spawnFirst: launch('foreground'), symlink: launch('foreground'), spellings },
      statusFirst: { canonicalRoot: `${prefix}status`, seedAbsentAfterUpdateBeforeStatus: pinned, seedRecordedByStatus: true, ...kept, trustedRoots: [`${prefix}status`], foreground: launch('foreground'), managed: launch('managed'), managedSeatJoined: true },
      spawnFirst: { profileHome: `${prefix}home-spawn`, canonicalRoot: `${prefix}spawn`, seedAbsentBeforeSpawn: pinned, storeAbsentBeforeSpawn: pinned, seedRecordedBySpawn: true, ...kept, trustedRoots: [`${prefix}spawn`], foreground: launch('foreground') },
      preparedStatusFirst: { canonicalRoot: `${prefix}prepared-status`, seedAbsentBeforeStatus: pinned, seedRecordedByStatus: true, ...kept, trustedRoots: [`${prefix}prepared-status`], foreground: launch('foreground') },
      preparedUpFirst: { canonicalRoot: `${prefix}prepared-up`, seedAbsentBeforeUp: pinned, seedRecordedByUp: true, ...kept, trustedRoots: [`${prefix}prepared-up`], foreground: launch('foreground') },
      symlink: { profileHome: `${prefix}home-link`, linkPath: `${prefix}link`, canonicalRoot: `${prefix}real`, seedAbsentBeforeSpawn: pinned, ...kept, trustedRoots: [`${prefix}real`], foreground: launch('foreground') },
      refusals: { legacyUnregisteredWithPeers: refusal('legacy'), postUpdateCreated: refusal('created'), legacyUnregisteredEmptyHome: refusal('empty') },
      cleanup: { stacksStopped: true },
    },
    homes: { spawn: `${prefix}home-spawn`, link: `${prefix}home-link` },
  };
}
function writeTrustCensusCell(root, cell, plan, harness) {
  const directory = join(root, 'upgrade-results', `upgrade-cell-${cell.id}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { evidence, homes } = trustCensusEvidence(cell);
  const id = `candidate-B-${cell.platform}-${cell.sourceVersion}-npm-configured-self-${cell.scenario}`;
  const artifact = `${id}-project-trust-migration.json`;
  const bytes = Buffer.from(JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  writeFileSync(join(directory, artifact), bytes, { mode: 0o600 });
  const names = ['CLI version is target', 'selected CLI reports target', 'every recorded extension is at target', 'recorded extension package versions match target', 'every prior extension remains recorded', 'cotal status exits zero', 'no paused recovery record', 'no manual step or refusal', 'existing project trust migrates and untrusted projects still refuse'];
  const call = (label, argv, home) => ({ label, argv, ...(home ? { home } : {}), exit: 0 });
  const report = {
    id, tier: 'candidate-B (synthetic registry, real native processes)', platform: cell.platform,
    source: cell.sourceVersion, sourceRequested: cell.sourceVersion, target: cell.targetVersion,
    layout: 'npm', state: 'configured', method: 'self', result: 'passed', ...harness,
    cleanupSafety: { passed: true }, environment: { hostedDisposable: true, registryOverridden: true },
    candidate: { source: plan.sourceSHA, direction: 'B' },
    extensionsBefore: Array.from({ length: 8 }, (_, index) => ({ pkg: `extension-${index}` })),
    assertions: names.map(name => ({ name, passed: true })),
    projectTrustMigration: { artifact, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
    calls: [
      call('project-trust pre-update status-first spawn', ['spawn']),
      call('project-trust pre-update spawn-first spawn', ['spawn'], homes.spawn),
      call('project-trust pre-update symlink spawn', ['spawn'], homes.link),
      call('upgrade under test', ['update', '--self']),
      call('project-trust status-first status', ['status', '--plain']),
      call('project-trust status-first foreground spawn', ['spawn']),
      call('project-trust status-first managed spawn', ['spawn', '--detach']),
      call('project-trust spawn-first foreground spawn', ['spawn'], homes.spawn),
      call('project-trust prepared-status-first status', ['status', '--plain']),
      call('project-trust prepared-status-first foreground spawn', ['spawn']),
      call('project-trust prepared-up-first stack up', ['up']),
      call('project-trust prepared-up-first foreground spawn', ['spawn']),
      call('project-trust symlink foreground spawn', ['spawn'], homes.link),
    ],
  };
  const digest = bytesOf => createHash('sha256').update(bytesOf).digest('hex');
  writeFileSync(join(directory, 'coordinate.json'), JSON.stringify(cell));
  writeFileSync(join(directory, 'candidate-origin.json'), JSON.stringify({ source: plan.sourceSHA, artifact: '42', digest: 'sha256:fixed' }));
  writeFileSync(join(directory, `${id}.json`), JSON.stringify(report));
  writeFileSync(join(directory, `${id}.log`), 'recorded transcript\n');
  writeFileSync(join(directory, `${id}.sha256`), [`${id}.json`, `${id}.log`].map(name => `${digest(readFileSync(join(directory, name)))}  ${name}\n`).join(''));
}
test('the summary step grades every planned project-trust coordinate', () => {
  const root = mkdtempSync(join(tmpdir(), 'trust-census-'));
  try {
    const harnessSource = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' }).trim();
    const harnessBytes = execFileSync('git', ['show', harnessSource + ':scripts/automatic-update-platform-baseline.mjs'], { cwd: new URL('..', import.meta.url) });
    const digest = bytes => createHash('sha256').update(bytes).digest('hex');
    const harnessSha256 = platform => digest(platform === 'win32' ? Buffer.from(harnessBytes.toString().replaceAll('\r\n', '\n').replaceAll('\n', '\r\n')) : harnessBytes);
    const plan = planRelease({ inputs: { phase: 'candidate', source_sha: harnessSource, target_version: '0.184.0', profile: 'bounded' } }, { eventName: 'workflow_dispatch', sourceVersion: '0.183.0' });
    const cells = plan.cells.filter(cell => cell.scenario === 'project-trust-migration' || cell.scenario === 'project-trust-migration-0.182.1');
    assert.deepEqual(cells.map(cell => `${cell.platform}:${cell.scenario}`), [
      'linux:project-trust-migration', 'darwin:project-trust-migration', 'win32:project-trust-migration',
      'linux:project-trust-migration-0.182.1', 'darwin:project-trust-migration-0.182.1', 'win32:project-trust-migration-0.182.1',
    ]);
    mkdirSync(join(root, 'upgrade-plan'), { mode: 0o700 });
    writeFileSync(join(root, 'upgrade-plan/plan.json'), JSON.stringify({ ...plan, cells }));
    for (const cell of cells) writeTrustCensusCell(root, cell, plan, { harnessSource, harnessSha256: harnessSha256(cell.platform) });
    writeFileSync(join(root, 'summary.mjs'), program
      .replace("'./scripts/hosted-consent-seat.mjs'", JSON.stringify(new URL('./hosted-consent-seat.mjs', import.meta.url).href))
      .replace("'./scripts/upgrade-matrix-plan.mjs'", JSON.stringify(new URL('./upgrade-matrix-plan.mjs', import.meta.url).href))
      .replace("'./scripts/upgrade-matrix-refusals.mjs'", JSON.stringify(new URL('./upgrade-matrix-refusals.mjs', import.meta.url).href))
      .replace("'./scripts/candidate-next-evidence.mjs'", JSON.stringify(new URL('./candidate-next-evidence.mjs', import.meta.url).href))
      .replace("'./scripts/project-trust-upgrade.mjs'", JSON.stringify(new URL('./project-trust-upgrade.mjs', import.meta.url).href))
      .replace("'./scripts/daemon-manual-acceptance.mjs'", JSON.stringify(new URL('./daemon-manual-acceptance.mjs', import.meta.url).href)));
    const env = { ...process.env, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: join(root, 'summary.md'), EXPECTED_CANDIDATE_ARTIFACT: '42', EXPECTED_CANDIDATE_DIGEST: 'sha256:fixed', EXPECTED_HARNESS_SOURCE: harnessSource };
    execFileSync(process.execPath, [join(root, 'summary.mjs')], { env, stdio: 'pipe', cwd: new URL('..', import.meta.url) });
    const census = JSON.parse(readFileSync(join(root, 'upgrade-results/census.json'), 'utf8'));
    assert.deepEqual(census.passed, cells.map(cell => cell.id));
    assert.equal(census.acceptance, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('actual publication selector reports a missing receipt without starting the published phase', async () => {
  const script = workflow.jobs.select.steps.find(s => s.id === 'plan').with.script;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  for (const artifacts of [[], [{ name: 'upgrade-publication', expired: true }]]) {
    const outputs = {}, saved = {}, messages = [];
    const repository = { full_name: 'Cotal-AI/Cotal' };
    const run = { id: 42, name: 'Changesets', status: 'completed', head_branch: 'main', head_sha: 'a'.repeat(40), head_repository: repository, path: '.github/workflows/changesets.yml' };
    const jobsAPI = () => {}, artifactsAPI = () => {};
    const fakeRequire = name => {
      if (name === 'node:assert/strict') return assert;
      if (name === 'node:crypto') return { createHash };
      if (name === 'node:url') return { pathToFileURL: value => new URL(`file://${value}`) };
      if (name === 'node:fs') return { mkdirSync() {}, writeFileSync(path, bytes) { saved[path] = JSON.parse(bytes); } };
      assert.equal(name, 'node:child_process');
      return { execFileSync() { assert.fail('missing receipt must not download or inspect a publication'); } };
    };
    const summary = { addHeading() { return this; }, addRaw(message) { messages.push(message); return this; }, async write() {} };
    await new AsyncFunction('require', 'context', 'github', 'process', 'core', script)(fakeRequire,
      { eventName: 'workflow_run', repo: { owner: 'Cotal-AI', repo: 'Cotal' }, payload: { action: 'completed', repository, workflow_run: run } },
      { rest: { actions: { getWorkflowRun: async () => ({ data: run }), listJobsForWorkflowRun: jobsAPI, listWorkflowRunArtifacts: artifactsAPI } }, paginate: async method => method === jobsAPI ? [{ name: 'publish', conclusion: 'success' }] : (assert.equal(method, artifactsAPI), artifacts) },
      { env: { GITHUB_WORKSPACE: new URL('..', import.meta.url).pathname.replace(/\/$/, ''), RUNNER_TEMP: '/fixture' } },
      { setOutput(key, value) { outputs[key] = value; }, summary, info() {} });
    assert.equal(outputs.applicable, 'false');
    assert.equal(outputs['matrix-arm-mac'], '{"include":[]}');
    assert.equal(outputs['matrix-other'], '{"include":[]}');
    assert.equal(saved['/fixture/upgrade-plan/plan.json'].status, 'skipped');
    assert(messages.some(message => message.includes('publication not confirmed by validated API evidence')));
  }
});
test('publication receipt is isolated from the strict publisher and all downstream jobs', () => {
  const publisher = parse(readFileSync(new URL('../.github/workflows/changesets.yml', import.meta.url), 'utf8'));
  const publish = publisher.jobs.publish;
  const job = publisher.jobs['upgrade-publication'];
  assert(publish.steps.some(s => s.name === 'Promote verified packages to latest'));
  assert.equal(publish['continue-on-error'], undefined);
  assert(publish.steps.every(s => s['continue-on-error'] !== true));
  assert(!publish.steps.some(s => s.name === 'Record the published upgrade target' || s.with?.name === 'upgrade-publication'));
  assert.equal(job.needs, 'publish');
  assert.equal(job.if, "needs.publish.outputs.published == 'true'");
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.equal(job.environment, undefined);
  assert.equal(job.concurrency, undefined);
  assert.equal(job.steps[0].with.ref, '${{ github.sha }}');
  assert.equal(job.steps[0].with['persist-credentials'], false);
  const receipt = job.steps.findIndex(s => s.name === 'Record the published upgrade target');
  const upload = job.steps.findIndex(s => s.with?.name === 'upgrade-publication');
  assert(receipt >= 0 && upload > receipt);
  assert(job.steps[receipt].run.includes('sourceSHA: process.env.GITHUB_SHA'));
  assert(job.steps[receipt].run.includes('published: true, promoted: true'));
  assert.equal(job.steps[upload].with['if-no-files-found'], 'error');
  for (const downstream of Object.values(publisher.jobs)) {
    const needs = Array.isArray(downstream.needs) ? downstream.needs : [downstream.needs];
    assert(!needs.includes('upgrade-publication'), 'no job may wait for the optional receipt');
  }
  assert.equal(publisher.jobs['verify-install'].needs, 'publish');
  assert.equal(publisher.jobs['verify-install'].if, "needs.publish.outputs.published == 'true'");
});

test('actual census counts a skipped cell by name and reason, and only a cell allowed to skip, with a reason', () => {
  const reason = 'drive root D:\\ owned by S-1-5-32-544; refusal case not applicable';
  const skipped = (report, withReason = reason) => { report.result = 'skipped'; if (withReason !== null) report.skipReason = withReason; report.assertions = []; };
  const allowed = fixture(({ report }) => skipped(report), { mayReportSkip: true });
  assert.equal(allowed.exit, 0, allowed.stderr);
  const census = JSON.parse(readFileSync(join(allowed.root, 'upgrade-results/census.json')));
  assert.deepEqual(census.skipped.map(row => row.reason), [reason]);
  assert.equal(census.passed.length, 0);
  assert.equal(census.upgradeAcceptance, false);
  const text = readFileSync(join(allowed.root, 'summary.md'), 'utf8');
  assert.ok(text.includes('1 cells: 0 ran, 1 skipped.'), text);
  assert.ok(text.indexOf('SKIPPED linux-npm-configured: ' + reason) < text.indexOf('genuine upgrade passes'), text);
  const noReason = fixture(({ report }) => skipped(report, null), { mayReportSkip: true });
  assert.equal(noReason.exit, 1);
  assert.match(readFileSync(join(noReason.root, 'summary.md'), 'utf8'), /linux-npm-configured: skipped without a reason/);
  const notAllowed = fixture(({ report }) => skipped(report));
  assert.equal(notAllowed.exit, 1);
  assert.match(readFileSync(join(notAllowed.root, 'summary.md'), 'utf8'), /linux-npm-configured: this cell cannot be skipped/);
});

test('actual census never counts a skipped cell as passed, even when its report still carries passing assertions', () => {
  const reason = 'drive root D:\\ owned by S-1-5-18; refusal case not applicable';
  const result = fixture(({ report }) => { report.result = 'skipped'; report.skipReason = reason; }, { mayReportSkip: true });
  assert.equal(result.exit, 0, result.stderr);
  const census = JSON.parse(readFileSync(join(result.root, 'upgrade-results/census.json')));
  assert.deepEqual(census.skipped, [{ id: 'linux-npm-configured', reason }]);
  assert.ok(!census.passed.includes('linux-npm-configured'), 'a skipped cell is not in the passed list');
  assert.equal(census.passed.length, 0);
  assert.equal(census.acceptance, true, 'a skip does not fail the summary');
  assert.equal(census.upgradeAcceptance, false, 'a skip is never a full upgrade acceptance');
  assert.ok(readFileSync(join(result.root, 'summary.md'), 'utf8').includes('0/1 genuine upgrade passes'), 'the pass count does not include the skip');
});

// Run the cell step's own script with the baseline module replaced by one whose matrixCell returns `report`.
function runCellStep(cell, report, env = {}) {
  const step = workflow.jobs['release-cells'].steps.find(candidate => candidate.name === 'Run one real product upgrade coordinate').run;
  const root = mkdtempSync(join(tmpdir(), 'cell-step-'));
  try {
    const baseline = join(root, 'baseline.mjs');
    writeFileSync(baseline, `export const matrixCell = async () => (${JSON.stringify(report)}); export const cellExitCode = report => (report.result === 'skipped' ? (report.skipReason?.trim() && report.cleanupSafety?.passed !== false ? 0 : 1) : (report.result === 'passed' ? 0 : 1));\n`);
    const refusals = new URL('./upgrade-matrix-refusals.mjs', import.meta.url).href;
    const script = step.slice(step.indexOf('\n') + 1, step.lastIndexOf('NODE'))
      .replace("'./scripts/upgrade-matrix-refusals.mjs'", JSON.stringify(refusals))
      .replace("pathToFileURL(process.cwd() + '/scripts/automatic-update-platform-baseline.mjs')", `pathToFileURL(${JSON.stringify(baseline)})`);
    writeFileSync(join(root, 'step.mjs'), script);
    const evidence = join(root, 'temp');
    mkdirSync(evidence);
    try {
      const out = execFileSync(process.execPath, [join(root, 'step.mjs')], { cwd: new URL('..', import.meta.url), env: { ...process.env, RUNNER_TEMP: evidence, CELL: JSON.stringify(cell), PHASE: 'candidate', ...env }, stdio: 'pipe' });
      return { exit: 0, stdout: out.toString(), stderr: '' };
    } catch (error) { return { exit: error.status, stdout: error.stdout?.toString() ?? '', stderr: error.stderr?.toString() ?? '' }; }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const rollbackCell = { id: 'win32-npm-windows-rollback-0.182.1', platform: 'win32', channel: 'npm', scenario: 'windows-rollback-0.182.1', phase: 'candidate', sourceVersion: '0.182.1', targetVersion: '0.197.2', sourceSHA: 'a'.repeat(40), windowsRollback: true, mayReportSkip: true };
const skippedReport = { sourceRequested: '0.182.1', source: '0.182.1', target: '0.197.1', platform: 'win32', environment: { hostedDisposable: true }, result: 'skipped',
  skipReason: 'drive root D:\\ owned by S-1-5-18, not by Network Service; refusal case not applicable.', cleanupSafety: { passed: true }, assertions: [] };

test('the cell step exits zero and names a skip, without comparing the target a skipped cell never set', () => {
  const result = runCellStep(rollbackCell, skippedReport);
  assert.equal(result.exit, 0, result.stderr);
  assert.ok(result.stdout.includes('SKIPPED win32-npm-windows-rollback-0.182.1: drive root D:\\ owned by S-1-5-18'), result.stdout);
});

test('the cell step still fails a skip without a reason, with unsafe cleanup, or for another coordinate', () => {
  assert.equal(runCellStep(rollbackCell, { ...skippedReport, skipReason: '' }).exit, 1);
  assert.equal(runCellStep(rollbackCell, { ...skippedReport, cleanupSafety: { passed: false } }).exit, 1);
  assert.match(runCellStep(rollbackCell, { ...skippedReport, cleanupSafety: { passed: false } }).stderr, /cleanup must be confirmed/);
  assert.match(runCellStep(rollbackCell, { ...skippedReport, sourceRequested: '0.164.6' }).stderr, /0\.164\.6|sourceRequested|Expected values/);
  assert.match(runCellStep(rollbackCell, { ...skippedReport, platform: 'linux' }).stderr, /Expected values/);
});

test('the cell step keeps comparing source, target and candidate for a cell that ran', () => {
  const ran = { ...skippedReport, result: 'passed', skipReason: undefined, target: '0.197.2', candidate: { source: 'a'.repeat(40) } };
  assert.equal(runCellStep(rollbackCell, ran).exit, 0, 'a passing report for the planned versions is accepted');
  assert.match(runCellStep(rollbackCell, { ...ran, target: '0.197.1' }).stderr, /0\.197\.1/, 'a wrong target still fails');
  assert.match(runCellStep(rollbackCell, { ...ran, source: '0.164.6' }).stderr, /0\.164\.6/, 'a wrong source still fails');
  assert.match(runCellStep(rollbackCell, { ...ran, candidate: { source: 'b'.repeat(40) } }).stderr, /Expected values/, 'a wrong candidate source still fails');
});

test('the census grades the ACL rollback cell on its own rows and not on the drive-root rows', () => {
  const summary = workflow.jobs['release-summary'].steps.find(step => step.name === 'Verify expected coordinate census and assertion contract').run;
  const start = summary.indexOf("'windows-rollback':");
  const expression = summary.slice(start, summary.indexOf("'project-trust-migrated':", start)).replace(/^'windows-rollback':\s*/, '').replace(/,\s*$/, '');
  const grade = (cell, passedRows) => new Function('cell', 'ok', `return (${expression});`)(cell, name => passedRows.includes(name));
  const aclRows = ['unsafe retention folder made', 'update refused for the unsafe retention folder', 'refusal came after the package was replaced', 'previous version restored and reconciled', 'selected CLI is the source version', 'every extension is at the source version', 'cotal status exits zero after rollback', 'no paused recovery record after rollback', 'no temporary package folder left in the prefix'];
  const driveRows = ['drive root owned by another account', 'update refused for the foreign drive root', 'previous version restored and reconciled', 'selected CLI is the source version', 'every extension is at the source version', 'cotal status exits zero after rollback', 'no paused recovery record after rollback', 'no temporary package folder left in the prefix'];
  const acl = { windowsRollback: true, windowsRollbackAcl: true }, drive = { windowsRollback: true };
  assert.equal(grade(acl, aclRows), true);
  assert.equal(grade(drive, driveRows), true);
  assert.equal(grade(acl, driveRows), false, 'drive-root rows do not satisfy the ACL cell');
  for (const missing of aclRows) assert.equal(grade(acl, aclRows.filter(name => name !== missing)), false, `the ACL cell needs: ${missing}`);
  assert.equal(grade({ windowsRollbackAcl: true }, aclRows), false, 'only a rollback cell can pass');
});

test('the aged cell reads its target desktop digest in its own step and the product step never holds the token', () => {
  const steps = workflow.jobs['release-cells'].steps;
  const read = steps.findIndex(step => step.name === 'Read published desktop release digest');
  const run = steps.findIndex(step => step.name === 'Run one real product upgrade coordinate');
  assert(read >= 0 && read < run, 'the digest read comes before the cell runs');
  assert.equal(steps[read].if, "matrix.scenario == 'aged-state' && needs.select.outputs.phase == 'published'");
  assert.equal(steps[read].env.GH_TOKEN, '${{ github.token }}');
  assert(steps[read].run.includes('set -euo pipefail'));
  assert(!/\$\{?GH_TOKEN|github\.token/.test(steps[read].run), 'the token is read by gh from its environment, not placed on a command line');
  assert.deepEqual(Object.keys(steps[run].env).sort(), ['AGED_DESKTOP_DIGEST', 'CELL', 'PHASE']);
  assert.equal(steps[run].env.AGED_DESKTOP_DIGEST, '${{ steps.desktop-digest.outputs.sha256 }}');
  assert(!/GH_TOKEN|github\.token|secrets\./.test(JSON.stringify(steps[run])));
  assert(steps[run].run.includes("if (cell.scenario === 'aged-state' && process.env.PHASE === 'published') {"));
  assert(steps[run].run.includes("assert.match(process.env.AGED_DESKTOP_DIGEST ?? '', /^[a-f0-9]{64}$/, 'the digest step must hand over a sha256 digest');"));
  assert(steps[run].run.includes("args.push(`--desktop-${cell.targetVersion}-digest`, process.env.AGED_DESKTOP_DIGEST);"));
  assert.equal(steps[run].run.split('-digest`').length, 2, 'only the aged published cell hands over a digest');
  assert(steps[read].run.includes('[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || {'), 'an empty or malformed digest fails in the step itself');
  assert(!JSON.stringify(workflow.permissions ?? {}).includes('write'));
});

// The digest step's own shell runs against a stand-in gh that answers one line of the plan per call (the last
// line repeats) and a stand-in sleep that only records its argument, so no run waits. It needs bash and jq.
const digestStep = workflow.jobs['release-cells'].steps.find(step => step.name === 'Read published desktop release digest');
const DIGEST_HEX = 'a'.repeat(64);
const STAND_IN_TOKEN = 'token-for-the-stand-in';
const ghStandIn = `#!/usr/bin/env node
const fs = require('node:fs');
const root = process.env.STUB_ROOT;
fs.appendFileSync(root + '/gh-args', process.argv.slice(2).join(' ') + '\\n');
const calls = fs.readFileSync(root + '/gh-args', 'utf8').trim().split('\\n').length;
const plan = fs.readFileSync(root + '/plan', 'utf8').trim().split('\\n');
const answer = plan[Math.min(calls, plan.length) - 1];
const asset = 'Cotal_' + process.env.TARGET_VERSION + '_amd64.deb';
const release = assets => process.stdout.write(JSON.stringify({ assets }));
if (answer === 'none') release([{ name: 'Cotal_x_aarch64.dmg', digest: 'sha256:' + 'b'.repeat(64) }]);
else if (answer === 'null') release([{ name: asset, digest: null }]);
else if (answer.startsWith('digest ')) release([{ name: asset, digest: answer.slice(7) }]);
else { process.stderr.write('gh: ' + answer.slice(5) + '\\n'); process.exit(1); }
`;
const lines = file => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
function runDigestStep(plan) {
  const root = mkdtempSync(join(tmpdir(), 'digest-step-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(root, 'plan'), plan.join('\n') + '\n');
    writeFileSync(join(bin, 'gh'), ghStandIn, { mode: 0o755 });
    writeFileSync(join(bin, 'sleep'), '#!/usr/bin/env bash\necho "$*" >> "$STUB_ROOT/sleeps"\n', { mode: 0o755 });
    writeFileSync(join(root, 'step.sh'), digestStep.run);
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', join(root, 'step.sh')], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, RUNNER_TEMP: root, STUB_ROOT: root, GH_TOKEN: STAND_IN_TOKEN, TARGET_VERSION: '0.199.6', GITHUB_REPOSITORY: 'owner/repo', GITHUB_OUTPUT: join(root, 'output') },
    });
    return { status: result.status, stderr: result.stderr, calls: lines(join(root, 'gh-args')), sleeps: lines(join(root, 'sleeps')), output: lines(join(root, 'output')) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const noDigest = /release v0\.199\.6 has no sha256 digest for Cotal_0\.199\.6_amd64\.deb/;

test('the desktop digest step waits until the release lists the package digest', () => {
  const late = [['no asset yet', ['none', 'none', 'none']], ['release not found yet', ['fail Not Found (HTTP 404)', 'fail Not Found (HTTP 404)']], ['digest not set yet', ['null']]];
  for (const [label, before] of late) {
    const run = runDigestStep([...before, `digest sha256:${DIGEST_HEX}`]);
    assert.equal(run.status, 0, `${label}: ${run.stderr}`);
    assert.equal(run.calls.length, before.length + 1, label);
    assert.deepEqual(run.sleeps, before.map(() => '30'), label);
    assert.deepEqual(run.output, [`sha256=${DIGEST_HEX}`], label);
    assert(run.calls.every(args => args.startsWith('api repos/owner/repo/releases/tags/v0.199.6') && !args.includes(STAND_IN_TOKEN)), `${label}: the token is not on a command line`);
  }
});

test('the desktop digest step fails with its sentence and the wait when the digest never appears', () => {
  const run = runDigestStep(['none']);
  assert.equal(run.status, 1);
  assert.match(run.stderr, noDigest);
  assert.match(run.stderr, /after waiting 2070s/);
  assert.equal(run.calls.length, 70);
  assert.equal(run.sleeps.length, 69);
  assert(run.sleeps.every(seconds => seconds === '30'));
  assert.deepEqual(run.output, [], 'a missing digest hands nothing on');
});

test('the desktop digest step keeps a failing read a failure and names its last error', () => {
  const run = runDigestStep(['fail HTTP 401 Bad credentials']);
  assert.equal(run.status, 1);
  assert.match(run.stderr, noDigest);
  assert.match(run.stderr, /HTTP 401 Bad credentials/);
  assert.match(run.stderr, /after waiting 2070s/);
  assert.equal(run.calls.length, 70);
  assert.deepEqual(run.output, []);
});

test('the desktop digest step refuses a malformed digest at once, without waiting', () => {
  for (const digest of ['sha256:abc', `sha512:${DIGEST_HEX}`, `sha256:${'A'.repeat(64)}`, DIGEST_HEX]) {
    const run = runDigestStep([`digest ${digest}`]);
    assert.equal(run.status, 1, digest);
    assert.match(run.stderr, noDigest, digest);
    assert.equal(run.calls.length, 1, digest);
    assert.deepEqual(run.sleeps, [], digest);
    assert.deepEqual(run.output, [], digest);
  }
});
