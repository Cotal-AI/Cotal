/**
 * The option lane against a fake dispatcher, with fake timers. Cells map to the lane's rules and to
 * the cold read of the earlier design: the connector is the single authority (no projection, so no
 * ordering between partial facts and snapshots), the connector checks at send (no stale guard), a
 * write's record ends only on its own answer (no barriers), the lane-owned overlays, the shared FIFO
 * with set-model, attachment, and the client reader rule. The last block drives the real lane with
 * random reads, writes, harness changes and outcomes, and checks that outcomes say what happened, the
 * record cap holds, and a client following presence ends at the harness's state.
 *
 * Run: tsx extensions/connector-core/smoke/option-lane.smoke.ts
 */
import { mock } from "node:test";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  OPTION_READ_MS, OPTION_RECORDS_MAX, OPTION_UNSETTLED_DETAIL, OPTION_WRITE_MIN_BUDGET_MS, OPTION_WRITE_MS,
  OptionLane, OptionRefused, OptionView, listFault, optionFlags,
  trackedWriteNotExecuted, type OptionAnswer, type OptionDispatcher, type OptionRead, type OptionsOutput, type OptionWriteLifecycle, type SessionOption,
} from "../src/option-lane.js";
import { optionLaneFor } from "../src/agent-options.js";

const { check, finish } = createSuite();
mock.timers.enable({ apis: ["setTimeout", "Date"] });
const now = () => Date.now();
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const tick = async (ms: number) => { mock.timers.tick(ms); await flush(); };
const RT = { id: "r".repeat(36), startedAt: 1 };
const budget = (deadlineMs = 25_000) => ({ deadlineMs, receivedAt: now() });
const code = (a: OptionAnswer<unknown>) => (a.ok ? "ok" : `${a.code}/${a.outcome}`);
const gate = () => { let open!: () => void; let shut!: (e: unknown) => void; const p = new Promise<void>((r, j) => { open = r; shut = j; }); return { p, open, shut }; };

interface Harness extends OptionDispatcher {
  state: Map<string, SessionOption>;
  changed?: () => void;
  write: (id: string, value: string | boolean) => Promise<void>;
  reads: number;
}
const sel = (id: string, value: string, extra: Partial<SessionOption> = {}): SessionOption =>
  ({ id, name: id.toUpperCase(), type: "select", applies: "now", value, choices: [{ value: "x", name: "X" }, { value: "y", name: "Y" }, { value: "z", name: "Z" }], ...extra }) as SessionOption;
function harness(): Harness {
  const h: Harness = {
    state: new Map([["mode", sel("mode", "x")], ["plan", sel("plan", "y")]]),
    reads: 0,
    async options(): Promise<OptionRead> { h.reads++; return { supported: true, options: [...h.state.values()].map((o) => ({ ...o })) }; },
    setOption(id, value) {
      const o = h.state.get(id);
      if (!o) return Promise.reject(new OptionRefused("no such option", "not-found"));
      if (o.type === "select" && !o.choices.some((c) => c.value === value)) return Promise.reject(new OptionRefused("not a choice", "bad-request"));
      if (o.locked !== undefined) return Promise.reject(new OptionRefused(o.locked));
      return h.write(id, value);
    },
    watchOptions(changed) { h.changed = changed; },
    write: async () => {},
  };
  h.write = async (id, value) => { const o = h.state.get(id)!; h.state.set(id, { ...o, value } as SessionOption); h.changed?.(); };
  return h;
}
const lane = (d?: OptionDispatcher) => { const l = new OptionLane({ runtime: RT, now }); const detach = l.attach(d); return { l, detach }; };
const unsettled = async (l: OptionLane, id: string, value: string | boolean) => {
  const read = await l.options(budget());
  return read.ok && read.data.supported && read.data.options.some((entry) => entry.id === id && entry.unsettled === value);
};

// ── serving and flags (finding 1: the capability matrix) ──
{
  check("no dispatcher: both flags false", JSON.stringify(optionFlags(undefined)) === JSON.stringify({ options: false, setOption: false }));
  const ro: OptionDispatcher = { options: async () => ({ supported: false }) };
  check("options only: read flag true, write flag false", optionFlags(ro).options && !optionFlags(ro).setOption);
  const noWatch: OptionDispatcher = { options: async () => ({ supported: false }), setOption: async () => {} };
  const f = optionFlags(noWatch);
  check("setOption without watchOptions: write flag false, with a named fault", f.options && !f.setOption && f.fault !== undefined, f);
  const noRead: OptionDispatcher = { setOption: async () => {}, watchOptions: () => {} };
  check("setOption without options: both flags false, with a named fault", !optionFlags(noRead).options && !optionFlags(noRead).setOption && optionFlags(noRead).fault !== undefined);
  const h = harness();
  check("options + setOption + watchOptions: both true", optionFlags(h).options && optionFlags(h).setOption);
  const cause = { ...harness(), unsupported: () => "restarting" };
  check("a cause named: both false", !optionFlags(cause).options && !optionFlags(cause).setOption);
  const { l } = lane(noWatch);
  const w = await l.setOption("mode", "y", budget());
  check("set-option on a read-only seat: unimplemented/not-executed", code(w) === "unimplemented/not-executed", w);
  const { l: l2 } = lane(cause);
  const r = await l2.options(budget());
  check("a cause named: unimplemented with the cause", !r.ok && r.code === "unimplemented" && r.message.includes("restarting"), r);
}

