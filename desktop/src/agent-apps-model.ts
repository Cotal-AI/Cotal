/** What the Agent apps screen shows for each application, as plain data. No window or asset needed. */
import { DaemonRefusal } from "./model.js";

export type AgentAppState = "signed-in" | "installed" | "signed-out" | "auth-unknown" | "missing";
/** One status row of the app's setup provider; only rows marked `action: "connector"` count for this person's chats. */
export interface ChatRow { action?: "connector"; label: string; state: "ok" | "warn" | "error" | "off"; text: string }
export interface AgentApp {
  name: string; title: string; maker?: string; state: AgentAppState; version?: string;
  selectedByUpdate?: true;
  pendingCodexUpdate?: string;
  /** No agent of this kind can start in a space on this system: never, or only in a terminal that the person starts it in. */
  unmanaged?: "never" | "terminal";
  /** The desktop app whose own copy Cotal uses, where this one isn't installed by itself. With `unread`, the one that may have it. */
  desktopApp?: string;
  /** Why Cotal can't tell whether that copy is there: what of the desktop app's folder can't be read. */
  unread?: string;
  /** What keeps its agents from starting on this computer. With `setting` or `command` that is certain, and otherwise the reason alone tells.
   *  An administrator can run `command` to take it away and `undo` to have it back. */
  obstacle?: { reason: string; setting?: "windows-developer-mode"; command?: { run: string; effect: string; undo: string } };
  missing?: string[]; install?: { source: string; needs?: string[] }; signIn?: true;
  signOut?: true;
  update?: true;
  remove?: true;
  /** This copy changed since Cotal installed it. An update here brings Remove back. */
  removeAfterUpdate?: true;
  /** Set only for a connector that is not Cotal's own: the npm package that declared the installer. */
  package?: string;
  /** The connector's own setup provider: its words and status rows. Absent when the connector declares none. */
  chats?: { title: string; explain?: string; rows?: ChatRow[]; setup?: true };
}
/** An agent that runs with an app's sign-in, by the space it is in and the id of its run. */
export interface SignInAgent { readonly space: string; readonly lifecycleUid: string }
/** What the service found after a sign-out: what still has the sign-in, and the agents that may keep what they already read. */
export interface SignOutResult { readonly remaining: readonly string[]; readonly running: readonly SignInAgent[]; readonly inventoryUnknown: boolean; readonly inventoryNotice?: string }
const ORDER = ["claude", "codex", "opencode", "pi", "jcode", "hermes"];
/** Where a maker offers its app when Cotal has no installer for this system. */
export const DOWNLOADS: Record<string, string> = {
  claude: "https://code.claude.com/docs/en/setup", codex: "https://developers.openai.com/codex/cli", opencode: "https://opencode.ai/docs/",
};
const SYSTEM_NAMES: Record<string, string> = { win32: "Windows", darwin: "macOS", linux: "Linux" };
const systemName = (platform: string) => SYSTEM_NAMES[platform] ?? "this system";

/** Claude Code first, then the other official apps, then any other connector by name. */
export function orderedApps(apps: readonly AgentApp[]): AgentApp[] {
  const rank = (name: string) => { const at = ORDER.indexOf(name); return at < 0 ? ORDER.length : at; };
  return [...apps].sort((a, b) => rank(a.name) - rank(b.name) || a.title.localeCompare(b.title));
}

/** OpenCode's own uninstaller can leave its program behind, so no removal is offered for Cotal's own OpenCode connector. */
function offered(app: AgentApp): AgentApp {
  if (app.name !== "opencode" || app.package) return app;
  const { remove: _remove, removeAfterUpdate: _afterUpdate, ...kept } = app;
  return kept;
}

export function parseApps(result: Record<string, unknown>): AgentApp[] {
  if (!Array.isArray(result.apps)) throw new Error("The agent app list is unsupported.");
  return result.apps.map(raw => {
    const app = raw as AgentApp;
    if (!app || typeof app.name !== "string" || typeof app.title !== "string" || !["signed-in", "installed", "signed-out", "auth-unknown", "missing"].includes(app.state)) throw new Error("The agent app list is unsupported.");
    return offered(app.state === "installed" && app.signIn === true ? { ...app, state: "auth-unknown" } : app);
  });
}

/** Cotal's own Hermes connector checks and versions uv, which sets Hermes up when an agent starts. Only Cotal's own
 *  connector has no package field, so a connector merely named Hermes is not it. */
