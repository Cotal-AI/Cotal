/**
 * The native control cells (16 to 24) for a Jcode seat. Jcode serves its saved sessions, the history
 * of the session the seat runs, its loaded skills, settings and Overnight status, and a rename
 * of that session; every other kind is a typed refusal. Each cell reads the seat through the owner's own client, and the rename is checked
 * against Jcode's own saved title, read again through the same client after a refusal changed nothing.
 */
import { AGENT_CONTRACTS, type ModelChoicesOutput, type NativeActionOutput, type NativeControlsOutput } from "@cotal-ai/core";
import type { Mesh } from "../../src/owner-session/index.js";
import {
  call, cell, idle, nativeKindRefusal, nativeRead, nativeUnavailable, runStarts, steerKey, token, turnFor, until,
  type Cell, type CellResult, type RunCtx, type SeatProbe,
} from "./cells.js";

/** The suite's helpers these cells use. Each is looked up at call time: this module and `cells.ts`
 *  import each other through `harnesses.ts`. */
const k = {
  cell: (...a: Parameters<typeof cell>) => cell(...a),
  call: <T>(p: SeatProbe, command: string, args: Record<string, unknown> = {}) => call<T>(p, command, args),
  until: <T>(read: () => T | undefined | false, ms: number) => until(read, ms),
  idle: (p: SeatProbe) => idle(p),
  runStarts: (p: SeatProbe, since: number) => runStarts(p, since),
  token: (tag: string) => token(tag),
  key: () => steerKey(),
  unavailable: (...a: Parameters<typeof nativeUnavailable>) => nativeUnavailable(...a),
  kindRefusal: (...a: Parameters<typeof nativeKindRefusal>) => nativeKindRefusal(...a),
  read: <K extends Parameters<typeof nativeRead>[1]>(p: SeatProbe, kind: K, args: Record<string, unknown> = {}) => nativeRead(p, kind, args),
  turnFor: (p: SeatProbe, text: string, needle: string, ms: number) => turnFor(p, text, needle, ms),
};
type NativeCellKit = typeof k;

type Sessions = Extract<NativeControlsOutput, { kind: "sessions" }>;

