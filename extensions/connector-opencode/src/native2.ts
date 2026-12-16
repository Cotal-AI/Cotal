import type { NativeActionName, NativeKind, NativeRow, NativeRows } from "@cotal-ai/core";
import { NativeRefused, oneLine, type NativeActRequest, type NativeActResult, type NativeDispatcher, type NativeReadQuery, type NativeSettlement } from "@cotal-ai/connector-core";
import type { OpenCodeApi } from "./opencode2-http.js";
import type { OpenCode2Event } from "./opencode2-types.js";
import { openCodeCheckpointRows, openCodeHistoryRows } from "./native-history2.js";
import { array, byTitle, identity, nativeHeaders, object, page, safeName, time } from "./native-rows2.js";
import { nativeShellStop, runningShellId } from "./native-shell-stop2.js";
import { callNativeWrite, mcpOffers, mcpRecords, mcpWrite, openCodeLocation } from "./native-writes2.js";
import { signInMcp } from "./mcp-sign-in2.js";
import { qualifiedOpenCode2Version, unqualifiedOpenCode2 } from "./opencode-line.js";
import type { CredentialCustodyRefusal } from "./credential-eligibility.js";

interface Deps {
  api: OpenCodeApi;
  version?: string;
  signal: AbortSignal;
  profileOwned: boolean;
  credentialCustody?: boolean;
  credentialRefusal?: CredentialCustodyRefusal;
  /** Stable row identity for the same launch across a host plugin reload. */
  header?: Header;
  /** Verified default local directory shared by the root session and its native events. */
  localDirectory?(): string | undefined;
  session(): string | undefined;
  sessionReady(): Promise<string | undefined>;
  running(): boolean;
}

/** Read routes for qualified managed seats. */
const ROUTES = {
  mcp: ["/api/mcp"],
  extensions: ["/api/plugin", "/api/skill"],
  sessions: ["/api/session/{id}"],
  rules: ["/api/session/{id}"],
  settings: ["/api/config"],
  accounts: ["/api/credential"],
} as const satisfies Partial<Record<NativeKind, readonly string[]>>;
type Kind = keyof typeof ROUTES;
type Header = ReturnType<typeof nativeHeaders>;

const GOAL_STATUS = "/api/rpc/opencode.goal/get";
const JOBS = "/api/experimental/job";
const JOB_EVENT = "experimental.job.updated";
const REVERT_EVENT = /^session\.revert\.(?:staged|cleared|committed)$/;
const TASK_JOBS = {
  subagent: { title: "Background subagent", taskType: "agent" },
  shell: { title: "Background command", taskType: "terminal" },
} as const;
type TaskJobKind = keyof typeof TASK_JOBS;
const READ_MS = 8500;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const PRIVATE_STORE_REQUIRED = "needs a private credential store, which this placement does not provide";
const CREDENTIAL_LOCK_REASONS: Record<CredentialCustodyRefusal, string> = {
  owner: PRIVATE_STORE_REQUIRED,
  openCode: "needs OpenCode 2.4.3",
  platform: "isn't available on this platform",
  node: "needs Node 22.13 or later",
  provider: "isn't available for this model provider",
};

function taskJobPath(sessionID: string, kind: TaskJobKind): string {
  return `${JOBS}?${new URLSearchParams({ sessionID, kind, descendants: "false" })}`;
}

