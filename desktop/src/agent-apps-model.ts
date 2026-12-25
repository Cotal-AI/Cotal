/** What the Agent apps screen shows for each application, as plain data. No window or asset needed. */
import { DaemonRefusal } from "./model";

export type AgentAppState = "signed-in" | "installed" | "signed-out" | "auth-unknown" | "missing";
/** One status row of the app's setup provider; only rows marked `action: "connector"` count for this person's chats. */
export interface ChatRow { action?: "connector"; label: string; state: "ok" | "warn" | "error" | "off"; text: string }
export interface AgentApp {
  name: string; title: string; maker?: string; state: AgentAppState; version?: string;
  serviceReadiness?: "ready" | "pending-unconfirmed" | "pending-agents-running";
  selectedByUpdate?: true;
  pendingCodexUpdate?: string;
  missing?: string[]; install?: { source: string; needs?: string[] }; signIn?: true;
  /** Set only for a connector that is not Cotal's own: the npm package that declared the installer. */
  package?: string;
  /** The connector's own setup provider: its words and status rows. Absent when the connector declares none. */
  chats?: { title: string; explain?: string; rows?: ChatRow[]; setup?: true };
}
/** What the person started on one row, and how it went. */
export type Activity =
  | { kind: "installing" | "setting-up"; line?: string; url?: string; attempt?: number }
  /** `service` is the attempt the background service named on the sign-in's first frame, which a cancel names; `cancelling` is
   *  set once a cancel for it has been sent. */
  | { kind: "signing-in"; line?: string; url?: string; attempt?: number; service?: string; cancelling?: true }
  | { kind: "updating"; line?: string; attempt?: number }
  | { kind: "replace-required"; folder?: string }
  | { kind: "updated" }
  | { kind: "update-failed"; message: string; folder?: string; recovery?: "folder" | "check-again"; detail?: string }
  | { kind: "opening-recovery"; folder?: string }
  | { kind: "failed"; action: "install" | "sign-in" | "set-up-chats"; message: string; detail?: string };

const ORDER = ["claude", "codex", "opencode", "pi", "jcode", "hermes"];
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

export interface RowView {
  /** `installed`: only installation is known, since the connector declares no sign-in check. */
  tone: "ready" | "installed" | "warn" | "missing" | "busy" | "failed" | "off";
  status: string;
  line?: string;
  action?: { kind: "install" | "update" | "retry-update" | "sign-in" | "check-again" | "open-page" | "open-codex-folder" | "open-chats" | "set-up-chats"; label: string; primary?: boolean };
  /** A service sign-in the person can cancel: shown beside `action`, in the same place while the sign-in waits. */
  cancel?: true;
  detail?: string;
}

