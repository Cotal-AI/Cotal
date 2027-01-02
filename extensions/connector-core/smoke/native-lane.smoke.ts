/**
 * The native lane (SPEC 13.22, revision 11) against a fake dispatcher, with fake timers, and the
 * revision 11 schemas on their own. No broker: the auth matrix, old digests and old clients, the
 * adapterless seat and the open mesh run on a real broker in `pnpm smoke:native-controls:auth`.
 *
 * Cells: every closed schema refuses an extra field at every level, every action's args are closed,
 * history needs `resourceId` and catalog refuses paging; worst-case rows (every field at its longest,
 * four-byte UTF-8, JSON-escaped control-free text) fit the per-row and per-reply bounds the SPEC
 * states; the row rules the schema cannot say are refused as a connector fault; presence flags follow
 * authentication, kinds and actions; catalog lists served kinds in fixed order with `writable`;
 * paging binds a cursor to its view, page size and kind and expires it after 120 s; a native change
 * makes every revision stale and forgets every cursor; an action on a stale revision, an absent row,
 * an unoffered or locked action, a bad setting value or a dead preview is refused before the harness
 * is asked and binds no key; the action-state lifecycle (`applied`, `refused`, `applying` then
 * settled, `unknown` after the 10 s bound with a late outcome, a lost reply read back with
 * `native-action-state`, the same envelope answered again, a new envelope and other coordinates
 * refused); one slot per runtime, never freed by a timeout; a sign-in link checked, capped at five
 * minutes and gone after it; a preview gating restore; 256 records and no silent eviction; another
 * runtime never sees a key; the agent itself is refused.
 *
 * Run: pnpm smoke:native-lane
 */
import { mock } from "node:test";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  AGENT_CONTRACTS, AGENT_NATIVE_ACTIONS, AGENT_NATIVE_ACTION_KINDS, AGENT_NATIVE_KINDS, AGENT_NATIVE_LIMIT_MAX, AGENT_NATIVE_REPLY_MAX_BYTES,
  AGENT_NATIVE_ROW_MAX_BYTES, nativeRowDefect,
  type NativeActionInput, type NativeActionName, type NativeControlsOutput, type NativeKind, type NativeRow,
} from "@cotal-ai/core";
import {
  NATIVE_HARNESS_MS, NativeLane, NativeRefused, nativeFlags, urlFault,
  type NativeActRequest, type NativeActResult, type NativeAnswer, type NativeDispatcher, type NativeReadPage, type NativeReadQuery, type NativeSettlement,
} from "../src/native-lane.js";
import { nativeLaneFor } from "../src/agent-native.js";

const { check, finish } = createSuite();
mock.timers.enable({ apis: ["setTimeout", "Date"] });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const tick = async (ms: number) => { mock.timers.tick(ms); await flush(); };
const RID = "r".repeat(36);
const RT = { id: RID, startedAt: 1 };
const budget = (deadlineMs = 25_000) => ({ deadlineMs, receivedAt: performance.now() });
let envelopes = 0;
const OWNER_WEB = `u_${"a".repeat(26)}.web.${"w".repeat(26)}`;
const caller = (extra: Partial<{ self: boolean; caller: string; envelopeId: string; runtimeId: string; fits: (d: unknown) => boolean }> = {}) =>
  ({ self: false, caller: OWNER_WEB, envelopeId: `env${++envelopes}`, runtimeId: RID, ...extra });
const verdict = (a: NativeAnswer<unknown>) => (a.ok ? "ok" : `${a.code}/${a.outcome}`);
const status = (a: NativeAnswer<{ state: { status: string } }>) => (a.ok ? a.data.state.status : `${a.code}/${a.outcome}`);
const id = (s: string) => s.padEnd(16, "0");
const key = (n: number) => `key${String(n).padStart(13, "0")}`;
const validIn = (cmd: "native-controls" | "native-action" | "native-action-state", v: unknown) => AGENT_CONTRACTS[cmd].input.validate(v);
const validOut = (cmd: "native-controls" | "native-action" | "native-action-state", v: unknown) => AGENT_CONTRACTS[cmd].output.validate(v);
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

// ── a fake harness ──
interface Fake extends NativeDispatcher {
  rows: Map<NativeKind, NativeRow[]>;
  snapshot: number;
  acted: NativeActRequest[];
  next?: (r: NativeActRequest, settle: (o: NativeSettlement) => void) => Promise<NativeActResult>;
  changed?: () => void;
  readFails?: boolean;
  cause?: string;
}
const mcpRow = (n: string, actions: NativeRow["actions"] = [{ action: "mcp-reconnect", availability: "enabled" }, { action: "mcp-disable", availability: "locked", reason: "managed by the launcher" }]): NativeRow =>
  ({ id: id(`mcp${n}`), title: `server ${n}`, scope: "project", actions, origin: "configured", transport: "stdio", connection: "connected", tools: 3 }) as NativeRow;
function fake(kinds: NativeKind[] = ["mcp", "sessions", "history", "checkpoints", "accounts", "settings"], actions: NativeActionName[] = ["mcp-reconnect", "mcp-disable", "mcp-sign-in", "session-rename", "checkpoint-preview", "checkpoint-restore", "account-sign-in", "setting-set"]): Fake {
  const f: Fake = {
    kinds: new Set(kinds), actions: new Set(actions), rows: new Map(), snapshot: 1, acted: [],
    unsupported: () => f.cause,
    watchNative(changed) { f.changed = changed; },
    async read(q: NativeReadQuery): Promise<NativeReadPage> {
      if (f.readFails) throw new Error("the harness is not answering");
      const all = f.rows.get(q.kind) ?? [];
      const start = q.position === undefined ? 0 : Number(q.position);
      const items = all.slice(start, start + q.limit);
      return { snapshot: `s${f.snapshot}`, items, ...(start + q.limit < all.length ? { next: String(start + q.limit) } : {}) };
    },
    act(r, settle) {
      f.acted.push(r);
      return f.next ? f.next(r, settle) : Promise.resolve({ status: "applied" });
    },
  };
  f.rows.set("mcp", Array.from({ length: 5 }, (_, i) => mcpRow(String(i))));
  f.rows.set("sessions", [{ id: id("sess1"), title: "Refactor", scope: "session", actions: [{ action: "session-rename", availability: "enabled" }], state: "saved" } as NativeRow]);
  f.rows.set("checkpoints", [{ id: id("cp1"), title: "Before edit", scope: "session", actions: [{ action: "checkpoint-preview", availability: "enabled" }, { action: "checkpoint-restore", availability: "enabled" }], checkpointType: "files", sessionId: id("sess1") } as NativeRow]);
  f.rows.set("accounts", [{ id: id("acct1"), title: "Provider", scope: "profile", actions: [{ action: "account-sign-in", availability: "enabled" }], state: "signed-out" } as NativeRow]);
  f.rows.set("settings", [{ id: id("set1"), title: "Auto compact", scope: "profile", actions: [{ action: "setting-set", availability: "enabled" }], setting: "auto-compact", value: true, choices: [true, false], editable: true } as NativeRow]);
  return f;
}
const open = (d: NativeDispatcher | null = fake(), authed = true) => {
  const l = new NativeLane({ now: () => performance.now(), wall: () => Date.now() });
  l.bindRuntime(RT);
  const seqs: number[] = [];
  const detach = l.attach(d ?? undefined, authed, (s) => seqs.push(s));
  return { l, detach, seqs };
};
const firstPage = async (l: NativeLane, kind: NativeKind, limit?: number) => {
  const a = await l.read({ runtimeId: RID, kind, ...(limit ? { limit } : {}) } as never, budget(), caller());
  if (!a.ok) throw new Error(`read ${kind}: ${verdict(a)} ${a.message}`);
  return a.data as Extract<NativeControlsOutput, { items: NativeRow[] }>;
};
const action = (rev: string, act: NativeActionName, resourceId: string, k: string, args: Record<string, unknown> = {}): NativeActionInput =>
  ({ runtimeId: RID, revision: rev, key: k, action: act, resourceId, args }) as NativeActionInput;

// ── an agent that agreed to sleep takes no action ──
console.log("\nasleep");
{
  let asleep = false;
  const f = fake();
  const l = new NativeLane({ now: () => performance.now(), wall: () => Date.now() });
  l.bindRuntime(RT);
  l.attach(f, true, undefined, () => asleep);
  const { revision } = await firstPage(l, "sessions");
  const rename = (n: number) => l.act(action(revision, "session-rename", id("sess1"), key(n), { title: "Late" }), budget(), caller());
  asleep = true;
  const late = await rename(900);
  check("a rename after the agent agreed to sleep is unavailable, not executed, and the harness sees nothing",
    verdict(late) === "unavailable/not-executed" && f.acted.length === 0, late);
  const saved = await firstPage(l, "checkpoints");
  f.next = () => Promise.resolve({ status: "preview", restorable: true, filesAffected: 1 });
  const preview = await l.act(action(saved.revision, "checkpoint-preview", id("cp1"), key(910)), budget(), caller());
  check("a checkpoint preview changes nothing, so it is still answered", status(preview) === "preview" && f.acted.length === 1, preview);
  f.acted.length = 0;
  f.next = undefined;
  asleep = false;
  check("control: the same key is taken once the agent goes on", status(await rename(900)) === "applied" && f.acted.length === 1 && !l.changing);
  let settle!: (o: NativeSettlement) => void;
  f.next = (_r, done) => { settle = done; return Promise.resolve({ status: "applying" }); };
  await rename(901);
  const held = l.changing;
  settle({ status: "applied" });
  check("the lane says a change is with the harness until it settles", held && !l.changing);
  f.next = () => Promise.reject(new Error("no answer from the harness"));
  const lost = await l.act(action((await firstPage(l, "checkpoints")).revision, "checkpoint-preview", id("cp1"), key(911)), budget(), caller());
  const blocked = await rename(902);
  check("a preview whose outcome stays unknown keeps the slot and is no change", status(lost) === "unknown" && !blocked.ok && blocked.message.startsWith("another native action is still with the harness") && !l.changing, { lost, blocked });
}