/** Jcode's cells by number, each built over the suite's shared helpers. */
function jcodeNativeCells(): Record<number, Cell> {
  const current = async (p: SeatProbe) => {
    const s = await k.read(p, "sessions");
    return s.ok ? { view: s.data, row: s.data.items.find((r) => r.current === true) } : { error: s };
  };
  const rename = (view: Sessions, resourceId: string, title: string) =>
    ({ runtimeId: view.runtime.id, revision: view.revision, key: k.key(), action: "session-rename", resourceId, args: { title } });

  return {
    16: async (p, ctx) => {
      const catalog = await k.read(p, "catalog");
      if (!catalog.ok) return k.unavailable(16, "native discovery", catalog);
      const kinds = catalog.data.items.map((r) => `${r.kind}${r.writable ? "+" : ""}`).join(",");
      const other = await ctx.connectOwner();
      try {
        const again = await k.read({ ...p, mesh: other }, "catalog");
        const served = p.mesh.served(p.seat);
        const expected = `mcp,extensions,sessions+,history,${catalog.data.items.some((r) => r.kind === "checkpoints") ? "checkpoints," : ""}tasks,settings`;
        const ok = kinds === expected && served?.nativeControls === true && served.nativeActions === true &&
          again.ok && JSON.stringify(again.data.items) === JSON.stringify(catalog.data.items);
        const detail = `catalog ${kinds} (+ writable); presence nativeControls ${served?.nativeControls}, nativeActions ${served?.nativeActions}; second owner connection ${again.ok ? "same catalog" : again.code}`;
        if (!ok || !p.providerSaw) return k.cell(16, "native discovery", ok ? "pass" : "fail", detail);
        return await jcodeModelChoicesProof(p, ctx, catalog.data.runtime.id, other);
      } finally { await other.close(); }
    },
    17: async (p, ctx) => {
      const catalog = await k.read(p, "catalog");
      if (!catalog.ok) return k.unavailable(17, "native owner admission", catalog);
      const denied = await ctx.nativeObserverRefused?.(p.seat, catalog.data.runtime.id);
      if (denied === undefined) return k.cell(17, "native owner admission", "no-evidence", "this run's mesh mints no observer credential (COTAL_LIVE_STATIC_AUTH=1 does)");
      const s = await k.read(p, "sessions");
      const leaks = s.ok ? /session_[a-z]+_\d+|\/\.cotal\/jcode\//.test(JSON.stringify(s.data)) : true;
      return k.cell(17, "native owner admission", denied && !leaks ? "pass" : "fail", `static observer denied ${denied}; sessions rows carry no native id or seat path ${!leaks}`);
    },
    18: async (p, ctx) => {
      const mcp = await k.read(p, "mcp");
      if (!mcp.ok) return k.unavailable(18, "native MCP", mcp);
      const rows = mcp.data.items;
      const cotal = rows.find((r) => r.title === "cotal");
      const connected = cotal?.origin === "configured" && cotal.connection === "connected" && cotal.transport === "stdio" &&
        cotal.scope === "managed" && cotal.enabled === true && (cotal.tools ?? 0) > 0;
      const text = JSON.stringify(mcp.data);
      const quiet = rows.every((r) => r.actions.length === 0) && !/relay\.sock|COTAL_JCODE_MCP|\/\.cotal\/jcode\//i.test(text) && !text.includes(ctx.cwd);
      const write = cotal
        ? await k.call(p, "native-action", { runtimeId: mcp.data.runtime.id, revision: mcp.data.revision, key: k.key(), action: "mcp-disable", resourceId: cotal.id, args: {} })
        : undefined;
      const writeRefused = write !== undefined && !write.ok && write.code === "unimplemented";
      return k.cell(18, "native MCP", connected && quiet && writeRefused ? "pass" : "fail",
        `${rows.length} servers; the seat's own Cotal server connected over stdio with ${cotal && "tools" in cotal ? cotal.tools : "no"} tools ${connected}; no action, path or token ${quiet}; MCP write ${write?.ok ? "answered" : write?.code}`);
    },
    19: async (p) => {
      const found = await k.read(p, "extensions");
      if (!found.ok) return k.unavailable(19, "native extensions", found);
      const rows = found.data.items;
      const scopes = ["live-jcode-proof", "live-jcode-agents", "live-jcode-claude"].map(name => rows.find(r => r.title === name)?.scope ?? "absent");
      const fixture = !p.providerSaw || scopes.every(scope => scope === "project");
      const closed = rows.every((r) => r.category === "skill" && r.actions.length === 0 && r.origin === undefined && r.version === undefined);
      const noPath = !JSON.stringify(rows).includes("SKILL.md");
      return k.cell(19, "native extensions", fixture && closed && noPath ? "pass" : "fail", `${rows.length} loaded skills; project fixture scopes ${scopes.join(",")}; skills only, no install or reload offers ${closed}; no path ${noPath}`);
    },
    20: async (p, ctx) => {
      const first = await current(p);
      if (!("view" in first)) return k.unavailable(20, "native history", first.error!);
      if (!first.row) return k.cell(20, "native history", "fail", "no current session row");
      const t = k.token("JCODE-SAVED");
      const turn = await k.turnFor(p, p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`), t, ctx.turnMs);
      if (!turn.replied || !await k.until(() => k.idle(p), 30_000)) return k.cell(20, "native history", "fail", "fixture turn did not finish");
      const again = await current(p);
      if (!("view" in again) || !again.row) return k.cell(20, "native history", "fail", "the current session row went away");
      let cursor: string | undefined, pages = 0, found = false, user = false, revision: string | undefined;
      for (let i = 0; i < 128 && !found; i++) {
        const page = await k.read(p, "history", { resourceId: again.row.id, limit: 1, ...(cursor ? { cursor } : {}) });
        if (!page.ok) return k.cell(20, "native history", "fail", `page ${i + 1}: ${page.code}: ${page.error}`);
        if (revision !== undefined && page.data.revision !== revision) return k.cell(20, "native history", "fail", "the revision moved between pages");
        revision = page.data.revision;
        pages++;
        const row = page.data.items[0];
        if (row?.role === "user" && row.text.includes(t)) user = true;
        if (row?.role === "assistant" && row.text.includes(t)) found = true;
        cursor = page.data.nextCursor;
        if (!cursor) break;
      }
      const forkless = await k.call(p, "native-action", { ...rename(again.view, again.row.id, "x"), action: "session-archive", args: {} });
      const tools = await toolOutputStaysOut(p, ctx, k);
      const ok = found && user && pages > 1 && !forkless.ok && forkless.code === "unimplemented" && tools.ok;
      return k.cell(20, "native history", ok ? "pass" : "fail", `${pages} one-row pages under one revision; owner prompt ${user}, assistant token ${found}; ${tools.detail}; no session archive or fork action (${forkless.ok ? "answered" : forkless.code}); launch resume stays fork-only`);
    },
    21: (p, ctx) => jcodeCheckpointProof(p, ctx),
    22: async (p) => {
      const started = Date.now();
      const settings = await k.read(p, "settings");
      if (!settings.ok) return k.unavailable(22, "native settings", settings);
      const flags = settings.data.items.map((row) => row.setting).join(",");
      const safe = flags === "memory,autoreview,autojudge" && settings.data.items.every((r) =>
        typeof r.value === "boolean" && !r.editable && !r.actions.length && r.scope === "session");
      const quiet = !p.providerSaw || p.providerSaw(started).length === 0;
      const refusals = await Promise.all((["rules", "hooks", "accounts", "limits"] as const).map(async (kind) => {
        const r = await k.read(p, kind);
        return `${kind} ${r.ok ? "answered" : r.code}`;
      }));
      const ok = safe && quiet && refusals.every((r) => r.endsWith("unimplemented"));
      return k.cell(22, "native settings", ok ? "pass" : "fail", `${flags}; read-only flags ${safe}; quiet ${quiet}; ${refusals.join("; ")}`);
    },
    23: async (p) => {
      const at = Date.now();
      const read = await k.read(p, "tasks");
      if (!read.ok) return k.unavailable(23, "native Overnight status", read);
      if (!p.providerSaw) return k.cell(23, "native Overnight status", "no-evidence", "the operator route has no disposable run fixture");
      const empty = read.data.items.length === 0 && !read.data.nextCursor;
      const quiet = p.providerSaw(at).length === 0;
      return k.cell(23, "native Overnight status", empty && quiet ? "pass" : "fail", `fresh session empty ${empty}; no model request ${quiet}`);
    },
    24: async (p, ctx) => jcodeRenameProof(p, ctx, k, current, rename),
  };
}

/** A turn that runs Jcode's bash tool, whose output is a token the prompt never names. History must
 *  hold the turn's assistant reply and no row may carry the tool's output. Mock route only: a real
 *  model may echo the output in its own words. */
const NAMES: Record<number, string> = {
  16: "Jcode native discovery and second owner connection", 17: "Jcode native controls answer only the owner caller",
  18: "Jcode reads the seat's MCP status", 19: "Jcode lists its loaded skills", 20: "Jcode pages the running session's history",
  21: "Jcode lists confirmed read-only conversation points", 22: "Jcode reads selected settings without a turn",
  23: "Jcode reads the current session’s Overnight status", 24: "Jcode renames its running session and fences stale requests",
};

/** The Jcode native cells, by number, each with its name. */
export const JCODE_NATIVE_CELLS: Readonly<Record<number, readonly [string, Cell]>> = Object.fromEntries(
  Object.entries(jcodeNativeCells()).map(([n, run]) => [Number(n), [NAMES[Number(n)]!, run] as const]),
);

async function jcodeModelChoicesProof(p: SeatProbe, ctx: RunCtx, runtimeId: string, other: Mesh): Promise<CellResult> {
  const name = "Jcode live model choices";
  const warm = k.token("JCODE-READY");
  const ready = await k.turnFor(p, p.harness.prompt(`Reply with ${warm}.`, `ECHO:${warm}`), warm, ctx.turnMs);
  if (!ready.replied || !await k.until(() => k.idle(p), ctx.turnMs)) return k.cell(16, name, "fail", "the initial fixture turn did not settle");
  const at = Date.now(), frames = p.frames().length;
  const query = " MOCK-MODEL-2 ";
  const first = await k.call<ModelChoicesOutput>(p, "model-choices", { query });
  if (!first.ok) return k.cell(16, name, "fail", `model-choices ${first.code}: ${first.error}`);
  const second = await k.call<ModelChoicesOutput>({ ...p, mesh: other }, "model-choices", { query });
  const missing = await k.call<ModelChoicesOutput>(p, "model-choices", { query: "unlisted-fixture-model" });
  const denied = await ctx.nativeObserverRefused?.(p.seat, runtimeId, "model-choices");
  const pinned = AGENT_CONTRACTS["model-choices"].output.validate(first.data) && first.data.runtime.id === runtimeId;
  const listed = JSON.stringify(first.data.items) === JSON.stringify([{ model: "mock-model-2", variants: [] }]) && !first.data.more;
  const agrees = second.ok && JSON.stringify(second.data) === JSON.stringify(first.data);
  const empty = missing.ok && missing.data.items.length === 0 && !missing.data.more;
  const quiet = p.providerSaw?.(at).length === 0 && k.runStarts(p, frames).length === 0;
  const note = `closed and pinned ${pinned}; selectable bare ID and no inferred efforts ${listed}; second owner ${agrees}; empty search ${empty}; observer refused ${denied}; no turn ${quiet}`;
  if (!pinned || !listed || !agrees || !empty || denied === false || !quiet) return k.cell(16, name, "fail", note);
  const target = first.data.items[0]!.model;
  const switched = await k.call<{ model: string }>(p, "set-model", { model: target });
  if (!switched.ok || switched.data.model !== target) return k.cell(16, name, "fail", `the listed model did not switch: ${switched.ok ? switched.data.model : switched.error}`);
  const marker = k.token("JCODE-MODEL");
  const nextAt = Date.now();
  const next = await k.turnFor(p, p.harness.prompt(`Reply with ${marker}.`, `ECHO:${marker}`), marker, ctx.turnMs);
  const reached = p.harness.modelAtProvider?.(nextAt).split(",").includes(target);
  return k.cell(16, name, next.replied && reached ? "pass" : "fail", `${note}; next turn reached the selected model ${Boolean(reached)}`);
}

async function jcodeCheckpointProof(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "native checkpoints";
  const supported = await k.read(p, "checkpoints");
  if (!supported.ok) return k.unavailable(21, name, supported);
  if (!p.providerSaw) return k.cell(21, name, "no-evidence", "the operator route has no disposable checkpoint fixture");
  const fresh = await ctx.respawn({ name: "jcode-checkpoint-proof" });
  try { return await jcodePointFixture(fresh, ctx, name); }
  finally { await fresh.mesh.despawn(fresh.seat); }
}

async function jcodePointFixture(p: SeatProbe, ctx: RunCtx, name: string): Promise<CellResult> {
  if (!await k.until(() => k.idle(p), 30_000)) return k.cell(21, name, "fail", "the readiness turn did not finish");
  // The managed seat has already run its native orientation turn. Compare against that view.
  const initial = await k.read(p, "checkpoints");
  if (!initial.ok) return k.cell(21, name, "fail", `initial view ${initial.code}: ${initial.error}`);
  if (initial.data.nextCursor || initial.data.items.length > 2) return k.cell(21, name, "fail", "the fixture had more than two initial points");
  const prior = new Set(initial.data.items.map((row) => row.id));
  const tokens = [k.token("PRIVATE-FIRST"), k.token("PRIVATE-SECOND")];
  for (const token of tokens) {
    const turn = await k.turnFor(p, p.harness.prompt(`Reply with ${token}.`, `ECHO:${token}`), token, ctx.turnMs);
    if (!turn.replied || !await k.until(() => k.idle(p), 30_000)) return k.cell(21, name, "fail", "fixture turn did not finish");
  }
  const at = p.providerSaw?.(0).length;
  const sessions = await k.read(p, "sessions");
  const sessionId = sessions.ok ? sessions.data.items.find((r) => r.current === true)?.id : undefined;
  const first = await k.read(p, "checkpoints", { limit: 1 });
  if (!first.ok || !first.data.nextCursor) return k.cell(21, name, "fail", "two native replies did not produce two paged points");
  const second = await k.read(p, "checkpoints", { cursor: first.data.nextCursor });
  if (!second.ok) return k.cell(21, name, "fail", `continuation ${second.code}: ${second.error}`);
  const all = await k.read(p, "checkpoints");
  if (!all.ok || all.data.nextCursor) return k.cell(21, name, "fail", "the full fixture view did not answer");
  const rows = [...first.data.items, ...second.data.items];
  const ids = new Set(all.data.items.map((row) => row.id));
  const added = ids.size === prior.size + 2 && [...prior].every((id) => ids.has(id)) && rows.length === 2 &&
    rows.every((r, i) => !prior.has(r.id) && r.id === all.data.items[i]?.id);
  const closed = typeof sessionId === "string" && all.data.items.every((r) => r.sessionId === sessionId && r.title === "Conversation point" &&
    r.checkpointType === "conversation" && r.scope === "session" && !r.actions.length && r.filesAffected === undefined);
  const quiet = at !== undefined && at === p.providerSaw?.(0).length && tokens.every((token) => !JSON.stringify(all.data.items).includes(token));
  const paged = first.data.revision === second.data.revision && first.data.revision === all.data.revision && first.data.revision !== initial.data.revision &&
    Boolean(second.data.nextCursor) === (prior.size > 0);
  return k.cell(21, name, added && closed && quiet && paged ? "pass" : "fail", `initial points ${prior.size}; two additional private points ${added && closed}; consistent pages ${paged}; no text or inference ${quiet}`);
}

async function toolOutputStaysOut(p: SeatProbe, ctx: RunCtx, k: NativeCellKit): Promise<{ ok: boolean; detail: string }> {
  if (!p.providerSaw) return { ok: true, detail: "tool output check needs the scripted provider" };
  const reply = k.token("JCODE-TOOLTURN");
  const secret = k.token("JCODEOUT").replace("-", "");
  const half = Math.floor(secret.length / 2);
  // The shell prints the token from two halves, so neither the prompt nor the tool call carries it.
  const turn = await k.turnFor(p, `Run the bash tool, then reply.\nTOOL:bash:{"command":"printf '%s%s' ${secret.slice(0, half)} ${secret.slice(half)}"} ECHO:${reply}`, "TOOL-DONE", ctx.turnMs);
  if (!turn.replied || !await k.until(() => k.idle(p), 30_000)) return { ok: false, detail: "the tool turn did not finish" };
  const ran = Boolean(p.providerSaw(0).some((text) => text.includes(secret)));
  const s = await k.read(p, "sessions");
  const row = s.ok ? s.data.items.find((r) => r.current === true) : undefined;
  if (!row) return { ok: false, detail: "no current session after the tool turn" };
  const texts: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 16; i++) {
    const page = await k.read(p, "history", { resourceId: row.id, limit: 32, ...(cursor ? { cursor } : {}) });
    if (!page.ok) return { ok: false, detail: `history after the tool turn: ${page.code}` };
    texts.push(...page.data.items.map((r) => r.text));
    cursor = page.data.nextCursor;
    if (!cursor) break;
  }
  const replied = texts.some((t) => t.includes("TOOL-DONE"));
  const leaked = texts.some((t) => t.includes(secret));
  return { ok: ran && replied && !leaked, detail: `tool ran ${ran}, its reply in history ${replied}, its output in history ${leaked}` };
}

async function jcodeRenameProof(
  p: SeatProbe, ctx: RunCtx, k: NativeCellKit,
  current: (p: SeatProbe) => Promise<{ view: Sessions; row?: Sessions["items"][number] } | { error: { code?: string; error: string } }>,
  rename: (view: Sessions, resourceId: string, title: string) => Record<string, unknown>,
): Promise<CellResult> {
  const name = "native rename";
  const start = await current(p);
  if (!("view" in start)) return k.unavailable(24, name, start.error);
  if (!start.row) return k.cell(24, name, "fail", "no current session row");
  const stale = await k.read(p, "catalog", { runtimeId: `${start.view.runtime.id}-old` });
  if (stale.ok || stale.code !== "failed-precondition") return k.cell(24, name, "fail", `wrong runtime ${stale.ok ? "answered" : stale.code}`);
  const before = start.row.title;
  const bad: { ok: boolean; data?: NativeActionOutput; code?: string }[] = [];
  for (const title of ["/compact", "see https://example.test", "two\nlines"]) bad.push(await k.call<NativeActionOutput>(p, "native-action", rename(start.view, start.row.id, title)));
  const badRefused = bad.every((r) => (r.ok && r.data!.state.status === "refused" && "code" in r.data!.state && r.data!.state.code === "bad-request") || (!r.ok && r.code === "bad-request"));
  // A turn holds the session: a rename sent while it runs is refused and changes nothing.
  const at = p.frames().length;
  const held = await k.call(p, "turn", { text: p.harness.prompt("Start a long answer.", "HOLD") });
  const running = held.ok && Boolean(await k.until(() => k.runStarts(p, at).length > 0, 20_000));
  const during = await current(p);
  const busy = running && "view" in during && during.row ? await k.call<NativeActionOutput>(p, "native-action", rename(during.view, during.row.id, "During a turn")) : undefined;
  await k.call(p, "interrupt");
  await k.until(() => k.idle(p), 30_000);
  const busyRefused = busy?.ok === true && busy.data.state.status === "refused" && busy.data.state.code === "failed-precondition";
  const unchanged = await current(p);
  if (!("view" in unchanged) || unchanged.row?.title !== before) return k.cell(24, name, "fail", "a refused rename changed the saved title");
  const title = k.token("Jcode session");
  const args = rename(unchanged.view, unchanged.row.id, title);
  const other: Mesh = await ctx.connectOwner();
  try {
    const peer = { ...p, mesh: other };
    const [a, b] = await Promise.all([k.call<NativeActionOutput>(p, "native-action", args), k.call<NativeActionOutput>(peer, "native-action", args)]);
    const applied = [a, b].filter((r) => r.ok && r.data.state.status === "applied").length;
    const repeat = [a, b].filter((r) => !r.ok && r.code === "failed-precondition").length;
    const state = await k.call<NativeActionOutput>(peer, "native-action-state", { runtimeId: args.runtimeId, key: args.key });
    const after = await current(peer);
    const readBack = "view" in after && after.row?.title === title;
    const privateTitle = !JSON.stringify(p.frames()).includes(title) && !(await p.mesh.seats()).rows.some((s) => s.display === title);
    const staleRev = await k.call(p, "native-action", rename(unchanged.view, unchanged.row.id, k.token("Again")));
    const ok = badRefused && busyRefused && applied === 1 && repeat === 1 && state.ok && state.data.state.status === "applied" && readBack && privateTitle &&
      !staleRev.ok && staleRev.code === "failed-precondition";
    return k.cell(24, name, ok ? "pass" : "fail", `runtime fence ok; command, link and multi-line titles refused ${badRefused}; rename during a turn refused ${busyRefused} (turn ran ${running}); title unchanged by refusals; racing owners: applied ${applied}, repeat refused ${repeat}; state ${state.ok ? state.data.state.status : state.code}; Jcode's saved title read back by a second owner ${readBack}; title private ${privateTitle}; stale revision ${staleRev.ok ? "answered" : staleRev.code}`);
  } finally { await other.close(); }
}
