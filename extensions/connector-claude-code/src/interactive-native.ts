/**
 * Native reads for the interactive Claude Code seat (SPEC 13.22, revision 11), through the command
 * mod that serves its commands (`hooks/commands.js`). One `policy` request answers every read: the
 * session's settings from `$.settings.read`, and, on a Claude Code whose mods API serves them, the
 * engine's own values from `$.state.get({ plugin: 'engine' })`: the permission mode, the MCP servers
 * and the loaded plugins. The rows come from the structured seat's projections where both seats
 * have the data, so an owner sees one shape in both seat modes.
 *
 * MCP, extensions and checkpoints join the catalog once the mod, asked at its hello, has reported the
 * engine's values; on an older Claude Code they stay out and the lane answers them `unimplemented`.
 * A checkpoint is a prompt the conversation can rewind to: `checkpoint-preview` checks it still can,
 * and `checkpoint-restore` rewinds through `$.session.load` as Claude Code's own rewind does. The
 * sessions view holds the seat's own session, which `session-rename` renames with Claude Code's own
 * /rename where its command list offers it.
 */
import { randomBytes } from "node:crypto";
import type { NativeActionName, NativeKind, NativeMcpConnection, NativeRow } from "@cotal-ai/core";
import { NativeRefused, type NativeActResult, type NativeDispatcher, type NativeReadPage, type NativeReadQuery, type NativeSettlement } from "@cotal-ai/connector-core";
import type { CommandFeed } from "./command-feed.js";
import type { CommandAsk, EnginePlugin, EngineServer, ModAnswer } from "./command-frames.js";
import { nativePage, preferenceRows, rowId } from "./structured-native.js";
import { claudeHookRows, claudeRuleRows } from "./structured-policy-rows.js";
import type { LiveServer } from "./mcp-change.js";
import { savedMcpRows, type SavedServer } from "./seat-mcp-rows.js";
import type { SeatMcpReport } from "./seat-mcp-launch.js";

const BASE_KINDS: readonly NativeKind[] = ["sessions", "rules", "hooks", "settings"];
const POLICY_MS = 5_000;
const REWIND_ACTIONS: readonly NativeActionName[] = ["checkpoint-preview", "checkpoint-restore"];
const TITLE_CHECKS = [250, 1_000, 3_000, 10_000];
const NO_FEED = "this session names no Claude Code process, so no command mod reads its settings";

type Policy = Extract<ModAnswer, { op: "policy" }>;

type NativeOp = "policy" | "checkpoints" | "rewind" | "rename";

