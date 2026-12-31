// Keeps a conversation held under an app that stops idle Claude Code sessions (src/sdk-hold.ts).
// While this conversation's own cotal_connect left it connected or waiting for the person's
// approval, a silent hold runs as a background command.
//
// A background command that ends by itself or at Claude Code's limit starts a model turn with a
// task notice; one this module stops with TaskStop does not. So every hold ends here, by TaskStop:
// a renewal starts the next hold and then stops the one it replaces, and a disconnect, the
// session's end, or a check that finds the conversation holds nothing stops the running one.
//
// The state names this session, the attempt (one per hold from a connect to its release), the host
// process and the running hold's task id. Every change to it runs alone, and a result applies only
// to the attempt it began in. A task is stopped or renewed only for the attempt this copy started or
// took over on a positive same-host answer, which this copy keeps in memory and never in the state. The state survives a
// hot reload of this code; the timers do not, so a reload's session start takes the hold over again
// through native-wake.js, which holds the plugin's one unmatched `session.start` hook, but only in
// the host process that recorded it.

// Claude Code's longest background limit, how long before it the next hold starts, how soon a
// refused or failed start is tried again (every minute while the running hold lasts and for the
// first retry, less often otherwise), and how often the module asks
// whether a live server still needs it.
const LIMIT_MS = 2 * 60 * 60 * 1000;
const OVERLAP_MS = 10 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const RETRY_LATER_MS = 10 * 60 * 1000;
const CHECK_MS = 5 * 60 * 1000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const CONNECTED = /^Connected as /;
const PENDING = /^Permission approval required\./;
const DISCONNECTED = /^Disconnected /;
const HOLD = { plugin: 'cotal', key: 'hold' };

let renewal;
let check;
// How long the hold this copy last started has left before Claude Code's limit ends it, as of the
// next renewal, counted down by each retry's wait; zero or less once that hold has ended.
let left = 0;
// Whether this attempt has been retried since its last start: its first retry is a minute later.
let retried = false;
// The attempt whose start is outstanding, between its Bash call and its result applying. Nothing
// arms another renewal or starts another hold for it meanwhile.
let starting;
// Each accepted connect or disconnect result moves the generation, and a check that began
// before it is not acted on.
let generation = 0;
let queue = Promise.resolve();
// The attempt this copy of the module started, or took over on a positive same-host answer. Kept
// here and never in the state, so a stored task id with no such fact is never stopped or renewed.
let owned;