export function opencodeNative2(deps: Deps): { dispatcher: NativeDispatcher; event(ev: OpenCode2Event): void } {
  const version = qualifiedOpenCode2Version(deps.version);
  const credentialsOwned = deps.profileOwned || (version === "2.4.3" && deps.credentialCustody === true);
  const credentialRefusal = credentialsOwned ? undefined : deps.credentialRefusal;
  const header = deps.header ?? nativeHeaders();
  const readers = nativeReaders(deps, header, credentialsOwned, credentialRefusal && CREDENTIAL_LOCK_REASONS[credentialRefusal]);
  const kinds = new Set<NativeKind>(version ? (Object.keys(ROUTES) as Kind[]).filter((kind) => kind !== "accounts" || credentialsOwned) : []);
  if (version) {
    kinds.add("history");
    kinds.add("checkpoints");
  }
  if (version === "2.4.3") kinds.add("tasks");
  const stop = version === "2.4.3" ? nativeShellStop(deps, async (get, sessionID, resourceId) => {
    const jobs = await get(taskJobPath(sessionID, "shell"));
    const matches = jobRecords(header, sessionID, "shell", jobs).filter(job => job.row.id === resourceId);
    return matches.length === 1 ? matches[0]?.shellId : undefined;
  }) : undefined;
  let generation = 0;
  let changed: (() => void) | undefined;
  const invalidate = () => { generation++; changed?.(); };
  const writes = new Set<NativeActionName>(stop?.actions);
  if (version) {
    writes.add("session-rename");
    if (credentialsOwned || credentialRefusal) writes.add("mcp-sign-in");
    for (const action of Object.keys(mcpWrite) as (keyof typeof mcpWrite)[]) writes.add(action);
  }
  return {
    dispatcher: {
      kinds,
      ...(version && { actions: writes, async act(request: NativeActRequest, settle: (result: NativeSettlement) => void): Promise<NativeActResult> {
        if (request.action === "task-stop" && stop) return stop.act(request, settle);
        if (!writes.has(request.action)) throw new NativeRefused("OpenCode does not serve this action.", "unimplemented");
        if (request.action === "mcp-sign-in" && !credentialsOwned) throw new NativeRefused("OpenCode MCP sign-in is locked.");
        try {
          const result = await actOnRoot(deps, header, request, credentialsOwned, (outcome) => { invalidate(); settle(outcome); });
          if (result) return result;
        } catch (error) {
          if (error instanceof NativeRefused) throw error;
          invalidate();
          throw error;
        }
        invalidate();
        // The native lane can settle this key even when the acknowledgement arrives late.
        settle({ status: "applied" });
        return { status: "applied" };
      } }),
      unsupported: () => version ? undefined : unqualifiedOpenCode2(deps.version),
      watchNative: (watch) => { changed = watch; },
      async read(query) {
        if (!kinds.has(query.kind)) throw new Error("OpenCode does not serve this native view");
        const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(READ_MS)]);
        const readNative = async (path: string, init: RequestInit = { method: "GET" }): Promise<unknown> => {
          try { return await deps.api(path, { ...init, redirect: "error", signal }, READ_MS, MAX_JSON_BYTES); }
          catch { throw new Error("OpenCode could not read this native view"); }
        };
        if (query.kind === "history" || query.kind === "checkpoints") return historyPage(deps, header, readNative, query, () => generation);
        if (query.kind === "tasks") {
          const sessionID = identity((await ownedSession(deps, readNative, ROUTES.sessions[0])).id);
          // Only the launch-owned root, never its descendants or jobs from the whole server.
          const [goal, subagents, shells] = await Promise.all([
            readNative(GOAL_STATUS, { method: "POST", body: JSON.stringify({ input: { sessionID } }) }),
            readNative(taskJobPath(sessionID, "subagent")), readNative(taskJobPath(sessionID, "shell")),
          ]);
          if (deps.session() !== sessionID) throw new Error("the OpenCode session changed during the task read");
          const writable = stop !== undefined && deps.localDirectory?.() !== undefined;
          const commands = jobRecords(header, sessionID, "shell", shells).map(({ row, shellId }): NativeRows["tasks"] =>
            writable && shellId ? { ...row, actions: [{ action: "task-stop", availability: "enabled" }] } : row);
          return page([...goalRows(header, sessionID, goal),
            ...jobRecords(header, sessionID, "subagent", subagents).map(job => job.row), ...commands], query);
        }
        return page(await readers[query.kind as Kind](readNative), query);
      },
    },
    event(ev) {
      stop?.event(ev);
      const session = deps.session();
      const sessionChanged = session && ev.durable?.aggregateID === session &&
        (ev.type === "session.updated" || ev.type.startsWith("session.execution.") ||
          (version !== undefined && ev.data?.sessionID === session &&
            (ev.type === "session.renamed" || ev.type === "session.permissions" || REVERT_EVENT.test(ev.type) ||
              (version === "2.4.3" && (ev.type === "session.archived" || ev.type === "session.unarchived")))));
      const directory = deps.localDirectory?.();
      const local = version !== undefined && directory !== undefined &&
        ev.location?.directory === directory && ev.location.workspaceID === undefined;
      const viewChanged = local && (ev.type === "skill.updated" || ev.type === "mcp.status.changed" ||
        (version === "2.4.3" && (ev.type === "config.updated" ||
          (ev.type === "rpc.opencode.goal.changed" && session !== undefined && ev.data?.sessionID === session))));
      const jobChanged = version === "2.4.3" && session !== undefined && (ev.location === undefined || local) &&
        ev.type === JOB_EVENT && isTaskJob(ev.data?.info, session);
      const credentialChanged = deps.credentialCustody === true && (ev.type === "credential.updated" || ev.type === "credential.switched");
      if (sessionChanged || viewChanged || jobChanged || credentialChanged) invalidate();
    },
  };
}

