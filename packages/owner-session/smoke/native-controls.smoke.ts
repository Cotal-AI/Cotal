/**
 * The revision 11 native controls reader (SPEC 13.22 `native-controls`, `native-action`,
 * `native-action-state`), pure and over a fake transport:
 *
 *  - the reducer: a view is the pages of one revision, contiguous from the first; a next page of
 *    another revision or one that repeats a row is refused and the view must be read from its first
 *    page; a cursor older than 120 s on the monotonic clock is not sent; a page that breaks the row
 *    rules or names another runtime is refused; a settled action state never changes; a sign-in's link
 *    never reaches the state a UI draws, and past its expiry reads `unknown`; a preview past its expiry
 *    is marked expired; a state an action cannot answer reads `unknown`;
 *  - the session: every call is pinned to the process presence shows and carries its `runtimeId`;
 *    paging; a refused or expired cursor; a stale revision refused `not-executed` drops the action and
 *    reads the view again; a lost reply is kept as `unknown`, never sent again, and read back from the
 *    same process when the counter moves; process replacement drops the views and makes the old
 *    actions `gone` with nothing sent to the new process; two first-page reads that race keep the
 *    newer; a reconnect reads everything held again; an adapterless seat is refused before anything
 *    is sent; and two sessions over one seat see the same reads.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import type { NativeActionState, NativeRow } from "@cotal-ai/core/agent-contract";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { SessionFrame } from "../src/frames.js";
import { NativeView, type NativePage } from "../src/native.js";
import { NotServed, openSession } from "../src/session.js";
import { CallRefused, type CallAnswer, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "../src/transport.js";

const { check, finish } = createSuite();
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const UID = "u".repeat(26);
const RT1 = "rt1";
const RT2 = "rt2";
const rid = (s: string) => s.padEnd(16, "0");
const REV = (n: number) => `rev${n}`.padEnd(16, "x");
const CUR = (n: number) => `cursor${n}`.padEnd(24, "c");
const mcp = (n: number, offers: NativeRow["actions"] = [{ action: "mcp-reconnect", availability: "enabled" }]): NativeRow =>
  ({ id: rid(`mcp${n}`), title: `server ${n}`, scope: "project", origin: "configured", transport: "stdio", connection: "connected", actions: offers } as NativeRow);
const page = (runtime: string, revision: string, items: NativeRow[], nextCursor?: string): NativePage =>
  ({ runtime: { id: runtime }, kind: "mcp", revision, items, ...(nextCursor ? { nextCursor } : {}) });

// ── the reducer ──
console.log("the reducer");
{
  let wall = 1_000_000;
  let mono = 0;
  const v = new NativeView(() => wall, () => mono);
  const pin1: ProcessPin = { uid: UID, runtimeId: RT1 };
  v.presence(pin1, 1);
  const t1 = v.beginFirst(RT1, "mcp", undefined, 2);
  check("a first page is taken", v.takePage(page(RT1, REV(1), [mcp(0), mcp(1)], CUR(1)), t1) === undefined && v.panel("mcp")?.items.length === 2 && v.panel("mcp")?.more === true);
  const n1 = v.beginNext("mcp");
  check("the next page is asked for with the cursor of the last page held", "cursor" in n1 && n1.cursor === CUR(1), n1);
  const t2 = (n1 as { ticket: Parameters<NativeView["takePage"]>[1] }).ticket;
  check("a next page under the same revision joins the view, contiguous", v.takePage(page(RT1, REV(1), [mcp(2), mcp(3)], CUR(2)), t2) === undefined
    && same(v.panel("mcp")?.items.map((r) => r.id), [0, 1, 2, 3].map((n) => rid(`mcp${n}`))));
  const n2 = v.beginNext("mcp") as { ticket: Parameters<NativeView["takePage"]>[1] };
  const other = v.takePage(page(RT1, REV(2), [mcp(4)]), n2.ticket);
  check("a next page of another revision is refused, the rows held stay, and the view must be read from its first page",
    other !== undefined && v.panel("mcp")?.items.length === 4 && v.panel("mcp")?.restart === true && v.panel("mcp")?.more === false, { other, panel: v.panel("mcp") });
  check("...and no next page may be asked for", "refused" in v.beginNext("mcp"));

  const t3 = v.beginFirst(RT1, "mcp", undefined, 2);
  v.takePage(page(RT1, REV(3), [mcp(0), mcp(1)], CUR(3)), t3);
  const n3 = v.beginNext("mcp") as { ticket: Parameters<NativeView["takePage"]>[1] };
  const dup = v.takePage(page(RT1, REV(3), [mcp(1), mcp(2)]), n3.ticket);
  check("a next page that repeats a row held is refused and restarts the view", dup !== undefined && v.panel("mcp")?.restart === true && v.panel("mcp")?.items.length === 2, dup);

  const t4 = v.beginFirst(RT1, "mcp", undefined, 2);
  v.takePage(page(RT1, REV(4), [mcp(0), mcp(1)], CUR(4)), t4);
  mono += 120_000;
  const expired = v.beginNext("mcp");
  check("a cursor 120 s old on the monotonic clock is not sent, and the view must be read again", "refused" in expired && v.panel("mcp")?.restart === true, expired);
  mono -= 120_000;

  const t5 = v.beginFirst(RT1, "mcp", undefined, 2);
  check("a page from another runtime is refused", v.takePage(page(RT2, REV(5), [mcp(0)]), t5) !== undefined);
  const broken = { ...mcp(0), actions: [{ action: "task-stop", availability: "enabled" }] } as NativeRow;
  check("a page whose row breaks the row rules is refused", v.takePage(page(RT1, REV(5), [broken]), t5)?.includes("not a mcp action") === true);
  check("a page with a row listed twice is refused", v.takePage(page(RT1, REV(5), [mcp(0), mcp(0)]), t5)?.includes("twice") === true);
  check("a page over its limit is refused", v.takePage(page(RT1, REV(5), [mcp(0), mcp(1), mcp(2)]), t5)?.includes("over the limit") === true);

  // Two first-page reads that race: only the newer one installs.
  const older = v.beginFirst(RT1, "mcp", undefined, 2);
  const newer = v.beginFirst(RT1, "mcp", undefined, 2);
  v.takePage(page(RT1, REV(7), [mcp(7)]), newer);
  check("a first page whose read a newer one overtook is not taken", v.takePage(page(RT1, REV(6), [mcp(6)]), older) !== undefined && v.panel("mcp")?.revision === REV(7));

  // Actions.
  const offered = v.offer("mcp-reconnect", rid("mcp7"), pin1);
  check("an action offered enabled on a held row is sent under that view's revision", same(offered, { revision: REV(7) }));
  check("an action not offered is refused before anything is sent", "refused" in v.offer("mcp-disable", rid("mcp7"), pin1));
  check("an action on another process's view is refused", "refused" in v.offer("mcp-reconnect", rid("mcp7"), { uid: UID, runtimeId: RT2 }));
  const locked = v.beginFirst(RT1, "mcp", undefined, 2);
  v.takePage(page(RT1, REV(8), [mcp(8, [{ action: "mcp-reconnect", availability: "locked", reason: "managed by the launcher" }])]), locked);
  check("an action offered locked is refused with its reason", (v.offer("mcp-reconnect", rid("mcp8"), pin1) as { refused: string }).refused.includes("managed by the launcher"));

  v.sent({ key: "k1".padEnd(20, "k"), action: "mcp-reconnect", resourceId: rid("mcp8"), process: pin1 });
  check("an action is unknown until the agent answers", v.held("k1".padEnd(20, "k"))?.state.status === "unknown");
  v.observe("k1".padEnd(20, "k"), { status: "applied" });
  v.observe("k1".padEnd(20, "k"), { status: "applying" });
  check("a settled state never changes again", v.held("k1".padEnd(20, "k"))?.state.status === "applied");
  v.sent({ key: "k2".padEnd(20, "k"), action: "mcp-reconnect", resourceId: rid("mcp8"), process: pin1 });
  v.observe("k2".padEnd(20, "k"), { status: "authorizing", url: "https://auth.example/x", expiresAt: new Date(wall + 1000).toISOString() });
  check("a state an action cannot answer (authorizing for a reconnect) reads unknown", v.held("k2".padEnd(20, "k"))?.state.status === "unknown");
  const url = "https://auth.example/login?state=abc";
  v.sent({ key: "k3".padEnd(20, "k"), action: "mcp-sign-in", resourceId: rid("mcp8"), process: pin1 });
  const signIn = v.observe("k3".padEnd(20, "k"), { status: "authorizing", url, expiresAt: new Date(wall + 60_000).toISOString() });
  check("a sign-in's read carries its link", signIn?.state.status === "authorizing" && (signIn.state as { url: string }).url === url);
  check("...and the state a UI draws carries its expiry and never its link", !JSON.stringify(v.state()).includes("auth.example") && v.state().actions.some((a) => a.state.status === "authorizing"));
  const reread = v.observe("k3".padEnd(20, "k"), { status: "applying" });
  check("a later read that answers applying keeps the link the reader holds; a settled answer still settles it",
    reread?.state.status === "authorizing" && (reread.state as { url: string }).url === url);
  v.sent({ key: "k5".padEnd(20, "k"), action: "mcp-sign-in", resourceId: rid("mcp8"), process: pin1 });
  v.observe("k5".padEnd(20, "k"), { status: "authorizing", url, expiresAt: new Date(wall + 60_000).toISOString() });
  v.observe("k5".padEnd(20, "k"), { status: "applying" });
  check("(control) the applied answer settles the held sign-in", v.observe("k5".padEnd(20, "k"), { status: "applied" })?.state.status === "applied");
  wall += 60_000;
  check("past its expiry the sign-in reads unknown and its link is gone from memory", v.held("k3".padEnd(20, "k"))?.state.status === "unknown" && !JSON.stringify(v.held("k3".padEnd(20, "k"))).includes("auth.example"));
  v.sent({ key: "k4".padEnd(20, "k"), action: "checkpoint-preview", resourceId: rid("cp"), process: pin1 });
  v.observe("k4".padEnd(20, "k"), { status: "preview", restorable: true, expiresAt: new Date(wall + 1000).toISOString() });
  check("a live preview is not expired", v.held("k4".padEnd(20, "k"))?.expired === undefined);
  wall += 1000;
  check("a preview past its expiry is marked expired", v.held("k4".padEnd(20, "k"))?.expired === true);

  v.sent({ key: "k5".padEnd(20, "k"), action: "mcp-reconnect", resourceId: rid("mcp8"), process: pin1 });
  v.observe("k5".padEnd(20, "k"), { status: "applying" });
  v.presence({ uid: UID, runtimeId: RT2 }, 1);
  check("another runtime drops every view", v.state().panels.length === 0 && v.state().catalog === undefined);
  check("...the old process's open action becomes gone and reads unknown", v.held("k5".padEnd(20, "k"))?.gone === true && v.held("k5".padEnd(20, "k"))?.state.status === "unknown");
  check("...a settled one keeps its state, marked gone", v.held("k1".padEnd(20, "k"))?.gone === true && v.held("k1".padEnd(20, "k"))?.state.status === "applied");
  check("...and no open key of the old process is left to read", !v.openKeys().includes("k5".padEnd(20, "k")));
}

// ── a fake seat ──
type Answer = (args: Record<string, unknown>, pin: ProcessPin) => unknown | Promise<unknown>;
class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence | undefined;
  calls: { command: string; args: Record<string, unknown>; pin?: ProcessPin }[] = [];
  answers = new Map<string, Answer>();
  private presenceListeners = new Set<() => void>();
  private reconnectListeners = new Set<() => void>();
  async call(command: string, args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    this.calls.push({ command, args, ...(pin ? { pin } : {}) });
    const answer = this.answers.get(command);
    if (!answer) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: await answer(args, pin!), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(onChange: () => void) { this.presenceListeners.add(onChange); return () => void this.presenceListeners.delete(onChange); }
  watchReconnect(onReconnect: () => void) { this.reconnectListeners.add(onReconnect); return () => void this.reconnectListeners.delete(onReconnect); }
  frames(_onFrame: (f: SessionFrame) => void) { return () => {}; }
  async history(): Promise<{ events: RailRead; payloads: RailRead }> { return { events: { frames: [] }, payloads: { frames: [] } }; }
  setPresence(p: SeatPresence | undefined) { this.presenceNow = p; for (const l of this.presenceListeners) l(); }
  reconnect() { for (const l of this.reconnectListeners) l(); }
  native() { return this.calls.filter((c) => c.command.startsWith("native")); }
}
const at = (runtime: string, seq: number, native = true): SeatPresence => ({
  status: "idle", lifecycleUid: UID, runtime: { id: runtime },
  agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, nativeControls: native, nativeActions: native },
  ...(native ? { nativeControls: { seq } } : {}),
} as SeatPresence);

/** A scripted harness behind the seat: five MCP rows paged by position, one revision per snapshot. */
function scripted(seat: FakeSeat) {
  const h = { snapshot: 1, acted: [] as Record<string, unknown>[], next: undefined as Answer | undefined, states: new Map<string, NativeActionState>() };
  seat.answers.set("native-controls", (args, pin) => {
    const runtime = { id: pin.runtimeId, startedAt: 1 };
    if (args.kind === "catalog") return { runtime, kind: "catalog", revision: REV(90), items: [{ kind: "mcp", writable: true }] };
    const all = [0, 1, 2, 3, 4].map((n) => mcp(n));
    const limit = (args.limit as number | undefined) ?? 2;
    const start = typeof args.cursor === "string" ? Number(args.cursor.slice(6, 7)) : 0;
    const next = start + limit < all.length ? CUR(start + limit) : undefined;
    return { runtime, kind: "mcp", revision: REV(h.snapshot), items: all.slice(start, start + limit), ...(next ? { nextCursor: next } : {}) };
  });
  seat.answers.set("native-action", (args, pin) => {
    h.acted.push(args);
    if (h.next) return h.next(args, pin);
    h.states.set(args.key as string, { status: "applied" });
    return { runtime: { id: pin.runtimeId, startedAt: 1 }, key: args.key, state: { status: "applied" } };
  });
  seat.answers.set("native-action-state", (args, pin) => {
    const s = h.states.get(args.key as string);
    if (!s) throw new CallRefused("this runtime holds no action under that key", "not-found", "not-executed", pin);
    return { runtime: { id: pin.runtimeId, startedAt: 1 }, key: args.key, state: s };
  });
  return h;
}

