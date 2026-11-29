#!/usr/bin/env bash
set -eu
probe=$(mktemp packages/core/smoke/transcript-isolation.XXXXXX.mts)
trap 'rm -f "$probe"' EXIT
cat > "$probe" <<'TS'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from '@nats-io/transport-node';
import { jetstream, jetstreamManager, JetStreamApiError } from '@nats-io/jetstream';
import { Kvm } from '@nats-io/kv';
import { freePort, SMOKE_BROKER_TOKEN, teardownOnSignal } from '@cotal-ai/smoke-kit';
import { isReachable } from '../src/index.js';

const MiB = 1024 * 1024;
const chunk = 'x'.repeat(MiB / 4);
const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}native-transcript-`));
const stops: (() => Promise<void>)[] = [];
async function broker(name: string, js: string, accounts = '') {
  const port = await freePort();
  const servers = `nats://127.0.0.1:${port}`;
  const conf = join(root, `${name}.conf`);
  writeFileSync(conf, `host: 127.0.0.1\nport: ${port}\njetstream { store_dir: ${JSON.stringify(join(root, name))}, ${js} }\n${accounts}`);
  const proc = spawn('nats-server', ['-c', conf], { stdio: ['ignore', 'ignore', 'pipe'] });
  proc.stderr.pipe(process.stderr);
  const exited = once(proc, 'exit');
  const release = teardownOnSignal(proc);
  stops.push(async () => { proc.kill('SIGTERM'); await exited; release(); });
  for (let i = 0; !(await isReachable(servers)); i++) { if (i === 100 || proc.exitCode !== null) throw Error(`broker ${name} did not start`); await sleep(25); }
  return servers;
}
const accounts = (primaryCap?: number) => `accounts {
  MAIN { users: [{ user: main, password: probe }], jetstream ${primaryCap ? `{ max_file: ${primaryCap} }` : 'enabled'} }
  PAY { users: [{ user: payload, password: probe }], jetstream { max_file: ${4 * MiB} } }
}`;
const code = (e: unknown) => e instanceof JetStreamApiError ? e.code : undefined;
async function exercise(label: string, mainServer: string, payloadServer: string,
  { prefill, mainUser, payloadUser, mainDomain, payloadDomain }: { prefill: number; mainUser?: string; payloadUser?: string; mainDomain?: string; payloadDomain?: string }) {
  const main = await connect({ servers: mainServer, user: mainUser, pass: mainUser && 'probe' });
  const payload = await connect({ servers: payloadServer, user: payloadUser, pass: payloadUser && 'probe' });
  try {
    const jm = await jetstreamManager(main, { domain: mainDomain });
    const jp = await jetstreamManager(payload, { domain: payloadDomain });
    const mainJs = jetstream(main, { domain: mainDomain });
    const payJs = jetstream(payload, { domain: payloadDomain });
    await jm.streams.add({ name: 'CHAT', subjects: ['chat'], storage: 'file' });
    await jm.streams.add({ name: 'DM', subjects: ['dm'], storage: 'file' });
    const issued = await new Kvm(main, { domain: mainDomain }).create('issued', { storage: 'file' });
    await jp.streams.add({ name: 'EVP', subjects: ['payload'], storage: 'file', max_bytes: 4 * MiB, discard: 'new' });
    for (let i = 0; i < prefill; i++) await mainJs.publish('chat', chunk);
    let payloadError: unknown, n = 0;
    for (; n < 20; n++) {
      try { await payJs.publish('payload', chunk); }
      catch (e) { payloadError = e; break; }
    }
    const probes = [() => mainJs.publish('chat', 'chat'), () => mainJs.publish('dm', 'dm'), () => issued.put('record', 'issued')];
    const controls: (number | string)[] = [];
    for (const write of probes) {
      try { await write(); controls.push('ack'); }
      catch (e) { controls.push(code(e) ?? String(e)); }
    }
    const primary = await jm.getAccountInfo();
    const payloadAccount = await jp.getAccountInfo();
    console.log(JSON.stringify({ label, prefill, n, payloadError: code(payloadError), reason: (payloadError as Error)?.message, controls,
      payloadBytes: (await jp.streams.info('EVP')).state.bytes, mainBytes: primary.storage, mainLimit: primary.limits.max_storage,
      payloadLimit: payloadAccount.limits.max_storage }));
    return { code: code(payloadError), controls };
  } finally { await Promise.all([main.close(), payload.close()]); }
}
async function checkLeafLink(): Promise<void> {
  const leafPort = await freePort();
  const main = await broker('leaf-main', `domain: main, max_file_store: ${16 * MiB}`, `leafnodes { host: 127.0.0.1, port: ${leafPort} }`);
  const limit = Number(process.env.PROBE_PAYLOAD_BYTES ?? 64 * MiB);
  assert.ok(Number.isSafeInteger(limit) && limit >= 2 * MiB && limit <= 128 * MiB);
  const payload = await broker('leaf-transcript', `domain: transcript, max_file_store: ${limit + MiB}`,
    `leafnodes { remotes: [{ urls: ["nats://127.0.0.1:${leafPort}"] }] }`);
  const nc = await connect({ servers: main });
  const remote = await connect({ servers: payload });
  try {
    const primary = await jetstreamManager(nc, { domain: 'main' });
    const remoteApi = await jetstreamManager(remote, { domain: 'transcript' });
    await remoteApi.streams.add({ name: 'EVP_demo', subjects: ['cotal.demo.evp.>'], storage: 'file', max_bytes: limit, discard: 'new' });
    const transcript = await jetstreamManager(nc, { domain: 'transcript', checkAPI: false });
    for (let i = 0;; i++) {
      try { await transcript.streams.info('EVP_demo'); break; }
      catch (error) { if (i === 4) throw error; }
    }
    const files = jetstream(nc, { domain: 'main' });
    const frames = jetstream(nc, { domain: 'transcript' });
    const subject = 'cotal.demo.evp.local.writer';
    await primary.streams.add({ name: 'CHAT_demo', subjects: ['cotal.demo.chat.>'], storage: 'file' });
    await primary.streams.add({ name: 'DM_demo', subjects: ['cotal.demo.inst.>'], storage: 'file' });
    const issued = await new Kvm(nc, { domain: 'main' }).create('cotal_issued_demo', { storage: 'file' });
    for (let i = 0; i < 53; i++) await files.publish('cotal.demo.chat.local.writer.general', chunk);
    let accepted = 0;
    for (; accepted <= limit / chunk.length; accepted++) {
      try { await frames.publish(subject, chunk); }
      catch (error) { assert.equal(code(error), 10077); break; }
    }
    const before = (await transcript.streams.info('EVP_demo')).state;
    assert.ok(before.bytes <= limit && before.messages === accepted);
    assert.equal(before.first_seq, 1, 'refusal does not evict the first frame');
    assert.deepEqual((await transcript.streams.getMessage('EVP_demo', { seq: 1 })).data, new TextEncoder().encode(chunk));
    await files.publish('cotal.demo.chat.local.writer.general', 'chat');
    await files.publish('cotal.demo.inst.local.writer.local.receiver', 'DM');
    await issued.put('record', 'issued');
    assert.equal((await transcript.streams.purge('EVP_demo')).purged, accepted);
    assert.equal((await transcript.streams.info('EVP_demo')).state.bytes, 0);
    assert.equal((await frames.publish(subject, chunk, { expect: { lastSubjectSequence: 0 } })).seq, before.last_seq + 1);
    console.log(JSON.stringify({ label: 'leaf-linked domains, one primary client connection', limit, accepted, bytes: before.bytes, refusal: 10077, controls: ['ack', 'ack', 'ack'], purged: accepted }));
  } finally { await Promise.all([nc.close(), remote.close()]); }
}
const failures: unknown[] = [];
async function cell(run: () => Promise<void>): Promise<void> {
  try { await run(); }
  catch (error) { failures.push(error); console.error(error); }
  finally { for (const stop of stops.splice(0).reverse()) await stop(); }
}
try {
  await cell(async () => {
    const shared = await broker('separate-accounts', `max_file_store: ${16 * MiB}`, accounts());
    const a = await exercise('separate accounts, primary unbounded, 16 MiB global', shared, shared, { prefill: 53, mainUser: 'main', payloadUser: 'payload' });
    assert.equal(a.code, 10023);
    assert.deepEqual(a.controls, [10023, 10023, 10023]);
  });
  await cell(async () => {
    const quota = await broker('strict-partitions', `max_file_store: ${16 * MiB}`, accounts(11 * MiB));
    const b = await exercise('separate accounts, primary 11 MiB, payload 4 MiB, 1 MiB global slack', quota, quota, { prefill: 43, mainUser: 'main', payloadUser: 'payload' });
    assert.equal(b.code, 10002);
    assert.deepEqual(b.controls, ['ack', 'ack', 'ack']);
  });
  await cell(async () => {
    const main = await broker('main-domain', `domain: main, max_file_store: ${16 * MiB}`);
    const payload = await broker('payload-domain', `domain: transcript, max_file_store: ${5 * MiB}`);
    const d = await exercise('separate JetStream servers and domains, main 16 MiB, transcript 5 MiB', main, payload, { prefill: 53, mainDomain: 'main', payloadDomain: 'transcript' });
    assert.equal(d.code, 10077);
    assert.deepEqual(d.controls, ['ack', 'ack', 'ack']);
  });
  await cell(checkLeafLink);
  assert.equal(failures.length, 0);
} finally {
  for (const stop of stops.reverse()) await stop();
  rmSync(root, { recursive: true, force: true });
}
TS
pnpm exec tsx "$probe"
