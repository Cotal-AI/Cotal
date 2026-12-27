/**
 * A Jcode seat's native controls (SPEC 13.22, revision 11) through the shipped dispatcher and the
 * shipped native lane, over a fake Harness client that answers as Jcode 0.99.0 was measured to.
 *
 * Covered: the catalog lists sessions, history and, only while the bridge advertises
 * `runtime_commands`, extensions; the sessions view shows the seat's own session first and current,
 * archived and saved sessions of the seat's folder, and no session of another folder, with no native
 * id, path or working dir in any row; history pages the seat's own session in order, user and
 * assistant text only, a long message cut and marked, and refuses another session's history as
 * `unavailable`, never an empty page; a page after a new message is a changed view; skills carry the
 * project or profile scope and no path or installer; `session-rename` renames the seat's own session
 * with Jcode's own request and is read back before it counts as applied; it is refused, with nothing
 * sent to Jcode, during a turn, for a title that is not one line or reads as a command or a link, and
 * for a row whose session Jcode no longer lists; a rename Jcode refuses is `refused`, and one whose
 * read-back disagrees is `unknown`; a rename holds the session as a model switch does, then releases
 * it; the rev 10 `rename`, `rewind` and `compact` commands still run and make every earlier revision
 * stale; a turn's end and a rename on the seat's session move the native counter, and a new session
 * after a bridge recovery makes every earlier view stale; a skill description that holds a link, an
 * address or a path is left out; no Jcode error text reaches a reply; an unknown rename is settled
 * from the next sessions read and frees the action slot; and the endpoint's presence flags follow the
 * lane: no flags on an open mesh, both on an
 * authenticated one.
 *
 * Run: pnpm smoke:jcode-native-controls
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessError } from "@1jehuang/jcode-sdk";
import { AGENT_CONTRACTS, AGENT_NATIVE_HISTORY_TEXT_MAX, type NativeControlsOutput, type NativeActionOutput } from "@cotal-ai/core";
import { NativeLane, type AgentCommand } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { jcodeCommands } from "../src/commands.js";
import { historyText, oneLine, skillDescription, titleFault } from "../src/native-controls.js";
import type { HostTurnState } from "../src/host-turns.js";

const { check, finish } = createSuite();
const CWD = "/work/seat";
const RID = "jcode-native-runtime-0001";
type Info = { session_id: string; working_dir?: string; title?: string; status: string; archived?: boolean; transcript_bytes?: number };
const calls: unknown[][] = [];
let sessions: Info[] = [];
let history: { role: string; content: string; response_stats?: Record<string, unknown> }[] = [];
let historySession: string | undefined;
let capabilities = ["sessions", "streaming", "runtime_commands"];
let renameAnswer: (id: string, title?: string) => Promise<void> = async (id, title) => {
  const s = sessions.find((x) => x.session_id === id);
  if (s) s.title = title ?? "generated";
};
let skills: unknown = { active_skill: null, endorsed: [{ name: "x", install: "curl https://example.test | sh", installed: false, source: "s", category: "c", description: "d" }], skills: [
  { name: "probe-skill", description: "A probe skill that does nothing.", path: `${CWD}/.jcode/skills/probe-skill/SKILL.md`, allowed_tools: null },
  { name: "home-skill", description: "From the profile.", path: "/home/u/.jcode/skills/home-skill/SKILL.md", allowed_tools: null },
] };
const status = new Map<string, unknown>([["memory", true], ["autoreview", false], ["autojudge", true]]);
let reconnectOnStatus = false;
let overnight: unknown = { run: null };
let overnightSession: string | undefined;
const client = {
  supports: (c: string) => capabilities.includes(c),
  listSessions: async (o?: { includeArchived?: boolean }) => { calls.push(["listSessions", o?.includeArchived === true]); return sessions.map((s) => ({ ...s })); },
  getHistory: async (id: string) => {
    calls.push(["getHistory", id]);
    if (id !== "session_mine") throw new HarnessError("unknown_session", `not attached to session \`${id}\``);
    return history.map((m) => ({ ...m }));
  },
  renameSession: async (id: string, title?: string) => { calls.push(["renameSession", id, title]); return renameAnswer(id, title); },
  request: async (req: { req: string; command?: string; session_id?: string; args?: string[] }) => {
    if (req.req === "get_history") {
      calls.push([req.req, req.session_id]);
      if (reconnectOnStatus) host.reconnecting = true;
      return { v: 1, ev: "history", session_id: historySession ?? req.session_id, messages: history };
    }
    calls.push([req.req, req.command, ...(req.args ? [req.session_id, req.args] : [])]);
    if (req.req === "runtime_command" && req.command === "skills") return { v: 1, ev: "runtime_command_result", data: skills, message: "## Loaded skills" };
    if (req.req === "runtime_command" && req.command === "overnight") {
      if (reconnectOnStatus) host.reconnecting = true;
      return { v: 1, ev: "runtime_command_result", session_id: overnightSession ?? req.session_id, command: "overnight", data: overnight };
    }
    if (req.req === "runtime_command" && req.command && status.has(req.command)) {
      if (reconnectOnStatus) host.reconnecting = true;
      return { v: 1, ev: "runtime_command_result", data: { enabled: status.get(req.command), activity: "private-fixture-activity", path: "/private/profile" } };
    }
    return { v: 1, ev: "error", code: "unknown_request", message: "unknown request" };
  },
  cancel: async () => {},
  compact: async (id: string) => { calls.push(["compact", id]); return "compaction scheduled"; },
  rewind: async (id: string, n: number) => { calls.push(["rewind", id, n]); },
};
type Host = Pick<HostTurnState, "client" | "sessionId" | "turnActive" | "driving" | "isQuiesced" | "reconnecting" | "historyPoints" | "jcodeHome" | "cotalMcpTools">;
const host = { client, sessionId: "session_mine", turnActive: false, driving: false, reconnecting: false } as unknown as Host;
let idles = 0;
const dispatcher = jcodeCommands(host as never, async () => { throw new Error("no turn in this smoke"); }, () => { idles++; }, CWD);
const native = dispatcher.native!;

let envelopes = 0;
const caller = () => ({ self: false, caller: `u_${"a".repeat(26)}.web.${"w".repeat(26)}`, envelopeId: `env-${++envelopes}`, runtimeId: RID });
const budget = () => ({ deadlineMs: 25_000, receivedAt: performance.now() });
const lane = new NativeLane();
lane.bindRuntime({ id: RID, startedAt: 1 });
lane.attach(native, true);
/** A page as the suite reads it: every kind's rows, with the fields the checks look at. */
type Row = { id: string; kind: string; writable: boolean; title: string; scope: string; state: string; current?: true; actions: unknown[]; role: string; text: string; cut?: true; category: string; description?: string };
type Read = { runtime: NativeControlsOutput["runtime"]; kind: string; revision: string; items: Row[]; nextCursor?: string };
const read = async (kind: string, extra: Record<string, unknown> = {}) => lane.read({ runtimeId: RID, kind, ...extra } as never, budget(), caller()) as Promise<{ ok: true; data: Read } | { ok: false; code: string; outcome: string; message: string }>;
let keys = 0;
const act = async (revision: string, resourceId: string, title: unknown) =>
  lane.act({ runtimeId: RID, revision, key: `rename-key-${String(++keys).padStart(8, "0")}`, action: "session-rename", resourceId, args: { title } as never }, budget(), caller()) as Promise<{ ok: true; data: NativeActionOutput } | { ok: false; code: string }>;
