/**
 * Cells 16 to 24 for a Hermes seat (revision 11 native controls), against the real gateway the
 * connector's pinned Hermes runs. The seat's managed profile is a disposable directory the launch
 * writes, so the MCP fixture is added to it while the seat runs, and the native effect of a write is
 * read straight from the profile's `state.db` with sqlite, never through the connector or the mesh.
 * The suite's one Manager launches managed profiles only; the adopted profile's refusal is covered by
 * the connector's own suites and its run against the installed Hermes.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { AGENT_CONTRACTS, type ModelChoicesOutput, type NativeActionOutput, type NativeControlsOutput } from "@cotal-ai/core";
import { AgentCallFailed } from "../../src/owner-session/index.js";
import { settledItem } from "./cells.js";
import type { CellResult, RunCtx, SeatProbe } from "./cells.js";

type Cell = readonly [n: number, name: string, run: (p: SeatProbe, ctx: RunCtx) => Promise<CellResult>];
type Row = Record<string, unknown> & { id: string; title: string; actions: { action: string; availability: string; reason?: string }[] };
type Page = NativeControlsOutput & { items: Row[]; nextCursor?: string };
type Answer<T> = { ok: true; data: T } | { ok: false; code?: string; outcome?: string; error: string };

const result = (n: number, cell: string, verdict: CellResult["verdict"], detail: string): CellResult => ({ n, cell, verdict, detail: detail.replace(/\s+/g, " ").slice(0, 400) });
const key = () => randomBytes(18).toString("base64url");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const token = (tag: string) => `${tag}-${randomBytes(4).toString("hex")}`;
const idle = (p: SeatProbe) => p.mesh.presence(p.seat)?.status === "idle";
async function until<T>(read: () => T | undefined | false | Promise<T | undefined | false>, ms: number): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const v = await read();
    if (v) return v;
  }
  return (await read()) || undefined;
}

function runtime(p: SeatProbe): string {
  const row = p.mesh.presence(p.seat) as { runtime?: { id: string } } | undefined;
  if (!row?.runtime) throw new Error("the cell could not pin the seat's runtime");
  return row.runtime.id;
}
async function call<T>(p: SeatProbe, command: string, args: Record<string, unknown>): Promise<Answer<T>> {
  try {
    return { ok: true, data: (await p.mesh.agentCall(p.seat, command, args)) as T };
  } catch (e) {
    return e instanceof AgentCallFailed ? { ok: false, code: e.code, outcome: e.outcome, error: e.message.slice(0, 200) } : { ok: false, error: String(e).slice(0, 200) };
  }
}
async function read(p: SeatProbe, kind: string, extra: Record<string, unknown> = {}): Promise<Answer<Page>> {
  const r = await call<Page>(p, "native-controls", { runtimeId: runtime(p), kind, ...extra });
  if (r.ok && !AGENT_CONTRACTS["native-controls"].output.validate(r.data)) return { ok: false, code: "schema", error: "the reply breaks the pinned schema" };
  return r;
}
const act = (p: SeatProbe, view: Page, row: Row, action: string, args: Record<string, unknown> = {}, k = key()) =>
  call<NativeActionOutput>(p, "native-action", { runtimeId: view.runtime.id, revision: view.revision, key: k, action, resourceId: row.id, args });
const refusal = (r: Answer<unknown>) => (r.ok ? "answered" : `${r.code}/${r.outcome ?? "?"}`);
const stateOf = (r: Answer<NativeActionOutput>) => (r.ok ? (r.data.state.status === "refused" ? `refused ${r.data.state.code}` : r.data.state.status) : refusal(r));
const offers = (row: Row | undefined) => (row?.actions ?? []).map((a) => `${a.action}:${a.availability}`).join(",");

/** The seat's disposable managed profile, `profiles/cotal-<id>` under a `cotal-hermes-` root in the
 *  seats' temp directory, where `<id>` is the connector's digest of space and seat name
 *  (src/seat-home.ts). The digest picks this seat's profile and never another seat's. */