type Get = (path: string) => Promise<unknown>;

function nativeReaders(deps: Deps, header: Header, credentialsOwned: boolean, credentialRefusal: string | undefined): Record<Kind, (get: Get) => Promise<NativeRow[]>> {
  return {
    mcp: async (get) => {
      const directory = deps.localDirectory?.();
      const value = await get(directory ? openCodeLocation(ROUTES.mcp[0], directory) : ROUTES.mcp[0]);
      const location = object(value).location;
      const local = location && typeof location === "object" && !Array.isArray(location) ? object(location) : undefined;
      const writable = directory !== undefined && local?.directory === directory && local.workspaceID === undefined &&
        directory === deps.localDirectory?.() && deps.session() !== undefined;
      return mcpRows(header, value, writable, credentialsOwned, credentialRefusal);
    },
    extensions: async (get) => {
      const [plugins, skills] = await Promise.all(ROUTES.extensions.map(get));
      return extensions(header, plugins, skills);
    },
    sessions: async (get) => sessionRows(header, deps, get),
    rules: async (get) => rules(header, await ownedSession(deps, get, ROUTES.rules[0])),
    settings: async (get) => settings(header, await get(ROUTES.settings[0])),
    accounts: async (get) => accounts(header, await get(ROUTES.accounts[0])),
  };
}

function goalRows(header: Header, sessionId: string, value: unknown): NativeRows["tasks"][] {
  const output = object(value).output;
  if (output === null) return [];
  const goal = object(output);
  const state = goal.status === "active" ? "running" : goal.status === "paused" ? "stopped" : goal.status === "complete" ? "completed" : undefined;
  if (!state) throw new Error("OpenCode did not report a valid goal state");
  return [{ ...header("tasks", JSON.stringify([sessionId, identity(goal.id)]), "Goal", "session"), taskType: "goal", state }];
}

function isTaskJob(value: unknown, sessionID: string): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const job = value as Record<string, unknown>;
  return (job.kind === "subagent" || job.kind === "shell") && job.sessionID === sessionID;
}

const JOB_STATES = new Map<unknown, NativeRows["tasks"]["state"]>([
  // The job can be marked cancelled before the worker drains.
  ["running", "running"], ["completed", "completed"], ["error", "failed"], ["cancelled", "unknown"],
]);

