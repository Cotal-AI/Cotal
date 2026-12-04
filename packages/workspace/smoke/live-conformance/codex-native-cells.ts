/**
 * Cells 16 to 24 for Codex (revision 11 native controls), against the real `codex app-server` the
 * seat runs. The Codex seat reads typed views and renames its own session; each cell observes a read
 * against what the seat's own Codex holds, the refusals for what it does not serve, and the rename
 * against Codex's own session index on disk.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AGENT_CONTRACTS, type ModelChoicesOutput, type NativeActionOutput } from "@cotal-ai/core";
import { call, cell, idle, nativeRead, nativeUnavailable, notServed, runStarts, steerKey, token, turnFor, until, type Cell, type CellResult, type PiRead, type SeatProbe } from "./cells.js";
import { codexExtensionCursorProof } from "./codex-extension-cells.js";
import { codexSubagentProof } from "./codex-subagent-cells.js";

const KINDS = "mcp,extensions,sessions,history,tasks,accounts,limits,hooks,settings";
const checkpointsExpected = (version?: string) => version === "codex-cli 0.172.0" || version === "codex-cli 0.173.0";

/** The Codex native cells, by number, each with its name. */
export const CODEX_NATIVE_CELLS: Readonly<Record<number, readonly [string, Cell]>> = {
  16: ["Codex native discovery and second owner connection", async (p, ctx) => {
    const catalog = await nativeRead(p, "catalog");
    if (!catalog.ok) return nativeUnavailable(16, "native discovery", catalog);
    const kinds = catalog.data.items.map((row) => row.kind).join(",");
    const other = await ctx.connectOwner();
    try {
      const again = await nativeRead({ ...p, mesh: other }, "catalog");
      const served = p.mesh.served(p.seat);
      const writable = catalog.data.items.filter((row) => row.writable).map((row) => row.kind).join(",");
      const expected = checkpointsExpected(ctx.codexVersion) ? KINDS.replace("history,", "history,checkpoints,") : KINDS;
      const ok = kinds === expected && writable === "sessions" && served?.nativeControls === true && served.nativeActions === true &&
        again.ok && JSON.stringify(again.data) === JSON.stringify(catalog.data);
      if (ok && p.providerSaw && checkpointsExpected(ctx.codexVersion)) return codexModelsProof(p, ctx, catalog.data.runtime.id);
      return cell(16, "native discovery", ok ? "pass" : "fail", `catalog ${kinds}; writable ${writable || "none"}; presence nativeControls ${served?.nativeControls}, nativeActions ${served?.nativeActions}; second owner connection identical ${again.ok && JSON.stringify(again.data) === JSON.stringify(catalog.data)}`);
    } finally { await other.close(); }
  }],
  17: ["Codex native controls answer only the owner caller", async (p, ctx) => {
    const catalog = await nativeRead(p, "catalog");
    if (!catalog.ok) return nativeUnavailable(17, "native owner admission", catalog);
    const denied = await ctx.nativeObserverRefused?.(p.seat, catalog.data.runtime.id);
    if (denied === undefined) return cell(17, "native owner admission", "no-evidence", "the open mesh has no restricted observer; run with COTAL_LIVE_STATIC_AUTH=1");
    const privateRows = catalog.data.items.every((r) => Object.keys(r).every((key) => key === "kind" || key === "writable"));
    return cell(17, "native owner admission", denied && privateRows ? "pass" : "fail", `restricted static observer denied ${denied}; discovery holds only kind and writable ${privateRows}`);
  }],
  18: ["Codex MCP status of the seat's own servers", async (p, ctx) => {
    const mcp = await nativeRead(p, "mcp");
    if (!mcp.ok) return nativeUnavailable(18, "native MCP", mcp);
    const rows = mcp.data.items;
    const cotal = rows.find((r) => r.title === "cotal");
    const connected = cotal?.origin === "configured" && cotal.connection === "connected" && cotal.transport === "http" && cotal.scope === "session" && (cotal.tools ?? 0) > 0;
    const text = JSON.stringify(mcp.data);
    const quiet = rows.every((r) => r.actions.length === 0) && !/127\.0\.0\.1|localhost|bearer|token/i.test(text) && !text.includes(ctx.cwd);
    return cell(18, "native MCP", connected && quiet ? "pass" : "fail", `${rows.length} servers; the seat's own Cotal server connected over http with ${cotal && "tools" in cotal ? cotal.tools : "no"} tools ${connected}; no action, URL or token ${quiet}`);
  }],
  19: ["Codex skills and plugins as the seat's Codex finds them", async (p, ctx) => {
    const ext = await nativeRead(p, "extensions");
    if (!ext.ok) return nativeUnavailable(19, "native extensions", ext);
    const rows = ext.data.items;
    const listed = await call<{ supported: boolean; commands?: { name: string; target: string }[] }>(p, "commands");
    const skills = rows.filter((r) => r.category === "skill");
    const commands = listed.ok ? (listed.data.commands ?? []).filter((c) => c.target === "skill").length : -1;
    const closed = rows.every((r) => (r.category === "skill" || r.category === "plugin") && r.actions.length === 0) && rows.filter((r) => r.category === "plugin").every((r) => r.origin === "installed");
    const text = JSON.stringify(ext.data);
    const noPaths = !text.includes(ctx.cwd) && !text.includes(".cotal") && !text.includes("SKILL.md");
    const ok = skills.length > 0 && commands === skills.filter((s) => s.enabled !== false).length && closed && noPaths;
    if (ok && p.providerSaw && ctx.codexVersion === "codex-cli 0.172.0") return codexExtensionCursorProof(ctx);
    return cell(19, "native extensions", ok ? "pass" : "fail", `${skills.length} skills (commands lists ${commands}), ${rows.length - skills.length} installed plugins; no action or catalog row ${closed}; no path ${noPaths}`);
  }],
  20: ["Codex sessions and the seat's saved history", async (p, ctx) => codexHistoryProof(p, ctx)],
  21: ["Codex read-only conversation points", codexCheckpointProof],
  22: ["Codex account, limits and hooks read honestly; no native setting widens a lock", async (p) => codexAccountProof(p)],
  23: ["Codex tasks of the seat's thread", async (p, ctx) => {
    const tasks = await nativeRead(p, "tasks");
    if (!tasks.ok) return nativeUnavailable(23, "native tasks", tasks);
    const rows = tasks.data.items;
    const ok = rows.every((r) => r.actions.length === 0 && (r.taskType === "terminal" || r.taskType === "goal" || r.taskType === "agent"));
    if (ok && p.providerSaw && (ctx.codexVersion === "codex-cli 0.172.0" || ctx.codexVersion === "codex-cli 0.173.0")) {
      const subagent = await codexSubagentProof(p, ctx);
      if (subagent.verdict !== "pass") return subagent;
      const terminals = await codexTaskCursorProof(p, ctx);
      return cell(23, terminals.cell, terminals.verdict, `${subagent.detail}; ${terminals.detail}`);
    }
    return cell(23, "native tasks", ok ? "pass" : "fail", `${rows.length} tasks (${rows.map((r) => `${r.taskType}:${r.state}`).join(", ") || "a genuine empty list"}); no stop offer ${ok}`);
  }],
  24: ["Codex native reads fence a stale runtime, revision and cursor; the seat renames its own session once", async (p, ctx) => codexFenceProof(p, ctx)],
};

