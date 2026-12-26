import type { SurfaceState, SurfaceWord } from "./model.js";
import { SPACE_ACCESS_ACTION_REFUSAL } from "../../bin/daemon/account-state.js";

// Every word and sentence the main screen, the tray and a space row show for Working, Reconnecting and Needs you
// lives in this file, so the wording can be changed in one edit.

export const SURFACE_DOT: Record<SurfaceWord, "ok" | "waiting" | "problem"> = { Working: "ok", Reconnecting: "waiting", "Needs you": "problem" };

/** What the question before removing a space says. */
export const REMOVAL_QUESTION = {
  title: (space: string): string => `Remove ${space} from this computer?`,
  checking: "Checking which agents are running…",
  none: "No agents are running from this space.",
  unknown: "Cotal couldn't check which agents are running. Any that are running from this space stop.",
  changed: "The running agents changed. Check the list again.",
  older: "Cotal can't show which agents stop until its background service restarts. Restart it, then remove the space again. Nothing was stopped or removed.",
} as const;

/** What the question before removing every space of one account says. */
export const ACCOUNT_SPACES_QUESTION = {
  title: (host: string): string => `Remove your spaces at ${host} from this computer?`,
  text: "They can't run agents here any more. You stay signed in, and the computer stays in your dashboard. If you add a space again later, its owner is asked to approve this computer again.",
  none: (host: string): string => `None of your spaces at ${host} is on this computer.`,
  moved: "One of these spaces belongs to another account by now, so Cotal stopped there.",
} as const;

/** What the question before moving a space from another sign-in on this computer says. */
export const MOVE_QUESTION = {
  title: (space: string, to?: string): string => `Move ${space} to ${to ? `your account at ${to}` : "the account you're signed in with"}?`,
  text: (holder: string): string => `It's set up with a sign-in at ${holder} on this computer. After the move, that sign-in can't connect it here any more.`,
  changed: "This changed in the meantime, and nothing was moved.",
} as const;

/** What the question says before a space is added once more, while nobody knows whether the first time worked. */
export const ADD_QUESTION = {
  title: (space: string): string => `Add ${space} once more?`,
  text: "The background service doesn't show it on this computer. What you started before may still be on its way.",
} as const;

/** What a space still misses before it can show this computer's status. Agents run there without it. */
export function sharingCopy(state: string): string {
  switch (state) {
    case "connected": return "";
    case "approval-pending": return "Sharing computer status needs owner approval.";
    case "registering": case "connecting": return "The space was still registering this computer when you added it, so its status may take a while to show there.";
    case "refused": case "account-mismatch": case "conflict": case "ended": return "The space didn't accept this computer's registration, so it can't show this computer's status.";
    default: return "This computer isn't registered in the space yet, so the space can't show its status.";
  }
}

/** The same for a space whose own service was asked. One that has no such service, or that can't say now, has nothing to add. */
export const sharingNote = (state: string): string => ["unsupported", "unavailable", "local-state-error"].includes(state) ? "" : sharingCopy(state);

export const CONNECTION_COPY = {
  offline: { title: "No internet connection", description: "Cotal reconnects by itself when this computer is back online.", icon: "offline" },
  unreachable: { title: "Can't reach your space", description: "Cotal reconnects by itself when the space answers again.", icon: "warning" },
} as const;

export type SurfaceCause = "checking" | "connected" | "no-app" | "apps-failed" | "no-space" | "account-only" | "starting" | "offline" | "unreachable" | "service-unreachable" | "service-starting" | "updating" | "update-failed"
  | "service-silent" | "service-not-running" | "disk-full" | "accounts-unread" | "sign-in" | "computer-removed" | "stopped" | "not-set-up" | "signed-out" | "spaces-need-you" | "needs-fix";

const KEEPS_TRYING = "Cotal keeps trying by itself.";