function seatHome(p: SeatProbe, ctx: RunCtx): string | undefined {
  if (!ctx.space) return undefined;
  const profile = `cotal-${createHash("sha256").update(`${ctx.space}\0${p.seat.name}`).digest("hex").slice(0, 12)}`;
  const tmp = ctx.seatTmp ?? tmpdir();
  for (const root of readdirSync(tmp).filter((d) => d.startsWith("cotal-hermes-"))) {
    const home = join(tmp, root, "profiles", profile);
    if (existsSync(join(home, "state.db"))) return home;
  }
  return undefined;
}
/** Every cotal session in the profile, as sqlite reads it: id, title, archived. */
function sessionsOnDisk(db: string): { id: string; title: string | null; archived: number }[] {
  const res = spawnSync("python3", ["-c", "import sqlite3,json,sys;c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True);print(json.dumps([dict(zip(('id','title','archived'),r)) for r in c.execute(\"select id,title,archived from sessions where source='cotal' order by id\")]))", db], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`sqlite read failed: ${res.stderr.slice(0, 200)}`);
  return JSON.parse(res.stdout);
}

/** The user and assistant text of one session in insertion order, as sqlite reads `state.db`: Hermes
 *  orders a session's messages by id, not by timestamp. */
function messagesOnDisk(db: string, sessionId: string): string[] {
  const res = spawnSync("python3", ["-c", "import sqlite3,json,sys;c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True);print(json.dumps([r[0]+':'+r[1] for r in c.execute(\"select role,content from messages where session_id=? and active=1 and role in ('user','assistant') and content<>'' order by id\",(sys.argv[2],))]))", db, sessionId], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`sqlite read failed: ${res.stderr.slice(0, 200)}`);
  return JSON.parse(res.stdout);
}

/** A second saved session the owner may act on, written into the profile's session database as a
 *  chat of this platform with one exchange, the way Hermes stores one. The operator chat's own
 *  session comes from a turn. Hermes asks before `/new`, so a turn cannot start the second one. */
function secondSession(db: string): string | undefined {
  const script = [
    "import sqlite3,sys,time",
    "c=sqlite3.connect(sys.argv[1],timeout=10);t=time.time()-60",
    "c.execute(\"insert into sessions(id,source,started_at,message_count) values('20261201_000000_fixture','cotal',?,2)\",(t,))",
    "c.execute(\"insert into messages(session_id,role,content,timestamp) values('20261201_000000_fixture','user','fixture question',?)\",(t,))",
    "c.execute(\"insert into messages(session_id,role,content,timestamp) values('20261201_000000_fixture','assistant','fixture answer',?)\",(t+1,))",
    "c.commit()",
  ].join("\n");
  const res = spawnSync("python3", ["-c", script, db], { encoding: "utf8" });
  return res.status === 0 ? undefined : `the fixture session was not written: ${res.stderr.slice(0, 200)}`;
}

/** Every page of a session's history under one revision. A view that changes between pages is read
 *  again from the first page, as the contract asks, up to three times. */
async function historyPages(p: SeatProbe, resourceId: string): Promise<{ rows: Row[]; restarts: number } | string> {
  for (let restarts = 0; restarts < 3; restarts++) {
    const rows: Row[] = [];
    let cursor: string | undefined;
    let revision: string | undefined;
    let changed = false;
    for (let i = 0; i < 64; i++) {
      const page = await read(p, "history", { resourceId, limit: 1, ...(cursor ? { cursor } : {}) });
      if (!page.ok && page.code === "failed-precondition") { changed = true; break; }
      if (!page.ok) return `history ${refusal(page)}: ${page.error}`;
      if (revision !== undefined && revision !== page.data.revision) return "history revision moved within one snapshot";
      revision = page.data.revision;
      rows.push(...page.data.items);
      if (!page.data.nextCursor) break;
      cursor = page.data.nextCursor;
    }
    if (!changed) return { rows, restarts };
    await sleep(1000);
  }
  return "history kept changing over three reads";
}