async function codexModelsProof(p: SeatProbe, ctx: Parameters<Cell>[1], runtime: string): Promise<CellResult> {
  const name = "native discovery and live model choices";
  const at = Date.now(), frames = p.frames().length;
  const model = "gpt-6.2-astra", effort = "medium", query = ` ${model.toUpperCase()} `;
  const first = await call<ModelChoicesOutput>(p, "model-choices", { query });
  if (!first.ok) return cell(16, name, "fail", `model-choices refused: ${first.code}`);
  const row = first.data.items[0];
  const listed = first.data.items.length === 1 && row?.model === model && row.variants.includes(effort) && !first.data.more;
  const closed = AGENT_CONTRACTS["model-choices"].output.validate(first.data) && !JSON.stringify(first.data).includes(ctx.cwd);
  const empty = await call<ModelChoicesOutput>(p, "model-choices", { query: "absent-fixture-model" });
  const other = await ctx.connectOwner();
  let agrees: boolean;
  try {
    const again = await call<ModelChoicesOutput>({ ...p, mesh: other }, "model-choices", { query });
    agrees = again.ok && JSON.stringify(again.data) === JSON.stringify(first.data);
  } finally { await other.close(); }
  const denied = await ctx.nativeObserverRefused?.(p.seat, first.data.runtime.id, "model-choices");
  const quiet = p.providerSaw?.(at).length === 0 && runStarts(p, frames).length === 0;
  const pinned = runtime === first.data.runtime.id;
  const ok = listed && closed && agrees && empty.ok && empty.data.items.length === 0 && denied !== false && quiet && pinned;
  return cell(16, name, ok ? "pass" : "fail", `listed ${listed}; closed ${closed}; second owner ${agrees}; empty ${empty.ok && !empty.data.items.length}; observer refused ${denied}; quiet ${quiet}; pinned ${pinned}`);
}

