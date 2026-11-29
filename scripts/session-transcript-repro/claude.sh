set -eu
probe=$(mktemp extensions/connector-claude-code/smoke/fleet-retention.XXXXXX.mts)
trap 'rm -f "$probe"' EXIT
cat > "$probe" <<'TS'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CotalEndpoint, eventChannel, isReachable } from '@cotal-ai/core';
import { AguiEmitter, EventWal, FileSubjectFrontier } from '@cotal-ai/connector-core';
import { freePort, SMOKE_BROKER_TOKEN, teardownOnSignal } from '@cotal-ai/smoke-kit';
import { createClaudeMapper } from '../src/agui-map.js';
import { createBoundClaudeTranscriptSource } from '../src/agui-source.js';

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = 'transcript';
const connections = new Set<CotalEndpoint>();
let broker: ReturnType<typeof spawn> | undefined;
let release: (() => void) | undefined;
async function boot() {
  broker = spawn('nats-server', ['-js', '-a', '127.0.0.1', '-p', String(port), '-sd', join(dir, 'js')], { stdio: 'ignore' });
  release = teardownOnSignal(broker);
  for (let i = 0; !(await isReachable(servers)); i++) {
    if (i === 100) throw Error('broker readiness');
    await sleep(25);
  }
}
async function stop() {
  if (broker) { const exited = once(broker, 'exit'); broker.kill('SIGTERM'); await exited; release?.(); broker = undefined; }
}
async function endpoint(actor: string) {
  const id = actor.replaceAll('-', '_');
  const ep = new CotalEndpoint({ space, servers, card: { name: actor, id, kind: 'agent' }, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false });
  ep.on('error', () => {});
  connections.add(ep);
  await ep.start();
  await ep.ensureOpenSpaceStreams();
  return ep;
}
function turn(n: number) {
  const call = `call-${n}`;
  return [
    { type: 'user', uuid: `prompt-${n}`, origin: { kind: 'human' }, message: { content: `p:${n}` } },
    { type: 'assistant', uuid: `use-${n}`, message: { content: [{ type: 'tool_use', id: call, name: 'Bash', input: { command: `printf %s ${n}` } }] } },
    { type: 'user', uuid: `result-${n}`, message: { content: [{ type: 'tool_result', tool_use_id: call, content: `r:${n}:` + 'x'.repeat(8192) }] } },
    { type: 'assistant', uuid: `answer-${n}`, message: { content: [{ type: 'text', text: `a:${n}` }] } },
  ].map((entry, i) => JSON.stringify({ ...entry, timestamp: new Date(1700000000000 + n * 1000 + i).toISOString() }) + '\n').join('');
}
function range(a: number, b: number) { return Array.from({ length: b - a + 1 }, (_, i) => a + i); }
async function open(actor: string, start: 'startup' | 'resume', sourcePath: string, ep: CotalEndpoint, gaps: unknown[]) {
  const principal = `${ep.principal.owner}.${ep.principal.actor}`;
  const threadId = `thread-${actor}`;
  const subjectFrontier = await FileSubjectFrontier.open(join(dir, `${actor}.subject`), { space, principal });
  const wal = await EventWal.open(join(dir, `${actor}.wal`), { space, threadId, principal, subjectMayExist: false });
  const source = await createBoundClaudeTranscriptSource(sourcePath, start);
  let run = 0;
  const map = createClaudeMapper({ threadId, mintRunId: () => `${actor}-${Date.now()}-${++run}`, resumeRunId: (wal.pending?.brackets ?? wal.brackets)?.run }).map;
  return AguiEmitter.start({ endpoint: ep, wal, source, subjectFrontier, map, onUnreadable: gap => gaps.push(gap) });
}
function events(rows: Awaited<ReturnType<CotalEndpoint['channelHistory']>>) {
  return rows.flatMap(row => row.parts.flatMap(part => part.kind === 'ag-ui.frame' && 'events' in part ? part.events as { type: string; delta?: string; content?: string; toolCallId?: string; value?: { toolCallId?: string } }[] : []));
}
async function count(label: string, writer: CotalEndpoint, expected: number[]) {
  const reader = await endpoint(`reader-${label}`);
  const { owner, actor } = writer.principal;
  const options = { limit: 4000, signal: AbortSignal.timeout(45_000) };
  const pub = await reader.channelHistory(eventChannel({ owner, actor }), options);
  const payload = await reader.eventPayloadHistory(owner, actor, { ...options, signal: AbortSignal.timeout(45_000) });
  const pe = events(pub), ve = events(payload);
  const any = (values: ReturnType<typeof events>, pred: (ev: ReturnType<typeof events>[number], n: number) => boolean) => {
    const indices = new Set<number>();
    for (const e of values) {
      const n = Number(/(?:^|^\{.*?%s )(?:[pa]:|r:|call-)?(\d+)/.exec(e.delta ?? e.content ?? e.toolCallId ?? e.value?.toolCallId ?? '')?.[1]);
      if (Number.isSafeInteger(n) && pred(e, n)) indices.add(n);
    }
    const missing = expected.filter(n => !indices.has(n));
    return { matched: expected.length - missing.length, missing: missing.length, firstMissing: missing[0], lastMissing: missing.at(-1) };
  };
  const report = {
    label, turnsExpected: expected.length, publicFrames: pub.length, payloadFrames: payload.length,
    prompt: any(pe, e => e.type === 'TEXT_MESSAGE_CONTENT' && e.delta?.startsWith('p:') === true),
    call: any(pe, e => e.type === 'TOOL_CALL_START'),
    marker: any(pe, e => e.type === 'CUSTOM'),
    answer: any(pe, e => e.type === 'TEXT_MESSAGE_CONTENT' && e.delta?.startsWith('a:') === true),
    arguments: any(ve, (e, n) => e.type === 'TOOL_CALL_ARGS' && JSON.parse(e.delta!).command === `printf %s ${n}`),
    result: any(ve, (e, n) => e.type === 'TOOL_CALL_RESULT' && e.content === `r:${n}:` + 'x'.repeat(8192)),
  };
  console.log(JSON.stringify(report));
  assert.ok(report.answer.matched > 0 && report.result.matched > 0);
  await reader.stop();
  connections.delete(reader);
  return report;
}
try {
  await boot();
  const long = await endpoint('long');
  const source = join(dir, 'long.jsonl');
  const gaps: unknown[] = [];
  const turns = 1100;
  writeFileSync(source, range(1, turns).map(turn).join(''));
  const emitter = await open('long', 'startup', source, long, gaps);
  console.log('startup pump', await emitter.pump());
  console.log('startup gaps', gaps.length);
  await count('long', long, range(1, turns));
  await long.stop();
  for (const label of ['resume', 'hand-bound']) {
    const writer = await endpoint(label);
    const source = join(dir, `${label}.jsonl`);
    writeFileSync(source, range(1, 10).map(turn).join(''));
    const bound = await open(label, 'resume', source, writer, gaps);
    appendFileSync(source, range(11, 20).map(turn).join(''));
    console.log(label, 'pump', await bound.pump());
    const report = await count(label, writer, range(1, 20));
    assert.equal(report.answer.missing, 10);
    assert.equal(report.result.missing, 10);
  }
  const writer = await endpoint('outage');
  const sourceOutage = join(dir, 'outage.jsonl');
  writeFileSync(sourceOutage, range(1, 5).map(turn).join(''));
  const live = await open('outage', 'startup', sourceOutage, writer, gaps);
  await live.pump();
  await stop();
  await writer.stop();
  appendFileSync(sourceOutage, range(6, 15).map(turn).join(''));
  await assert.rejects(live.pump(), err => { console.log('outage publish error', String(err)); return true; });
  await sleep(60_000);
  await boot();
  const again = await endpoint('outage');
  appendFileSync(sourceOutage, '{{bad JSON}}\n' + range(16, 20).map(turn).join(''));
  const recovered = await open('outage', 'startup', sourceOutage, again, gaps);
  console.log('outage recovery pump', await recovered.pump());
  console.log('reported unreadable gaps', JSON.stringify(gaps));
  const report = await count('outage', again, range(1, 20));
  assert.equal(report.answer.missing, 0);
  assert.equal(report.result.missing, 0);
  assert.equal(gaps.length, 1);
} finally {
  await Promise.allSettled([...connections].map(ep => ep.stop()));
  await stop();
  rmSync(dir, { recursive: true, force: true });
}
TS
pnpm exec tsx "$probe"
