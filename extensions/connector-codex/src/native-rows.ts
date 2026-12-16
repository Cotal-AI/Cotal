/**
 * The Codex native rows (SPEC 13.22, revision 11): pure projections of what `codex app-server`
 * answers (codex-cli 0.172.0) onto the closed row model. Nothing here talks to Codex.
 *
 * A projection keeps only what the row model has a field for, and only what Codex reported: an
 * unknown value is left out, never guessed, and a row whose required field Codex did not report is
 * left out. No field copies a native path, URL, command line, native id, email address or workspace
 * name. Free text (a session title from Codex's preview of its first message, a goal's objective, a
 * skill's or plugin's description) is Codex's own or the user's words, cut to one line with control
 * characters removed, and is shown as it is. An MCP row may offer a sign-in; native.ts adds the
 * session rows' actions. Every other row offers no action.
 */
import type {
  NativeAccountRow, NativeExtensionRow, NativeHistoryRow, NativeHookRow, NativeLimitRow, NativeMcpConnection, NativeMcpRow,
  NativeScope, NativeSessionRow, NativeSettingRow, NativeTaskRow,
} from "@cotal-ai/core";

type Json = Record<string, unknown>;
const record = (v: unknown): Json | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const list = (v: unknown, what: string): unknown[] => {
  if (!Array.isArray(v)) throw new Error(`${what} answered with no list`);
  return v;
};
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

/** One line of at most `max` code points: control and separator characters become spaces, and a
 *  longer line is cut with an ellipsis. Undefined when nothing printable is left. */
export function oneLine(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const line = v.replace(/[\p{C}\u2028\u2029\s]+/gu, " ").trim();
  if (!line) return undefined;
  const points = Array.from(line);
  return points.length > max ? points.slice(0, max - 1).join("") + "\u2026" : line;
}

/** Codex's epoch seconds as an RFC 3339 UTC millisecond string, or undefined when it is not one. */
export function isoSeconds(v: unknown): string | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v * 1000 <= 8.64e15 ? new Date(Math.floor(v * 1000)).toISOString() : undefined;
}
const isoMs = (v: unknown): string | undefined => (typeof v === "number" ? isoSeconds(v / 1000) : undefined);

// ---- mcp ----------------------------------------------------------------------------------------

const CONNECTION: Record<string, NativeMcpConnection> = {
  connected: "connected", starting: "connecting", notStarted: "disconnected", cancelled: "disconnected",
  authenticationRequired: "needs-auth", failed: "failed", disabled: "disabled",
};
/** The scope of each Codex config layer, by its source type (codex-cli 0.173.0 `ConfigLayerSource`).
 *  A type not listed here has no scope this seat can name. */
const LAYER_SCOPE: Record<string, NativeScope> = {
  sessionFlags: "session", project: "project", user: "profile", system: "profile", packagedDefaults: "profile",
  mdm: "managed", enterpriseManaged: "managed", legacyManagedConfigTomlFromFile: "managed", legacyManagedConfigTomlFromMdm: "managed",
};

/** The MCP servers the seat's thread runs: `mcpServerStatus/list` for that thread, with each
 *  server's transport and scope from `config/read`. A plugin's server, which the config does not
 *  name, is `profile`, as plugins install into the seat's own Codex home. A server the config names
 *  without a layer this seat can place is left out. `tools` is counted only for a connected server.
 *  An HTTP server Codex reports not signed in, or needing auth, offers `mcp-sign-in`, but only when
 *  the seat's Codex keeps MCP sign-ins in its file store (see {@link privateMcpCredentials}). */