// ── 1. schemas: closed at every level ──
console.log("\nschemas");
{
  check("the catalog read validates and refuses limit, cursor and resourceId",
    validIn("native-controls", { runtimeId: RID, kind: "catalog" }) && !validIn("native-controls", { runtimeId: RID, kind: "catalog", limit: 5 })
    && !validIn("native-controls", { runtimeId: RID, kind: "catalog", cursor: "c".repeat(24) }) && !validIn("native-controls", { runtimeId: RID, kind: "catalog", resourceId: id("x") }));
  check("history requires resourceId and every other kind refuses it",
    !validIn("native-controls", { runtimeId: RID, kind: "history" }) && validIn("native-controls", { runtimeId: RID, kind: "history", resourceId: id("s") })
    && !validIn("native-controls", { runtimeId: RID, kind: "mcp", resourceId: id("s") }));
  check("limit is 1 to 32, runtimeId is required, an unknown kind and an extra field are refused",
    validIn("native-controls", { runtimeId: RID, kind: "mcp", limit: 32 }) && !validIn("native-controls", { runtimeId: RID, kind: "mcp", limit: 33 })
    && !validIn("native-controls", { runtimeId: RID, kind: "mcp", limit: 0 }) && !validIn("native-controls", { kind: "mcp" })
    && !validIn("native-controls", { runtimeId: RID, kind: "plugins" }) && !validIn("native-controls", { runtimeId: RID, kind: "mcp", extra: 1 }));
  check("opaque tokens: resource id 16..96, cursor 24..96, base64url only",
    validIn("native-controls", { runtimeId: RID, kind: "history", resourceId: "a".repeat(96) }) && !validIn("native-controls", { runtimeId: RID, kind: "history", resourceId: "a".repeat(97) })
    && !validIn("native-controls", { runtimeId: RID, kind: "history", resourceId: "a".repeat(15) }) && !validIn("native-controls", { runtimeId: RID, kind: "history", resourceId: "/etc/passwd/xxxxxx" })
    && !validIn("native-controls", { runtimeId: RID, kind: "mcp", cursor: "c".repeat(23) }) && validIn("native-controls", { runtimeId: RID, kind: "mcp", cursor: "c".repeat(96) }));
  const argsFor: Record<string, Record<string, unknown>> = { "mcp-add": { name: "fs" }, "session-rename": { title: "New" }, "checkpoint-restore": { previewKey: key(1) }, "rule-set-effect": { effect: "ask" }, "setting-set": { value: true } };
  const each = AGENT_NATIVE_ACTIONS.map((a) => {
    const good = { runtimeId: RID, revision: "v".repeat(16), key: key(1), action: a, resourceId: id("x"), args: argsFor[a] ?? {} };
    return validIn("native-action", good) && !validIn("native-action", { ...good, args: { ...good.args, extra: 1 } }) && !validIn("native-action", { ...good, extra: 1 });
  });
  check(`all ${AGENT_NATIVE_ACTIONS.length} actions validate with their own args and refuse an extra field in args and envelope`, each.every(Boolean), AGENT_NATIVE_ACTIONS.filter((_, i) => !each[i]));
  check("an action with no args refuses missing args; required args are required; an unknown action is refused",
    !validIn("native-action", { runtimeId: RID, revision: "v".repeat(16), key: key(1), action: "task-stop", resourceId: id("x") })
    && !validIn("native-action", { runtimeId: RID, revision: "v".repeat(16), key: key(1), action: "session-rename", resourceId: id("x"), args: {} })
    && !validIn("native-action", { runtimeId: RID, revision: "v".repeat(16), key: key(1), action: "shell-run", resourceId: id("x"), args: {} }));
  check("a revision and a key are 16..64 base64url",
    !validIn("native-action", { runtimeId: RID, revision: "v".repeat(15), key: key(1), action: "task-stop", resourceId: id("x"), args: {} })
    && !validIn("native-action-state", { runtimeId: RID, key: "k".repeat(65) }) && validIn("native-action-state", { runtimeId: RID, key: "k".repeat(64) }));
  const st = (state: unknown) => validOut("native-action", { runtime: RT, key: key(1), state });
  check("each action state validates, and an extra field, a refusal code outside the list and a non-https link are refused",
    ["applying", "applied", "unknown"].every((s) => st({ status: s })) && st({ status: "refused", code: "failed-precondition", reason: "locked" })
    && st({ status: "authorizing", url: "https://auth.example/x?state=1", expiresAt: "2026-12-01T00:00:00.000Z" })
    && st({ status: "preview", restorable: true, expiresAt: "2026-12-01T00:00:00.000Z" })
    && !st({ status: "applied", extra: 1 }) && !st({ status: "refused", code: "internal", reason: "x" })
    && !st({ status: "authorizing", url: "http://auth.example/x", expiresAt: "2026-12-01T00:00:00.000Z" })
    && !st({ status: "authorizing", url: "https://auth.example/x#frag", expiresAt: "2026-12-01T00:00:00.000Z" }));
  const out = (kind: string, row: unknown) => validOut("native-controls", { runtime: RT, kind, revision: "v".repeat(16), items: [row] });
  const base = { id: id("x"), title: "t", scope: "project", actions: [] };
  check("rows are closed and typed per kind: an extra field, a wrong kind's action, a history action and an absent optional all behave",
    out("mcp", { ...base, origin: "configured", transport: "stdio", connection: "connecting" })
    && !out("mcp", { ...base, origin: "configured", transport: "stdio", connection: "connecting", url: "https://x" })
    && !out("mcp", { ...base, actions: [{ action: "task-stop", availability: "enabled" }], origin: "configured", transport: "stdio", connection: "connected" })
    && !out("history", { ...base, role: "user", text: "hi", actions: [{ action: "session-rename", availability: "enabled" }] })
    && !out("mcp", { ...base, origin: "catalog", transport: "http", connection: "connected" })
    && !out("mcp", { ...base, origin: "catalog", transport: "http", connection: "unknown", tools: 2 }));
  check("text is one line with no control or format character; history keeps newlines and refuses other controls",
    !out("sessions", { ...base, title: "a\nb", state: "saved" }) && !out("sessions", { ...base, title: "a\u202eb", state: "saved" })
    && out("history", { ...base, role: "assistant", text: "line one\nline two" }) && !out("history", { ...base, role: "assistant", text: "bell\u0007" }));
  check("a percent limit is at most 100 and a count at most 2^31 - 1",
    !out("limits", { ...base, unit: "percent", used: 101 }) && out("limits", { ...base, unit: "tokens", used: 2 ** 40 })
    && !out("checkpoints", { ...base, checkpointType: "files", sessionId: id("s"), filesAffected: 2 ** 31 }));
  check("the catalog reply lists at most the eleven kinds", AGENT_NATIVE_KINDS.length === 11
    && validOut("native-controls", { runtime: RT, kind: "catalog", revision: "v".repeat(16), items: AGENT_NATIVE_KINDS.map((k) => ({ kind: k, writable: false })) }));
}

