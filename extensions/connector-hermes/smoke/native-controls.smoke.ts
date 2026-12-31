/**
 * The Hermes seat's native controls (src/native.ts) through connector-core's own native lane: the
 * adapter's typed answers become closed rows that pass the revision 11 schema, ids are opaque, history
 * pages through the session the latest sessions view names, and the owner's rename, archive and
 * unarchive reach the adapter only on a managed profile, for a row the owner saw, while the gateway
 * is idle, and settle `applied` only when Hermes's own read-back holds the new value.
 *
 * The adapter is a stand-in answering the `native` and `native_act` requests from a small store; the
 * dispatcher and the lane are the shipped ones. plugin/cotal/native.py itself was run against the real
 * Hermes 0.19.0 and 0.18.2; that run is recorded in the pull request.
 */
import { AGENT_CONTRACTS, type NativeActionInput, type NativeControlsOutput } from "@cotal-ai/core";
import { NativeLane, NativeRefused } from "@cotal-ai/connector-core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { GatewayRefused, type BridgeServer } from "../src/bridge.js";
import { hermesNative, writeMcp } from "../src/native.js";

if (process.platform === "win32") skipSuite("the Hermes connector is Unix-only");
const { check, finish } = createSuite();

type Session = { key: string; title: string | null; archived: boolean; current: boolean; updatedAt: number };
const store = {
  sessions: [
    { key: "20261201_090000_aaaaaa", title: "Release prep", archived: false, current: true, updatedAt: 1_764_579_600 },
    { key: "20261130_080000_bbbbbb", title: null, archived: false, current: false, updatedAt: 1_764_489_600 },
  ] as Session[],
  history: Array.from({ length: 5 }, (_, i) => ({ key: String(i + 1), role: i % 2 ? "assistant" : "user", text: i === 3 ? "x".repeat(5000) : `line ${i}\nnext\u0007`, at: 1_764_579_600 + i })),
  idle: true,
  nativeTasks: false,
  nativeCheckpoints: false,
  nativeMcpWrites: false,
  mcpEnabled: true,
  compression: undefined as boolean | string | undefined,
  checkpointRead: { session: null, rows: [] } as { session: string | null; rows: Record<string, unknown>[] },
  checkpointAsks: 0,
  taskRead: { session: null, rows: [] } as { session: string | null; rows: Record<string, unknown>[] },
  acts: [] as Record<string, unknown>[],
  /** What the next native_act answers instead of the store's read-back. */
  lie: undefined as Record<string, unknown> | undefined,
};
const bridge = {
  idle: () => store.idle,
  get nativeTasks() { return store.nativeTasks; },
  get nativeCheckpoints() { return store.nativeCheckpoints; },
  get nativeMcpWrites() { return store.nativeMcpWrites; },
  watchCheckpoints() {},
  async ask(request: string, args: Record<string, unknown> = {}) {
    if (request === "native_act") {
      store.acts.push(args);
      if (args.action === "mcp-disable" && args.key === "files") {
        store.mcpEnabled = false;
        return { enabled: false };
      }
      const s = store.sessions.find((x) => x.key === args.key);
      if (!s) throw new GatewayRefused("not-found", "the seat's Hermes profile holds no such session");
      if (args.action === "rename") {
        if (args.title === "Taken") throw new GatewayRefused("failed-precondition", "another session of this profile already has this title");
        s.title = args.title as string;
        return store.lie ?? { title: s.title };
      }
      s.archived = args.archived === true;
      return store.lie ?? { archived: s.archived };
    }
    switch (args.kind) {
      case "mcp": return { client: true, rows: [
        { key: "files", transport: "stdio", status: store.mcpEnabled ? "connected" : "disabled", disabled: !store.mcpEnabled, tools: 3 },
        { key: "remote", transport: "http", status: "failed", disabled: false, tools: null },
        { key: "off", transport: "stdio", status: "disabled", disabled: true, tools: null },
        { key: "later", transport: "weird", status: "configured", disabled: false, tools: null },
      ] };
      case "extensions": return { rows: [
        { key: "plugin:cotal", category: "plugin", name: "cotal", description: "Cotal mesh", version: "0.1.0", enabled: true, source: "user" },
        { key: "plugin:irc", category: "plugin", name: "irc", description: null, version: "", enabled: false, source: "bundled" },
        { key: "plugin:unready", category: "plugin", name: "unready", description: "Plugin description", enabled: false, loadFailed: true,
          error: "/var/tmp/private diagnostic", source: "user" },
        { key: "skill:/notes", category: "skill", name: "notes", description: "Write notes" },
        { key: "skill:/disabled-on-cotal", category: "skill", name: "disabled-on-cotal", enabled: false },
      ] };
      case "sessions": return { rows: store.sessions.map((s) => ({ ...s })) };
      case "history": {
        const offset = args.offset as number;
        return { total: store.history.length, version: `${store.history.length}:9`, rows: store.history.slice(offset, offset + (args.limit as number)) };
      }
      case "settings": return { rows: [
        { setting: "approval-mode", value: "manual" },
        ...(store.compression === undefined ? [] : [{ setting: "auto-compression", value: store.compression }]),
      ] };
      case "tasks": return store.taskRead;
      case "checkpoints": store.checkpointAsks++; return store.checkpointRead;
    }
    throw new Error(`unexpected ${request} ${JSON.stringify(args)}`);
  },
} as unknown as BridgeServer;

