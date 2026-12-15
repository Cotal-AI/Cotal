import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { planRelease } from './upgrade-matrix-plan.mjs';

const read = () => readFileSync(new URL('../.github/workflows/transition-0206-workflow.yml', import.meta.url), 'utf8');

test('the 0.206.0 workflow reading is dispatch-only, reads only, and names no secret', () => {
  const text = read();
  const workflow = parse(text);
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs).sort(), ['candidate_run', 'source_sha']);
  assert.deepEqual(workflow.permissions, { contents: 'read', actions: 'read' });
  assert(!text.includes('secrets.'), 'no secret is referenced');
});

test('the cell runs both cases from 0.206.0 against the dispatched candidate and counts evidence before uploading it', () => {
  const workflow = parse(read());
  const job = workflow.jobs.cell;
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.deepEqual(job.strategy.matrix.case, ['workflow', 'control']);
  assert.equal(job.strategy['fail-fast'], false);
  const steps = job.steps;
  const download = steps.findIndex(step => step.uses?.startsWith('actions/download-artifact@') && step.with?.name === 'release-candidate');
  assert(download >= 0, 'the candidate artifact is downloaded');
  assert.equal(steps[download].with['run-id'], '${{ inputs.candidate_run }}');
  assert.equal(steps[download].with['github-token'], '${{ github.token }}');
  const verify = steps.findIndex(step => step.id === 'candidate-source');
  assert(verify > download, 'the candidate is checked after download');
  assert(steps[verify].run.includes('manifest.source') && steps[verify].run.includes('SOURCE_SHA'), 'the manifest source is compared with the dispatched commit');
  const cell = steps.findIndex(step => step.id === 'transition-cell');
  assert(cell > verify, 'the cell runs only after the candidate is checked');
  for (const word of ["'--source', '0.206.0'", "'--transition-workflow'", "'--daemon-hosted-manager', 'true'", "'--stop-agents', 'true'"]) assert(steps[cell].run.includes(word), word);
  const count = steps.findIndex(step => step.id === 'secret-count');
  const upload = steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert(count > cell && upload > count, 'the evidence is counted before it is uploaded');
  assert.equal(steps[count].if, 'always()');
  assert.equal(steps[count].run.trim(), 'node scripts/evidence-secret-count.mjs "$RUNNER_TEMP/upgrade-evidence"');
  assert.equal(steps[upload].if, "always() && steps.secret-count.outcome == 'success'");
});

test('the release matrix carries no 0.206.0 transition cell', () => {
  const plan = planRelease({ eventName: 'workflow_dispatch', inputs: { phase: 'candidate', sourceSHA: 'a'.repeat(40), targetVersion: '0.207.0' } }, { sourceVersion: '0.206.0' });
  assert(!plan.cells.some(cell => cell.scenario.startsWith('transition')));
});

test('the cell writes the reading taken from its whole report, so the grade job reads the cell result and cleanup with the label', () => {
  const cell = parse(read()).jobs.cell.steps.find(step => step.id === 'transition-cell');
  assert(cell.run.includes("import('./transition-0206-words.mjs')") || cell.run.includes("'/scripts/transition-0206-words.mjs'"), 'the reading helper is loaded');
  assert(cell.run.includes('const reading = transitionReading(report, process.env.CASE);'), 'the written reading comes from the whole report');
  assert(!cell.run.includes('report.transition ??'), 'the label alone is not written');
});