export function mcpRows(status: unknown, config: unknown, idOf: (name: string) => string): NativeMcpRow[] {
  const servers = list(record(status)?.data, "mcpServerStatus/list");
  const configured = record(record(record(config)?.config)?.mcp_servers) ?? {};
  const origins = record(record(config)?.origins) ?? {};
  const privateStore = privateMcpCredentials(config);
  const rows: NativeMcpRow[] = [];
  for (const s of servers.map(record)) {
    const name = str(s?.name);
    if (!s || !name) continue;
    const def = record(configured[name]);
    const transport = def?.url !== undefined || (def === undefined && str(s.httpOrigin)) ? "http" : def?.command !== undefined ? "stdio" : "other";
    const origin = Object.entries(origins).find(([k]) => k.startsWith(`mcp_servers.${name}.`))?.[1];
    const scope = origin ? LAYER_SCOPE[String(record(record(origin)?.name)?.type)] : def === undefined ? "profile" : undefined;
    if (!scope) continue;
    const runtime = typeof s.runtimeStatus === "string" ? CONNECTION[s.runtimeStatus] : undefined;
    const connection = runtime ?? "unknown";
    const tools = connection === "connected" && record(s.tools) ? Object.keys(record(s.tools)!).length : undefined;
    // Codex's own `enabled` from the config wins; a server it reports disabled is not enabled.
    const enabled = typeof def?.enabled === "boolean" ? def.enabled : runtime === "disabled" ? false : undefined;
    // Codex signs in to a streamable HTTP server only, and this offers it where Codex reports none.
    const signIn = privateStore && transport === "http" && (s.authStatus === "notLoggedIn" || connection === "needs-auth");
    rows.push({
      id: idOf(name), title: oneLine(name, 120) ?? "MCP server", scope, origin: "configured", transport, connection,
      actions: signIn ? [{ action: "mcp-sign-in", availability: "enabled" }] : [],
      ...(enabled === undefined ? {} : { enabled }), ...(tools === undefined ? {} : { tools }),
    });
  }
  return rows.sort(byTitle);
}

/** Whether the token an MCP sign-in gets stays with this seat. Codex 0.173.0 keeps it in the OS
 *  keyring by default (`mcp_oauth_credentials_store` `auto`, keyring first), under a key made of the
 *  server's name and URL only (rmcp-client `oauth.rs` `compute_store_key`). That keyring belongs to
 *  the OS user, so every Codex of that user, the operator's own and other seats', would load the
 *  token for a server of the same name and URL. Only the `file` store writes it inside the seat's
 *  private CODEX_HOME (`.credentials.json`, mode 0600), where no other Codex home looks. */
export function privateMcpCredentials(config: unknown): boolean {
  return record(record(config)?.config)?.mcp_oauth_credentials_store === "file";
}

/** `[field, setting id, title, allowed values, Codex's value when no layer sets it]`. With no
 *  default, a key no layer sets is not shown: Codex sends nothing for it (codex-cli 0.173.0, core
 *  `config/mod.rs` builds `model_verbosity` straight from the config at :4953 and resolves
 *  `web_search` from feature flags at :2904-2914; `check_for_update_on_startup` is `unwrap_or(true)`
 *  at :4572). */
const SETTINGS = [
  ["model_verbosity", "response-verbosity", "Response verbosity", new Set<unknown>(["low", "medium", "high"]), undefined],
  ["check_for_update_on_startup", "check-updates-on-startup", "Check for updates on startup", new Set<unknown>([false, true]), true],
  ["web_search", "web-search", "Web search mode", new Set<unknown>(["disabled", "cached", "indexed", "live"]), undefined],
] as const;

/** Codex's config layers by precedence, a higher one overriding a lower one (codex-cli 0.173.0,
 *  config `config_layer_source.rs:80-98` `ConfigLayerSource::precedence`), keyed by the layer type
 *  `config/read` reports: the serde tag of app-server-protocol `v2/config.rs:31-111`
 *  `ConfigLayerSource`, camelCase. A `setting-set` writes the user layer (rank 20), so it takes
 *  effect only where the value comes from that layer or one below it. OpenAI's managed
 *  configuration page (developers.openai.com/codex/enterprise/managed-configuration) splits admin
 *  control the same way: requirements are "admin-enforced constraints that users can't override",
 *  while configuration defaults are "system or cloud-managed config.toml settings that users can
 *  override". A requirement reaches `config/read` with no origin, so its row is left out. The 0.173
 *  loader pushes macOS managed config as `legacyManagedConfigTomlFromMdm` (config `loader/mod.rs:506-507`),
 *  above user. `config/read` reports no origin for a key only Codex's packaged defaults set, as it
 *  drops that layer's origins (app-server `config_manager_service.rs:179-181`). */