// ── reads: the connector is the single authority (finding 2) ──
{
  const h = harness();
  const { l } = lane(h);
  const a = await l.options(budget());
  check("options returns the connector's read, with runtime and seq", a.ok && a.data.supported && a.data.options.length === 2 && a.data.runtime.id === RT.id, a);
  h.state.set("mode", sel("mode", "z")); h.changed?.();
  const b = await l.options(budget());
  check("a change the connector made visible: the next read shows it and seq moved", a.ok && b.ok && b.data.supported && b.data.options[0]!.value === "z" && b.data.seq > a.data.seq, b);
  h.state.delete("plan"); h.changed?.();
  const c = await l.options(budget());
  check("a removed option is gone on the next read (no partial fact can revive it)", c.ok && c.data.supported && c.data.options.length === 1, c);
  const bad: OptionDispatcher = { ...harness(), options: async () => ({ supported: true, options: [{ ...sel("mode", "x"), unsettled: "y" } as SessionOption] }) };
  const { l: lb } = lane(bad);
  const f = await lb.options(budget());
  check("a connector read carrying unsettled: internal/not-executed (the overlay is the lane's)", code(f) === "internal/not-executed" && !f.ok && f.message.includes("unsettled"), f);
  const slow: OptionDispatcher = { ...harness(), options: () => new Promise<OptionRead>(() => {}) };
  const { l: ls } = lane(slow);
  const p = ls.options(budget());
  await tick(OPTION_READ_MS);
  check("a read with no answer by its bound: unavailable/not-executed", code(await p) === "unavailable/not-executed");
  check("a read with too little budget: unavailable without calling the dispatcher", code(await lane(harness()).l.options(budget(1_000))) === "unavailable/not-executed");
  check("listFault refuses a repeated id", listFault([sel("a", "x"), sel("a", "y")]) !== undefined);
}

// ── writes: the connector checks at send (finding 3) and outcomes (finding 4) ──
{
  const h = harness();
  const { l } = lane(h);
  const w = await l.setOption("mode", "y", budget());
  check("a confirmed write: success with written, and the snapshot shows the new value", w.ok && w.data.written === "mode" && w.data.options.find((o) => o.id === "mode")!.value === "y", w);
  h.state.set("mode", sel("mode", "x", { locked: "the launcher fixed this" })); h.changed?.();
  const locked = await l.setOption("mode", "z", budget());
  check("a lock the connector holds at send: its typed refusal, not-executed", code(locked) === "failed-precondition/not-executed", locked);
  check("a value outside the connector's current choices: bad-request/not-executed", code(await l.setOption("plan", "w", budget())) === "bad-request/not-executed");
  check("an option the connector does not have: not-found/not-executed", code(await l.setOption("gone", "x", budget())) === "not-found/not-executed");
}
{
  const h = harness();
  h.write = () => Promise.reject(new Error("socket closed"));
  const { l } = lane(h);
  const w = await l.setOption("mode", "y", budget());
  check("any other error: internal/unknown, and the option shows unsettled", code(w) === "internal/unknown", w);
  const r = await l.options(budget());
  check("the next read carries unsettled with the attempted value", r.ok && r.data.supported && r.data.options.find((o) => o.id === "mode")!.unsettled === "y", r);
  const again = await l.setOption("mode", "z", budget());
  check("a second write on that option: failed-precondition with the detail naming the outstanding value", !again.ok && code(again) === "failed-precondition/not-executed" && again.detail?.kind === OPTION_UNSETTLED_DETAIL && again.detail.value === "y", again);
}
{
  const g = gate();
  const h = harness();
  h.write = () => g.p;
  const { l } = lane(h);
  const p = l.setOption("mode", "y", budget());
  await tick(OPTION_WRITE_MS);
  check("silence: internal/unknown at the bound", code(await p) === "internal/unknown");
  h.state.set("mode", sel("mode", "y"));
  g.open(); await flush();
  const r = await l.options(budget());
  check("the write's own late confirmation ends its record: no unsettled", r.ok && r.data.supported && r.data.options.find((o) => o.id === "mode")!.unsettled === undefined, r);
  check("and a new write is admitted", (await l.setOption("mode", "z", budget())).ok);
}
{
  const g = gate();
  const h = harness();
  h.write = () => g.p;
  const { l } = lane(h);
  const p = l.setOption("mode", "y", budget());
  await tick(OPTION_WRITE_MS);
  await p;
  g.shut(new OptionRefused("the harness refused it late")); await flush();
  const r = await l.options(budget());
  check("a late typed refusal ends the record: no unsettled is shown", r.ok && r.data.supported && r.data.options.every((o) => o.unsettled === undefined), r);
  h.write = async (id, value) => { const o = h.state.get(id)!; h.state.set(id, { ...o, value } as SessionOption); h.changed?.(); };
  check("and a new write to that option is admitted", (await l.setOption("mode", "z", budget())).ok);
}
{
  const h = harness();
  h.write = async (id, value) => { h.state.delete(id); h.changed?.(); void value; };
  const { l } = lane(h);
  const w = await l.setOption("mode", "y", budget());
  check("a confirmed write whose option the read-back no longer lists: internal/executed", code(w) === "internal/executed", w);
}