/** The word, the title, the sentence under it, and the part of the title that is marked. */
export const SURFACE_COPY: Record<SurfaceCause, { word: SurfaceWord; title: string; description: string; mark?: string }> = {
  connected: { word: "Working", title: "This computer is connected", description: "Your spaces can use the agent apps on this computer.", mark: "connected" },
  checking: { word: "Reconnecting", title: "Checking this computer", description: "Asking the background service how it is doing." },
  "no-app": { word: "Needs you", title: "Install an agent app", description: "Your spaces are connected. They need an agent app on this computer, like Claude Code or Codex, before they can run agents here.", mark: "agent app" },
  "apps-failed": { word: "Needs you", title: "Cotal couldn't get an agent app ready", description: "Your spaces are connected, but no agent can run here yet. Choose Try again on the space below.", mark: "agent app" },
  "no-space": { word: "Working", title: "No space is using this computer", description: "Add a space below, and it can run agents here." },
  "account-only": { word: "Working", title: "This computer is connected to your account", description: "Add a space below, and it can run agents here.", mark: "connected" },
  updating: { word: "Working", title: "Cotal is updating", description: "Checking the background service…" },
  starting: { word: "Reconnecting", title: "This computer is starting", description: "It connects by itself once the spaces are ready.", mark: "starting" },
  offline: { word: "Reconnecting", ...CONNECTION_COPY.offline, mark: CONNECTION_COPY.offline.title },
  unreachable: { word: "Reconnecting", ...CONNECTION_COPY.unreachable, mark: "Can't reach" },
  "service-unreachable": { word: "Reconnecting", title: "The background service is restarting", description: "Cotal reconnects by itself.", mark: "restarting" },
  "service-starting": { word: "Reconnecting", title: "The background service is starting", description: "Cotal reconnects by itself.", mark: "starting" },
  "service-silent": { word: "Needs you", title: "Can't reach the background service", description: "It has not answered for a while. Restart it to use this computer from your spaces again.", mark: "Can't reach" },
  "service-not-running": { word: "Needs you", title: "The background service isn't running", description: "It stopped and didn't start again by itself. Start it to use this computer from your spaces again.", mark: "isn't running" },
  "update-failed": { word: "Needs you", title: "Cotal couldn't finish updating", description: "Restart the background service to finish it." },
  "disk-full": { word: "Needs you", title: "Your disk is full", description: "Free up space on this computer. Cotal continues by itself once there is room.", mark: "disk is full" },
  "accounts-unread": { word: "Needs you", title: "Cotal can't read your saved accounts", description: "Cotal couldn't read the accounts saved on this computer.", mark: "can't read" },
  "sign-in": { word: "Needs you", title: "Sign in to keep this computer connected", description: "Approve this computer in your browser to keep managing its spaces.", mark: "Sign in" },
  "computer-removed": { word: "Needs you", title: "Sign in to keep this computer connected", description: "This computer was removed from your account. Sign in to add it back.", mark: "Sign in" },
  stopped: { word: "Needs you", title: "The background service is stopped", description: "Start it to manage agents on this computer.", mark: "stopped" },
  "not-set-up": { word: "Needs you", title: "Connect this computer", description: "Sign in, and your spaces can run agents on this computer." },
  "signed-out": { word: "Needs you", title: "You signed out", description: "Sign in to use this computer from your spaces again." },
  "spaces-need-you": { word: "Needs you", title: "Can't connect to your spaces", description: "Each space below shows what happened." },
  "needs-fix": { word: "Needs you", title: "The background service needs you", description: "It can't run your agents until this is settled.", mark: "needs you" },
};

export function surfaceOf(cause: SurfaceCause): SurfaceState {
  const { word, title, description } = SURFACE_COPY[cause];
  return { word, dot: SURFACE_DOT[word], title, description, cause };
}

/** The title when spaces need the person: `working` says a space beside them is connected. */
export function spacesNeedYouTitle(count: number, working: boolean): string {
  if (!working) return SURFACE_COPY["spaces-need-you"].title;
  return count === 1 ? "Can't connect to one of your spaces" : `Can't connect to ${count} of your spaces`;
}

/** The sentence when no space can run agents for want of an agent app, and not all of them are connected either. */
export const NOT_ALL_CONNECTED = {
  "no-app": "Your spaces need an agent app on this computer, like Claude Code or Codex, before they can run agents here. Each space below shows how it stands.",
  "apps-failed": "No agent can run here yet. Each space below shows how it stands.",
} as const;