// ── the session: pinning and paging ──
console.log("\nthe session: pinning and paging");
{
  const seat = new FakeSeat();
  seat.presenceNow = at(RT1, 1);
  scripted(seat);
  const s = openSession(seat);
  await settle();
  check("opening a session reads no native control until asked", seat.native().length === 0);
  const cat = await s.readNativeControls("catalog");
  check("the catalog is read pinned to the process presence shows, with its runtimeId", same(cat.items, [{ kind: "mcp", writable: true }])
    && seat.native()[0]!.pin?.runtimeId === RT1 && seat.native()[0]!.args.runtimeId === RT1 && seat.native()[0]!.pin?.uid === UID);
  const p1 = await s.readNativeControls("mcp", { limit: 2 });
  const p2 = await s.readNativeControls("mcp", { next: true });
  const p3 = await s.readNativeControls("mcp", { next: true });
  check("three pages make one contiguous view of five rows under one revision", same(p3.items.map((r) => r.id), [0, 1, 2, 3, 4].map((n) => rid(`mcp${n}`))) && p1.revision === p3.revision && p3.more === false && p2.more === true);
  check("each next page was asked with the last cursor and no limit", same(seat.native().filter((c) => c.args.cursor).map((c) => [c.args.cursor, c.args.limit]), [[CUR(2), undefined], [CUR(4), undefined]]));
  check("state().native shows the catalog and the view", s.state().native.catalog?.items.length === 1 && s.state().native.panels[0]?.items.length === 5);
  await s.readNativeControls("mcp", { next: true }).then(() => check("a next page past the last is refused", false), () => check("a next page past the last is refused before anything is sent", seat.native().length === 4));
  await s.readNativeControls("history").then(() => check("a history read with no session is refused", false), () => check("a history read with no session is refused before anything is sent", seat.native().length === 4));
  s.close();
}

