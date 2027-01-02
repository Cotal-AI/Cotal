// Serves the agent endpoint's command requests for this session (SPEC 13.22). A mod cannot open a
// socket or write to a running child's stdin, so a reader relays the seat server's requests on its
// stdout and a one-shot helper carries each answer back.

import { stopStream, streamTo } from './stream.js';

const ALLOW = 'allow';
const PANEL = 'refuse-panel';
const SETTINGS = 'refuse-writes-settings';

// A command the person, a plugin or an MCP server added runs as if typed at the seat.
const OPEN_SOURCES = new Set(['user', 'plugin', 'mcp']);

// Claude Code's own commands as of 2.1.330. A built-in without a row does not run remotely.
const BUILTINS = new Map(Object.entries({
  // Prints text or runs a prompt turn, with no panel and no settings write.
  context: ALLOW,
  compact: ALLOW,
  init: ALLOW,
  'security-review': ALLOW,
  'code-review': ALLOW,
  simplify: ALLOW,
  verify: ALLOW,
  // Opens a panel, and the run does not end until someone at the seat closes it.
  usage: PANEL,
  status: PANEL,
  help: PANEL,
  'release-notes': PANEL,
  diff: PANEL,
  resume: PANEL,
  rewind: PANEL,
  hooks: PANEL,
  tasks: PANEL,
  mcp: PANEL,
  plugin: PANEL,
  // Changes the settings of the person at the seat.
  model: SETTINGS,
  config: SETTINGS,
  effort: SETTINGS,
  theme: SETTINGS,
  fast: SETTINGS,
  autocompact: SETTINGS,
  'output-style': SETTINGS,
  tui: SETTINGS,
  statusline: SETTINGS,
  permissions: SETTINGS,
  'update-config': SETTINGS,
  'fewer-permission-prompts': SETTINGS,
}));

const REFUSALS = {
  [PANEL]: (name) => `/${name} opens a panel that only someone at the seat can close`,
  [SETTINGS]: (name) => `/${name} changes Claude Code settings at the seat`,
};

// Claude's refusal texts and what each means for the request, given Claude's text from the match
// on. Any other refusal leaves the outcome unknown, so it answers as an error.
const REJECTIONS = [
  ['run', 'no command named', (claude) => ({ outcome: 'not-found', reason: claude })],
  ['run', 'the session was stopped and nobody has sent input since', () => ({ outcome: 'refused', reason: 'waiting for local input' })],
  ['run', 'was removed from the queue before it ran', () => ({ outcome: 'refused', reason: 'dropped by a local Stop' })],
  ['interrupt', 'no turn is running', () => ({ outcome: 'idle' })],
];

// The answer frame's limits, in code points, as the seat server's parser counts them.
const NAME = /^\S{1,128}$/u;
const MAX_COMMANDS = 2048;
const MAX_TEXT = 4096;
const MAX_REASON = 2000;
// What a command printed, as the started answer carries it. The frame line holds it with room to spare.
const MAX_OUTPUT = 65536;

// How long an interrupt waits for the aborted turn to complete.
const COMPLETE_MS = 2000;

// How long a remote /compact waits, from the command's return, for Claude Code to begin its
// compaction and for a compaction that began to end.
const COMPACT_BEGIN_MS = 10_000;
const COMPACT_END_MS = 240_000;
// What a remote /compact answers once Claude Code said how its compaction ended. The mod writes these
// lines itself: the summary, the instructions, the skip reason, the error and the sizes are never read.
const COMPACTIONS = {
  completed: 'Compacted the conversation.',
  skipped: 'Claude Code skipped the compaction. The conversation is unchanged.',
  failed: 'The compaction failed in Claude Code.',
};

const described = new Map();
let turnId;
// How many main turns have started in this session, so a reader can tell that one ran between two
// of its reads even when both find the session idle.
let turns = 0;
// Message count where the uninterrupted main-turn chain began, so a later prompt in the chain
// does not move the slice past tools an abort already moved to the background.
let since;
// The owner's model switch (SPEC 13.22) belongs to this native session, including after a mod reload.
const MODEL = { plugin: 'cotal', key: 'modelSwitch' };
// Resolvers for interrupts waiting on a main turn's completion, by turn id.
const completions = new Map();
// The owner's words for a running main turn (SPEC 13.22 `steer`), in the order they came, each with
// the turn it was admitted for. They join after that turn's next tool call, or at its end, which
// they hold open.
const steers = [];
// What became of each steer's words, by the request that queued them (`steer`'s id): `outcome` is
// 'appended' once Claude Code accepted the row for the turn's next request (it does not say a request
// carried it), 'dropped' once the turn ended without Claude Code accepting it, and the
// resolvers of the `settle` requests parked on it wait until then. The oldest settled ones go past the
// bound; one with a settle parked never does.
const settles = new Map();
const SETTLES_MAX = 256;
let handing = false;
// The main turn whose end went to the hooks beneath with no words waiting. It takes no more.
let ending;
// The remote /compact waiting to hear how its compaction ended: `{ began, report }`. Claude Code
// hands a mod no result for a command, so the `session.compact` hook below reports the first
// compaction of the main conversation the person's /compact starts while one waits. One typed at the
// seat in that moment reads the same to a mod.
let compaction;