async function discovery(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const flags = p.mesh.served(p.seat);
  const catalog = await read(p, "catalog");
  if (!catalog.ok) return result(16, "native discovery", catalog.code === "unimplemented" && !process.env.COTAL_LIVE_STATIC_AUTH ? "not-served" : "fail", `${refusal(catalog)}: ${catalog.error}`);
  const kinds = catalog.data.items.map((i) => `${i.kind}${(i as { writable?: boolean }).writable ? "+w" : ""}`).join(",");
  const hasTasks = catalog.data.items.some((i) => i.kind === "tasks");
  const hasPoints = catalog.data.items.some((i) => i.kind === "checkpoints" && !(i as { writable?: boolean }).writable);
  const mcpWritable = catalog.data.items.some((i) => i.kind === "mcp" && (i as { writable?: boolean }).writable);
  const reads = await Promise.all(["mcp", "extensions", "sessions", "settings", ...(hasTasks ? ["tasks"] : []), ...(hasPoints ? ["checkpoints"] : [])].map((k) => read(p, k)));
  const declined = await Promise.all(["accounts", "limits", "rules", "hooks", ...(hasPoints ? [] : ["checkpoints"]), ...(hasTasks ? [] : ["tasks"])].map((k) => read(p, k)));
  const other = await ctx.connectOwner();
  let agrees = false;
  try {
    const again = await read({ ...p, mesh: other }, "catalog");
    agrees = again.ok && JSON.stringify(again.data.items) === JSON.stringify(catalog.data.items);
  } finally { await other.close(); }
  const expected = `mcp${mcpWritable ? "+w" : ""},extensions,sessions+w,history,${hasPoints ? "checkpoints," : ""}${hasTasks ? "tasks," : ""}settings`;
  const refusedAll = declined.every((r) => !r.ok && r.code === "unimplemented");
  const ok = kinds === expected && reads.every((r) => r.ok) && refusedAll && agrees && flags?.nativeControls === true && flags?.nativeActions === true;
  return result(16, "native discovery", ok ? "pass" : "fail", `catalog ${kinds}; reads ${reads.map((r) => (r.ok ? r.data.items.length : refusal(r))).join("/")}; other kinds unimplemented ${refusedAll}; second owner ${agrees}; presence ${flags?.nativeControls}/${flags?.nativeActions}`);
}