// ── an expired cursor ──
console.log("\nan expired cursor");
{
  const seat = new FakeSeat();
  seat.presenceNow = at(RT1, 1);
  scripted(seat);
  let mono = 0;
  const s = openSession(seat, { elapsed: () => mono });
  await s.readNativeControls("mcp", { limit: 2 });
  seat.answers.set("native-controls", (_a, pin) => { throw new CallRefused("the cursor expired or the view changed; read from the first page", "not-found", "not-executed", pin); });
  const refused = await s.readNativeControls("mcp", { next: true }).then(() => undefined, (e: Error) => e);
  check("a cursor the agent refused not-found rejects, the rows held stay, and the view must be read from its first page",
    refused instanceof CallRefused && s.state().native.panels[0]?.items.length === 2 && s.state().native.panels[0]?.restart === true, s.state().native.panels[0]);
  scripted(seat);
  await s.readNativeControls("mcp", { limit: 2 });
  const before = seat.native().length;
  mono += 120_001;
  const local = await s.readNativeControls("mcp", { next: true }).then(() => undefined, (e: Error) => e);
  check("a cursor 120 s old on the reader's clock is not sent at all", local instanceof Error && seat.native().length === before && s.state().native.panels[0]?.restart === true, { message: local?.message, sent: seat.native().length - before, panel: s.state().native.panels[0] });
  seat.answers.set("native-controls", (_a, pin) => { throw new CallRefused("the harness did not answer the read", "unavailable", "not-executed", pin); });
  await s.readNativeControls("mcp", { limit: 2 }).catch(() => {});
  check("a failed first-page read leaves the view held, marked stale, never empty", s.state().native.panels[0]?.items.length === 2 && s.state().native.panels[0]?.stale?.includes("did not answer") === true);
  s.close();
}