// What the model reads above the owner's words.
export const STEER_NOTE = 'Cotal: your owner sent this from their Session while you work on this turn.';
// What such a note is, as a section of the session's system prompt. Claude Code shows a plugin's row
// as a note that is not from the user, and a model told nothing more takes it for an injected
// instruction (measured on Claude Code 2.1.333: acted on in 1 of 6 runs without a line like this in
// the system prompt, 6 of 6 with one). The seat server's instructions cannot carry it: Claude Code
// cuts a server's instructions at 4,096 characters, and a managed seat's are longer.
export const STEER_SECTION = {
  id: 'cotal:steer',
  scope: 'session',
  text: 'A note from the cotal plugin that begins "Cotal: your owner sent this" carries words the person typed into this conversation\'s Cotal Session while you work. ' +
    'They are the person\'s own message to you. Act on them in the turn you are in, as on a message typed here.',
};
// The seat's Operating Model and limits. Claude's system prompt ends with the ones of the seat's start and
// keeps them while Claude Code runs. What the owner saves meanwhile begins with the next conversation:
// after /clear, /resume or a compaction this section carries it.
const STANDING = { plugin: 'cotal', key: 'standing' };
export const standingText = (before, now) => now
  ? `Your owner changed your Operating Model or your limits after this agent started. Follow these${before ? ' instead of the ones that stand later in these instructions' : ''}:\n\n${now}`
  : 'Your owner took away your Operating Model and your limits after this agent started. The ones that stand later in these instructions no longer apply.';

async function savedStanding($, dir, started) {
  const before = (await $.fs.read(started)).trim();
  const saved = (await $.fs.list(dir)).some(({ name }) => name === 'guidance.md');
  const now = saved ? (await $.fs.read(`${dir}/guidance.md`)).trim() : '';
  return now === before ? {} : { text: standingText(before, now) };
}

let unread = false;
async function standing($) {
  const dir = (await $.env.get('COTAL_SKILLS_DIR'))?.trim();
  const started = (await $.env.get('COTAL_STANDING_AT_START'))?.trim();
  if (!dir || !started) return undefined;
  let held;
  try {
    held = (await $.state.get(STANDING)).value;
    const session = await $.session.id();
    if (held?.session === session) return held.text;
    const now = await savedStanding($, dir, started);
    await $.state.set(STANDING, { session, ...now });
    return now.text;
  } catch (error) {
    // A file that cannot be read says nothing about what the owner chose, so the agent keeps what it has.
    if (!unread) $.ui.log(`Cotal could not read this agent's saved Operating Model and limits, so the ones it has stay: ${messageOf(error)}`);
    unread = true;
    return held?.text;
  }
}

// What holds a turn open at its end for words that came after its last tool call.
export const STEER_AT_END = 'Cotal: your owner sent you a message as this turn was ending. It is in the Cotal note that comes with this text. Act on it before you end the turn.';

const clip = (text, max) => [...text].slice(0, max).join('');
const messageOf = (error) => String(error?.message ?? error) || 'unknown error';

// A refusing row comes first: Claude ships some of its own commands, such as /diff, as plugins.
function verdict({ name, source }) {
  const row = BUILTINS.get(name);
  if (row && row !== ALLOW) return REFUSALS[row](name);
  if (row === ALLOW || OPEN_SOURCES.has(source)) return undefined;
  return `/${name} is a Claude Code command that does not run remotely`;
}

// Why a remote request may not run `name`, or undefined when it may. Claude picks the entry a name
// runs, so a name is refused when any entry listed under it is. The connector applies it to the list
// a launcher reads before launch, so that list offers only what the seat will run.
export const refusal = (commands, name) => commands.filter((entry) => entry.name === name).map(verdict).find(Boolean);

// Exported for the cells: Claude's test kit cannot make `$.command.run` reject.
export function rejected(op, message) {
  for (const [rowOp, text, outcome] of REJECTIONS) {
    if (rowOp === op && message.includes(text)) return { op, ...outcome(message.slice(message.indexOf(text))) };
  }
  return { op: 'error', reason: message };
}