const RID = "hermes-native-smoke";
const budget = () => ({ deadlineMs: 25_000, receivedAt: performance.now() });
let envelopes = 0;
const caller = () => ({ self: false, caller: "owner.web", envelopeId: `e${++envelopes}`, runtimeId: RID });
const keyOf = () => `k${String(++envelopes).padStart(20, "0")}`;

function laneFor(managedProfile: boolean) {
  const lane = new NativeLane({ warn: (m) => console.error(`  lane: ${m}`) });
  lane.bindRuntime({ id: RID, startedAt: 1 });
  lane.attach(hermesNative(() => bridge, { managedProfile }), true);
  return lane;
}
async function read(lane: NativeLane, kind: string, extra: Record<string, unknown> = {}) {
  const a = await lane.read({ runtimeId: RID, kind, ...extra } as never, budget(), caller());
  if (!a.ok) throw new Error(`${kind}: ${a.code} ${a.message}`);
  if (!AGENT_CONTRACTS["native-controls"].output.validate(a.data)) throw new Error(`${kind}: the reply breaks the schema`);
  return a.data as NativeControlsOutput & { items: Record<string, unknown>[]; nextCursor?: string };
}
const act = (lane: NativeLane, input: Omit<NativeActionInput, "runtimeId" | "key">) => lane.act({ runtimeId: RID, key: keyOf(), ...input } as NativeActionInput, budget(), caller());

const managed = laneFor(true);
const catalog = await read(managed, "catalog");
check("the catalog lists the five kinds Hermes holds, sessions writable only", JSON.stringify(catalog.items) === JSON.stringify([
  { kind: "mcp", writable: false }, { kind: "extensions", writable: false }, { kind: "sessions", writable: true }, { kind: "history", writable: false }, { kind: "settings", writable: false },
]), catalog.items);
const unserved = await managed.read({ runtimeId: RID, kind: "accounts" } as never, budget(), caller());
check("a kind Hermes holds no state for is unimplemented, not an empty list", !unserved.ok && unserved.code === "unimplemented", unserved);

const mcp = await read(managed, "mcp");
const byTitle = Object.fromEntries(mcp.items.map((r) => [r.title, r]));
check("MCP rows carry Hermes's registry state, and tools only for a connected server",
  byTitle.files?.connection === "connected" && byTitle.files?.tools === 3 && byTitle.remote?.connection === "failed" && !("tools" in byTitle.remote!)
  && byTitle.off?.connection === "disabled" && byTitle.off?.enabled === false && byTitle.later?.connection === "unknown" && byTitle.later?.transport === "other", mcp.items);
check("no MCP row offers an action, and none carries a command, URL or native name in its id",
  mcp.items.every((r) => (r.actions as unknown[]).length === 0 && /^[A-Za-z0-9_-]{43}$/.test(r.id as string) && r.origin === "configured"), mcp.items.map((r) => r.id));

