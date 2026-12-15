import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { admissionWord, gradeTransition, journalWords } from './transition-0206-words.mjs';

const space = 'upgrade_space';
const line = text => `machine daemon: ${text}`;
const manager = `hosted Manager for ${space}`;

test('each fixed mover line for this space gives its word, and only an exact whole line does', () => {
  const lines = [
    line(`${manager} runs 0.206.0 with an active workflow; no move was started`),
    line(`${manager} holds seats outside custody; leaving it running`),
    line(`${manager} refused arm-workflow-gate (effect-in-flight)`),
    line(`${manager} refused hold-service (timed-out)`),
    line(`a workflow step on the ${manager} has not returned in 10 minutes`),
    line(`${manager} has not adopted 1 released seat(s) yet; it keeps retrying adoption in the background`),
    line(`replacement Manager for ${space} did not start; starting the previous retained Manager runtime to recover its released seats`),
  ];
  assert.deepEqual(journalWords(lines, space), {
    words: ['no-move-started', 'outside-custody', 'refused', 'refused', 'workflow-step-stuck', 'seats-not-adopted', 'retained-old-relaunched'],
    refused: [{ op: 'arm-workflow-gate', reason: 'effect-in-flight' }, { op: 'hold-service', reason: 'timed-out' }],
    notAdopted: 1, moveLines: 1, unmatchedLines: 0,
  });
});

test('near misses for this space are counted as unmatched, never given a word, and other spaces are ignored', () => {
  const lines = [
    line(`${manager} runs 0.206.0 with an active workflow; no move was started.`),
    line(`${manager} refused arm-workflow-gate (something-else)`),
    line(`${manager} refused release-everything (not-armed)`),
    line(`${manager} holds seats outside custody`),
    `  ${line(`${manager} holds seats outside custody; leaving it running`)}`,
    line(`hosted Manager for other_space runs 0.206.0 with an active workflow; no move was started`),
    line(`hosted Manager for ${space}x holds seats outside custody; leaving it running`),
    'unrelated output',
  ];
  assert.deepEqual(journalWords(lines, space), { words: [], refused: [], notAdopted: 0, moveLines: 0, unmatchedLines: 5 });
});

test('two no-move lines for the space are counted as two', () => {
  const once = line(`${manager} runs 0.206.0 with an active workflow; no move was started`);
  assert.equal(journalWords([once, once], space).moveLines, 2);
});

test('the admission word comes from the disposition and a fixed reason prefix, never from free text', () => {
  const source = readFileSync(new URL('../packages/workspace/src/updates.ts', import.meta.url), 'utf8');
  assert(source.includes('const workflowUpdatePrefix = "The new Cotal version is waiting for ";'), 'the workflow wait prefix is the product one');
  const workflowWait = `The new Cotal version is waiting for workflow run run-1 in space ${space} to finish, which can take days if the run is paused.`;
  assert.equal(admissionWord({ disposition: 'deferred', reason: workflowWait }), 'deferred-workflow');
  assert.equal(admissionWord({ disposition: 'deferred', reason: 'The background service will activate the installed version safely.' }), 'deferred-other');
  assert.equal(admissionWord({ disposition: 'retain-hosted' }), 'retain-hosted');
  assert.equal(admissionWord({ disposition: 'consent-stop' }), 'consent-stop');
  assert.equal(admissionWord({ disposition: 'restart-empty' }), 'restart-empty');
  for (const unread of [undefined, null, {}, { disposition: 'deferred' }, { disposition: 'deferred', reason: '' }, { disposition: 'something' }]) {
    assert.equal(admissionWord(unread), 'unread', JSON.stringify(unread));
  }
});

const wa = () => ({ case: 'workflow', workflowStart: 'started', admission: 'retain-hosted', outcome: 'no-move-started', moveLines: 1, unmatchedLines: 0,
  managerVersion: { before: 'source', after: 'source' }, workflowState: { before: 'running', after: 'running' }, turnAfter: 'not-asked' });
const wb = () => ({ ...wa(), admission: 'deferred-workflow', outcome: 'none-observed', moveLines: 0 });
const control = () => ({ case: 'control', workflowStart: 'not-asked', admission: 'retain-hosted', outcome: 'moved', moveLines: 0, unmatchedLines: 0,
  managerVersion: { before: 'source', after: 'target' }, workflowState: { before: 'none', after: 'none' }, turnAfter: 'answered-once' });

test('case W is graded as a measurement, a measured defect, not reached, or unexpected, never as an update pass', () => {
  assert.equal(gradeTransition(wa()), 'measurement-wa');
  assert.equal(gradeTransition(wb()), 'measured-defect-wb');
  for (const change of [t => { t.workflowStart = 'refused'; }, t => { t.admission = 'unread'; }, t => { t.managerVersion.after = 'unread'; }, t => { t.workflowState.after = 'unread'; }]) {
    const reading = wa(); change(reading);
    assert.equal(gradeTransition(reading), 'not-reached', JSON.stringify(reading));
  }
  for (const change of [t => { t.moveLines = 2; }, t => { t.managerVersion.after = 'target'; }, t => { t.outcome = 'moved'; }, t => { t.outcome = 'refused'; },
    t => { t.unmatchedLines = 1; }, t => { t.admission = 'deferred-other'; }, t => { t.workflowState.after = 'completed'; }]) {
    const reading = wa(); change(reading);
    assert.equal(gradeTransition(reading), 'unexpected', JSON.stringify(reading));
  }
  assert.notEqual(gradeTransition(wa()), 'pass');
});

test('the control passes only when the Manager moved, the turn answered once and nothing was unmatched', () => {
  assert.equal(gradeTransition(control()), 'pass');
  assert.equal(gradeTransition({ ...control(), admission: 'consent-stop' }), 'pass');
  for (const change of [t => { t.outcome = 'none-observed'; }, t => { t.turnAfter = 'no-answer'; }, t => { t.unmatchedLines = 1; },
    t => { t.managerVersion.after = 'source'; }, t => { t.admission = 'deferred-workflow'; }]) {
    const reading = control(); change(reading);
    assert.equal(gradeTransition(reading), 'fail', JSON.stringify(reading));
  }
});
