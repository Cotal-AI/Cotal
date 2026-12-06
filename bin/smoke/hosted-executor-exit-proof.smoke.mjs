import assert from 'node:assert/strict';
import {executorRuntimeClient, executorRuntimes} from '../../implementations/manager/src/executor-runtime.ts';

let waits = 0;
let proveExit;
const proof = new Promise(resolve => { proveExit = resolve; });
const runtime = {
  kind: 'orca',
  spawn() {
    return {
      name: 'external-seat', kind: 'orca', status: () => 'exited',
      attach() { throw new Error('terminal disconnected'); },
      stop() {},
      waitForExit() { waits++; return proof; },
    };
  },
};
const front = executorRuntimeClient((method, ...args) => worker.invoke(method, args), assert.fail);
const worker = executorRuntimes('exit-proof', '1.0.0', runtime, front.receive, () => true);
try {
  const seat = await front.runtime(worker.facts).spawn();
  assert.equal(seat.status(), 'exited');
  let completed = false;
  const waiting = seat.waitForExit().then(() => { completed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(waits, 1, 'cached exited status must not bypass the native exit proof');
  assert.equal(completed, false, 'wait must remain pending until the native runtime proves exit');
  proveExit();
  await waiting;
  assert.equal(completed, true);
  console.log('Executor exit wait used independent runtime proof');
} finally {
  proveExit();
  worker.stop();
}