// ── an agent that agreed to sleep takes no write ──
{
  let asleep = true;
  const sleeper = (d: OptionDispatcher) => { const l = new OptionLane({ runtime: RT, now }); l.attach(d, undefined, () => asleep); return l; };
  const h = harness();
  const late = code(await sleeper(h).setOption("mode", "y", budget())), never = code(await sleeper({ options: h.options! }).setOption("mode", "y", budget()));
  check("a write after the agent agreed to sleep is unavailable; a connector that never writes still answers unimplemented",
    late === "unavailable/not-executed" && never === "unimplemented/not-executed" && h.state.get("mode")!.value === "x", { late, never });

  // Both writes wait behind a read, and the agent agrees to sleep before their turn.
  asleep = false;
  const g = gate(), slow = harness(), read = slow.options!;
  slow.options = async () => { await g.p; return read(); };
  const l = sleeper(slow);
  let ran = false;
  const reading = l.options(budget()), write = l.setOption("mode", "y", budget());
  const tracked = l.runTrackedWrite("plan", "x", async () => { ran = true; }).then(() => "ok", (e: { code: string; outcome: string }) => `${e.code}/${e.outcome}`);
  asleep = true;
  g.open();
  await flush();
  const ends = [(await reading).ok, code(await write), await tracked];
  check("a write still waiting when the agent agrees to sleep never reaches the harness and leaves no record",
    ends.join() === "true,unavailable/not-executed,unavailable/not-executed" && !ran && slow.state.get("mode")!.value === "x" && !l.hasPendingWrite, { ends, ran });
}