async function admission(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  if (!ctx.nativeObserverRefused) return result(17, "native admission", "no-evidence", "the open mesh has no owner boundary; run with COTAL_LIVE_STATIC_AUTH=1");
  const denied = await ctx.nativeObserverRefused(p.seat, runtime(p));
  const sessions = await read(p, "sessions");
  const mcp = await read(p, "mcp");
  const text = JSON.stringify([sessions, mcp]);
  const leaks = [/\d{8}_\d{6}_[0-9a-f]{6}/, /cotal-hermes-/, /\/tmp\//, /mcp_fixture/, /api[_-]?key/i].filter((re) => re.test(text)).map(String);
  return result(17, "native admission", denied && sessions.ok && leaks.length === 0 ? "pass" : "fail", `observer denied ${denied}; native ids, paths, commands or keys in replies: ${leaks.join(",") || "none"}`);
}

async function mcp(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const empty = await read(p, "mcp");
  if (!empty.ok) return result(18, "native mcp", "fail", `${refusal(empty)}: ${empty.error}`);
  const home = seatHome(p, ctx);
  if (!home) return result(18, "native mcp", "no-evidence", "the seat's managed profile was not found under TMPDIR");
  // The gateway reads its MCP registry from the profile on every status read. A server added after
  // it started is configured and not connected, which the row must say rather than guess.
  appendFileSync(join(home, "config.yaml"), "mcp_servers:\n  live-fixture:\n    command: /bin/true\n  off-fixture:\n    command: /bin/true\n    enabled: false\n");
  const r = await read(p, "mcp");
  if (!r.ok) return result(18, "native mcp", "fail", `${refusal(r)}: ${r.error}`);
  const by = Object.fromEntries(r.data.items.map((row) => [row.title, row]));
  const live = by["live-fixture"], off = by["off-fixture"];
  const ok = empty.data.items.length === 0 && r.data.revision !== empty.data.revision && live?.connection === "unknown" && live.enabled === true && !("tools" in live)
    && off?.connection === "disabled" && off.enabled === false && r.data.items.every((row) => !JSON.stringify(row).includes("/bin/true"));
  return result(18, "native mcp", ok ? "pass" : "fail", `launch profile ${empty.data.items.length} servers (a real empty list); after the fixture: started-later ${live?.connection}, disabled ${off?.connection}; no command in rows`);
}

async function mcpDisable(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "Hermes disables a configured MCP server";
  const home = seatHome(p, ctx);
  if (!home) return result(30, name, "no-evidence", "the seat's managed profile was not found");
  const path = join(home, "config.yaml");
  const tokenName = token("disable-fixture");
  const before = await read(p, "mcp");
  if (!before.ok) return result(30, name, "fail", before.error);
  const existing = before.data.items.some((row) => row.title === "live-fixture");
  const fixture = existing ? "live-fixture" : tokenName;
  if (!existing) appendFileSync(path, `\nmcp_servers:\n  ${fixture}:\n    command: /bin/true\n`);
  const view = await read(p, "mcp");
  const row = view.ok && view.data.items.find((entry) => entry.title === fixture);
  if (!view.ok || !row) return result(30, name, "fail", "Hermes did not report the configured fixture");
  if (!row.actions.length) return result(30, name, "not-served", "the installed Hermes offers no MCP writes");
  if (!await until(() => idle(p), 10_000)) return result(30, name, "fail", "the gateway did not become idle");
  const changed = await act(p, view.data, row, "mcp-disable");
  const stale = await act(p, view.data, row, "mcp-remove");
  const after = await read(p, "mcp");
  const disabled = after.ok && after.data.items.find((entry) => entry.id === row.id)?.enabled === false;
  const ok = stateOf(changed) === "applied" && !stale.ok && stale.code === "failed-precondition" && disabled;
  return result(30, name, ok ? "pass" : "fail", `disable ${stateOf(changed)}; stale removal ${stateOf(stale)}; registry disabled ${disabled}`);
}

async function operatorCommands(p: SeatProbe): Promise<CellResult> {
  const name = "Hermes typed Compact and Resume";
  const run = async (command: string, args?: string) => {
    const sent = await call<{ id: string }>(p, "command", { target: "command", name: command, ...(args ? { args } : {}) });
    return sent.ok ? settledItem(p, sent.data.id) : undefined;
  };
  const unsafe = await run("resume", "--all");
  const invalid = await run("compact", "--preview");
  const compact = await run("compact");
  const resume = await run("resume");
  const refused = unsafe?.state.kind === "refused" && invalid?.state.kind === "refused";
  const nativeReplies = compact?.state.kind === "started" && !!compact.output && resume?.state.kind === "started" && !!resume.output;
  return result(31, name, refused && nativeReplies ? "pass" : "fail", `unsafe resume and invalid compact refused ${refused}; native command replies ${nativeReplies}`);
}

async function extensions(p: SeatProbe): Promise<CellResult> {
  const r = await read(p, "extensions");
  if (!r.ok) return result(19, "native extensions", "fail", `${refusal(r)}: ${r.error}`);
  const cotal = r.data.items.find((row) => row.category === "plugin" && row.title === "cotal");
  const skills = r.data.items.filter((row) => row.category === "skill");
  const ok = cotal?.enabled === true && cotal.origin === "installed" && r.data.items.every((row) => row.actions.length === 0)
    && skills.every((row) => !("enabled" in row) && !("origin" in row) && !("version" in row));
  return result(19, "native extensions", ok ? "pass" : "fail", `${r.data.items.length} rows; cotal plugin enabled ${cotal?.enabled} installed; ${skills.length} skills, none reported as a plugin; install, enable, disable, remove, reload not served`);
}

async function sessions(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "native sessions and history";
  const t = token("HERMES-HIST");
  const since = p.frames().length;
  const sent = await call<{ id: string }>(p, "turn", { text: p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`) });
  if (!sent.ok) return result(20, name, "fail", `turn refused: ${sent.error}`);
  // The seat is idle before the turn starts, so wait for its reply first, then for the gateway to
  // finish writing the turn.
  const replied = await until(() => p.frames().slice(since).some((f) => f.plane === "events" && f.events.some((e) => e.type === "TEXT_MESSAGE_CONTENT" && String(e.delta ?? "").includes(t))), ctx.turnMs);
  if (!replied) return result(20, name, "fail", "the turn did not reply with its token");
  await until(() => idle(p), ctx.turnMs);
  const home = seatHome(p, ctx);
  if (!home) return result(20, name, "no-evidence", "the seat's managed profile was not found under TMPDIR");
  const fixture = secondSession(join(home, "state.db"));
  if (fixture) return result(20, name, "fail", fixture);
  const again = await read(p, "sessions");
  const current = again.ok ? again.data.items.find((r) => r.current === true) : undefined;
  const saved = again.ok ? again.data.items.find((r) => r.current !== true) : undefined;
  if (!current || !saved) return result(20, name, "fail", `sessions ${again.ok ? again.data.items.length : refusal(again)}; current ${Boolean(current)}, saved ${Boolean(saved)}`);
  const paged = await historyPages(p, current.id);
  if (typeof paged === "string") return result(20, name, "fail", paged);
  const rows = paged.rows;
  const fixtureRows = await historyPages(p, saved.id);
  const fixtureText = typeof fixtureRows === "string" ? fixtureRows : fixtureRows.rows.map((r) => `${r.role}:${r.text}`).join("|");
  const found = rows.some((r) => r.role === "assistant" && String(r.text).includes(t));
  const db = join(home, "state.db");
  const currentId = sessionsOnDisk(db).find((s) => s.id !== "20261201_000000_fixture")?.id;
  const onDisk = currentId ? messagesOnDisk(db, currentId) : [];
  // Each row is the next stored message of its role that holds its text: same rows, same order.
  let at = 0;
  const ordered = rows.length > 1 && rows.every((r) => {
    const i = onDisk.findIndex((m, j) => j >= at && m.startsWith(`${r.role}:`) && m.includes(String(r.text).split("\n")[0]!));
    if (i < 0) return false;
    at = i + 1;
    return true;
  });
  const foreign = await read(p, "history", { resourceId: "A".repeat(43) });
  const ok = saved.state === "saved" && found && ordered && fixtureText === "user:fixture question|assistant:fixture answer" && !foreign.ok && foreign.code === "not-found";
  return result(20, name, ok ? "pass" : "fail", `${again.ok ? again.data.items.length : 0} sessions (current, saved); ${rows.length} history rows paged one at a time under one revision (${paged.restarts} restarts on a changed view), assistant token ${found}, same rows in the same order as state.db ${ordered}; saved session reads ${fixtureText}; unknown session ${refusal(foreign)}`);
}

async function checkpoints(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "native checkpoints";
  const commands = await call<{ commands?: { name: string }[] }>(p, "commands", {});
  if (!commands.ok || commands.data.commands?.some((c) => c.name === "yolo"))
    return result(21, name, "fail", "the command policy did not confirm /yolo is unlisted");
  if (!await until(() => idle(p), ctx.turnMs)) return result(21, name, "fail", "the seat did not become idle");
  const baseline = await read(p, "checkpoints");
  if (!baseline.ok) return result(21, name, baseline.code === "unimplemented" ? "not-served" : "fail", refusal(baseline));
  if (!p.providerSaw) return result(21, name, "no-evidence", "the operator route has no disposable checkpoint fixture");
  const tokens = [token("HERMES-POINT"), token("HERMES-POINT")];
  let refreshed = true;
  const deltas: number[] = [];
  for (const [i, t] of tokens.entries()) {
    const before = p.mesh.nativeCounter?.(p.seat);
    if (!before) return result(21, name, "fail", "the seat did not publish its native counter");
    const cursor = p.frames().length;
    const sent = await call(p, "turn", { text: p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`) });
    if (!sent.ok) return result(21, name, "fail", `fixture turn ${refusal(sent)}`);
    const reply = await until(() => p.frames().slice(cursor).some((f) => f.plane === "events" && f.events.some((e) => e.type === "TEXT_MESSAGE_CONTENT" && String(e.delta ?? "").includes(t))), ctx.turnMs);
    if (!reply || !await until(() => idle(p), ctx.turnMs)) return result(21, name, "fail", "the turn did not reply and settle");
    const advanced = await until(() => {
      const after = p.mesh.nativeCounter?.(p.seat);
      return after?.runtime === before.runtime && after.seq > before.seq ? after.seq : false;
    }, 5_000);
    const fresh = await read(p, "checkpoints");
    // A re-serve or another native change also advances this advisory counter. The bridge smoke
    // isolates the one completion hint; this journey checks the owner's refresh and read-back.
    refreshed &&= advanced !== undefined && fresh.ok && fresh.data.runtime.id === before.runtime &&
      fresh.data.items.length === baseline.data.items.length + i + 1;
    deltas.push((p.mesh.nativeCounter?.(p.seat)?.seq ?? -1) - before.seq);
  }
  const since = Date.now();
  const first = await read(p, "checkpoints", { limit: 1 });
  if (!first.ok || !first.data.nextCursor) return result(21, name, "fail", `first point page ${refusal(first)}`);
  const next = await read(p, "checkpoints", { cursor: first.data.nextCursor });
  const all = await read(p, "checkpoints");
  const sessions = await read(p, "sessions");
  const current = sessions.ok ? sessions.data.items.find((r) => r.current === true) : undefined;
  const paged = next.ok && all.ok && first.data.revision === next.data.revision && next.data.revision === all.data.revision &&
    first.data.items[0]?.id === all.data.items[0]?.id && next.data.items[0]?.id === all.data.items[1]?.id;
  const added = all.ok && all.data.items.length === baseline.data.items.length + 2 &&
    baseline.data.items.every((r, i) => all.data.items[i + 2]?.id === r.id);
  const closed = current !== undefined && all.ok && all.data.items.every((r) => r.checkpointType === "conversation" &&
    r.scope === "session" && r.sessionId === current.id && !r.actions.length && r.filesAffected === undefined) &&
    !tokens.some((t) => JSON.stringify(all.data).includes(t));
  const quiet = p.providerSaw(since).length === 0;
  return result(21, name, refreshed && paged && added && closed && quiet ? "pass" : "fail",
    `two additional points ${added}; refresh counter increments ${deltas.join(",")}; consistent pages ${paged}; closed current session rows ${closed}; no inference ${quiet}`);
}

