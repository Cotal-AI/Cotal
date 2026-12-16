/**
 * Native reads for the interactive Claude Code seat (SPEC 13.22, revision 11), through the command
 * mod that serves its commands (`hooks/commands.js`). One `policy` request answers every read: the
 * session's settings from `$.settings.read`, and, on a Claude Code whose mods API serves them, the
 * engine's own values from `$.state.get({ plugin: 'engine' })`: the permission mode, the MCP servers
 * and the loaded plugins. The rows come from the structured seat's projections where both seats
 * have the data, so an owner sees one shape in both seat modes.
 *
 * MCP and extensions join the catalog once the mod, asked at its hello, has reported the engine's
 * values; on an older Claude Code they stay out and the lane answers them `unimplemented`.
 */
import { randomBytes } from "node:crypto";
import type { NativeKind, NativeMcpConnection, NativeRow } from "@cotal-ai/core";
import type { NativeDispatcher } from "@cotal-ai/connector-core";
import type { CommandFeed } from "./command-feed.js";
import type { EnginePlugin, EngineServer, ModAnswer } from "./command-frames.js";
import { nativePage, preferenceRows, rowId } from "./structured-native.js";
import { claudeHookRows, claudeRuleRows } from "./structured-policy-rows.js";

const SETTINGS_KINDS: readonly NativeKind[] = ["rules", "hooks", "settings"];
const POLICY_MS = 5_000;
const NO_FEED = "this session names no Claude Code process, so no command mod reads its settings";

type Policy = Extract<ModAnswer, { op: "policy" }>;

async function readPolicy(feed: CommandFeed): Promise<Policy> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the command mod did not read the session's settings in time")), POLICY_MS);
  });
  try {
    const answer = await Promise.race([feed.request({ op: "policy" }), late]);
    if (answer.op !== "policy") throw new Error("the command mod did not answer the settings read");
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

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
function mcpRows(servers: readonly EngineServer[], salt: Buffer): NativeRow[] {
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

function rows(kind: NativeKind, policy: Policy, salt: Buffer): NativeRow[] {
  switch (kind) {
    case "settings": return [...modeRow(policy.mode, salt), ...preferenceRows(policy.effective, salt)];
    case "rules": return claudeRuleRows({ state: { rules: policy.rules } }, (key) => rowId(salt, "rules", key));
    case "hooks": return claudeHookRows({ hooks: policy.hooks }, (key) => rowId(salt, "hooks", key));
    case "mcp": if (policy.servers) return mcpRows(policy.servers, salt); break;
    case "extensions": if (policy.plugins) return pluginRows(policy.plugins, salt); break;
  }
  throw new Error("Claude Code does not serve that native read.");
}

/** The interactive seat's native dispatcher. `feed` is read at each call because the command socket
 *  opens after the agent that owns the dispatcher. Nothing is served while no mod runs. */
export function interactiveNative(feed: () => CommandFeed | undefined): NativeDispatcher {
  const salt = randomBytes(32);
  let kinds: ReadonlySet<NativeKind> = new Set(SETTINGS_KINDS);
  let notify: (() => void) | undefined;
  /** Learn whether the mod serves the engine's values, and move the view when that changed. Only the
   *  probe at each reader's hello learns: a change during a read would fence that read off. */
  const learn = (policy: Policy): void => {
    const next = new Set<NativeKind>([...(policy.servers ? ["mcp" as const] : []), ...(policy.plugins ? ["extensions" as const] : []), ...SETTINGS_KINDS]);
    if ([...next].join() === [...kinds].join()) return;
    kinds = next;
    notify?.();
  };
  const probe = (): void => {
    const f = feed();
    if (!f || f.unsupported() !== undefined) { kinds = new Set(SETTINGS_KINDS); return; }
    void readPolicy(f).then(learn, () => {});
  };
  return {
    get kinds() { return kinds; },
    unsupported: () => {
      const f = feed();
      return f ? f.unsupported() : NO_FEED;
    },
    watchNative(changed) {
      notify = changed;
      feed()?.watch(() => { probe(); changed(); });
      probe();
    },
    async read(query) {
      const f = feed();
      if (!f || f.unsupported() !== undefined) throw new Error("no command mod serves this session now");
      return nativePage(query, rows(query.kind, await readPolicy(f), salt));
    },
  };
}
