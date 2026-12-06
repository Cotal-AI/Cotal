import assert from 'node:assert/strict';
import {mock} from 'node:test';
import {executorChannel} from '../../implementations/manager/src/executor-channel.ts';

const faults = [];
const sent = [];
const channel = executorChannel((frame, done) => { sent.push(frame); done(null); }, error => faults.push(error));
mock.timers.enable({apis: ['setTimeout']});
try {
  let outcome;
  const pending = channel.call('spawn', 'pty').then(
    handle => { outcome = {handle}; },
    error => { outcome = {error: error.message}; },
  );
  const request = sent[0];
  mock.timers.tick(90_001);
  await Promise.resolve();
  assert.equal(outcome, undefined, 'an accepted spawn without a reply must stay owned while the executor is responsive');
  channel.receive({v: 1, kind: 'reply', id: request.id, result: {id: 42}}, () => {}, () => {});
  await pending;
  assert.deepEqual(outcome, {handle: {id: 42}}, 'the late handle must still be delivered to the owner');
  assert.deepEqual(faults, []);
  const failure = assert.rejects(channel.call('probe'), /probe did not confirm/);
  mock.timers.tick(15_001);
  await failure;
  assert.equal(faults.length, 1, 'a connected executor that cannot answer its probe faults the channel');
  console.log('Executor returned the late spawn handle to its owner');
} finally {
  channel.close(new Error('test completed'));
  mock.timers.reset();
}
