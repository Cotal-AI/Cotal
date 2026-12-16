/**
 * Codex `native-controls` (SPEC 13.22, revision 11), with no broker: the native lane from
 * connector-core over the Codex dispatcher, against a stand-in for the seat's app-server that answers
 * with the replies codex-cli 0.172.0 was measured to give (fixtures/native-0.172.json, recorded from
 * the installed binary on a private CODEX_HOME with one stdio MCP fixture, one missing command and one
 * unreachable HTTP server).
 *
 * Covered: mcp, extensions, sessions, tasks and settings are writable. The measured build adds read-only conversation points;
 * otherwise `checkpoints` is unimplemented. Rules are never served. Pages use the wire row schema.
 * MCP rows tell connected, failed and needs-auth apart, count tools only for a connected server, take
 * transport and scope from the config, and carry no path, URL or error text. Extensions list installed
 * plugins and skills, not the catalog, with no path. Sessions put the seat's own thread first as
 * `current`, then saved, then archived, and page across Codex's cursor without a duplicate. History
 * reads one listed session newest first, keeps the user's and Codex's words only, and refuses a
 * resource it never listed as `not-found`. A signed-out account reads `signed-out` with no identity,
 * a ChatGPT account names its provider and never its email or workspace, and limits without a login
 * are `unavailable`, not empty. A hook row names its event and handler kind, never its command. A
 * Codex error answer is `unavailable`. A notification that changes a view makes the earlier revision
 * stale. The driver sends only its read methods, and `account/read` never with a token refresh.
 *
 * Actions: the seat's own session offers a rename, every other saved session an archive (locked
 * while Codex reports it running) and every archived one an unarchive. Archive and unarchive send
 * `thread/archive` and `thread/unarchive` for that thread and read applied on Codex's answer. Codex's
 * error answer is refused, a lost answer unknown until Codex reports the change, a row in the other
 * list or the seat's own thread is refused before Codex is asked, and the driver sends neither for
 * the seat's own thread.
 *
 * Run: pnpm smoke:codex-native
 */
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { AGENT_CONTRACTS, nativeRowDefect, type NativeControlsOutput, type NativeKind } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
// The built lane, as the agent endpoint runs it.
import { NativeLane } from "../../connector-core/dist/native-lane.js";
import { AppServerDriver, AppServerRpcError, NATIVE_READ_METHODS, NATIVE_WRITE_METHODS } from "../src/app-server.js";
import { settingRowsWithLayer, TUI_SETTINGS } from "../src/native-rows.js";
import { codexNative, CODEX_NATIVE_KINDS, type NativeHost, type NativeWriteMethod, type NativeWriteParams } from "../src/native.js";

const { check, finish } = createSuite();
const fixtures = JSON.parse(readFileSync(new URL("./fixtures/native-0.172.json", import.meta.url), "utf8")) as Record<string, unknown>;
const THREAD = "01a230b4-ed6e-7782-b257-2ece1cccda41";
const CWD = "/home/someone/private-work";
const SECRETS = ["/home/someone", "/var/tmp", "127.0.0.1", "someone@example.com", "Acme Workspace", "/bin/true", "does-not-exist", "rollout-", THREAD, "sha256:"];

/** A stand-in for the driver: each method answers from `answers`, and every call is recorded. */
class FakeHost extends EventEmitter implements NativeHost {
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  thread: string | undefined = THREAD;
  readonly cwd = CWD;
  busy = false;
  supportsCheckpoints = false;
  supportsSubagentTasks = false;
  /** The seat cleared other lifecycles' MCP sign-ins at start (mcp-credentials.ts). */
  mcpSignIn = true;
  /** A Codex TUI is attached to the seat's thread. */
  tuiAttached = false;
  /** The name Codex keeps for the seat's thread, and how `thread/name/set` answers. */
  name: string | null = null;
  nameAnswer: "ok" | "rpc-error" | "lost" | "ignored" = "ok";
  /** How `thread/archive`, `thread/unarchive` and `mcpServer/oauth/login` answer. */
  writeAnswer: "ok" | "rpc-error" | "lost" = "ok";
  /** The state `skills/config/write` reports, when it reports another than asked. */
  skillAnswer: boolean | undefined;
  /** What `thread/backgroundTerminals/terminate` answers. */
  terminateAnswer: unknown = { terminated: true };
  /** What `mcpServer/oauth/login` answers when it answers. */
  loginAnswer: unknown = { authorizationUrl: "https://auth.example.test/authorize?client_id=c&state=s", loginId: "login-1" };
  constructor(public answers: Record<string, (params: Record<string, unknown>) => unknown>) { super(); }
  async nativeWrite(method: NativeWriteMethod, params: NativeWriteParams): Promise<unknown> {
    this.calls.push({ method, params: params as Record<string, unknown> });
    if (this.writeAnswer === "rpc-error") throw new AppServerRpcError(-32600, "no rollout found for thread id private-detail");
    if (this.writeAnswer === "lost") throw new Error(`${method} timed out after 10000ms`);
    if (method === "skills/config/write") return { effectiveEnabled: this.skillAnswer ?? params.enabled };
    if (method === "thread/backgroundTerminals/terminate") return structuredClone(this.terminateAnswer);
    return method === "mcpServer/oauth/login" ? structuredClone(this.loginAnswer) : {};
  }
  async nameThread(threadId: string, name: string): Promise<void> {
    this.calls.push({ method: "thread/name/set", params: { threadId, name } });
    if (this.nameAnswer === "rpc-error") throw new AppServerRpcError(-32600, "thread name must not be empty");
    if (this.nameAnswer === "lost") throw new Error("thread/name/set timed out after 60000ms");
    if (this.nameAnswer === "ok") this.name = name;
  }
  async nativeRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    const a = this.answers[method];
    if (!a) throw new Error(`unexpected ${method}`);
    return a(params);
  }
}
const fx = (k: string) => () => structuredClone(fixtures[k]);
const base = (): Record<string, (p: Record<string, unknown>) => unknown> => ({
  "mcpServerStatus/list": fx("mcpServerStatus/list"), "config/read": fx("config/read"), "plugin/installed": fx("plugin/installed"),
  "skills/list": fx("skills/list"), "thread/read": fx("thread/read"), "thread/items/list": fx("thread/items/list"),
  "thread/backgroundTerminals/list": fx("thread/backgroundTerminals/list"), "thread/goal/get": fx("thread/goal/get"),
  "account/read": fx("account/read"), "hooks/list": fx("hooks/list"),
  "account/rateLimits/read": () => { throw Object.assign(new Error("codex account authentication required to read rate limits"), { code: -32600 }); },
  "thread/list": (p) => structuredClone(fixtures[p.archived ? "thread/list archived" : "thread/list"]),
});

/** `thread/read` of the seat's thread, with the name the fake keeps. */
const readWithName = (host: FakeHost) => () => { const r = structuredClone(fixtures["thread/read"]) as { thread: { name: string | null } }; r.thread.name = host.name; return r; };
function laneFor(host: FakeHost): NativeLane {
  const lane = new NativeLane({ warn: (m) => console.log(`  (lane) ${m}`) });
  lane.bindRuntime({ id: "rt-codex", startedAt: 1 });
  lane.attach(codexNative(() => host), true);
  return lane;
}
const caller = { self: false, caller: "owner.web.uid", envelopeId: "env", runtimeId: "rt-codex" };
const budget = () => ({ deadlineMs: 30_000, receivedAt: performance.now() });
async function read(lane: NativeLane, kind: string, extra: Record<string, unknown> = {}) {
  return lane.read({ runtimeId: "rt-codex", kind, ...extra } as never, budget(), caller);
}
const valid = (out: unknown) => AGENT_CONTRACTS["native-controls"].output.validate(out);
const leaks = (out: unknown) => SECRETS.filter((s) => JSON.stringify(out).includes(s));
type Page<K extends NativeKind> = Extract<NativeControlsOutput, { kind: K }>;
async function page<K extends NativeKind>(lane: NativeLane, kind: K, extra: Record<string, unknown> = {}): Promise<Page<K>> {
  const a = await read(lane, kind, extra);
  if (!a.ok) throw new Error(`${kind}: ${a.code} ${a.message}`);
  return a.data as Page<K>;
}

// ---- catalog and unserved kinds ------------------------------------------------------------------
{
  const host = new FakeHost(base());
  const lane = laneFor(host);
  const cat = await read(lane, "catalog");
  check("the catalog lists the nine kinds Codex reads, in schema order, mcp, extensions, sessions, tasks and settings writable",
    cat.ok && JSON.stringify((cat.data as { items: unknown[] }).items) === JSON.stringify(["mcp", "extensions", "sessions", "history", "tasks", "accounts", "limits", "hooks", "settings"].map((kind) => ({ kind, writable: kind !== "history" && kind !== "accounts" && kind !== "limits" && kind !== "hooks" }))),
    cat.ok ? cat.data : cat);
  check("the presence flags: native controls and native actions served", JSON.stringify(lane.flags()) === JSON.stringify({ nativeControls: true, nativeActions: true }), lane.flags());
  for (const kind of ["checkpoints", "rules"]) {
    const r = await read(lane, kind);
    check(`${kind} is not served: unimplemented`, !r.ok && r.code === "unimplemented", r);
  }
  check("no app-server request for the catalog or an unserved kind", host.calls.length === 0, host.calls);
  check("the dispatcher's kinds are the catalog's", [...CODEX_NATIVE_KINDS].length === 9);
}

// ---- checkpoints -----------------------------------------------------------------------------------
{
  const turn = { id: "01a230b4-ed6e-7782-b257-2ece1cccda42", status: "completed", completedAt: 1_700_000_000, itemsView: "summary", items: [{ type: "userMessage", content: [{ text: CWD }] }] };
  const host = new FakeHost({ ...base(), "thread/turns/list": (p) => p.cursor
    ? { data: [{ ...turn, id: "01a230b4-ed6e-7782-b257-2ece1cccda43" }], nextCursor: null }
    : { data: [turn], nextCursor: "native-cursor" } });
  host.supportsCheckpoints = true;
  const lane = laneFor(host);
  const catalog = await read(lane, "catalog");
  check("checkpoints: the measured build advertises a read-only kind without a native call", catalog.ok &&
    catalog.data.items.some((r) => "kind" in r && r.kind === "checkpoints" && r.writable === false) && host.calls.length === 0);
  const sessions = await page(lane, "sessions", { limit: 1 });
  const first = await page(lane, "checkpoints", { limit: 1 });
  const next = await page(lane, "checkpoints", { cursor: first.nextCursor });
  const id = first.items[0]?.id;
  check("checkpoints: opaque points are tied to the current session, paged, and carry no turn text or native cursor", !!id &&
    valid(first) && valid(next) && next.items.length === 1 && next.items[0]?.id !== id && next.revision === first.revision &&
    [...first.items, ...next.items].every((r) => r.sessionId === sessions.items[0]?.id && r.checkpointType === "conversation" &&
      r.title === "Conversation point" && r.at === "2023-11-14T22:13:20.000Z" && r.scope === "session" && !r.actions.length) &&
    leaks(first).length === 0 && !JSON.stringify(first).includes(turn.id) && !JSON.stringify(first).includes("native-cursor"));
  check("checkpoints: only the current thread is queried, through the bounded summary route", JSON.stringify(host.calls.slice(-2)) === JSON.stringify([
    { method: "thread/turns/list", params: { threadId: THREAD, limit: 1, sortDirection: "desc", itemsView: "summary" } },
    { method: "thread/turns/list", params: { threadId: THREAD, limit: 1, sortDirection: "desc", itemsView: "summary", cursor: "native-cursor" } },
  ]));
  host.emit("native", "thread/reverted", { threadId: "another-thread" });
  const still = await read(lane, "checkpoints", { cursor: first.nextCursor });
  host.emit("native", "thread/reverted", { threadId: THREAD });
  const stale = await read(lane, "checkpoints", { cursor: first.nextCursor });
  check("checkpoints: only the current thread's revert clears the cursor", still.ok && !stale.ok && stale.code === "not-found");
  host.busy = true;
  const count = host.calls.length;
  const busy = await read(lane, "checkpoints");
  check("checkpoints: refuses before asking while a turn is busy", !busy.ok && busy.code === "unavailable" && host.calls.length === count);
  host.busy = false;
  host.answers["thread/turns/list"] = () => { host.thread = "replacement"; return { data: [turn], nextCursor: null }; };
  const replaced = await read(lane, "checkpoints");
  check("checkpoints: a response from a replaced thread is not published", !replaced.ok && replaced.code === "unavailable");
  host.thread = THREAD;
  host.answers["thread/turns/list"] = () => ({ data: [{ ...turn, status: "interrupted" }, { ...turn, id: "01a230b4-ed6e-7782-b257-2ece1cccda43", items: [] }], nextCursor: null });
  check("checkpoints: interrupted and non-user turns are not points", (await page(lane, "checkpoints")).items.length === 0);
  host.answers["thread/turns/list"] = () => ({ data: [turn, turn], nextCursor: null });
  const malformed = await read(lane, "checkpoints");
  check("checkpoints: duplicate native turns fail closed", !malformed.ok && malformed.code === "unavailable");
}

