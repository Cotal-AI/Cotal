/**
 * Cells 16 to 24 for Codex (revision 11 native controls), against the real `codex app-server` the
 * seat runs. The Codex seat reads eight kinds and carries out no action, so each cell observes a
 * read against what the seat's own Codex holds, and the refusals for what it does not serve.
 */
import type { NativeActionOutput } from "@cotal-ai/core";
import { call, cell, idle, nativeRead, nativeUnavailable, notServed, steerKey, token, turnFor, until, type Cell, type CellResult, type SeatProbe } from "./cells.js";

const KINDS = "mcp,extensions,sessions,history,tasks,accounts,limits,hooks";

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
      const ok = kinds === KINDS && catalog.data.items.every((row) => !row.writable) && served?.nativeControls === true && served.nativeActions === false &&
        again.ok && JSON.stringify(again.data) === JSON.stringify(catalog.data);
      return cell(16, "native discovery", ok ? "pass" : "fail", `catalog ${kinds}; none writable ${catalog.data.items.every((r) => !r.writable)}; presence nativeControls ${served?.nativeControls}, nativeActions ${served?.nativeActions}; second owner connection identical ${again.ok && JSON.stringify(again.data) === JSON.stringify(catalog.data)}`);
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
    return cell(19, "native extensions", ok ? "pass" : "fail", `${skills.length} skills (commands lists ${commands}), ${rows.length - skills.length} installed plugins; no action or catalog row ${closed}; no path ${noPaths}`);
  }],
  20: ["Codex sessions and the seat's saved history", async (p, ctx) => codexHistoryProof(p, ctx)],
  21: ["Codex lists no checkpoints", async (p) => {
    const r = await nativeRead(p, "checkpoints");
    return !r.ok && r.code === "unimplemented" ? notServed(21, "native checkpoints", r.error) : cell(21, "native checkpoints", "fail", r.ok ? "returned a view" : `${r.code}: ${r.error}`);
  }],
  22: ["Codex account, limits and hooks read honestly; no native setting widens a lock", async (p) => codexAccountProof(p)],
  23: ["Codex tasks of the seat's thread", async (p) => {
    const tasks = await nativeRead(p, "tasks");
    if (!tasks.ok) return nativeUnavailable(23, "native tasks", tasks);
    const rows = tasks.data.items;
    const ok = rows.every((r) => r.actions.length === 0 && (r.taskType === "terminal" || r.taskType === "goal"));
    return cell(23, "native tasks", ok ? "pass" : "fail", `${rows.length} tasks (${rows.map((r) => `${r.taskType}:${r.state}`).join(", ") || "a genuine empty list"}); no stop offer ${ok}`);
  }],
  24: ["Codex native reads fence a stale runtime, revision and cursor", async (p, ctx) => codexFenceProof(p, ctx)],
};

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
  const [accounts, limits, hooks, settings, rules] = await Promise.all([
    nativeRead(p, "accounts"), nativeRead(p, "limits"), nativeRead(p, "hooks"), nativeRead(p, "settings"), nativeRead(p, "rules"),
  ]);
  if (!accounts.ok) return nativeUnavailable(22, name, accounts);
  const account = accounts.data.items[0];
  const honest = accounts.data.items.length === 1 && account !== undefined && Object.keys(account).every((k) => ["id", "title", "description", "scope", "actions", "state", "provider"].includes(k));
  // Limits need a ChatGPT login: without one the read is refused, never an empty list.
  const limitsHonest = limits.ok ? limits.data.items.every((r) => r.unit === "percent") : limits.code === "unavailable";
  const hooksOk = hooks.ok && hooks.data.items.every((r) => !r.editable && r.actions.length === 0);
  const unserved = !settings.ok && settings.code === "unimplemented" && !rules.ok && rules.code === "unimplemented";
  const options = await call<{ options?: { id: string; value: unknown; locked?: string }[] }>(p, "options");
  const locked = options.ok ? (options.data.options ?? []).filter((o) => o.id !== "collaboration-mode" && o.locked) : [];
  const widen = locked[0] ? await call(p, "set-option", { id: locked[0].id, value: locked[0].id === "sandbox" ? "danger-full-access" : "never" }) : undefined;
  const held = widen === undefined || !widen.ok;
  const ok = honest && limitsHonest && hooksOk && unserved && held;
  return cell(22, name, ok ? "pass" : "fail", `account ${account?.state}${account?.provider ? ` (${account.provider})` : ""}, no identity ${honest}; limits ${limits.ok ? `${limits.data.items.length} windows` : limits.code}; hooks ${hooks.ok ? hooks.data.items.length : hooks.code}; settings and rules ${unserved ? "unimplemented" : "answered"}; locked ${locked.map((o) => o.id).join(",") || "none"} ${held ? "held" : "widened"}`);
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
    const act = before && before.items[0]
      ? await call<NativeActionOutput>(p, "native-action", { runtimeId: before.runtime.id, revision: before.revision, key: steerKey(), action: "session-rename", resourceId: before.items[0].id, args: { title: "Not offered" } })
      : undefined;
    const noAction = act !== undefined && !act.ok && act.code === "unimplemented";
    const ok = !stale.ok && stale.code === "failed-precondition" && sameView && moved && cursorGone && noAction;
    return cell(24, name, ok ? "pass" : "fail", `wrong runtime ${stale.ok ? "answered" : stale.code}; a second owner connection reads the same view ${sameView}; a finished turn moved the revision ${moved}; the old cursor ${oldCursor === undefined ? "was not issued" : oldCursor.ok ? "answered" : oldCursor.code}; a native action ${act === undefined ? "not sent" : act.ok ? "answered" : act.code}`);
  } finally { await other.close(); }
}