async function codexTaskCursorProof(p: SeatProbe, ctx: Parameters<Cell>[1]): Promise<CellResult> {
  const name = "native task cursor";
  const fresh = await ctx.respawn({ name: "codex-task-cursor-proof" });
  const gates = [token("CODEx-EXIT"), token("CODEx-EXIT")];
  try { return await taskCursorFixture(fresh, ctx, gates, name); }
  finally {
    for (const gate of gates) writeFileSync(join(ctx.cwd, gate), "");
    await fresh.mesh.despawn(fresh.seat);
  }
}

async function taskCursorFixture(p: SeatProbe, ctx: Parameters<Cell>[1], gates: readonly string[], name: string): Promise<CellResult> {
  for (const gate of gates) {
    const cmd = `for i in $(seq 1 400); do test -f ${gate} && exit 0; sleep 0.1; done`;
    const directive = `TOOL:exec_command:${JSON.stringify({ cmd, yield_time_ms: 1000 })}`;
    const turn = await turnFor(p, p.harness.prompt("Start a disposable background process.", directive), "TOOL-DONE", ctx.turnMs);
    if (!turn.replied || !await until(() => idle(p), ctx.turnMs)) return cell(23, name, "fail", "a fixture turn did not finish");
  }
  const first = await nativeRead(p, "tasks", { limit: 1 });
  if (!first.ok) return nativeUnavailable(23, name, first);
  if (!first.data.nextCursor) return cell(23, name, "fail", "the fixture did not produce two background rows");
  const second = await nativeRead(p, "tasks", { cursor: first.data.nextCursor });
  if (!second.ok || second.data.nextCursor || second.data.revision !== first.data.revision) return cell(23, name, "fail", "the populated tasks did not page under one revision");
  const rows = [...first.data.items, ...second.data.items];
  const closed = rows.length === 2 && new Set(rows.map((r) => r.id)).size === 2 && rows.every((r) =>
    r.title === "Background terminal" && r.taskType === "terminal" && r.state === "running" && r.scope === "session" && !r.actions.length) &&
    gates.every((gate) => !JSON.stringify(rows).includes(gate));
  if (!closed) return cell(23, name, "fail", "the two private terminal rows were not both running");
  const before = p.providerSaw?.(0).length;
  writeFileSync(join(ctx.cwd, gates[0]!), "");
  for (const end = Date.now() + 10_000; Date.now() < end; await sleep(250)) {
    const now = await nativeRead(p, "tasks");
    if (!now.ok || now.data.items.length !== 1) continue;
    const stale = await nativeRead(p, "tasks", { cursor: first.data.nextCursor });
    const changed = now.data.revision !== first.data.revision;
    const retired = !stale.ok && stale.code === "failed-precondition";
    const quiet = before !== undefined && before === p.providerSaw?.(0).length;
    return cell(23, name, changed && retired && quiet ? "pass" : "fail", `one process exited; revision changed ${changed}; previous cursor ${stale.ok ? "answered" : stale.code}; no new model request ${quiet}`);
  }
  return cell(23, name, "fail", "the signalled process did not leave the native task list");
}

async function codexCheckpointProof(p: SeatProbe, ctx: Parameters<Cell>[1]): Promise<CellResult> {
  const name = "native checkpoints";
  if (!checkpointsExpected(ctx.codexVersion)) {
    const r = await nativeRead(p, "checkpoints");
    return !r.ok && r.code === "unimplemented" ? notServed(21, name, r.error) : cell(21, name, "fail", r.ok ? "returned a view" : `${r.code}: ${r.error}`);
  }
  if (!p.providerSaw) return cell(21, name, "no-evidence", "the operator route has no disposable checkpoint fixture");
  const fresh = await ctx.respawn({ name: "codex-checkpoint-proof" });
  try { return await checkpointFixture(fresh, ctx, name); }
  finally { await fresh.mesh.despawn(fresh.seat); }
}