// ── 2. worst-case sizes ──
console.log("\nsizes");
{
  const longLine = (n: number) => "\u{1F600}".repeat(n); // four UTF-8 bytes each
  const offers = AGENT_NATIVE_ACTIONS.filter((a) => AGENT_NATIVE_ACTION_KINDS[a] === "mcp" && a !== "mcp-add").map((action) => ({ action, availability: "locked", reason: longLine(240) }));
  const worstMcp = { id: "a".repeat(96), title: longLine(120), description: longLine(240), scope: "managed", actions: offers, origin: "configured", transport: "other", connection: "needs-auth", enabled: false, tools: 2 ** 31 - 1 };
  const worstHistory = { id: "a".repeat(96), title: longLine(120), description: longLine(240), scope: "session", actions: [], role: "assistant", text: "\"\\".repeat(2048), at: "2026-12-01T00:00:00.000Z", cut: true, checkpointId: "b".repeat(96) };
  const worstText = { ...worstHistory, text: longLine(4096) };
  check("a worst-case MCP row validates and fits 24 KiB", validOut("native-controls", { runtime: RT, kind: "mcp", revision: "v".repeat(64), items: [worstMcp] }) && bytes(worstMcp) <= AGENT_NATIVE_ROW_MAX_BYTES, bytes(worstMcp));
  check("a worst-case history row (4096 four-byte code points, or 4096 escaped characters) validates and fits 24 KiB",
    validOut("native-controls", { runtime: RT, kind: "history", revision: "v".repeat(64), items: [worstText] }) && bytes(worstText) <= AGENT_NATIVE_ROW_MAX_BYTES && bytes(worstHistory) <= AGENT_NATIVE_ROW_MAX_BYTES,
    { fourByte: bytes(worstText), escaped: bytes(worstHistory) });
  check("4097 code points of history text are refused", !validOut("native-controls", { runtime: RT, kind: "history", revision: "v".repeat(64), items: [{ ...worstText, text: longLine(4097) }] }));
  const page = { runtime: { id: "r".repeat(64), startedAt: Number.MAX_SAFE_INTEGER }, kind: "history", revision: "v".repeat(64), items: Array.from({ length: AGENT_NATIVE_LIMIT_MAX }, () => worstText), nextCursor: "c".repeat(96) };
  console.log(`  a worst-case 32-row history page: ${bytes(page)} bytes (reply ceiling ${AGENT_NATIVE_REPLY_MAX_BYTES})`);
  check("32 worst-case history rows exceed the reply ceiling, so a page must be refused or shortened, never cut silently", bytes(page) > AGENT_NATIVE_REPLY_MAX_BYTES, bytes(page));
  const f = fake(["sessions", "history"], ["session-rename"]);
  f.rows.set("history", Array.from({ length: 32 }, (_, i) => ({ ...worstText, id: `h${String(i).padStart(15, "0")}` }) as NativeRow));
  const big = open(f);
  const fits = (d: unknown) => bytes({ v: 1, id: "x".repeat(26), ok: true, data: d }) <= AGENT_NATIVE_REPLY_MAX_BYTES;
  const unread = await big.l.read({ runtimeId: RID, kind: "history", resourceId: id("sess1") }, budget(), caller());
  check("history of a session the latest sessions view does not hold is not-found", verdict(unread) === "not-found/not-executed", verdict(unread));
  await firstPage(big.l, "sessions");
  const tooBig = await big.l.read({ runtimeId: RID, kind: "history", resourceId: id("sess1"), limit: 32 }, budget(), caller({ fits }));
  const small = await big.l.read({ runtimeId: RID, kind: "history", resourceId: id("sess1"), limit: 4 }, budget(), caller({ fits }));
  check("a page that does not fit is resource-exhausted, not-executed, and a smaller page of the same view fits", verdict(tooBig) === "resource-exhausted/not-executed" && small.ok, [verdict(tooBig), verdict(small)]);
  const worstState = { runtime: { id: "r".repeat(64), startedAt: Number.MAX_SAFE_INTEGER }, key: "k".repeat(64), state: { status: "authorizing", url: `https://a.example/?q=${"x".repeat(2048 - 22)}`, expiresAt: "2026-12-01T00:00:00.000Z" } };
  check("the largest action state (a 2048-byte link) validates and is far under the reply ceiling", validOut("native-action", worstState) && bytes(worstState) < 4096, bytes(worstState));
}

// ── 3. row rules the schema cannot say ──
console.log("\nrow rules");
{
  const base = { id: id("x"), title: "t", scope: "project" };
  check("a row offering one action twice, a catalog server offering more than mcp-add, a configured one offering mcp-add, setting-set without choices, a value outside its choices and used above limit are defects",
    !!nativeRowDefect("mcp", { ...base, origin: "configured", actions: [{ action: "mcp-enable", availability: "enabled" }, { action: "mcp-enable", availability: "enabled" }] })
    && !!nativeRowDefect("mcp", { ...base, origin: "catalog", actions: [{ action: "mcp-remove", availability: "enabled" }] })
    && !!nativeRowDefect("mcp", { ...base, origin: "configured", actions: [{ action: "mcp-add", availability: "enabled" }] })
    && !!nativeRowDefect("settings", { ...base, value: "a", actions: [{ action: "setting-set", availability: "enabled" }] })
    && !!nativeRowDefect("settings", { ...base, value: "c", choices: ["a", "b"], actions: [] })
    && !!nativeRowDefect("limits", { ...base, unit: "tokens", used: 5, limit: 4, actions: [] })
    && nativeRowDefect("mcp", { ...base, origin: "catalog", actions: [{ action: "mcp-add", availability: "enabled" }] }) === undefined);
  const f = fake();
  f.rows.set("mcp", [mcpRow("a", [{ action: "mcp-reconnect", availability: "enabled" }, { action: "mcp-reconnect", availability: "enabled" }])]);
  const warned: string[] = [];
  const l = new NativeLane({ warn: (m) => warned.push(m) });
  l.attach(f, true);
  const r = await l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  check("a connector row that breaks a rule is internal, not-executed, and warned, never served", verdict(r) === "internal/not-executed" && warned.some((w) => w.includes("twice")), [verdict(r), warned]);
  const g = fake(["mcp"], ["mcp-reconnect"]);
  g.rows.set("mcp", [mcpRow("b", [{ action: "mcp-remove", availability: "enabled" }])]);
  const l2 = open(g).l;
  const r2 = await l2.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  check("a row that offers an action the connector does not declare is a connector fault", verdict(r2) === "internal/not-executed", verdict(r2));
  const h = fake(["mcp"]);
  h.rows.set("mcp", [mcpRow("c"), mcpRow("c")]);
  check("a row id twice in a page is a connector fault", verdict(await open(h).l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller())) === "internal/not-executed");
}

// ── 4. flags and gates ──
console.log("\nflags and gates");
{
  check("flags: none without a dispatcher, without authentication, without a kind or while unsupported; actions need act and an action",
    !nativeFlags(undefined, true).nativeControls && !nativeFlags(fake(), false).nativeControls && !nativeFlags(fake([]), true).nativeControls
    && !nativeFlags(Object.assign(fake(), { cause: "the mod is not running" }), true).nativeControls
    && nativeFlags(fake(), true).nativeActions && !nativeFlags(fake(["mcp"], []), true).nativeActions
    && !nativeFlags({ ...fake(), act: undefined }, true).nativeActions && nativeFlags({ ...fake(), act: undefined }, true).nativeControls);
  const unauth = open(fake(), false).l;
  const none = open(null).l;
  const r1 = await unauth.read({ runtimeId: RID, kind: "catalog" }, budget(), caller());
  const r2 = await none.read({ runtimeId: RID, kind: "catalog" }, budget(), caller());
  const r3 = none.state({ runtimeId: RID, key: key(1) }, caller());
  const r4 = await none.act(action("v".repeat(16), "mcp-reconnect", id("mcp0"), key(1)), budget(), caller());
  check("an unauthenticated mesh and an adapterless seat answer unimplemented, not-executed on all three",
    [r1, r2, r3, r4].every((r) => verdict(r) === "unimplemented/not-executed"), [r1, r2, r3, r4].map(verdict));
  const cause = Object.assign(fake(), { cause: "the command mod is not running" });
  const r5 = await open(cause).l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  check("a connector that names a cause answers unimplemented, and the cause stays with the connector", verdict(r5) === "unimplemented/not-executed" && !r5.ok && !r5.message.includes("command mod"), r5);
  const { l } = open();
  const self = await l.read({ runtimeId: RID, kind: "catalog" }, budget(), caller({ self: true }));
  const selfAct = await l.act(action("v".repeat(16), "mcp-reconnect", id("mcp0"), key(1)), budget(), caller({ self: true }));
  check("the agent itself is permission-denied, not-executed", verdict(self) === "permission-denied/not-executed" && verdict(selfAct) === "permission-denied/not-executed");
  const other = await l.read({ runtimeId: "o".repeat(36), kind: "catalog" }, budget(), caller());
  check("a request pinned to another runtime is failed-precondition, not-executed", verdict(other) === "failed-precondition/not-executed", verdict(other));
  const unread = await l.read({ runtimeId: RID, kind: "tasks" }, budget(), caller());
  check("a kind the connector does not read is unimplemented", verdict(unread) === "unimplemented/not-executed");
  const failing = Object.assign(fake(), { readFails: true });
  check("a failed read is unavailable, never an empty page", verdict(await open(failing).l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller())) === "unavailable/not-executed");
  const empty = fake(["mcp"]);
  empty.rows.set("mcp", []);
  const e = await open(empty).l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  check("an empty view is a successful empty page", e.ok && (e.data as { items: unknown[] }).items.length === 0);
  const slow = fake(["mcp"]);
  slow.read = () => new Promise(() => {});
  const pending = open(slow).l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  await tick(NATIVE_HARNESS_MS + 1);
  check("a read the harness does not answer in 10 s is unavailable", verdict(await pending) === "unavailable/not-executed");
}