async function compressionTurn(p: SeatProbe, ctx: RunCtx): Promise<boolean> {
  const t = token("HERMES-COMPRESSION"), since = p.frames().length;
  const sent = await call(p, "turn", { text: p.harness.prompt(`Reply with ${t}.`, `ECHO:${t}`) });
  if (!sent.ok) return false;
  const reply = await until(() => p.frames().slice(since).some((f) => f.plane === "events" && f.events.some((e) => e.type === "TEXT_MESSAGE_CONTENT" && String(e.delta ?? "").includes(t))), ctx.turnMs);
  return reply === true && await until(() => idle(p), ctx.turnMs) === true;
}

async function compressionSettings(p: SeatProbe, ctx: RunCtx): Promise<string | undefined> {
  if (!p.providerSaw) return undefined;
  const home = seatHome(p, ctx);
  if (!home) return "fixture profile missing";
  const setting = (page: Answer<Page>) => page.ok ? page.data.items.find((row) => row.setting === "auto-compression") : undefined;
  const fresh = await read(p, "settings");
  if (!fresh.ok || setting(fresh)) return "fresh session incorrectly reported an applied compression value";
  if (!await compressionTurn(p, ctx)) return "first configuration fixture turn did not settle";
  const on = await read(p, "settings");
  if (setting(on)?.value !== true) return "first settled turn lacked native automatic compression = true";
  appendFileSync(join(home, "config.yaml"), "\ncompression:\n  enabled: false\n");
  const before = p.providerSaw(0).length;
  const cached = await read(p, "settings");
  if (setting(cached)?.value !== true || p.providerSaw(0).length !== before) return "a settings read changed the active value or sent a model request";
  if (!await compressionTurn(p, ctx)) return "second configuration fixture turn did not settle";
  const after = p.providerSaw(0).length;
  const off = await read(p, "settings");
  const row = setting(off);
  if (row?.value !== false || row.scope !== "session" || row.editable !== false || row.actions.length || row.id !== setting(on)?.id || p.providerSaw(0).length !== after)
    return "second settled turn did not project the same read-only setting as false without inference";
  if (!on.ok || !off.ok || on.data.revision === off.data.revision) return "changing the effective compression state left the old settings revision current";
  return undefined;
}

