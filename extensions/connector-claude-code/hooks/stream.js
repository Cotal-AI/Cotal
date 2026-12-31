// Relays the reply text Claude Code shows while a reply streams to the connector, which journals it for
// the event plane (src/claude-stream.ts). A flush names its prompt and a display id the transcript
// never records, so each prompt's main-thread messages are numbered in the order they stream, as the
// seat numbers that prompt's saved text blocks.

// The least time between two relays: each one is a helper process.
const INTERVAL_MS = 250;
// A relay over the command feed's line limit would be refused; the saved text carries what it held.
const MAX_RELAY_BYTES = 512 * 1024;

let target;
let prompt;
let count = 0;
const keys = new Map();
let pending = [];
let sending = false;
let timer;
let last = -Infinity;

// The connector asks once per reader it accepts; its latest ask names where the text goes.
export function streamTo(request, node) {
  // Unsent lines belong to the previous reader. The saved reply still carries them.
  pending = [];
  target = { route: request.route, id: request.id, node, binding: request.binding };
}

export function stopStream(request) {
  if (target?.route !== request.route || target?.id !== request.id) return;
  target = undefined;
  pending = [];
}

// /clear and /resume can keep the reader. Retain its route but invalidate outstanding display hooks.
export function endStreamSession() {
  if (target) streamTo(target, target.node);
  timer?.cancel();
  timer = undefined;
  prompt = undefined;
  keys.clear();
}

export function keyOf(e) {
  if (e.prompt_id !== prompt) {
    prompt = e.prompt_id;
    count = 0;
    keys.clear();
  }
  let key = keys.get(e.message_id);
  if (key === undefined) {
    key = `stream:${prompt}:${++count}`;
    keys.set(e.message_id, key);
  }
  return key;
}

function collect($, e) {
  if (typeof e.prompt_id !== 'string' || typeof e.message_id !== 'string') return;
  const key = keyOf(e);
  if (typeof e.delta !== 'string' || e.delta === '') return;
  const session = e.session_id;
  const transcript = e.transcript_path;
  const tail = pending.at(-1);
  if (tail?.key === key && tail.session === session && tail.transcript === transcript) tail.text += e.delta;
  else pending.push({ session, transcript, key, text: e.delta });
  schedule($);
}

function schedule($) {
  if (sending || timer !== undefined || pending.length === 0) return;
  const wait = last + INTERVAL_MS - Date.now();
  if (wait > 0) {
    timer = $.clock.after(wait, () => {
      timer = undefined;
      void send($);
    });
    return;
  }
  void send($);
}

async function send($) {
  const deltas = pending;
  pending = [];
  if (target === undefined || deltas.length === 0) return;
  const stdin = JSON.stringify({ id: target.id, op: 'deltas', deltas });
  if (stdin.length > MAX_RELAY_BYTES) return;
  sending = true;
  last = Date.now();
  try {
    await $.process.run([target.node, $.plugin.root + '/dist/command-reader.cjs', 'answer', target.route], { stdin });
  } catch {
    // The connector journals nothing of this relay, and the saved message still carries its text.
  } finally {
    sending = false;
    schedule($);
  }
}

// An automatic compaction the session runs inside a turn, as `session.compact` wraps it: the seat
// journals the start before the compaction runs and the one end after it. Its other triggers
// (manual, plugin, precompute) cannot happen inside a turn and publish nothing. The summary, the
// instructions and the skip reason are never read.
let attempts = 0;

// Sends `frame` to the seat through the one-shot helper; whether the seat took it.
async function relay($, stream, frame) {
  try {
    const run = await $.process.run([stream.node, $.plugin.root + '/dist/command-reader.cjs', 'answer', stream.route], { stdin: JSON.stringify(frame) });
    return run?.exitCode === 0;
  } catch {
    return false;
  }
}

async function edge($, attemptId, phase, bindingId) {
  if (target === undefined) return;
  const stream = target;
  // An edge begun under one personal connection must not follow the mod into another one.
  if (stream.binding?.id !== bindingId) return;
  const { id } = stream;
  if (await relay($, stream, { id, op: 'compaction', attemptId, phase, reason: 'auto' })) return;
  // The seat did not hear this edge, so what it holds open for the compaction can no longer be ended from
  // here. It is told once; a notice that fails too leaves the seat knowing nothing more than before.
  await relay($, stream, { id, op: 'lost' });
}

async function compact($, e, next) {
  if (e.trigger !== 'auto' || e.agentId !== undefined || target === undefined) return next(e);
  const binding = target.binding;
  if (binding !== undefined && await $.session.id().catch(() => undefined) !== binding.session) return next(e);
  const attemptId = `compact-${Date.now().toString(36)}-${++attempts}`;
  await edge($, attemptId, 'started', binding?.id);
  let result;
  try {
    result = await next(e);
  } catch (error) {
    await edge($, attemptId, 'failed', binding?.id);
    throw error;
  }
  await edge($, attemptId, result?.skip === undefined ? 'completed' : 'skipped', binding?.id);
  return result;
}

export function register(on) {
  on('session.compact', compact);
  on('classic.MessageDisplay', async ($, e, next) => {
    const reader = target;
    const shown = await next(e);
    if (reader && e.agent_id === undefined && typeof e.session_id === 'string' && typeof e.transcript_path === 'string'
      && e.session_id === await $.session.id() && (reader.binding === undefined || reader.binding.session === e.session_id) && reader === target) collect($, e);
    return shown;
  });
}