export const usesUv = (app: AgentApp) => app.name === "hermes" && !app.package;

/** The rows in which the provider says how this person's own chats stand. */
const ownChatRows = (app: AgentApp): readonly ChatRow[] => (Array.isArray(app.chats?.rows) ? app.chats.rows : []).filter(row => row?.action === "connector");

/** What the provider's marked rows say about this person's chats: all ok is set up, all off is not set up, any warning or error or a
 *  mix of ok and off needs attention, and no marked row is unknown. Unmarked rows are diagnostics and never decide. Undefined when the
 *  app has no setup provider or is not installed. */
export function chatsState(app: AgentApp): "set-up" | "not-set-up" | "needs-attention" | "unknown" | undefined {
  if (!app.chats || app.state === "missing") return undefined;
  const rows = ownChatRows(app);
  if (rows.length === 0) return "unknown";
  if (rows.every(row => row.state === "ok")) return "set-up";
  if (rows.every(row => row.state === "off")) return "not-set-up";
  return "needs-attention";
}

const OWN_CHATS = {
  "set-up": "Cotal is set up in the chats you open yourself.",
  "not-set-up": "Cotal isn't set up in the chats you open yourself.",
  "needs-attention": "Cotal's setup in the chats you open yourself needs attention.",
  unknown: "Cotal can't tell whether it's set up in the chats you open yourself.",
} as const;

export interface AppStatus {
  /** `installed`: only that is known, since the connector declares no sign-in check. */
  tone: "ready" | "installed" | "warn" | "missing" | "off";
  text: string;
  /** Which copy Cotal uses, where that isn't plain, or why it can't tell whether there is one. */
  copy?: string;
  /** What keeps its agents from starting on this computer, for sure or maybe. */
  obstacle?: AgentApp["obstacle"];
  /** What else to know before choosing the button. */
  note?: string;
  action?: { kind: "install" | "replace" | "download" | "sign-in" | "check" | "chats"; label: string };
}

/** What a row says when nothing runs on it. `replace` is the older Codex folder its installer would write over. Another Codex that turns up
 *  makes that question needless, unless the person had already said yes to it (`agreed`) and it didn't work. */
export function appStatus(app: AgentApp, platform: string, replace?: string, agreed = false): AppStatus {
  // Installing it here would lead nowhere, so nothing is offered, also where it is installed.
  if (app.unmanaged) return { tone: "off", text: app.unmanaged === "terminal" ? `On ${systemName(platform)}, Cotal can't start ${app.title} agents. Start them yourself in a terminal.` : `Cotal can't run ${app.title} agents on ${systemName(platform)}. The other apps in this list don't need it.` };
  const version = app.version ? `, version ${app.version}` : "";
  // The person already agreed to this one. Trying again only checks the new copy where the installer had put it in place.
  if (app.pendingCodexUpdate) return { tone: "warn", text: "The Codex update isn't finished.", note: app.pendingCodexUpdate, action: { kind: "replace", label: "Try again" } };
  if (replace !== undefined && (app.state === "missing" || agreed)) return { tone: "warn", text: "OpenAI’s installer replaces your older Codex installation.", note: replace, action: { kind: "replace", label: "Update Codex" } };
  const copy = app.selectedByUpdate === true ? { copy: "Cotal uses the standalone copy in the location chosen by Update Codex." }
    : app.desktopApp ? { copy: `Cotal uses the copy inside the ${app.desktopApp} desktop app.` } : {};
  // How the person's own chats stand is said for every app that has such a setup. The button is there only where the setup can run.
  // That Cotal can't tell is worth a line only beside that button.
  const chats = chatsState(app), own = chats && chats !== "unknown" ? { note: OWN_CHATS[chats] } : {};
  const more: Pick<AppStatus, "note" | "action"> = app.chats?.setup === true && chats && chats !== "set-up" ? { note: OWN_CHATS[chats], action: { kind: "chats", label: "Set up chats" } } : own;
  // The one setting the row can lead to is a page of Windows, and a command is shown to be copied. Anything else is told by its reason alone.
  const known = platform === "win32" && app.obstacle?.setting === "windows-developer-mode" || app.obstacle?.command !== undefined;
  const obstacle = app.obstacle && !known ? { reason: app.obstacle.reason } : app.obstacle, stands = { ...copy, ...(obstacle ? { obstacle } : {}) };
  switch (app.state) {
    // A sign-in that its agents can't use, or that nobody could check for them, isn't ready.
    case "signed-in": return { tone: known ? "warn" : obstacle ? "installed" : "ready", text: `Signed in${version}`, ...stands, ...more };
    case "installed": return { tone: known ? "warn" : "installed", text: `${usesUv(app) ? "uv is installed" : "Installed"}${version}`, ...stands, ...more };
    case "auth-unknown": return { tone: "warn", text: `Installed${version}. Cotal couldn't check whether you're signed in.`, ...stands, ...own, action: { kind: "check", label: "Check again" } };
    case "signed-out": return { tone: "warn", text: `Installed${version}, not signed in`, ...stands, ...own, action: { kind: "sign-in", label: "Sign in" } };
  }
  // It may be there, so the row doesn't say that it isn't. Installing it helps all the same: an installed one is used first.
  const unread = app.unread ? { tone: "warn" as const, text: "Cotal can't tell whether it's installed.", copy: `The ${app.desktopApp ?? "Claude"} desktop app may bring it, but ${app.unread}.` } : {};
  if (!app.install) {
    const system = SYSTEM_NAMES[platform], page = !app.package && DOWNLOADS[app.name];
    return { tone: "off", text: "Not installed", ...unread, ...(system ? { note: `Cotal can’t install it on ${system}. Install it yourself, then check again.` } : {}), ...(page ? { action: { kind: "download", label: "Open download page" } } : {}) };
  }
  if (app.install.needs?.length) return { tone: "off", text: "Not installed", ...unread, note: `Install ${new Intl.ListFormat("en", { type: "conjunction" }).format(app.install.needs)} first.` };
  return { tone: "missing", text: "Not installed", ...unread, note: `Cotal ${installsFrom(app)}.`, action: { kind: "install", label: "Install" } };
}