/** The title when some spaces are not connected yet and the others are. */
export const WAITING_TITLE = {
  unreachable: (count: number): string => count === 1 ? "Can't reach one of your spaces" : `Can't reach ${count} of your spaces`,
  starting: (count: number): string => count === 1 ? "One of your spaces isn't connected yet" : `${count} of your spaces aren't connected yet`,
} as const;

/** What a space row says, by the sentence the row's state or saved refusal gives it. */
export const ROW_COPY = {
  spaceAccessUnconfirmed: "Cotal couldn't confirm this computer's access to this space. Your agents there keep running. Cotal keeps trying.",
  spaceOwnerMustAllow: "The space owner needs to allow this computer to start agents in this space. When they have, choose Check again.",
  starting: `Starting this space. ${KEEPS_TRYING}`,
  keepsStopping: `This space's agent host keeps stopping while it starts. ${KEEPS_TRYING}`,
  cantStartYet: `Cotal can't start this space's agent host yet. ${KEEPS_TRYING}`,
  unreachable: `Can't reach this space. ${KEEPS_TRYING}`,
  removeRefused: `Couldn't remove this space from this computer. ${KEEPS_TRYING}`,
  removeStopFailed: "Couldn't remove this space from this computer.",
  ownerWaiting: "Waiting for the space owner to approve this computer.",
  updatingConnected: "Cotal is updating. This space is connected.",
  updatingSpace: "Cotal is updating this space. It connects again by itself.",
  connected: "Connected to this space.",
  removed: "Not on this computer.",
  leaving: "This space is being removed from this computer.",
  unlisted: "The background service doesn't say whether this space is on this computer. Restart it to find out.",
  unnamedHost: "Connected. This computer isn't known in the space yet, so no agent can start here.",
  unsaidApps: "Connected. The agent host hasn't said which agent apps it can use.",
  notStarted: "This space didn't start.",
  noApp: "Connected. Install an agent app to run agents here.",
  appsStarting: "Connected. Cotal is setting up an agent app.",
  appsFailed: "Connected. Cotal couldn't get an agent app ready to run agents here.",
} as const;

export const AGENT_ACTION_COPY = {
  spaceAccessUnconfirmed: SPACE_ACCESS_ACTION_REFUSAL,
} as const;

/** The word and the sentence of a space row for each state the daemon reports, apart from `connected`. */
export const ROW_STATE: Record<string, { word: SurfaceWord; text: string }> = {
  "not-requested": { word: "Reconnecting", text: ROW_COPY.starting },
  connecting: { word: "Reconnecting", text: ROW_COPY.starting },
  starting: { word: "Reconnecting", text: ROW_COPY.starting },
  registering: { word: "Reconnecting", text: ROW_COPY.starting },
  restarting: { word: "Reconnecting", text: ROW_COPY.starting },
  stopping: { word: "Reconnecting", text: "This space is stopping on this computer." },
  offline: { word: "Reconnecting", text: "No internet connection" },
  unreachable: { word: "Reconnecting", text: "Can't reach this space" },
  unavailable: { word: "Reconnecting", text: ROW_COPY.unreachable },
  "credential-not-yet-valid": { word: "Reconnecting", text: "Credential not yet valid" },
  "approval-pending": { word: "Reconnecting", text: ROW_COPY.ownerWaiting },
  refused: { word: "Needs you", text: "Refused" },
  ended: { word: "Needs you", text: "Ended by the space" },
  conflict: { word: "Needs you", text: "Registration conflict" },
  "credential-expired": { word: "Needs you", text: "Credential expired" },
  disconnected: { word: "Needs you", text: "Disconnected" },
  "local-state-error": { word: "Needs you", text: "Local records unusable" },
  "reconnect-not-saved": { word: "Needs you", text: "This space won't reconnect by itself after a restart, because Cotal couldn't save that." },
  "account-mismatch": { word: "Needs you", text: "Account mismatch" },
  "not-signed-in": { word: "Needs you", text: "Not signed in" },
  "not-registered": { word: "Needs you", text: "Not registered on this computer" },
  unsupported: { word: "Needs you", text: "Unsupported by this space" },
  stopped: { word: "Needs you", text: "Stopped" },
};
