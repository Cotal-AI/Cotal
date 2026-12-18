/**
 * `steer`, `options` and `set-option` on `openSession` (SPEC 13.22, agent cluster revisions 9 and 10),
 * over a fake transport:
 *
 *  - a seat that does not serve them refuses each one, as a rejection, before anything is sent;
 *  - a steer goes to the process presence shows with the owner's text, the run the transcript shows
 *    and a fresh key of the form the agent takes, and is tracked as a `steer` item, `started`, with
 *    that key and run;
 *  - a refusal before the hand-over leaves no item; one that carries the steer's own state records
 *    that state under the steer's id and binds the key, so asking again with that key, text and run
 *    is a lookup that replaces it in place with what the agent answers, with one item for the key;
 *    one of unknown effect with no state keeps the steer as `lost` under its key, and since the agent
 *    may hold no key for it, asking again under that key is refused and nothing is sent (review-4 N1);
 *  - the settings are read when the session opens and whenever the presence counter moves, a reply
 *    older than one taken is dropped, a list naming one setting twice is refused and the list kept and
 *    stale, a `set-option` reply's settings are taken with no read after them, and a refused write
 *    rejects as the seat sent it, and the next counter move shows the write `unsettled`.
 *
 * Imports only `session.js` and `transport.js`, so it runs against a source tree without them.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import type { SessionFrame } from "../src/frames.js";
import { NotServed, openSession } from "../src/session.js";
import { CallRefused, type CallAnswer, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "../src/transport.js";

const { check, finish } = createSuite();
const tick = () => new Promise((r) => setTimeout(r, 0));
const UID = "u".repeat(26);
const RUN = { threadId: "t1", runId: "r7" };
type Any = Record<string, unknown>;

class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence | undefined;
  calls: { command: string; args: Record<string, unknown>; pin?: ProcessPin }[] = [];
  answers = new Map<string, (args: Record<string, unknown>) => unknown>();
  private presenceListeners = new Set<() => void>();
  constructor(serves: Partial<NonNullable<SeatPresence["agentEndpoint"]>> = {}, optionsSeq?: number) {
    this.presenceNow = {
      status: "working", lifecycleUid: UID, runtime: { id: "rt1" },
      agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, ...serves },
      ...(optionsSeq !== undefined ? { options: { seq: optionsSeq } } : {}),
    } as SeatPresence;
  }
  async call(command: string, args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    this.calls.push({ command, args, ...(pin ? { pin } : {}) });
    const answer = this.answers.get(command);
    if (!answer) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: answer(args), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(onChange: () => void) { this.presenceListeners.add(onChange); return () => void this.presenceListeners.delete(onChange); }
  frames(_onFrame: (f: SessionFrame) => void) { return () => {}; }
  async history(): Promise<{ events: RailRead; payloads: RailRead }> { return { events: { frames: [] }, payloads: { frames: [] } }; }
  setPresence(p: SeatPresence) { this.presenceNow = p; for (const l of this.presenceListeners) l(); }
  count(command: string) { return this.calls.filter((c) => c.command === command).length; }
}
const settle = async () => { for (let i = 0; i < 4; i++) await tick(); };
const outcomeOf = async (start: () => Promise<unknown>): Promise<unknown> => {
  try { return await start().then(() => "resolved", (e: unknown) => e); } catch (e) { return { threwSynchronously: e }; }
};
// A session without the method rejects here, so each cell below fails on its own rather than ending the run.
const call = async (s: unknown, name: string, ...args: unknown[]): Promise<unknown> => {
  const method = (s as Record<string, unknown>)[name];
  if (typeof method !== "function") throw new Error(`the session has no ${name}()`);
  return (method as (...a: unknown[]) => Promise<unknown>).apply(s, args);
};

// ── a seat that serves none of them ──
{
  const seat = new FakeSeat();
  const s = openSession(seat);
  await settle();
  const before = seat.calls.length;
  for (const [name, args] of [["steer", ["more", RUN]], ["options", []], ["setOption", ["mode", "plan"]]] as const) {
    const out = await outcomeOf(() => call(s, name, ...args));
    check(`${name}() on a seat that does not serve it rejects with NotServed`, out instanceof NotServed, out);
  }
  check("...and nothing was sent", seat.calls.length === before, seat.calls.map((c) => c.command));
  s.close();
}

// ── steer ──
{
  const seat = new FakeSeat({ steer: true });
  const s = openSession(seat, { now: () => 5 });
  await settle();
  seat.answers.set("steer", () => ({ id: "s".repeat(26), delivered: "running-turn" }));
  const item = (await call(s, "steer", "also check the tests", RUN).catch((e: Error) => ({ failed: e.message }))) as Any;
  const sent = seat.calls.find((c) => c.command === "steer");
  const key = (sent?.args as Any | undefined)?.key;
  check("a steer goes to the process presence shows, with the text, the run and a key of the form the agent takes",
    sent?.pin?.runtimeId === "rt1" && sent.args.text === "also check the tests" && JSON.stringify(sent.args.run) === JSON.stringify(RUN)
      && typeof key === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(key), sent);
  check("it resolves with a steer item, started, under the id the agent named, with its key and run",
    item.id === "s".repeat(26) && item.kind === "steer" && (item.state as Any).kind === "started" && (item.steer as Any)?.key === key && JSON.stringify((item.steer as Any)?.run) === JSON.stringify(RUN), item);
  check("each steer gets its own key", await (async () => { await call(s, "steer", "again", RUN).catch(() => {}); const keys = seat.calls.filter((c) => c.command === "steer").map((c) => c.args.key); return keys.length === 2 && keys[0] !== keys[1]; })());

  const sentBefore = (s.state().sent as unknown[]).length;
  seat.answers.set("steer", () => { throw new CallRefused("run r7 is not the run the agent is running", "failed-precondition", "not-executed"); });
  const early = await outcomeOf(() => call(s, "steer", "too late", RUN));
  check("a refusal before the hand-over rejects and leaves no item", early instanceof CallRefused && (s.state().sent as unknown[]).length === sentBefore, s.state().sent);

  seat.answers.set("steer", () => { throw new CallRefused("the harness did not answer in 10 s", "internal", "unknown", undefined, [{ kind: "ai.cotal.agent.steer-state", id: "h".repeat(26), state: "unknown" }]); });
  const withState = await outcomeOf(() => call(s, "steer", "words that may have arrived", RUN));
  const held = (s.state().sent as unknown as Any[]).find((i) => i.id === "h".repeat(26));
  check("a refusal that carries the steer's own state rejects and records that state under the steer's id",
    withState instanceof CallRefused && held?.kind === "steer" && (held.state as Any).kind === "unknown", held);
  s.close();
}

// ── a steer whose answer was lost, asked again with its key ──
{
  const seat = new FakeSeat({ steer: true, turn: true });
  const s = openSession(seat, { now: () => 9 });
  await settle();
  seat.answers.set("turn", () => ({ id: "q".repeat(26) }));
  await call(s, "turn", "first turn");
  seat.answers.set("steer", () => { throw new CallRefused("no reply in time", "unavailable", "unknown"); });
  const lost = await outcomeOf(() => call(s, "steer", "steer me", RUN));
  const local = (s.state().sent as unknown as Any[]).find((i) => i.kind === "steer");
  const key = (local?.steer as Any | undefined)?.key as string | undefined;
  check("a steer of unknown effect with no state given rejects and stays in sent as lost, under its key",
    lost instanceof CallRefused && (local?.state as Any | undefined)?.kind === "lost" && typeof key === "string", s.state().sent);
  // Review-4 N1: no answer says the first request reached the agent, so the key may be unbound and
  // the same key would be admitted as a new steer. It is not sent again.
  seat.answers.set("steer", () => ({ id: "k".repeat(26), delivered: "running-turn" }));
  const before = seat.count("steer");
  const again = await outcomeOf(() => call(s, "steer", "steer me", RUN, key));
  check("asking again under a key the agent never answered for is refused, and nothing is sent", again instanceof Error && seat.count("steer") === before, { again: String(again), sent: seat.count("steer") - before });
  check("...and the lost row does not advise asking again as a lookup", /may hand them over twice/.test(String(((local?.state as Any | undefined)?.message))) && !/ask again with the same key to learn/.test(String((local?.state as Any | undefined)?.message)), (local?.state as Any | undefined)?.message);
  s.close();
}

// ── a steer the agent answered for with no item id yet, asked again with its key ──
{
  const seat = new FakeSeat({ steer: true, turn: true });
  const s = openSession(seat, { now: () => 9 });
  await settle();
  seat.answers.set("turn", () => ({ id: "q".repeat(26) }));
  await call(s, "turn", "first turn");
  // The harness did not answer in time: the agent says so with the steer's own state, which binds the key.
  seat.answers.set("steer", () => { throw new CallRefused("the harness did not answer in 10 s", "internal", "unknown", undefined, [{ kind: "ai.cotal.agent.steer-state", id: "k".repeat(26), state: "unknown" }]); });
  await outcomeOf(() => call(s, "steer", "steer me", RUN));
  const key = ((s.state().sent as unknown as Any[]).find((i) => i.kind === "steer")?.steer as Any | undefined)?.key as string;
  seat.answers.set("turn", () => ({ id: "w".repeat(26) }));
  await call(s, "turn", "second turn");
  seat.answers.set("steer", () => ({ id: "k".repeat(26), delivered: "running-turn" }));
  const again = (await call(s, "steer", "steer me", RUN, key).catch((e: Error) => ({ failed: e.message }))) as Any;
  const resent = seat.calls.filter((c) => c.command === "steer");
  check("asking again under a key the agent answered for sends the same key, text and run", resent.length === 2 && resent[1]!.args.key === key && resent[1]!.args.text === "steer me", resent);
  const rows = s.state().sent as unknown as Any[];
  check("...and the agent's answer moves the steer on in its place, one item for the key",
    again.id === "k".repeat(26) && rows.map((r) => r.label).join("|") === "first turn|steer me|second turn"
      && rows.filter((r) => (r.steer as Any | undefined)?.key === key).length === 1, rows.map((r) => [r.id, r.label, (r.state as Any).kind]));
  s.close();
}

// ── settings ──
const opt = (value: string, extra: Any = {}) => ({ id: "mode", name: "Mode", type: "select", applies: "now", value, choices: [{ value: "plan", name: "Plan" }, { value: "build", name: "Build" }], ...extra });
const list = (seq: number, options: unknown[], runtime = "rt1") => ({ supported: true, runtime: { id: runtime, startedAt: 1 }, seq, options });
{
  const seat = new FakeSeat({ options: true, setOption: true }, 3);
  let reply: unknown = list(3, [opt("plan")]);
  seat.answers.set("options", () => reply);
  const s = openSession(seat);
  await settle();
  const st = s.state() as unknown as Any;
  check("the settings are read when the session opens", seat.count("options") === 1 && JSON.stringify((st.options as Any[] | undefined)?.map((o) => o.value)) === '["plan"]', st.options);

  reply = list(4, [opt("build")]);
  seat.setPresence({ ...seat.presenceNow!, options: { seq: 4 } } as SeatPresence);
  await settle();
  check("a move of the presence counter reads them again", seat.count("options") === 2 && ((s.state() as unknown as Any).options as Any[] | undefined)?.[0]?.value === "build", (s.state() as unknown as Any).options);

  reply = list(2, [opt("plan")]);
  const older = await outcomeOf(() => call(s, "options"));
  check("a reply older than one taken is refused, and the settings on hand stay", older instanceof Error && ((s.state() as unknown as Any).options as Any[] | undefined)?.[0]?.value === "build", older);

  reply = list(5, [opt("plan"), opt("build")]);
  seat.setPresence({ ...seat.presenceNow!, options: { seq: 5 } } as SeatPresence);
  await settle();
  const dup = s.state() as unknown as Any;
  check("a list naming one setting twice is refused: the settings on hand stay, marked stale",
    (dup.options as Any[] | undefined)?.length === 1 && (dup.options as Any[])[0]!.value === "build" && typeof dup.optionsStale === "string" && /listed twice/.test(dup.optionsStale), dup);

  seat.answers.set("set-option", (args) => ({ runtime: { id: "rt1", startedAt: 1 }, seq: 6, written: args.id, options: [opt(args.value as string)] }));
  const reads = seat.count("options");
  const after = (await call(s, "setOption", "mode", "plan").catch(() => [{}])) as Any[];
  await settle();
  const sent = seat.calls.find((c) => c.command === "set-option");
  check("setOption sends the id and value to the process presence shows, and resolves with the settings after the write",
    sent?.args.id === "mode" && sent.args.value === "plan" && sent.pin?.runtimeId === "rt1" && after[0]!.value === "plan", { sent, after });
  check("...which the state shows, no longer stale, with no read after them", ((s.state() as unknown as Any).options as Any[] | undefined)?.[0]?.value === "plan" && (s.state() as unknown as Any).optionsStale === undefined && seat.count("options") === reads, s.state());

  seat.answers.set("set-option", () => { throw new CallRefused("the harness did not confirm within 10 s", "internal", "unknown"); });
  reply = list(7, [opt("plan", { unsettled: "build" })]);
  const readsBefore = seat.count("options");
  const refused = await outcomeOf(() => call(s, "setOption", "mode", "build"));
  await settle();
  check("a refused write rejects as the seat sent it", refused instanceof CallRefused && (refused as CallRefused).outcome === "unknown", refused);
  seat.setPresence({ ...seat.presenceNow!, options: { seq: 7 } } as SeatPresence);
  await settle();
  check("...and the next counter move reads the settings again, which show the write unsettled",
    seat.count("options") > readsBefore && ((s.state() as unknown as Any).options as Any[] | undefined)?.[0]?.unsettled === "build" && (s.state() as unknown as Any).optionsStale === undefined, s.state());
  s.close();
}

// ── a write's reply must name the setting written; a list is the same whatever its key order ──
{
  const seat = new FakeSeat({ options: true, setOption: true }, 1);
  const reply: unknown = list(1, [opt("plan"), { id: "fast", name: "Fast", type: "boolean", applies: "now", value: false }]);
  seat.answers.set("options", () => reply);
  const s = openSession(seat);
  await settle();
  seat.answers.set("set-option", () => ({ runtime: { id: "rt1", startedAt: 1 }, seq: 2, written: "fast", options: [opt("build"), { id: "fast", name: "Fast", type: "boolean", applies: "now", value: false }] }));
  const reads = seat.count("options");
  const wrong = await outcomeOf(() => call(s, "setOption", "mode", "build"));
  await settle();
  const shown = (s.state() as unknown as Any).options as Any[] | undefined;
  check("a write whose reply names another setting rejects as not confirmed", wrong instanceof Error && /not confirmed/.test((wrong as Error).message), String(wrong));
  check("...its settings are not taken: mode still shows plan", shown?.find((o) => o.id === "mode")?.value === "plan", shown);
  check("...and the settings are read again", seat.count("options") > reads, { before: reads, after: seat.count("options") });
  s.close();
}
{
  const seat = new FakeSeat({ options: true, setOption: true }, 1);
  const a = { id: "fast", name: "Fast", type: "boolean", applies: "now", value: true };
  const b = { value: true, applies: "now", type: "boolean", name: "Fast", id: "fast" };
  let reply: unknown = { supported: true, runtime: { id: "rt1", startedAt: 1 }, seq: 1, options: [a] };
  seat.answers.set("options", () => reply);
  const s = openSession(seat);
  await settle();
  reply = { options: [b], seq: 1, runtime: { startedAt: 1, id: "rt1" }, supported: true };
  const again = await outcomeOf(() => call(s, "options"));
  check("the same settings list at the same seq with its members in another order is taken, not refused", again === "resolved" && (s.state() as unknown as Any).optionsStale === undefined, { again: again instanceof Error ? again.message : again, stale: (s.state() as unknown as Any).optionsStale });
  reply = { supported: true, runtime: { id: "rt1", startedAt: 1 }, seq: 1, options: [{ ...a, value: false }] };
  const changed = await outcomeOf(() => call(s, "options"));
  check("a list at the same seq with another value is still refused (control)", changed instanceof Error && /two different settings lists/.test((changed as Error).message), String(changed));
  s.close();
}

// ── asking again with a key goes only where and while the agent holds it ──
{
  const seat = new FakeSeat({ steer: true });
  let clock = 1_000;
  const s = openSession(seat, { now: () => clock });
  await settle();
  seat.answers.set("steer", () => { throw new CallRefused("the harness did not answer in 10 s", "internal", "unknown", undefined, [{ kind: "ai.cotal.agent.steer-state", id: "h".repeat(26), state: "unknown" }]); });
  await outcomeOf(() => call(s, "steer", "steer me", RUN));
  const key = ((s.state().sent as unknown as Any[]).find((i) => i.kind === "steer")?.steer as Any | undefined)?.key as string;
  // The agent restarts: presence now shows another runtime.
  seat.setPresence({ ...seat.presenceNow!, runtime: { id: "rt2" } } as SeatPresence);
  await settle();
  seat.answers.set("steer", () => ({ id: "n".repeat(26), delivered: "running-turn" }));
  const before = seat.count("steer");
  const elsewhere = await outcomeOf(() => call(s, "steer", "steer me", RUN, key));
  const forKey = (s.state().sent as unknown as Any[]).filter((i) => (i.steer as Any | undefined)?.key === key);
  check("asking again with a key after the agent restarted is refused, not sent to the new run", elsewhere instanceof Error && seat.count("steer") === before, { elsewhere: String(elsewhere), sent: seat.count("steer") - before });
  check("...and the key keeps its one row", forKey.length === 1, forKey);
  s.close();
}
{
  // The key's age is measured on the monotonic clock (`elapsed`), the wall clock (`now`) only shows.
  const seat = new FakeSeat({ steer: true });
  let wall = 1_000, tick = 0;
  const s = openSession(seat, { now: () => wall, elapsed: () => tick });
  await settle();
  const bindFirst = (id: string) => seat.answers.set("steer", () => { throw new CallRefused("the harness did not answer in 10 s", "internal", "unknown", undefined, [{ kind: "ai.cotal.agent.steer-state", id, state: "unknown" }]); });
  bindFirst("h".repeat(26));
  await outcomeOf(() => call(s, "steer", "steer me", RUN));
  const key = ((s.state().sent as unknown as Any[]).find((i) => i.kind === "steer")?.steer as Any | undefined)?.key as string;
  seat.answers.set("steer", () => ({ id: "n".repeat(26), delivered: "running-turn" }));
  wall += 61_000; tick += 61_000;
  const before = seat.count("steer");
  const late = await outcomeOf(() => call(s, "steer", "steer me", RUN, key));
  check("asking again with a key more than 60 s after the steer was sent is refused, not sent", late instanceof Error && seat.count("steer") === before, { late: String(late), sent: seat.count("steer") - before });
  // Review-5 R4: the wall clock is set back 30 s. The key is still 61 s old, and stays refused.
  wall -= 30_000;
  const rolledBack = await outcomeOf(() => call(s, "steer", "steer me", RUN, key));
  check("a wall clock set back does not make an expired key young: still refused, nothing sent", rolledBack instanceof Error && seat.count("steer") === before, { rolledBack: String(rolledBack), sent: seat.count("steer") - before });
  // Control: a bound key asked about within 60 s of monotonic time is sent, to the process it went to.
  bindFirst("j".repeat(26));
  await outcomeOf(() => call(s, "steer", "steer me too", RUN));
  const key2 = ((s.state().sent as unknown as Any[]).find((i) => i.id === "j".repeat(26))?.steer as Any | undefined)?.key as string;
  seat.answers.set("steer", () => ({ id: "o".repeat(26), delivered: "running-turn" }));
  tick += 30_000; wall -= 300_000;
  const inTime = await outcomeOf(() => call(s, "steer", "steer me too", RUN, key2));
  const retry = seat.calls.filter((c) => c.command === "steer").at(-1);
  check("within 60 s on the same run it is sent, to the process the steer first went to, whatever the wall clock says (control)", inTime === "resolved" && retry?.pin?.runtimeId === "rt1" && retry.args.key === key2, { inTime: String(inTime), retry });
  s.close();
}

// ── review-3 N1: the key outlives its row, and is reserved before its first request ──
{
  const seat = new FakeSeat({ steer: true, turn: true });
  let clock = 1_000;
  const s = openSession(seat, { now: () => clock, elapsed: () => clock });
  await settle();
  seat.answers.set("steer", () => { throw new CallRefused("the harness did not answer in 10 s", "internal", "unknown", undefined, [{ kind: "ai.cotal.agent.steer-state", id: "h".repeat(26), state: "unknown" }]); });
  await outcomeOf(() => call(s, "steer", "steer me", RUN));
  const key = ((s.state().sent as unknown as Any[]).find((i) => i.kind === "steer")?.steer as Any | undefined)?.key as string;
  // 300 turns push the steer's row out of the shown list (256 rows at most).
  let n = 0;
  seat.answers.set("turn", () => ({ id: `t${String(n++).padStart(25, "0")}` }));
  for (let i = 0; i < 300; i++) await call(s, "turn", `turn ${i}`);
  const rowGone = !(s.state().sent as unknown as Any[]).some((i) => (i.steer as Any | undefined)?.key === key);
  // The agent restarts. Asking again under the key must not reach the new run, row or no row.
  seat.setPresence({ ...seat.presenceNow!, runtime: { id: "rt2" } } as SeatPresence);
  await settle();
  seat.answers.set("steer", () => ({ id: "n".repeat(26), delivered: "running-turn" }));
  const before = seat.count("steer");
  const moved = await outcomeOf(() => call(s, "steer", "steer me", RUN, key));
  check("a steer key whose row the list dropped still refuses asking again at another run", rowGone && moved instanceof Error && seat.count("steer") === before, { rowGone, moved: String(moved), sent: seat.count("steer") - before });
  seat.setPresence({ ...seat.presenceNow!, runtime: { id: "rt1" } } as SeatPresence);
  await settle();
  clock += 61_000;
  const late = await outcomeOf(() => call(s, "steer", "steer me", RUN, key));
  check("...and asking again past its 60 s with no row left is refused, not sent as a new steer", late instanceof Error && seat.count("steer") === before, { late: String(late), sent: seat.count("steer") - before });
  const foreign = await outcomeOf(() => call(s, "steer", "steer me", RUN, "F".repeat(22)));
  check("a key this session never made is refused, not sent: it cannot tell a forgotten key from a new one", foreign instanceof Error && seat.count("steer") === before, { foreign: String(foreign), sent: seat.count("steer") - before });
  s.close();
}
{
  const seat = new FakeSeat({ steer: true });
  const s = openSession(seat, { now: () => 5_000 });
  await settle();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  // The first request stays out; its key is reserved before it is sent. Only that one waits, so a
  // session that sends a second request beside it gets an answer and the cell reports, not hangs.
  let firstOut = true;
  seat.answers.set("steer", () => {
    if (!firstOut) return { id: "m".repeat(26), delivered: "running-turn" };
    firstOut = false;
    return gate.then(() => ({ id: "m".repeat(26), delivered: "running-turn" }));
  });
  const first = outcomeOf(() => call(s, "steer", "steer me", RUN));
  await tick();
  const key = seat.calls.find((c) => c.command === "steer")?.args.key as string;
  const overlap = await outcomeOf(() => call(s, "steer", "steer me", RUN, key));
  check("asking again under a key while its first request is out is refused, not sent beside it", overlap instanceof Error && seat.count("steer") === 1, { overlap: String(overlap), sent: seat.count("steer") });
  release();
  await first;
  check("...the first request answers as usual (control)", (s.state().sent as unknown as Any[]).some((i) => i.id === "m".repeat(26)), s.state().sent);
  const after = await outcomeOf(() => call(s, "steer", "steer me", RUN, key));
  check("...and once it answered, asking again under the key is sent (control)", after === "resolved" && seat.count("steer") === 2, { after: String(after), sent: seat.count("steer") });
  const otherText = await outcomeOf(() => call(s, "steer", "other words", RUN, key));
  check("asking again under a key with other words is refused before it is sent", otherText instanceof Error && seat.count("steer") === 2, String(otherText));
  s.close();
}

// ── a steer whose words are pending, and the page that follows it without asking its key again ──
{
  const ID = "p".repeat(26);
  const seat = new FakeSeat({ steer: true, sent: true });
  seat.presenceNow = { ...seat.presenceNow!, sent: { waiting: 0, seq: 1 } } as SeatPresence;
  const row = (source: FakeSeat, status: string, extra: Any = {}) => ({ id: ID, n: 1, kind: "steer", status, at: "2026-11-30T00:00:00.000Z", preview: "use tabs", key: source.calls.find(c => c.command === "steer")!.args.key, run: RUN, ...extra });
  const listAt = (seq: number, items: unknown[]) => ({ runtime: { id: "rt1", startedAt: 1 }, seq, accepted: items.length, dropped: 0, items });
  let items: unknown[] = [];
  seat.answers.set("sent", () => listAt((seat.presenceNow as { sent: { seq: number } }).sent.seq, items));
  const s = openSession(seat, { now: () => 5 });
  await settle();
  seat.answers.set("steer", () => { throw new CallRefused("accepted, not yet in the turn", "unavailable", "unknown", undefined, [{ kind: "ai.cotal.agent.steer-state", id: ID, state: "pending" }]); });
  const pending = await outcomeOf(() => call(s, "steer", "use tabs", RUN));
  items = [row(seat, "taken")];
  seat.setPresence({ ...seat.presenceNow!, sent: { waiting: 0, seq: 2 } } as SeatPresence);
  await settle();
  const held = (s.state().sent as unknown as Any[]).find((i) => i.id === ID);
  check("a pending answer rejects and records the steer under its id as taken, not lost", pending instanceof CallRefused && held?.kind === "steer" && (held.state as Any).kind === "taken", { pending: String(pending), held });
  check("...and the key is bound, so asking again is a lookup", (held?.steer as Any | undefined)?.key !== undefined && seat.count("steer") === 1, held);
  const reads = seat.count("sent");
  items = [row(seat, "started")];
  seat.setPresence({ ...seat.presenceNow!, sent: { waiting: 0, seq: 3 } } as SeatPresence);
  await settle();
  const after = (s.state().sent as unknown as Any[]).find((i) => i.id === ID);
  check("a steer that settles moves the seat's sent counter, the session reads sent again, and the item reads started with no key asked again",
    seat.count("sent") > reads && (after?.state as Any | undefined)?.kind === "started" && seat.count("steer") === 1, { reads: seat.count("sent") - reads, after, steers: seat.count("steer") });
  items = [];
  const other = new FakeSeat({ steer: true, sent: true });
  other.presenceNow = { ...other.presenceNow!, sent: { waiting: 0, seq: 1 } } as SeatPresence;
  other.answers.set("sent", () => listAt((other.presenceNow as { sent: { seq: number } }).sent.seq, items));
  const t = openSession(other, { now: () => 5 });
  await settle();
  other.answers.set("steer", () => { throw new CallRefused("accepted, not yet in the turn", "unavailable", "unknown", undefined, [{ kind: "ai.cotal.agent.steer-state", id: ID, state: "pending" }]); });
  await outcomeOf(() => call(t, "steer", "use tabs", RUN));
  items = [row(other, "refused", { code: "failed-precondition" })];
  other.setPresence({ ...other.presenceNow!, sent: { waiting: 0, seq: 2 } } as SeatPresence);
  await settle();
  const dropped = (t.state().sent as unknown as Any[]).find((i) => i.id === ID);
  check("a steer the turn dropped reads refused in the page's list, with its words still its label so the owner can send them again",
    (dropped?.state as Any | undefined)?.kind === "refused" && dropped?.label === "use tabs", dropped);
  s.close();
  t.close();
}

finish();