// ── a stale revision ──
console.log("\na stale revision");
{
  const seat = new FakeSeat();
  seat.presenceNow = at(RT1, 1);
  const h = scripted(seat);
  const s = openSession(seat);
  await s.readNativeControls("mcp", { limit: 2 });
  h.snapshot = 2;
  h.next = (_a, pin) => { throw new CallRefused(`revision ${REV(1)} is not the latest view of mcp; read it again`, "failed-precondition", "not-executed", pin); };
  const refused = await s.runNativeAction("mcp-reconnect", rid("mcp1")).then(() => undefined, (e: Error) => e);
  check("an action under a stale revision rejects as the agent refused it, not-executed", refused instanceof CallRefused && refused.code === "failed-precondition" && refused.outcome === "not-executed");
  check("...and keeps no record: nothing ran", s.state().native.actions.length === 0);
  check("...and it was sent under the revision the view held, with a key of the agent's grammar",
    h.acted[0]!.revision === REV(1) && /^[A-Za-z0-9_-]{16,64}$/.test(h.acted[0]!.key as string) && h.acted[0]!.runtimeId === RT1 && same(h.acted[0]!.args, {}));
  await settle();
  check("...and the view was read again, now at the new revision", s.state().native.panels[0]?.revision === REV(2), s.state().native.panels[0]?.revision);
  h.next = undefined;
  const ok = await s.runNativeAction("mcp-reconnect", rid("mcp1"));
  check("the action under the new revision applies", ok.state.status === "applied" && h.acted.length === 2);
  await s.runNativeAction("mcp-reconnect", rid("mcp9")).then(() => check("an action on a row the view does not hold is refused", false), () => check("an action on a row the view does not hold is refused before anything is sent", h.acted.length === 2));
  s.close();
}