/** Run `fn` after every earlier state change has finished, and alone. */
function serial(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

const quote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
const textOf = (result) => {
  if (typeof result?.text === 'string' && result.text) return result.text;
  const content = result?.result?.content;
  return Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';
};

/** This session's hold state; one recorded for another session is not this one's. */
async function read($) {
  const session = await $.session.id();
  const value = (await $.state.get(HOLD)).value;
  return value?.session === session ? value : { held: false, session };
}
/** Whether this copy may act on the held attempt `state` records. */
const owns = (state) => state.held && owned !== undefined && owned.session === state.session && owned.attempt === state.attempt;
function write($, value) { return $.state.set(HOLD, value); }
const sameHost = (a, b) => !!a && !!b && a.pid === b.pid && a.start === b.start;

async function hostStopsIdle($) {
  if (await $.env.get('COTAL_NAME') || await $.env.get('COTAL_LINK') || await $.env.get('COTAL_AGENT_FILE')) return false;
  if (await $.env.get('CLAUDE_AGENT_SDK_VERSION')) return true;
  const entrypoint = (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) ?? '';
  return entrypoint !== '' && entrypoint !== 'cli';
}

async function monitor($) {
  const record = JSON.parse(await $.fs.read($.plugin.root + '/dist/cli.json'));
  const node = record?.node ?? record?.argv?.[0];
  if (typeof node !== 'string' || !node) throw new Error('missing Cotal CLI record');
  return { node, script: $.plugin.root + '/dist/monitor.cjs' };
}

/** The host process this module runs under, or undefined when it cannot be told. */
async function hostIdentity($) {
  const { node, script } = await monitor($);
  const r = await $.process.run([node, script, '--native', '--hold-host'], { timeoutMs: 10000 }).catch(() => undefined);
  if (r?.exitCode !== 0) return undefined;
  try {
    const host = JSON.parse(r.stdout);
    return Number.isInteger(host?.pid) && typeof host?.start === 'string' && host.start ? { pid: host.pid, start: host.start } : undefined;
  } catch { return undefined; }
}

// A stop that is refused or throws leaves that hold running to its limit, which costs one turn.
async function stop($, task) {
  if (task) await $.tool.call({ tool: 'TaskStop', task_id: task }).catch(() => {});
}

function disarm() {
  starting = undefined;
  left = 0;
  retried = false;
  renewal?.cancel();
  check?.cancel();
  renewal = check = undefined;
}

// The handle is cleared as its timer fires, so nothing reads an armed renewal that is not. A start
// that throws, rather than being refused, is tried again by the same rule as a refused one.
function schedule($, attempt, ms) {
  renewal?.cancel();
  const timer = $.clock.after(ms, () => {
    if (renewal === timer) renewal = undefined;
    void start($, attempt).catch(() => retry($, attempt));
  });
  renewal = timer;
}

/** The wait before `attempt`'s next try: a minute while the hold this copy last started still runs,
 *  and for the first retry since a start; ten minutes otherwise. */
function nextWait() {
  const wait = left > 0 || !retried ? RETRY_MS : RETRY_LATER_MS;
  retried = true;
  left -= wait;
  return wait;
}

/** Whether a renewal is armed or a start is outstanding for `attempt`. */
const pending = (attempt) => renewal !== undefined || starting === attempt;

/** Try `attempt`'s start again after a start that threw, unless something armed one since. */
function retry($, attempt) {
  return serial(async () => {
    const now = await read($);
    if (!owns(now) || now.attempt !== attempt || pending(attempt)) return;
    schedule($, attempt, nextWait());
  });
}

function watch($) {
  check?.cancel();
  check = $.clock.after(CHECK_MS, () => {
    void stillNeeded($).catch(() => {}).finally(async () => { if (owns(await read($))) watch($); });
  });
}

/** End the hold of the attempt that is current: clear it, and stop its task only if this copy owns
 *  that attempt. */
async function releaseNow($) {
  disarm();
  const state = await read($);
  const mine = owns(state);
  owned = undefined;
  const { task, ...rest } = state;
  await write($, { ...rest, held: false });
  if (mine) await stop($, task);
}

// The session's end releases it too; native-wake.js holds the plugin's one `session.end` hook.
export function release($) {
  return serial(() => releaseNow($));
}

// One hold start for `attempt`. The Bash call runs outside the serial section; its result applies
// only if the same attempt is still held then, and a task it cannot apply is stopped at once.
async function start($, attempt) {
  const before = await read($);
  if (!owns(before) || before.attempt !== attempt || !ID.test(before.session) || starting === attempt) return;
  starting = attempt;
  try { await call($, before, attempt); }
  finally { if (starting === attempt) starting = undefined; }
}

async function call($, before, attempt) {
  const { node, script } = await monitor($);
  const result = await $.tool.call({
    tool: 'Bash',
    command: `${quote(node)} ${quote(script)} --hold ${before.session}`,
    timeout: LIMIT_MS,
    run_in_background: true,
    description: 'Cotal connection hold',
  }).catch(() => undefined);
  const task = result?.result?.backgroundTaskId;
  let adopted = false;
  try {
    await serial(async () => {
      const now = await read($);
      if (!owns(now) || now.attempt !== attempt || now.session !== before.session) return stop($, task);
      if (typeof task !== 'string' || !task) return schedule($, attempt, nextWait());
      left = OVERLAP_MS;
      retried = false;
      await write($, { ...now, task });
      adopted = true;
      schedule($, attempt, LIMIT_MS - OVERLAP_MS);
      await stop($, now.task);
    });
  } catch (error) {
    // A task that was never recorded has no owner but this call.
    if (!adopted) await stop($, task);
    throw error;
  }
}

// What the hold check answers: 'needed', 'not-needed', or undefined when it could not answer. Only
// a word with its exit code counts.
async function ask($, session) {
  const { node, script } = await monitor($);
  const answer = await $.process.run([node, script, '--hold-needed', session], { timeoutMs: 10000 }).catch(() => undefined);
  const word = answer?.stdout?.trim();
  if (answer?.exitCode === 0 && word === 'needed') return 'needed';
  if (answer?.exitCode === 1 && word === 'not-needed') return 'not-needed';
  return undefined;
}

// A request the person decided, or a server that ended, leaves no tool result here, so the
// module asks the hold check whether a live server still marks this conversation. Only a positive
// `not-needed` reply, applied to the same attempt with no accepted result since it began, stops it.
// A needed answer with no renewal armed (a reload whose first check gave no answer) renews now.
async function stillNeeded($) {
  const state = await read($);
  if (!owns(state)) return;
  const { session, attempt } = state;
  const asked = generation;
  const answer = await ask($, session);
  if (!answer) return;
  const renew = await serial(async () => {
    const now = await read($);
    if (asked !== generation || !owns(now) || now.attempt !== attempt || now.session !== session) return false;
    if (answer === 'not-needed') { await releaseNow($); return false; }
    return !pending(attempt);
  });
  if (renew) await start($, attempt);
}

// A start that finds this session held with no timers of this copy: a reload of this code, or a new
// process that resumes the session if the host brings the state back. Taking it over is the first
// step in the state queue, host probe included, so no end, connect or check acts on that state
// before it is settled. Only the host process that recorded the hold may take it over; another, one
// that cannot be told (Windows gives no process start, so there a reload counts as another process),
// or a probe that fails clears the state and stops nothing, since the task is not its own. In the
// same process the check decides: needed renews now (the running hold was started at most one limit
// ago), not-needed releases, and no answer leaves it for the next check.
export function resume($) {
  let adopted;
  const adoption = serial(async () => {
    const state = await read($);
    if (!state.held || renewal) return;
    const host = await hostIdentity($).catch(() => undefined);
    const now = await read($);
    if (!now.held || now.attempt !== state.attempt || renewal) return;
    if (!sameHost(now.host, host)) {
      const { task, ...rest } = now;
      await write($, { ...rest, held: false });
      return;
    }
    owned = { session: now.session, attempt: now.attempt };
    // The taken-over hold was started at most one limit ago; how long it has left is not known, so
    // a refused renewal is tried every minute until the overlap would have run out.
    left = OVERLAP_MS;
    adopted = now;
  });
  return adoption.then(async () => {
    if (!adopted) return;
    const asked = generation;
    const answer = await ask($, adopted.session);
    // The renewal itself runs after the queue: a start applies its result in the queue.
    const renew = await serial(async () => {
      const now = await read($);
      if (asked !== generation || pending(adopted.attempt) || !owns(now) || now.attempt !== adopted.attempt) return false;
      if (answer === 'not-needed') { await releaseNow($); return false; }
      watch($);
      return answer === 'needed';
    });
    if (renew) await start($, adopted.attempt);
  });
}

async function accepted($, text) {
  generation++;
  if (DISCONNECTED.test(text)) return releaseNow($);
  const state = await read($);
  watch($);
  if (owns(state)) {
    if (!pending(state.attempt)) schedule($, state.attempt, RETRY_MS);
    return;
  }
  // Held state this copy does not own is left as it is, task included, and never acted on: the new
  // attempt replaces it.
  const attempt = (Number.isInteger(state.attempt) ? state.attempt : 0) + 1;
  owned = { session: state.session, attempt };
  await write($, { held: true, session: state.session, attempt, host: await hostIdentity($).catch(() => undefined) });
  void start($, attempt).catch(() => retry($, attempt));
}

export function register(on) {
  on('tool.call', { tool: /^mcp__(cotal|plugin_cotal_cotal)__cotal_(connect|disconnect)$/ }, async ($, e, next) => {
    const result = await next(e);
    if (e.agentId !== undefined || next.signal.aborted || result?.deny !== undefined) return result;
    const text = textOf(result);
    if (DISCONNECTED.test(text) || ((CONNECTED.test(text) || PENDING.test(text)) && await hostStopsIdle($)))
      await serial(() => accepted($, text));
    return result;
  });
}