const LAYER_RANK: Record<string, number> = {
  packagedDefaults: -10, mdm: 0, system: 10, enterpriseManaged: 15, user: 20,
  project: 25, sessionFlags: 30, legacyManagedConfigTomlFromFile: 40, legacyManagedConfigTomlFromMdm: 50,
};
const USER_RANK = 20;
/** The layer `config/read` names for a set key: its type when this seat knows it, `null` when the
 *  origin is missing or names a layer this seat cannot place (the row is then left out). */
function layerOf(origins: Json | undefined, key: string): string | null {
  const type = record(record(origins?.[key])?.name)?.type;
  return typeof type === "string" && Object.hasOwn(LAYER_SCOPE, type) ? type : null;
}

/** Whether a write to the user layer would decide a value whose origin is `layer`: an absent
 *  origin is a default, below every layer; a user-layer one is the write's own layer. */
function userWriteWins(layer: string | undefined): boolean {
  if (layer === undefined) return true;
  const rank = Object.hasOwn(LAYER_RANK, layer) ? LAYER_RANK[layer] : undefined;
  return rank !== undefined && rank <= USER_RANK;
}

/** The TUI settings of Codex's own `/config` panel whose value is one of a closed set (codex-cli
 *  0.173.0): the panel's toggles and choice editors (tui `config_panel/mod.rs` `settings()`), each
 *  written to the `[tui]` key its editor writes (tui `config_panel/toggle.rs`
 *  `ConfigPreference::edit` and `ConfigToggle::edit`), with the choices and the default of its
 *  `config/src/types.rs` field. A key the seat's config does not set reads its default. Theme,
 *  effects, the status line and terminal title, keyboard shortcuts, mouse scroll speed and the
 *  notification switch take free-form or composite values, so they are not offered here.
 *  `[field, setting id, title, choices, default]`. */
export const TUI_SETTINGS: readonly TuiSetting[] = [
  ["animations", "tui-animations", "Animations", [false, true], true], // types.rs:933, default_true
  ["show_tooltips", "tui-tips", "Tips", [false, true], true], // types.rs:949, default_true
  ["status_line_use_colors", "tui-status-line-colors", "Status line colors", [false, true], true], // types.rs:1041, default_true
  ["notification_condition", "tui-notify-when", "Notify when", ["unfocused", "always"], "unfocused"], // types.rs:787-793, 855-856
  ["vim_mode_default", "tui-start-in-vim-mode", "Start in Vim mode", [false, true], false], // types.rs:970
  ["disable_paste_burst", "tui-disable-paste-detection", "Turn off paste detection", [false, true], false], // types.rs:965; toggle.rs writes !enabled
  ["auto_recap", "tui-automatic-recaps", "Automatic recaps", [false, true], true], // types.rs:959, default_true
  ["session_picker_view", "tui-session-picker-layout", "Session picker layout", ["dense", "comfortable"], "dense"], // types.rs:96-100, 1073
  // Unset means "ask each time", which Codex writes by clearing the key (toggle.rs ResumeDirectory(None)): shown once set.
  ["resume_cwd", "tui-resume-directory", "Resume directory", ["current", "session"], undefined], // types.rs:120-125, 1082
  ["copy_on_select", "tui-copy-on-select", "Copy on select", ["auto", "always", "never"], "auto"], // types.rs:830-838, 1006
  ["copy_on_select_clear_selection", "tui-deselect-after-copy", "Deselect after copy", [false, true], false], // types.rs:1012
  ["right_click_paste", "tui-right-click-paste", "Right-click paste", ["auto", "on", "off"], "auto"], // types.rs:817-825, 1018
  ["collapse_turn_details", "tui-collapse-turn-details", "Collapse turn details", [false, true], false], // types.rs:988
];
/** One TUI setting: its `[tui]` field, setting id, title, Codex's choices and Codex's default. */
export type TuiSetting = readonly [field: string, setting: string, title: string, choices: readonly (string | boolean)[], fallback: string | boolean | undefined];