/** Who runs the background service, where that is not this copy of Cotal, and what it means for the apps. */
export const appManagementMessages = {
  "other-copy": "Another copy of Cotal runs the background service on this computer. You can install agent apps here. If your spaces don't find a new one, choose Use this app.",
  "version-conflict": "The app and the background service are different versions. Restart the background service, and your spaces can use what you install here.",
  "older-service": "The background service is older than this app. Restart it, and your spaces can use what you install here.",
  foreground: "Cotal is running without an installed background service. You can install agent apps here. If your spaces don't find a new one, start Cotal again where you started it.",
  "unrecorded-service": "There's a background service on this computer that this copy of Cotal can't verify. You can install agent apps here, but Cotal can't tell whether your spaces find them.",
  "no-user-services": "Cotal can't reach this Linux session's user services. Open Cotal from a desktop session, then choose Check again.",
  checking: "Checking the background service…",
} as const;

export type AppManagement = "service" | "local" | keyof typeof appManagementMessages;
export type ServiceOwner = { kind: "app" | "cli" };
export function serviceOwnerOf(value: unknown): ServiceOwner | undefined {
  const kind = (value as Partial<ServiceOwner> | null | undefined)?.kind;
  return kind === "app" || kind === "cli" ? { kind } : undefined;
}

/** Another copy of Cotal runs the service. The one next step is the
 *  Use this app button beside this sentence, so it names the copy and no other step. */
export function otherCopyMessage(owner: ServiceOwner, installed?: { title: string; uv: boolean }): string {
  const where = owner.kind === "app" ? "the Cotal app" : "a command-line install of Cotal";
  const [said, one] = !installed ? ["", "a new one"] : installed.uv ? ["uv is installed. ", "Hermes"] : [`${installed.title} is installed. `, "it"];
  return `${said}Another copy of Cotal runs the background service (${where}). ${installed ? "" : "You can install agent apps here. "}If your spaces don't find ${one}, choose Use this app.`;
}

export const appManagementRefusals: Partial<Record<string, AppManagement>> = {
  APP_OTHER_COPY: "other-copy", APP_VERSION_CONFLICT: "version-conflict", APP_OLDER_SERVICE: "older-service",
  APP_FOREGROUND: "foreground", APP_UNRECORDED_SERVICE: "unrecorded-service", APP_NO_USER_SERVICES: "no-user-services", APP_OWNER_CHECKING: "checking",
};
/** Why the background service can't use every app that is installed yet. */
export type PickupWait = "agents-running" | "unconfirmed" | "apps-changing";
/** What the service said about finding the apps. Nothing where it didn't say. */
export function pickupOf(value: unknown): { readonly wait?: PickupWait } | undefined {
  const { state, reason } = (value ?? {}) as { state?: unknown; reason?: unknown };
  if (state === "refreshed") return {};
  return state === "pending" ? { wait: reason === "agents-running" || reason === "apps-changing" ? reason : "unconfirmed" } : undefined;
}

