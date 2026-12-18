// A disposable host context per worker. No parent environment or live store is shared.
import { parentPort } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { register } from 'tsx/esm/api';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

globalThis.require = createRequire(import.meta.url);
register();
const { fakeOpenCode2Context } = await import('./_boot-plugin.ts');
const { default: plugin } = await import('../dist/plugin/index.js');
const ctx = fakeOpenCode2Context();
const stop = await plugin.setup(ctx);
if (typeof stop !== 'function') throw Error('missing independent teardown');
const path = process.env.COTAL_OPENCODE_SESSION_STATE;
async function readState() {
  for (let i = 0; i < 100; i++) {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(50);
  }
  throw Error('synthetic root not ready');
}
const state = await readState();
if (state.status !== 'running' || !state.sessionId) throw Error('expected a running synthetic root');
parentPort.on('message', async event => {
  if (event !== 'stop') { ctx.feed(event); return; }
  ctx.end();
  await stop();
  const final = await readState();
  if (final.status !== 'quit' || final.sessionId !== state.sessionId) throw Error('missing quit record');
  parentPort.close();
});
parentPort.postMessage({ root: state.sessionId, hooks: ctx.sessionHooks.size, tools: ctx.addedTools.length });