/** The settings an owner may change, by setting id, with the config key Codex writes. Web search
 *  mode is not among them: `live` lets Codex fetch from the web, a reach the launch decides. */
export const WRITABLE_SETTINGS: ReadonlyMap<string, string> = new Map([["response-verbosity", "model_verbosity"], ["check-updates-on-startup", "check_for_update_on_startup"]]);
/** The TUI settings an owner may change while a Codex TUI is attached to the seat's thread, by
 *  setting id, with the `[tui]` key Codex writes. */
export const WRITABLE_TUI_SETTINGS: ReadonlyMap<string, string> = new Map(TUI_SETTINGS.map(([field, setting]) => [setting, `tui.${field}`]));

// In Codex 0.172.0 and 0.173.0 generic reloads retain Animations, Tips, paste detection and
// recaps (codex-rs/tui/src/local_settings.rs:226-239). Vim mode is set at widget construction
// (chatwidget/constructor.rs:337-340); no in-place reload of the existing composer is established.
// The remaining keys read refreshed local settings (app/config_persistence.rs:494-516) or
// are reapplied on thread resume (app/agents_overview.rs:1062-1068 / :1102-1108).
const TUI_RESTART_FIELDS = new Set(["animations", "show_tooltips", "disable_paste_burst", "auto_recap", "vim_mode_default"]);
const TUI_RESTART_DESCRIPTION = "Saved to this agent's Codex config. The attached Codex TUI uses it after it restarts.";
const TUI_SESSION_RELOAD_DESCRIPTION = "Saved to this agent's Codex config. The attached Codex TUI uses it after it restarts or opens another session.";

/** Selected `config/read` scalars with their declared layer scope. This is not thread settings or a config dump.
 *  A setting whose value comes from the seat's own `config.toml` (the `user` layer, in the seat's
 *  private CODEX_HOME) or from a layer below it, Codex's default included, offers `setting-set`
 *  among its allowed values: a write to that file decides it. One from a layer above (a project's
 *  `.codex` folder, the launch's flags, managed config) offers nothing, as that layer would still win. */
export function settingRows(answer: unknown, idOf: (setting: string) => string, tuiAttached = false): NativeSettingRow[] {
  return settingRowsWithLayer(answer, idOf, tuiAttached).map(({ row }) => row);
}

/** {@link settingRows}, each row with the config layer its value comes from (undefined: Codex's
 *  default), for the write's read-back (native-settings.ts). */
export function settingRowsWithLayer(answer: unknown, idOf: (setting: string) => string, tuiAttached = false): { row: NativeSettingRow; layer: string | undefined }[] {
  const config = record(record(answer)?.config);
  if (!config) throw new Error("config/read answered with no configuration");
  const origins = record(record(answer)?.origins);
  return SETTINGS.flatMap(([field, setting, title, allowed, fallback]): { row: NativeSettingRow; layer: string | undefined }[] => {
    const set = config[field];
    // No value and no origin: no layer above the packaged defaults sets it, so Codex runs its default.
    const layer = set === undefined || set === null ? undefined : layerOf(origins, field);
    if (layer === null) return [];
    const value: unknown = set === undefined || set === null ? fallback : set;
    if ((typeof value !== "boolean" && typeof value !== "string") || !allowed.has(value)) return [];
    const base = { id: idOf(setting), title, scope: layer === undefined ? "profile" as const : LAYER_SCOPE[layer]! };
    if (userWriteWins(layer) && WRITABLE_SETTINGS.has(setting)) {
      const actions: NativeSettingRow["actions"] = [{ action: "setting-set", availability: "enabled" }];
      return [{ layer, row: typeof value === "boolean"
        ? { ...base, actions, setting, value, choices: [...allowed].filter((c): c is boolean => typeof c === "boolean"), editable: true }
        : { ...base, actions, setting, value, choices: [...allowed].filter((c): c is string => typeof c === "string"), editable: true } }];
    }
    return [{ layer, row: typeof value === "boolean" ? { ...base, actions: [], setting, value, editable: false } : { ...base, actions: [], setting, value, editable: false } }];
  }).concat(tuiAttached ? tuiSettingRows(config, origins, idOf) : []);
}