// ---- every served kind passes the wire schema and leaks nothing -----------------------------------
{
  const host = new FakeHost(base());
  const lane = laneFor(host);
  for (const kind of ["mcp", "extensions", "sessions", "tasks", "accounts", "hooks", "settings"] as const) {
    const out = await page(lane, kind);
    const defects = out.items.map((r) => nativeRowDefect(kind, r)).filter(Boolean);
    // The seat's own session offers a rename and the archived one an unarchive, each enabled skill a
    // disable. The recorded config sets no served setting, so Check for updates on startup reads
    // Codex's default and, with no layer above user, offers setting-set; no other row offers anything.
    const offered = out.items.filter((r) => r.actions.length > 0);
    const offersOk = kind === "sessions"
      ? offered.length === 2 && (offered[0] as { current?: true }).current === true && JSON.stringify(offered[0]!.actions) === JSON.stringify([{ action: "session-rename", availability: "enabled" }])
        && (offered[1] as { state?: string }).state === "archived" && JSON.stringify(offered[1]!.actions) === JSON.stringify([{ action: "session-unarchive", availability: "enabled" }])
      : kind === "extensions"
        ? offered.length > 0 && offered.every((r) => (r as { category?: string }).category === "skill" && JSON.stringify(r.actions) === JSON.stringify([{ action: "extension-disable", availability: "enabled" }]))
        : out.kind === "settings"
          ? JSON.stringify(out.items.map((r) => [r.setting, r.value, r.actions])) === JSON.stringify([
            ["check-updates-on-startup", true, [{ action: "setting-set", availability: "enabled" }]],
          ])
          : offered.length === 0;
    check(`${kind}: the page passes the row schema, only sessions, skills and a setting a user-layer write decides offer actions, and nothing private leaks`,
      valid(out) && defects.length === 0 && offersOk && leaks(out).length === 0, { defects, leaks: leaks(out), offered });
  }
}

// ---- mcp --------------------------------------------------------------------------------------------
{
  const host = new FakeHost(base());
  const lane = laneFor(host);
  const out = await page(lane, "mcp");
  const by = Object.fromEntries(out.items.map((r) => [r.title, r]));
  check("mcp: the recorded stdio server Codex has not started reads disconnected, enabled, with no tool count", by.fixture?.origin === "configured" && by.fixture.connection === "disconnected" && by.fixture.tools === undefined && by.fixture.transport === "stdio" && by.fixture.enabled === true, by.fixture);
  const up = new FakeHost({ ...base(), "mcpServerStatus/list": () => { const r = structuredClone(fixtures["mcpServerStatus/list"]) as { data: { name: string; runtimeStatus: string }[] }; for (const s of r.data) if (s.name === "fixture") s.runtimeStatus = "connected"; return r; } });
  const upRow = (await page(laneFor(up), "mcp")).items.find((r) => r.title === "fixture");
  check("mcp: a connected server counts its tools", upRow?.origin === "configured" && upRow.connection === "connected" && upRow.tools === 2, upRow);
  check("mcp: a missing command reads failed with no tool count", by.broken?.origin === "configured" && by.broken.connection === "failed" && by.broken.tools === undefined, by.broken);
  check("mcp: an unreachable URL server reads failed over http", by.web?.origin === "configured" && by.web.transport === "http" && by.web.connection === "failed", by.web);
  check("mcp: servers from launch flags are session scope", out.items.every((r) => r.scope === "session"), out.items.map((r) => r.scope));
  check("mcp: the thread's own status is asked for, without resources", host.calls.some((c) => c.method === "mcpServerStatus/list" && c.params.threadId === THREAD && c.params.detail === "toolsAndAuthOnly"));
  const auth = new FakeHost({ ...base(), "mcpServerStatus/list": () => ({ data: [{ name: "oauth", runtimeStatus: "authenticationRequired", tools: {}, authStatus: "notLoggedIn", httpOrigin: "https://mcp.example.com" }, { name: "starting", runtimeStatus: "starting", tools: {} }, { name: "gone", runtimeStatus: null, tools: { a: {} } }], nextCursor: null }) });
  const a = await page(laneFor(auth), "mcp");
  const ab = Object.fromEntries(a.items.map((r) => [r.title, r]));
  check("mcp: needs-auth, connecting, and an unreported status reads unknown with no enabled flag",
    ab.oauth?.connection === "needs-auth" && ab.starting?.connection === "connecting" && ab.gone?.connection === "unknown" && ab.gone.origin === "configured" && !("enabled" in ab.gone) && !("tools" in ab.gone), a.items);
  check("mcp: a server the config does not name is profile scope, and no origin URL is shown", ab.oauth?.scope === "profile" && !JSON.stringify(a).includes("example.com"), ab.oauth);
  check("mcp: with Codex's default credential store (the OS keyring, shared by the OS user), no server offers mcp-sign-in",
    a.items.every((r) => r.actions.length === 0), a.items);
  const fileStore = () => { const c = structuredClone(fixtures["config/read"]) as { config: Record<string, unknown> }; c.config.mcp_oauth_credentials_store = "file"; return c; };
  const authFile = new FakeHost({ ...auth.answers, "config/read": fileStore });
  const af = await page(laneFor(authFile), "mcp");
  const afb = Object.fromEntries(af.items.map((r) => [r.title, r]));
  check("mcp: with the seat's own file store, only the HTTP server Codex reports not signed in offers mcp-sign-in",
    JSON.stringify(afb.oauth?.actions) === JSON.stringify([{ action: "mcp-sign-in", availability: "enabled" }]) && af.items.filter((r) => r.actions.length > 0).length === 1, af.items);
  const keyring = new FakeHost({ ...auth.answers, "config/read": () => { const c = fileStore(); c.config.mcp_oauth_credentials_store = "keyring"; return c; } });
  check("mcp: the keyring store offers no sign-in either", (await page(laneFor(keyring), "mcp")).items.every((r) => r.actions.length === 0));
  // A server the config names, from a layer Codex reports no origin for or one this seat cannot place, is left out, not guessed.
  const unplaced = new FakeHost({ ...base(), "config/read": () => {
    const c = structuredClone(fixtures["config/read"]) as { origins: Record<string, { name: { type: string } }> };
    for (const k of Object.keys(c.origins)) if (k.startsWith("mcp_servers.web.")) delete c.origins[k];
    for (const [k, v] of Object.entries(c.origins)) if (k.startsWith("mcp_servers.broken.")) v.name.type = "someFutureLayer";
    return c;
  } });
  const placed = (await page(laneFor(unplaced), "mcp")).items.map((r) => r.title);
  check("mcp: a configured server whose layer is unreported or unknown is left out", JSON.stringify(placed) === JSON.stringify(["fixture"]), placed);
}

{
  const config = structuredClone(fixtures["config/read"]) as { config: { mcp_servers: Record<string, { url?: string; enabled?: boolean }> } };
  const web = config.config.mcp_servers.web!;
  const lane = laneFor(new FakeHost({ ...base(), "config/read": () => config }));
  const first = await page(lane, "mcp", { limit: 1 });
  if (!first.nextCursor) throw new Error("missing MCP fixture cursor");
  const seq = lane.seq;
  web.url = "http://127.0.0.1:1/unprojected";
  const same = await page(lane, "mcp", { cursor: first.nextCursor });
  check("mcp: an unprojected endpoint change does not invalidate a page", same.revision === first.revision && !leaks(same).length);
  web.enabled = false;
  const stale = await read(lane, "mcp", { cursor: first.nextCursor });
  const fresh = await page(lane, "mcp");
  const row = fresh.items.find(r => r.title === "web");
  check("mcp: a changed row invalidates an earlier cursor without a native notification", !stale.ok && stale.code === "failed-precondition" &&
    fresh.revision !== first.revision && row?.origin === "configured" && row.enabled === false && lane.seq === seq && !leaks(fresh).length);
}

{
  const data = Array.from({ length: 105 }, (_, i) => ({ name: `fixture_${String(i + 1).padStart(3, "0")}`, runtimeStatus: "disabled" }));
  const host = new FakeHost({ ...base(), "mcpServerStatus/list": ({ limit }) => ({
    data: data.slice(0, Number(limit)), nextCursor: Number(limit) < data.length ? "native-cursor" : null,
  }) });
  const lane = laneFor(host);
  const seen: string[] = [];
  let cursor: string | undefined, revision: string | undefined;
  for (let n = 0; n < 4; n++) {
    const out = await page(lane, "mcp", cursor ? { cursor } : { limit: 30 });
    revision ??= out.revision;
    if (out.revision !== revision || !valid(out)) throw new Error("invalid or inconsistent MCP page");
    seen.push(...out.items.map(row => row.title));
    cursor = out.nextCursor;
    if (!cursor) break;
  }
  check("mcp: the signed view pages all rows beyond the old 100-server cutoff", !cursor && JSON.stringify(seen) === JSON.stringify(data.map(({ name }) => name)));
  for (const answer of [{ data, nextCursor: "native-cursor" }, { data }, { data: Array(257).fill(data[0]), nextCursor: null }]) {
    host.answers["mcpServerStatus/list"] = () => answer;
    const out = await read(lane, "mcp");
    check(`mcp: refuses an incomplete or oversized native response (${answer.data.length}, ${typeof answer.nextCursor})`, !out.ok && out.code === "unavailable");
  }
}

// ---- settings ---------------------------------------------------------------------------------------
{
  const config = { model_verbosity: "low", check_for_update_on_startup: false, web_search: "cached", model: CWD, auth_token: SECRETS[3] };
  const origins = {
    model_verbosity: { name: { type: "project", dotCodexFolder: CWD } },
    check_for_update_on_startup: { name: { type: "user", file: `${CWD}/config.toml` } },
    web_search: { name: { type: "sessionFlags" } },
  };
  const host = new FakeHost({ ...base(), "config/read": () => ({ config, origins }) });
  const lane = laneFor(host);
  const out = await page(lane, "settings");
  const editableOnly = (r: { setting: string; editable: boolean; actions: unknown[] }) => r.setting === "check-updates-on-startup" ? r.editable && r.actions.length === 1 : !r.editable && !r.actions.length;
  check("settings: only reported and placed scalars are returned, including false; only the one from the seat's own config.toml is editable; no private details",
    valid(out) && out.items.every((r) => !nativeRowDefect("settings", r) && editableOnly(r)) && !leaks(out).length &&
    JSON.stringify(out.items.map((row) => [row.setting, row.scope, row.value])) === JSON.stringify([
      ["response-verbosity", "project", "low"], ["check-updates-on-startup", "profile", false], ["web-search", "session", "cached"],
    ]), out.items);
  check("settings: only a config read for the seat's working directory, without source layers",
    JSON.stringify(host.calls) === JSON.stringify([{ method: "config/read", params: { includeLayers: false, cwd: CWD } }]));
  const first = await page(lane, "settings", { limit: 1 });
  config.web_search = "indexed";
  const stale = first.nextCursor ? await read(lane, "settings", { limit: 1, cursor: first.nextCursor }) : undefined;
  check("settings: a changed scalar invalidates a continuation even without a native notification", stale?.ok === false && stale.code === "failed-precondition", stale);
  config.web_search = CWD;
  origins.model_verbosity.name.type = "__proto__";
  const changed = await page(lane, "settings");
  check("settings: an unknown scope and out-of-set value are omitted, and the unchanged row retains its id",
    changed.items.length === 1 && changed.items[0]?.id === out.items[1]?.id && !leaks(changed).length, changed.items);
  host.answers["config/read"] = () => ({});
  const missing = await read(lane, "settings");
  check("settings: a malformed config reply is unavailable, not an empty view", !missing.ok && missing.code === "unavailable", missing);
}