/** What one row says and offers. Pure, so every state is tested without a window. */
export function rowView(app: AgentApp, activity: Activity | undefined, platform: string): RowView {
  if (activity?.kind === "installing") return { tone: "busy", status: `Installing from ${app.install?.source ?? "its maker"}…`, ...(activity.line ? { line: activity.line } : {}) };
  if (activity?.kind === "updating") return { tone: "busy", status: codexUpdateStatus(activity.line), ...(activity.line ? { line: activity.line } : {}) };
  if (activity?.kind === "setting-up") return { tone: "busy", status: "Setting up chats…", line: activity.line ?? "Setting up chats…" };
  if (activity?.kind === "signing-in") return { tone: "busy", status: "Finish signing in in your browser", ...(activity.url ? { line: "If the page didn’t open, choose Open sign-in page." } : activity.line ? { line: activity.line } : {}), ...(activity.url ? { action: { kind: "open-page", label: "Open sign-in page" } } : {}), ...(activity.service ? { cancel: true } : {}) };
  if (activity?.kind === "replace-required") return { tone: "warn", status: "Update Codex lets OpenAI’s installer replace your older standalone Codex installation.", line: activity.folder, action: { kind: "update", label: "Update Codex" } };
  if (activity?.kind === "opening-recovery") return { tone: "busy", status: "Opening Windows…", line: activity.folder };
  if (activity?.kind === "update-failed") {
    const action = activity.recovery === "folder" ? { kind: "open-codex-folder", label: "Open folder" } as const
      : activity.recovery === "check-again" ? undefined : { kind: "retry-update", label: "Try again" } as const;
    return { tone: "failed", status: activity.message, line: activity.folder, ...(action ? { action } : {}), ...(activity.detail ? { detail: activity.detail } : {}) };
  }
  const version = app.version ? ` · version ${app.version}` : "";
  const selection = app.selectedByUpdate === true ? { line: "Cotal uses the standalone copy in the location chosen by Update Codex." } : {};
  if (activity?.kind === "updated") return { tone: app.state === "signed-in" ? "ready" : app.state === "installed" ? "installed" : "warn", status: "Codex is installed", ...selection, ...(app.state === "signed-out" ? { action: { kind: "sign-in", label: "Sign in" } } : {}) };
  if (activity?.kind === "failed" && activity.action === "set-up-chats") return { tone: "failed", status: `Couldn’t set up chats: ${activity.message}`, action: { kind: "set-up-chats", label: "Set up chats" }, ...(activity.detail ? { detail: activity.detail } : {}) };
  if (activity?.kind === "failed") return { tone: "failed", status: `${activity.action === "install" ? "Couldn’t install" : "Couldn’t sign in"}: ${activity.message}`, action: { kind: activity.action, label: "Try again" }, ...(activity.detail ? { detail: activity.detail } : {}) };
  if (app.name === "codex" && typeof app.pendingCodexUpdate === "string" && app.pendingCodexUpdate) return {
    tone: "warn", status: "Finish verifying the Codex update.", line: app.pendingCodexUpdate, action: { kind: "retry-update", label: "Try again" },
  };
  const chatsNow = chatsState(app);
  const chats = chatsNow !== undefined && chatsNow !== "set-up" && app.chats?.setup === true && (app.state === "signed-in" || app.state === "installed")
    ? { tail: chatsNow === "not-set-up" ? " · not set up for your chats" : chatsNow === "needs-attention" ? " · your chats need attention" : " · Cotal can't check your chats", action: { kind: "open-chats", label: "Set up chats…" } as const } : undefined;
  if (app.state === "signed-in") return { tone: "ready", status: `Signed in${version}${chats?.tail ?? ""}`, ...selection, ...(chats ? { action: chats.action } : {}) };
  if (app.state === "installed") return { tone: "installed", status: `${usesUv(app) ? "uv installed" : "Installed"}${version}${chats?.tail ?? ""}`, ...selection, ...(chats ? { action: chats.action } : {}) };
  if (app.state === "auth-unknown") return { tone: "warn", status: "Cotal couldn't check whether you're signed in.", ...selection, action: { kind: "check-again", label: "Check again" } };
  if (app.state === "signed-out") return { tone: "warn", status: `Installed${version}, not signed in`, ...selection, action: { kind: "sign-in", label: "Sign in", primary: true } };
  if (!app.install) return { tone: "off", status: SYSTEM_NAMES[platform] && app.maker ? `No installer for ${SYSTEM_NAMES[platform]}` : "Not installed" };
  if (app.install.needs?.length) return { tone: "off", status: `Needs ${new Intl.ListFormat("en", { type: "conjunction" }).format(app.install.needs)} installed first` };
  return { tone: "missing", status: `Not installed · ${installsFrom(app)}`, action: { kind: "install", label: "Install" } };
}

/** Why another app's action waits while `title`'s change of `kind` runs: the line a blocked row shows, and what a press on it says. */
export function busyReason(title: string, kind: "installing" | "updating" | "signing-in" | "setting-up" | "opening-recovery"): string {
  switch (kind) {
    case "installing": return `Waiting for ${title} to finish installing.`;
    case "signing-in": return `Waiting for ${title}'s sign-in to finish.`;
    case "setting-up": return `Waiting for ${title}'s chat setup to finish.`;
    case "updating": return "Waiting for the Codex update to finish.";
    case "opening-recovery": return "Waiting for Windows to open the Codex folder.";
  }
}