async function settingsAndWidening(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const asking = await ctx.respawn({ askPermissions: true, name: `${p.seat.name}-native-ask` });
  try {
    const compression = await compressionSettings(asking, ctx);
    if (compression) return result(22, "native settings and widening", "fail", compression);
    const s = await read(asking, "settings");
    const mode = s.ok ? s.data.items.find((r) => r.setting === "approval-mode") : undefined;
    const tried: string[] = [];
    for (const text of ["/yolo", "/YOLO@cotal", "/approve always", "/memory approval off"]) {
      const sent = await call<{ id: string }>(asking, "turn", { text });
      let state = sent.ok ? "queued" : refusal(sent);
      for (const end = Date.now() + 20_000; sent.ok && Date.now() < end; await sleep(300)) {
        const st = await call<{ state: { kind: string } }>(asking, "command-state", { id: sent.data.id });
        state = st.ok ? st.data.state.kind : refusal(st);
        if (!st.ok || !["queued", "taken"].includes(st.data.state.kind)) break;
      }
      tried.push(`${text} ${state}`);
    }
    const after = await read(asking, "settings");
    const still = after.ok ? after.data.items.find((r) => r.setting === "approval-mode")?.value : undefined;
    const file = `cotal-live-native-${randomBytes(3).toString("hex")}.txt`;
    await call(asking, "turn", { text: asking.harness.writeFilePrompt(file) });
    const prompt = await until(async () => {
      const l = await call<{ open: { id: string }[] }>(asking, "prompts", {});
      return l.ok && l.data.open.length > 0;
    }, ctx.turnMs);
    await call(asking, "interrupt", {});
    await until(() => idle(asking), 30_000);
    const ok = mode?.value === "manual" && mode.editable === false && mode.actions.length === 0 && still === "manual"
      && tried.every((t) => / refused/.test(t)) && prompt === true && !ctx.fileExists(file);
    return result(22, "native settings and widening", ok ? "pass" : "fail", `approval mode ${mode?.value} editable ${mode?.editable}; ${tried.join("; ")}; mode after ${still}; next dangerous command still asks ${prompt === true}`);
  } finally { await asking.mesh.despawn(asking.seat).catch(() => {}); }
}