// ---- extensions -------------------------------------------------------------------------------------
{
  const host = new FakeHost({ ...base(), "plugin/installed": () => ({ marketplaces: [{ name: "m", path: "/var/tmp/x", plugins: [
    { id: "kit@m", name: "kit", installed: true, enabled: false, localVersion: "1.2.3", interface: { displayName: "Kit", shortDescription: "Builds kits" }, source: { type: "local", path: "/var/tmp/kit" } },
    { id: "nope@m", name: "nope", installed: false, enabled: false, interface: null },
  ] }], marketplaceLoadErrors: [] }) });
  const out = await page(laneFor(host), "extensions");
  const plugin = out.items.find((r) => r.category === "plugin");
  const skills = out.items.filter((r) => r.category === "skill");
  check("extensions: an installed plugin, disabled, with its version; a catalog plugin is not listed",
    out.items.filter((r) => r.category === "plugin").length === 1 && plugin?.title === "Kit" && plugin.enabled === false && plugin.version === "1.2.3" && plugin.origin === "installed", plugin);
  check("extensions: Codex's system skills are builtin skills, enabled, profile scope",
    skills.length === 6 && skills.every((s) => s.origin === "builtin" && s.enabled === true && s.scope === "profile"), skills.map((s) => s.title));
  check("extensions: no skill or plugin path reaches the row", leaks(out).length === 0, leaks(out));
  check("extensions: a plugin offers no switch", plugin?.actions.length === 0, plugin);
  const lane = laneFor(host);
  host.answers["plugin/installed"] = () => ({ marketplaces: [], marketplaceLoadErrors: [] });
  const healthy = await page(lane, "extensions");
  check("extensions: a healthy empty plugin inventory still returns skills", healthy.items.length === 6 && healthy.items.every(r => r.category === "skill"));
  host.calls.length = 0;
  const first = await page(lane, "extensions", { limit: 1 });
  if (!first.nextCursor) throw new Error("fixture must include an Extensions continuation");
  const next = await page(lane, "extensions", { cursor: first.nextCursor });
  const skillCalls = host.calls.filter(c => c.method === "skills/list").map(c => c.params);
  check("extensions: only the first page forces skill discovery and an unchanged continuation keeps its revision",
    JSON.stringify(skillCalls) === JSON.stringify([{ cwds: [CWD], forceReload: true }, { cwds: [CWD] }]) && next.revision === first.revision, skillCalls);
  host.answers["plugin/installed"] = () => ({ marketplaces: [], marketplaceLoadErrors: [{ marketplacePath: CWD, message: "private fixture error" }] });
  const broken = await read(lane, "extensions");
  check("extensions: a marketplace load failure refuses the inventory without private details", !broken.ok && broken.code === "unavailable" &&
    !leaks(broken).length && !JSON.stringify(broken).includes("private fixture error"));
  host.answers["plugin/installed"] = () => ({ marketplaces: [], marketplaceLoadErrors: [] });
  const skillList = fx("skills/list")() as { data: Record<string, unknown>[] };
  if (!skillList.data.length) throw new Error("fixture must include one working directory");
  host.answers["skills/list"] = () => ({ data: skillList.data.map(entry => ({ ...entry, errors: [{ path: CWD, message: "private skill error" }] })) });
  const skillFailure = await read(lane, "extensions");
  check("extensions: a skill discovery failure refuses the inventory without private details", !skillFailure.ok && skillFailure.code === "unavailable" &&
    !leaks(skillFailure).length && !JSON.stringify(skillFailure).includes("private skill error"));
  host.answers["skills/list"] = () => ({ data: skillList.data.map(entry => ({ ...entry, errors: undefined })) });
  const malformed = await read(lane, "extensions");
  check("extensions: a missing skill error list cannot claim a complete read", !malformed.ok && malformed.code === "unavailable");
}

// ---- sessions and history ------------------------------------------------------------------------
{
  const recorded = await page(laneFor(new FakeHost(base())), "sessions");
  check("sessions (recorded): the seat's own thread once, current and active, titled by its first words, then the archived one by its name",
    recorded.items.length === 2 && recorded.items[0]?.current === true && recorded.items[0].state === "active" && recorded.items[0].title === "hello TOKEN-ONE" &&
    recorded.items[1]?.state === "archived" && recorded.items[1].title === "Second thread title" && recorded.items[1].updatedAt === "2026-12-01T09:13:54.000Z" && recorded.nextCursor === undefined, recorded.items);
  // A saved thread besides the seat's own, on a second page of Codex's own listing.
  const saved = (structuredClone(fixtures["thread/list archived"]) as { data: Record<string, unknown>[] }).data[0]!;
  const other = { ...saved, id: "01a230c0-0000-7000-8000-00000000aaaa", name: null, preview: "an older saved session", status: { type: "notLoaded" }, forkedFromId: THREAD };
  const host = new FakeHost({ ...base(), "thread/list": (p) => p.archived ? structuredClone(fixtures["thread/list archived"])
    : p.cursor === "next-1" ? { data: [other], nextCursor: null, backwardsCursor: null } : { ...(structuredClone(fixtures["thread/list"]) as object), nextCursor: "next-1" } });
  const lane = laneFor(host);
  const out = await page(lane, "sessions", { limit: 2 });
  const [own, second] = out.items;
  check("sessions: the own thread first, then a saved one from Codex's next page, forked from the own thread", own?.current === true && second?.state === "saved" && second.title === "an older saved session" && second.parentId === own.id, out.items);
  check("sessions: a full page carries a cursor", typeof out.nextCursor === "string", out);
  const rest = await page(lane, "sessions", { cursor: out.nextCursor });
  const all = [...out.items, ...rest.items];
  check("sessions: the next page reads the archived thread, with no duplicate and no further cursor",
    rest.items.length === 1 && rest.items[0]?.state === "archived" && new Set(all.map((r) => r.id)).size === all.length && rest.nextCursor === undefined, rest.items);
  check("sessions: thread/list is asked for this working directory only", host.calls.filter((c) => c.method === "thread/list").every((c) => JSON.stringify(c.params.cwd) === JSON.stringify([CWD])));

  const rec = await page(lane, "history", { resourceId: own!.id });
  check("history (recorded): the user's words of the seat's own thread, with their time", valid(rec) && rec.items.length === 1 && rec.items[0]?.role === "user" && rec.items[0].text === "hello TOKEN-ONE" && rec.items[0].at === "2026-12-01T09:13:54.819Z", rec.items);
  const turn = "01a230c0-0000-7000-8000-000000000002";
  const items = new FakeHost({ ...base(), "thread/items/list": (p) => p.cursor === "older" ? structuredClone(fixtures["thread/items/list"]) : { data: [
    { turnId: turn, item: { type: "agentMessage", id: "a1", text: "Reply ALPHA\r\nsecond line\u0007", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null }, startedAtMs: null, completedAtMs: 1796116440000 },
    { turnId: turn, item: { type: "reasoning", id: "r1", summary: ["private"], content: ["thinking"] }, startedAtMs: null, completedAtMs: null },
    { turnId: turn, item: { type: "commandExecution", id: "c1", command: "cat /home/someone/secret", cwd: "/home/someone", status: "completed" }, startedAtMs: null, completedAtMs: null },
    { turnId: turn, item: { type: "userMessage", id: "u1", clientId: null, content: [{ type: "text", text: "look at this", text_elements: [] }, { type: "localImage", path: "/home/someone/shot.png" }] }, startedAtMs: 1796116439000, completedAtMs: null },
  ], nextCursor: "older", backwardsCursor: null } });
  const itemLane = laneFor(items);
  const ownId = (await page(itemLane, "sessions")).items[0]!.id;
  const h = await page(itemLane, "history", { resourceId: ownId, limit: 4 });
  check("history: newest first, the user's and Codex's words only, lines kept, controls and paths gone",
    valid(h) && h.items.map((r) => r.role).join(",") === "assistant,user" && h.items[0]?.text === "Reply ALPHA\nsecond line " && h.items[1]?.text === "look at this\n[image]" && leaks(h).length === 0 && !JSON.stringify(h).includes("thinking"), h.items);
  const earlier = await page(itemLane, "history", { resourceId: ownId, limit: 4, cursor: h.nextCursor });
  check("history: Codex's own cursor pages to earlier items under one revision", earlier.revision === h.revision && earlier.items[0]?.text === "hello TOKEN-ONE" && earlier.nextCursor === undefined
    && items.calls.some((c) => c.method === "thread/items/list" && c.params.sortDirection === "desc" && c.params.threadId === THREAD && c.params.cursor === "older"), earlier.items);
  const cut = new FakeHost({ ...base(), "thread/items/list": () => ({ data: [{ turnId: "t", item: { type: "agentMessage", id: "i", text: "x".repeat(5000) } }], nextCursor: null }) });
  const cutLane = laneFor(cut);
  const s = await page(cutLane, "sessions");
  const long = await page(cutLane, "history", { resourceId: s.items[0]!.id });
  check("history: a long reply is cut at 4096 code points and marked", long.items[0]?.cut === true && Array.from(long.items[0].text).length === 4096 && valid(long), long.items[0]?.text.length);
  const foreign = await read(lane, "history", { resourceId: "AAAAAAAAAAAAAAAAAAAAAAAA" });
  check("history: a resource the seat never listed is not-found before Codex is asked", !foreign.ok && foreign.code === "not-found", foreign);
}

// ---- tasks, accounts, limits, hooks -------------------------------------------------------------
{
  const message = "goals feature is disabled";
  const host = new FakeHost({ ...base(),
    "thread/backgroundTerminals/list": () => ({ data: [{ processId: "fixture-terminal" }], nextCursor: null }),
    "thread/goal/get": () => { throw new AppServerRpcError(-32600, message); },
  });
  const lane = laneFor(host);
  const withoutGoals = await page(lane, "tasks");
  check("tasks: a native Goals-disabled reply omits only the goal; with no turn running, a terminal offers the stop", valid(withoutGoals) && withoutGoals.items.length === 1 &&
    withoutGoals.items[0]?.taskType === "terminal" && JSON.stringify(withoutGoals.items[0].actions) === JSON.stringify([{ action: "task-stop", availability: "enabled" }]), withoutGoals.items);
  for (const [label, error] of [
    ["another invalid request", new AppServerRpcError(-32600, "thread not found")],
    ["the same message with a different RPC code", new AppServerRpcError(-32601, message)],
    ["a local failure with the same message", new Error(message)],
  ] as const) {
    host.answers["thread/goal/get"] = () => { throw error; };
    const r = await read(lane, "tasks");
    check(`tasks: ${label} is unavailable`, !r.ok && r.code === "unavailable", r);
  }
}
{
  let state = "active", childParent = THREAD, nextCursor: string | null = null;
  const spawned = (id: string, status: string, parent = THREAD) => ({ id, parentThreadId: parent, status: { type: status },
    source: { subAgent: { thread_spawn: { parent_thread_id: parent } } }, preview: "private-worker-prompt" });
  const host = new FakeHost({ ...base(),
    "thread/loaded/list": () => ({ data: [THREAD, "active-worker-id", "idle-worker-id", "foreign-worker-id"], nextCursor }),
    "thread/list": () => ({ data: [spawned("active-worker-id", state, childParent), spawned("idle-worker-id", "idle")], nextCursor: null }),
  });
  const lane = laneFor(host);
  const unqualified = await page(lane, "tasks");
  check("tasks: unqualified builds do not ask for loaded threads", !host.calls.some(call => call.method === "thread/loaded/list") && !unqualified.items.some(r => r.taskType === "agent"));
  host.supportsSubagentTasks = true;
  const active = await page(lane, "tasks");
  const rows = active.items.filter(r => r.taskType === "agent");
  const query = host.calls.find(call => call.method === "thread/list")?.params;
  check("tasks: bounded direct-child read projects only active spawned workers", rows.length === 1 && rows[0]?.title === "Subagent" && rows[0].state === "running" && rows[0].scope === "session" && !rows[0].actions.length &&
    query?.parentThreadId === THREAD && query.limit === 100 && query.archived === false && Array.isArray(query.includedThreadIds) && query.includedThreadIds.includes("active-worker-id"));
  check("tasks: active worker rows carry no native ids or prompts", valid(active) && !/active-worker-id|idle-worker-id|private-worker-prompt/.test(JSON.stringify(active)));
  state = "idle";
  const retired = await page(lane, "tasks");
  check("tasks: idle transitions retire the worker and change the revision", active.revision !== retired.revision && !retired.items.some(r => r.taskType === "agent"));
  childParent = "unrelated-parent";
  const foreign = await read(lane, "tasks");
  check("tasks: a loaded thread with a different parent refuses the read", !foreign.ok && foreign.code === "unavailable");
  nextCursor = "another-loaded-page";
  const wide = await read(lane, "tasks");
  check("tasks: a partial loaded inventory refuses the read", !wide.ok && wide.code === "unavailable");
}

