/** What the Agent apps screen shows for each application, as plain data. No window or asset needed. */
import { DaemonRefusal } from "./model.js";

export type AgentAppState = "signed-in" | "installed" | "signed-out" | "auth-unknown" | "missing";
/** One status row of the app's setup provider; only rows marked `action: "connector"` count for this person's chats. */
export interface ChatRow { action?: "connector"; label: string; state: "ok" | "warn" | "error" | "off"; text: string }
export interface AgentApp {
  name: string; title: string; maker?: string; state: AgentAppState; version?: string;
  serviceReadiness?: "ready" | "pending-unconfirmed" | "pending-agents-running";
  selectedByUpdate?: true;
  /** The command itself is not installed: this desktop app's own copy of it is used. */
  desktopApp?: string;
  pendingCodexUpdate?: string;
  missing?: string[]; install?: { source: string; needs?: string[] }; signIn?: true;
  /** Set only for a connector that is not Cotal's own: the npm package that declared the installer. */
  package?: string;
  /** The connector's own setup provider: its words and status rows. Absent when the connector declares none. */
  chats?: { title: string; explain?: string; rows?: ChatRow[]; setup?: true };
}
const ORDER = ["claude", "codex", "opencode", "pi", "jcode", "hermes"];
/** Where a maker offers its app when Cotal has no installer for this system. */
export const DOWNLOADS: Record<string, string> = {
  claude: "https://code.claude.com/docs/en/setup", codex: "https://developers.openai.com/codex/cli", opencode: "https://opencode.ai/docs/",
};
const SYSTEM_NAMES: Record<string, string> = { win32: "Windows", darwin: "macOS", linux: "Linux" };

/** Claude Code first, then the other official apps, then any other connector by name. */
export function orderedApps(apps: readonly AgentApp[]): AgentApp[] {
  const rank = (name: string) => { const at = ORDER.indexOf(name); return at < 0 ? ORDER.length : at; };
  return [...apps].sort((a, b) => rank(a.name) - rank(b.name) || a.title.localeCompare(b.title));
}

export function parseApps(result: Record<string, unknown>): AgentApp[] {
  if (!Array.isArray(result.apps)) throw new Error("The agent app list is unsupported.");
  return result.apps.map(raw => {
    const app = raw as AgentApp;
    if (!app || typeof app.name !== "string" || typeof app.title !== "string" || !["signed-in", "installed", "signed-out", "auth-unknown", "missing"].includes(app.state)) throw new Error("The agent app list is unsupported.");
    return app.state === "installed" && app.signIn === true ? { ...app, state: "auth-unknown" } : app;
  });
}

/** Cotal's own Hermes connector checks and versions uv, which sets Hermes up when an agent starts. Only Cotal's own
 *  connector has no package field, so a connector merely named Hermes is not it. */
export const usesUv = (app: AgentApp) => app.name === "hermes" && !app.package;

/** What the provider's marked rows say about this person's chats: all ok is set up, all off is not set up, any warning or error or a
 *  mix of ok and off needs attention, and no marked row is unknown. Unmarked rows are diagnostics and never decide. Undefined when the
 *  app has no setup provider or is not installed. */
export function chatsState(app: AgentApp): "set-up" | "not-set-up" | "needs-attention" | "unknown" | undefined {
  if (!app.chats || app.state === "missing") return undefined;
  const rows = (Array.isArray(app.chats.rows) ? app.chats.rows : []).filter(row => row?.action === "connector");
  if (rows.length === 0) return "unknown";
  if (rows.every(row => row.state === "ok")) return "set-up";
  if (rows.every(row => row.state === "off")) return "not-set-up";
  return "needs-attention";
}

export interface AppStatus {
  /** `installed`: only that is known, since the connector declares no sign-in check. */
  tone: "ready" | "installed" | "warn" | "missing" | "off";
  text: string;
  /** What else to know before choosing the button. */
  note?: string;
  action?: { kind: "install" | "replace" | "download" | "sign-in" | "check" | "chats"; label: string };
}

/** What a row says when nothing runs on it. `replace` is the older Codex folder its installer would write over. */
export function appStatus(app: AgentApp, platform: string, replace?: string): AppStatus {
  const version = app.version ? `, version ${app.version}` : "";
  if (replace !== undefined || app.pendingCodexUpdate) return {
    tone: "warn", text: replace === undefined ? "The Codex update isn't finished." : "OpenAI’s installer replaces your older Codex installation.",
    note: replace || app.pendingCodexUpdate, action: { kind: "replace", label: "Update Codex" },
  };
  const chats = chatsState(app), open = app.chats?.setup === true && chats !== undefined && chats !== "set-up";
  const more: Pick<AppStatus, "note" | "action"> = open ? {
    note: chats === "not-set-up" ? "Not set up for the chats you open yourself." : chats === "needs-attention" ? "Its setup for your own chats needs attention." : "Cotal can't check its setup for your own chats.",
    action: { kind: "chats", label: "Set up chats" },
  } : {};
  const from = app.desktopApp ? `Comes with the ${app.desktopApp} app${version}` : `Installed${version}`;
  switch (app.state) {
    case "signed-in": return { tone: "ready", text: app.desktopApp ? `${from}, signed in` : `Signed in${version}`, ...more };
    case "installed": return { tone: "installed", text: usesUv(app) ? `uv is installed${version}` : from, ...more };
    case "auth-unknown": return { tone: "warn", text: "Cotal couldn't check whether you're signed in.", action: { kind: "check", label: "Check again" } };
    // ChatGPT shares its sign-in with Codex. Claude's app keeps its own.
    case "signed-out": return { tone: "warn", text: `${from}, not signed in`, ...(app.desktopApp === "Claude" ? { note: "The Claude app keeps its own sign-in, so sign in here once." } : {}), action: { kind: "sign-in", label: "Sign in" } };
  }
  if (!app.install) {
    const system = SYSTEM_NAMES[platform], page = !app.package && DOWNLOADS[app.name];
    return { tone: "off", text: "Not installed", ...(system ? { note: `Cotal can’t install it on ${system}. Install it yourself, then check again.` } : {}), ...(page ? { action: { kind: "download", label: "Open download page" } } : {}) };
  }
  if (app.install.needs?.length) return { tone: "off", text: "Not installed", note: `Install ${new Intl.ListFormat("en", { type: "conjunction" }).format(app.install.needs)} first.` };
  return { tone: "missing", text: "Not installed", note: `Cotal ${installsFrom(app)}.`, action: { kind: "install", label: "Install" } };
}