export function codexUpdateStatus(line?: string): string {
  if (!line) return "Checking Codex…";
  return line === "Verifying the updated Codex executable…" ? "Verifying Codex…" : "Updating Codex…";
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

/** Another copy of Cotal runs the service. The one next step is the Fix in Connection button, where
 *  Repair offers to move the service to this app, so this sentence names the copy and no other step. */
export function otherCopyMessage(owner: ServiceOwner, installed?: { title: string; uv: boolean }): string {
  const where = owner.kind === "app" ? "the Cotal app" : "a command-line install of Cotal";
  if (installed?.uv) return `uv is installed. Another copy of Cotal runs the background service (${where}), so this copy can't finish setting up Hermes.`;
  const blocked = installed ? `, so ${installed.title} can't be used yet.` : ". This copy can show your agent apps but can't change them.";
  return `${installed ? `${installed.title} is installed. ` : ""}Another copy of Cotal runs the background service (${where})${blocked}`;
}

export const unknownAppChange = "Cotal couldn’t confirm whether the app changed. Choose Check again to see its current status.";
export const appManagementRefusals: Partial<Record<string, AppManagement>> = {
  APP_OTHER_COPY: "other-copy", APP_VERSION_CONFLICT: "version-conflict", APP_OLDER_SERVICE: "older-service",
  APP_FOREGROUND: "foreground", APP_UNRECORDED_SERVICE: "unrecorded-service", APP_NO_USER_SERVICES: "no-user-services", APP_OWNER_CHECKING: "checking",
};
export type ServiceRefresh = { state: "refreshed" } | { state: "pending"; reason?: "agents-running" | "unconfirmed" };

/** `uv`: the official Hermes install, which installs only uv, so the sentence names uv. */
export function installedMessage(title: string, result: { serviceRefresh?: ServiceRefresh; pathAdded?: string }, signedIn = false, uv = false): string {
  const state = signedIn ? "signed in" : "installed";
  const subject = uv ? "uv is installed." : `${title} is ${state}.`;
  if (result.serviceRefresh?.state === "pending") return result.serviceRefresh.reason === "agents-running"
    ? uv ? `${subject} The background service can’t pick it up while agents are running.` : `${subject} Your spaces can use it once the running agents finish.`
    : `${subject} Cotal couldn't confirm that the background service can use it. Choose Check again.`;
  const done = uv ? subject : signedIn ? `${title} is ready.` : `${title} is installed.`;
  return result.pathAdded ? `${done} Cotal added its folder to PATH in ${result.pathAdded}.` : done;
}

/** Where Install downloads from, said before the click: the executables when they are not the app's
 *  own (Hermes installs uv), the installer's host, and the package of a connector that is not Cotal's. */
export function installsFrom(app: AgentApp): string {
  const own = !app.missing?.length || app.missing.every(command => command === app.name);
  const what = own ? "installs" : `installs ${new Intl.ListFormat("en", { type: "conjunction" }).format(app.missing!)}`;
  return `${what} from ${app.install?.source ?? "its maker"}${app.package ? ` · package ${app.package}` : ""}`;
}

/** The first https address a sign-in printed, which the person can open again if the browser did not. */
export function signInUrl(line: string): string | undefined {
  const match = /https:\/\/[^\s"'<>]+/.exec(line);
  return match ? match[0] : undefined;
}

/** The app that the no-app prompt offers to install: Claude Code when it can be installed here. Only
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

/** The refusal's first line, without the "Next:" line the panel shows apart. */
export function refusalMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const first = text.split("\n")[0]!.trim();
  return first ? first[0]!.toUpperCase() + first.slice(1) : "The operation could not finish";
}