{
  let terminalOpen = true, cpuPercent = 1;
  const host = new FakeHost({ ...base(),
    "thread/backgroundTerminals/list": () => ({ data: terminalOpen ? [{ itemId: "i", processId: "p1", command: "sleep 100 && /bin/true", cwd: "/var/tmp/x", osPid: 4242, cpuPercent, rssKb: null }] : [], nextCursor: null }),
    "thread/goal/get": () => ({ goal: { threadId: THREAD, objective: "Ship the release notes", status: "budgetLimited", tokenBudget: 10, tokensUsed: 10, timeUsedSeconds: 3, createdAt: 1796113493, updatedAt: 1796113494 } }) });
  const tasksLane = laneFor(host);
  const t = await page(tasksLane, "tasks");
  check("tasks: a background terminal shows no command, cwd or pid", t.items.some((r) => r.taskType === "terminal" && r.state === "running" && r.title === "Background terminal") && !JSON.stringify(t).includes("sleep") && !JSON.stringify(t).includes("4242"), t.items);
  check("tasks: a goal stopped at its budget is a stopped goal with its objective", t.items.some((r) => r.taskType === "goal" && r.state === "stopped" && r.description === "Ship the release notes" && r.startedAt === "2026-12-01T08:24:53.000Z"), t.items);
  const empty = await page(laneFor(new FakeHost(base())), "tasks");
  check("tasks: no terminal and no goal is a genuine empty page", empty.items.length === 0 && valid(empty));
  const first = await page(tasksLane, "tasks", { limit: 1 });
  cpuPercent++;
  const same = await page(tasksLane, "tasks", { cursor: first.nextCursor });
  check("tasks: private native telemetry does not move the revision", !!first.nextCursor && same.revision === first.revision && same.items[0]?.taskType === "goal", same.items);
  const goalHint = tasksLane.seq;
  host.emit("native", "thread/goal/updated", { threadId: "another-thread", goal: { objective: "another goal" } });
  host.emit("native", "thread/goal/cleared", { threadId: "another-thread" });
  host.emit("native", "thread/goal/updated", {});
  const afterForeign = await page(tasksLane, "tasks", { cursor: first.nextCursor });
  check("tasks: foreign and unscoped goal events leave the counter and existing page unchanged",
    tasksLane.seq === goalHint && afterForeign.revision === first.revision && afterForeign.items[0]?.id === same.items[0]?.id);
  terminalOpen = false;
  const earlier = await read(tasksLane, "tasks", { cursor: first.nextCursor });
  const remaining = await page(tasksLane, "tasks");
  check("tasks: a silent terminal exit refuses the old cursor and leaves the goal", !earlier.ok && earlier.code === "failed-precondition" &&
    remaining.revision !== first.revision && remaining.items.length === 1 && remaining.items[0]?.taskType === "goal", earlier);
  host.emit("native", "thread/goal/updated", { threadId: THREAD });
  host.emit("native", "thread/goal/cleared", { threadId: THREAD });
  check("tasks: both goal events on the current thread advance the counter", tasksLane.seq === goalHint + 2);

  const out = await page(laneFor(new FakeHost(base())), "accounts");
  check("accounts (recorded): a seat on a model provider that needs no OpenAI login reads unknown", out.items.length === 1 && out.items[0]?.state === "unknown", out.items);
  const signedOut = await page(laneFor(new FakeHost({ ...base(), "account/read": () => ({ account: null, userId: null, requiresOpenaiAuth: true, workspaceRouting: null }) })), "accounts");
  check("accounts: an OpenAI route with no login reads signed-out", signedOut.items[0]?.state === "signed-out", signedOut.items);
  const chat = await page(laneFor(new FakeHost({ ...base(), "account/read": () => ({ account: { type: "chatgpt", email: "someone@example.com", planType: "pro", workspaceName: "Acme Workspace" }, userId: "user-123", requiresOpenaiAuth: true }) })), "accounts");
  check("accounts: a ChatGPT login names its provider, never the email, workspace or user id",
    chat.items[0]?.state === "signed-in" && chat.items[0].provider === "ChatGPT" && leaks(chat).length === 0 && !JSON.stringify(chat).includes("user-123") && !JSON.stringify(chat).includes("\"pro\"") && !JSON.stringify(chat).includes("planType"), chat.items);

  const host2 = new FakeHost(base());
  const lim = await read(laneFor(host2), "limits");
  check("limits: without a login the read is unavailable, not an empty page, and Codex's own words stay out of the reply", !lim.ok && lim.code === "unavailable" && !/authentication required/.test(lim.message), lim);
  const withLimits = await page(laneFor(new FakeHost({ ...base(), "account/rateLimits/read": () => ({ ordinaryUsageAllowed: true, rateLimits: {}, accountId: "acct-9", rateLimitsByLimitId: { codex: { limitId: "codex", limitName: null, primary: { usedPercent: 42.5, windowDurationMins: 300, resetsAt: 1796120000 }, secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: null } } } }) })), "limits");
  check("limits: each window is a percent of 100 with its reset, no account id",
    valid(withLimits) && withLimits.items.length === 2 && withLimits.items[0]?.used === 42.5 && withLimits.items[0].limit === 100 && withLimits.items[0].title === "codex, 5 h window" && typeof withLimits.items[0].resetAt === "string" && withLimits.items[1]?.title === "codex, 7 d window" && !JSON.stringify(withLimits).includes("acct-9"), withLimits.items);

  const hooks = await page(laneFor(new FakeHost(base())), "hooks");
  check("hooks: the session-start hook names its event, handler kind and trust, not its command, path or hash",
    hooks.items.length === 1 && hooks.items[0]?.event === "sessionStart" && hooks.items[0].scope === "session" && hooks.items[0].editable === false && hooks.items[0].enabled === true && hooks.items[0].description === "Runs a command, not trusted" && leaks(hooks).length === 0, hooks.items);
  const sources = new FakeHost({ ...base(), "hooks/list": () => {
    const h = structuredClone(fixtures["hooks/list"]) as { data: { hooks: Record<string, unknown>[] }[] };
    const one = h.data[0]!.hooks[0]!;
    h.data[0]!.hooks = [{ ...one, key: "k-mdm", source: "mdm" }, { ...one, key: "k-unknown", source: "unknown" }, { ...one, key: "k-managed", source: "user", isManaged: true }];
    return h;
  } });
  const scoped = (await page(laneFor(sources), "hooks")).items.map((r) => r.scope);
  check("hooks: a managed source is managed, a source the seat cannot place is left out", JSON.stringify(scoped) === JSON.stringify(["managed", "managed"]), scoped);
}

{
  const reply = structuredClone(fixtures["hooks/list"]) as { data: { hooks: unknown[]; warnings: string[] }[] };
  const entry = reply.data[0]!;
  const lane = laneFor(new FakeHost({ ...base(), "hooks/list": () => reply }));
  for (const prefix of ["failed to parse hooks config", "failed to parse plugin hooks config"]) {
    entry.warnings = [`${prefix} /home/someone/private/hooks.json: fixture parser failure`];
    const incomplete = await read(lane, "hooks");
    check(`hooks: ${prefix} refuses a partial inventory without a diagnostic`,
      !incomplete.ok && incomplete.code === "unavailable" && leaks(incomplete).length === 0 && !JSON.stringify(incomplete).includes("fixture parser failure"), incomplete);
  }
  const healthy = entry.hooks;
  entry.hooks = [];
  const broken = await read(lane, "hooks");
  check("hooks: a failed load is not an empty inventory", !broken.ok && broken.code === "unavailable");
  entry.warnings = [];
  check("hooks: a genuinely empty inventory is served", (await page(lane, "hooks")).items.length === 0);
  entry.hooks = healthy;
  entry.warnings = ["loading hooks from both /home/someone/private/hooks.json and /home/someone/private/config.toml; prefer a single representation for this layer"];
  const both = await page(lane, "hooks");
  check("hooks: advice about using both formats does not hide a complete inventory", both.items.length === 1 && leaks(both).length === 0);
}

{
  const codex = { primary: { usedPercent: 20, windowDurationMins: 300 }, secondary: { usedPercent: 5, windowDurationMins: 10080 } };
  const other = { limitName: "Other policy", primary: { usedPercent: 8, windowDurationMins: 60 } };
  const response = { rateLimitsByLimitId: { codex, other }, rateLimitResetCredits: { availableCount: 1 } };
  const host = new FakeHost({ ...base(), "account/rateLimits/read": () => response });
  const lane = laneFor(host);
  const first = await page(lane, "limits", { limit: 1 });
  if (!first.nextCursor) throw new Error("missing Rate limits fixture cursor");
  const seq = lane.seq;
  const next = await page(lane, "limits", { cursor: first.nextCursor });
  response.rateLimitsByLimitId = { other, codex };
  response.rateLimitResetCredits.availableCount = 8;
  const same = await page(lane, "limits", { cursor: first.nextCursor });
  check("limits: reversing native policy order and changing private credits preserves the page",
    same.revision === first.revision && next.items[0]?.id === same.items[0]?.id && next.items[0]?.id !== first.items[0]?.id);
  codex.primary.usedPercent = 60;
  codex.secondary.usedPercent = 17;
  const stale = await read(lane, "limits", { cursor: first.nextCursor });
  check("limits: a silent change refuses the old cursor", lane.seq === seq && !stale.ok && stale.code === "failed-precondition", stale);
  const fresh = await page(lane, "limits", { limit: 1 });
  if (!fresh.nextCursor) throw new Error("missing refreshed Rate limits cursor");
  const freshNext = await page(lane, "limits", { cursor: fresh.nextCursor });
  check("limits: a fresh read offers a continuation for the new measurements",
    fresh.revision !== first.revision && fresh.revision === freshNext.revision && fresh.items[0]?.id === first.items[0]?.id &&
    freshNext.items[0]?.id === next.items[0]?.id && !JSON.stringify(fresh).includes("availableCount"));
  host.emit("native", "account/rateLimits/updated", {});
  const invalidated = await read(lane, "limits", { cursor: fresh.nextCursor });
  check("limits: a native notification still retires a cursor", lane.seq === seq + 1 && !invalidated.ok && invalidated.code === "not-found");
}