/** What a change to an app ended with. What the row says about it is worked out anew from what is known now. */
export interface Done {
  readonly did: "installed" | "updated" | "signed in" | "chats" | "maintenance-update" | "removed";
  readonly version?: string;
  /** The file that its folder was added to PATH in. */
  readonly pathAdded?: string;
  /** The space that the person's chats were set up for. */
  readonly space?: string;
  /** The service said that it can use the app, after the install or later. */
  readonly found?: boolean;
}

/** What a row says for as long as the app stays what it was when the change ended. */
export function finishedMessage(app: AgentApp, { did, pathAdded, space, found, version }: Done, { management, owner, wait }: { management?: AppManagement; owner?: ServiceOwner; wait?: PickupWait } = {}): string {
  const { title } = app, uv = usesUv(app);
  if (did === "maintenance-update") return `${title} is now at version ${version}.`;
  if (did === "removed") return `${title} was removed from this computer.`;
  // The setup's own rows say that it is there. Whether the space lets those chats in shows only in one of them.
  if (did === "chats") return `${title} is set up for your chats.${space ? ` Open a new chat to see whether it reaches ${space}.` : ""}`;
  if (did !== "signed in" && management === "other-copy" && owner) return otherCopyMessage(owner, { title, uv });
  const said = uv ? "uv is installed." : `${title} is ${did}.`, path = pathAdded ? ` Cotal added its folder to ${pathAdded === "your user PATH" ? pathAdded : `PATH in ${pathAdded}`}.` : "";
  // Its row says what is in the way of its agents, so nothing is promised here.
  if (app.obstacle) return `${said}${path}`;
  const waits = management === "service" ? wait : undefined;
  if (waits === "agents-running") return `${said} ${uv ? "The background service can’t pick it up while agents are running." : "Your spaces can use it once the running agents finish."}${path}`;
  if (waits === "apps-changing") return `${said} Your spaces can use it once Cotal is done with the other agent apps.${path}`;
  if (waits) return `${said} Cotal couldn't confirm that the background service can use it. Choose Check again.${path}`;
  // A sign-in shows the account and not the service, so only what this app's own service said of the app can add that it is ready.
  return `${did === "signed in" && (management === "local" || management === "service" && found) ? `${title} is ready.` : said}${path}`;
}

/** Where Install downloads from, said before the click: the executables when they are not the app's
 *  own (Hermes installs uv), the installer's host, and the package of a connector that is not Cotal's. */
export function installsFrom(app: AgentApp): string {
  const own = !app.missing?.length || app.missing.every(command => command === app.name);
  const what = own ? "installs" : `installs ${new Intl.ListFormat("en", { type: "conjunction" }).format(app.missing!)}`;
  return `${what} from ${app.install?.source ?? "its maker"}${app.package ? ` (package ${app.package})` : ""}`;
}

/** What an installer says, without the pictures some put in it: emoji, ticks, bars and spinners. The first emoji a window draws makes Windows
 *  load its emoji font, and the window stands still for up to a second meanwhile. */
export function installerLine(line: string): string {
  return line.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{221A}\u{2500}-\u{259F}\u{2800}-\u{28FF}]+/gu, " ").replace(/\s+/g, " ").trim();
}

/** The first https address a sign-in printed, which the person can open again if the browser did not. */
export function signInUrl(line: string): string | undefined {
  const match = /https:\/\/[^\s"'<>]+/.exec(line);
  return match ? match[0] : undefined;
}

/** The app offered first when none is installed: Claude Code when it can be installed here. Only
 *  Cotal's own connectors are offered there; any other installs from its row, which names its package. */
export function suggestedApp(apps: readonly AgentApp[]): AgentApp | undefined {
  return orderedApps(apps).find(app => app.state === "missing" && !app.unmanaged && app.install && !app.install.needs?.length && !app.package);
}

/** The detail a refusal carries for the Details disclosure: the installer's last lines, by themselves or beside what else it says. */
export function refusalDetail(error: unknown): string | undefined {
  if (!(error instanceof DaemonRefusal)) return undefined;
  const said = error.detail as unknown, detail = said && typeof said === "object" ? (said as { output?: unknown }).output : said;
  return typeof detail === "string" && detail.trim() ? detail : undefined;
}