// ── exported tracked native writes: admission and explicit settlement ──
{
  const { l } = lane(harness());
  const first = await l.runTrackedWrite("mode", "y", async () => { throw new Error("plain failure"); }).then(() => "ok", () => "error");
  let secondRan = false;
  const second = await l.runTrackedWrite("mode", "x", async () => { secondRan = true; }).then(() => "admitted", () => "refused");
  check("tracked write: a generic immediate rejection stays unsettled and reserves its setting",
    first === "error" && await unsettled(l, "mode", "y") && second === "refused" && !secondRan,
    { first, second, secondRan });
}
{
  const { l } = lane(harness());
  const g = gate();
  const first = l.runTrackedWrite("mode", "y", () => g.p).then(() => "ok", () => "error");
  await tick(OPTION_WRITE_MS);
  g.shut(new OptionRefused("late refusal"));
  await flush();
  await first;
  check("tracked write: a typed late refusal after the bound ends its record", !await unsettled(l, "mode", "y"));
  check("tracked write: the refused setting is admitted again", await l.runTrackedWrite("mode", "x", async () => {}).then(() => true, () => false));
}
{
  const l = new OptionLane({ runtime: RT, now });
  const detach = l.attach(harness());
  detach();
  let ran = false;
  const first = await l.runTrackedWrite("mode", "y", async () => { ran = true; }).then(() => "admitted", (error) => (error as { code?: string }).code ?? "error");
  const second = await l.runTrackedWrite("mode", "x", async () => { ran = true; }).then(() => "admitted", (error) => (error as { code?: string }).code ?? "error");
  l.attach(harness());
  check("tracked write: detached admission wins before same-setting reservation and never runs after reattach",
    first === "unavailable" && second === "unavailable" && !ran, { first, second, ran });
  check("tracked write: detached refusal leaves no record", await l.runTrackedWrite("mode", "x", async () => {}).then(() => true, () => false));
}
{
  let cause: string | undefined;
  const h = { ...harness(), unsupported: () => cause };
  const { l } = lane(h);
  for (let i = 0; i < OPTION_RECORDS_MAX; i++) {
    await l.runTrackedWrite(`held-${i}`, "y", async () => { throw new Error("unknown"); }).catch(() => {});
  }
  cause = "adapter paused";
  const same = await l.runTrackedWrite("held-0", "x", async () => {}).then(() => "admitted", (error) => (error as { code?: string }).code ?? "error");
  const over = await l.runTrackedWrite("over-cap", "x", async () => {}).then(() => "admitted", (error) => (error as { code?: string }).code ?? "error");
  check("tracked write: unsupported admission wins before same-setting and record-limit answers",
    same === "unimplemented" && over === "unimplemented", { same, over });
}
{
  let cause: string | undefined;
  const h = { ...harness(), unsupported: () => cause };
  const { l } = lane(h);
  const g = gate();
  const occupied = l.runExclusive(() => g.p);
  await flush();
  let ran = false;
  const waiting = l.runTrackedWrite("mode", "y", async () => { ran = true; }).then(
    () => ({ class: "resolved", code: "none", notExecuted: false }),
    (error: unknown) => ({ class: (error as Error).constructor.name, code: (error as { code?: string }).code ?? "none", notExecuted: trackedWriteNotExecuted(error) }),
  );
  cause = "adapter paused";
  g.open();
  await occupied;
  const answer = await waiting;
  check("tracked write: queued unsupported keeps its code and proves it did not run",
    answer.class === "EpEnvelopeError" && answer.code === "unimplemented" && answer.notExecuted && !ran,
    { ...answer, ran });
}
{
  const { l } = lane(harness());
  const refused = await l.runTrackedWrite("mode", "y", async () => { throw new OptionRefused("nothing sent"); }).then(() => false, () => true);
  check("tracked write: an immediate typed refusal is definite no-send and ends its record",
    refused && !await unsettled(l, "mode", "y") && await l.runTrackedWrite("mode", "x", async () => {}).then(() => true, () => false));
}
{
  const { l } = lane(harness());
  let lifecycle!: OptionWriteLifecycle;
  const g = gate();
  const first = l.runTrackedWrite("mode", "y", async (state) => { lifecycle = state; await g.p; });
  await flush();
  lifecycle.unknown();
  g.shut(new Error("unknown outcome"));
  await first.catch(() => {});
  check("tracked write: explicit lifecycle unknown remains unsettled", await unsettled(l, "mode", "y"));
  lifecycle.settled();
  check("tracked write: that lifecycle's later definitive settlement ends its record", !await unsettled(l, "mode", "y"));
}
{
  const { l } = lane(harness());
  const ok = await l.runTrackedWrite("mode", "y", async () => "written");
  check("tracked write: success ends its record", ok === "written" && !await unsettled(l, "mode", "y"));
}

// ── overlays and the cap (finding 5) ──
{
  const h = harness();
  h.write = () => Promise.reject(new Error("lost"));
  const { l } = lane(h);
  await l.setOption("plan", "x", budget());
  h.state.delete("plan"); h.changed?.();
  const r = await l.options(budget());
  check("an outstanding write on a removed option stays visible as unlisted", r.ok && JSON.stringify(r.data.unlisted) === JSON.stringify([{ id: "plan", value: "x" }]), r);
  const again = await l.setOption("plan", "y", budget());
  check("a second write to it still meets the outstanding record first (not not-found)", !again.ok && again.code === "failed-precondition" && again.detail?.value === "x", again);
  h.options = async () => ({ supported: false });
  const u = await l.options(budget());
  check("supported:false keeps the outstanding write visible as unlisted", u.ok && !u.data.supported && JSON.stringify(u.data.unlisted) === JSON.stringify([{ id: "plan", value: "x" }]), u);
}
{
  const h = harness();
  for (let i = 0; i < OPTION_RECORDS_MAX + 2; i++) h.state.set(`o${i}`, sel(`o${i}`, "x"));
  h.write = () => Promise.reject(new Error("lost"));
  const { l } = lane(h);
  for (let i = 0; i < OPTION_RECORDS_MAX; i++) await l.setOption(`o${i}`, "y", budget());
  const over = await l.setOption(`o${OPTION_RECORDS_MAX}`, "y", budget());
  check(`with ${OPTION_RECORDS_MAX} records, a new write is resource-exhausted/not-executed`, code(over) === "resource-exhausted/not-executed", over);
}
{
  // Reservation at admission: an active write plus waiting writes never exceed the cap.
  const g = gate();
  const h = harness();
  for (let i = 0; i < OPTION_RECORDS_MAX + 2; i++) h.state.set(`o${i}`, sel(`o${i}`, "x"));
  h.write = () => g.p;
  const { l } = lane(h);
  const pending = Array.from({ length: OPTION_RECORDS_MAX }, (_, i) => l.setOption(`o${i}`, "y", budget(60_000)));
  const over = await l.setOption(`o${OPTION_RECORDS_MAX}`, "y", budget(60_000));
  check("records are reserved at admission: the 17th concurrent write is refused before any is taken", code(over) === "resource-exhausted/not-executed", over);
  g.open(); await tick(OPTION_WRITE_MS * 20); await Promise.allSettled(pending);
}