// ── 5. catalog, paging, revisions ──
console.log("\ncatalog and paging");
{
  const { l, seqs } = open();
  const cat = await l.read({ runtimeId: RID, kind: "catalog" }, budget(), caller());
  const items = cat.ok ? (cat.data as { items: { kind: string; writable: boolean }[] }).items : [];
  check("catalog lists the served kinds in fixed order, with writable from carried-out actions other than preview",
    JSON.stringify(items) === JSON.stringify([
      { kind: "mcp", writable: true }, { kind: "sessions", writable: true }, { kind: "history", writable: false },
      { kind: "checkpoints", writable: true }, { kind: "accounts", writable: true }, { kind: "settings", writable: true },
    ]) && validOut("native-controls", cat.ok ? cat.data : null), items);
  const onlyPreview = open(fake(["checkpoints"], ["checkpoint-preview"])).l;
  const cp = await onlyPreview.read({ runtimeId: RID, kind: "catalog" }, budget(), caller());
  check("a kind whose only action is checkpoint-preview is not writable", cp.ok && JSON.stringify((cp.data as { items: unknown[] }).items) === JSON.stringify([{ kind: "checkpoints", writable: false }]));
  const p1 = await firstPage(l, "mcp", 2);
  check("a first page carries limit rows and a cursor", p1.items.length === 2 && typeof p1.nextCursor === "string");
  const p2 = await l.read({ runtimeId: RID, kind: "mcp", cursor: p1.nextCursor! }, budget(), caller());
  const p2d = p2.ok ? (p2.data as typeof p1) : undefined;
  check("the next page continues the same view under the same revision, with no repeat", p2d?.revision === p1.revision && p2d.items[0]?.id === id("mcp2"), p2d);
  const wrong = await l.read({ runtimeId: RID, kind: "sessions", cursor: p1.nextCursor! }, budget(), caller());
  const resized = await l.read({ runtimeId: RID, kind: "mcp", cursor: p1.nextCursor!, limit: 5 }, budget(), caller());
  check("a cursor of another kind or page size is bad-request", verdict(wrong) === "bad-request/not-executed" && verdict(resized) === "bad-request/not-executed");
  const pc = await firstPage(l, "mcp", 2);
  await tick(120_001);
  const expired = await l.read({ runtimeId: RID, kind: "mcp", cursor: pc.nextCursor! }, budget(), caller());
  check("a cursor expires after 120 s: not-found", verdict(expired) === "not-found/not-executed", verdict(expired));
  const f = fake();
  const o = open(f);
  const q1 = await firstPage(o.l, "mcp", 2);
  const before = o.seqs.at(-1)!;
  f.snapshot++;
  const moved = await o.l.read({ runtimeId: RID, kind: "mcp", cursor: q1.nextCursor! }, budget(), caller());
  check("a next page from a view that changed without a signal is failed-precondition", verdict(moved) === "failed-precondition/not-executed", verdict(moved));
  const q2 = await firstPage(o.l, "mcp", 2);
  f.changed!();
  const forgotten = await o.l.read({ runtimeId: RID, kind: "mcp", cursor: q2.nextCursor! }, budget(), caller());
  check("a native change moves the counter and forgets every cursor", o.seqs.at(-1)! > before && verdict(forgotten) === "not-found/not-executed");
  check("a new snapshot is a new revision", q2.revision !== q1.revision);
  void seqs;
}

// ── 6. admission: everything refused before the harness binds no key ──
console.log("\nadmission");
{
  const f = fake();
  const { l } = open(f);
  const v = await firstPage(l, "mcp");
  const sess = await firstPage(l, "sessions");
  const cases: [string, NativeActionInput, string][] = [
    ["a revision that is not the latest", action("x".repeat(16), "mcp-reconnect", id("mcp0"), key(10)), "failed-precondition/not-executed"],
    ["a row the view does not have", action(v.revision, "mcp-reconnect", id("mcp9"), key(11)), "not-found/not-executed"],
    ["an action the row does not offer", action(v.revision, "mcp-sign-in", id("mcp0"), key(12)), "failed-precondition/not-executed"],
    ["an action the row offers locked", action(v.revision, "mcp-disable", id("mcp0"), key(13)), "failed-precondition/not-executed"],
    ["an action the connector does not carry out", action(v.revision, "mcp-remove", id("mcp0"), key(14)), "unimplemented/not-executed"],
    ["the revision of another kind", action(sess.revision, "mcp-reconnect", id("mcp0"), key(15)), "failed-precondition/not-executed"],
  ];
  for (const [what, input, want] of cases) {
    const r = await l.act(input, budget(), caller());
    check(`${what}: ${want}`, verdict(r) === want, verdict(r));
  }
  const sets = await firstPage(l, "settings");
  const bad = await l.act(action(sets.revision, "setting-set", id("set1"), key(16), { value: "maybe" }), budget(), caller());
  check("a setting value outside the row's choices is bad-request", verdict(bad) === "bad-request/not-executed");
  const cps = await firstPage(l, "checkpoints");
  const noPreview = await l.act(action(cps.revision, "checkpoint-restore", id("cp1"), key(17), { previewKey: key(99) }), budget(), caller());
  check("a restore without a live preview is failed-precondition", verdict(noPreview) === "failed-precondition/not-executed");
  const short = await l.act(action(v.revision, "mcp-reconnect", id("mcp0"), key(18)), budget(10_500), caller());
  check("under 11 s of the request left: unavailable", verdict(short) === "unavailable/not-executed");
  check("nothing reached the harness, and no refused key is bound", f.acted.length === 0 && [10, 11, 12, 13, 14, 15, 16, 17, 18].every((n) => verdict(l.state({ runtimeId: RID, key: key(n) }, caller())) === "not-found/not-executed"));
  const reused = await l.act(action(v.revision, "mcp-reconnect", id("mcp0"), key(10)), budget(), caller());
  check("a key refused before the hand-over may be used again", status(reused) === "applied" && f.acted.length === 1, status(reused));
  f.changed!();
  const stale = await l.act(action(v.revision, "mcp-reconnect", id("mcp1"), key(19)), budget(), caller());
  check("after a native change the old revision is stale", verdict(stale) === "failed-precondition/not-executed" && f.acted.length === 1);
}

// ── 7. the action-state lifecycle ──
console.log("\nlifecycle");
{
  const f = fake();
  const { l } = open(f);
  let v = await firstPage(l, "mcp");
  const a1 = await l.act(action(v.revision, "mcp-reconnect", id("mcp0"), key(20)), budget(), caller());
  check("applied: the harness confirmed, ok with applied", status(a1) === "applied" && f.acted[0]?.resourceId === id("mcp0") && f.acted[0].kind === "mcp" && validOut("native-action", a1.ok ? a1.data : null));
  f.next = () => Promise.reject(new NativeRefused("the server is pinned by policy", "failed-precondition"));
  const a2 = await l.act(action(v.revision, "mcp-reconnect", id("mcp1"), key(21)), budget(), caller());
  check("refused: the harness proved no effect, ok with refused and its code", a2.ok && a2.data.state.status === "refused" && (a2.data.state as { code: string }).code === "failed-precondition", a2);
  let settle!: (o: NativeSettlement) => void;
  f.next = (_r, s) => { settle = s; return Promise.resolve({ status: "applying" }); };
  const a3 = await l.act(action(v.revision, "mcp-reconnect", id("mcp2"), key(22)), budget(), caller());
  check("applying: accepted asynchronously, the key is retained", status(a3) === "applying" && status(l.state({ runtimeId: RID, key: key(22) }, caller())) === "applying");
  const blocked = await l.act(action(v.revision, "mcp-reconnect", id("mcp3"), key(23)), budget(), caller());
  check("while it is with the harness, a second action is unavailable, not-executed, and never handed over", verdict(blocked) === "unavailable/not-executed" && f.acted.length === 3);
  settle({ status: "applied" });
  check("the late outcome settles it, and frees the slot", status(l.state({ runtimeId: RID, key: key(22) }, caller())) === "applied");
  // A harness that never answers within the bound: the caller's reply is lost in transit; the state
  // reads unknown; the slot stays held; a late native outcome settles it.
  let late!: (o: NativeSettlement) => void;
  f.next = (_r, s) => { late = s; return new Promise(() => {}); };
  const pending = l.act(action(v.revision, "mcp-reconnect", id("mcp3"), key(24)), budget(), caller({ envelopeId: "lost-envelope" }));
  await tick(NATIVE_HARNESS_MS + 1);
  const a4 = await pending;
  check("no answer within 10 s: ok with unknown (the caller treats it as a lost reply)", status(a4) === "unknown", status(a4));
  const read = l.state({ runtimeId: RID, key: key(24) }, caller());
  check("native-action-state on the same runtime reads unknown", status(read) === "unknown");
  await tick(600_000);
  const still = await l.act(action(v.revision, "mcp-reconnect", id("mcp4"), key(25)), budget(), caller());
  check("ten minutes later the slot is still held: a timeout never frees it", verdict(still) === "unavailable/not-executed" && f.acted.length === 4);
  const again = await l.act(action(v.revision, "mcp-reconnect", id("mcp3"), key(24)), budget(), caller({ envelopeId: "lost-envelope" }));
  const fresh = await l.act(action(v.revision, "mcp-reconnect", id("mcp3"), key(24)), budget(), caller());
  const other = await l.act(action(v.revision, "mcp-reconnect", id("mcp4"), key(24)), budget(), caller());
  check("the same envelope again reads the state; a new envelope is failed-precondition; other coordinates are bad-request; none is handed over",
    status(again) === "unknown" && verdict(fresh) === "failed-precondition/not-executed" && verdict(other) === "bad-request/not-executed" && f.acted.length === 4,
    [status(again), verdict(fresh), verdict(other)]);
  late({ status: "refused", code: "unavailable", reason: "the server was gone\nby then" });
  const after = l.state({ runtimeId: RID, key: key(24) }, caller());
  check("a late native refusal moves unknown to refused with a one-line reason, and frees the slot",
    after.ok && after.data.state.status === "refused" && !(after.data.state as { reason: string }).reason.includes("\n"));
  late({ status: "applied" });
  check("a settled record never moves again", status(l.state({ runtimeId: RID, key: key(24) }, caller())) === "refused");
  f.next = () => Promise.reject(new Error("pipe closed"));
  v = await firstPage(l, "mcp");
  const a5 = await l.act(action(v.revision, "mcp-reconnect", id("mcp4"), key(26)), budget(), caller());
  check("a harness failure that proves nothing is unknown, and holds the slot", status(a5) === "unknown"
    && verdict(await l.act(action(v.revision, "mcp-reconnect", id("mcp0"), key(27)), budget(), caller())) === "unavailable/not-executed");
  check("an unknown key is not-found", verdict(l.state({ runtimeId: RID, key: key(98) }, caller())) === "not-found/not-executed");
  const otherRuntime = nativeLaneFor("q".repeat(36), { warn: () => {} });
  otherRuntime.attach(fake(), true);
  check("another runtime never knows the key", verdict(otherRuntime.state({ runtimeId: "q".repeat(36), key: key(24) }, caller({ runtimeId: "q".repeat(36) }))) === "not-found/not-executed");
  check("the same runtime id gives the same lane", nativeLaneFor("q".repeat(36), { warn: () => {} }) === otherRuntime && nativeLaneFor("p".repeat(36), { warn: () => {} }) !== otherRuntime);
}