/** The {@link TUI_SETTINGS} rows, shown only while a Codex TUI is attached to the seat's thread,
 *  since only that TUI reads them. A key the effective config sets reads its value and layer; a key
 *  no layer sets reads Codex's default and is profile scope, the seat's own config.toml being where
 *  a write lands. Editable by the same layer rule as the other settings. */
function tuiSettingRows(config: Json, origins: Json | undefined, idOf: (setting: string) => string): { row: NativeSettingRow; layer: string | undefined }[] {
  const tui = record(config.tui) ?? {};
  return TUI_SETTINGS.flatMap(([field, setting, title, choices, fallback]): { row: NativeSettingRow; layer: string | undefined }[] => {
    const set = tui[field];
    const value: unknown = set === undefined || set === null ? fallback : set;
    if ((typeof value !== "boolean" && typeof value !== "string") || !choices.includes(value)) return [];
    const key = `tui.${field}`;
    // Codex fills in TUI defaults without origins. ConfigRequirementsToml cannot set tui keys
    // (codex-cli 0.172.0 and 0.173.0, codex-rs/config/src/config_requirements.rs:1221-1277).
    // A named but unrecognized origin still fails closed.
    const layer = set === undefined || set === null || !Object.hasOwn(origins ?? {}, key) ? undefined : layerOf(origins, key);
    if (layer === null) return [];
    const writable = userWriteWins(layer);
    const base = { id: idOf(setting), title, scope: layer === undefined ? "profile" as const : LAYER_SCOPE[layer]!,
      description: TUI_RESTART_FIELDS.has(field) ? TUI_RESTART_DESCRIPTION : TUI_SESSION_RELOAD_DESCRIPTION };
    const actions: NativeSettingRow["actions"] = writable ? [{ action: "setting-set", availability: "enabled" }] : [];
    if (typeof value === "boolean") {
      const options = choices.filter((c): c is boolean => typeof c === "boolean");
      return [{ layer, row: writable ? { ...base, actions, setting, value, choices: options, editable: true } : { ...base, actions, setting, value, editable: false } }];
    }
    const options = choices.filter((c): c is string => typeof c === "string");
    return [{ layer, row: writable ? { ...base, actions, setting, value, choices: options, editable: true } : { ...base, actions, setting, value, editable: false } }];
  });
}

// ---- extensions ---------------------------------------------------------------------------------

const SKILL_SCOPE: Record<string, NativeScope> = { user: "profile", repo: "project", system: "profile", admin: "managed" };

/** The installed plugins (`plugin/installed`) and the skills Codex finds for the seat's working
 *  directory (`skills/list`). A catalog plugin that is not installed is not listed. */
/** The installed plugins and skills as extension rows, with each skill row's listed path and state
 *  by row id, for the skill switch (native-skills.ts). A skill an administrator manages is not listed there, so it offers no switch. */