// ---- failures, staleness, and the driver's read gate --------------------------------------------
{
  const host = new FakeHost({ ...base(), "hooks/list": () => { throw new Error("Codex is restarting"); } });
  const r = await read(laneFor(host), "hooks");
  check("a Codex error answer is unavailable, never an empty page", !r.ok && r.code === "unavailable", r);
  const before = new FakeHost(base());
  before.thread = undefined;
  const early = await read(laneFor(before), "mcp");
  check("before the thread starts a read is unavailable", !early.ok && early.code === "unavailable", early);
  const broken = new FakeHost({ ...base(), "skills/list": () => ({ nope: true }) });
  const bad = await read(laneFor(broken), "extensions");
  check("a malformed Codex answer is unavailable, not a guessed row", !bad.ok && bad.code === "unavailable", bad);

  const live = new FakeHost(base());
  const lane = laneFor(live);
  const seq = lane.seq;
  const first = await page(lane, "sessions", { limit: 1 });
  live.emit("native", "item/agentMessage/delta");
  check("a notification that changes no view keeps the revision and the counter", lane.seq === seq && (await page(lane, "sessions", { limit: 1 })).revision === first.revision);
  live.emit("native", "thread/archived");
  const after = await page(lane, "sessions", { limit: 1 });
  const stale = await read(lane, "sessions", { cursor: first.nextCursor });
  check("thread/archived makes the earlier view stale: a new revision, the counter moves, and its cursor is gone",
    after.revision !== first.revision && lane.seq > seq && !stale.ok && stale.code === "not-found", { stale });

  const driver = new AppServerDriver({ cwd: CWD, codexHome: "/nonexistent", configOverrides: [] });
  const write = await driver.nativeRequest("thread/archive", { threadId: THREAD }).then(() => "sent", (e: Error) => e.message);
  const refresh = await driver.nativeRequest("account/read", { refreshToken: true }).then(() => "sent", (e: Error) => e.message);
  check("the driver refuses a method outside its read list before anything is sent", write === "thread/archive is not a native read", write);
  check("the driver refuses account/read with a token refresh", refresh === "account/read is sent without a token refresh", refresh);
  check("every method the dispatcher used is on the driver's read list",
    [...new Set([...before.calls, ...live.calls].map((c) => c.method))].every((m) => NATIVE_READ_METHODS.has(m)));
  check("every account/read the dispatcher sent asked for no refresh", [live, before].flatMap((h) => h.calls).filter((c) => c.method === "account/read").every((c) => c.params.refreshToken === false));
}

// ---- session-rename -------------------------------------------------------------------------------
{
  const key = (() => { let n = 0; return () => `codex-rename-key-${String(++n).padStart(4, "0")}`; })();
  const env = (() => { let n = 0; return () => `env-${++n}`; })();
  async function act(lane: NativeLane, view: Page<"sessions">, resourceId: string, title: string, k = key()) {
    return lane.act({ runtimeId: "rt-codex", revision: view.revision, key: k, action: "session-rename", resourceId, args: { title } }, budget(), { ...caller, envelopeId: env() });
  }
  const setup = () => {
    const host = new FakeHost(base());
    host.answers["thread/read"] = readWithName(host);
    host.answers["thread/list"] = (p) => p.archived ? structuredClone(fixtures["thread/list archived"]) : { data: [], nextCursor: null, backwardsCursor: null };
    return { host, lane: laneFor(host) };
  };
  const names = (h: FakeHost) => h.calls.filter((c) => c.method === "thread/name/set");

  {
    const { host, lane } = setup();
    const view = await page(lane, "sessions");
    const own = view.items.find((r) => r.current)!;
    const seq = lane.seq;
    const r = await act(lane, view, own.id, "Release notes for 0.192");
    check("rename: the seat's own session is renamed, Codex reads the new name back, and the state is applied",
      r.ok && r.data.state.status === "applied" && host.name === "Release notes for 0.192" && names(host).length === 1 && names(host)[0]!.params.threadId === THREAD && lane.seq > seq, { r, calls: names(host) });
    const again = await page(lane, "sessions");
    check("rename: the next read shows the new title on the same row id", again.items.find((x) => x.current)?.title === "Release notes for 0.192" && again.items.find((x) => x.current)?.id === own.id, again.items);
  }
  {
    const { host, lane } = setup();
    const view = await page(lane, "sessions");
    const archived = view.items.find((r) => r.state === "archived")!;
    const r = await act(lane, view, archived.id, "Someone else's");
    check("rename: an archived session offers no rename, and a rename of it is refused before Codex is asked",
      !r.ok && r.code === "failed-precondition" && names(host).length === 0 && !archived.actions.some((a) => a.action === "session-rename"), r);
  }
  {
    const { host, lane } = setup();
    const view = await page(lane, "sessions");
    const own = view.items.find((r) => r.current)!;
    const slash = await act(lane, view, own.id, "/approvals never");
    const url = await act(lane, view, own.id, "see https://example.test/x");
    check("rename: a slash command or a URL as a title is refused bad-request, and nothing is sent",
      slash.ok && slash.data.state.status === "refused" && slash.data.state.code === "bad-request" && url.ok && url.data.state.status === "refused" && url.data.state.code === "bad-request" && names(host).length === 0, { slash, url });
    host.busy = true;
    const busy = await act(lane, view, own.id, "During a turn");
    host.busy = false;
    check("rename: while a turn runs it is refused failed-precondition, and nothing is sent", busy.ok && busy.data.state.status === "refused" && busy.data.state.code === "failed-precondition" && names(host).length === 0, busy);
    host.nameAnswer = "rpc-error";
    const refused = await act(lane, view, own.id, "Codex says no");
    check("rename: Codex's error answer is refused, nothing changed, and Codex's words stay out of the reply",
      refused.ok && refused.data.state.status === "refused" && !JSON.stringify(refused).includes("must not be empty") && host.name === null, refused);
  }
  {
    const { host, lane } = setup();
    const view = await page(lane, "sessions");
    const own = view.items.find((r) => r.current)!;
    host.nameAnswer = "lost";
    const lost = await act(lane, view, own.id, "Lost answer");
    check("rename: a request Codex never answered leaves the outcome unknown, not refused", lost.ok && lost.data.state.status === "unknown", lost);
    host.nameAnswer = "ok";
    const next = await act(lane, view, own.id, "After the lost one");
    check("rename: an unknown rename keeps the slot, so a second write is refused until it settles", !next.ok && next.code === "unavailable" && names(host).length === 1, next);
    // The lost rename did land: Codex reports the name, and the unknown action settles applied.
    host.name = "Lost answer";
    host.emit("native", "thread/name/updated", { threadId: THREAD, threadName: "Lost answer" });
    const k = (lost.ok ? lost.data.key : "") as string;
    const state = lane.state({ runtimeId: "rt-codex", key: k }, caller);
    check("rename: Codex's thread/name/updated with the new name settles the unknown rename applied, and frees the slot",
      state.ok && state.data.state.status === "applied", state);
    const after = await act(lane, await page(lane, "sessions"), own.id, "After it settled");
    check("rename: once settled, the next rename runs", after.ok && after.data.state.status === "applied" && names(host).length === 2, after);
    const same = await act(lane, await page(lane, "sessions"), own.id, "After it settled");
    check("rename: the title the session already has is refused, since its read-back would prove nothing", same.ok && same.data.state.status === "refused" && same.data.state.code === "failed-precondition" && names(host).length === 2, same);
  }
  {
    const { host, lane } = setup();
    const view = await page(lane, "sessions");
    const own = view.items.find((r) => r.current)!;
    host.nameAnswer = "ignored";
    const ignored = await act(lane, view, own.id, "Never kept");
    check("rename: an answered rename that Codex does not read back is unknown, never applied", ignored.ok && ignored.data.state.status === "unknown", ignored);
    host.emit("native", "thread/name/updated", { threadId: "01a230c0-0000-7000-8000-00000000ffff", threadName: "Never kept" });
    host.emit("native", "thread/name/updated", { threadId: THREAD, threadName: "Something else" });
    const still = lane.state({ runtimeId: "rt-codex", key: ignored.ok ? ignored.data.key : "" }, caller);
    check("rename: a name report for another thread, or another name, settles nothing", still.ok && still.data.state.status === "unknown", still);
  }
  {
    const { host, lane } = setup();
    const view = await page(lane, "sessions");
    const own = view.items.find((r) => r.current)!;
    host.emit("native", "thread/name/updated");
    const stale = await act(lane, view, own.id, "Stale view");
    check("rename: a view made stale by a native change is refused before Codex is asked", !stale.ok && stale.code === "failed-precondition" && names(host).length === 0, stale);
    const fresh = await page(lane, "sessions");
    host.thread = "01a230c0-0000-7000-8000-00000000ffff";
    const swapped = await act(lane, fresh, own.id, "Thread restarted");
    check("rename: after the seat's thread changes, the old row is refused at use", swapped.ok && swapped.data.state.status === "refused" && swapped.data.state.code === "failed-precondition" && names(host).length === 0, swapped);
    host.thread = THREAD;
    const k = key();
    const first = await lane.act({ runtimeId: "rt-codex", revision: fresh.revision, key: k, action: "session-rename", resourceId: own.id, args: { title: "Once" } }, budget(), { ...caller, envelopeId: "env-same" });
    const replay = await lane.act({ runtimeId: "rt-codex", revision: fresh.revision, key: k, action: "session-rename", resourceId: own.id, args: { title: "Once" } }, budget(), { ...caller, envelopeId: "env-same" });
    const reuse = await lane.act({ runtimeId: "rt-codex", revision: fresh.revision, key: k, action: "session-rename", resourceId: own.id, args: { title: "Once" } }, budget(), { ...caller, envelopeId: "env-other" });
    check("rename: a redelivered envelope reads the first answer, a new envelope with the same key is refused, and Codex is asked once",
      first.ok && first.data.state.status === "applied" && replay.ok && replay.data.state.status === "applied" && !reuse.ok && reuse.code === "failed-precondition" && names(host).length === 1, { first, replay, reuse });
  }
  {
    const driver = new AppServerDriver({ cwd: CWD, codexHome: "/nonexistent", configOverrides: [] });
    const other = await driver.nameThread(THREAD, "x").then(() => "sent", (e: Error) => e.message);
    check("the driver names only its own running thread", other === "only the seat's own thread is named", other);
  }
}