// ── reserved MCP names on the legacy actions ──
console.log("\nreserved MCP names");
{
  const offers: NativeRow["actions"] = [{ action: "mcp-reconnect", availability: "enabled" }, { action: "mcp-disable", availability: "enabled" }, { action: "mcp-remove", availability: "enabled" }];
  const f = fake(["mcp"], ["mcp-reconnect", "mcp-disable", "mcp-remove"]);
  f.rows.set("mcp", [
    { ...mcpRow("c", offers), title: "cotal" } as NativeRow,
    { ...mcpRow("x", offers), title: "cotal-extra" } as NativeRow,
    { ...mcpRow("p", offers), title: "docs" } as NativeRow,
  ]);
  const { l } = open(f);
  const view = await firstPage(l, "mcp");
  const outcomes: string[] = [];
  let n = 80;
  for (const [row, act] of [["mcpc", "mcp-disable"], ["mcpc", "mcp-remove"], ["mcpc", "mcp-reconnect"], ["mcpx", "mcp-remove"]] as const)
    outcomes.push(status(await l.act(action(view.revision, act, id(row), key(n++)), budget(), caller())));
  check("disable, remove and reconnect of cotal and cotal-* are refused before dispatch",
    outcomes.every((o) => o === "failed-precondition/not-executed") && f.acted.length === 0, outcomes);
  const plain = await l.act(action(view.revision, "mcp-disable", id("mcpp"), key(n++)), budget(), caller());
  check("(control) the same action on a plain name is handed over", status(plain) === "applied" && f.acted.length === 1, status(plain));
}

// ── 8. sign-in and preview ──
console.log("\nsign-in and preview");
{
  check("urlFault refuses http, user info, a fragment, white space and an oversize link",
    !!urlFault("http://a.example") && !!urlFault("https://u:p@a.example") && !!urlFault("https://a.example/#x") && !!urlFault("https://a.example/ x")
    && !!urlFault(`https://a.example/${"x".repeat(2048)}`) && urlFault("https://a.example/authorize?state=s&code_challenge=c") === undefined);
  const f = fake();
  const { l } = open(f);
  const acct = await firstPage(l, "accounts");
  let settle!: (o: NativeSettlement) => void;
  f.next = (_r, s) => { settle = s; return Promise.resolve({ status: "authorizing", url: "https://auth.example/authorize?state=abc", expiresAt: Date.now() + 3_600_000 }); };
  const a = await l.act(action(acct.revision, "account-sign-in", id("acct1"), key(30)), budget(), caller());
  const exp = a.ok && a.data.state.status === "authorizing" ? Date.parse(a.data.state.expiresAt) - Date.now() : -1;
  check("authorizing carries the link and an expiry capped at five minutes", a.ok && a.data.state.status === "authorizing" && exp > 0 && exp <= 300_000, { status: status(a), capped: exp > 0 && exp <= 300_000 });
  const reread = l.state({ runtimeId: RID, key: key(30) }, caller());
  check("native-action-state before expiry still reads authorizing with the link, for a reader that reads it back from state",
    reread.ok && reread.data.state.status === "authorizing" && (reread.data.state as { url: string }).url === "https://auth.example/authorize?state=abc", status(reread));
  check("account-sign-in: the reply and the state read carry the same link and the same expiresAt",
    a.ok && reread.ok && a.data.state.status === "authorizing" && reread.data.state.status === "authorizing"
    && a.data.state.url === "https://auth.example/authorize?state=abc" && reread.data.state.url === a.data.state.url
    && reread.data.state.expiresAt === a.data.state.expiresAt,
    { reply: status(a), state: status(reread), sameLink: a.ok && reread.ok && JSON.stringify(a.data.state) === JSON.stringify(reread.data.state) });
  {
    // mcp-sign-in is the action Cloud uses. A fresh lane, since key 30 holds this one's slot.
    const MCP_LINK = "https://mcp-auth.example/authorize?state=mcp1";
    const warned: string[] = [];
    const m = fake();
    m.rows.set("mcp", [mcpRow("s", [{ action: "mcp-sign-in", availability: "enabled" }])]);
    const ml = new NativeLane({ now: () => performance.now(), wall: () => Date.now(), warn: (w) => warned.push(w) });
    ml.bindRuntime(RT);
    ml.attach(m, true);
    const view = await firstPage(ml, "mcp");
    let settleMcp!: (o: NativeSettlement) => void;
    m.next = (_r, s) => { settleMcp = s; return Promise.resolve({ status: "authorizing", url: MCP_LINK, expiresAt: Date.now() + 120_000 }); };
    const r = await ml.act(action(view.revision, "mcp-sign-in", id("mcps"), key(32)), budget(), caller());
    const st = ml.state({ runtimeId: RID, key: key(32) }, caller());
    check("mcp-sign-in: the reply and a state read before expiry carry the same link and the same expiresAt",
      r.ok && st.ok && r.data.state.status === "authorizing" && st.data.state.status === "authorizing"
      && r.data.state.url === MCP_LINK && st.data.state.url === MCP_LINK && st.data.state.expiresAt === r.data.state.expiresAt,
      { reply: status(r), state: status(st), sameLink: r.ok && st.ok && JSON.stringify(r.data.state) === JSON.stringify(st.data.state) });
    await tick(120_001);
    const gone = ml.state({ runtimeId: RID, key: key(32) }, caller());
    check("mcp-sign-in (control): after expiry the state reads unknown and the link is gone",
      status(gone) === "unknown" && !JSON.stringify(gone).includes("mcp-auth.example"), status(gone));
    settleMcp({ status: "applied" });
    check("mcp-sign-in: the native completion settles it applied", status(ml.state({ runtimeId: RID, key: key(32) }, caller())) === "applied");
    check("no warn line carries a sign-in link", !warned.some((w) => w.includes("mcp-auth.example") || w.includes("auth.example")), { warnings: warned.length });
  }
  // Together with the 120 001 ms above, past the account link's 300 s expiry.
  await tick(180_001);
  check("after expiry the state reads unknown and the link is gone", status(l.state({ runtimeId: RID, key: key(30) }, caller())) === "unknown"
    && !JSON.stringify(l.state({ runtimeId: RID, key: key(30) }, caller())).includes("auth.example"));
  settle({ status: "applied" });
  check("the native completion still settles it", status(l.state({ runtimeId: RID, key: key(30) }, caller())) === "applied");
  f.next = () => Promise.resolve({ status: "authorizing", url: "http://auth.example/insecure", expiresAt: Date.now() + 1000 });
  const acct2 = await firstPage(l, "accounts");
  const bad = await l.act(action(acct2.revision, "account-sign-in", id("acct1"), key(31)), budget(), caller());
  check("a link that is not https is never shown: unknown", status(bad) === "unknown" && !JSON.stringify(bad).includes("insecure"));
  // A fresh lane for preview, since key 31 holds the slot.
  const g = fake();
  const p = open(g).l;
  const cps = await firstPage(p, "checkpoints");
  g.next = (r) => Promise.resolve(r.action === "checkpoint-preview" ? { status: "preview", restorable: true, filesAffected: 3 } : { status: "applied" });
  const pv = await p.act(action(cps.revision, "checkpoint-preview", id("cp1"), key(40)), budget(), caller());
  check("a preview answers preview with its expiry and frees the slot", pv.ok && pv.data.state.status === "preview" && (pv.data.state as { filesAffected?: number }).filesAffected === 3, pv);
  const rs = await p.act(action(cps.revision, "checkpoint-restore", id("cp1"), key(41), { previewKey: key(40) }), budget(), caller());
  check("a restore with the live preview's key is handed over", status(rs) === "applied" && g.acted.at(-1)?.args.previewKey === key(40));
  const cps2 = await firstPage(p, "checkpoints");
  await p.act(action(cps2.revision, "checkpoint-preview", id("cp1"), key(42)), budget(), caller());
  await tick(120_001);
  const cps3 = await firstPage(p, "checkpoints");
  const lateRestore = await p.act(action(cps3.revision, "checkpoint-restore", id("cp1"), key(43), { previewKey: key(42) }), budget(), caller());
  check("a preview older than 120 s no longer gates a restore", verdict(lateRestore) === "failed-precondition/not-executed");
}

// ── 9. bounds ──
console.log("\nbounds");
{
  const f = fake(["sessions"], ["session-rename"]);
  const { l } = open(f);
  let applied = 0;
  for (let i = 0; i < 256; i++) {
    const v = await firstPage(l, "sessions");
    const r = await l.act(action(v.revision, "session-rename", id("sess1"), `bound${String(i).padStart(11, "0")}`, { title: `T${i}` }), budget(), caller());
    if (status(r) === "applied") applied++;
  }
  const v = await firstPage(l, "sessions");
  const over = await l.act(action(v.revision, "session-rename", id("sess1"), "bound99999999999", { title: "x" }), budget(), caller());
  check("256 records are kept, and the 257th action is resource-exhausted, not-executed", applied === 256 && verdict(over) === "resource-exhausted/not-executed", { applied, over: verdict(over) });
  check("no record was evicted: the first key still reads applied", status(l.state({ runtimeId: RID, key: "bound00000000000" }, caller())) === "applied");
}