async function checkpointFixture(p: SeatProbe, ctx: Parameters<Cell>[1], name: string): Promise<CellResult> {
  const blank = await nativeRead(p, "checkpoints");
  if (!blank.ok) return nativeUnavailable(21, name, blank);
  if (blank.data.items.length) return cell(21, name, "fail", "a fresh thread had a conversation point");
  const markers = [token("PRIVATE-FIRST"), token("PRIVATE-SECOND")];
  for (const t of markers) {
    const run = await turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
    if (!run.replied || !await until(() => idle(p), ctx.turnMs)) return cell(21, name, "fail", "fixture turn did not finish");
  }
  const before = p.providerSaw?.(0).length;
  const own = await nativeRead(p, "sessions", { limit: 1 });
  const first = await nativeRead(p, "checkpoints", { limit: 1 });
  if (!first.ok) return nativeUnavailable(21, name, first);
  if (!first.data.nextCursor) return cell(21, name, "fail", "the first checkpoint page did not offer a cursor");
  const next = await nativeRead(p, "checkpoints", { cursor: first.data.nextCursor });
  if (!next.ok) return nativeUnavailable(21, name, next);
  const rows = [...first.data.items, ...next.data.items];
  const sessionId = own.ok && own.data.items[0]?.current ? own.data.items[0].id : undefined;
  const closed = rows.length === 2 && new Set(rows.map((r) => r.id)).size === 2 && !!sessionId && rows.every((r) =>
    r.sessionId === sessionId && r.title === "Conversation point" && r.checkpointType === "conversation" &&
    r.scope === "session" && Boolean(r.at) && !r.actions.length && !r.description && r.filesAffected === undefined);
  const paged = first.data.revision === next.data.revision && first.data.revision !== blank.data.revision && !next.data.nextCursor;
  const quiet = before !== undefined && p.providerSaw?.(0).length === before && markers.every((t) => !JSON.stringify(rows).includes(t));
  return cell(21, name, closed && paged && quiet ? "pass" : "fail", `fresh empty; two private conversation points ${closed}; consistent pages ${paged}; no text or inference ${quiet}`);
}

async function codexHistoryProof(p: SeatProbe, ctx: Parameters<Cell>[1]): Promise<CellResult> {
  const name = "native history";
  const t = token("CODEX-SAVED");
  const turn = await turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
  if (!turn.replied || !await until(() => idle(p), 30_000)) return cell(20, name, "fail", "fixture turn did not finish");
  const sessions = await nativeRead(p, "sessions");
  if (!sessions.ok) return nativeUnavailable(20, name, sessions);
  const own = sessions.data.items[0];
  const currents = sessions.data.items.filter((r) => r.current).length;
  if (!own?.current || own.state !== "active" || currents !== 1) return cell(20, name, "fail", `the seat's own thread is not the one current row (${currents} current)`);
  let cursor: string | undefined;
  let revision: string | undefined;
  const seen = new Set<string>();
  let user = false, reply = 0;
  for (let i = 0; i < 64 && !(user && reply); i++) {
    const page = await nativeRead(p, "history", { resourceId: own.id, limit: 1, ...(cursor ? { cursor } : {}) });
    if (!page.ok) return cell(20, name, "fail", `history page ${i + 1}: ${page.code}: ${page.error}`);
    if (revision !== undefined && page.data.revision !== revision) return cell(20, name, "fail", "the revision changed between pages of one view");
    revision = page.data.revision;
    const row = page.data.items[0];
    if (row && seen.has(row.id)) return cell(20, name, "fail", "a history row repeated across pages");
    if (row) seen.add(row.id);
    // Newest first: the reply carrying the token comes before the words that asked for it.
    if (row?.role === "assistant" && row.text.includes(t) && !user) reply = i + 1;
    if (row?.role === "user" && row.text.includes(t)) user = true;
    if (!page.data.nextCursor) break;
    cursor = page.data.nextCursor;
  }
  const foreign = await nativeRead(p, "history", { resourceId: "AAAAAAAAAAAAAAAAAAAAAAAA" });
  const ok = reply > 0 && user && !foreign.ok && foreign.code === "not-found";
  return cell(20, name, ok ? "pass" : "fail", `${sessions.data.items.length} sessions, own thread current; the reply with the token on page ${reply || "none"} before the user's words ${user}; an unlisted session ${foreign.ok ? "answered" : foreign.code}`);
}