function jobRecords(header: Header, sessionID: string, kind: TaskJobKind, value: unknown) {
  const { title, taskType } = TASK_JOBS[kind];
  return array(object(value).data).map(job => {
    if (!isTaskJob(job, sessionID) || job.kind !== kind) throw new Error("OpenCode returned a job outside the requested session and kind");
    const state = JOB_STATES.get(job.status);
    const startedAt = time(object(job.time).started);
    if (!state || !startedAt) throw new Error("OpenCode did not report a valid job state and start time");
    // OpenCode can reuse a job ID for another run. Native start time splits generations.
    const key = JSON.stringify([kind, sessionID, identity(job.id), startedAt]);
    const row: NativeRows["tasks"] = { ...header("tasks", key, title, "session"), taskType, state, startedAt };
    return { row, shellId: runningShellId(job) };
  }).sort((a, b) => byTitle(a.row, b.row));
}

const PLAIN_LABEL = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]{0,119}$/u;

function mcpRowKey(name: string, integration: string | undefined) {
  return integration ? JSON.stringify([name, integration]) : name;
}

function mcpRows(header: Header, value: unknown, writable: boolean, credentialsOwned: boolean, credentialRefusal: string | undefined): NativeRows["mcp"][] {
  return mcpRecords(value).map(({ name, status, title, integration }): NativeRows["mcp"] => {
    const row = header("mcp", mcpRowKey(name, integration), safeName(name) ?? "MCP server", "profile");
    const connection = mcpState(status);
    const description = connection === "connected" && typeof title === "string" && title !== row.title && PLAIN_LABEL.test(title) ? title : undefined;
    const offers = writable ? mcpOffers(status, integration !== undefined && (credentialsOwned || credentialRefusal !== undefined)) : [];
    const actions = credentialRefusal ? offers.map((offer) => offer.action === "mcp-sign-in"
      ? { action: offer.action, availability: "locked" as const, reason: credentialRefusal } : offer) : offers;
    return { ...row, actions, origin: "configured", transport: "other", connection, ...(description && { description }) };
  }).sort(byTitle);
}

function mcpState(value: unknown): NativeRows["mcp"]["connection"] {
  switch (value) {
    case "connected": case "disabled": case "failed": case "disconnected": return value;
    case "pending": case "connecting": return "connecting";
    case "needs_auth": case "needs-auth": return "needs-auth";
    default: return "unknown";
  }
}

const SKILL_ADDRESS_SYNTAX = /[/\\@]|\b[A-Za-z][A-Za-z0-9+.-]*:\S/u;

function extensions(header: Header, plugins: unknown, skills: unknown): NativeRows["extensions"][] {
  const skillRows = array(object(skills).data).map((value): NativeRows["extensions"] => {
    const { id, name, path, description } = object(value);
    const key = identity(id);
    const title = typeof name === "string" && PLAIN_LABEL.test(name) ? name : safeName(key) ?? "Skill";
    const summary = typeof description === "string" && !SKILL_ADDRESS_SYNTAX.test(description)
      ? oneLine(description.replace(/\p{C}+/gu, " "), 240) : "";
    // Identify bundled skills by their native registration coordinates.
    const builtin = (key === "opencode" || key === "report" || key === "browser") && path === `skill://${key}/SKILL.md`;
    return { ...header("extensions", `skill:${key}`, title, builtin ? "managed" : "project"), category: "skill",
      ...(builtin && { origin: "builtin" }), ...(summary && { description: summary }) };
  });
  const runtime = array(object(plugins).data).map((value): NativeRows["extensions"] => {
    const { id, state, source } = object(value);
    const origin = object(source);
    const key = identity(id ?? origin.target ?? origin.path ?? origin.type);
    const status = object(state).status;
    if (status !== "active" && status !== "failed") throw new Error("OpenCode returned an invalid plugin state");
    const version = typeof origin.version === "string" && origin.version.length <= 80 && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(origin.version) ? origin.version : undefined;
    const scope = origin.type === "builtin" ? "managed" : origin.type === "local" ? "project" : "profile";
    return {
      ...header("extensions", `plugin:${key}`, safeName(id) ?? "Plugin", scope), category: "plugin",
      origin: origin.type === "builtin" ? "builtin" : "installed",
      ...(status === "active" ? { enabled: true } : { description: "Failed to load" }), ...(version && { version }),
    };
  });
  return [...runtime, ...skillRows].sort(byTitle);
}