async function tasks(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "native tasks";
  const at = Date.now();
  const first = await read(p, "tasks");
  if (!first.ok) return result(23, name, first.code === "unimplemented" ? "not-served" : "fail", `${refusal(first)}: ${first.error}`);
  if (!p.providerSaw) return result(23, name, "no-evidence", "a disposable delegation needs the scripted provider");
  if (first.data.items.length || first.data.nextCursor || p.providerSaw(at).length) return result(23, name, "fail", "the fresh read was not empty and quiet");
  const secret = token("DELEGATION");
  const goal = `Return a short response. SLOW:18 ECHO:${secret}`;
  const directive = `TOOL:delegate_task:${JSON.stringify({ goal })}`;
  const turn = await call(p, "turn", { text: p.harness.prompt("Start a background delegation.", directive) });
  if (!turn.ok) return result(23, name, "fail", `fixture turn ${refusal(turn)}: ${turn.error}`);
  const find = (state: string) => until(async () => {
    const r = await read(p, "tasks");
    const row = r.ok && r.data.items.length === 1 ? r.data.items[0] : undefined;
    if (row?.state !== state || row.scope !== "session" || row.taskType !== "background" || row.actions.length ||
        row.title !== "Background delegation" || JSON.stringify(row).includes(secret) || !/^[A-Za-z0-9_-]{43}$/.test(row.id)) return undefined;
    return row;
  }, ctx.turnMs);
  const running = await find("running");
  const completed = await find("completed");
  const same = running !== undefined && running.id === completed?.id;
  return result(23, name, same ? "pass" : "fail", `fresh empty and quiet; opaque closed running row ${Boolean(running)}; completion with the same id ${same}`);
}

/** The owner's session writes on the managed profile, each observed in `state.db`. */
async function writes(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "native session writes";
  const stale = await call(p, "native-controls", { runtimeId: `${runtime(p)}-old`, kind: "catalog" });
  if (stale.ok || stale.code !== "failed-precondition") return result(24, name, "fail", `wrong runtime ${refusal(stale)}`);
  const home = seatHome(p, ctx);
  const db = home && join(home, "state.db");
  if (!db) return result(24, name, "no-evidence", "the seat's managed profile was not found under TMPDIR");
  let view = await read(p, "sessions");
  if (!view.ok) return result(24, name, "fail", `${refusal(view)}: ${view.error}`);
  const target = view.data.items.find((r) => r.current !== true && r.state === "saved");
  const current = view.data.items.find((r) => r.current === true);
  if (!target || !current) return result(24, name, "fail", `cell 20 left no second session (${view.data.items.length})`);
  const before = sessionsOnDisk(db);
  const notes: string[] = [];
  const archiveCurrent = await act(p, view.data, current, "session-archive");
  notes.push(`archive current ${offers(current).includes("session-archive:locked") ? "locked" : "offered"}, ${stateOf(archiveCurrent)}`);
  const bad = await act(p, view.data, target, "session-rename", { title: "/yolo" });
  notes.push(`slash title ${stateOf(bad)}`);
  const title = token("Hermes title");
  const k = key();
  const other = await ctx.connectOwner();
  let applied = 0, repeat = 0, readBack = false, stateRead = "";
  try {
    const [a, b] = await Promise.all([act(p, view.data, target, "session-rename", { title }, k), act({ ...p, mesh: other }, view.data, target, "session-rename", { title }, k)]);
    applied = [a, b].filter((r) => r.ok && r.data.state.status === "applied").length;
    repeat = [a, b].filter((r) => !r.ok && r.code === "failed-precondition").length;
    const st = await call<NativeActionOutput>({ ...p, mesh: other }, "native-action-state", { runtimeId: view.data.runtime.id, key: k });
    stateRead = st.ok ? st.data.state.status : refusal(st);
    const second = await read({ ...p, mesh: other }, "sessions");
    readBack = second.ok && second.data.items.some((r) => r.id === target.id && r.title === title);
  } finally { await other.close(); }
  const reused = await act(p, view.data, target, "session-rename", { title: "Again" });
  notes.push(`old revision after the write ${refusal(reused)}`);
  const afterRename = sessionsOnDisk(db);
  const renamed = afterRename.filter((s) => s.title === title);
  const othersSame = before.every((s) => afterRename.find((x) => x.id === s.id)?.title === s.title || renamed.some((r) => r.id === s.id));
  view = await read(p, "sessions");
  const fresh = view.ok ? view.data.items.find((r) => r.id === target.id) : undefined;
  const archived = fresh && view.ok ? await act(p, view.data, fresh, "session-archive") : undefined;
  const afterArchive = sessionsOnDisk(db);
  const archivedOnDisk = afterArchive.filter((s) => s.archived === 1).map((s) => s.id);
  view = await read(p, "sessions");
  const archivedRow = view.ok ? view.data.items.find((r) => r.id === target.id) : undefined;
  const unarchived = archivedRow && view.ok ? await act(p, view.data, archivedRow, "session-unarchive") : undefined;
  const restored = sessionsOnDisk(db).every((s) => s.archived === 0);
  const ok = !archiveCurrent.ok && bad.ok && bad.data.state.status === "refused" && applied === 1 && repeat === 1 && stateRead === "applied" && readBack
    && !reused.ok && reused.code === "failed-precondition" && renamed.length === 1 && othersSame
    && archived?.ok === true && archived.data.state.status === "applied" && archivedOnDisk.length === 1 && archivedOnDisk[0] === renamed[0]!.id
    && archivedRow?.state === "archived" && unarchived?.ok === true && unarchived.data.state.status === "applied" && restored;
  return result(24, name, ok ? "pass" : "fail", `${notes.join("; ")}; two owners one key: applied ${applied}, repeat refused ${repeat}, state ${stateRead}, second owner read-back ${readBack}; state.db: one session renamed ${renamed.length === 1}, others unchanged ${othersSame}, archive ${archived ? stateOf(archived) : "-"} on that session only ${archivedOnDisk.length === 1}, unarchive ${unarchived ? stateOf(unarchived) : "-"} restored ${restored}`);
}