const state = (r: { ok: boolean; data?: NativeActionOutput; code?: string }) => (r.ok ? r.data!.state.status + ("code" in r.data!.state ? `/${r.data!.state.code}` : "") : `wire ${r.code}`);
const json = (v: unknown) => JSON.stringify(v);

async function verifyPoints(): Promise<void> {
  host.historyPoints = true;
  const c = await read("catalog");
  const empty = await read("checkpoints");
  check("qualified conversation points are read-only and an empty native transcript is empty",
    c.ok && c.data.items.some((r) => r.kind === "checkpoints" && !r.writable) && empty.ok && empty.data.items.length === 0);
  const stats = { input_tokens: 7, output_tokens: 5 };
  history = [
    { role: "user", content: "private first prompt" }, { role: "assistant", content: "private first reply", response_stats: stats },
    { role: "tool", content: "private tool result", response_stats: stats }, { role: "user", content: "private second prompt" },
    { role: "assistant", content: "private intermediate reply", response_stats: { input_tokens: 3 } },
    { role: "assistant", content: "private second reply", response_stats: stats },
  ];
  const at = calls.length;
  const first = await read("checkpoints", { limit: 1 });
  const second = first.ok && first.data.nextCursor ? await read("checkpoints", { cursor: first.data.nextCursor }) : undefined;
  check("only two marked assistant replies page as closed, private points on the attached session",
    first.ok && second?.ok === true && first.data.revision === second.data.revision && !second.data.nextCursor &&
      [...first.data.items, ...second.data.items].length === 2 &&
      [...first.data.items, ...second.data.items].every((r) => r.title === "Conversation point" && r.scope === "session" && !r.actions.length) &&
      !/private|session_mine|input_tokens/.test(json([first, second])) && json(calls.slice(at)) === json([["get_history", "session_mine"], ["get_history", "session_mine"]]));
  history[0] = { role: "user", content: "replacement private prefix" };
  const stale = first.ok && first.data.nextCursor ? await read("checkpoints", { cursor: first.data.nextCursor }) : undefined;
  check("a rewritten prefix invalidates the old page even without a notification", stale?.ok === false && stale.code === "failed-precondition", stale);
  host.turnActive = true;
  const busyCalls = calls.length;
  const busy = await read("checkpoints");
  host.turnActive = false;
  check("a busy seat sends no checkpoint request", !busy.ok && busy.code === "unavailable" && calls.length === busyCalls, busy);
  historySession = "other-session";
  const foreign = await read("checkpoints");
  historySession = undefined;
  reconnectOnStatus = true;
  const moved = await read("checkpoints");
  reconnectOnStatus = false;
  host.reconnecting = false;
  check("an answer from another session or a reconnecting bridge is not a view", !foreign.ok && foreign.code === "unavailable" && !moved.ok && moved.code === "unavailable");
  history = [];
  host.historyPoints = false;
}