export function extensionInventory(plugins: unknown, skills: unknown, idOf: (kind: string, native: string) => string): { rows: NativeExtensionRow[]; skills: Map<string, { path: string; enabled: boolean }> } {
  const listedSkills = new Map<string, { path: string; enabled: boolean }>();
  const inventory = record(plugins);
  if (list(inventory?.marketplaceLoadErrors, "plugin/installed load errors").length > 0) {
    throw new Error("Codex did not load the complete plugin inventory");
  }
  const rows: NativeExtensionRow[] = [];
  for (const m of list(inventory?.marketplaces, "plugin/installed").map(record)) {
    for (const p of list(m?.plugins ?? [], "plugin/installed").map(record)) {
      const id = str(p?.id);
      if (!p || !id || p.installed !== true) continue;
      const ui = record(p.interface);
      const version = oneLine(p.localVersion ?? p.version, 80);
      const description = oneLine(ui?.shortDescription, 240);
      rows.push({
        id: idOf("plugin", id), title: oneLine(ui?.displayName, 120) ?? oneLine(p.name, 120) ?? "Plugin", ...(description ? { description } : {}),
        scope: "profile", actions: [], category: "plugin", origin: "installed",
        ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}), ...(version ? { version } : {}),
      });
    }
  }
  for (const entry of list(record(skills)?.data, "skills/list").map(record)) {
    if (list(entry?.errors, "skills/list errors").length > 0) {
      throw new Error("Codex did not load the complete skill inventory");
    }
    for (const s of list(entry?.skills ?? [], "skills/list").map(record)) {
      const name = str(s?.name);
      if (!s || !name) continue;
      const ui = record(s.interface);
      const description = oneLine(ui?.shortDescription ?? s.shortDescription ?? s.description, 240);
      const id = idOf("skill", `${String(s.scope)}\u0000${String(s.path ?? name)}`);
      if (typeof s.path === "string" && s.path && typeof s.enabled === "boolean" && s.scope !== "admin") listedSkills.set(id, { path: s.path, enabled: s.enabled });
      rows.push({
        id, title: oneLine(ui?.displayName, 120) ?? oneLine(name, 120) ?? "Skill",
        ...(description ? { description } : {}), scope: SKILL_SCOPE[String(s.scope)] ?? "profile", actions: [], category: "skill",
        origin: s.scope === "system" ? "builtin" : "installed", ...(typeof s.enabled === "boolean" ? { enabled: s.enabled } : {}),
      });
    }
  }
  return { rows: rows.sort((a, b) => (a.category === b.category ? byTitle(a, b) : a.category === "plugin" ? -1 : 1)), skills: listedSkills };
}

// ---- sessions and history -----------------------------------------------------------------------

export interface CodexThreadRow { readonly thread: unknown; readonly archived: boolean; readonly current?: boolean }

/** One saved Codex thread as a session row. The seat's own thread is `current` and `active`; an
 *  archived one is `archived`; a loaded one Codex reports active is `active`; any other is `saved`.
 *  The title is Codex's thread name, else its preview of the first message. */
export function sessionRow(r: CodexThreadRow, id: string, parentOf: (nativeId: string) => string | undefined): NativeSessionRow | undefined {
  const t = record(r.thread);
  if (!t) return undefined;
  const status = record(t.status)?.type;
  const state: NativeSessionRow["state"] = r.current ? "active" : r.archived ? "archived" : status === "active" ? "active" : "saved";
  const parentNative = str(t.forkedFromId) ?? str(t.parentThreadId);
  const parentId = parentNative ? parentOf(parentNative) : undefined;
  const updatedAt = isoSeconds(t.updatedAt);
  return {
    id, title: oneLine(t.name, 120) ?? oneLine(t.preview, 120) ?? "Codex session", scope: "session", actions: [], state,
    ...(updatedAt ? { updatedAt } : {}), ...(r.current ? { current: true as const } : {}), ...(parentId && parentId !== id ? { parentId } : {}),
  };
}

/** The most code points a history row's text carries. */
const HISTORY_MAX = 4096;
export interface CodexHistoryItem { turnId?: unknown; item?: unknown; startedAtMs?: unknown; completedAtMs?: unknown }

/** One `thread/items/list` entry as a history row: the user's words and Codex's replies only. A
 *  tool call, a command, reasoning or a plan is not shown. An image the user sent shows as
 *  `[image]`. Text keeps its lines and is cut at 4096 code points, marked `cut`. */