const writableMcp = laneFor(true);
store.nativeMcpWrites = true;
const writableView = await read(writableMcp, "mcp");
const files = writableView.items.find((row) => row.title === "files")!;
const mcpInput = { action: "mcp-disable", revision: writableView.revision, resourceId: files.id as string, args: {} } as const;
const catalogRefusal = await writeMcp(bridge, { ...mcpInput, kind: "mcp", key: keyOf() }, () => {
  throw new Error("a catalog row must be refused before resolving native coordinates");
}, {
  id: mcpInput.resourceId, title: "Catalog entry", scope: "managed", origin: "catalog", transport: "stdio", connection: "unknown", actions: [],
}).then(() => undefined, (error: unknown) => error);
check("an MCP catalog row is refused before writing to Hermes", catalogRefusal instanceof NativeRefused &&
  catalogRefusal.code === "failed-precondition" && catalogRefusal.message.includes("configured Hermes MCP server") && store.acts.length === 0, catalogRefusal);
store.mcpEnabled = false;
const staleMcp = await act(writableMcp, mcpInput);
check("an unseen MCP change refuses the old action before the adapter writes", staleMcp.ok && staleMcp.data.state.status === "refused" && store.acts.length === 0, staleMcp);
store.mcpEnabled = true;
const appliedMcp = await act(writableMcp, mcpInput);
const mcpAfter = await read(writableMcp, "mcp");
check("a qualified managed seat disables the exact configured server and reads the new state", appliedMcp.ok && appliedMcp.data.state.status === "applied" && mcpAfter.items.find((row) => row.id === files.id)?.enabled === false, appliedMcp);
store.mcpEnabled = true;
store.nativeMcpWrites = false;
store.acts.length = 0;

const ext = await read(managed, "extensions");
const plugins = ext.items.filter((r) => r.category === "plugin");
check("plugins and skills are told apart, a bundled plugin is builtin, an empty version is absent",
  plugins.length === 3 && ext.items.filter((r) => r.category === "skill").length === 2
  && plugins.find((r) => r.title === "irc")?.origin === "builtin" && !("version" in plugins.find((r) => r.title === "irc")!)
  && plugins.find((r) => r.title === "cotal")?.version === "0.1.0" && !("enabled" in ext.items.find((r) => r.title === "notes")!), ext.items);
const offSkill = ext.items.find((r) => r.title === "disabled-on-cotal");
check("a known disabled skill stays read-only and carries the native Off state",
  offSkill?.category === "skill" && offSkill.enabled === false && (offSkill.actions as unknown[]).length === 0, offSkill);
const failedPlugin = plugins.find((r) => r.title === "unready");
check("a plugin load failure is distinct from Off and never exposes native diagnostic details or actions",
  failedPlugin?.description === "Failed to load" && !("enabled" in failedPlugin) && (failedPlugin.actions as unknown[]).length === 0 &&
  plugins.find((r) => r.title === "irc")?.enabled === false && plugins.find((r) => r.title === "cotal")?.enabled === true &&
  !JSON.stringify(ext).includes("private diagnostic") && !JSON.stringify(ext).includes("loadFailed"), ext.items);

const settings = await read(managed, "settings");
check("the approval mode is read back and not editable", settings.items.length === 1 && settings.items[0]!.value === "manual"
  && settings.items[0]!.editable === false && (settings.items[0]!.actions as unknown[]).length === 0, settings.items);
store.compression = true;
const enabled = await read(managed, "settings");
store.compression = false;
const disabled = await read(managed, "settings");
check("automatic compression preserves false, is scoped to the session, and offers no writes",
  enabled.items[1]?.value === true && disabled.items[1]?.value === false && enabled.items[1]?.id === disabled.items[1]?.id &&
  disabled.items[1]?.scope === "session" && disabled.items[1]?.editable === false &&
  (disabled.items[1]?.actions as unknown[])?.length === 0 && enabled.revision !== disabled.revision, disabled.items);
store.compression = "false";
const malformed = await managed.read({ runtimeId: RID, kind: "settings" }, budget(), caller());
check("non-boolean automatic compression is refused, not coerced", !malformed.ok && malformed.code === "unavailable", malformed);
store.compression = undefined;

let sessions = await read(managed, "sessions");
const [current, older] = sessions.items;
check("sessions are listed newest first with opaque ids, no native id anywhere in the reply",
  sessions.items.length === 2 && current?.current === true && current.state === "active" && older?.state === "saved" && older.title === "Hermes session"
  && !JSON.stringify(sessions).includes("20261201_"), sessions.items);