// ---- task-stop --------------------------------------------------------------------------------------
{
  const key = (() => { let n = 0; return () => `codex-task-key-${String(++n).padStart(4, "0")}`; })();
  const env = (() => { let n = 0; return () => `env-task-${++n}`; })();
  const setup = () => {
    const host = new FakeHost({ ...base(), "thread/goal/get": () => ({ goal: null }),
      "thread/backgroundTerminals/list": () => ({ data: [
        { itemId: "cmd-done", processId: "4101", command: "npm run dev", cwd: CWD, osPid: 9001, cpuPercent: null, rssKb: null },
        { itemId: "cmd-live", processId: "4102", command: "make test", cwd: CWD, osPid: 9002, cpuPercent: null, rssKb: null },
      ], nextCursor: null }) });
    // The dispatcher hears Codex's notifications from when the lane attaches it, so the command
    // completes after that, as it does on a live seat. A turn runs, so the other command is still its own.
    host.busy = true;
    const lane = laneFor(host);
    host.emit("native", "item/completed", { threadId: THREAD, turnId: "t1", item: { type: "commandExecution", id: "cmd-done" } });
    return { host, lane };
  };
  const act = (lane: NativeLane, view: Page<"tasks">, resourceId: string) =>
    lane.act({ runtimeId: "rt-codex", revision: view.revision, key: key(), action: "task-stop", resourceId, args: {} }, budget(), { ...caller, envelopeId: env() });
  const stops = (h: FakeHost) => h.calls.filter((c) => c.method === "thread/backgroundTerminals/terminate");
  const terminalsOf = (v: Page<"tasks">) => v.items.filter((r) => r.taskType === "terminal");
  {
    const { host, lane } = setup();
    const view = await page(lane, "tasks");
    const [done, live] = terminalsOf(view);
    check("task-stop: a terminal whose command completed offers it; the running turn's command offers it locked; no command or pid on the wire",
      JSON.stringify(done?.actions) === JSON.stringify([{ action: "task-stop", availability: "enabled" }]) && live?.actions[0]?.availability === "locked"
      && valid(view) && view.items.every((r) => !nativeRowDefect("tasks", r)) && !/npm run dev|make test|9001|4101/.test(JSON.stringify(view)), view.items);
    const r = await act(lane, view, done!.id);
    check("task-stop: thread/backgroundTerminals/terminate of that process on the seat's thread, applied on terminated true",
      r.ok && r.data.state.status === "applied" && stops(host).length === 1 && JSON.stringify(stops(host)[0]!.params) === JSON.stringify({ threadId: THREAD, processId: "4101" }), { r, s: stops(host) });
    const locked = await act(lane, await page(lane, "tasks"), live!.id);
    check("task-stop: the running turn's command is refused before Codex is asked", (!locked.ok || locked.data.state.status === "refused") && stops(host).length === 1, locked);
  }
  {
    const { host, lane } = setup();
    let view = await page(lane, "tasks");
    host.terminateAnswer = { terminated: false };
    const gone = await act(lane, view, terminalsOf(view)[0]!.id);
    check("task-stop: Codex answering terminated false is refused", gone.ok && gone.data.state.status === "refused", gone);
    host.writeAnswer = "rpc-error";
    view = await page(lane, "tasks");
    const refused = await act(lane, view, terminalsOf(view)[0]!.id);
    check("task-stop: Codex's error answer is refused, with none of Codex's words", refused.ok && refused.data.state.status === "refused" && !JSON.stringify(refused).includes("private-detail"), refused);
  }
  {
    const { host, lane } = setup();
    host.writeAnswer = "lost";
    const view = await page(lane, "tasks");
    const lost = await act(lane, view, terminalsOf(view)[0]!.id);
    check("task-stop: a lost answer is unknown", lost.ok && lost.data.state.status === "unknown", lost);
  }
  {
    // With no turn running, a terminal whose command this seat never saw complete (it completed
    // before the seat listened, as after a restart) is free: it offers the stop and is stopped.
    const host = new FakeHost({ ...base(), "thread/goal/get": () => ({ goal: null }),
      "thread/backgroundTerminals/list": () => ({ data: [{ itemId: "cmd-before", processId: "4103", command: "x", cwd: CWD, osPid: null, cpuPercent: null, rssKb: null }], nextCursor: null }) });
    const lane = laneFor(host);
    const view = await page(lane, "tasks");
    const row = terminalsOf(view)[0]!;
    const r = await act(lane, view, row.id);
    check("task-stop: with no turn running, an earlier terminal offers the stop and is stopped",
      row.actions[0]?.availability === "enabled" && r.ok && r.data.state.status === "applied" && stops(host)[0]?.params.processId === "4103", { row, r });
  }
  {
    const { host, lane } = setup();
    const view = await page(lane, "tasks");
    host.thread = "01a230c0-0000-7000-8000-00000000ffff";
    const swapped = await act(lane, view, terminalsOf(view)[0]!.id);
    host.thread = THREAD;
    check("task-stop: after the seat's thread changed, the old row is refused", (!swapped.ok || swapped.data.state.status === "refused") && stops(host).length === 0, swapped);
  }
  {
    const driver = new AppServerDriver({ cwd: CWD, codexHome: "/nonexistent", configOverrides: [] });
    const bad = await driver.nativeWrite("thread/backgroundTerminals/terminate", { threadId: THREAD, processId: "4101" }).then(() => "sent", (e: Error) => e.message);
    check("the driver stops terminals only on its own running thread", bad === "a terminal stop names one process of the seat's own thread", bad);
  }
}

// ---- setting-set ------------------------------------------------------------------------------------
{
  const key = (() => { let n = 0; return () => `codex-setting-key-${String(++n).padStart(4, "0")}`; })();
  const env = (() => { let n = 0; return () => `env-set-${++n}`; })();
  const setup = () => {
    const config: Record<string, unknown> = { model_verbosity: "low", check_for_update_on_startup: true, web_search: "cached" };
    const origins: Record<string, { name: { type: string } }> = {
      model_verbosity: { name: { type: "user" } }, check_for_update_on_startup: { name: { type: "user" } }, web_search: { name: { type: "user" } },
    };
    const host = new FakeHost({ ...base(), "config/read": () => ({ config: structuredClone(config), origins: structuredClone(origins) }) });
    const write = host.nativeWrite.bind(host);
    let applies = true;
    host.nativeWrite = async (method, params) => {
      const out = await write(method, params);
      if (method === "config/batchWrite" && applies) config[params.key as string] = params.value;
      return out;
    };
    return { host, lane: laneFor(host), config, origins, stopApplying: () => { applies = false; } };
  };
  const act = (lane: NativeLane, view: Page<"settings">, resourceId: string, value: unknown) =>
    lane.act({ runtimeId: "rt-codex", revision: view.revision, key: key(), action: "setting-set", resourceId, args: { value } as never }, budget(), { ...caller, envelopeId: env() });
  const writes = (h: FakeHost) => h.calls.filter((c) => c.method === "config/batchWrite");
  const by = (v: Page<"settings">, id: string) => v.items.find((r) => r.setting === id)!;
  {
    const { host, lane } = setup();
    const view = await page(lane, "settings");
    const verbosity = by(view, "response-verbosity"), updates = by(view, "check-updates-on-startup"), web = by(view, "web-search");
    check("setting-set: verbosity and update checks from the seat's config.toml offer it with Codex's values; web search mode offers nothing",
      verbosity.editable && JSON.stringify((verbosity as { choices?: unknown }).choices) === JSON.stringify(["low", "medium", "high"]) && verbosity.actions[0]?.action === "setting-set"
      && updates.editable && JSON.stringify((updates as { choices?: unknown }).choices) === JSON.stringify([false, true]) && !web.editable && web.actions.length === 0
      && view.items.every((r) => !nativeRowDefect("settings", r)), view.items);
    const r = await act(lane, view, verbosity.id, "high");
    check("setting-set: config/batchWrite of that key, reloaded into the thread, reads applied once config/read shows it",
      r.ok && r.data.state.status === "applied" && writes(host).length === 1 && JSON.stringify(writes(host)[0]!.params) === JSON.stringify({ key: "model_verbosity", value: "high" }), { r, w: writes(host) });
    const bad = await act(lane, await page(lane, "settings"), verbosity.id, "loud");
    const same = await act(lane, await page(lane, "settings"), verbosity.id, "high");
    const webSet = await act(lane, await page(lane, "settings"), web.id, "live");
    check("setting-set: a value Codex does not take, the value it has, and web search mode are refused before Codex is asked",
      [bad, same, webSet].every((x) => !x.ok || x.data.state.status === "refused") && writes(host).length === 1, { bad, same, webSet });
  }
  {
    const { host, lane, origins, stopApplying } = setup();
    origins.model_verbosity = { name: { type: "project" } };
    const view = await page(lane, "settings");
    const verbosity = by(view, "response-verbosity");
    check("setting-set: a setting a project layer sets offers nothing, since Codex writes only the seat's config.toml", !verbosity.editable && verbosity.actions.length === 0, verbosity);
    const updates = by(view, "check-updates-on-startup");
    stopApplying();
    const unread = await act(lane, view, updates.id, false);
    check("setting-set: a write Codex answers but does not read back is unknown, after one config/batchWrite of that key",
      unread.ok && unread.data.state.status === "unknown" && writes(host).length === 1 && writes(host)[0]!.params.key === "check_for_update_on_startup", { unread, w: writes(host) });
  }
  {
    // A fresh seat: an unknown action keeps the lane's one slot until it settles.
    const { host, lane } = setup();
    host.writeAnswer = "rpc-error";
    const view = await page(lane, "settings");
    const refused = await act(lane, view, by(view, "check-updates-on-startup").id, false);
    check("setting-set: Codex's error answer is refused, with none of Codex's words", refused.ok && refused.data.state.status === "refused" && !JSON.stringify(refused).includes("private-detail"), refused);
  }
  {
    // Codex takes the write, then the setting is gone from its read (another layer now hides it).
    const { host, lane, origins } = setup();
    const view = await page(lane, "settings");
    const updates = by(view, "check-updates-on-startup");
    const write = host.nativeWrite.bind(host);
    host.nativeWrite = async (method, params) => {
      const out = await write(method, params);
      if (method === "config/batchWrite") delete origins.check_for_update_on_startup;
      return out;
    };
    const gone = await act(lane, view, updates.id, false);
    check("setting-set: a write whose row is gone on re-read is unknown, never applied", gone.ok && gone.data.state.status === "unknown", gone);
  }
  {
    const driver = new AppServerDriver({ cwd: CWD, codexHome: "/nonexistent", configOverrides: [] });
    const other = await driver.nativeWrite("config/batchWrite", { key: "approval_policy", value: "never" }).then(() => "sent", (e: Error) => e.message);
    check("the driver writes only its listed config keys", other === "a setting names one listed config key and a scalar", other);
  }
  // ---- layer precedence: a write to the user layer decides a default, never a higher layer ----
  {
    // A fresh seat: no layer above Codex's packaged defaults sets the key, so config/read has no
    // value and no origin for it (it drops packaged-default origins), and Codex runs its default.
    const s = setup();
    delete s.config.check_for_update_on_startup;
    delete s.origins.check_for_update_on_startup;
    s.origins.model_verbosity = { name: { type: "sessionFlags" } };
    s.origins.web_search = { name: { type: "system" } };
    const view = await page(s.lane, "settings");
    const updates = by(view, "check-updates-on-startup"), verbosity = by(view, "response-verbosity");
    check("settings: a value from Codex's default reads that default and offers setting-set; a sessionFlags value stays read-only",
      updates.value === true && updates.editable && updates.actions[0]?.action === "setting-set" && updates.scope === "profile"
      && !verbosity.editable && verbosity.actions.length === 0 && view.items.every((r) => !nativeRowDefect("settings", r)), view.items);
    // The fake records the write as a user-layer value, as Codex does.
    const write = s.host.nativeWrite.bind(s.host);
    s.host.nativeWrite = async (method, params) => {
      const out = await write(method, params);
      if (method === "config/batchWrite") s.origins[params.key as string] = { name: { type: "user" } };
      return out;
    };
    const r = await act(s.lane, view, updates.id, false);
    check("settings: the default's write applies once config/read shows the value from the user layer",
      r.ok && r.data.state.status === "applied" && writes(s.host).length === 1 && JSON.stringify(writes(s.host)[0]!.params) === JSON.stringify({ key: "check_for_update_on_startup", value: false }), { r, w: writes(s.host) });
  }
  {
    // A layer below user (system) offers the write; one above (project, sessionFlags) never does.
    const s = setup();
    s.origins.check_for_update_on_startup = { name: { type: "system" } };
    s.origins.model_verbosity = { name: { type: "project" } };
    const view = await page(s.lane, "settings");
    check("settings: a value from the system layer, below user, offers setting-set; a project value does not",
      by(view, "check-updates-on-startup").editable && !by(view, "response-verbosity").editable, view.items);
    // Codex takes the write but the value still comes from the system layer: never applied.
    s.stopApplying();
    const r = await act(s.lane, view, by(view, "check-updates-on-startup").id, false);
    check("settings: a write that config/read does not show from the user layer is unknown", r.ok && r.data.state.status === "unknown", r);
  }
  {
    // A model_verbosity value from the packaged defaults layer offers the write, and it applies.
    const s = setup();
    s.origins.model_verbosity = { name: { type: "packagedDefaults" } };
    s.origins.check_for_update_on_startup = { name: { type: "legacyManagedConfigTomlFromFile" } };
    const write = s.host.nativeWrite.bind(s.host);
    s.host.nativeWrite = async (method, params) => {
      const out = await write(method, params);
      if (method === "config/batchWrite") s.origins[params.key as string] = { name: { type: "user" } };
      return out;
    };
    const view = await page(s.lane, "settings");
    const verbosity = by(view, "response-verbosity");
    const r = await act(s.lane, view, verbosity.id, "high");
    const managed = by(view, "check-updates-on-startup");
    check("settings: a packaged-default model_verbosity offers setting-set and its write applies from the user layer; a managed value offers nothing",
      verbosity.editable && verbosity.actions[0]?.action === "setting-set" && r.ok && r.data.state.status === "applied"
      && !managed.editable && managed.actions.length === 0, { verbosity, managed, r });
  }
  // ---- TUI settings (a Codex TUI attached to the seat's thread) ----
  const tuiSetup = (tui: Record<string, unknown> = {}, tuiOrigins: Record<string, string> = {}) => {
    const s = setup();
    s.config.tui = { ...tui };
    for (const [k, layer] of Object.entries(tuiOrigins)) s.origins[`tui.${k}`] = { name: { type: layer } };
    // Codex writes `tui.<key>` into the [tui] table; the fake mirrors that for the read-back.
    const write = s.host.nativeWrite.bind(s.host);
    s.host.nativeWrite = async (method, params) => {
      const out = await write(method, params);
      const key = params.key as string | undefined;
      if (method === "config/batchWrite" && key?.startsWith("tui.")) {
        delete s.config[key];
        (s.config.tui as Record<string, unknown>)[key.slice(4)] = params.value;
        s.origins[key] = { name: { type: "user" } };
      }
      return out;
    };
    s.host.tuiAttached = true;
    return s;
  };
  {
    const { host, lane } = tuiSetup({}, {});
    host.tuiAttached = false;
    const none = await page(lane, "settings");
    check("tui settings: without an attached Codex TUI none is listed", none.items.every((r) => !r.setting.startsWith("tui-")), none.items.map((r) => r.setting));
    host.tuiAttached = true;
    const view = await page(lane, "settings");
    const tuiRows = view.items.filter((r) => r.setting.startsWith("tui-"));
    // Every key but Resume directory has a default; Resume directory shows once set.
    const expected = TUI_SETTINGS.filter(([, , , , fallback]) => fallback !== undefined);
    const readsChoices = expected.every(([, setting, , choices, fallback]) => {
      const row = tuiRows.find((r) => r.setting === setting) as { value?: unknown; choices?: unknown[]; editable?: boolean; actions: { action: string }[] } | undefined;
      return row !== undefined && row.value === fallback && JSON.stringify(row.choices) === JSON.stringify(choices) && row.editable === true && row.actions[0]?.action === "setting-set";
    });
    check("tui settings: with a TUI attached, each fixed-choice /config setting reads Codex's default and offers setting-set among Codex's own choices",
      readsChoices && tuiRows.length === expected.length && view.items.every((r) => !nativeRowDefect("settings", r)) && valid(view), tuiRows);
  }
  {
    const defaults = TUI_SETTINGS.flatMap(([field, , , , fallback]) => fallback === undefined ? [] : [[field, fallback] as const]);
    const { config, lane, origins } = tuiSetup({ ...Object.fromEntries(defaults), show_tooltips: false }, { show_tooltips: "user" });
    config.check_for_update_on_startup = false;
    delete origins.check_for_update_on_startup;
    const view = await page(lane, "settings");
    const tuiRows = view.items.filter((row) => row.setting.startsWith("tui-"));
    const tips = tuiRows.find((row) => row.setting === "tui-tips");
    const layers = settingRowsWithLayer({ config, origins }, (id) => id, true);
    const originless = layers.filter(({ row, layer }) => row.setting.startsWith("tui-") && layer === undefined);
    check("tui settings: a Tips-only table keeps all eleven filled-in defaults and the user-layer Tips row",
      tuiRows.length === 12 && originless.length === 11 && tips?.value === false &&
      layers.find(({ row }) => row.setting === "tui-tips")?.layer === "user" &&
      tuiRows.every((row) => row.scope === "profile" && row.editable && row.actions[0]?.action === "setting-set") &&
      !view.items.some((row) => row.setting === "tui-resume-directory" || row.setting === "check-updates-on-startup"));
    config.tui = { ...Object.fromEntries(defaults), show_tooltips: false, resume_cwd: "current" };
    const all = await page(lane, "settings");
    const allTui = all.items.filter((row) => row.setting.startsWith("tui-"));
    const allLayers = settingRowsWithLayer({ config, origins }, (id) => id, true);
    check("tui settings: all thirteen values appear when config/read supplies a Resume directory choice",
      allTui.length === 13 && allTui.every((row) => row.editable && row.actions[0]?.action === "setting-set") &&
      allLayers.filter(({ row, layer }) => row.setting.startsWith("tui-") && layer === undefined).length === 12);
  }
  {
    const { host, lane } = tuiSetup({ copy_on_select: "always" }, { copy_on_select: "user" });
    const view = await page(lane, "settings");
    const row = by(view, "tui-copy-on-select");
    const r = await act(lane, view, row.id, "never");
    check("tui settings: a write sends config/batchWrite of tui.copy_on_select and reads applied once config/read shows it",
      row.value === "always" && r.ok && r.data.state.status === "applied" && writes(host).length === 1 && JSON.stringify(writes(host)[0]!.params) === JSON.stringify({ key: "tui.copy_on_select", value: "never" }), { r, w: writes(host) });
    const again = await page(lane, "settings");
    check("tui settings: the next read shows the new value", by(again, "tui-copy-on-select").value === "never", by(again, "tui-copy-on-select"));
  }
  {
    const { lane } = tuiSetup({ resume_cwd: "current", animations: false }, { resume_cwd: "user", animations: "project" });
    const view = await page(lane, "settings");
    const tuiRows = view.items.filter((row) => row.setting.startsWith("tui-"));
    const otherRows = view.items.filter((row) => !row.setting.startsWith("tui-"));
    const restartDescription = "Saved to this agent's Codex config. The attached Codex TUI uses it after it restarts.";
    const reloadDescription = "Saved to this agent's Codex config. The attached Codex TUI uses it after it restarts or opens another session.";
    const restart = new Set(["tui-animations", "tui-tips", "tui-disable-paste-detection", "tui-automatic-recaps", "tui-start-in-vim-mode"]);
    check("tui settings: each row explains whether it needs a restart or can apply on another session, even when read-only",
      tuiRows.length === 13 && by(view, "tui-animations").editable === false &&
      tuiRows.every((row) => row.description === (restart.has(row.setting) ? restartDescription : reloadDescription)) &&
      otherRows.length > 0 && otherRows.every((row) => row.description === undefined) && valid(view));
  }
  {
    const { host, lane } = tuiSetup({}, {});
    const view = await page(lane, "settings");
    const bad = await act(lane, view, by(view, "tui-copy-on-select").id, "sometimes");
    const view2 = await page(lane, "settings");
    const boolBad = await act(lane, view2, by(view2, "tui-animations").id, "yes");
    check("tui settings: a value outside Codex's choices is refused bad-request, and no config/batchWrite is sent",
      [bad, boolBad].every((x) => !x.ok && x.code === "bad-request") && writes(host).length === 0, { bad, boolBad });
  }
  {
    const { host, lane } = tuiSetup({ animations: false }, { animations: "project" });
    const view = await page(lane, "settings");
    const animations = by(view, "tui-animations");
    const web = by(view, "web-search");
    const viaWeb = await act(lane, view, web.id, "live");
    check("tui settings: a key a project layer sets offers nothing, and a non-tui key (web search) is still refused, with nothing sent",
      !animations.editable && animations.actions.length === 0 && (!viaWeb.ok || viaWeb.data.state.status === "refused") && writes(host).length === 0, { animations, viaWeb });
    const driver = new AppServerDriver({ cwd: CWD, codexHome: "/nonexistent", configOverrides: [] });
    const unlisted = await driver.nativeWrite("config/batchWrite", { key: "tui.theme", value: "dark" }).then(() => "sent", (e: Error) => e.message);
    check("the driver writes only the listed [tui] keys, not tui.theme", unlisted === "a setting names one listed config key and a scalar", unlisted);
  }
  {
    // Layers at or below user offer the write; sessionFlags, project and managed ones do not.
    const layers = { packagedDefaults: true, mdm: true, system: true, enterpriseManaged: true, user: true, project: false, sessionFlags: false, legacyManagedConfigTomlFromFile: false };
    const rows: unknown[] = [];
    let ok = true;
    for (const [layer, offered] of Object.entries(layers)) {
      const { lane } = tuiSetup({ animations: false }, { animations: layer });
      const view = await page(lane, "settings");
      const row = by(view, "tui-animations");
      rows.push({ layer, editable: row.editable, actions: row.actions.length });
      ok &&= row.editable === offered && row.actions.length === (offered ? 1 : 0);
    }
    check("tui settings: a value from a layer at or below user offers setting-set, one from sessionFlags, project or managed config does not", ok, rows);
  }
}