async function sessionRows(header: Header, deps: Deps, get: Get): Promise<NativeRows["sessions"][]> {
  const row = await ownedSession(deps, get, ROUTES.sessions[0]);
  const clock = object(row.time);
  const updatedAt = time(clock.updated);
  const title = typeof row.title === "string" ? oneLine(row.title.replace(/\p{C}+/gu, " "), 120) : "";
  return [{
    ...sessionHeader(header, identity(row.id), title || undefined), current: true,
    actions: [{ action: "session-rename", availability: "enabled" }],
    state: time(clock.archived) !== undefined ? "archived" : deps.running() ? "active" : "saved",
    ...(updatedAt !== undefined && { updatedAt }),
  }];
}

function sessionHeader(header: Header, id: string, title = "Current session") {
  return header("sessions", id, title, "session");
}

async function historyPage(deps: Deps, header: Header, get: Get, query: NativeReadQuery, generation: () => number) {
  const observed = generation();
  if (deps.running()) throw new Error("OpenCode cannot snapshot a running session's history");
  const before = await ownedSession(deps, get, ROUTES.sessions[0]);
  const id = identity(before.id);
  const sessionRowId = sessionHeader(header, id).id;
  const checkpoints = query.kind === "checkpoints";
  if (!checkpoints && query.resourceId !== sessionRowId) throw new Error("OpenCode only reads the seat's listed session");
  if (checkpoints && before.revert != null) throw new Error("OpenCode has a staged revert");
  const updatedAt = time(object(before.time).updated);
  if (updatedAt === undefined) throw new Error("OpenCode has not confirmed the session history revision");
  const rows = checkpoints ? await openCodeCheckpointRows(get, id, sessionRowId, header) : await openCodeHistoryRows(get, id, header);
  const after = await ownedSession(deps, get, ROUTES.sessions[0]);
  if (after.id !== id || deps.running() || generation() !== observed || time(object(after.time).updated) !== updatedAt || (checkpoints && after.revert != null)) {
    throw new Error("OpenCode history changed during the read");
  }
  return page(rows, query);
}

async function ownedSession(deps: Deps, get: Get, route: string) {
  const id = deps.session() ?? await deps.sessionReady();
  const directory = deps.localDirectory?.();
  if (!id || !/^ses[a-zA-Z0-9_-]+$/.test(id) || !directory) throw new Error("OpenCode has not confirmed the seat's session and launch directory");
  const row = object(object(await get(route.replace("{id}", encodeURIComponent(id)))).data);
  const location = object(row.location);
  if (row.id !== id || deps.session() !== id || location.directory !== directory || location.workspaceID !== undefined || deps.localDirectory?.() !== directory) {
    throw new Error("OpenCode did not confirm the seat's session at its launch directory");
  }
  return row;
}