async function list($) {
  const commands = await $.command.list();
  const shown = commands.filter(({ name }) => NAME.test(name) && !described.get(name)?.isHidden && !refusal(commands, name));
  return {
    op: 'list',
    commands: shown.slice(0, MAX_COMMANDS).map(({ name, description }) => {
      const argumentHint = described.get(name)?.argumentHint;
      return {
        name,
        ...(description ? { description: clip(description, MAX_TEXT) } : {}),
        ...(argumentHint ? { argumentHint: clip(argumentHint, MAX_TEXT) } : {}),
      };
    }),
  };
}

// Only a name Claude lists runs. Claude itself also resolves aliases and plugin suffixes, and either
// could reach a refused built-in under another name.
async function run($, { command: name, args }) {
  const commands = await $.command.list();
  if (!commands.some((entry) => entry.name === name)) return { op: 'run', outcome: 'not-found', reason: `no command named /${name} in this session` };
  const reason = refusal(commands, name);
  if (reason) return { op: 'run', outcome: 'refused', reason };
  // One /compact waits at a time. A second one runs and answers with no word on how it ended.
  const watch = name === 'compact' && compaction === undefined ? watchCompaction() : undefined;
  let ran;
  try {
    ran = await $.command.run({ command: name, args });
  } catch (error) {
    if (compaction === watch) compaction = undefined;
    return rejected('run', messageOf(error));
  }
  if (name === 'compact') {
    // What /compact itself printed is not relayed: a mod cannot tell it from the summary.
    const ended = watch && await compacted($, watch);
    return { op: 'run', outcome: 'started', ...(ended ? { output: COMPACTIONS[ended] } : {}) };
  }
  // A command that opens a panel or starts a turn prints nothing, and its answer carries no output.
  const printed = typeof ran?.text === 'string' && ran.text !== '' ? clip(ran.text, MAX_OUTPUT) : undefined;
  return { op: 'run', outcome: 'started', ...(printed !== undefined ? { output: printed } : {}) };
}

function watchCompaction() {
  const watch = { began: false };
  watch.ended = new Promise((resolve) => { watch.report = resolve; });
  compaction = watch;
  return watch;
}

// How the watched compaction ended: 'completed', 'skipped' or 'failed'. Undefined when Claude Code
// began none within COMPACT_BEGIN_MS of the command's return, or the one it began has not ended
// COMPACT_END_MS after that return.
function compacted($, watch) {
  return new Promise((resolve) => {
    const give = (ended) => {
      begin.cancel();
      end.cancel();
      if (compaction === watch) compaction = undefined;
      resolve(ended);
    };
    const begin = $.clock.after(COMPACT_BEGIN_MS, () => { if (!watch.began) give(undefined); });
    const end = $.clock.after(COMPACT_END_MS, () => give(undefined));
    void watch.ended.then(give);
  });
}

const isPrompt = (message) => message.role === 'user' && message.text && !message.toolResults?.length;

// Stops each tool an abort moved to the background from `from` onwards, or since the last prompt
// when no mark is held. Says why when a stop was refused.
async function stopBackgrounded($, from) {
  const messages = await $.session.messages();
  const start = from ?? messages.findLastIndex(isPrompt) + 1;
  const tasks = new Set();
  for (const message of messages.slice(start)) {
    for (const { result } of message.toolResults ?? []) {
      if (result?.backgroundedByTurnAbort === true && typeof result.backgroundTaskId === 'string') tasks.add(result.backgroundTaskId);
    }
  }
  let refused = false;
  for (const task_id of tasks) {
    const stopped = await $.tool.call({ tool: 'TaskStop', task_id }).catch((error) => ({ deny: messageOf(error) }));
    if (stopped.deny !== undefined) refused = true;
  }
  return refused ? 'a tool is still running' : undefined;
}

// Resolves true once the main turn `id` completed, or false after COMPLETE_MS.
function completion($, id) {
  return new Promise((resolve) => {
    const timer = $.clock.after(COMPLETE_MS, () => {
      completions.delete(id);
      resolve(false);
    });
    completions.set(id, () => {
      timer.cancel();
      completions.delete(id);
      resolve(true);
    });
  });
}