check("a managed seat offers rename and archive, and locks archive on the session the operator chat runs",
  JSON.stringify(current?.actions) === JSON.stringify([{ action: "session-rename", availability: "enabled" }, { action: "session-archive", availability: "locked", reason: "the operator chat runs this session now" }])
  && JSON.stringify(older?.actions) === JSON.stringify([{ action: "session-rename", availability: "enabled" }, { action: "session-archive", availability: "enabled" }]), sessions.items);

const page1 = await read(managed, "history", { resourceId: current!.id, limit: 2 });
const page2 = await read(managed, "history", { resourceId: current!.id, cursor: page1.nextCursor });
const page3 = page2.nextCursor ? await read(managed, "history", { resourceId: current!.id, cursor: page2.nextCursor }) : undefined;
const rows = [...page1.items, ...page2.items, ...(page3?.items ?? [])];
check("history pages in order under one revision to its end", rows.length === 5 && page1.revision === page2.revision && !(page3 ?? page2).nextCursor
  && rows.map((r) => r.role).join() === "user,assistant,user,assistant,user", rows.map((r) => r.role));
check("history text keeps newlines, drops control characters, and a long text is cut and marked",
  rows[0]!.text === "line 0\nnext " && (rows[3]!.text as string).length === 4096 && rows[3]!.cut === true, rows.slice(0, 1));
const foreign = await managed.read({ runtimeId: RID, kind: "history", resourceId: "A".repeat(43) } as never, budget(), caller());
check("history of a session the latest view does not name is not-found", !foreign.ok && foreign.code === "not-found", foreign);

// Writes.
const rename = (title: string, row = older!) => act(managed, { action: "session-rename", revision: sessions.revision, resourceId: row.id as string, args: { title } });
for (const bad of ["/yolo", "https://example.test", " edge", "x".repeat(101)]) {
  const r = await rename(bad);
  check(`a title like ${JSON.stringify(bad.slice(0, 12))} is refused bad-request before Hermes is asked`, r.ok && r.data.state.status === "refused" && r.data.state.code === "bad-request" && store.acts.length === 0, r);
}
store.idle = false;
const busy = await rename("While busy");
store.idle = true;
check("a write while the gateway runs a turn is refused failed-precondition, nothing written", busy.ok && busy.data.state.status === "refused" && busy.data.state.code === "failed-precondition" && store.acts.length === 0, busy);
const taken = await rename("Taken");
check("Hermes's own refusal reaches the owner with its code", taken.ok && taken.data.state.status === "refused" && taken.data.state.code === "failed-precondition", taken);
sessions = await read(managed, "sessions");
const renamed = await act(managed, { action: "session-rename", revision: sessions.revision, resourceId: sessions.items[1]!.id as string, args: { title: "Spike notes" } });
check("a rename Hermes reads back settles applied", renamed.ok && renamed.data.state.status === "applied" && store.sessions[1]!.title === "Spike notes", renamed);
const stale = await act(managed, { action: "session-rename", revision: sessions.revision, resourceId: sessions.items[1]!.id as string, args: { title: "Again" } });
check("the applied write made the old revision stale", !stale.ok && stale.code === "failed-precondition", stale);
sessions = await read(managed, "sessions");
check("the new title is read back", sessions.items[1]!.title === "Spike notes", sessions.items[1]);

store.sessions[1]!.title = "Changed elsewhere";
const unseen = await act(managed, { action: "session-archive", revision: sessions.revision, resourceId: sessions.items[1]!.id as string, args: {} });
check("a change no read noticed refuses the write as stale, nothing written", unseen.ok && unseen.data.state.status === "refused" && store.sessions[1]!.archived === false, unseen);
sessions = await read(managed, "sessions");
const lockedArchive = await act(managed, { action: "session-archive", revision: sessions.revision, resourceId: sessions.items[0]!.id as string, args: {} });
check("archive of the session the operator chat runs is locked", !lockedArchive.ok && lockedArchive.code === "failed-precondition", lockedArchive);
const archived = await act(managed, { action: "session-archive", revision: sessions.revision, resourceId: sessions.items[1]!.id as string, args: {} });
sessions = await read(managed, "sessions");
check("archive settles applied and the row reads archived, offering unarchive", archived.ok && archived.data.state.status === "applied" && sessions.items[1]!.state === "archived"
  && JSON.stringify((sessions.items[1]!.actions as { action: string }[]).map((a) => a.action)) === JSON.stringify(["session-rename", "session-unarchive"]), sessions.items[1]);