async function actOnRoot(deps: Deps, header: Header, request: NativeActRequest, credentialsOwned: boolean, settle: (result: NativeSettlement) => void): Promise<NativeActResult | undefined> {
  const id = deps.session(), directory = deps.localDirectory?.();
  if (!id || !directory || deps.signal.aborted) throw new NativeRefused("The session is not ready.");
  const call = callNativeWrite(deps.api, deps.signal);
  const path = `/api/session/${encodeURIComponent(id)}`;
  let write: { path: string; init: RequestInit } | undefined;
  let oauth: string | undefined;
  try {
    await ownedSession(deps, call, ROUTES.sessions[0]);
    if (request.action === "session-rename") {
      if (sessionHeader(header, id).id !== request.resourceId) throw new NativeRefused("The session is not listed.", "not-found");
      const { title } = request.args;
      if (typeof title !== "string" || !title.trim() || !/^[^\p{C}\u2028\u2029]{1,120}$/u.test(title))
        throw new NativeRefused("The title must be a non-empty single line.", "bad-request");
      write = { path, init: { method: "PATCH", body: JSON.stringify({ title }) } };
    } else {
      const response = await call(openCodeLocation(ROUTES.mcp[0], directory));
      const location = object(object(response).location);
      if (location.directory !== directory || location.workspaceID !== undefined) throw new Error("OpenCode did not confirm the launch location");
      const records = mcpRecords(response);
      const target = records.filter(({ name, integration }) => header("mcp", mcpRowKey(name, integration), "MCP server", "profile").id === request.resourceId);
      if (target.length !== 1) throw new NativeRefused("The selected MCP server is no longer listed.", "not-found");
      const { name, status, integration } = target[0]!;
      if (!mcpOffers(status, credentialsOwned && integration !== undefined).some(offer => offer.action === request.action))
        throw new NativeRefused("The MCP server no longer offers this action.");
      if (request.action === "mcp-sign-in" && integration) oauth = integration;
      else write = mcpWrite[request.action as keyof typeof mcpWrite](directory, name);
    }
  } catch (error) {
    if (error instanceof NativeRefused) throw error;
    throw new NativeRefused("OpenCode could not confirm the selected resource.", "unavailable");
  }
  const ownsRoot = () => !deps.signal.aborted && deps.session() === id && deps.localDirectory?.() === directory;
  if (!ownsRoot()) throw new NativeRefused("The seat no longer owns the selected location.");
  if (oauth) return signInMcp(deps.api, deps.signal, directory, oauth, ownsRoot, settle);
  if (!write) throw new NativeRefused("The action is not supported.", "unimplemented");
  await call(write.path, write.init);
  return undefined;
}

function rules(header: Header, session: Record<string, unknown>): NativeRows["rules"][] {
  if (session.permissions === undefined) return [];
  return array(session.permissions).map((raw, index): NativeRows["rules"] => {
    const rule = object(raw);
    const action = identity(rule.action);
    const resource = identity(rule.resource);
    const effect = rule.effect;
    if (effect !== "allow" && effect !== "ask" && effect !== "deny") throw new Error("OpenCode returned an invalid permission effect");
    const subject = safeName(action, 80) ?? "Permission rule";
    return { ...header("rules", JSON.stringify([session.id, action, resource, effect, index]), subject, "session"), effect, subject, editable: false };
  }).sort(byTitle);
}

function settings(header: Header, value: unknown): NativeRows["settings"][] {
  const values = new Set<"disable" | "notify" | "auto">();
  let autoCompaction: boolean | undefined;
  // Documents are ordered from lowest to highest priority for the server's launch location.
  for (const raw of array(value)) {
    const entry = object(raw);
    if (entry.type === "directory") continue;
    if (entry.type !== "document") throw new Error("OpenCode returned an invalid config entry");
    const info = object(entry.info);
    if (info.update === "disable" || info.update === "notify" || info.update === "auto") values.add(info.update);
    else if (info.update !== undefined) throw new Error("OpenCode returned an invalid auto-update setting");
    if (info.compaction !== undefined) {
      const auto = object(info.compaction).auto;
      if (typeof auto === "boolean") autoCompaction = auto;
      else if (auto !== undefined) throw new Error("OpenCode returned an invalid automatic compaction setting");
    }
  }
  if (values.size > 1) throw new Error("OpenCode config documents disagree on auto-update");
  const rows: NativeRows["settings"][] = [];
  const autoUpdate = values.values().next().value;
  if (autoUpdate !== undefined) rows.push({ ...header("settings", "auto-update", "Auto-update", "profile"), setting: "auto-update", value: autoUpdate, editable: false });
  if (autoCompaction !== undefined) rows.push({ ...header("settings", "auto-compaction", "Automatic compaction", "session"), setting: "auto-compaction", value: autoCompaction, editable: false });
  return rows;
}

function accounts(header: Header, value: unknown): NativeRows["accounts"][] {
  return array(object(value).data).map((raw): NativeRows["accounts"] => {
    const entry = object(raw);
    const id = identity(entry.id);
    return { ...header("accounts", id, "Provider credential", "profile"), state: "unknown" };
  }).sort(byTitle);
}