const run = async (): Promise<void> => {
  // ── catalog and negotiation ──
  let c = await read("catalog");
  check("the catalog lists tasks beside the other reads, only sessions writable",
    c.ok && json(c.data.items) === json(["extensions", "sessions", "history", "tasks", "settings"].map(kind => ({ kind, writable: kind === "sessions" }))), c);
  capabilities = ["sessions", "streaming"];
  c = await read("catalog");
  const unavailable = await Promise.all(["extensions", "settings", "tasks"].map(kind => read(kind)));
  check("without runtime_commands, extensions, settings and tasks are unserved",
    c.ok && json(c.data.items.map((i) => i.kind)) === json(["sessions", "history"]) && unavailable.every(r => !r.ok && r.code === "unimplemented"), { c, unavailable });
  capabilities = ["sessions", "streaming", "runtime_commands"];
  for (const kind of ["mcp", "checkpoints", "accounts", "limits", "rules", "hooks"]) {
    const r = await read(kind);
    check(`${kind} is not served: unimplemented, not an empty page`, !r.ok && r.code === "unimplemented" && r.outcome === "not-executed", r);
  }

  await verifyPoints();

  // ── settings ──
  const callsBefore = calls.length;
  const settings = await read("settings");
  const settingsRows = settings.ok ? settings.data.items as (Row & { setting: string; value: boolean; editable: boolean })[] : [];
  check("settings return exactly the three session status booleans with no writes or private fields",
    settings.ok && AGENT_CONTRACTS["native-controls"].output.validate(settings.data) &&
      json(settingsRows.map((r) => [r.setting, r.value])) === json([["memory", true], ["autoreview", false], ["autojudge", true]]) &&
      settingsRows.every((r) => r.scope === "session" && !r.editable && !r.actions.length) && !/private|session_mine/.test(json(settings)), settings);
  check("settings use explicit status on the attached session, never the default toggle arguments",
    json(calls.slice(callsBefore)) === json(["memory", "autoreview", "autojudge"].map((setting) => ["runtime_command", setting, "session_mine", ["status"]])));
  const firstSetting = await read("settings", { limit: 1 });
  status.set("autojudge", false);
  const staleSettings = firstSetting.ok && firstSetting.data.nextCursor ? await read("settings", { limit: 1, cursor: firstSetting.data.nextCursor }) : undefined;
  check("a changed setting invalidates the old page", staleSettings?.ok === false && staleSettings.code === "failed-precondition", staleSettings);
  status.set("memory", "unknown");
  const invalidSetting = await read("settings");
  check("a malformed status fails the read instead of inventing or mixing values", !invalidSetting.ok && invalidSetting.code === "unavailable", invalidSetting);
  status.set("memory", true);
  host.turnActive = true;
  const callsBeforeBusy = calls.length;
  const busySettings = await read("settings");
  host.turnActive = false;
  check("a known busy seat sends no status command", !busySettings.ok && busySettings.code === "unavailable" && calls.length === callsBeforeBusy, busySettings);
  reconnectOnStatus = true;
  const moved = await read("settings");
  reconnectOnStatus = false;
  host.reconnecting = false;
  check("a reconnect while a status is in flight refuses the view without reading another setting",
    !moved.ok && moved.code === "unavailable" && calls.length === callsBeforeBusy + 1, moved);

  // ── Overnight status ──
  const beforeTasks = calls.length;
  const emptyTasks = await read("tasks");
  check("Overnight reads explicit status once; native run:null is an empty page",
    emptyTasks.ok && emptyTasks.data.items.length === 0 && json(calls.slice(beforeTasks)) === json([["runtime_command", "overnight", "session_mine", ["status"]]]));
  const manifest = { version: 1, run_id: "private-run-id", parent_session_id: "session_mine", coordinator_session_id: "foreign-coordinator",
    status: "cancel_requested", mission: "private mission", run_dir: "/private/task-dir" };
  overnight = manifest;
  const cancelled = await read("tasks");
  check("a cancellation request is not a stopped run and no native ID, path or mission leaks",
    cancelled.ok && AGENT_CONTRACTS["native-controls"].output.validate(cancelled.data) && cancelled.data.items.length === 1 &&
      cancelled.data.items[0]?.state === "unknown" && !cancelled.data.items[0]?.actions.length && !/private|session_mine|foreign-coordinator/.test(json(cancelled)));
  overnight = { ...manifest, parent_session_id: "another-session" };
  const otherRun = await read("tasks");
  overnight = manifest;
  overnightSession = "another-session";
  const otherReply = await read("tasks");
  overnightSession = undefined;
  check("a foreign run or reply session fails closed", !otherRun.ok && otherRun.code === "unavailable" && !otherReply.ok && otherReply.code === "unavailable");
  host.turnActive = true;
  const beforeBusyTasks = calls.length;
  const busyTasks = await read("tasks");
  host.turnActive = false;
  check("a running seat sends no Overnight read", !busyTasks.ok && busyTasks.code === "unavailable" && calls.length === beforeBusyTasks);
  reconnectOnStatus = true;
  const movedTasks = await read("tasks");
  reconnectOnStatus = false;
  host.reconnecting = false;
  check("Overnight replies from a seat that started reconnecting are discarded", !movedTasks.ok && movedTasks.code === "unavailable");

  // ── sessions ──
  sessions = [
    { session_id: "session_other_b", working_dir: CWD, title: "Beta work", status: "idle", transcript_bytes: 9 },
    { session_id: "session_mine", working_dir: CWD, title: "Seat session", status: "attached", transcript_bytes: 30 },
    { session_id: "session_old", working_dir: CWD, title: "Alpha\u0007old\nline", status: "idle", archived: true },
    { session_id: "session_elsewhere", working_dir: "/work/other", title: "Not ours", status: "idle" },
    { session_id: "session_untitled", working_dir: CWD, status: "idle" },
  ];
  calls.length = 0;
  const s = await read("sessions");
  const rows = s.ok ? (s.data.items as { id: string; title: string; state: string; current?: true; actions: unknown[]; scope: string }[]) : [];
  check("sessions lists the seat's folder only, its own session first and current, with archived and saved states",
    s.ok && json(rows.map((r) => [r.title, r.state, r.current ?? false])) === json([["Seat session", "active", true], ["Alpha old line", "archived", false], ["Beta work", "saved", false], ["Jcode session", "saved", false]]), rows);
  check("only the seat's own session offers session-rename, enabled", rows[0]?.actions.length === 1 && json(rows[0]?.actions) === json([{ action: "session-rename", availability: "enabled" }]) && rows.slice(1).every((r) => r.actions.length === 0), rows);
  check("the listing asks Jcode for archived sessions too", json(calls) === json([["listSessions", true]]), calls);
  const wire = json(s);
  check("no native id, working dir or path reaches a row", !/session_|\/work\//.test(wire), wire);
  check("every page matches the revision 11 output schema", s.ok && AGENT_CONTRACTS["native-controls"].output.validate(s.data));
  const pageOne = await read("sessions", { limit: 2 });
  const pageTwo = pageOne.ok && pageOne.data.nextCursor ? await read("sessions", { cursor: pageOne.data.nextCursor }) : undefined;
  check("sessions page in a stable order under one revision",
    pageOne.ok && pageTwo?.ok === true && pageTwo.data.revision === pageOne.data.revision && json([...pageOne.data.items, ...pageTwo.data.items].map((r) => r.id)) === json(rows.map((r) => r.id)) && !pageTwo.data.nextCursor, { pageOne, pageTwo });
  const mine = rows[0]!.id;
  const other = rows[2]!.id;

  // ── history ──
  history = [
    { role: "user", content: "first line\nsecond line\u0007bell" },
    { role: "assistant", content: "ANSWER-TOKEN" },
    { role: "tool", content: "raw tool output must not show" },
    { role: "user", content: "x".repeat(AGENT_NATIVE_HISTORY_TEXT_MAX + 10) },
  ];
  const h = await read("history", { resourceId: mine });
  const hrows = h.ok ? (h.data.items as { role: string; text: string; cut?: true }[]) : [];
  check("history reads the seat's own session in order, user and assistant only, newlines kept",
    h.ok && json(hrows.map((r) => r.role)) === json(["user", "assistant", "user"]) && hrows[0]!.text === "first line\nsecond line bell" && hrows[1]!.text === "ANSWER-TOKEN" && !json(h).includes("raw tool output"), hrows);
  check("a long message is cut at 4096 code points and marked", hrows[2]?.cut === true && Array.from(hrows[2]!.text).length === AGENT_NATIVE_HISTORY_TEXT_MAX);
  const h1 = await read("history", { resourceId: mine, limit: 1 });
  history.push({ role: "assistant", content: "LATER" });
  const h2 = h1.ok && h1.data.nextCursor ? await read("history", { resourceId: mine, cursor: h1.data.nextCursor }) : undefined;
  check("a history page after a new message belongs to a changed view", h2 !== undefined && !h2.ok && h2.code === "failed-precondition", h2);
  const foreign = await read("history", { resourceId: other });
  check("another session's history is unavailable, never an empty page", !foreign.ok && foreign.code === "unavailable" && foreign.outcome === "not-executed", foreign);
  const unknown = await read("history", { resourceId: "A".repeat(43) });
  check("a resource id that is no row of the latest sessions view is not-found", !unknown.ok && unknown.code === "not-found", unknown);

  // ── skills ──
  const e = await read("extensions");
  const erows = e.ok ? (e.data.items as { title: string; scope: string; category: string; description?: string; actions: unknown[] }[]) : [];
  check("skills list as skills with their project or profile scope and description, no actions",
    json(erows.map((r) => [r.title, r.scope, r.category, r.actions.length])) === json([["home-skill", "profile", "skill", 0], ["probe-skill", "project", "skill", 0]]) && erows[1]?.description === "A probe skill that does nothing.", erows);
  check("no skill path, installer command or catalog recommendation reaches a row", !/\/home\/|SKILL\.md|curl|example\.test/.test(json(e)), json(e));
  skills = { skills: [{ description: "no name" }] };
  const broken = await read("extensions");
  check("a skill without a name is a read failure, not a guessed row", !broken.ok && broken.code === "unavailable", broken);
  skills = { skills: [] };
  const empty = await read("extensions");
  check("an empty skill list is a real empty page", empty.ok && empty.data.items.length === 0, empty);

  // ── session-rename ──
  let view = await read("sessions");
  const rev = view.ok ? view.data.revision : "";
  calls.length = 0;
  for (const [title, why] of [["two\nlines", "two lines"], [" padded", "leading space"], ["/reload", "a slash command"], ["see https://example.test", "a link"], ["t".repeat(121), "over 120"]] as const) {
    const r = await act(rev, mine, title);
    check(`a title with ${why} is refused bad-request`, state(r) === "refused/bad-request", r);
  }
  check("no refused title reached Jcode", !calls.some((x) => x[0] === "renameSession"), calls);
  const otherRow = await act(rev, other, "Renamed other");
  check("rename of another session row, which offers none, is refused before Jcode is asked", state(otherRow) === "wire failed-precondition" && !calls.some((x) => x[0] === "renameSession"), otherRow);
  host.turnActive = true;
  const during = await act(rev, mine, "During a turn");
  host.turnActive = false;
  check("rename during a turn is refused before Jcode is asked", state(during) === "refused/failed-precondition" && !calls.some((x) => x[0] === "renameSession"), during);
  host.isQuiesced = () => true;
  const asleep = await act(rev, mine, "While asleep");
  delete host.isQuiesced;
  check("a quiesced host refuses rename without calling Jcode", state(asleep) === "refused/failed-precondition" &&
    !calls.some((x) => x[0] === "renameSession"), asleep);
  idles = 0;
  let drivingWhileRenaming = false;
  renameAnswer = async (id, title) => { drivingWhileRenaming = host.driving; const x = sessions.find((y) => y.session_id === id); if (x) x.title = title; };
  const ok = await act(rev, mine, "Renamed by owner");
  check("rename of the seat's own session is applied after Jcode lists the new title",
    state(ok) === "applied" && sessions.find((x) => x.session_id === "session_mine")?.title === "Renamed by owner" && calls.some((x) => json(x) === json(["renameSession", "session_mine", "Renamed by owner"])), ok);
  check("the rename held the session like a model switch, then released it and drove what waited", drivingWhileRenaming && !host.driving && idles === 1, { drivingWhileRenaming, driving: host.driving, idles });
  const stale = await act(rev, mine, "Second rename");
  check("the revision read before the rename is stale after it", state(stale) === "wire failed-precondition", stale);
  view = await read("sessions");
  check("a fresh read shows the new title on the current row", view.ok && (view.data.items[0] as { title: string }).title === "Renamed by owner", view);
  renameAnswer = async () => { throw new HarnessError("unknown_session", "not attached to session `session_mine`"); };
  const refused = await act((view as { data: Read }).data.revision, mine, "Refused title");
  check("a rename Jcode refuses is refused, and Jcode's text with its session id stays off the wire",
    state(refused) === "refused/failed-precondition" && !json(refused).includes("session_mine") && !json(refused).includes("not attached"), refused);
  view = await read("sessions");
  renameAnswer = async () => {};
  const mismatch = await act((view as { data: Read }).data.revision, mine, "Not read back");
  check("a rename whose read-back disagrees is unknown, not applied", state(mismatch) === "unknown", mismatch);
  const blocked = await act((view as { data: Read }).data.revision, mine, "After unknown");
  check("while it is unknown the rename keeps the slot: the next action is refused", state(blocked) === "wire unavailable" || state(blocked) === "wire failed-precondition", blocked);
  view = await read("sessions");
  const settledState = mismatch.ok ? lane.state({ runtimeId: RID, key: mismatch.data.key }, caller()) : undefined;
  check("the next sessions read settles it from Jcode's own listing: another title reads refused",
    settledState?.ok === true && settledState.data.state.status === "refused", settledState);
  view = await read("sessions");
  renameAnswer = async (id, title) => { const x = sessions.find((y) => y.session_id === id); if (x) x.title = title; };
  const freed = await act((view as { data: Read }).data.revision, mine, "After settle");
  check("once settled the slot is free: the next rename is applied", state(freed) === "applied", freed);
  view = await read("sessions");
  let late = "";
  renameAnswer = async (id, title) => { late = title ?? ""; };
  const lateRename = await act((view as { data: Read }).data.revision, mine, "Lands late");
  const x = sessions.find((y) => y.session_id === "session_mine");
  if (x) x.title = late;
  view = await read("sessions");
  const lateState = lateRename.ok ? lane.state({ runtimeId: RID, key: lateRename.data.key }, caller()) : undefined;
  check("an unknown rename whose title a later read lists settles applied", state(lateRename) === "unknown" && lateState?.ok === true && lateState.data.state.status === "applied", { lateRename, lateState });

  // ── a second lane over a fresh dispatcher: gone session, rev 10 commands ──
  const lane2 = new NativeLane();
  lane2.bindRuntime({ id: RID, startedAt: 1 });
  const d2 = jcodeCommands(host as never, async () => { throw new Error("no turn"); }, () => {}, CWD);
  lane2.attach(d2.native!, true);
  const read2 = async (kind: string) => lane2.read({ runtimeId: RID, kind } as never, budget(), caller()) as Promise<{ ok: true; data: Read } | { ok: false; code: string }>;
  renameAnswer = async (id, title) => { const x = sessions.find((y) => y.session_id === id); if (x) x.title = title; };
  let v2 = await read2("sessions");
  const seq0 = lane2.seq;
  calls.length = 0;
  const run2 = (name: string, args = "") => d2.dispatch({ target: "command", name, args } satisfies AgentCommand);
  await run2("rename", "From the command");
  await run2("rewind", "2");
  await run2("compact");
  check("rev 10 rename, rewind and compact still reach Jcode", json(calls.filter((x) => ["renameSession", "rewind", "compact"].includes(String(x[0])))) === json([["renameSession", "session_mine", "From the command"], ["rewind", "session_mine", 2], ["compact", "session_mine"]]), calls);
  check("each rev 10 session command moves the native counter", lane2.seq === seq0 + 3, { seq0, seq: lane2.seq });
  const afterCmd = await lane2.act({ runtimeId: RID, revision: (v2 as { data: Read }).data.revision, key: "rename-key-after-command", action: "session-rename", resourceId: (v2 as { data: Read }).data.items[0]!.id, args: { title: "Stale" } }, budget(), caller());
  check("a revision read before a rev 10 command is stale after it", !afterCmd.ok && afterCmd.code === "failed-precondition", afterCmd);
  v2 = await read2("sessions");
  sessions = sessions.filter((x) => x.session_id !== "session_mine");
  calls.length = 0;
  const gone = await lane2.act({ runtimeId: RID, revision: (v2 as { data: Read }).data.revision, key: "rename-key-gone-session", action: "session-rename", resourceId: (v2 as { data: Read }).data.items[0]!.id, args: { title: "Gone" } }, budget(), caller());
  check("rename of a session Jcode no longer lists is refused before Jcode is asked", gone.ok && gone.data.state.status === "refused" && !calls.some((x) => x[0] === "renameSession"), gone);

  // ── the lane's presence flags ──
  const open = new NativeLane();
  open.attach(d2.native!, false);
  const authed = new NativeLane();
  authed.attach(d2.native!, true);
  check("presence flags: none on an open mesh, controls and actions on an authenticated one",
    json(open.flags()) === json({ nativeControls: false, nativeActions: false }) && json(authed.flags()) === json({ nativeControls: true, nativeActions: true }));

  // ── helpers ──
  check("oneLine folds controls and bounds code points", oneLine("a\u0000b\nc", 120) === "a b c" && Array.from(oneLine("é".repeat(200), 120)!).length === 120 && oneLine("\u0007", 10) === undefined);
  check("historyText keeps newlines and replaces other controls", json(historyText("a\nb\u0001c")) === json({ text: "a\nb c" }));
  check("titleFault takes a plain label", titleFault("Release notes, part 2") === undefined && titleFault("") !== undefined);
  check("a skill description that holds a link, an address or a path is left out",
    ["see https://x.test", "go to www.x.test", "mail a@b.co", "reads /etc/hosts", "uses ~/notes", "in C:\\work", "run ./setup"].every((d) => skillDescription(d) === undefined)
    && skillDescription("Writes release notes, then checks them.") === "Writes release notes, then checks them.");

  // ── the counter follows the seat's own connection ──
  const handlers = new Map<string, ((e: unknown) => void)[]>();
  const evClient = { ...client, on: (kind: string, f: (e: unknown) => void) => { handlers.set(kind, [...(handlers.get(kind) ?? []), f]); return evClient; } };
  sessions = [{ session_id: "session_mine", working_dir: CWD, title: "Seat session", status: "attached" }];
  const evHost = { client: evClient, sessionId: "session_mine", turnActive: false, driving: false, reconnecting: false };
  const lane3 = new NativeLane();
  lane3.bindRuntime({ id: RID, startedAt: 1 });
  lane3.attach(jcodeCommands(evHost as never, async () => {}, () => {}, CWD).native!, true);
  const before3 = (await lane3.read({ runtimeId: RID, kind: "sessions" } as never, budget(), caller())) as { ok: boolean; data?: Read };
  const seq3 = lane3.seq;
  for (const f of handlers.get("turn_done") ?? []) f({ ev: "turn_done", session_id: "session_mine" });
  for (const f of handlers.get("turn_done") ?? []) f({ ev: "turn_done", session_id: "session_other" });
  check("a turn's end on the seat's session moves the counter once; another session's does not", lane3.seq === seq3 + 1, { seq3, seq: lane3.seq });
  const staleAfterTurn = await lane3.act({ runtimeId: RID, revision: before3.data!.revision, key: "rename-key-after-turn0", action: "session-rename", resourceId: before3.data!.items[0]!.id, args: { title: "Stale" } }, budget(), caller());
  check("a revision read before a turn ended is stale after it", !staleAfterTurn.ok && staleAfterTurn.code === "failed-precondition", staleAfterTurn);
  const seq4 = lane3.seq;
  evHost.sessionId = "session_new";
  sessions.push({ session_id: "session_new", working_dir: CWD, title: "After recovery", status: "attached" });
  const after4 = (await lane3.read({ runtimeId: RID, kind: "sessions" } as never, budget(), caller())) as { ok: boolean; code?: string };
  check("a new session bound after recovery moves the counter, and the read that saw it answers a changed view", lane3.seq > seq4 && !after4.ok && after4.code === "failed-precondition", { seq4, seq: lane3.seq, after4 });
  const fresh4 = (await lane3.read({ runtimeId: RID, kind: "sessions" } as never, budget(), caller())) as { ok: boolean; data?: Read };
  check("the next read shows the new current session", fresh4.ok && fresh4.data!.items[0]!.title === "After recovery" && fresh4.data!.items[0]!.current === true, fresh4);

  // ── MCP view (pre-mcp_ready and mcp_ready) ──
  const mcpDir = mkdtempSync(join(tmpdir(), "jcode-native-mcp-"));
  try {
    writeFileSync(join(mcpDir, "mcp.json"), JSON.stringify({
      servers: {
        cotal: {
          command: "/usr/bin/node",
          args: ["/private/dist/mcp.js"],
          env: { COTAL_JCODE_MCP_SOCKET: "/tmp/cotal-jcode-secret/relay.sock", COTAL_JCODE_MCP_TOKEN: "SECRET_RELAY_TOKEN" },
        },
        "extra-http": { type: "http", url: "https://mcp.example.test/v1?key=SECRET_URL_KEY", headers: { Authorization: "Bearer SECRET_BEARER" } },
        "disabled-srv": { command: "/bin/true", enabled: false },
        "non-runnable": { type: "unknown-transport" },
      },
    }));
    const mcpHandlers = new Map<string, ((e: unknown) => void)[]>();
    let mcpCaps = ["sessions", "streaming", "runtime_commands"];
    const mcpClient = {
      ...client,
      supports: (cap: string) => mcpCaps.includes(cap),
      on: (kind: string, fn: (e: unknown) => void) => { mcpHandlers.set(kind, [...(mcpHandlers.get(kind) ?? []), fn]); return mcpClient; },
    };
    const mcpHost: Host = { client: mcpClient as never, sessionId: "session_mine", turnActive: false, driving: false, reconnecting: false, jcodeHome: mcpDir, cotalMcpTools: 18 };
    const mcpLane = new NativeLane();
    mcpLane.bindRuntime({ id: RID, startedAt: 1 });
    mcpLane.attach(jcodeCommands(mcpHost as never, async () => {}, () => {}, CWD).native!, true);
    const readMcp = async (kind = "mcp") => mcpLane.read({ runtimeId: RID, kind } as never, budget(), caller()) as Promise<{ ok: true; data: Read } | { ok: false; code: string }>;

    const mcpCat = await readMcp("catalog");
    check("with a private Jcode home, catalog advertises read-only mcp first",
      mcpCat.ok && mcpCat.data.items[0]?.kind === "mcp" && mcpCat.data.items[0]?.writable === false, mcpCat);

    const legacyMcp = await readMcp();
    const legacyRows = legacyMcp.ok ? (legacyMcp.data.items as (Row & { origin: string; transport: string; connection: string; enabled?: boolean; tools?: number })[]) : [];
    check("without mcp_ready, proven cotal reads connected with its tools, unstarted servers unknown, disabled servers disabled, and non-runnable skipped",
      legacyMcp.ok && AGENT_CONTRACTS["native-controls"].output.validate(legacyMcp.data) &&
        json(legacyRows.map((r) => [r.title, r.transport, r.connection, r.enabled, r.tools ?? null])) ===
          json([["cotal", "stdio", "connected", true, 18], ["disabled-srv", "stdio", "disabled", false, null], ["extra-http", "http", "unknown", true, null]]),
      legacyRows);
    check("no MCP command, path, socket, token, URL or bearer reaches a row",
      !/SECRET_|relay\.sock|mcp\.js|example\.test|\/usr\/bin/.test(json(legacyMcp)), json(legacyMcp));

    const writeRefused = legacyMcp.ok ? await mcpLane.act({
      runtimeId: RID, revision: legacyMcp.data.revision, key: "mcp-write-refused-key", action: "mcp-disable", resourceId: legacyRows[0]!.id, args: {} as never,
    }, budget(), caller()) : undefined;
    check("MCP write actions are refused unimplemented", writeRefused?.ok === false && writeRefused.code === "unimplemented", writeRefused);

    mcpCaps = ["sessions", "streaming", "runtime_commands", "mcp_ready"];
    const connectingMcp = await readMcp();
    const connectingRows = connectingMcp.ok ? (connectingMcp.data.items as (Row & { connection: string })[]) : [];
    check("with mcp_ready advertised, startup enabled servers read connecting before mcp_ready arrives",
      connectingMcp.ok && json(connectingRows.map((r) => [r.title, r.connection])) ===
        json([["cotal", "connecting"], ["disabled-srv", "disabled"], ["extra-http", "connecting"]]), connectingRows);

    const seqBeforeReady = mcpLane.seq;
    for (const fn of mcpHandlers.get("mcp_ready") ?? []) {
      fn({ ev: "mcp_ready", session_id: "session_mine", tool_count: 19, failed_servers: ["extra-http"] });
    }
    check("mcp_ready for the attached session moves the native counter", mcpLane.seq === seqBeforeReady + 1);
    writeFileSync(join(mcpDir, "mcp.json"), JSON.stringify({
      mcpServers: {
        cotal: { command: "/usr/bin/node", args: ["/private/dist/mcp.js"] },
        "extra-http": { url: "https://mcp.example.test/v1" },
        "disabled-srv": { command: "/bin/true", disabled: true },
        "added-later": { type: "sse", url: "https://mcp.example.test/sse" },
      },
    }));
    const settledMcp = await readMcp();
    const settledRows = settledMcp.ok ? (settledMcp.data.items as (Row & { transport: string; connection: string; enabled?: boolean; tools?: number })[]) : [];
    check("after mcp_ready, connected server carries tool_count, failed server reads failed, and a post-startup addition reads unknown",
      settledMcp.ok && AGENT_CONTRACTS["native-controls"].output.validate(settledMcp.data) &&
        json(settledRows.map((r) => [r.title, r.transport, r.connection, r.enabled, r.tools ?? null])) ===
          json([["added-later", "sse", "unknown", true, null], ["cotal", "stdio", "connected", true, 19], ["disabled-srv", "stdio", "disabled", false, null], ["extra-http", "http", "failed", true, null]]),
      settledRows);
  } finally {
    rmSync(mcpDir, { recursive: true, force: true });
  }
};

await run();
finish();