store.lie = { archived: true };
const unconfirmed = await act(managed, { action: "session-unarchive", revision: sessions.revision, resourceId: sessions.items[1]!.id as string, args: {} });
store.lie = undefined;
check("a write Hermes does not read back is unknown, never applied", unconfirmed.ok && unconfirmed.data.state.status === "unknown", unconfirmed);
const blocked = await act(managed, { action: "session-rename", revision: sessions.revision, resourceId: sessions.items[0]!.id as string, args: { title: "Next" } });
check("an unknown write keeps the slot: no second write races it", !blocked.ok && blocked.code === "unavailable", blocked);

// The adopted profile: the operator's own, read-only.
const adopted = laneFor(false);
const adoptedCatalog = await read(adopted, "catalog");
const adoptedSessions = await read(adopted, "sessions");
check("an adopted profile serves the same reads, none writable", adoptedCatalog.items.every((i) => i.writable === false) && adoptedCatalog.items.length === 5, adoptedCatalog.items);
check("an adopted profile's sessions offer no action and read scope profile", adoptedSessions.items.every((r) => (r.actions as unknown[]).length === 0 && r.scope === "profile"), adoptedSessions.items);
const acts = store.acts.length;
const refusedAdopted = await act(adopted, { action: "session-rename", revision: adoptedSessions.revision, resourceId: adoptedSessions.items[0]!.id as string, args: { title: "Mine" } });
check("an adopted profile refuses every write unimplemented, and Hermes is never asked", !refusedAdopted.ok && refusedAdopted.code === "unimplemented" && store.acts.length === acts, refusedAdopted);
check("ids differ between two seats: a row id is never a stable native name", adoptedSessions.items[0]!.id !== sessions.items[0]!.id);

const missingTasks = await managed.read({ runtimeId: RID, kind: "tasks" }, budget(), caller());
check("a legacy adapter does not serve tasks", !missingTasks.ok && missingTasks.code === "unimplemented", missingTasks);
store.nativeTasks = true;
const managedTasks = await read(managed, "catalog");
const adoptedTasks = await read(adopted, "catalog");
check("only the managed adapter may advertise read-only tasks", managedTasks.items.some((r) => r.kind === "tasks" && !r.writable) && !adoptedTasks.items.some((r) => r.kind === "tasks"));
const emptyTasks = await read(managed, "tasks");
check("no session has an explicit empty Tasks view", emptyTasks.items.length === 0 && !emptyTasks.nextCursor);
store.taskRead = { session: "native-session", rows: [
  { key: "native-running", state: "running", goal: "private objective" },
  { key: "native-completed", state: "completed", summary: "private result" },
] };
const task1 = await read(managed, "tasks", { limit: 1 });
const task2 = await read(managed, "tasks", { cursor: task1.nextCursor });
const tasks = [...task1.items, ...task2.items];
check("Tasks pages only closed rows without private details or native ids", task1.revision === task2.revision && !task2.nextCursor &&
  tasks.map((r) => r.state).sort().join() === "completed,running" &&
  tasks.every((r) => r.scope === "session" && r.taskType === "background" && (r.actions as unknown[]).length === 0) &&
  !/native-session|native-running|native-completed|private/.test(JSON.stringify(tasks)), tasks);
store.taskRead.session = "other-native-session";
const retiredTask = await managed.read({ runtimeId: RID, kind: "tasks", cursor: task1.nextCursor }, budget(), caller());
check("a cursor is refused after the native session changes", !retiredTask.ok && retiredTask.code === "failed-precondition", retiredTask);
store.taskRead.rows[1] = store.taskRead.rows[0]!;
const duplicateTask = await managed.read({ runtimeId: RID, kind: "tasks" }, budget(), caller());
check("duplicate native task keys refuse the snapshot", !duplicateTask.ok && duplicateTask.code === "unavailable", duplicateTask);