// ── a lost reply ──
console.log("\na lost reply");
{
  const seat = new FakeSeat();
  seat.presenceNow = at(RT1, 1);
  const h = scripted(seat);
  const s = openSession(seat);
  await s.readNativeControls("mcp", { limit: 2 });
  h.next = (args) => { h.states.set(args.key as string, { status: "applying" }); throw new CallRefused("no reply before the deadline", "deadline-exceeded", "unknown"); };
  const lost = await s.runNativeAction("mcp-reconnect", rid("mcp0"));
  check("a reply lost after the hand-over resolves unknown, not a rejection", lost.state.status === "unknown" && lost.process.runtimeId === RT1);
  check("...and the action is kept as unknown", same(s.state().native.actions.map((a) => a.state.status), ["unknown"]));
  const read = await s.readNativeActionState(lost.key);
  check("reading its state asks the same process, with the same key", read.state.status === "applying" && seat.calls.at(-1)!.command === "native-action-state" && seat.calls.at(-1)!.pin?.runtimeId === RT1 && seat.calls.at(-1)!.args.key === lost.key);
  h.states.set(lost.key, { status: "applied" });
  seat.setPresence(at(RT1, 2));
  await settle();
  check("when the counter moves, the session reads it again and shows it applied", s.state().native.actions[0]?.state.status === "applied", s.state().native.actions);
  check("the action was never sent again", h.acted.length === 1);
  s.close();
}