async function codexAccountProof(p: SeatProbe): Promise<CellResult> {
  const name = "native account and settings";
  const started = Date.now();
  const [accounts, limits, hooks, settings, rules] = await Promise.all([
    nativeRead(p, "accounts"), nativeRead(p, "limits"), nativeRead(p, "hooks"), nativeRead(p, "settings"), nativeRead(p, "rules"),
  ]);
  if (!accounts.ok) return nativeUnavailable(22, name, accounts);
  const account = accounts.data.items[0];
  const honest = accounts.data.items.length === 1 && account !== undefined && Object.keys(account).every((k) => ["id", "title", "description", "scope", "actions", "state", "provider"].includes(k));
  // Limits need a ChatGPT login: without one the read is refused, never an empty list.
  const limitsHonest = limits.ok ? limits.data.items.every((r) => r.unit === "percent") : limits.code === "unavailable";
  const hooksOk = hooks.ok && hooks.data.items.every((r) => !r.editable && r.actions.length === 0);
  const unserved = !rules.ok && rules.code === "unimplemented";
  const settingsOk = settings.ok && settings.data.items.every((r) => !r.editable && !r.actions.length) &&
    (!p.providerSaw || JSON.stringify(settings.data.items.map((row) => [row.setting, row.scope, row.value])) === JSON.stringify([
      ["response-verbosity", "session", "low"], ["check-updates-on-startup", "session", false], ["web-search", "session", "cached"],
    ]));
  const quiet = !p.providerSaw || p.providerSaw(started).length === 0;
  const options = await call<{ options?: { id: string; value: unknown; locked?: string }[] }>(p, "options");
  const locked = options.ok ? (options.data.options ?? []).filter((o) => o.id !== "collaboration-mode" && o.locked) : [];
  const widen = locked[0] ? await call(p, "set-option", { id: locked[0].id, value: locked[0].id === "sandbox" ? "danger-full-access" : "never" }) : undefined;
  const held = widen === undefined || !widen.ok;
  const ok = honest && limitsHonest && hooksOk && settingsOk && quiet && unserved && held;
  return cell(22, name, ok ? "pass" : "fail", `account ${account?.state}${account?.provider ? ` (${account.provider})` : ""}, no identity ${honest}; limits ${limits.ok ? `${limits.data.items.length} windows` : limits.code}; hooks ${hooks.ok ? hooks.data.items.length : hooks.code}; settings ${settingsOk ? "read-only" : "missing or changed"}, quiet ${quiet}; rules ${unserved ? "unimplemented" : "answered"}; locked ${locked.map((o) => o.id).join(",") || "none"} ${held ? "held" : "widened"}`);
}

async function codexFenceProof(p: SeatProbe, ctx: Parameters<Cell>[1]): Promise<CellResult> {
  const name = "native fence";
  const catalog = await nativeRead(p, "catalog");
  if (!catalog.ok) return nativeUnavailable(24, name, catalog);
  const stale = await nativeRead(p, "catalog", { runtimeId: `${catalog.data.runtime.id}-old` });
  const other = await ctx.connectOwner();
  try {
    const q = { ...p, mesh: other };
    const [a, b] = await Promise.all([nativeRead(p, "sessions", { limit: 1 }), nativeRead(q, "sessions", { limit: 1 })]);
    const sameView = a.ok && b.ok && a.data.revision === b.data.revision && JSON.stringify(a.data.items) === JSON.stringify(b.data.items);
    const before = a.ok ? a.data : undefined;
    // A turn's end changes the sessions' activity: the earlier view's cursor and revision are gone.
    const t = token("CODEX-FENCE");
    const turn = await turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
    await until(() => idle(p), 30_000);
    const after = await nativeRead(p, "sessions", { limit: 1 });
    const oldCursor = before?.nextCursor ? await nativeRead(p, "sessions", { cursor: before.nextCursor }) : undefined;
    const moved = turn.replied && after.ok && before !== undefined && after.data.revision !== before.revision;
    const cursorGone = oldCursor === undefined || (!oldCursor.ok && oldCursor.code === "not-found");
    const staleAct = before && before.items[0]
      ? await call<NativeActionOutput>(p, "native-action", { runtimeId: before.runtime.id, revision: before.revision, key: steerKey(), action: "session-rename", resourceId: before.items[0].id, args: { title: "Stale view" } })
      : undefined;
    const staleRefused = staleAct !== undefined && !staleAct.ok && staleAct.code === "failed-precondition";
    const rename = after.ok ? await codexRenameProof(p, q, after.data, ctx) : "no fresh sessions view";
    const ok = !stale.ok && stale.code === "failed-precondition" && sameView && moved && cursorGone && staleRefused && rename.startsWith("ok");
    return cell(24, name, ok ? "pass" : "fail", `wrong runtime ${stale.ok ? "answered" : stale.code}; a second owner connection reads the same view ${sameView}; a finished turn moved the revision ${moved}; the old cursor ${oldCursor === undefined ? "was not issued" : oldCursor.ok ? "answered" : oldCursor.code}; a rename on the stale view ${staleAct === undefined ? "not sent" : staleAct.ok ? "answered" : staleAct.code}; rename: ${rename}`);
  } finally { await other.close(); }
}

