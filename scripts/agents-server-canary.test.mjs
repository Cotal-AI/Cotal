import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { deferredWord, readAdmission } from './update-admission.mjs';

const words = await import('./agents-server-canary-words.mjs').catch(() => ({}));
const workflowPath = new URL('../.github/workflows/agents-server-canary.yml', import.meta.url);
const workflow = () => parse(readFileSync(workflowPath, 'utf8'));

test('the canary workflow is dispatch-only, reads only, names no secret and runs one job per route', () => {
  assert(existsSync(workflowPath), 'the canary workflow exists');
  const text = readFileSync(workflowPath, 'utf8');
  const parsed = workflow();
  assert.deepEqual(Object.keys(parsed.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(parsed.on.workflow_dispatch.inputs ?? {}), ['opencode_version']);
  assert.deepEqual(parsed.permissions, { contents: 'read' });
  assert(!text.includes('secrets.'), 'no secret is referenced');
  const job = parsed.jobs.route;
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.equal(job.strategy['fail-fast'], false);
  assert.deepEqual(job.strategy.matrix.route, ['deferred', 'restart', 'stop-resume']);
  assert.deepEqual(Object.keys(parsed.jobs), ['route']);
});

test('the route step runs the canary script, and the evidence is counted before only the receipt is uploaded', () => {
  const steps = workflow().jobs.route.steps;
  const run = steps.findIndex(step => step.id === 'canary');
  assert(run >= 0, 'the canary step exists');
  assert.equal(steps[run].env.ROUTE, '${{ matrix.route }}');
  assert.equal(steps[run].env.OPENCODE_VERSION, '${{ inputs.opencode_version }}');
  assert(steps[run].run.includes('node scripts/agents-server-canary.mjs'), 'the step runs the canary script');
  const count = steps.findIndex(step => step.id === 'secret-count');
  const upload = steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert(count > run && upload > count, 'the evidence is counted before it is uploaded');
  assert.equal(steps[count].if, 'always()');
  assert.equal(steps[count].run.trim(), 'node scripts/evidence-secret-count.mjs "$RUNNER_TEMP/canary-evidence"');
  assert.equal(steps[upload].if, "always() && steps.secret-count.outcome == 'success'");
  assert.equal(steps[upload].with.path, '${{ runner.temp }}/canary-evidence/receipt.txt');
});

test('the chat id is printed only as same, other or unread, and never as its value', () => {
  assert.equal(typeof words.chatWord, 'function', 'the chat word is taken from the two reads');
  assert.equal(words.chatWord('ses_a', 'ses_a'), 'same');
  assert.equal(words.chatWord('ses_a', 'ses_b'), 'other');
  for (const [before, after] of [[undefined, 'ses_a'], ['ses_a', undefined], ['', ''], [null, null], [1, 1]]) {
    assert.equal(words.chatWord(before, after), 'unread', JSON.stringify([before, after]));
  }
});

test('only the id field of the OpenCode 2.x session list is read, and a body that is not one is unread', () => {
  assert.equal(typeof words.sessionIds, 'function', 'the session list is read by one named field');
  const page = { data: [{ id: 'ses_a', title: 'a private title', projectID: 'p' }, { id: 'ses_b' }], cursor: { previous: null, next: null } };
  assert.deepEqual(words.sessionIds(JSON.stringify(page)), ['ses_a', 'ses_b']);
  for (const text of ['', 'not json', '{}', '[{"id":"ses_a"}]', '{"data":[{"title":"no id"}],"cursor":{}}', '{"data":[{"id":7}],"cursor":{}}', '{"data":{},"cursor":{}}', 'null']) {
    assert.equal(words.sessionIds(text), undefined, text);
  }
});

test('the receipt licenses the real run only for the server\'s version and connector', () => {
  assert.equal(typeof words.licenseLine, 'function', 'the license line is fixed');
  assert.equal(words.licenseLine({ source: '0.175.3', connector: 'opencode', connectorVersion: '0.175.3' }),
    'source 0.175.3 connector opencode connector-version 0.175.3');
  for (const other of [{ source: '0.175.2', connector: 'opencode', connectorVersion: '0.175.3' }, { source: '0.175.3', connector: 'claude', connectorVersion: '0.175.3' },
    { source: '0.175.3', connector: 'opencode', connectorVersion: '0.206.0' }, {}]) {
    assert.equal(words.licenseLine(other), 'does not license', JSON.stringify(other));
  }
});

test('the run stops at the first seat whose chat is not the same or whose message was not delivered exactly once', () => {
  assert.equal(typeof words.stopsHere, 'function', 'the stop rule is one function');
  assert.equal(words.stopsHere({ chat: 'same', delivered: 1 }), false);
  for (const reading of [{ chat: 'other', delivered: 1 }, { chat: 'unread', delivered: 1 }, { chat: 'same', delivered: 0 }, { chat: 'same', delivered: 2 }, { chat: 'same', delivered: 'unread' }]) {
    assert.equal(words.stopsHere(reading), true, JSON.stringify(reading));
  }
});

test('the stop rule reads the Manager-answered chat, so an unread primary stops whatever the cross-check says', () => {
  assert.equal(typeof words.stopsHere, 'function', 'the stop rule is one function');
  const script = readFileSync(new URL('./agents-server-canary.mjs', import.meta.url), 'utf8');
  assert(script.includes("stopsHere({ chat: primary, delivered })"), 'the stop rule is given the primary chat word');
  assert(script.includes("line('chat-crosscheck',"), 'the second-server read is printed as the cross-check');
  assert(script.includes("'crosscheck unverified licenses-nothing\\n'"), 'the cross-check says it licenses nothing');
  for (const crosscheck of ['same', 'other', 'unread']) assert.equal(words.stopsHere({ chat: 'unread', delivered: 1, crosscheck }), true, crosscheck);
});

test('a receipt line carries a fixed name and a word or a count, and anything else is refused', () => {
  assert.equal(typeof words.receiptLine, 'function', 'receipt lines are built in one place');
  assert.equal(words.receiptLine('chat', 'same'), 'chat same');
  assert.equal(words.receiptLine('delivered', 1), 'delivered 1');
  assert.equal(words.receiptLine('daemon-after', '0.206.0'), 'daemon-after 0.206.0');
  for (const value of ['ses_01J8ZKQ', '/home/runner/x', 'two words', 'eyJhbGciOi', -1, 1.5, '', undefined]) {
    assert.throws(() => words.receiptLine('chat', value), /not a fixed word/, String(value));
  }
  assert.throws(() => words.receiptLine('Chat Id', 'same'), /not a fixed word/);
});

test('an update that waits gives a word by the fixed beginning of its reason, never its text', () => {
  const source = readFileSync(new URL('../packages/workspace/src/updates.ts', import.meta.url), 'utf8');
  assert(source.includes('const workflowUpdatePrefix = "The new Cotal version is waiting for ";'), 'the workflow wait prefix is the product one');
  assert.equal(deferredWord('The new Cotal version is waiting for workflow run run-1 in space canary to finish, which can take days if the run is paused.'), 'deferred-workflow');
  assert.equal(deferredWord('The background service will activate the installed version safely.'), 'deferred-other');
  for (const unread of [undefined, null, '', 7]) assert.equal(deferredWord(unread), 'unread', JSON.stringify(unread));
});

test('how an update treated the agent is read from its record, its output and its result, in that order', context => {
  const cotalHome = mkdtempSync(join(tmpdir(), 'update-admission-'));
  context.after(() => rmSync(cotalHome, { recursive: true, force: true }));
  const read = updateStdout => readAdmission({ cotalHome, target: '0.206.0', updateStdout, space: 'canary', seatName: 'canary_seat' });
  assert.equal(read(''), 'unread');
  writeFileSync(join(cotalHome, 'update-attempt.json'), JSON.stringify({ result: 'updated to 0.205.0' }));
  assert.equal(read(''), 'unread', 'an update to another version says nothing about this one');
  writeFileSync(join(cotalHome, 'update-attempt.json'), JSON.stringify({ result: 'updated to 0.206.0' }));
  assert.equal(read('stopping other_seat in canary\n'), 'retain-hosted');
  assert.equal(read('stopping canary_seat in canary\n'), 'consent-stop');
  const record = join(cotalHome, `update-activation-${'a'.repeat(64)}.json`);
  writeFileSync(record, JSON.stringify({ v: 1, target: '0.205.0', reason: 'it waits' }));
  assert.equal(read('stopping canary_seat in canary\n'), 'consent-stop', 'a record for another version is left out');
  writeFileSync(record, JSON.stringify({ v: 1, target: '0.206.0', reason: 'it waits' }));
  assert.equal(read('stopping canary_seat in canary\n'), 'deferred-other');
  rmSync(cotalHome, { recursive: true });
  assert.equal(read(''), 'unread');
});