export function historyRow(entry: CodexHistoryItem, idOf: (itemId: string) => string): NativeHistoryRow | undefined {
  const item = record(entry.item);
  const itemId = str(item?.id);
  if (!item || !itemId) return undefined;
  let role: NativeHistoryRow["role"];
  let raw: string;
  if (item.type === "userMessage") {
    role = "user";
    const parts = Array.isArray(item.content) ? item.content.map(record) : [];
    raw = parts.map((p) => (p?.type === "text" && typeof p.text === "string" ? p.text : p?.type === "image" || p?.type === "localImage" ? "[image]" : "")).filter(Boolean).join("\n");
  } else if (item.type === "agentMessage" && typeof item.text === "string") {
    role = "assistant";
    raw = item.text;
  } else return undefined;
  // Newlines stay; every other control or format character becomes a space.
  const text = raw.replace(/\r\n?/g, "\n").replace(/[^\n\P{C}]|[\u2028\u2029]/gu, " ");
  const points = Array.from(text);
  const at = isoMs(entry.completedAtMs ?? entry.startedAtMs);
  return {
    id: idOf(itemId), title: role === "user" ? "You" : "Codex", scope: "session", actions: [], role,
    text: points.length > HISTORY_MAX ? points.slice(0, HISTORY_MAX).join("") : text, ...(points.length > HISTORY_MAX ? { cut: true as const } : {}), ...(at ? { at } : {}),
  };
}

// ---- tasks --------------------------------------------------------------------------------------

const GOAL_STATE: Record<string, NativeTaskRow["state"]> = {
  active: "running", complete: "completed", paused: "stopped", blocked: "stopped", usageLimited: "stopped", budgetLimited: "stopped",
};
const GOAL_NAMES: Record<string, string> = { paused: "Paused", blocked: "Blocked", usageLimited: "Stopped at the usage limit", budgetLimited: "Stopped at its token budget" };

/** The seat's thread's background terminals and its goal. A terminal shows no command line. */
export function taskRows(terminals: unknown, goal: unknown, idOf: (kind: string, native: string) => string): NativeTaskRow[] {
  const rows: NativeTaskRow[] = [];
  for (const t of list(record(terminals)?.data, "thread/backgroundTerminals/list").map(record)) {
    const processId = str(t?.processId);
    if (!processId) continue;
    rows.push({ id: idOf("terminal", processId), title: "Background terminal", scope: "session", actions: [], taskType: "terminal", state: "running" });
  }
  const g = record(record(goal)?.goal);
  if (g) {
    const status = String(g.status);
    const startedAt = isoSeconds(g.createdAt);
    const description = oneLine(g.objective, 240);
    rows.push({
      id: idOf("goal", "goal"), title: "Goal", ...(description ? { description } : {}), scope: "session", actions: [], taskType: "goal",
      state: GOAL_STATE[status] ?? "unknown", ...(startedAt ? { startedAt } : {}),
    });
    if (GOAL_NAMES[status] && !description) rows[rows.length - 1] = { ...rows[rows.length - 1]!, description: GOAL_NAMES[status]! };
  }
  return rows;
}

// ---- accounts and limits ------------------------------------------------------------------------

const PROVIDERS: Record<string, string> = { apiKey: "OpenAI API key", chatgpt: "ChatGPT", amazonBedrock: "Amazon Bedrock", gcp: "Google Cloud" };

/** The Codex login of the seat (`account/read`, never refreshed): which kind of account, and none
 *  of its identity. A seat whose model provider needs no OpenAI login reads `unknown`. */
export function accountRows(account: unknown, id: string): NativeAccountRow[] {
  const a = record(account);
  if (!a || !("account" in a)) throw new Error("account/read answered with no account field");
  const signed = record(a.account);
  const provider = signed ? PROVIDERS[String(signed.type)] : undefined;
  if (signed) return [{ id, title: "Codex account", scope: "profile", actions: [], state: "signed-in", ...(provider ? { provider } : {}) }];
  if (a.requiresOpenaiAuth === true) return [{ id, title: "Codex account", scope: "profile", actions: [], state: "signed-out", provider: "OpenAI" }];
  return [{ id, title: "Codex account", description: "The model provider this seat runs does not use an OpenAI login.", scope: "profile", actions: [], state: "unknown" }];
}