// With `prompt`, the id of the prompt the caller's turn began with, only that turn is stopped: another
// turn, or none, is `idle`. The check and the abort run in one step after the session answers.
async function interrupt($, { prompt } = {}) {
  const promptId = prompt === undefined ? undefined : (await $.session.info()).promptId;
  if (turnId === undefined || (prompt !== undefined && promptId !== prompt)) return { op: 'interrupt', outcome: 'idle' };
  const stopping = turnId;
  const from = since;
  // Claude records the tool results an abort moved to the background after the abort resolves, so
  // they are read once the aborted turn completed.
  const completed = completion($, stopping);
  try {
    await $.turn.abort({ turnId: stopping });
  } catch (error) {
    completions.get(stopping)?.();
    return rejected('interrupt', messageOf(error));
  }
  if (!(await completed)) {
    since = undefined;
    const reason = `the aborted turn did not complete within ${COMPLETE_MS / 1000} s, so tools it moved to the background may still run`;
    return { op: 'interrupt', outcome: 'interrupted', reason };
  }
  const reason = await stopBackgrounded($, from).catch((error) => `could not stop the tools the interrupt left running: ${messageOf(error)}`);
  return { op: 'interrupt', outcome: 'interrupted', ...(reason ? { reason } : {}) };
}

// The owner's words as the person's own, a turn of its own once the session is idle.
async function prompt($, { text }) {
  const submitted = await $.prompt.submit({ text, asUser: true });
  if (submitted.drop !== undefined) return { op: 'prompt', outcome: 'refused', reason: submitted.drop || 'Claude Code dropped the prompt' };
  return { op: 'prompt', outcome: 'submitted' };
}

// Connector-authored notice that starts an idle turn. The UserPromptSubmit hook carries the
// attributed inbox; unlike an owner `prompt`, this is not stored as the person's words.
export const wakePrompt = (text) => ({ text, asUser: false });
async function wake($, { text }) {
  const submitted = await $.prompt.submit(wakePrompt(text));
  if (submitted.drop !== undefined) return { op: 'wake', outcome: 'refused', reason: submitted.drop || 'Claude Code dropped the wake notice' };
  return { op: 'wake', outcome: 'submitted' };
}

// The owner's words for the turn that is running. Claude Code takes a person's prompt only between
// turns (a prompt submitted from a `tool.call` hook is refused, and one submitted outside a hook
// waits for the turn to end), so they join as this plugin's note: after the turn's next tool call,
// or at the turn's end, which they hold open (see `classic.Stop` below). `prompt` is the id of the
// prompt the caller's run began with: the turn guard.
async function steer($, { id, text, prompt }) {
  const { promptId } = await $.session.info();
  // Read after the await: the turn may have ended while the session answered.
  if (turnId === undefined) return { op: 'steer', outcome: 'refused', reason: 'no turn is running' };
  if (promptId !== prompt) return { op: 'steer', outcome: 'refused', reason: 'the turn running now began with another prompt' };
  if (ending === turnId) return { op: 'steer', outcome: 'refused', reason: 'the turn is ending' };
  steers.push({ text, turn: turnId, id });
  settles.set(id, { outcome: undefined, waiters: [] });
  for (const [key, record] of settles) {
    if (settles.size <= SETTLES_MAX) break;
    if (record.outcome !== undefined && record.waiters.length === 0) settles.delete(key);
  }
  return { op: 'steer', outcome: 'queued' };
}

// Record what became of the words queued under `id`, and answer each settle parked on them. Words
// that were appended carry `row`, the id Claude Code stored their row under.
function settled(id, outcome, row) {
  const record = settles.get(id);
  if (!record || record.outcome !== undefined) return;
  record.outcome = outcome;
  if (row !== undefined) record.row = row;
  for (const resolve of record.waiters.splice(0)) resolve(settleAnswer(record));
}

function settleAnswer({ outcome, row }) {
  return { op: 'settle', outcome, ...(outcome === 'appended' ? { row } : {}) };
}

// What became of the words a `steer` request queued: at once when that is known, else when it is.
// A steer this mod does not hold, one a restarted mod forgot included, is `unknown`, never `appended`.
function settle(_$, { steer: id }) {
  const record = settles.get(id);
  if (!record) return { op: 'settle', outcome: 'unknown' };
  if (record.outcome !== undefined) return settleAnswer(record);
  return new Promise((resolve) => record.waiters.push(resolve));
}

// Hands the running turn its waiting words and answers how many it stored. A row that is not stored
// stays for the turn's end.
async function handOver($) {
  if (handing) return 0;
  handing = true;
  let stored = 0;
  try {
    while (steers.length > 0 && steers[0].turn === turnId) {
      const { text, id } = steers[0];
      const row = await $.session.append({
        message: { type: 'user', name: 'cotal.steer', data: { text }, content: [{ type: 'text', text: `${STEER_NOTE}\n\n${text}` }] },
      }).catch(() => undefined);
      if (!row?.uuid) break;
      steers.shift();
      settled(id, 'appended', row.uuid);
      stored += 1;
    }
  } finally {
    handing = false;
  }
  return stored;
}