// ── scheduling: one FIFO with set-model (finding 6) ──
{
  // The order is recorded inside each operation, where the lane runs it, not in the callers' callbacks.
  const g = gate();
  const h = harness();
  const order: string[] = [];
  h.write = async (id, value) => { await g.p; order.push("write"); const o = h.state.get(id)!; h.state.set(id, { ...o, value } as SessionOption); };
  const read = h.options!.bind(h);
  h.options = () => { order.push("read"); return read(); };
  const { l } = lane(h);
  const w = l.setOption("mode", "y", budget());
  const m = l.runExclusive(async () => { order.push("model"); return "m"; });
  const r = l.options(budget());
  await flush();
  check("while a write is active, set-model and reads wait behind it", order.length === 0, order);
  g.open(); await flush(); await Promise.all([w, m, r]);
  check("FIFO: the write and its read-back, then set-model, then the read", order.join(",") === "write,read,model,read", order);
}
{
  const g = gate();
  const h = harness();
  h.write = () => g.p;
  const { l } = lane(h);
  void l.setOption("mode", "y", budget());
  let modelRan = false;
  const m = l.runExclusive(async () => { modelRan = true; });
  await tick(OPTION_WRITE_MS);
  await m;
  check("a write silent for 10 s leaves the lane, so set-model waits at most 10 s", modelRan);
  g.open(); await flush();
}
{
  const g = gate();
  const h = harness();
  h.write = () => g.p;
  const { l } = lane(h);
  void l.setOption("mode", "y", budget());
  const late = l.setOption("plan", "x", budget(OPTION_WRITE_MIN_BUDGET_MS + 500));
  await tick(600);
  check("a waiting write whose budget falls under 11 s is refused unavailable/not-executed", code(await late) === "unavailable/not-executed");
  check("and its reservation is released", (await (async () => { g.open(); await flush(); return l.setOption("plan", "z", budget()); })()).ok);
}

// ── attachment (finding 6: stop and rebind) ──
{
  const g = gate();
  const h = harness();
  h.write = () => g.p;
  const l = new OptionLane({ runtime: RT, now });
  const d1 = l.attach(h);
  const active = l.setOption("mode", "y", budget());
  const waiting = l.options(budget());
  const d2 = l.attach(h);
  d1();
  check("one of two endpoints detached: the lane keeps admitting", (await Promise.race([waiting.then(() => "settled"), flush().then(() => "pending")])) === "pending");
  d2();
  check("the last detach refuses what waits", code(await waiting) === "unavailable/not-executed");
  check("and admits nothing new", code(await l.options(budget())) === "unavailable/not-executed");
  g.open();
  const settledActive = await active;
  check("an active write keeps its native call after the last detach and settles by it", settledActive.ok, settledActive);
}
{
  // A write waiting behind a model switch when the last serve detaches is refused, and never reaches
  // the harness, also when its turn would come before its deadline.
  const h = harness();
  let writes = 0;
  const inner = h.write;
  h.write = (id, value) => { writes++; return inner(id, value); };
  const l = new OptionLane({ runtime: RT, now });
  const detach = l.attach(h);
  const g = gate();
  const model = l.runExclusive(() => g.p);
  const waitingWrite = l.setOption("mode", "y", budget());
  detach();
  g.open(); await model; await flush();
  check("a write still waiting when the serve detaches is refused, nothing written", code(await waitingWrite) === "unavailable/not-executed" && writes === 0, writes);
}

// ── one lane per runtime, shared by its serves ──
{
  const g = gate();
  const h = harness();
  h.write = () => g.p;
  const rt = `rt-opt-${Math.random().toString(36).slice(2)}`;
  const wrap = (): OptionDispatcher => ({ options: () => h.options!(), setOption: (id, v) => h.setOption!(id, v), watchOptions: (c) => h.watchOptions!(c) });
  const first = optionLaneFor(rt, { warn: () => {} });
  const d1 = first.attach(wrap());
  const w = first.setOption("mode", "y", budget());
  await tick(OPTION_WRITE_MS); // unknown, kept as unsettled
  check("a silent write leaves internal/unknown", code(await w) === "internal/unknown");
  d1();
  const again = optionLaneFor(rt, { warn: () => {} });
  const seen: number[] = [];
  const d2 = again.attach(wrap(), (s) => seen.push(s)); // a re-serve with a fresh wrapper
  const r = await again.options(budget());
  const listed = r.ok && r.data.supported ? r.data.options : [];
  check("a re-serve of one runtime is the same lane, and still shows the earlier serve's unsettled write", again === first && listed.some((o) => o.id === "mode" && o.unsettled === "y"), r);
  const blocked = await again.setOption("mode", "z", budget());
  check("and refuses another write to that setting", code(blocked) === "failed-precondition/not-executed", blocked);
  g.open(); await flush();
  check("the late answer moves seq for the new serve's presence", seen.length > 0, seen);
  const other = optionLaneFor(`${rt}-other`, { warn: () => {} });
  check("another runtime is another lane", other !== first);
  d2();
}