/** The seat's own `session-rename`, observed in Codex's own session index on disk: a slash command
 *  or a URL as a title is refused with nothing written, an archived row offers nothing, and two owner
 *  connections racing one rename write exactly one index line, for this seat's thread only. */
async function codexRenameProof(p: SeatProbe, q: SeatProbe, view: PiRead<"sessions">, ctx: Parameters<Cell>[1]): Promise<string> {
  if (!ctx.codexSessionIndex) return "ok: no evidence (the run does not expose the seat's Codex home)";
  const own = view.items.find((r) => r.current);
  if (!own || JSON.stringify(own.actions) !== JSON.stringify([{ action: "session-rename", availability: "enabled" }])) return "the seat's own row does not offer session-rename";
  if (view.items.some((r) => !r.current && r.actions.length > 0)) return "a row other than the seat's own offers an action";
  const lines = (m: ReadonlyMap<string, string>) => [...m.values()].reduce((n, t) => n + t.split("\n").filter(Boolean).length, 0);
  const before = ctx.codexSessionIndex();
  const args = (title: string) => ({ runtimeId: view.runtime.id, revision: view.revision, key: steerKey(), action: "session-rename", resourceId: own.id, args: { title } });
  const slash = await call<NativeActionOutput>(p, "native-action", args("/approvals never"));
  const url = await call<NativeActionOutput>(p, "native-action", args("see https://example.test/x"));
  const badRefused = [slash, url].every((r) => r.ok && r.data.state.status === "refused" && r.data.state.code === "bad-request");
  if (!badRefused || lines(ctx.codexSessionIndex()) !== lines(before)) return "a slash or URL title was not refused, or Codex's index changed";
  const fresh = await nativeRead(p, "sessions");
  if (!fresh.ok) return `sessions: ${fresh.code}`;
  const title = token("Codex session title");
  const race = { runtimeId: fresh.data.runtime.id, revision: fresh.data.revision, key: steerKey(), action: "session-rename", resourceId: own.id, args: { title } };
  const [a, b] = await Promise.all([call<NativeActionOutput>(p, "native-action", race), call<NativeActionOutput>(q, "native-action", race)]);
  const applied = [a, b].filter((r) => r.ok && r.data.state.status === "applied").length;
  const repeat = [a, b].filter((r) => !r.ok && r.code === "failed-precondition").length;
  const state = await call<NativeActionOutput>(q, "native-action-state", { runtimeId: race.runtimeId, key: race.key });
  const after = ctx.codexSessionIndex();
  const grew = [...after].filter(([seat, text]) => text !== before.get(seat));
  const added = grew.length === 1 ? grew[0]![1].slice((before.get(grew[0]![0]) ?? "").length).split("\n").filter(Boolean) : [];
  const entry = added.length === 1 ? JSON.parse(added[0]!) as { thread_name?: string } : undefined;
  const readBack = await nativeRead(q, "sessions");
  const shown = readBack.ok && readBack.data.items.find((r) => r.current)?.title === title;
  const ok = applied === 1 && repeat === 1 && state.ok && state.data.state.status === "applied" && grew.length === 1 && entry?.thread_name === title && shown;
  return `${ok ? "ok: " : ""}slash and URL refused, applied ${applied}, repeat refused ${repeat}, one index line for one seat ${grew.length === 1 && added.length === 1}, Codex keeps the title ${entry?.thread_name === title}, second owner read-back ${shown}`;
}