// ── 10. presence counter and detach ──
console.log("\npresence counter");
{
  const f = fake();
  const { l, detach, seqs } = open(f);
  const s0 = seqs.at(-1)!;
  const v = await firstPage(l, "mcp");
  check("a read moves no counter", seqs.at(-1) === s0);
  await l.act(action(v.revision, "mcp-reconnect", id("mcp0"), key(50)), budget(), caller());
  check("an action's state changes move the counter", seqs.at(-1)! > s0);
  detach();
  const r = await l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  check("after detach a read is unavailable, and a held key is still readable", verdict(r) === "unavailable/not-executed" && status(l.state({ runtimeId: RID, key: key(50) }, caller())) === "applied");
  const again = l.attach(f, true);
  check("a re-serve of the runtime keeps the records", status(l.state({ runtimeId: RID, key: key(50) }, caller())) === "applied");
  again();
}

// ── 11. the cold read of revision 11: one cell per finding, each failing before its fix ──
console.log("\ncold read");
{
  // F1: a read whose page arrives after a native change keeps nothing and answers a refusal; of two
  // overlapping first pages, the older one never replaces the newer view; a snapshot the connector
  // names again after a change gets a new revision.
  const f = fake(["mcp"], ["mcp-reconnect", "mcp-disable"]);
  const o = open(f);
  const slowRead = f.read.bind(f);
  let release!: () => void;
  f.read = async (q) => { const page = await slowRead(q); await new Promise<void>((r) => { release = r; }); return page; };
  const inFlight = o.l.read({ runtimeId: RID, kind: "mcp", limit: 2 }, budget(), caller());
  await flush();
  f.changed!();
  release();
  const late = await inFlight;
  f.read = slowRead;
  const now = await firstPage(o.l, "mcp", 2);
  check("F1 a page that arrives after a native change is refused failed-precondition, and admission keeps the current view only",
    verdict(late) === "failed-precondition/not-executed"
    && status(await o.l.act(action(now.revision, "mcp-reconnect", id("mcp0"), key(60)), budget(), caller())) === "applied", [verdict(late)]);
  const g = fake(["mcp"], ["mcp-reconnect", "mcp-disable"]);
  const p = open(g);
  const gates: (() => void)[] = [];
  const read2 = g.read.bind(g);
  g.read = async (q) => { const snap = g.snapshot; const page = await read2(q); await new Promise<void>((r) => gates.push(r)); return { ...page, snapshot: `s${snap}` }; };
  const older = p.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  await flush();
  g.snapshot++;
  const newer = p.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  await flush();
  gates[1]!();
  const newerPage = await newer;
  gates[0]!();
  const olderPage = await older;
  const newerRev = newerPage.ok ? (newerPage.data as { revision: string }).revision : "";
  const olderRev = olderPage.ok ? (olderPage.data as { revision: string }).revision : "";
  g.read = read2;
  check("F1 of two overlapping first pages, the older one finishing last does not replace the newer admission view",
    newerPage.ok && verdict(olderPage) === "failed-precondition/not-executed"
    && status(await p.l.act(action(newerRev, "mcp-reconnect", id("mcp0"), key(61)), budget(), caller())) === "applied"
    && olderRev === "", [verdict(newerPage), verdict(olderPage)]);
  {
    // Of two overlapping first pages, the newer returns the held revision and the older another one:
    // the newer still takes the admission ticket, so the older finishing last is refused.
    const k = fake(["mcp"], ["mcp-reconnect", "mcp-disable"]);
    const r = open(k);
    const plain = k.read.bind(k);
    const held = await firstPage(r.l, "mcp");
    const waits: (() => void)[] = [];
    let other = true;
    k.read = async (q) => {
      const page = await plain(q);
      const snapshot = other ? `${page.snapshot}-other` : page.snapshot;
      await new Promise<void>((res) => waits.push(res));
      return { ...page, snapshot };
    };
    const olderRead = r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    await flush();
    other = false;
    const newerRead = r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    await flush();
    waits[1]!();
    const newerSame = await newerRead;
    waits[0]!();
    const olderOther = await olderRead;
    k.read = plain;
    const sameRev = newerSame.ok ? (newerSame.data as { revision: string }).revision : "";
    check("F1 of two overlapping first pages where the newer returns the held revision, the newer still holds admission and the older is refused (control: the reverse order above)",
      newerSame.ok && sameRev === held.revision && verdict(olderOther) === "failed-precondition/not-executed"
      && status(await r.l.act(action(sameRev, "mcp-reconnect", id("mcp0"), key(901)), budget(), caller())) === "applied",
      [verdict(newerSame), verdict(olderOther), sameRev === held.revision]);
  }
  {
    // P31: a connector's lookup changes only with a page the lane admits. Two overlapping first pages:
    // the newer returns the held revision and finishes first, the older carries another inventory and
    // finishes last. The older is refused and its commit never runs, so a lookup through the newer
    // page's row still resolves. Control: an admitted page runs its commit once.
    const k = fake(["sessions"], ["session-rename"]);
    const r = open(k);
    const plain = k.read.bind(k);
    let lookup = new Map<string, string>();
    const commits: string[] = [];
    const inventory = (tag: string) => async (q: NativeReadQuery): Promise<NativeReadPage> => {
      const page = await plain(q);
      const next = new Map(page.items.map((row) => [row.id, `${tag}:${row.id}`]));
      return { ...page, commit: () => { commits.push(tag); lookup = next; } };
    };
    k.read = inventory("held");
    const held = await firstPage(r.l, "sessions");
    const heldCommits = commits.join();
    const rowId = held.items[0]!.id;
    const waits: (() => void)[] = [];
    let older = true;
    k.read = async (q) => {
      const tag = older ? "older" : "newer";
      const page = await inventory(tag)(q);
      const out = older ? { ...page, snapshot: `${page.snapshot}-other`, items: [] } : page;
      await new Promise<void>((res) => waits.push(res));
      return out;
    };
    const olderRead = r.l.read({ runtimeId: RID, kind: "sessions" }, budget(), caller());
    await flush();
    older = false;
    const newerRead = r.l.read({ runtimeId: RID, kind: "sessions" }, budget(), caller());
    await flush();
    waits[1]!();
    const newer = await newerRead;
    waits[0]!();
    const olderAnswer = await olderRead;
    k.read = plain;
    check("P31 of two overlapping first pages, the refused older page never runs its commit and the newer page's row still resolves in the connector's lookup (control: each admitted page ran its commit once)",
      heldCommits === "held" && newer.ok && verdict(olderAnswer) === "failed-precondition/not-executed"
      && commits.join() === "held,newer" && lookup.get(rowId) === `newer:${rowId}`,
      [heldCommits, verdict(newer), verdict(olderAnswer), commits.join(), lookup.get(rowId) ?? "missing"]);
  }
  {
    // P34: a commit is synchronous. A commit that throws faults the read with no cursor, and the lane
    // drops the view of that kind. The failed page has the same snapshot as the page admitted before
    // it, so the same revision: an action on a row of that revision is refused. The next read admits a
    // fresh view and its row acts. Control: a commit that returns normally admits its page once (the
    // held read and the fresh read, two commits in all). An async commit is P36's and P42's.
    for (const [label, bad, n] of [
      ["throws", () => { throw new Error("canary commit failure"); }, 902],
    ] as const) {
      const k = fake(["mcp"], ["mcp-reconnect", "mcp-disable"]);
      const r = open(k);
      const plain = k.read.bind(k);
      let commits = 0;
      const good = async (q: NativeReadQuery): Promise<NativeReadPage> => ({ ...(await plain(q)), commit: () => { commits++; } });
      k.read = good;
      const held = await firstPage(r.l, "mcp", 2);
      k.read = async (q) => ({ ...(await plain(q)), commit: bad as () => void });
      const failed = await r.l.read({ runtimeId: RID, kind: "mcp", limit: 2 }, budget(), caller());
      const refused = await r.l.act(action(held.revision, "mcp-reconnect", id("mcp0"), key(n)), budget(), caller());
      k.read = good;
      const fresh = await r.l.read({ runtimeId: RID, kind: "mcp", limit: 2 }, budget(), caller());
      const freshData = fresh.ok ? (fresh.data as { revision: string; nextCursor?: string }) : undefined;
      const acted = freshData ? status(await r.l.act(action(freshData.revision, "mcp-reconnect", id("mcp0"), key(n + 1)), budget(), caller())) : "no view";
      check(`P34 a commit that ${label} faults the read with no cursor and drops the view, so a row of that revision refuses; the next read admits a fresh view whose row acts (control: each normal commit ran once)`,
        typeof held.nextCursor === "string" && !failed.ok && failed.code === "internal" && !("data" in failed)
        && !refused.ok && refused.code === "failed-precondition"
        && fresh.ok && typeof freshData?.nextCursor === "string" && commits === 2 && acted === "applied",
        [verdict(failed), verdict(refused), verdict(fresh), commits, acted]);
    }
  }
  {
    // P36 under P42: an async commit with a delayed write refuses its kind for the life of the lane. A
    // read of that kind faults during the delay, and still faults after the write settles, and the
    // fresh page's commit never runs. Control: a sessions read is admitted throughout.
    // The fixture carries out session-rename, which the fake's sessions row offers, so the control's
    // sessions read can pass the row rules.
    const k = fake(["mcp", "sessions"], ["mcp-reconnect", "mcp-disable", "session-rename"]);
    const r = open(k);
    const plain = k.read.bind(k);
    let lookup = new Map<string, string>();
    let release!: () => void;
    const late = new Promise<void>((res) => { release = res; });
    k.read = async (q) => {
      const page = await plain(q);
      const next = new Map(page.items.map((row) => [row.id, `late:${row.id}`]));
      return { ...page, commit: (async () => { await late; lookup = next; }) as () => void };
    };
    const asyncRead = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    const commitsOf: Record<string, number> = { mcp: 0, sessions: 0 };
    k.read = async (q) => ({ ...(await plain(q)), commit: () => { commitsOf[q.kind] = (commitsOf[q.kind] ?? 0) + 1; } });
    const during = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    const otherDuring = await r.l.read({ runtimeId: RID, kind: "sessions" }, budget(), caller());
    release();
    await flush();
    const after = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    const otherAfter = await r.l.read({ runtimeId: RID, kind: "sessions" }, budget(), caller());
    check("P36 an async commit refuses its kind: an mcp read faults during the delayed write and still after it settles, and no fresh commit runs (control: sessions reads are admitted throughout)",
      !asyncRead.ok && asyncRead.code === "internal" && !during.ok && during.code === "internal"
      && !after.ok && after.code === "internal" && commitsOf.mcp === 0
      && otherDuring.ok && otherAfter.ok && commitsOf.sessions === 2 && lookup.get(id("mcp0")) === `late:${id("mcp0")}`,
      [verdict(asyncRead), verdict(during), verdict(after), commitsOf, verdict(otherDuring), verdict(otherAfter)]);
  }
  {
    // P37 and P42: committed() never throws. A commit whose return value has a `then` getter that
    // throws: the read answers the lane's fixed fault, the reply carries none of the connector's text,
    // an action on that revision's row is refused, and the kind stays refused. Control: a read of
    // another kind admits.
    const CANARY = "canary-then-getter-5c1d-not-a-secret";
    const k = fake(["mcp", "settings"], ["mcp-reconnect", "mcp-disable", "setting-set"]);
    const r = open(k);
    const plain = k.read.bind(k);
    const held = await firstPage(r.l, "mcp");
    k.read = async (q) => ({ ...(await plain(q)), commit: (() => ({ get then(): unknown { throw new Error(CANARY); } })) as unknown as () => void });
    let reply: unknown;
    try { reply = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller()); } catch (e) { reply = { threw: String(e) }; }
    k.read = plain;
    const refused = await r.l.act(action(held.revision, "mcp-reconnect", id("mcp0"), key(907)), budget(), caller());
    const next = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    const other = await r.l.read({ runtimeId: RID, kind: "settings" }, budget(), caller());
    const answer = reply as NativeAnswer<unknown>;
    check("P37 a commit result whose then getter throws answers the fixed fault with none of its text, that revision's action is refused, and the kind stays refused (control: a settings read admits)",
      !("threw" in (reply as object)) && !answer.ok && answer.code === "internal" && !JSON.stringify(reply).includes(CANARY)
      && !refused.ok && refused.code === "failed-precondition" && !next.ok && next.code === "internal" && other.ok,
      [JSON.stringify(reply).includes(CANARY) ? "leaked" : "clean", verdict(refused), verdict(next), verdict(other)]);
  }
  {
    // P38: the commit is called with its page as receiver. A page whose commit is a method writing
    // through `this` commits once and the page admits. Control: a closure commit admits too.
    const k = fake(["mcp"], ["mcp-reconnect", "mcp-disable"]);
    const r = open(k);
    const plain = k.read.bind(k);
    let seen = 0;
    k.read = async (q) => ({ ...(await plain(q)), marker: "canary-receiver", commit(this: { marker?: string }) { if (this.marker === "canary-receiver") seen++; } } as NativeReadPage);
    const method = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    let closed = 0;
    k.read = async (q) => ({ ...(await plain(q)), commit: () => { closed++; } });
    const closure = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    k.read = plain;
    check("P38 a commit method that uses its page as receiver commits once and the page admits (control: a closure commit admits once)",
      method.ok && seen === 1 && closure.ok && closed === 1, [verdict(method), seen, verdict(closure), closed]);
  }
  {
    // P40 under P42: the lane never follows a thenable. One whose then calls its fulfil handler at once
    // leaves the kind refused. A cyclic thenable, whose then fulfils with itself, faults its read and
    // the event loop still moves on after it (setImmediate: the suite mocks setTimeout, and an
    // immediate also runs only after the microtask queue drains), so nothing loops. A thenable whose then throws when called faults and
    // its kind stays refused. Control: a read of another kind admits.
    // Each served kind's fixture rows offer only actions the fake carries out, so the control can pass.
    const k = fake(["mcp", "settings", "accounts", "checkpoints"],
      ["mcp-reconnect", "mcp-disable", "setting-set", "account-sign-in", "checkpoint-preview", "checkpoint-restore"]);
    const r = open(k);
    const plain = k.read.bind(k);
    const eager = { then(fulfil: (v: unknown) => void) { fulfil("done"); } };
    const cyclic: { then(fulfil: (v: unknown) => void): void } = { then(fulfil) { fulfil(cyclic); } };
    const throwing = { then() { throw new Error("canary then call failure"); } };
    const commitFor: Record<string, unknown> = { mcp: eager, settings: cyclic, accounts: throwing };
    k.read = async (q) => ({ ...(await plain(q)), commit: (() => commitFor[q.kind]) as unknown as () => void });
    const eagerFirst = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    const cyclicFirst = await r.l.read({ runtimeId: RID, kind: "settings" }, budget(), caller());
    const throwFirst = await r.l.read({ runtimeId: RID, kind: "accounts" }, budget(), caller());
    const fired = await new Promise<boolean>((res) => setImmediate(() => res(true)));
    k.read = plain;
    await flush();
    const eagerAfter = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    const cyclicAfter = await r.l.read({ runtimeId: RID, kind: "settings" }, budget(), caller());
    const throwAfter = await r.l.read({ runtimeId: RID, kind: "accounts" }, budget(), caller());
    const other = await r.l.read({ runtimeId: RID, kind: "checkpoints" }, budget(), caller());
    const faulted = (a: NativeAnswer<unknown>) => !a.ok && a.code === "internal";
    check("P40 a thenable commit result is never followed: an eager one, a cyclic one and one whose then throws each fault, a timer still fires, and each kind stays refused (control: another kind admits)",
      [eagerFirst, cyclicFirst, throwFirst, eagerAfter, cyclicAfter, throwAfter].every(faulted) && fired && other.ok,
      [verdict(eagerFirst), verdict(cyclicFirst), verdict(throwFirst), fired, verdict(eagerAfter), verdict(cyclicAfter), verdict(throwAfter), verdict(other)]);
  }
  {
    // P44: the kind is refused before the result's then is called. The then re-enters the lane with an
    // action on a row of the page being refused and a read of the kind; both are refused while then
    // runs, and nothing reaches the connector. The fixture is the fake's mcp view: its rows pass the
    // schema and offer only mcp-reconnect (enabled) and mcp-disable (locked), both of which the fake
    // carries out, so rulesFault passes. Control: the same action on the same revision, sent before,
    // applies, so the refusal comes from the order, not the fixture.
    const k = fake(["mcp"], ["mcp-reconnect", "mcp-disable"]);
    const r = open(k);
    const plain = k.read.bind(k);
    const held = await firstPage(r.l, "mcp");
    const before = status(await r.l.act(action(held.revision, "mcp-reconnect", id("mcp1"), key(909)), budget(), caller()));
    const actedBefore = k.acted.length;
    let inside: [Promise<NativeAnswer<unknown>>, Promise<NativeAnswer<unknown>>] | undefined;
    const reentrant = { then() {
      k.read = plain;
      inside = [r.l.act(action(held.revision, "mcp-reconnect", id("mcp0"), key(908)), budget(), caller()),
        r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller())];
    } };
    k.read = async (q) => ({ ...(await plain(q)), commit: (() => reentrant) as unknown as () => void });
    const outer = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    const [actInside, readInside] = inside ? await Promise.all(inside) : [undefined, undefined];
    check("P44 a then that re-enters the lane finds the kind already refused: its action on the refused page's row and its read of the kind are both refused, and nothing reaches the connector (control: the same action sent before applies)",
      before === "applied" && !outer.ok && actInside !== undefined && !actInside.ok && actInside.code === "failed-precondition"
      && readInside !== undefined && !readInside.ok && readInside.code === "internal" && k.acted.length === actedBefore,
      [before, verdict(outer), actInside && verdict(actInside), readInside && verdict(readInside), k.acted.length - actedBefore]);
  }
  {
    // P41: the commit is called with Reflect.apply, not its own call property. A commit function whose
    // own call is a function that does nothing still runs once, and its page admits. Control: P38's
    // closure commit.
    const k = fake(["mcp"], ["mcp-reconnect", "mcp-disable"]);
    const r = open(k);
    const plain = k.read.bind(k);
    let ran = 0;
    const commit = (() => { ran++; }) as (() => void) & { call?: unknown };
    Object.defineProperty(commit, "call", { value: () => undefined });
    k.read = async (q) => ({ ...(await plain(q)), commit });
    const page = await r.l.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
    k.read = plain;
    check("P41 a commit whose own call property does nothing still runs once and its page admits (control: P38's closure commit)",
      page.ok && ran === 1, [verdict(page), ran]);
  }
  const h = fake(["mcp"], ["mcp-reconnect", "mcp-disable"]);
  const q = open(h);
  const before = await firstPage(q.l, "mcp");
  h.changed!();
  const after = await firstPage(q.l, "mcp");
  check("F1 the same connector snapshot after a detected change gets a new revision, and the old one stays stale",
    before.revision !== after.revision && verdict(await q.l.act(action(before.revision, "mcp-reconnect", id("mcp0"), key(62)), budget(), caller())) === "failed-precondition/not-executed");
}
{
  // F2: the connector changes its own row object after the page was published; admission keeps the
  // offer the owner saw.
  const f = fake(["mcp", "settings"], ["mcp-reconnect", "mcp-disable", "setting-set"]);
  const lockedRow = mcpRow("x");
  f.rows.set("mcp", [lockedRow]);
  const { l } = open(f);
  const v = await firstPage(l, "mcp");
  (lockedRow.actions as { action: string; availability: string; reason?: string }[])[1] = { action: "mcp-disable", availability: "enabled" };
  const settingRow = f.rows.get("settings")![0] as { choices: unknown[] };
  const s = await firstPage(l, "settings");
  settingRow.choices.push("sneaky");
  const locked = await l.act(action(v.revision, "mcp-disable", id("mcpx"), key(63)), budget(), caller());
  const sneaky = await l.act(action(s.revision, "setting-set", id("set1"), key(64), { value: "sneaky" }), budget(), caller());
  check("F2 a row the connector mutates after publication changes nothing admitted: locked stays locked, a new choice stays refused",
    verdict(locked) === "failed-precondition/not-executed" && verdict(sneaky) === "bad-request/not-executed" && f.acted.length === 0, [verdict(locked), verdict(sneaky)]);
}
{
  // F3: a hand-over answer after the bound does not move unknown back; a malformed expiry or preview
  // is unknown, never a thrown continuation; a sign-in link expires on its own, moving the counter.
  const f = fake();
  const o = open(f);
  const acct = await firstPage(o.l, "accounts");
  let answerLate!: (r: NativeActResult) => void;
  f.next = () => new Promise((r) => { answerLate = r; });
  const pending = o.l.act(action(acct.revision, "account-sign-in", id("acct1"), key(70)), budget(), caller());
  await tick(NATIVE_HARNESS_MS + 1);
  await pending;
  answerLate({ status: "authorizing", url: "https://auth.example/authorize?state=late", expiresAt: Date.now() + 60_000 });
  await flush();
  const after = o.l.state({ runtimeId: RID, key: key(70) }, caller());
  check("F3 a hand-over answer that arrives after the bound leaves the action unknown and publishes no link",
    status(after) === "unknown" && !JSON.stringify(after).includes("auth.example"), status(after));
  const g = fake();
  const p = open(g);
  const acct2 = await firstPage(p.l, "accounts");
  g.next = () => Promise.resolve({ status: "authorizing", url: "https://auth.example/a", expiresAt: Number.NaN });
  let early = false;
  const nanP = p.l.act(action(acct2.revision, "account-sign-in", id("acct1"), key(71)), budget(), caller()).then((a) => { early = true; return a; });
  await flush();
  const answeredEarly = early;
  if (!answeredEarly) await tick(NATIVE_HARNESS_MS + 1);
  const nan = await nanP;
  const h = fake();
  const q = open(h);
  const cp = await firstPage(q.l, "checkpoints");
  h.next = () => Promise.resolve({ status: "preview", restorable: "yes" as unknown as boolean, expiresAt: 1e300 });
  const badPreview = await q.l.act(action(cp.revision, "checkpoint-preview", id("cp1"), key(72)), budget(), caller());
  check("F3 an expiry that is not a time and a preview with a non-boolean restorable answer unknown, and the reply still comes",
    answeredEarly && status(nan) === "unknown" && status(badPreview) === "unknown", [answeredEarly, status(nan), status(badPreview)]);
  const k = fake();
  const w = open(k);
  const acct3 = await firstPage(w.l, "accounts");
  k.next = () => Promise.resolve({ status: "authorizing", url: "https://auth.example/b", expiresAt: Date.now() + 30_000 });
  await w.l.act(action(acct3.revision, "account-sign-in", id("acct1"), key(73)), budget(), caller());
  const seqBefore = w.seqs.at(-1)!;
  await tick(30_001);
  check("F3 a sign-in link expires on its own: the counter moves at expiry, with no read", w.seqs.at(-1)! > seqBefore, { before: seqBefore, after: w.seqs.at(-1) });
}
{
  // F4: an equal envelope id from another authenticated caller is not a second delivery.
  const f = fake();
  const { l } = open(f);
  const v = await firstPage(l, "mcp");
  await l.act(action(v.revision, "mcp-reconnect", id("mcp0"), key(80)), budget(), caller({ envelopeId: "shared-id" }));
  const other = await l.act(action(v.revision, "mcp-reconnect", id("mcp0"), key(80)), budget(), caller({ envelopeId: "shared-id", caller: `u_${"a".repeat(26)}.term.${"t".repeat(26)}` }));
  const same = await l.act(action(v.revision, "mcp-reconnect", id("mcp0"), key(80)), budget(), caller({ envelopeId: "shared-id" }));
  check("F4 the same envelope id from another caller of the owner is failed-precondition; from the same caller it reads the state",
    verdict(other) === "failed-precondition/not-executed" && status(same) === "applied" && f.acted.length === 1, [verdict(other), status(same)]);
}
{
  // F5: connector words never reach a reply or a log; the agent and the wire schema accept the same links.
  const SECRET = "SECRET-/home/someone/.claude.json";
  const f = fake();
  const warned: string[] = [];
  const l = new NativeLane({ warn: (m) => warned.push(m) });
  l.bindRuntime(RT);
  l.attach(f, true);
  const v = await firstPage(l, "mcp");
  f.next = () => Promise.reject(new NativeRefused(SECRET, "failed-precondition"));
  const refused = await l.act(action(v.revision, "mcp-reconnect", id("mcp0"), key(90)), budget(), caller());
  f.next = () => Promise.reject(new Error(SECRET));
  const failedRead = Object.assign(fake(), { read: () => Promise.reject(new Error(SECRET)) });
  const l2 = new NativeLane({ warn: (m) => warned.push(m) });
  l2.attach(failedRead, true);
  const readFail = await l2.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  const causeLane = new NativeLane({ warn: (m) => warned.push(m) });
  causeLane.attach(Object.assign(fake(), { cause: SECRET }), true);
  const causeFail = await causeLane.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  const badRow = fake(["mcp"], ["mcp-reconnect"]);
  badRow.rows.set("mcp", [{ ...mcpRow("y"), id: SECRET } as NativeRow]);
  const l3 = new NativeLane({ warn: (m) => warned.push(m) });
  l3.attach(badRow, true);
  const rowFail = await l3.read({ runtimeId: RID, kind: "mcp" }, budget(), caller());
  const all = JSON.stringify([refused, readFail, causeFail, rowFail]) + warned.join("\n");
  check("F5 a refusal reason, a read error, an unsupported cause and a raw row id never reach a reply or the log",
    !all.includes("SECRET") && !all.includes(".claude") && status(refused) === "refused", all.slice(0, 400));
  const links = ["https://auth.example/x", "HTTPS://auth.example/x", "https://u@auth.example/x", "https://auth.example/x#f", "https://auth.example/\"x", "https://auth.example/é", `https://a.example/?q=${"x".repeat(2048)}`];
  const agree = links.map((url) => (urlFault(url) === undefined) === validOut("native-action", { runtime: RT, key: key(1), state: { status: "authorizing", url, expiresAt: "2026-12-01T00:00:00.000Z" } }));
  check("F5 the agent's link check and the wire schema accept and refuse exactly the same links", agree.every(Boolean), links.filter((_, i) => !agree[i]));
}
{
  // F6 is the presence half: see `pnpm smoke:native-controls:auth`. F7: a page refused for size or a
  // malformed field keeps nothing: no cursor is minted, no earlier cursor is evicted.
  const f = fake(["mcp"], ["mcp-reconnect", "mcp-disable"]);
  const { l } = open(f);
  // Fill the cursor table to its bound: the oldest of 64 is the one a stray mint would evict.
  const oldest = await firstPage(l, "mcp", 2);
  for (let i = 1; i < 64; i++) await firstPage(l, "mcp", 2);
  const tooBig = await l.read({ runtimeId: RID, kind: "mcp", limit: 2 }, budget(), caller({ fits: () => false }));
  const still = await l.read({ runtimeId: RID, kind: "mcp", cursor: oldest.nextCursor! }, budget(), caller());
  check("F7 a page refused resource-exhausted at the cursor bound mints no cursor, so the oldest cursor still pages",
    verdict(tooBig) === "resource-exhausted/not-executed" && still.ok, [verdict(tooBig), verdict(still)]);
  const g = fake(["settings"], ["setting-set"]);
  g.rows.set("settings", [{ id: id("set2"), title: "Odd", scope: "profile", actions: [{ action: "setting-set", availability: "enabled" }], setting: "odd", value: "a", choices: 5, editable: true } as unknown as NativeRow]);
  let odd: string;
  try {
    odd = verdict(await open(g).l.read({ runtimeId: RID, kind: "settings" }, budget(), caller()));
  } catch (e) {
    odd = `threw ${(e as Error).message}`;
  }
  check("F7 a malformed typed field is a controlled internal refusal, never a throw", odd === "internal/not-executed", odd);
}

mock.timers.reset();
finish();