// ── the client reader rule (finding 7) ──
{
  const v = new OptionView();
  const gen = v.select();
  const mk = (runtime: string, seq: number): OptionsOutput => ({ supported: true, runtime: { id: runtime, startedAt: 1 }, seq, options: [] });
  check("with no presence pin, a reply is not taken", !v.take(mk("R1", 1), gen));
  v.presence({ runtime: "R1", seq: 3 });
  check("presence shows R1@3: dirty", v.dirty);
  check("a reply from R1@3 is taken and the list is clean", v.take(mk("R1", 3), gen) && !v.dirty);
  v.presence({ runtime: "R2", seq: 1 });
  check("presence moved to R2: the R1 list is dropped and an R1 reply is not taken", v.current === undefined && !v.take(mk("R1", 4), gen));
  check("an R2 reply is taken", v.take(mk("R2", 1), gen));
  check("a reply below the highest taken seq is dropped", !v.take(mk("R2", 0), gen));
  v.presence({ runtime: "R2", seq: 2 });
  v.failed("timeout");
  check("a failed read keeps the list, stale, never empty", v.current !== undefined && v.dirty && v.failedRead === "timeout");
  const gen2 = v.select();
  v.presence({ runtime: "R2", seq: 2 });
  check("A to B to A: a reply to a request from the earlier selection is dropped", !v.take(mk("R2", 2), gen) && v.take(mk("R2", 2), gen2));
}

