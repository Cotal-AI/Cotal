import assert from 'node:assert/strict';
import {executorRuntimes} from '../../implementations/manager/src/executor-runtime.ts';

let stops = 0;
let watchClosed = false;
const runtime = {
  kind: 'tmux',
  spawn() {
    return {
      name: 'external-seat', kind: 'tmux', reference: {kind: 'tmux', id: 'external-seat'},
      status: () => 'running',
      attach: () => ({cols: 80, rows: 24, onExit: () => () => { watchClosed = true; }}),
      stop() { stops++; },
    };
  },
};
const worker = executorRuntimes('external-custody', '1.0.0', runtime, () => {}, () => true);
await worker.invoke('spawn', [runtime.kind]);
worker.stop();
assert.equal(stops, 0, 'executor disconnect must leave externally owned seats for adoption');
assert.equal(watchClosed, true, 'executor disconnect closes the local terminal watch');
console.log('Executor disconnect released observation without stopping the external seat');
