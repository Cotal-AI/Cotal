set -eu
probe=$(mktemp packages/core/smoke/fleet-payload-capacity.XXXXXX.mts)
trap 'rm -f "$probe"' EXIT
cat > "$probe" <<'TS'
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { jetstream, jetstreamManager } from '@nats-io/jetstream';
import { connect } from '@nats-io/transport-node';
import { Kvm } from '@nats-io/kv';
import { clearSpaceHistory, setupSpaceStreams, openServerConfig, isReachable, eventPayloadStream, eventPayloadSubject, chatSubject, chatStream, dmStream, unicastSubject, issuedBucket, admissionBucket } from '../src/index.js';
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from '@cotal-ai/smoke-kit';

const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}evp-capacity-`));
const port = await freePort(), servers = `nats://127.0.0.1:${port}`, space = 'capacity';
const config = join(root, 'broker.conf');
const maxFileStore = Number(process.env.PROBE_STORE ?? 16777216);
writeFileSync(config, openServerConfig({ port, host: '127.0.0.1', storeDir: join(root, 'js'), maxFileStore, brokerVersion: '2.14.0', transport: { kind: 'plaintext' } }));
const child = spawn('nats-server', ['-c', config], { stdio: 'ignore' });
const exit = once(child, 'exit');
const release = teardownOnSignal(child);
const report = async (label: string, fn: () => Promise<unknown>) => {
  try { const result = await fn(); console.log(label, 'ok', JSON.stringify(result)); return true; }
  catch (e) { const error = e as Error & { code?: number }; console.log(label, 'refused', error.code, error.message); return false; }
};
try {
  for (let i = 0; !(await isReachable(servers)); i++) { if (i === 100) throw Error('broker readiness'); await sleep(20); }
  await setupSpaceStreams({ servers, space });
  const nc = await connect({ servers });
  try {
    const js = jetstream(nc), jsm = await jetstreamManager(nc), name = eventPayloadStream(space);
    const kv = await new Kvm(nc).open(issuedBucket(space));
    const state = async () => {
      const { config, state } = await jsm.streams.info(name);
      const account = await jsm.getAccountInfo();
      return { recording: { bytes: state.bytes, messages: state.messages, maxBytes: config.max_bytes, discard: config.discard }, broker: { store: account.storage, maxFileStore } };
    };
    const stores = async (suffix: string) => {
      await report(`chat ${suffix}`, () => js.publish(chatSubject(space, 'local', 'writer', 'general'), 'chat'));
      await report(`DM ${suffix}`, () => js.publish(unicastSubject(space, 'local', 'writer', 'local', 'receiver'), 'dm'));
      await report(`issued KV ${suffix}`, () => kv.put(`probe_${suffix}`, 'issuance record probe'));
    };
    if (process.env.PROBE_BOUND) {
      const { config } = await jsm.streams.info(name);
      await jsm.streams.update(name, { ...config, max_bytes: Number(process.env.PROBE_BOUND), discard: 'new' });
    }
    console.log('account info', JSON.stringify(await jsm.getAccountInfo()));
    console.log('configured', JSON.stringify(await state()));
    await stores('before');
    if (process.env.PROBE_PREFILL) {
      const n = Number(process.env.PROBE_PREFILL);
      const history = chatSubject(space, 'local', 'writer', 'prefill');
      for (let i = 0; i < n; i++) await report(`chat prefill ${i + 1}`, () => js.publish(history, 'c'.repeat(256 * 1024)));
    }
    const subject = eventPayloadSubject(space, 'local', 'writer');
    const frame = 'p'.repeat(256 * 1024);
    let i = 0;
    while (i < maxFileStore / frame.length + 10) {
      try { await js.publish(subject, frame); i++; }
      catch (e) { const error = e as Error & { code?: number }; console.log('recording refused after', i, error.code, error.message); break; }
    }
    console.log('full', JSON.stringify(await state()));
    await stores('full');
    const clearOptions = { servers, space, includeDms: true, includePayloads: true };
    await report('clear', () => clearSpaceHistory(clearOptions));
    console.log('after clear', JSON.stringify(await state()));
    await stores('cleared');
    await report('recording after clear', () => js.publish(subject, frame));
    if (process.env.PROBE_BOUND) {
      const { state: before } = await jsm.streams.info(name);
      await report('native recording purge', () => jsm.streams.purge(name));
      await report('recording with old subject expectation', () => js.publish(subject, frame, { expect: { lastSubjectSequence: before.last_seq } }));
      await report('recording with zero subject expectation', () => js.publish(subject, frame, { expect: { lastSubjectSequence: 0 } }));
    }
  } finally { await nc.close(); }
} finally {
  child.kill('SIGTERM'); await exit; release(); rmSync(root, { recursive: true, force: true });
}
TS
pnpm exec tsx "$probe"