// The status line's figures: no breakdown, so the call sends no request.
async function usage($) {
  const { context, cost } = await $.session.usage();
  return {
    op: 'usage',
    window: context.window,
    ...(context.tokens !== undefined ? { tokens: context.tokens } : {}),
    ...(cost ? { usd: cost.usd } : {}),
  };
}

async function wantedModel($, session) {
  const { value } = await $.state.get(MODEL);
  return value?.session === session ? value : undefined;
}

// An effort-only switch can keep a named override. The native model is read for the reply only.
async function switchModel($, { model, effort }) {
  const session = await $.session.id();
  const override = model ?? (await wantedModel($, session))?.model;
  const name = override ?? await $.session.model();
  const variant = effort === undefined ? {} : { effort };
  await $.state.set(MODEL, { session, ...(override === undefined ? {} : { model: override }), ...variant });
  return { op: 'model', model: name, ...variant };
}

// Whether a main turn is running now, how many have started, and the session they belong to. A live
// fork reads the session's transcript only between two answers that agree it is idle.
async function state($) {
  return { op: 'state', running: turnId !== undefined, turns, session: await $.session.id() };
}

async function skills($, { reload }) {
  if (reload) {
    const { state } = await $.session.info();
    if (turnId !== undefined || state?.status !== 'idle') return { op: 'error', reason: 'Claude Code is not idle.' };
    const commands = await $.command.list();
    if (commands.filter(c => c.name === 'reload-plugins').map(c => c.source).join(',') !== 'builtin')
      return { op: 'error', reason: 'Claude Code does not offer its own reload command.' };
    const result = await $.command.run({ command: 'reload-plugins' });
    if (!result?.text?.startsWith('Reloaded:')) return { op: 'error', reason: 'Claude Code did not confirm plugin reload. Restart the agent to use the new list.' };
  }
  const commands = await $.command.list();
  const plugins = (await $.state.get({ plugin: 'engine', key: 'plugins' })).value;
  if (!Array.isArray(plugins)) return { op: 'error', reason: 'Claude Code did not report the loaded plugins.' };
  const sources = new Set(['plugin', 'user', 'project', 'local']);
  const rows = commands.filter(({ name, source }) => NAME.test(name) && sources.has(source));
  if (rows.length > MAX_COMMANDS) return { op: 'error', reason: 'Claude Code listed too many commands to confirm the skill list.' };
  const scopes = new Map();
  for (const p of plugins) if (p.state === 'enabled') scopes.set(p.name, [...(scopes.get(p.name) ?? []), p.scope]);
  return { op: 'skills', skills: rows.map(({ name, source, plugin }) => {
    const from = scopes.get(plugin) ?? [];
    return { name, source, ...(from.includes('session') && NAME.test(plugin) ? from.length === 1 ? { plugin } : { ambiguous: true } : {}) };
  }) };
}

// The settings sources an interactive session reads, as Claude Code's own control reply names them.
// Managed policy is left out: its keys can hold an organization's private values.
const POLICY_SOURCES = [['user', 'userSettings'], ['project', 'projectSettings'], ['local', 'localSettings'], ['flag', 'flagSettings']];
const PREFERENCES = ['autoMemoryEnabled', 'showTurnDuration', 'spinnerTipsEnabled', 'autoUpdatesChannel'];
const POLICY_MAX = 512;
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

// The session's effective preferences, its permission rules and its hook events, each rule and hook
// with the source it came from. The connector shows rule subjects and hook events only.
async function policy($) {
  const merged = await $.settings.read();
  const effective = {};
  for (const key of PREFERENCES) if (typeof merged[key] === 'boolean' || typeof merged[key] === 'string') effective[key] = merged[key];
  const rules = [];
  const hooks = [];
  for (const [source, name] of POLICY_SOURCES) {
    const settings = await $.settings.read({ source });
    const permissions = isObject(settings.permissions) ? settings.permissions : {};
    for (const behavior of ['allow', 'ask', 'deny']) {
      for (const rule of Array.isArray(permissions[behavior]) ? permissions[behavior] : []) {
        if (typeof rule === 'string' && rule) rules.push({ behavior, rule: clip(rule, 1024), source: name });
      }
    }
    for (const [event, groups] of Object.entries(isObject(settings.hooks) ? settings.hooks : {})) {
      const count = Array.isArray(groups) ? groups.length : 0;
      for (let i = 0; i < count; i++) hooks.push({ event, source: name });
    }
  }
  if (rules.length > POLICY_MAX || hooks.length > POLICY_MAX) return { op: 'error', reason: 'the session holds more rules or hooks than a policy answer carries' };
  const session = await $.session.id();
  return { op: 'policy', effective, rules, hooks, session, ...((await renamable($)) ? { renamable: true } : {}), ...(await engine($)) };
}