/** One request to the mod, bounded, answered with its own op. A late or mismatched answer throws. */
async function ask<Op extends NativeOp>(feed: CommandFeed, request: CommandAsk & { op: Op }): Promise<Extract<ModAnswer, { op: Op }>> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the command mod did not answer the ${request.op} request in time`)), POLICY_MS);
  });
  try {
    const answer: ModAnswer = await Promise.race([feed.request(request), late]);
    if (answer.op !== request.op) throw new Error(`the command mod did not answer the ${request.op} request`);
    return answer as Extract<ModAnswer, { op: Op }>;
  } finally {
    clearTimeout(timer);
  }
}

const readPolicy = (feed: CommandFeed): Promise<Policy> => ask<"policy">(feed, { op: "policy" });

const CONNECTION: Record<EngineServer["state"], NativeMcpConnection> = {
  connected: "connected", pending: "connecting", failed: "failed", "needs-auth": "needs-auth", disabled: "disabled",
};

/** The scopes an MCP server or plugin reports, placed as the native rows place them. */
function scopeOf(scope: string): NativeRow["scope"] {
  switch (scope) {
    case "user": return "profile";
    case "project": case "local": return "project";
    case "managed": case "enterprise": return "managed";
    default: return "session";
  }
}

function byId(a: NativeRow, b: NativeRow): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The engine reports a server's name, scope and state only, so its transport is unlabeled. */
function mcpRows(servers: readonly EngineServer[], salt: Buffer, names?: Map<string, LiveServer>): NativeRow[] {
  for (const s of servers) names?.set(rowId(salt, "mcp", `${s.scope}\0${s.name}`), { name: s.name, scope: s.scope, status: s.state });
  return servers.map((s): NativeRow => ({ id: rowId(salt, "mcp", `${s.scope}\0${s.name}`), title: s.name, scope: scopeOf(s.scope), actions: [],
    origin: "configured", transport: "other", connection: CONNECTION[s.state] })).sort(byId);
}

function pluginRows(plugins: readonly EnginePlugin[], salt: Buffer): NativeRow[] {
  return plugins.map((p): NativeRow => ({ id: rowId(salt, "extensions", `${p.scope}\0${p.name}`), title: p.name, scope: scopeOf(p.scope), actions: [],
    category: "plugin", enabled: p.state !== "disabled", origin: p.scope === "builtin" ? "builtin" : "installed",
    ...(p.state === "failed" ? { description: "Claude Code could not load this plugin." } : {}) })).sort(byId);
}

function modeRow(mode: string | undefined, salt: Buffer): NativeRow[] {
  return mode ? [{ id: rowId(salt, "settings", "permission-mode"), title: "Permission mode", scope: "session", actions: [],
    setting: "permission-mode", value: mode, editable: false }] : [];
}

function rows(kind: NativeKind, policy: Policy, salt: Buffer, names?: Map<string, LiveServer>): NativeRow[] {
  switch (kind) {
    case "settings": return [...modeRow(policy.mode, salt), ...preferenceRows(policy.effective, salt)];
    case "rules": return claudeRuleRows({ state: { rules: policy.rules } }, (key) => rowId(salt, "rules", key));
    case "hooks": return claudeHookRows({ hooks: policy.hooks }, (key) => rowId(salt, "hooks", key));
    case "mcp": if (policy.servers) return mcpRows(policy.servers, salt, names); break;
    case "extensions": if (policy.plugins) return pluginRows(policy.plugins, salt); break;
  }
  throw new Error("Claude Code does not serve that native read.");
}

/** The rewind points of the last checkpoints read, by row id. A row id is a salted digest of the
 *  point's index and snapshot-bound digest, never the prompt itself. */
type Points = Map<string, { index: number; digest: string }>;

async function checkpointPage(f: CommandFeed, salt: Buffer, points: Points, query: Parameters<NativeDispatcher["read"]>[0]): Promise<NativeReadPage> {
  const { points: read } = await ask<"checkpoints">(f, { op: "checkpoints" });
  const next: Points = new Map();
  const rows = read.map(({ index, digest }): NativeRow => {
    const id = rowId(salt, "checkpoints", `${index}\0${digest}`);
    next.set(id, { index, digest });
    return { id, title: `Before prompt ${index}`, scope: "session", checkpointType: "conversation", sessionId: rowId(salt, "sessions", "current"),
      actions: [{ action: "checkpoint-preview", availability: "enabled" }, { action: "checkpoint-restore", availability: "enabled" }] };
  });
  // The points change only once the lane admits this page.
  return { ...nativePage(query, rows), commit: () => { points.clear(); for (const [k, v] of next) points.set(k, v); } };
}

/** Reads whether the transcript of session `id` carries `title` as its name. Undefined where the
 *  seat cannot read its session store. */
export type TitleCheck = (id: string, title: string) => Promise<boolean>;

/** The seat's one session row: Claude Code's own session list is not readable from a mod, so the
 *  view holds the session the seat runs, titled generically. It offers a rename when the seat can
 *  confirm a title and the dispatcher's published actions hold it. Only a probe publishes those, so
 *  within one view generation the row depends on published state alone, and the lane can carry out
 *  every offer. A reply that has lost renamable asks for the probe that withdraws the offer; a rename
 *  sent meanwhile is refused by the mod's own /rename check. */
function sessionRows(policy: Policy, salt: Buffer, canConfirm: boolean, offered: ReadonlySet<NativeActionName>): NativeRow[] {
  const rename = canConfirm && offered.has("session-rename");
  return [{ id: rowId(salt, "sessions", policy.session), title: "Claude session", scope: "project", state: "active", current: true,
    actions: rename ? [{ action: "session-rename", availability: "enabled" }] : [] }];
}

/** The catalog state of an interactive seat and its scheduling: which kinds and actions it offers,
 *  whether Claude Code's server list is complete, and the probes that move them. Only a probe changes
 *  the catalog; probes run one at a time; a read records that a probe is wanted, and the probe starts
 *  only after that read's page has reached the lane, so it can never fence the read. */
function nativeCatalog(feed: () => CommandFeed | undefined, titled: TitleCheck | undefined, savedFile: unknown) {
  // With no mod served, only what can be read without one: a seat with a seat file offers its saved
  // rows (`mcp`) alone, and the base kinds come with the mod.
  const unservedKinds = (): ReadonlySet<NativeKind> => new Set<NativeKind>(savedFile ? ["mcp"] : BASE_KINDS);
  let kinds: ReadonlySet<NativeKind> = unservedKinds();
  let actions: ReadonlySet<NativeActionName> = new Set();
  let complete = false;
  let notify: (() => void) | undefined;
  /** The catalog and actions one policy reply says the mod serves. */
  const capabilities = (policy: Policy): { kinds: ReadonlySet<NativeKind>; actions: ReadonlySet<NativeActionName> } => ({
    // A seat with a seat file always offers the MCP view: its saved rows come from the file.
    kinds: new Set<NativeKind>([...(policy.servers || savedFile ? ["mcp" as const] : []), ...(policy.plugins ? ["extensions" as const] : []),
      ...(policy.rewind ? ["checkpoints" as const] : []), ...BASE_KINDS]),
    actions: new Set<NativeActionName>([...(policy.rewind ? REWIND_ACTIONS : []), ...(policy.renamable && titled ? ["session-rename" as const] : [])]),
  });
  const sameAsNow = (c: ReturnType<typeof capabilities>): boolean =>
    [...c.kinds].join() === [...kinds].join() && [...c.actions].join() === [...actions].join();
  /** Move the view to `next` when it differs, and tell the lane. */
  const publish = (next: ReturnType<typeof capabilities>): void => {
    if (sameAsNow(next)) return;
    kinds = next.kinds;
    actions = next.actions;
    notify?.();
  };
  /** Learn the catalog from a probe's reply. Only a probe learns: a change during a read would fence
   *  that read off. */
  const learn = (policy: Policy): void => {
    complete = policy.serversComplete === true;
    publish(capabilities(policy));
  };
  // Probes run one at a time, and one asked for while another runs runs once more after it, so the
  // last reply learned is always from the last probe.
  let probing = false, probeAgain = false;
  const probe = (): void => {
    if (probing) { probeAgain = true; return; }
    const f = feed();
    if (!f || f.unsupported() !== undefined) {
      // A reset moves the view like any catalog change, so the lane and presence follow it.
      complete = false;
      publish({ kinds: unservedKinds(), actions: new Set<NativeActionName>() });
      return;
    }
    probing = true;
    void readPolicy(f).then(learn, () => { complete = false; }).finally(() => {
      probing = false;
      if (probeAgain) { probeAgain = false; probe(); }
    });
  };
  /** What a read does with a successful policy reply: it takes completeness from it, and when the reply
   *  shows another catalog it records that a probe is wanted rather than changing the catalog itself. */
  let probeWanted = false;
  const noted = (policy: Policy): void => {
    complete = policy.serversComplete === true;
    if (!sameAsNow(capabilities(policy))) probeWanted = true;
  };
  /** Run a read, then the probe it asked for. The probe starts only after the read's page has reached
   *  the lane, one turn of the event loop later, so its notify can never fence that read. */
  const reading = <T>(run: () => Promise<T>): Promise<T> => {
    const page = run();
    const after = (): void => {
      if (!probeWanted) return;
      probeWanted = false;
      setImmediate(probe);
    };
    void page.then(after, after);
    return page;
  };
  return {
    get kinds() { return kinds; },
    get actions() { return actions; },
    get complete() { return complete; },
    set complete(v: boolean) { complete = v; },
    notify: () => notify?.(),
    watch: (changed: () => void) => { notify = changed; },
    probe, noted, reading,
  };
}

/** The interactive seat's native dispatcher. `feed` is read at each call because the command socket
 *  opens after the agent that owns the dispatcher. Nothing is served while no mod runs. `titled`
 *  confirms a rename in the session's transcript; without it no rename is offered. */
export function interactiveNative(feed: () => CommandFeed | undefined, titled?: TitleCheck, savedFile?: { path: string; report?: SeatMcpReport }): NativeDispatcher & {
  changed(): void; mcpRow(id: string): LiveServer | undefined; savedRow(id: string): SavedServer | undefined;
  mcpLive(): Promise<LiveServer[] | undefined>; mcpComplete(): boolean;
} {
  const salt = randomBytes(32);
  let mcpIds = new Map<string, LiveServer>();
  let savedIds = new Map<string, SavedServer>();
  const cat = nativeCatalog(feed, titled, savedFile);
  const points: Points = new Map();
  const served = (): CommandFeed => {
    const f = feed();
    if (!f || f.unsupported() !== undefined) throw new Error("no command mod serves this session now");
    return f;
  };
  /** Runs /rename, then reads the session's transcript for the title. `applied` only once it shows;
   *  a title that shows later settles the action, and one that never shows leaves it unknown. */
  const renameSession = async (f: CommandFeed, title: string, settle: (o: NativeSettlement) => void): Promise<NativeActResult> => {
    const answer = await ask<"rename">(f, { op: "rename", title });
    if (answer.outcome === "refused") throw new NativeRefused(answer.reason, "failed-precondition");
    cat.notify();
    if (await titled!(answer.session, title)) return { status: "applied" };
    const checks = [...TITLE_CHECKS];
    const check = (): void => {
      const delay = checks.shift();
      if (delay === undefined) return;
      setTimeout(() => void titled!(answer.session, title).then((yes) => (yes ? settle({ status: "applied" }) : check()), check), delay).unref();
    };
    check();
    return { status: "applying" };
  };
  /** The MCP page of a seat with a seat file: the saved rows from the file in every state, and live
   *  rows only from a policy read that succeeded and listed servers. A failed read is incomplete. */
  const mcpPage = async (query: NativeReadQuery): Promise<NativeReadPage> => {
    const next = new Map<string, LiveServer>(), nextSaved = new Map<string, SavedServer>();
    let live: NativeRow[] = [];
    const f = feed();
    if (f && f.unsupported() === undefined) {
      try {
        const policy = await readPolicy(f);
        cat.noted(policy);
        if (policy.servers) live = rows("mcp", policy, salt, next);
      } catch { cat.complete = false; }
    } else cat.complete = false;
    const items = [...live, ...savedMcpRows(savedFile!, [...next.values()], salt, nextSaved)].sort(byId);
    // The id maps change only once the lane admits this page.
    return { ...nativePage(query, items), commit: () => { mcpIds = next; savedIds = nextSaved; } };
  };
  return {
    changed: () => cat.notify(),
    mcpRow: (id) => mcpIds.get(id),
    savedRow: (id) => savedIds.get(id),
    mcpComplete: () => cat.complete,
    mcpLive: () => cat.reading(async () => {
      const f = feed();
      if (!f || f.unsupported() !== undefined) { cat.complete = false; return undefined; }
      let policy: Policy;
      try { policy = await readPolicy(f); } catch { cat.complete = false; return undefined; }
      cat.noted(policy);
      // A list the mod cut or filtered could hide a server of the same name.
      if (!policy.servers || !cat.complete) return undefined;
      return policy.servers.map((s) => ({ name: s.name, scope: s.scope, status: s.state }));
    }),
    get kinds() { return cat.kinds; },
    get actions() { return cat.actions; },
    async act(request, settle) {
      if (!cat.actions.has(request.action)) throw new NativeRefused("This action is not supported.", "unimplemented");
      if (request.action === "session-rename") return renameSession(served(), String(request.args.title ?? ""), settle);
      const point = points.get(request.resourceId);
      if (!point) throw new NativeRefused("read the checkpoints again", "not-found");
      const preview = request.action === "checkpoint-preview";
      const answer = await ask<"rewind">(served(), { op: "rewind", ...point, preview });
      if (answer.outcome === "refused") throw new NativeRefused(answer.reason, "failed-precondition");
      if (preview) return { status: "preview", restorable: true };
      // The conversation changed, so every view of it is stale.
      cat.notify();
      return { status: "applied" };
    },
    unsupported: () => {
      // The saved rows come from the file, so a seat with one is served even with no mod.
      if (savedFile) return undefined;
      const f = feed();
      return f ? f.unsupported() : NO_FEED;
    },
    watchNative(changed) {
      cat.watch(changed);
      feed()?.watch(() => { cat.probe(); changed(); });
      cat.probe();
    },
    read: (query) => cat.reading(async () => {
      if (query.kind === "mcp" && savedFile) return mcpPage(query);
      let f: CommandFeed;
      try { f = served(); } catch (e) { cat.complete = false; throw e; }
      if (query.kind === "checkpoints") return checkpointPage(f, salt, points, query);
      let policy: Policy;
      // Every policy read says whether the live list is complete, a failed one included.
      try { policy = await readPolicy(f); } catch (e) { cat.complete = false; throw e; }
      cat.noted(policy);
      if (query.kind === "sessions") return nativePage(query, sessionRows(policy, salt, titled !== undefined, cat.actions));
      return nativePage(query, rows(query.kind, policy, salt));
    }),
  };
}
