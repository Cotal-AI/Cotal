/**
 * What an agent's presence says its `agent` endpoint serves (SPEC §6, §13.22), derived from its
 * dispatcher, with no broker.
 *
 * Covered: no dispatcher serves nothing; a pi-like dispatcher (commands, interrupt, turn, images,
 * usage, a model switch) serves all five; one without images, without turn or without a model switch
 * serves only what it has. A dispatcher whose `unsupported()` names a cause serves none of the five: `turn` is then refused `unimplemented`
 * with that cause, as `command` and `interrupt` are, and `usage` answers `{ supported: false }` without
 * asking the harness. `openAgentEndpoint` shows the derived value when it serves, calls the dispatcher's
 * `watch` once, shows the value again each time the dispatcher says it changed, and shows nothing
 * after it closed. A lane the connector closes, even from a `watch` hook as the endpoint opens,
 * shows `turn`, `images` and `interrupt` false.
 *
 * Run: pnpm smoke:agent-endpoint-served
 */
import { AGENT_CONTRACTS, EpEnvelopeError, type PresenceAgentEndpoint } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { createCommandLane, servedCommands, type CommandDispatcher } from "../src/agent-commands.js";
import { openAgentEndpoint } from "../src/agent-endpoint.js";

const { check, finish } = createSuite();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
let usageReads = 0;
const served = (interrupt: boolean, turn: boolean, images: boolean, usage: boolean, setModel = false): PresenceAgentEndpoint => ({ interrupt, turn, images, usage, setModel });

function dispatcher(o: { interrupt?: boolean; turn?: boolean; images?: boolean; usage?: boolean; setModel?: boolean; cause?: () => string | undefined } = {}): CommandDispatcher & { watched: (() => void)[] } {
  const watched: (() => void)[] = [];
  return {
    watched,
    targets: new Set(["command"]),
    list: async () => [],
    dispatch: async () => {},
    ...(o.cause ? { unsupported: o.cause } : {}),
    ...(o.interrupt ? { interrupt: async () => "idle" as const } : {}),
    ...(o.turn ? { turn: async () => {} } : {}),
    ...(o.images ? { images: true } : {}),
    ...(o.usage ? { usage: async () => (usageReads++, {}) } : {}),
    ...(o.setModel ? { setModel: async (model: string | undefined) => ({ model: model ?? "m" }) } : {}),
    watch: (changed) => void watched.push(changed),
  };
}

const PI_LIKE = { interrupt: true, turn: true, images: true, usage: true, setModel: true };

// Must run before creating a command lane: the first read compiles each contract for the whole process.
{
  const commands = Object.keys(AGENT_CONTRACTS).sort();
  let turns = 0, longest = 0, elapsed = 0, registrations = 0, complete = false;
  const ep = {
    maxPayload: 1 << 20, runtimeId: "rt-cold-start", on() {}, off() {}, nextPromptsSeq: () => 0,
    setPromptsPresence: async () => {}, setAgentEndpointPresence: async () => {},
    setOptionsPresence: async () => {}, setNativeControlsPresence: async () => {}, setSentPresence: async () => {},
    servePrincipal({ handlers }: { handlers: { command: string; contract: unknown }[] }) {
      const now = performance.now();
      elapsed = now - start;
      longest = Math.max(longest, now - last);
      clearImmediate(next);
      registrations++;
      complete = same(handlers.map(h => h.command).sort(), commands) && handlers.every(h => h.contract === AGENT_CONTRACTS[h.command]);
      return { ready: Promise.resolve(), failed: new Promise<Error>(() => {}), stop: async () => {} };
    },
  };
  const beat = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    turns++;
    next = setImmediate(beat);
  };
  const start = performance.now();
  let last = start, next = setImmediate(beat);
  const endpoint = await openAgentEndpoint(ep as never, { warn: () => {} }).finally(() => clearImmediate(next));
  await endpoint.close();
  console.log(`cold endpoint: turns ${turns}, longest us ${Math.round(longest * 1000)}, total us ${Math.round(elapsed * 1000)}, commands ${commands.length}`);
  // The longest slice stayed below 49% of setup in 12 runs. Allow 26 more percentage points for host variation.
  check("unrelated callbacks progress throughout cold endpoint setup", turns >= 2 && longest < elapsed * 0.75);
  check("the first serve registers every compiled command together", registrations === 1 && complete && commands.length > 0);
}