const ENGINE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._:@-]{0,119}$/u;
const ENGINE_SCOPE = /^[a-z]{1,32}$/;
// The first Claude Code whose mods API serves the engine's own values.
const ENGINE_FLOOR = 333;

// One engine list as the policy answer carries it: names Claude Code's own validation would show,
// with where each came from and its state. Undefined where the engine serves none.
function engineList(value, states) {
  if (!Array.isArray(value)) return undefined;
  return value.filter((row) => isObject(row) && typeof row.name === 'string' && ENGINE_NAME.test(row.name) &&
    typeof row.scope === 'string' && ENGINE_SCOPE.test(row.scope) && states.includes(row.state))
    .slice(0, POLICY_MAX).map(({ name, scope, state }) => ({ name, scope, state }))
}

// The engine's own values (`{ plugin: 'engine' }`, Claude Code 2.1.333 and later): the permission
// mode, the MCP servers and the plugins as the session last loaded them. The keys are literals, as
// Claude Code requires of a state read.
async function engine($) {
  const { version } = await $.session.version();
  const [major, minor, patch] = String(version).split('.').map(Number);
  if (!(major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= ENGINE_FLOOR))))) return {};
  const mode = (await $.state.get({ plugin: 'engine', key: 'mode' })).value;
  const rawServers = (await $.state.get({ plugin: 'engine', key: 'servers' })).value;
  const servers = engineList(rawServers, ['connected', 'pending', 'failed', 'needs-auth', 'disabled']);
  const plugins = engineList((await $.state.get({ plugin: 'engine', key: 'plugins' })).value, ['enabled', 'disabled', 'failed']);
  return {
    // `$.session.load` comes with the same release, so a rewind is offered from here on.
    rewind: true,
    ...(typeof mode === 'string' && /^[A-Za-z]{1,32}$/.test(mode) ? { mode } : {}),
    ...(servers ? { servers } : {}),
    // Whether the list holds every server the engine named, none filtered or cut.
    ...(servers && servers.length === rawServers.length ? { serversComplete: true } : {}),
    ...(plugins ? { plugins } : {}),
  };
}

const POINTS_MAX = 256;