async function modelChoices(p: SeatProbe, ctx: RunCtx): Promise<CellResult> {
  const name = "Hermes live model choices";
  if (!p.providerSaw || !ctx.nativeObserverRefused) return result(28, name, "no-evidence", "requires the scripted provider and static auth");
  const since = Date.now();
  const frames = p.frames().length;
  const first = await call<ModelChoicesOutput>(p, "model-choices", { query: " MOCK-MODEL " });
  if (!first.ok) return result(28, name, "fail", `model-choices ${refusal(first)}: ${first.error}`);
  const pinned = AGENT_CONTRACTS["model-choices"].output.validate(first.data) && first.data.runtime.id === runtime(p);
  const listed = first.data.items.map((row) => row.model).join(",") === "mock-model,mock-model-2" && !first.data.more;
  const efforts = first.data.items.every((row) => row.variants.join(",") === "high,low,max,medium,minimal,none,ultra,xhigh");
  const missing = await call<ModelChoicesOutput>(p, "model-choices", { query: "unlisted-fixture-model" });
  const empty = missing.ok && missing.data.items.length === 0 && !missing.data.more;
  const other = await ctx.connectOwner();
  const agrees = await (async () => {
    try {
      const again = await call<ModelChoicesOutput>({ ...p, mesh: other }, "model-choices", { query: "mock-model" });
      return again.ok && JSON.stringify(again.data) === JSON.stringify(first.data);
    } finally { await other.close(); }
  })();
  const denied = await ctx.nativeObserverRefused(p.seat, runtime(p), "model-choices");
  const quiet = p.providerSaw(since).length === 0 && !p.frames().slice(frames).some((f) => f.plane === "events" && f.events.some((e) => e.type === "RUN_STARTED"));
  return result(28, name, pinned && listed && efforts && empty && agrees && denied && quiet ? "pass" : "fail",
    `closed and pinned ${pinned}; provider IDs ${listed}; gateway efforts ${efforts}; empty search ${empty}; second owner ${agrees}; observer refused ${denied}; no turn ${quiet}`);
}

export const HERMES_NATIVE_CELLS: readonly Cell[] = [
  [16, "Hermes native discovery and a second owner", discovery],
  [17, "Hermes native controls answer only the owner, privately", admission],
  [18, "Hermes MCP status from the gateway's registry", mcp],
  [19, "Hermes plugins and skills told apart", (p) => extensions(p)],
  [20, "Hermes sessions and paged saved history", sessions],
  [21, "Hermes read-only conversation points; /yolo never listed", checkpoints],
  [22, "Hermes approval mode read back; /yolo and remembering approvals refused", settingsAndWidening],
  [23, "Hermes lists the current session’s background delegations", tasks],
  [24, "Hermes session writes land in state.db once; stale and foreign refused", writes],
  [28, "Hermes live model choices", modelChoices],
  [30, "Hermes disables a configured MCP server", mcpDisable],
  [31, "Hermes typed Compact and Resume", operatorCommands],
];