console.log("\nthe derivation");
check("no dispatcher serves nothing", same(servedCommands(undefined), served(false, false, false, false)));
check("a pi-like dispatcher serves interrupt, turn, images, usage and set-model", same(servedCommands(dispatcher(PI_LIKE)), served(true, true, true, true, true)));
check("a dispatcher that takes turns without images serves turn and no images", same(servedCommands(dispatcher({ ...PI_LIKE, images: false })), served(true, true, false, true, true)));
check("a dispatcher with no model switch does not serve set-model", same(servedCommands(dispatcher({ ...PI_LIKE, setModel: false })), served(true, true, true, true, false)));
check("images without turn are not served", same(servedCommands(dispatcher({ images: true, interrupt: true })), served(true, false, false, false)));
check("a dispatcher with only commands serves none of the five", same(servedCommands(dispatcher()), served(false, false, false, false)));

let cause: string | undefined = "the command mod is not running";
const flipping = dispatcher({ ...PI_LIKE, cause: () => cause });
check("while unsupported() names a cause: none of the five", same(servedCommands(flipping), served(false, false, false, false)));
cause = undefined;
check("once it names none: all five", same(servedCommands(flipping), served(true, true, true, true, true)));

console.log("\nthe endpoint refuses what presence does not show");
{
  cause = "the command mod is not running";
  const lane = createCommandLane(flipping, () => {});
  const turn = lane.handlers.find((h) => h.command === "turn")!;
  const ctx = { request: { args: { text: "hello" } }, principal: { owner: "u_a", actor: "coder" }, caller: { owner: "u_a", actor: "web" } } as never;
  let refusal: unknown;
  try { await turn.handler(ctx); } catch (e) { refusal = e; }
  check("turn is unimplemented, not-executed, naming the cause, while unsupported() names one",
    refusal instanceof EpEnvelopeError && refusal.code === "unimplemented" && refusal.outcome === "not-executed" && refusal.message.includes(cause), (refusal as Error)?.message);
  cause = undefined;
  const accepted = await turn.handler(ctx) as { id?: string };
  check("...and queued once it names none", typeof accepted?.id === "string" && lane.queued === 1);
  const usage = lane.handlers.find((h) => h.command === "usage")!;
  cause = "the command mod is not running";
  const off = await usage.handler(ctx);
  check("usage answers { supported: false }, and the harness is not asked, while unsupported() names a cause", same(off, { supported: false }) && usageReads === 0, { off, usageReads });
  cause = undefined;
  const on = await usage.handler(ctx);
  check("...and reads the harness once it names none", same(on, { supported: true }) && usageReads === 1, { on, usageReads });
  lane.close();
}