const readPoints = (cursor?: string) => managed.read({ runtimeId: RID, kind: "checkpoints", ...(cursor ? { cursor } : {}) }, budget(), caller());
const missingPoints = await readPoints();
check("a legacy Tasks adapter cannot advertise Checkpoints", !missingPoints.ok && missingPoints.code === "unimplemented" && store.checkpointAsks === 0);
store.nativeCheckpoints = true;
const managedPoints = await read(managed, "catalog");
const adoptedPoints = await read(adopted, "catalog");
check("Checkpoints are advertised read-only on a qualified managed adapter only", managedPoints.items.some((r) => r.kind === "checkpoints" && !r.writable) && !adoptedPoints.items.some((r) => r.kind === "checkpoints"));
const emptyPoints = await read(managed, "checkpoints");
check("no session has an explicit empty Checkpoints view", emptyPoints.items.length === 0 && !emptyPoints.nextCursor);
store.checkpointRead = { session: store.sessions[0]!.key, rows: [{ key: "10", text: "private response" }, { key: "9" }] };
const point1 = await read(managed, "checkpoints", { limit: 1 });
const point2 = await read(managed, "checkpoints", { cursor: point1.nextCursor });
const points = [...point1.items, ...point2.items];
check("the pages contain only opaque read-only points for the current session", point1.revision === point2.revision && !point2.nextCursor &&
  points.length === 2 && points.every((r) => r.sessionId === current?.id && r.checkpointType === "conversation" &&
    r.scope === "session" && (r.actions as unknown[]).length === 0 && r.filesAffected === undefined) && !/private response|20261201_/.test(JSON.stringify(points)));
store.checkpointRead.rows.shift();
const retiredPoint = await readPoints(point1.nextCursor);
check("removing an active point retires the preceding cursor", !retiredPoint.ok && retiredPoint.code === "failed-precondition");
store.idle = false;
const requests = store.checkpointAsks;
const busyPoints = await readPoints();
check("a busy adapter receives no checkpoint request", !busyPoints.ok && busyPoints.code === "unavailable" && store.checkpointAsks === requests);
store.idle = true;
store.checkpointRead.rows.push({ key: "9" });
const duplicatePoint = await readPoints();
check("duplicate native points are unavailable", !duplicatePoint.ok && duplicatePoint.code === "unavailable");

{
  // P31 through Hermes's own reader: two overlapping first sessions reads, the newer returning the held
  // inventory and finishing first, the older seeing another inventory and finishing last. The lane
  // refuses the older, Hermes's lookup keeps the newer view, and a history read for a session of that
  // view is answered. Control: the newer read is admitted and its history read reaches the bridge.
  const keyA = "20261201_090000_cccccc", keyB = "20261130_080000_dddddd", keyC = "20261129_070000_eeeeee";
  const row = (key: string, current = false) => ({ key, title: null, archived: false, current, updatedAt: 1_764_579_600 });
  let inventory = [row(keyA, true), row(keyB)];
  const gates: (() => void)[] = [];
  let gated = false;
  const historyAsked: string[] = [];
  const raced = {
    async ask(request: string, args: Record<string, unknown> = {}) {
      if (request !== "native") throw new Error(`unexpected ${request}`);
      if (args.kind === "sessions") {
        const rows = inventory.map((x) => ({ ...x }));
        if (gated) await new Promise<void>((res) => gates.push(res));
        return { rows };
      }
      if (args.kind === "history") {
        historyAsked.push(args.key as string);
        return { total: 1, version: "1:1", rows: [{ key: "1", role: "user", text: "canary line", at: 1_764_579_600 }] };
      }
      throw new Error(`unexpected ${JSON.stringify(args)}`);
    },
  } as unknown as BridgeServer;
  const lane = new NativeLane({ warn: () => {} });
  lane.bindRuntime({ id: RID, startedAt: 1 });
  lane.attach(hermesNative(() => raced, { managedProfile: true }), true);
  const held = await read(lane, "sessions");
  gated = true;
  inventory = [row(keyA, true), row(keyC)];
  const olderRead = lane.read({ runtimeId: RID, kind: "sessions" } as never, budget(), caller());
  await new Promise((r) => setImmediate(r));
  inventory = [row(keyA, true), row(keyB)];
  const newerRead = lane.read({ runtimeId: RID, kind: "sessions" } as never, budget(), caller());
  await new Promise((r) => setImmediate(r));
  gates[1]!();
  const newer = await newerRead;
  gates[0]!();
  const older = await olderRead;
  gated = false;
  const newerRows = newer.ok ? (newer.data as { revision: string; items: { id: string }[] }) : undefined;
  const target = newerRows?.items[1]?.id;
  const history = target ? await lane.read({ runtimeId: RID, kind: "history", resourceId: target } as never, budget(), caller()) : undefined;
  check("Hermes: of two overlapping sessions reads, the refused older one leaves the lookup on the newer view, and a history read for a session of that view is answered (control: the newer read is admitted at the held revision)",
    gates.length === 2 && newer.ok && newerRows?.revision === held.revision && !older.ok && older.code === "failed-precondition"
    && history?.ok === true && historyAsked.join() === keyB,
    { newer: newer.ok, older: older.ok ? "ok" : older.code, history: history?.ok ? "ok" : history && (history as { code: string }).code, historyAsked });
}