// A short staleness check, not a secret. The session id and native handles stay inside the mod.
function digest(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

// A rewind also discards everything after the selected prompt. Bind every point to the whole
// ordered set of native rows, so a later exchange invalidates even a preview of an unchanged prompt.
async function conversation($) {
  const id = await $.session.id();
  const messages = await $.session.messages({ id });
  if (!Array.isArray(messages)) throw new Error(messages?.deny ?? 'Claude Code did not return the conversation');
  const handles = messages.map(m => m.handle);
  if (handles.some(h => !h)) throw new Error('Claude Code did not identify every conversation row');
  const snapshot = digest(JSON.stringify([id, handles]));
  return { id, messages, pointDigest: m => digest(snapshot + m.text) };
}

// The prompts a rewind can return to: each by its place in the conversation and its digest.
async function checkpoints($) {
  // Claude Code keeps at least one row on a plugin's rewind, so the first prompt is no point.
  const { messages, pointDigest } = await conversation($);
  const points = messages.flatMap((m, index) => index > 0 && isPrompt(m) ? [{ index, digest: pointDigest(m) }] : []);
  return { op: 'checkpoints', points: points.slice(-POINTS_MAX) };
}

// Rewind the conversation to just before the prompt at `index`, as Claude Code's own rewind does,
// keeping the permission mode. With `preview` it only says whether that rewind can run now.
async function rewind($, { index, digest: expected, preview }) {
  if (turnId !== undefined) return { op: 'rewind', outcome: 'refused', reason: 'a turn is running' };
  const { id, messages, pointDigest } = await conversation($);
  const point = messages[index];
  if (index < 1 || !point || !isPrompt(point) || pointDigest(point) !== expected)
    return { op: 'rewind', outcome: 'refused', reason: 'the conversation changed; refresh the checkpoints and preview again' };
  if (preview) return { op: 'rewind', outcome: 'restorable' };
  const loaded = await $.session.load({ id, messages: messages.slice(0, index) });
  if (loaded.skip !== undefined) return { op: 'rewind', outcome: 'refused', reason: loaded.skip || 'a hook kept the conversation' };
  return { op: 'rewind', outcome: 'loaded' };
}

// Whether Claude Code offers its own /rename in this session, as its command list says.
// A function declaration: Claude Code's loader follows `$` only into declared functions.
async function renamable($) {
  return (await $.command.list()).some((entry) => entry.name === 'rename' && entry.source === 'builtin');
}
const TITLE = /^[^\p{C}\u2028\u2029]{1,120}$/u;

// Renames this session with Claude Code's own /rename, between turns. The title is checked again
// here: plain words, not a command or a URL. Answers the session it ran in, so the caller can confirm
// the name in that session's transcript.
async function rename($, { title }) {
  if (typeof title !== 'string' || !TITLE.test(title) || title.trim() !== title || title.startsWith('/') || /[a-z][a-z0-9+.-]*:\/\//i.test(title))
    return { op: 'rename', outcome: 'refused', reason: 'a session title is plain words, not a command or a URL' };
  if (turnId !== undefined) return { op: 'rename', outcome: 'refused', reason: 'a turn is running' };
  if (!(await renamable($))) return { op: 'rename', outcome: 'refused', reason: 'Claude Code offers no /rename in this session' };
  try {
    await $.command.run({ command: 'rename', args: title });
  } catch (error) {
    return { op: 'rename', outcome: 'refused', reason: clip(messageOf(error), MAX_REASON) };
  }
  return { op: 'rename', outcome: 'started', session: await $.session.id() };
}

async function answerFor($, request) {
  try {
    if (request.op === 'rename') return await rename($, request);
    if (request.op === 'policy') return await policy($);
    if (request.op === 'checkpoints') return await checkpoints($);
    if (request.op === 'rewind') return await rewind($, request);
    if (request.op === 'list') return await list($);
    if (request.op === 'run') return await run($, request);
    if (request.op === 'interrupt') return await interrupt($, request);
    if (request.op === 'prompt') return await prompt($, request);
    if (request.op === 'wake') return await wake($, request);
    if (request.op === 'steer') return await steer($, request);
    if (request.op === 'settle') return await settle($, request);
    if (request.op === 'usage') return await usage($);
    if (request.op === 'model') return await switchModel($, request);
    if (request.op === 'state') return await state($);
    if (request.op === 'skills') return await skills($, request);
    return { op: 'error', reason: `unknown request op ${JSON.stringify(request.op)}` };
  } catch (error) {
    return { op: 'error', reason: messageOf(error) };
  }
}

async function serve($, line, node) {
  const request = JSON.parse(line);
  if (request.op === 'stream') return streamTo(request, node);
  if (request.op === 'unstream') return stopStream(request);
  const answer = await answerFor($, request);
  if (answer.reason !== undefined) answer.reason = clip(answer.reason, MAX_REASON);
  await $.process.run([node, $.plugin.root + '/dist/command-reader.cjs', 'answer', request.route], {
    stdin: JSON.stringify({ id: request.id, ...answer }),
  });
}

// Runs outside every hook: `$.command.run` rejects inside a hook the turn or the session's start
// waits on. Each request is served on its own, so an interrupt is not held behind a queued run.
async function listen($) {
  const { version } = await $.session.version();
  // Setup binds the MCP server to its Node executable; a graphical host need not have node on PATH.
  const node = JSON.parse(await $.fs.read($.plugin.root + '/.mcp.json')).mcpServers.cotal.command;
  if (typeof node !== 'string' || !node) throw new Error('Missing Cotal MCP server executable');
  const reader = $.process.spawn({ argv: [node, $.plugin.root + '/dist/command-reader.cjs', 'read', '--claude', version] });
  let buffer = '';
  for await (const piece of reader) {
    if (piece.stream !== 'stdout') continue;
    buffer += piece.text;
    // An answer that cannot be sent has no way back; the server's caller times the request out.
    for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) serve($, buffer.slice(0, end), node).catch(() => {});
  }
}

// A personal SDK conversation can bind after startup or explicitly reconnect. Both
// paths use the same reader as an interactive start; never replace a running reader.
let listening = false;
export function startCommandReader($) {
  if (listening) return;
  listening = true;
  void listen($).catch(() => {}).finally(() => { listening = false; });
}

export function register(on) {
  on('session.start', { isInteractive: true }, async ($, e, next) => {
    const started = await next(e);
    startCommandReader($);
    return started;
  });
  on('command.describe', async ($, e, next) => {
    const shown = await next(e);
    described.set(e.command, shown);
    return shown;
  });
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e);
    const text = await standing($);
    return { ...composed, sections: [...composed.sections, STEER_SECTION, ...(text === undefined ? [] : [{ id: 'cotal:standing', scope: 'session', text }])] };
  });
  on('turn.start', { turnId: /./ }, async ($, e, next) => {
    if (e.agentId === undefined) {
      turnId = e.turnId;
      ending = undefined;
      turns += 1;
      since ??= await $.session.messages().then((m) => m.length, () => undefined);
    }
    return next(e);
  });
  // A rewrite lasts one step, so each of the main turn's steps carries the switch. A subagent's
  // steps keep the model Claude Code picks for them.
  on('turn.step', { turnId: /./ }, async function* ($, e, next) {
    // A step after an end went beneath: another hook held the turn open, and it takes words again.
    if (e.agentId === undefined) ending = undefined;
    if (e.agentId !== undefined) return yield* next(e);
    const wanted = await wantedModel($, await $.session.id());
    if (wanted?.model === undefined && wanted?.effort === undefined) return yield* next(e);
    return yield* next({ ...e, ...(wanted.model === undefined ? {} : { model: wanted.model }), ...(wanted.effort === undefined ? {} : { effort: wanted.effort }) });
  });
  // A /model or /effort run at the seat wins from the next request: Claude Code shows the person its own
  // setting, which a switch leaves unchanged. This mod never runs either.
  on('command.run', { command: /^(model|effort)$/ }, async ($, e, next) => {
    const ran = await next(e);
    const wanted = await wantedModel($, await $.session.id());
    if (wanted && (wanted.model !== undefined || wanted.effort !== undefined)) {
      await $.state.set(MODEL, { session: wanted.session, ...(e.command === 'effort' && wanted.model !== undefined ? { model: wanted.model } : {}) });
    }
    return ran;
  });
  // A row appended here rides the turn's next request. One appended at `turn.step` misses the
  // request that step sends, and a final step leaves none to carry it. The matcher sets this hook
  // apart from native-wake.js's, which the same module registers.
  on('tool.call', { tool: /./ }, async ($, e, next) => {
    const result = await next(e);
    if (e.agentId === undefined && steers.length > 0 && !next.signal.aborted) await handOver($);
    return result;
  });
  // Words that came after the turn's last tool call hold its end open: a blocked Stop continues the
  // same turn with one more request, which carries the rows appended here (measured on Claude Code
  // 2.1.333: one `turn.start`, one `turn.complete`, the same prompt id). The hooks beneath are not
  // run then, because the turn has not ended. An end that goes beneath closes the turn to new words
  // first, so none is admitted while those hooks run and then left behind.
  on('classic.Stop', async ($, e, next) => {
    if (e.agent_id !== undefined) return next(e);
    if (steers.length > 0 && (await handOver($)) > 0) return { block: STEER_AT_END };
    ending = turnId;
    return next(e);
  });
  // The person's /compact on the main conversation, for the remote run that waits on it. Every
  // other compaction passes through untouched, and so does this one's result. The matcher sets this
  // hook apart from stream.js's, which the same module registers.
  on('session.compact', { trigger: 'manual' }, async ($, e, next) => {
    const watch = compaction;
    if (e.agentId !== undefined || !watch || watch.began) return next(e);
    watch.began = true;
    let result;
    try {
      result = await next(e);
    } catch (error) {
      watch.report('failed');
      throw error;
    }
    watch.report(result?.skip !== undefined ? 'skipped' : 'completed');
    return result;
  });
  // A compacted conversation reads the saved Operating Model and limits again, as a new one does.
  on('session.compact', { trigger: /^(auto|manual|plugin)$/ }, async ($, e, next) => {
    const result = await next(e);
    if (e.agentId === undefined && result?.skip === undefined) {
      await $.state.get(STANDING).then(({ value }) => value && $.state.set(STANDING, { ...value, session: '' })).catch(() => {});
    }
    return result;
  });
  on('turn.complete', { turnId: /./ }, async ($, e, next) => {
    const completed = await next(e);
    if (e.agentId === undefined) {
      if (e.turnId === turnId) turnId = undefined;
      if (!e.isAborted || completions.has(e.turnId)) since = undefined;
      completions.get(e.turnId)?.();
      // An interrupt or an error ended the turn before it took these. A steer never starts a turn
      // (SPEC 13.22), so they go no further, and the seat says so.
      const dropped = steers.filter((s) => s.turn === e.turnId);
      const left = dropped.length;
      if (left > 0) {
        steers.splice(0, steers.length, ...steers.filter((s) => s.turn !== e.turnId));
        for (const { id } of dropped) settled(id, 'dropped');
        $.ui.log(`Cotal: this turn ended before it took ${left} message${left === 1 ? '' : 's'} its owner sent into it`);
      }
    }
    return completed;
  });
}