/** What the app says once an install finished, and again once the sign-in that follows it finished, so
 *  a background service that has not picked the app up yet is still said, with its reason. */
export const appManagementMessages = {
  "other-copy": "Another copy of Cotal runs the background service on this computer, so this one can show your agent apps but can't change them.",
  "version-conflict": "The app and the background service are different versions.",
  "older-service": "This background service is too old to manage agent apps here.",
  foreground: "Cotal is running without an installed background service. This app can show your agent apps, but it can’t change them.",
  "unrecorded-service": "There's a background service on this computer that this copy of Cotal can't verify. It won't change your agent apps.",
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
  if (installed?.uv) return `uv is installed. Another copy of Cotal runs the background service (${where}), so this copy can't finish setting up Hermes.`;
  const blocked = installed ? `, so ${installed.title} can't be used yet.` : ". This copy can show your agent apps but can't change them.";
  return `${installed ? `${installed.title} is installed. ` : ""}Another copy of Cotal runs the background service (${where})${blocked}`;
}

export const appManagementRefusals: Partial<Record<string, AppManagement>> = {
  APP_OTHER_COPY: "other-copy", APP_VERSION_CONFLICT: "version-conflict", APP_OLDER_SERVICE: "older-service",
  APP_FOREGROUND: "foreground", APP_UNRECORDED_SERVICE: "unrecorded-service", APP_NO_USER_SERVICES: "no-user-services", APP_OWNER_CHECKING: "checking",
};
export type ServiceRefresh = { state: "refreshed" } | { state: "pending"; reason?: "agents-running" | "unconfirmed" | "apps-changing" };

/** `uv`: the official Hermes install, which installs only uv, so the sentence names uv. */
export function installedMessage(title: string, result: { serviceRefresh?: ServiceRefresh; pathAdded?: string }, signedIn = false, uv = false): string {
  const state = signedIn ? "signed in" : "installed";
  const subject = uv ? "uv is installed." : `${title} is ${state}.`;
  if (result.serviceRefresh?.state === "pending") return result.serviceRefresh.reason === "agents-running"
    ? uv ? `${subject} The background service can’t pick it up while agents are running.` : `${subject} Your spaces can use it once the running agents finish.`
    : result.serviceRefresh.reason === "apps-changing" ? `${subject} Your spaces can use it once the other installs finish.`
    : `${subject} Cotal couldn't confirm that the background service can use it. Choose Check again.`;
  const done = uv ? subject : signedIn ? `${title} is ready.` : `${title} is installed.`;
  return result.pathAdded ? `${done} Cotal added its folder to PATH in ${result.pathAdded}.` : done;
}

/** Where Install downloads from, said before the click: the executables when they are not the app's
 *  own (Hermes installs uv), the installer's host, and the package of a connector that is not Cotal's. */
export function installsFrom(app: AgentApp): string {
  const own = !app.missing?.length || app.missing.every(command => command === app.name);
  const what = own ? "installs" : `installs ${new Intl.ListFormat("en", { type: "conjunction" }).format(app.missing!)}`;
  return `${what} from ${app.install?.source ?? "its maker"}${app.package ? ` (package ${app.package})` : ""}`;
}

/** The first https address a sign-in printed, which the person can open again if the browser did not. */
export function signInUrl(line: string): string | undefined {
  const match = /https:\/\/[^\s"'<>]+/.exec(line);
  return match ? match[0] : undefined;
}

/** The app offered first when none is installed: Claude Code when it can be installed here. Only
 *  Cotal's own connectors are offered there; any other installs from its row, which names its package. */
export function suggestedApp(apps: readonly AgentApp[]): AgentApp | undefined {
  return orderedApps(apps).find(app => app.state === "missing" && app.install && !app.install.needs?.length && !app.package);
}

/** The detail a refusal carries for the Details disclosure: the installer's last lines. */
export function refusalDetail(error: unknown): string | undefined {
  if (!(error instanceof DaemonRefusal)) return undefined;
  const detail = error.detail as unknown;
  return typeof detail === "string" && detail.trim() ? detail : undefined;
}