// ── the R10 cold read's findings ──
{
  // Finding 9: a model switch the harness never answers leaves the lane at 10 s; it still answers its
  // own caller later.
  const h = harness();
  const { l } = lane(h);
  const g = gate();
  let modelDone = false;
  const m = l.runExclusive(() => g.p.then(() => { modelDone = true; return "late"; }));
  const r = l.options(budget(OPTION_WRITE_MS + 2_000));
  await tick(OPTION_WRITE_MS - 1);
  check("R10-9 before 10 s, a read waits behind a silent model switch", (await Promise.race([r.then(() => "settled"), flush().then(() => "pending")])) === "pending");
  await tick(1);
  const read = await Promise.race([r, flush().then(() => "still waiting" as const)]);
  check("R10-9 at 10 s the silent switch leaves the lane and the read is answered", read !== "still waiting" && read.ok, read);
  g.open(); await flush();
  await r;
  check("R10-9 the switch still answers its own caller when the harness does", modelDone && (await m) === "late");
}
{
  // Finding 2: the serve's signal aborts while a write waits behind a model switch; the write is never sent.
  const h = harness();
  let writes = 0;
  const inner = h.write;
  h.write = (id, v) => { writes++; return inner(id, v); };
  const { l } = lane(h);
  const g = gate();
  const model = l.runExclusive(() => g.p);
  const ac = new AbortController();
  const w = l.setOption("mode", "y", budget(), false, ac.signal);
  const rd = l.options(budget(), false, ac.signal);
  ac.abort();
  g.open(); await model; await flush();
  check("R10-2 a write waiting when the serve's signal aborts is refused unavailable/not-executed, nothing sent", code(await w) === "unavailable/not-executed" && writes === 0, writes);
  check("R10-2 a read waiting when the serve's signal aborts is refused unavailable/not-executed", code(await rd) === "unavailable/not-executed");
  check("R10-2 a request arriving with the signal already aborted is refused", code(await l.setOption("mode", "y", budget(), false, ac.signal)) === "unavailable/not-executed" && writes === 0);
}
{
  // Finding 3: the connector stops serving settings while a read and a write wait.
  const h = harness();
  let writes = 0, reads0 = 0;
  const inner = h.write;
  h.write = (id, v) => { writes++; return inner(id, v); };
  let cause: string | undefined;
  h.unsupported = () => cause;
  const { l } = lane(h);
  const g = gate();
  const model = l.runExclusive(() => g.p);
  const rd = l.options(budget());
  const w = l.setOption("mode", "y", budget());
  reads0 = h.reads;
  cause = "adapter paused";
  g.open(); await model; await flush();
  check("R10-3 a queued read whose connector stopped serving settings is refused unimplemented/not-executed, not read", code(await rd) === "unimplemented/not-executed" && h.reads === reads0, h.reads - reads0);
  check("R10-3 a queued write likewise, and never sent", code(await w) === "unimplemented/not-executed" && writes === 0, writes);
  cause = undefined;
  check("R10-3 its reservation is released: the same setting is admitted again", (await l.setOption("mode", "y", budget())).ok);
}
{
  // Finding 5: a change during a read moves seq; the reply names the list it carries.
  const h = harness();
  const { l } = lane(h);
  const first = await l.options(budget());
  const g = gate();
  const realOptions = h.options!.bind(h);
  let paused = true;
  h.options = async () => { if (paused) { paused = false; await g.p; } return realOptions(); };
  const r = l.options(budget());
  await flush();
  h.state.set("mode", sel("mode", "z"));
  h.changed?.();
  g.open();
  const second = await r;
  const seqOf = (a: OptionAnswer<OptionsOutput>) => (a.ok ? a.data.seq : -1);
  const modeOf = (a: OptionAnswer<OptionsOutput>) => (a.ok && a.data.supported ? a.data.options.find((o) => o.id === "mode")?.value : undefined);
  check("R10-5 a read during which the harness changed is answered with the new list under a new seq, never the old seq",
    first.ok && second.ok && modeOf(first) === "x" && modeOf(second) === "z" && seqOf(second) > seqOf(first), { first: [modeOf(first), seqOf(first)], second: [modeOf(second), seqOf(second)] });
  const third = await l.options(budget());
  check("R10-5 the next read carries the same list under the same seq", modeOf(third) === "z" && seqOf(third) === seqOf(second), [modeOf(third), seqOf(third)]);
}
{
  // Finding 5: a re-serve of the same runtime starts above every seq the earlier serve answered with.
  const h = harness();
  const l = new OptionLane({ runtime: RT, now });
  const d1 = l.attach(h);
  const before = await l.options(budget());
  d1();
  h.state.set("plan", sel("plan", "z")); // changed while nothing watched
  const d2 = l.attach(harness());
  const after = await l.options(budget());
  check("R10-5 after a re-serve, the first read's seq is above the last one before it", before.ok && after.ok && after.data.seq > before.data.seq, [before.ok && before.data.seq, after.ok && after.data.seq]);
  d2();
}
{
  // Finding 6: a setting whose type changes under the same id keeps its unsettled attempt visible.
  const h = harness();
  h.write = () => new Promise<void>(() => {});
  const { l } = lane(h);
  void l.setOption("mode", "y", budget());
  await tick(OPTION_WRITE_MS);
  h.state.set("mode", { id: "mode", name: "MODE", type: "boolean", applies: "now", value: true });
  const r = await l.options(budget());
  const out = r.ok ? r.data : undefined;
  check("R10-6 the attempt stays in unlisted when its setting is now a boolean, and the boolean carries no unsettled",
    out !== undefined && JSON.stringify(out.unlisted) === JSON.stringify([{ id: "mode", value: "y" }])
    && out.supported && out.options.find((o) => o.id === "mode")?.unsettled === undefined, out);
}
{
  // Finding 7: a connector that supplies unlisted (or anything beside supported and options) breaks the contract.
  const h = harness();
  const real = h.options!.bind(h);
  h.options = async () => ({ ...(await real()), unlisted: [{ id: "x", value: "forged" }] } as unknown as OptionRead);
  const { l } = lane(h);
  const r = await l.options(budget());
  check("R10-7 a read carrying unlisted is internal/not-executed", code(r) === "internal/not-executed", r);
  h.options = async () => ({ supported: false, extra: 1 } as unknown as OptionRead);
  check("R10-7 an unsupported read with an extra field is internal/not-executed", code(await l.options(budget())) === "internal/not-executed");
}
{
  // Finding 8: the harness confirms, then the read-back is malformed: internal/executed, answered at once.
  const h = harness();
  const { l } = lane(h);
  let reads = 0;
  const real = h.options!.bind(h);
  h.options = async () => (++reads >= 1 ? (null as unknown as OptionRead) : real());
  const started = now();
  const w = await l.setOption("mode", "y", budget());
  check("R10-8 a confirmed write with a null read-back answers internal/executed", code(w) === "internal/executed", w);
  check("R10-8 and answers at once, not at the deadline", now() - started < 1_000, now() - started);
}

