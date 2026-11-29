set -eu
probe=$(mktemp extensions/connector-claude-code/smoke/fleet-matrix.XXXXXX.mts)
trap 'rm -f "$probe"' EXIT
cat > "$probe" <<'TS'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CotalEndpoint, chatStream, eventChannel, eventPayloadStream, isReachable } from '@cotal-ai/core';
import { AguiEmitter, BoundStartSource, DeltaMergedSource, EventWal, FileSubjectFrontier, JsonlFileSource } from '@cotal-ai/connector-core';
import { freePort, SMOKE_BROKER_TOKEN, teardownOnSignal } from '@cotal-ai/smoke-kit';
import { createCodexMapper } from '../../connector-codex/src/agui-map.js';
import { createJcodeMapper } from '../../connector-jcode/src/agui-map.js';
import { initializeJcodeEventBoundary, JcodeJournalSource, positionedJcodeJournalSource } from '../../connector-jcode/src/agui-source.js';
import { createOpenCodeMapper } from '../../connector-opencode/src/agui-map.js';
import { OpenCodeSessionSource } from '../../connector-opencode/src/agui-source.js';
import { createOpenCode2Mapper } from '../../connector-opencode/src/agui-map2.js';
import { OpenCode2SessionSource } from '../../connector-opencode/src/agui-source2.js';
import { createPiMapper } from '../../pi/src/agui-map.js';
import { PiSessionSource } from '../../pi/src/agui-source.js';
import { createHermesMapper } from '../../connector-hermes/src/agui-map.js';

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = 'matrix';
const turns = 1020;
const connections = new Set<CotalEndpoint>();
const broker = spawn('nats-server', ['-js', '-a', '127.0.0.1', '-p', String(port), '-sd', join(dir, 'js')], { stdio: 'ignore' });
const release = teardownOnSignal(broker);
async function endpoint(id: string) {
  const ep = new CotalEndpoint({ space, servers, card: { id, name: id, kind: 'agent' }, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false });
  ep.on('error', () => {});
  connections.add(ep);
  await ep.start(); await ep.ensureOpenSpaceStreams();
  return ep;
}
const ts = (n: number) => 1700000000000 + n * 10;
const call = (n: number) => `call-${n}`;
const text = (n: number) => `answer:${n}`;
const result = (n: number) => `result:${n}:` + 'x'.repeat(8192);
const command = (n: number) => ({ command: `printf %s ${n}` });
const id = (n: number, offset: number) => `msg_${String(n * 10 + offset).padStart(6, '0')}`;
function codex(n: number) {
  const row = (type: string, payload: object) => ({ timestamp: new Date(ts(n)).toISOString(), type, payload });
  const ev = (type: string) => row('event_msg', { type, turn_id: `turn-${n}`, error: null });
  const item = (type: string, fields: object) => row('response_item', { type, ...fields });
  return [ev('task_started'), item('message', { role: 'user', content: [{ text: `prompt:${n}` }] }), item('function_call', { call_id: call(n), name: 'shell', arguments: JSON.stringify(command(n)) }), item('function_call_output', { call_id: call(n), output: result(n) }), item('message', { id: id(n, 1), role: 'assistant', content: [{ text: text(n) }] }), ev('task_complete')];
}
function jcode(n: number) {
  const message = (role: string, content: object) => ({ append_messages: [{ role, timestamp: new Date(ts(n)).toISOString(), content: [content] }] });
  return [message('assistant', { type: 'tool_use', id: call(n), name: 'shell', input: command(n) }), message('user', { type: 'tool_result', tool_use_id: call(n), content: result(n) }), message('assistant', { type: 'text', text: text(n) })];
}
function pi(n: number) {
  const row = (i: number, message: object) => ({ type: 'message', id: id(n, i), message: { timestamp: ts(n) + i, ...message } });
  return [row(0, { role: 'user', content: [{ type: 'text', text: `prompt:${n}` }] }), row(1, { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: call(n), name: 'shell', arguments: command(n) }] }), row(2, { role: 'toolResult', toolCallId: call(n), content: [{ type: 'text', text: result(n) }] }), row(3, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: text(n) }] })];
}
function hermes(n: number) {
  const row = (i: number, k: string, fields: object) => ({ rid: id(n, i), ts: ts(n) + i, k, ...fields });
  return [row(0, 'start', { key: `turn-${n}` }), row(1, 'assistant', { content: text(n), calls: [{ id: call(n), name: 'shell', arguments: JSON.stringify(command(n)) }] }), row(2, 'tool', { id: call(n), result: result(n) }), row(3, 'done', { key: `turn-${n}`, outcome: 'success' })];
}
function open1(n: number) {
  const row = (i: number, role: string, parts: object[]) => ({ info: { id: id(n, i), role, time: { created: ts(n) + i, completed: ts(n) + i + 1 } }, parts: parts.map((p, j) => ({ id: id(n, i + j + 2), messageID: id(n, i), ...p })) });
  return [row(0, 'user', [{ type: 'text', text: `prompt:${n}` }]), row(1, 'assistant', [{ type: 'tool', callID: call(n), tool: 'shell', state: { status: 'completed', input: command(n), output: result(n), time: { start: ts(n) + 1, end: ts(n) + 2 } } }, { type: 'text', text: text(n), time: { start: ts(n) + 2, end: ts(n) + 3 } }])];
}
function open2(n: number) {
  const row = (i: number, type: string, fields: object = {}) => ({ id: id(n, i), type, time: { created: ts(n) + i, streamed: ts(n) + i, completed: ts(n) + i }, ...fields });
  return [row(0, 'user'), row(1, 'assistant', { content: [{ type: 'tool', id: call(n), name: 'shell', time: { created: ts(n) + 1 }, state: { status: 'completed', input: command(n), content: [{ type: 'text', text: result(n) }] } }, { type: 'text', text: text(n) }] }), row(2, 'idle', { outcome: 'success' })];
}
type Ev = { type: string; delta?: string; content?: string; toolCallId?: string; value?: { toolCallId?: string } };
function events(rows: Awaited<ReturnType<CotalEndpoint['channelHistory']>>): Ev[] {
  return rows.flatMap(row => row.parts.flatMap(part => part.kind === 'ag-ui.frame' && 'events' in part ? part.events as Ev[] : []));
}
function compare(list: Ev[], type: string, value: (event: Ev) => string | undefined, expect: (n: number) => string) {
  const found = new Set(list.filter(e => e.type === type).map(value));
  const missing = Array.from({ length: turns }, (_, i) => i + 1).filter(n => !found.has(expect(n)));
  return { present: turns - missing.length, missing: missing.length, first: missing[0], last: missing.at(-1) };
}
const cases = { codex, jcode, pi, hermes, open1, open2 };
const lines = (rows: object[]) => rows.map(row => `${JSON.stringify(row)}\n`).join('');
async function run(kind: keyof typeof cases) {
  const writer = await endpoint(kind);
  const principal = `${writer.principal.owner}.${writer.principal.actor}`;
  const threadId = `thread-${kind}`;
  const path = join(dir, `${kind}.jsonl`), delta = join(dir, `${kind}.delta.jsonl`);
  writeFileSync(path, ''); writeFileSync(delta, '');
  const wal = await EventWal.open(join(dir, `${kind}.wal`), { space, threadId, principal, subjectMayExist: false });
  const subjectFrontier = await FileSubjectFrontier.open(join(dir, `${kind}.frontier`), { space, principal });
  let seq = 0;
  const opts = { threadId, mintRunId: () => `${kind}-run-${++seq}` };
  const file = new JsonlFileSource(path);
  const openMessages: any[] = [];
  const jmap = kind === 'jcode' ? createJcodeMapper(opts) : undefined;
  let source: any, map: any;
  switch (kind) {
    case 'codex': source = new BoundStartSource(file, await file.cursorAtBeginning()); map = createCodexMapper(opts).map; break;
    case 'jcode': source = new DeltaMergedSource(positionedJcodeJournalSource(new JcodeJournalSource(path)), delta); await initializeJcodeEventBoundary(path, wal, source); map = jmap!.map; break;
    case 'pi': { const p = new PiSessionSource(path); source = new DeltaMergedSource(p, delta); await wal.advanceCursorOnly(source.start(await p.end())); map = createPiMapper(threadId); break; }
    case 'hermes': source = new DeltaMergedSource(file, delta); await wal.advanceCursorOnly(source.start(await file.cursorAtBeginning())); map = createHermesMapper(opts); break;
    case 'open1': source = new OpenCodeSessionSource({ read: async () => openMessages }); map = createOpenCodeMapper(opts).map; break;
    case 'open2': source = new OpenCode2SessionSource({ page: async () => ({ data: openMessages.toReversed(), cursor: {} }) }); map = createOpenCode2Mapper(opts).map; break;
  }
  const gaps: unknown[] = [];
  const emitter = await AguiEmitter.start({ endpoint: writer, wal, subjectFrontier, source, map, onUnreadable: x => gaps.push(x) });
  await emitter.pump();
  let emitted = 0, native = 0;
  const batch = kind === 'jcode' ? 1 : 120;
  for (let from = 1; from <= turns; from += batch) {
    const rows = Array.from({ length: Math.min(batch, turns - from + 1) }, (_, i) => cases[kind](from + i)).flat();
    native += rows.length;
    if (kind === 'open1' || kind === 'open2') openMessages.push(...rows);
    else appendFileSync(path, lines(rows));
    emitted += (await emitter.pump()).frames;
    if (jmap) {
      const closed = await emitter.closeRun({ timestamp: ts(from) + 4 });
      if (closed) { jmap.forgetOpenRun(closed); emitted++; }
    }
  }
  const reader = await endpoint(`${kind}_reader`);
  const optsRead = () => ({ limit: 4500, signal: AbortSignal.timeout(90_000) });
  const pub = await reader.channelHistory(eventChannel(writer.principal), optsRead());
  const payload = await reader.eventPayloadHistory(writer.principal.owner, writer.principal.actor, optsRead());
  const e = events(pub), p = events(payload);
  const report = { kind, native, emitted, gaps: gaps.length, publicFrames: pub.length, payloadFrames: payload.length,
    answers: compare(e, 'TEXT_MESSAGE_CONTENT', ev => ev.delta, text),
    starts: compare(e, 'TOOL_CALL_START', ev => ev.toolCallId, call),
    status: compare(e, 'CUSTOM', ev => ev.value?.toolCallId, call),
    args: compare(p, 'TOOL_CALL_ARGS', ev => ev.delta, n => JSON.stringify(command(n))),
    results: compare(p, 'TOOL_CALL_RESULT', ev => ev.content, result) };
  console.log(JSON.stringify(report));
  assert.equal(gaps.length, 0);
  assert.ok(report.answers.present && report.results.present);
  await writer.stop(); await reader.stop(); connections.delete(writer); connections.delete(reader);
}
try {
  for (let i = 0; !(await isReachable(servers)); i++) { if (i === 100) throw Error('broker readiness'); await sleep(25); }
  const setup = await endpoint('setup');
  // Recreate the observed stock-main rail settings, using the same broker and installed readers.
  const { connect } = await import('@nats-io/transport-node');
  const nc = await connect({ servers });
  const api = async (op: string, name: string, config?: object) => {
    const data = JSON.parse((await nc.request(`$JS.API.STREAM.${op}.${name}`, JSON.stringify(config ?? {}))).string());
    assert.equal(data.error, undefined, JSON.stringify(data.error));
    return data.config;
  };
  for (const name of [chatStream(space), eventPayloadStream(space)]) {
    const config = await api('INFO', name);
    if (name === eventPayloadStream(space) && config.max_msgs_per_subject !== 1000) await api('UPDATE', name, { ...config, max_msgs_per_subject: 1000 });
    console.log(name, (await api('INFO', name)).max_msgs_per_subject);
  }
  await nc.close(); await setup.stop(); connections.delete(setup);
  const remaining = Object.keys(cases) as (keyof typeof cases)[];
  let failed = false;
  async function worker() {
    for (let name; (name = remaining.shift()) !== undefined;) {
      try { await run(name); } catch (error) { failed = true; console.error(name, error); }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  assert.equal(failed, false);
} finally {
  await Promise.allSettled([...connections].map(ep => ep.stop()));
  const exited = once(broker, 'exit'); broker.kill('SIGTERM'); await exited; release();
  rmSync(dir, { recursive: true, force: true });
}
TS
pnpm exec tsx "$probe"