// ── a reply that lands after the process was replaced, and process replacement ──
console.log("\nprocess replacement");
{
  const seat = new FakeSeat();
  seat.presenceNow = at(RT1, 1);
  const h = scripted(seat);
  const s = openSession(seat);
  await s.readNativeControls("catalog");
  await s.readNativeControls("mcp", { limit: 2 });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  h.next = async (args, pin) => { await gate; return { runtime: { id: pin.runtimeId, startedAt: 1 }, key: args.key, state: { status: "applying" } }; };
  const pending = s.runNativeAction("mcp-reconnect", rid("mcp0"));
  await settle();
  seat.setPresence(at(RT2, 1));
  await settle();
  release();
  const r = await pending;
  check("an action whose process was replaced while it was out is gone and unknown, not applying", r.gone === true && r.state.status === "unknown", r);
  check("the replacement drops the catalog and every view", s.state().native.catalog === undefined && s.state().native.panels.length === 0);
  const before = seat.calls.length;
  const again = await s.readNativeActionState(r.key);
  check("reading a gone action's state sends nothing, to either process", again.gone === true && seat.calls.length === before);
  await s.runNativeAction("mcp-reconnect", rid("mcp0")).then(() => check("an action on the old process's row is refused", false), () => check("an action on the old process's row is refused before anything is sent", seat.calls.length === before));
  const fresh = await s.readNativeControls("mcp", { limit: 2 });
  check("the new process's view reads pinned to it", fresh.runtime === RT2 && seat.calls.at(-1)!.pin?.runtimeId === RT2 && seat.calls.at(-1)!.args.runtimeId === RT2);
  check("no call of the session reached the new process with the old runtimeId", seat.calls.every((c) => c.pin?.runtimeId === c.args.runtimeId));
  s.close();
}