{
  // P33 through Hermes's MCP reader: two overlapping first MCP reads, the newer returning the held
  // inventory and finishing first, the older missing one server and finishing last. The lane refuses
  // the older, so its page never replaces Hermes's MCP lookup, and a disable of the server the older
  // page dropped, sent against the admitted view, is applied. Control: the newer read is admitted at
  // the held revision and offers the disable.
  const server = (key: string, disabled = false) => ({ key, transport: "stdio", status: disabled ? "disabled" : "connected", disabled, tools: 1 });
  let servers = [server("canary-a"), server("canary-b")];
  const gates: (() => void)[] = [];
  let gated = false;
  const acted: string[] = [];
  const raced = {
    idle: () => true,
    nativeMcpWrites: true,
    async ask(request: string, args: Record<string, unknown> = {}) {
      if (request === "native_act") {
        acted.push(`${args.action}:${args.key}`);
        servers = servers.map((x) => (x.key === args.key ? server(x.key, true) : x));
        return { enabled: false };
      }
      if (args.kind !== "mcp") throw new Error(`unexpected ${JSON.stringify(args)}`);
      const rows = servers.map((x) => ({ ...x }));
      if (gated) await new Promise<void>((res) => gates.push(res));
      return { client: true, rows };
    },
  } as unknown as BridgeServer;
  const lane = new NativeLane({ warn: () => {} });
  lane.bindRuntime({ id: RID, startedAt: 1 });
  lane.attach(hermesNative(() => raced, { managedProfile: true }), true);
  const held = await read(lane, "mcp");
  gated = true;
  const both = servers;
  servers = [server("canary-a")];
  const olderRead = lane.read({ runtimeId: RID, kind: "mcp" } as never, budget(), caller());
  await new Promise((r) => setImmediate(r));
  servers = both;
  const newerRead = lane.read({ runtimeId: RID, kind: "mcp" } as never, budget(), caller());
  await new Promise((r) => setImmediate(r));
  gates[1]!();
  const newer = await newerRead;
  gates[0]!();
  const older = await olderRead;
  gated = false;
  const view = newer.ok ? (newer.data as { revision: string; items: { id: string; title: string; actions: { action: string }[] }[] }) : undefined;
  const target = view?.items.find((r) => r.title === "canary-b");
  const offered = target?.actions.some((a) => a.action === "mcp-disable") === true;
  const disabled = view && target ? await act(lane, { action: "mcp-disable", revision: view.revision, resourceId: target.id, args: {} }) : undefined;
  const state = disabled?.ok ? (disabled.data as { state: { status: string } }).state.status : disabled && (disabled as { code: string }).code;
  check("Hermes MCP: a refused older read that dropped a server leaves Hermes's lookup on the admitted view, and a disable of that server is applied (control: the newer read is admitted at the held revision and offers it)",
    gates.length === 2 && newer.ok && view?.revision === held.revision && offered && !older.ok && older.code === "failed-precondition"
    && state === "applied" && acted.join() === "mcp-disable:canary-b",
    { newer: newer.ok, older: older.ok ? "ok" : older.code, offered, state, acted });
}

finish();