// ---- extension-enable and extension-disable of a skill --------------------------------------------
{
  const key = (() => { let n = 0; return () => `codex-skill-key-${String(++n).padStart(4, "0")}`; })();
  const env = (() => { let n = 0; return () => `env-skill-${++n}`; })();
  const ON = `${CWD}/.agents/skills/on/SKILL.md`, OFF = `${CWD}/.agents/skills/off/SKILL.md`;
  const listing = { data: [{ cwd: CWD, errors: [], skills: [
    { name: "on-skill", description: "An enabled repo skill.", path: ON, scope: "repo", enabled: true },
    { name: "off-skill", description: "A disabled repo skill.", path: OFF, scope: "repo", enabled: false },
    { name: "managed", description: "An admin skill.", path: "/etc/codex/skills/managed/SKILL.md", scope: "admin", enabled: true },
  ] }] };
  const setup = () => {
    const host = new FakeHost({ ...base(), "plugin/installed": () => ({ marketplaces: [], marketplaceLoadErrors: [] }), "skills/list": () => structuredClone(listing) });
    return { host, lane: laneFor(host) };
  };
  const act = (lane: NativeLane, view: Page<"extensions">, action: "extension-enable" | "extension-disable", resourceId: string) =>
    lane.act({ runtimeId: "rt-codex", revision: view.revision, key: key(), action, resourceId, args: {} }, budget(), { ...caller, envelopeId: env() });
  const writes = (h: FakeHost) => h.calls.filter((c) => c.method === "skills/config/write");
  {
    const { host, lane } = setup();
    const view = await page(lane, "extensions");
    const on = view.items.find((r) => r.title === "on-skill")!, off = view.items.find((r) => r.title === "off-skill")!, managed = view.items.find((r) => r.title === "managed")!;
    check("skills: an enabled skill offers disable, a disabled one enable, an admin skill nothing, and no path is on the wire",
      JSON.stringify(on.actions) === JSON.stringify([{ action: "extension-disable", availability: "enabled" }])
      && JSON.stringify(off.actions) === JSON.stringify([{ action: "extension-enable", availability: "enabled" }]) && managed.actions.length === 0 && !JSON.stringify(view).includes("SKILL.md"), view.items);
    const r = await act(lane, view, "extension-disable", on.id);
    check("skills: disable sends skills/config/write with the listed path and false, and Codex's answer reads applied",
      r.ok && r.data.state.status === "applied" && writes(host).length === 1 && JSON.stringify(writes(host)[0]!.params) === JSON.stringify({ path: ON, enabled: false }), { r, w: writes(host) });
    const wrong = await act(lane, await page(lane, "extensions"), "extension-disable", off.id);
    check("skills: disabling a skill Codex lists disabled is refused before Codex is asked", (!wrong.ok || wrong.data.state.status === "refused") && writes(host).length === 1, wrong);
    const en = await act(lane, await page(lane, "extensions"), "extension-enable", off.id);
    check("skills: enable sends true for that skill and reads applied", en.ok && en.data.state.status === "applied" && writes(host).at(-1)?.params.enabled === true && writes(host).at(-1)?.params.path === OFF, en);
  }
  {
    const { host, lane } = setup();
    let view = await page(lane, "extensions");
    const on = view.items.find((r) => r.title === "on-skill")!;
    host.writeAnswer = "rpc-error";
    const refused = await act(lane, view, "extension-disable", on.id);
    check("skills: Codex's error answer is refused, with none of Codex's words", refused.ok && refused.data.state.status === "refused" && !JSON.stringify(refused).includes("private-detail"), refused);
    host.writeAnswer = "ok";
    host.skillAnswer = true;
    view = await page(lane, "extensions");
    const other = await act(lane, view, "extension-disable", on.id);
    check("skills: an answer reporting another state than asked is unknown, never applied", other.ok && other.data.state.status === "unknown", other);
  }
  {
    const driver = new AppServerDriver({ cwd: CWD, codexHome: "/nonexistent", configOverrides: [] });
    const bad = await driver.nativeWrite("skills/config/write", { name: "on-skill", enabled: false }).then(() => "sent", (e: Error) => e.message);
    check("the driver sets a skill by its path only", bad === "a skill setting names one skill path and a state", bad);
  }
}