// ── the randomized lane model ──
{
  mock.timers.reset();
  let seed = 9001;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]!;
  let violations = 0;
  const RUNS = 300;
  for (let run = 0; run < RUNS; run++) {
    let clock = 0;
    const callbacks: { due: number; fn: () => void }[] = [];
    const later = (due: number, fn: () => void) => callbacks.push({ due, fn });
    const origSetTimeout = globalThis.setTimeout;
    (globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms: number) => { later(clock + Math.max(0, ms), fn); return { unref() {} }; }) as unknown;
    const h = harness();
    h.state = new Map([["a", sel("a", "x")], ["b", sel("b", "y")]]);
    const applied = new Map<number, boolean>();
    let writeSeq = 0;
    h.options = () => new Promise<OptionRead>((res) => { const snap = [...h.state.values()].map((o) => ({ ...o })); later(clock + Math.floor(rnd() * 3000), () => res({ supported: true, options: snap })); });
    const origSet = h.setOption!.bind(h);
    h.setOption = (id, value) => {
      const n = ++writeSeq;
      const pre = h.state.get(id);
      if (!pre || (pre.type === "select" && !pre.choices.some((c) => c.value === value)) || pre.locked !== undefined) return origSet(id, value);
      const kind = pick(["ack", "ack", "refuse", "err-applied", "err-not", "silent-applied", "late-ack"]);
      const d = Math.floor(rnd() * 9000);
      const apply = () => { const o = h.state.get(id); if (o) { h.state.set(id, { ...o, value } as SessionOption); h.changed?.(); } applied.set(n, true); };
      (h as unknown as { lastWrite: number }).lastWrite = n;
      return new Promise<void>((res, rej) => {
        if (kind === "ack") later(clock + d, () => { apply(); res(); });
        if (kind === "late-ack") later(clock + OPTION_WRITE_MS + 1 + d, () => { apply(); res(); });
        if (kind === "refuse") later(clock + d, () => rej(new OptionRefused("no")));
        if (kind === "err-applied") later(clock + d, () => { apply(); rej(new Error("lost reply")); });
        if (kind === "err-not") later(clock + d, () => rej(new Error("transport")));
        if (kind === "silent-applied") later(clock + d, () => apply());
      });
    };
    const l = new OptionLane({ runtime: RT, now: () => clock });
    l.attach(h);
    const outcomes: { answer: OptionAnswer<unknown>; n: () => number }[] = [];
    const steps = 10 + Math.floor(rnd() * 25);
    for (let i = 0; i < steps; i++) {
      const t = Math.floor(rnd() * 40_000), r = rnd();
      if (r < 0.15) later(t, () => { const id = pick(["a", "b"]); const o = h.state.get(id); if (o) { h.state.set(id, { ...o, value: pick(["x", "y", "z"]) } as SessionOption); h.changed?.(); } });
      else if (r < 0.2) later(t, () => { const id = pick(["a", "b", "c"]); if (h.state.has(id) && h.state.size > 1) h.state.delete(id); else h.state.set(id, sel(id, "x")); h.changed?.(); });
      else if (r < 0.25) later(t, () => { const id = pick(["a", "b"]); const o = h.state.get(id); if (o) { h.state.set(id, o.locked ? sel(id, o.value as string) : sel(id, o.value as string, { locked: "fixed" })); h.changed?.(); } });
      else if (r < 0.65) later(t, () => {
        const before = writeSeq;
        void l.setOption(pick(["a", "b", "c"]), pick(["x", "y", "z", "w"]), { deadlineMs: 9_000 + Math.floor(rnd() * 21_000), receivedAt: clock }).then((answer) => outcomes.push({ answer, n: () => (writeSeq > before ? before + 1 : -1) }));
      });
      else later(t, () => void l.options({ deadlineMs: 500 + Math.floor(rnd() * 20_000), receivedAt: clock }));
    }
    let guard = 0;
    while (callbacks.length && guard++ < 50_000) {
      callbacks.sort((x, y) => x.due - y.due);
      if (callbacks[0]!.due > clock) clock = callbacks[0]!.due;
      const ready = callbacks.filter((c) => c.due <= clock);
      for (const c of ready) callbacks.splice(callbacks.indexOf(c), 1);
      for (let i = ready.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [ready[i], ready[j]] = [ready[j]!, ready[i]!]; }
      for (const c of ready) { c.fn(); await flush(); }
    }
    for (const { answer } of outcomes) {
      if (answer.ok && (answer.data as { written?: string }).written === undefined) violations++;
      if (!answer.ok && answer.detail && answer.detail.kind !== OPTION_UNSETTLED_DETAIL) violations++;
      if (!answer.ok && answer.outcome === "not-executed" && answer.code === "internal") violations++;
    }
    if ((l as unknown as { records: Map<string, unknown> }).records.size > OPTION_RECORDS_MAX) violations++;
    // A final read at quiescence equals the harness, with only the lane's own overlays added.
    const final = l.options({ deadlineMs: 30_000, receivedAt: clock });
    while (callbacks.length && guard++ < 60_000) {
      callbacks.sort((x, y) => x.due - y.due);
      if (callbacks[0]!.due > clock) clock = callbacks[0]!.due;
      const ready = callbacks.filter((c) => c.due <= clock);
      for (const c of ready) callbacks.splice(callbacks.indexOf(c), 1);
      for (const c of ready) { c.fn(); await flush(); }
    }
    const f = await final;
    (globalThis as { setTimeout: unknown }).setTimeout = origSetTimeout;
    if (!f.ok || !f.data.supported) { violations++; continue; }
    const plain = f.data.options.map(({ unsettled: _u, ...o }) => o);
    if (JSON.stringify(plain) !== JSON.stringify([...h.state.values()])) violations++;
  }
  check(`the randomized lane model: ${RUNS} runs, no invariant broken`, violations === 0, violations);
}

finish();