/** The account's rate limit windows (`account/rateLimits/read`), each as a percent used of 100. */
export function limitRows(limits: unknown, idOf: (native: string) => string): NativeLimitRow[] {
  const r = record(limits);
  if (!r) throw new Error("account/rateLimits/read answered with no object");
  const byId = record(r.rateLimitsByLimitId);
  const snapshots: [string, Json][] = byId
    ? Object.entries(byId).flatMap(([k, v]) => (record(v) ? [[k, record(v)!] as [string, Json]] : []))
    : record(r.rateLimits) ? [["codex", record(r.rateLimits)!]] : [];
  const rows: NativeLimitRow[] = [];
  for (const [limitId, snap] of snapshots) {
    const name = oneLine(snap.limitName, 60) ?? oneLine(limitId, 60) ?? "Codex";
    for (const which of ["primary", "secondary"] as const) {
      const w = record(snap[which]);
      if (!w || typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) continue;
      const mins = typeof w.windowDurationMins === "number" && w.windowDurationMins > 0 ? w.windowDurationMins : undefined;
      const label = mins === undefined ? which : mins % 1440 === 0 ? `${mins / 1440} d` : mins % 60 === 0 ? `${mins / 60} h` : `${mins} min`;
      const resetAt = isoSeconds(w.resetsAt);
      rows.push({
        id: idOf(`${limitId}\u0000${which}`), title: oneLine(`${name}, ${label} window`, 120)!, scope: "profile", actions: [], unit: "percent",
        used: Math.min(100, Math.max(0, w.usedPercent)), limit: 100, ...(resetAt ? { resetAt } : {}),
      });
    }
  }
  return rows.sort(byTitle);
}

// ---- hooks --------------------------------------------------------------------------------------

const HOOK_SCOPE: Record<string, NativeScope> = {
  sessionFlags: "session", project: "project", user: "profile", system: "profile", plugin: "profile",
  mdm: "managed", cloudRequirements: "managed", cloudManagedConfig: "managed", legacyManagedConfigFile: "managed", legacyManagedConfigMdm: "managed",
};
const HANDLERS: Record<string, string> = { command: "Runs a command", mcpTool: "Calls an MCP tool", prompt: "Adds a prompt", agent: "Runs an agent" };
const TRUST: Record<string, string> = { managed: "managed", untrusted: "not trusted", trusted: "trusted", modified: "changed since it was trusted" };
// Codex 0.172.0 and 0.173.0 put omitted JSON hook sources in thread-level warnings, not errors.
const HOOK_JSON_PARSE_FAILURE = /^failed to parse (?:plugin )?hooks config /;

/** The hooks Codex runs on the seat's thread (`hooks/list`). A row names the event, what kind of
 *  handler it runs and whether it is trusted, never the command, its path or its arguments. A hook
 *  from a source this seat cannot place is left out. An omitted JSON source makes the read unavailable. */
export function hookRows(hooks: unknown, idOf: (native: string) => string): NativeHookRow[] {
  const rows: NativeHookRow[] = [];
  for (const entry of list(record(hooks)?.data, "hooks/list").map(record)) {
    const warnings = entry?.warnings;
    if (Array.isArray(warnings) && warnings.some(warning => typeof warning === "string" && HOOK_JSON_PARSE_FAILURE.test(warning))) {
      throw new Error("Codex did not load a complete hooks inventory");
    }
    for (const h of list(entry?.hooks ?? [], "hooks/list").map(record)) {
      const key = str(h?.key);
      const event = typeof h?.eventName === "string" && /^[^\s\p{C}]{1,80}$/u.test(h.eventName) ? h.eventName : undefined;
      if (!h || !key || !event) continue;
      const scope = h.isManaged === true ? "managed" : HOOK_SCOPE[String(h.source)];
      if (!scope) continue;
      const description = oneLine([HANDLERS[String(h.handlerType)], TRUST[String(h.trustStatus)]].filter(Boolean).join(", "), 240);
      rows.push({
        id: idOf(key), title: oneLine(`${event} hook`, 120)!, ...(description ? { description } : {}),
        scope, actions: [], event,
        ...(typeof h.enabled === "boolean" ? { enabled: h.enabled } : {}), editable: false,
      });
    }
  }
  return rows;
}

function byTitle(a: { title: string; id: string }, b: { title: string; id: string }): number {
  return a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