// ── a sign-in link stays out of state ──
console.log("\na sign-in");
{
  const seat = new FakeSeat();
  seat.presenceNow = at(RT1, 1);
  const h = scripted(seat);
  seat.answers.set("native-controls", (_a, pin) => ({ runtime: { id: pin.runtimeId, startedAt: 1 }, kind: "mcp", revision: REV(1),
    items: [mcp(0, [{ action: "mcp-sign-in", availability: "enabled" }])] }));
  let wall = Date.parse("2026-12-01T00:00:00.000Z");
  const s = openSession(seat, { now: () => wall });
  await s.readNativeControls("mcp");
  const URL = "https://auth.example/authorize?state=s3cr3t";
  h.next = (args, pin) => ({ runtime: { id: pin.runtimeId, startedAt: 1 }, key: args.key, state: { status: "authorizing", url: URL, expiresAt: new Date(wall + 300_000).toISOString() } });
  const seen: string[] = [];
  s.subscribe((st) => seen.push(JSON.stringify(st)));
  const r = await s.runNativeAction("mcp-sign-in", rid("mcp0"));
  check("the sign-in's reply hands its link to the caller", r.state.status === "authorizing" && (r.state as { url: string }).url === URL);
  check("no state the session published carries the link", seen.length > 0 && seen.every((x) => !x.includes("s3cr3t")) && !JSON.stringify(s.state()).includes("s3cr3t"));
  wall += 300_000;
  const after = await s.readNativeActionState(r.key).catch(() => s.state().native.actions[0]);
  check("past its expiry it reads unknown and the link is gone", !JSON.stringify(after).includes("s3cr3t") && s.state().native.actions[0]?.state.status === "unknown", after);
  s.close();
}

// ── a reconnect, two sessions, an adapterless seat ──
console.log("\nreconnect, two sessions, an adapterless seat");
{
  const seat = new FakeSeat();
  seat.presenceNow = at(RT1, 1);
  const h = scripted(seat);
  const a = openSession(seat);
  const b = openSession(seat);
  await a.readNativeControls("mcp", { limit: 2 });
  await b.readNativeControls("mcp", { limit: 2 });
  check("two sessions over one seat read the same view", same(a.state().native.panels, b.state().native.panels));
  h.snapshot = 3;
  await a.runNativeAction("mcp-reconnect", rid("mcp0"));
  seat.setPresence(at(RT1, 2));
  await settle();
  check("after one session's action moves the counter, both read the new revision", a.state().native.panels[0]?.revision === REV(3) && b.state().native.panels[0]?.revision === REV(3));
  check("...and the other session shows no action it did not send", b.state().native.actions.length === 0 && a.state().native.actions.length === 1);
  const reads = seat.native().filter((c) => c.command === "native-controls").length;
  seat.reconnect();
  await settle();
  check("a reconnect reads every view held again, presence unchanged", seat.native().filter((c) => c.command === "native-controls").length > reads);
  a.close();
  b.close();

  const plain = new FakeSeat();
  plain.presenceNow = at(RT1, 0, false);
  scripted(plain);
  const p = openSession(plain);
  const refusals = await Promise.all([
    p.readNativeControls("catalog").then(() => undefined, (e: Error) => e),
    p.readNativeControls("mcp").then(() => undefined, (e: Error) => e),
    p.runNativeAction("task-stop", rid("t")).then(() => undefined, (e: Error) => e),
  ]);
  check("a seat that serves no native controls is refused NotServed before anything is sent", refusals.every((e) => e instanceof NotServed) && plain.native().length === 0, refusals.map((e) => e?.message));
  check("...and its state shows no native controls", same(p.state().native, { panels: [], actions: [] }));
  p.close();

  const unimpl = new FakeSeat();
  unimpl.presenceNow = at(RT1, 1);
  const u = openSession(unimpl);
  const e = await u.readNativeControls("catalog").then(() => undefined, (x: Error) => x);
  check("a seat whose presence claims native controls but answers unimplemented: the read rejects with that refusal, and nothing shows", e instanceof CallRefused && e.code === "unimplemented" && u.state().native.catalog === undefined);
  u.close();
}

finish();