// ---- mcp-sign-in -----------------------------------------------------------------------------------
{
  const key = (() => { let n = 0; return () => `codex-signin-key-${String(++n).padStart(4, "0")}`; })();
  const env = (() => { let n = 0; return () => `env-sign-${++n}`; })();
  const STATUS = () => ({ data: [{ name: "oauth", runtimeStatus: "authenticationRequired", tools: {}, authStatus: "notLoggedIn", httpOrigin: "https://mcp.example.com" },
    { name: "stdio-one", runtimeStatus: "connected", tools: {}, authStatus: "unsupported" }], nextCursor: null });
  const fileConfig = () => { const c = structuredClone(fixtures["config/read"]) as { config: Record<string, unknown> }; c.config.mcp_oauth_credentials_store = "file"; return c; };
  const setup = () => {
    const host = new FakeHost({ ...base(), "mcpServerStatus/list": STATUS, "config/read": fileConfig });
    return { host, lane: laneFor(host) };
  };
  {
    // A row read while the file store was set is refused at use once Codex reports the shared keyring.
    const { host, lane } = setup();
    const view = await page(lane, "mcp");
    const oauth = view.items.find((r) => r.title === "oauth")!;
    host.answers["config/read"] = fx("config/read");
    const r = await lane.act({ runtimeId: "rt-codex", revision: view.revision, key: "codex-signin-keyring-0001", action: "mcp-sign-in", resourceId: oauth.id, args: {} }, budget(), { ...caller, envelopeId: "env-sign-keyring" });
    check("sign-in: on the shared keyring store it is refused, and Codex is not asked", (!r.ok || r.data.state.status === "refused") && host.calls.every((c) => c.method !== "mcpServer/oauth/login"), r);
  }
  const act = (lane: NativeLane, view: Page<"mcp">, resourceId: string) =>
    lane.act({ runtimeId: "rt-codex", revision: view.revision, key: key(), action: "mcp-sign-in", resourceId, args: {} }, budget(), { ...caller, envelopeId: env() });
  const logins = (h: FakeHost) => h.calls.filter((c) => c.method === "mcpServer/oauth/login");
  {
    const { host, lane } = setup();
    const view = await page(lane, "mcp");
    const oauth = view.items.find((r) => r.title === "oauth")!, other = view.items.find((r) => r.title === "stdio-one")!;
    const r = await act(lane, view, oauth.id);
    const st = r.ok ? r.data.state : undefined;
    check("sign-in: mcpServer/oauth/login for that server and the seat's thread, waiting 300 s, answers authorizing with Codex's link",
      st?.status === "authorizing" && st.url === "https://auth.example.test/authorize?client_id=c&state=s" && logins(host).length === 1
      && JSON.stringify(logins(host)[0]!.params) === JSON.stringify({ name: "oauth", threadId: THREAD, timeoutSecs: 300 }), { r, calls: logins(host) });
    const exp = st?.status === "authorizing" ? Date.parse(st.expiresAt) - Date.now() : 0;
    check("sign-in: the link expires within 300 s", exp > 290_000 && exp <= 300_000, exp);
    host.emit("native", "mcpServer/oauthLogin/completed", { name: "oauth", threadId: THREAD, loginId: "login-other", success: true });
    const k = r.ok ? r.data.key : "";
    const still = lane.state({ runtimeId: "rt-codex", key: k }, caller);
    host.emit("native", "mcpServer/oauthLogin/completed", { name: "oauth", threadId: THREAD, loginId: "login-1", success: true });
    const done = lane.state({ runtimeId: "rt-codex", key: k }, caller);
    check("sign-in: a completion for another login settles nothing; Codex's success for this login settles applied",
      still.ok && still.data.state.status === "authorizing" && done.ok && done.data.state.status === "applied", { still, done });
    const none = await act(lane, await page(lane, "mcp"), other.id);
    check("sign-in: a server Codex does not report needing a sign-in is refused before Codex is asked", (!none.ok || none.data.state.status === "refused") && logins(host).length === 1, none);
  }
  {
    const { host, lane } = setup();
    const view = await page(lane, "mcp");
    const oauth = view.items.find((r) => r.title === "oauth")!;
    host.loginAnswer = { authorizationUrl: "https://auth.example.test/a", loginId: "login-2" };
    const r = await act(lane, view, oauth.id);
    host.emit("native", "mcpServer/oauthLogin/completed", { name: "oauth", threadId: THREAD, loginId: "login-2", success: false, error: "private failure text" });
    const st = lane.state({ runtimeId: "rt-codex", key: r.ok ? r.data.key : "" }, caller);
    check("sign-in: Codex's failed completion settles refused, with none of Codex's words", st.ok && st.data.state.status === "refused" && !JSON.stringify(st).includes("private failure"), st);
    host.writeAnswer = "rpc-error";
    const refused = await act(lane, await page(lane, "mcp"), oauth.id);
    check("sign-in: Codex refusing to start it is refused", refused.ok && refused.data.state.status === "refused", refused);
    host.writeAnswer = "ok";
    host.loginAnswer = { authorizationUrl: "http://insecure.example.test/a", loginId: "login-3" };
    const bad = await act(lane, await page(lane, "mcp"), oauth.id);
    check("sign-in: a link that is not https is never shown, and reads unknown", bad.ok && bad.data.state.status === "unknown" && !JSON.stringify(bad).includes("insecure"), bad);
  }
  {
    // The seat could not clear another lifecycle's sign-ins at start.
    const { host, lane } = setup();
    host.mcpSignIn = false;
    const view = await page(lane, "mcp");
    const oauth = view.items.find((r) => r.title === "oauth")!;
    const r = await act(lane, view, oauth.id);
    check("sign-in: a seat that could not clear old sign-ins offers none and refuses one, without asking Codex",
      oauth.actions.length === 0 && (!r.ok || r.data.state.status === "refused") && logins(host).length === 0, { oauth, r });
  }
  {
    const driver = new AppServerDriver({ cwd: CWD, codexHome: "/nonexistent", configOverrides: [] });
    const other = await driver.nativeWrite("mcpServer/oauth/login", { threadId: "someone-else", name: "x" }).then(() => "sent", (e: Error) => e.message);
    check("the driver signs in only on the seat's own thread", other === "a sign-in names an MCP server of the seat's own thread", other);
  }
}

// ---- session-archive and session-unarchive ---------------------------------------------------------
{
  const key = (() => { let n = 0; return () => `codex-archive-key-${String(++n).padStart(4, "0")}`; })();
  const env = (() => { let n = 0; return () => `env-arch-${++n}`; })();
  const savedTemplate = (structuredClone(fixtures["thread/list archived"]) as { data: Record<string, unknown>[] }).data[0]!;
  const SAVED = "01a230c0-0000-7000-8000-00000000bbbb", RUNNING = "01a230c0-0000-7000-8000-00000000cccc";
  const ARCHIVED = (savedTemplate.id as string);
  const setup = () => {
    const host = new FakeHost(base());
    host.answers["thread/list"] = (p) => p.archived ? structuredClone(fixtures["thread/list archived"]) : {
      data: [...(structuredClone(fixtures["thread/list"]) as { data: unknown[] }).data,
        { ...savedTemplate, id: SAVED, name: "Saved one", status: { type: "notLoaded" } },
        { ...savedTemplate, id: RUNNING, name: "Running one", status: { type: "active", activeFlags: [] } }],
      nextCursor: null, backwardsCursor: null,
    };
    return { host, lane: laneFor(host) };
  };
  const act = (lane: NativeLane, view: Page<"sessions">, action: "session-archive" | "session-unarchive", resourceId: string) =>
    lane.act({ runtimeId: "rt-codex", revision: view.revision, key: key(), action, resourceId, args: {} }, budget(), { ...caller, envelopeId: env() });
  const writes = (h: FakeHost) => h.calls.filter((c) => NATIVE_WRITE_METHODS.has(c.method));
  const byTitle = (v: Page<"sessions">, t: string) => v.items.find((r) => r.title === t)!;
  {
    const { host, lane } = setup();
    const view = await page(lane, "sessions");
    const saved = byTitle(view, "Saved one"), running = byTitle(view, "Running one"), archived = view.items.find((r) => r.state === "archived")!;
    const own = view.items.find((r) => r.current)!;
    check("archive: a saved session offers archive, a running one offers it locked, an archived one unarchive, the seat's own neither",
      JSON.stringify(saved.actions) === JSON.stringify([{ action: "session-archive", availability: "enabled" }])
      && running.actions.length === 1 && running.actions[0]!.action === "session-archive" && running.actions[0]!.availability === "locked"
      && JSON.stringify(archived.actions) === JSON.stringify([{ action: "session-unarchive", availability: "enabled" }])
      && !own.actions.some((a) => a.action === "session-archive" || a.action === "session-unarchive"), view.items);
    const cat = await read(lane, "catalog");
    const writable = cat.ok ? (cat.data as { items: { kind: string; writable: boolean }[] }).items.filter((r) => r.writable).map((r) => r.kind) : undefined;
    check("the catalog says mcp, extensions, sessions, tasks and settings are writable", JSON.stringify(writable) === JSON.stringify(["mcp", "extensions", "sessions", "tasks", "settings"]), cat);
    const r = await act(lane, view, "session-archive", saved.id);
    check("archive: thread/archive for that thread only, and Codex's answer reads applied",
      r.ok && r.data.state.status === "applied" && writes(host).length === 1 && writes(host)[0]!.method === "thread/archive" && writes(host)[0]!.params.threadId === SAVED, { r, w: writes(host) });
    const locked = await act(lane, view, "session-archive", running.id);
    check("archive: the locked offer on a running session is refused before Codex is asked", !locked.ok || locked.data.state.status === "refused", locked);
    check("archive: nothing more was sent", writes(host).length === 1, writes(host));
  }
  {
    const { host, lane } = setup();
    const view = await page(lane, "sessions");
    const archived = view.items.find((r) => r.state === "archived")!;
    const saved = byTitle(view, "Saved one"), own = view.items.find((r) => r.current)!;
    const wrongList = await act(lane, view, "session-archive", archived.id);
    const wrongList2 = await act(lane, view, "session-unarchive", saved.id);
    const ownArchive = await act(lane, view, "session-archive", own.id);
    check("archive: an archived row, a saved row's unarchive and the seat's own session are refused, and Codex is not asked",
      [wrongList, wrongList2, ownArchive].every((x) => !x.ok || x.data.state.status === "refused") && writes(host).length === 0, { wrongList, wrongList2, ownArchive });
    const un = await act(lane, view, "session-unarchive", archived.id);
    check("unarchive: thread/unarchive for that thread, applied on Codex's answer",
      un.ok && un.data.state.status === "applied" && writes(host).length === 1 && writes(host)[0]!.method === "thread/unarchive" && writes(host)[0]!.params.threadId === ARCHIVED, { un, w: writes(host) });
  }
  {
    const { host, lane } = setup();
    let view = await page(lane, "sessions");
    host.writeAnswer = "rpc-error";
    const refused = await act(lane, view, "session-archive", byTitle(view, "Saved one").id);
    check("archive: Codex's error answer is refused, and Codex's words stay out of the reply",
      refused.ok && refused.data.state.status === "refused" && !JSON.stringify(refused).includes("private-detail"), refused);
    host.writeAnswer = "lost";
    view = await page(lane, "sessions");
    const lost = await act(lane, view, "session-archive", byTitle(view, "Saved one").id);
    check("archive: a lost answer is unknown", lost.ok && lost.data.state.status === "unknown", lost);
    host.emit("native", "thread/archived", { threadId: RUNNING });
    const k = lost.ok ? lost.data.key : "";
    const still = lane.state({ runtimeId: "rt-codex", key: k }, caller);
    host.emit("native", "thread/archived", { threadId: SAVED });
    const settled = lane.state({ runtimeId: "rt-codex", key: k }, caller);
    check("archive: thread/archived for another thread settles nothing; for that thread it settles applied",
      still.ok && still.data.state.status === "unknown" && settled.ok && settled.data.state.status === "applied", { still, settled });
  }
  {
    const driver = new AppServerDriver({ cwd: CWD, codexHome: "/nonexistent", configOverrides: [] });
    const other = await driver.nativeWrite("thread/delete", { threadId: THREAD }).then(() => "sent", (e: Error) => e.message);
    check("the driver sends no write outside its list", other === "thread/delete is not a native action", other);
  }
}

finish();