console.log("\na change that arrives before the endpoint is ready");
{
  let ready!: () => void, answer!: () => void, changing: (() => boolean) | undefined;
  type Served = { command: string; handler: (ctx: never) => Promise<unknown> }[];
  let handlers: Served = [];
  const fakeEp = {
    maxPayload: 1 << 20, runtimeId: "rt-early", on() {}, off() {}, nextPromptsSeq: () => 0, setCardModel: async () => {},
    setPromptsPresence: async () => {}, setAgentEndpointPresence: async () => {},
    setOptionsPresence: async () => {}, setNativeControlsPresence: async () => {}, setSentPresence: async () => {},
    servePrincipal: (o: { handlers: Served }) => {
      handlers = o.handlers;
      return { ready: new Promise<void>((resolve) => { ready = resolve; }), failed: new Promise<Error>(() => {}), stop: async () => {} };
    },
  };
  const held = new Promise<void>((resolve) => { answer = resolve; });
  const d = { ...dispatcher(PI_LIKE), setModel: async (model: string | undefined) => { await held; return { model: model ?? "m" }; } };
  const opening = openAgentEndpoint(fakeEp as never, { warn: () => {}, dispatcher: d, watchChanges: (c) => { changing = c; } });
  for (let i = 0; i < 1_000 && handlers.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  const before = changing?.();
  const ctx = { request: { args: { model: "early" } }, principal: { owner: "u_a", actor: "coder" }, caller: { owner: "u_a", actor: "web" } } as never;
  const switching = handlers.find((h) => h.command === "set-model")!.handler(ctx);
  const during = changing?.();
  answer();
  await switching;
  const after = changing?.();
  ready();
  await (await opening).close();
  check("the check handed to the agent says the change is with the harness, before the endpoint is ready", before === false && during === true && after === false, { before, during, after });
}

console.log("\nopenAgentEndpoint shows it and follows the dispatcher");
{
  const shown: PresenceAgentEndpoint[] = [];
  const fakeEp = {
    maxPayload: 1 << 20,
    on() {}, off() {},
    nextPromptsSeq: () => 0,
    setPromptsPresence: async () => {},
    setSentPresence: async () => {},
    setOptionsPresence: async () => {},
    setNativeControlsPresence: async () => {},
    nextSentSeqStart: () => 0,
    noteSentSeq: () => {},
    setAgentEndpointPresence: async (v: PresenceAgentEndpoint) => void shown.push(v),
    runtimeId: "rt-served-1",
    servePrincipal: () => ({ ready: Promise.resolve(), failed: new Promise<Error>(() => {}), stop: async () => {} }),
  };
  cause = "the command mod is not running";
  const d = dispatcher({ ...PI_LIKE, cause: () => cause });
  const endpoint = await openAgentEndpoint(fakeEp as never, { warn: () => {}, dispatcher: d });
  // Unauthenticated, so the seat keeps no read-back copy and shows sent false; it has no steer
  // dispatcher, so steer is false too.
  const shownAs = (p: PresenceAgentEndpoint) => ({ ...p, sent: false, steer: false, options: false, setOption: false, nativeControls: false, nativeActions: false });
  check("it shows the derived value when it serves, and calls watch once", same(shown, [shownAs(served(false, false, false, false))]) && d.watched.length === 1, { shown, watched: d.watched.length });
  cause = undefined;
  d.watched[0]!();
  check("a change the dispatcher reports shows the new value", same(shown.at(-1), shownAs(served(true, true, true, true, true))) && shown.length === 2, shown);
  await endpoint.close();
  cause = "gone";
  d.watched[0]!();
  check("after close, a reported change shows nothing", shown.length === 2, shown);

  const plain: PresenceAgentEndpoint[] = [];
  const plainEnd = await openAgentEndpoint({ ...fakeEp, setAgentEndpointPresence: async (v: PresenceAgentEndpoint) => void plain.push(v) } as never, { warn: () => {} });
  check("with no dispatcher it shows all five false, and sent and steer false", same(plain, [shownAs(served(false, false, false, false))]), plain);
  await plainEnd.close();
  const authed: PresenceAgentEndpoint[] = [];
  const authedEnd = await openAgentEndpoint({ ...fakeEp, setAgentEndpointPresence: async (v: PresenceAgentEndpoint) => void authed.push(v) } as never, { warn: () => {}, authed: true });
  check("an authenticated seat shows sent true, and steer false with no steer dispatcher", same(authed, [{ ...served(false, false, false, false), sent: true, steer: false, options: false, setOption: false, nativeControls: false, nativeActions: false }]), authed);
  await authedEnd.close();
}

console.log("\nopenAgentEndpoint stops offering what a closed lane refuses");
{
  const shownAs = (p: PresenceAgentEndpoint) => ({ ...p, sent: false, steer: false, options: false, setOption: false, nativeControls: false, nativeActions: false });
  const fakeEp = (shown: PresenceAgentEndpoint[], runtimeId: string) => ({
    maxPayload: 1 << 20, on() {}, off() {}, nextPromptsSeq: () => 0, nextSentSeqStart: () => 0, noteSentSeq: () => {},
    setPromptsPresence: async () => {}, setSentPresence: async () => {}, setOptionsPresence: async () => {}, setNativeControlsPresence: async () => {},
    setAgentEndpointPresence: async (v: PresenceAgentEndpoint) => void shown.push(v), runtimeId,
    servePrincipal: () => ({ ready: Promise.resolve(), failed: new Promise<Error>(() => {}), stop: async () => {} }),
  });
  // The connector closes the lane while the agent stays connected.
  let close!: (reason: string) => void;
  const shown: PresenceAgentEndpoint[] = [];
  const endpoint = await openAgentEndpoint(fakeEp(shown, "rt-served-closer") as never, { warn: () => {}, dispatcher: { ...dispatcher(PI_LIKE), closer: (c) => { close = c; } } });
  check("control: before the close, presence shows turn, images and interrupt true", same(shown, [shownAs(served(true, true, true, true, true))]), shown);
  close("the harness will run nothing more");
  check("the close republishes presence with turn, images and interrupt false, usage and set-model kept",
    shown.length === 2 && same(shown.at(-1), shownAs(served(false, false, false, true, true))), shown);
  await endpoint.close();
  // A close before the endpoint wired presence is read by the first presence it shows.
  const early: PresenceAgentEndpoint[] = [];
  const closedFirst = await openAgentEndpoint(fakeEp(early, "rt-served-closed-first") as never, { warn: () => {}, dispatcher: { ...dispatcher(PI_LIKE), closer: (c) => c("closed at once") } });
  check("a lane closed as it opens shows turn, images and interrupt false from the first presence", same(early, [shownAs(served(false, false, false, true, true))]), early);
  await closedFirst.close();
  // A `watch` hook that closes the lane at once, through the dispatcher or its session steer.
  const offered = (p: PresenceAgentEndpoint | undefined) => [p?.turn, p?.images, p?.interrupt];
  const fromWatch: PresenceAgentEndpoint[] = [];
  let closeFromWatch!: (reason: string) => void;
  const watchClosed = await openAgentEndpoint(fakeEp(fromWatch, "rt-served-watch-closes") as never, { warn: () => {}, dispatcher: {
    ...dispatcher(PI_LIKE), closer: (c) => { closeFromWatch = c; }, watch: () => closeFromWatch("the harness is gone") } });
  check("a dispatcher watch hook that closes at once leaves turn, images and interrupt false in the last presence",
    fromWatch.length === 2 && same(offered(fromWatch[0]), [true, true, true]) && same(offered(fromWatch.at(-1)), [false, false, false]), fromWatch);
  await watchClosed.close();
  const fromSteerWatch: PresenceAgentEndpoint[] = [];
  let closeFromSteerWatch!: (reason: string) => void;
  const steerWatchClosed = await openAgentEndpoint(fakeEp(fromSteerWatch, "rt-served-steer-watch-closes") as never, { warn: () => {}, dispatcher: {
    ...dispatcher(PI_LIKE), closer: (c) => { closeFromSteerWatch = c; },
    sessionSteer: { unsupported: () => undefined, send: () => new Promise(() => {}), watch: () => closeFromSteerWatch("the harness is gone") } } });
  check("a session-steer watch hook that closes at once leaves turn, images and interrupt false in the last presence",
    fromSteerWatch.length === 2 && same(offered(fromSteerWatch[0]), [true, true, true]) && same(offered(fromSteerWatch.at(-1)), [false, false, false]), fromSteerWatch);
  await steerWatchClosed.close();
}

console.log("\nopenAgentEndpoint serves steer through the runtime's lane, fenced at close");
{
  // A served endpoint whose `steer` handler the cell calls directly, as the route would.
  type Handler = { command: string; handler: (ctx: unknown) => Promise<unknown> };
  const serveOf = (runtimeId: string) => {
    let handlers: Handler[] = [];
    const ac = new AbortController();
    const ep = {
      maxPayload: 1 << 20, on() {}, off() {}, nextPromptsSeq: () => 0,
      setPromptsPresence: async () => {}, setSentPresence: async () => {}, setOptionsPresence: async () => {}, setNativeControlsPresence: async () => {}, setAgentEndpointPresence: async () => {},
      runtimeId,
      servePrincipal: (spec: { handlers: Handler[] }) => { handlers = spec.handlers; return { ready: Promise.resolve(), failed: new Promise<Error>(() => {}), stop: async () => { ac.abort(); } }; },
    };
    let envSeq = 0;
    const call = async (args: unknown, id = `env-${++envSeq}`) => {
      const h = handlers.find((x) => x.command === "steer")!;
      try {
        return { ok: true as const, data: await h.handler({
          principal: { owner: "o", actor: "agent" }, caller: { owner: "o", actor: "web" },
          request: { id, args, deadlineMs: 25_000 }, receivedAtMonotonicMs: performance.now(), signal: ac.signal,
        }) };
      } catch (e) {
        const err = e as EpEnvelopeError;
        return { ok: false as const, code: err.code, outcome: err.outcome };
      }
    };
    return { ep, call, has: () => handlers.some((h) => h.command === "steer") };
  };
  const calls: string[] = [];
  let closeDuringTarget: (() => void) | undefined;
  const harness = {
    steerTarget: (run: { runId: string }) => { closeDuringTarget?.(); return run.runId; },
    steer: async (h: unknown, w: { text: string }) => { calls.push(`${h}:${w.text}`); },
  };
  const wrapped = (): CommandDispatcher => ({ ...dispatcher(PI_LIKE), steer: { steerTarget: (r) => harness.steerTarget(r), steer: (h, w) => harness.steer(h, w) } });
  const run = { threadId: "t", runId: "r1" };
  const key = "steer-key-000000001";

  const one = serveOf("rt-steer-1");
  const first = await openAgentEndpoint(one.ep as never, { warn: () => {}, dispatcher: wrapped() });
  check("the served table has steer", one.has());
  const a = await one.call({ text: "go", run, key });
  await first.close();
  const two = serveOf("rt-steer-1"); // the same runtime, re-served with a fresh dispatcher wrapper
  const second = await openAgentEndpoint(two.ep as never, { warn: () => {}, dispatcher: wrapped() });
  const b = await two.call({ text: "go", run, key });
  check("a re-serve of the same runtime with a fresh wrapper answers the key's first steer: same id, one hand-over",
    a.ok && b.ok && same(a.data, b.data) && calls.length === 1, { a, b, calls });
  const other = serveOf("rt-steer-2");
  const third = await openAgentEndpoint(other.ep as never, { warn: () => {}, dispatcher: wrapped() });
  const c = await other.call({ text: "different", run, key });
  check("another runtime in the same process does not share the key", c.ok && calls.length === 2, { c, calls });
  await third.close();

  closeDuringTarget = () => { closeDuringTarget = undefined; void second.close(); };
  const d = await two.call({ text: "late", run, key: "steer-key-000000002" });
  check("a close that starts during steerTarget: unavailable/not-executed, nothing handed over",
    !d.ok && d.code === "unavailable" && d.outcome === "not-executed" && calls.length === 2, { d, calls });
  const e = await two.call({ text: "after", run, key: "steer-key-000000003" });
  check("after close, a request still draining is refused, nothing handed over", !e.ok && e.code === "unavailable" && calls.length === 2, { e, calls });
}

console.log("\nhow a steer reaches the turn is shown beside the steer flag");
{
  const shown: PresenceAgentEndpoint[] = [];
  const fakeEp = (into: PresenceAgentEndpoint[]) => ({
    maxPayload: 1 << 20, on() {}, off() {}, nextPromptsSeq: () => 0,
    setPromptsPresence: async () => {}, setSentPresence: async () => {}, setOptionsPresence: async () => {}, setNativeControlsPresence: async () => {},
    nextSentSeqStart: () => 0, noteSentSeq: () => {},
    setAgentEndpointPresence: async (v: PresenceAgentEndpoint) => void into.push(v),
    runtimeId: "rt-reach-1",
    servePrincipal: () => ({ ready: Promise.resolve(), failed: new Promise<Error>(() => {}), stop: async () => {} }),
  });
  const steering = (extra: Record<string, unknown>): CommandDispatcher => ({
    ...dispatcher(PI_LIKE),
    steer: { steerTarget: (r) => r.runId, steer: async () => {}, ...extra } as CommandDispatcher["steer"],
  });
  type Shown = { steer?: boolean; steerReach?: string; steerAs?: string };
  const last = (rows: PresenceAgentEndpoint[]): Shown => rows.at(-1) as unknown as Shown;
  const note = await openAgentEndpoint(fakeEp(shown) as never, { warn: () => {}, dispatcher: steering({ reach: "tool-boundary", as: "note" }) });
  check("a seat that serves steer and names how the words reach the turn shows steerReach and steerAs",
    last(shown).steer === true && last(shown).steerReach === "tool-boundary" && last(shown).steerAs === "note", shown.at(-1));
  await note.close();
  const bare: PresenceAgentEndpoint[] = [];
  const unsaid = await openAgentEndpoint(fakeEp(bare) as never, { warn: () => {}, dispatcher: steering({}) });
  check("a seat that serves steer and names neither shows neither: absent, not a guess",
    last(bare).steer === true && !("steerReach" in last(bare)) && !("steerAs" in last(bare)), bare.at(-1));
  await unsaid.close();
  const none: PresenceAgentEndpoint[] = [];
  const noSteer = await openAgentEndpoint(fakeEp(none) as never, { warn: () => {}, dispatcher: { ...dispatcher(PI_LIKE), steer: undefined } });
  check("a seat that serves no steer shows neither member",
    last(none).steer === false && !("steerReach" in last(none)) && !("steerAs" in last(none)), none.at(-1));
  await noSteer.close();
  const cause: PresenceAgentEndpoint[] = [];
  const stopped = await openAgentEndpoint(fakeEp(cause) as never, { warn: () => {}, dispatcher: steering({ reach: "tool-boundary", as: "note", unsupported: () => "the command mod is not running" }) });
  check("a steer the connector cannot serve now shows steer false and neither member",
    last(cause).steer === false && !("steerReach" in last(cause)) && !("steerAs" in last(cause)), cause.at(-1));
  await stopped.close();
}

console.log("\nopenAgentEndpoint and the settings lane (R10 cold read)");
{
  type Handler = { command: string; handler: (ctx: unknown) => Promise<unknown> };
  // One endpoint, as CotalEndpoint: a second servePrincipal on it throws, and setOptionsPresence keeps
  // what presence shows.
  const shownFlags: PresenceAgentEndpoint[] = [];
  const cursors: ({ seq: number } | undefined)[] = [];
  let serving = false;
  let handlers: Handler[] = [];
  const ac = new AbortController();
  const ep = {
    maxPayload: 1 << 20, on() {}, off() {}, nextPromptsSeq: () => 0,
    nextSentSeqStart: () => 0, noteSentSeq: () => {},
    setPromptsPresence: async () => {}, setSentPresence: async () => {},
    setAgentEndpointPresence: async (v: PresenceAgentEndpoint) => void shownFlags.push(v),
    setOptionsPresence: async (v: { seq: number } | undefined) => void cursors.push(v),
    setNativeControlsPresence: async () => {},
    runtimeId: "rt-options-1",
    servePrincipal: (spec: { handlers: Handler[] }) => {
      if (serving) throw new Error('this endpoint already serves "agent" on the principal route');
      serving = true;
      handlers = spec.handlers;
      return { ready: Promise.resolve(), failed: new Promise<Error>(() => {}), stop: async () => { serving = false; ac.abort(); } };
    },
  };
  const call = async (command: string, args: unknown = {}) => {
    const h = handlers.find((x) => x.command === command)!;
    try {
      return { ok: true as const, data: await h.handler({ principal: { owner: "o", actor: "agent", runtimeId: "rt-options-1", uid: "u" }, caller: { owner: "o", actor: "web" }, request: { id: `e-${Math.random()}`, args, deadlineMs: 25_000 }, receivedAtMonotonicMs: performance.now(), signal: ac.signal }) };
    } catch (err) {
      return { ok: false as const, code: (err as EpEnvelopeError).code };
    }
  };
  let cause: string | undefined;
  const watchers: (() => void)[] = [];
  const settings = (label: string) => ({
    options: async () => ({ supported: true as const, options: [{ id: "mode", name: label, type: "boolean" as const, applies: "now" as const, value: true }] }),
    unsupported: () => cause,
  });
  let changing: (() => boolean) | undefined;
  const watchChanges = (check: () => boolean): void => { changing = check; };
  const first = await openAgentEndpoint(ep as never, { warn: () => {}, watchChanges, dispatcher: { ...dispatcher(PI_LIKE), options: settings("First connector"), watch: (f: () => void) => void watchers.push(f) } });
  const handed = changing;
  let refused = false;
  try { await openAgentEndpoint(ep as never, { warn: () => {}, watchChanges, dispatcher: { ...dispatcher(PI_LIKE), options: settings("Duplicate connector") } }); } catch { refused = true; }
  const read = await call("options");
  const name = read.ok ? (read.data as { options: { name: string }[] }).options[0]?.name : undefined;
  check("R10-1 a second serve on the endpoint is refused and the first serve still reads its own connector", refused && name === "First connector", { refused, read });
  check("R10-1 ...and the first serve's check for an owner's change stays the one the agent asks", handed !== undefined && changing === handed);
  check("R10-4 a seat that starts serving options shows the cursor", cursors.at(-1) !== undefined && shownFlags.at(-1)?.options === true, { cursor: cursors.at(-1), flags: shownFlags.at(-1) });
  cause = "adapter paused";
  for (const w of watchers) w();
  check("R10-4 when options stops being served, the flag goes false and the cursor is removed", shownFlags.at(-1)?.options === false && cursors.at(-1) === undefined, { cursor: cursors.at(-1), flags: shownFlags.at(-1) });
  cause = undefined;
  for (const w of watchers) w();
  check("R10-4 when it is served again, the flag comes back and so does the cursor", shownFlags.at(-1)?.options === true && cursors.at(-1) !== undefined, { cursor: cursors.at(-1), flags: shownFlags.at(-1) });
  await first.close();
}

finish();
