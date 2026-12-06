import assert from 'node:assert/strict';
import {executorChannel} from '../../implementations/manager/src/executor-channel.ts';
import {executorRuntimes} from '../../implementations/manager/src/executor-runtime.ts';

let terminalOutput;
const terminal = {
  cols: 80,
  rows: 24,
  onData(callback) { terminalOutput = callback; return () => { terminalOutput = undefined; }; },
  onExit() { return () => {}; },
};
const runtime = {
  kind: 'fixture',
  spawn() {
    return {name: 'terminal-pressure', kind: 'fixture', status: () => 'running', attach: () => terminal, stop() {}};
  },
};
const sent = [];
const faults = [];
const channel = executorChannel((frame, done) => sent.push({frame, done}), error => faults.push(error.message));
const worker = executorRuntimes('terminal-pressure', '1.0.0', runtime, event => channel.event(event));
try {
  const seat = await worker.invoke('spawn', [runtime.kind]);
  await worker.invoke('seat-stream', [seat.id]);
  const burst = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 40; i++) terminalOutput?.(burst);
  assert.deepEqual(faults, [], 'queued terminal output must not fault the executor channel');
  channel.receive({v: 1, kind: 'call', id: 1, method: 'status', args: []}, () => 'answering', () => {});
  await new Promise(resolve => setImmediate(resolve));
  assert(sent.some(({frame}) => frame.kind === 'reply' && frame.result === 'answering'), 'control still answers while the terminal consumer is behind');
  console.log('Executor control remained responsive through terminal output pressure');
} finally {
  for (const {done} of sent) done(null);
  worker.stop();
}
