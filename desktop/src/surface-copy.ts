import type { SurfaceState, SurfaceWord } from "./model.js";
import { SPACE_ACCESS_ACTION_REFUSAL } from "../../bin/daemon/account-state.js";

// Every word and sentence the main screen, the tray and a space row show for Working, Reconnecting and Needs you
// lives in this file, so the wording can be changed in one edit.

export const SURFACE_DOT: Record<SurfaceWord, "ok" | "waiting" | "problem"> = { Working: "ok", Reconnecting: "waiting", "Needs you": "problem" };

/** What the question before a space is turned off here says. It is asked while agents may stop with it. */
export const REMOVAL_QUESTION = {
  title: (space: string): string => `Turn off ${space} on this computer?`,
  late: (space: string): string => `${space} is already on. Turn it off again?`,
  checking: "Checking which agents are running…",
  none: "No agents are running from this space.",
  unknown: "Cotal couldn't check which agents are running. Any that are running from this space stop.",
  changed: "The running agents changed. Check the list again.",
  older: "Cotal can't show which agents stop until its background service restarts. Restart it, then turn the space off again. Nothing was stopped or turned off.",
} as const;

/** What the question before turning off every space of one account says. */
export const ACCOUNT_SPACES_QUESTION = {
  title: (host: string): string => `Turn off your spaces at ${host} on this computer?`,
  text: "They can't run agents here any more. You stay signed in, and the computer stays in your dashboard. You can turn each of them on again at any time.",
  none: (host: string): string => `None of your spaces at ${host} is on for this computer.`,
  moved: "One of these spaces belongs to another account by now, so Cotal stopped there.",
} as const;

/** What the question before moving a space from another sign-in on this computer says. */
export const MOVE_QUESTION = {
  title: (space: string, to?: string): string => `Move ${space} to ${to ? `your account at ${to}` : "the account you're signed in with"}?`,
  text: (holder: string): string => `It's set up with a sign-in at ${holder} on this computer. After the move, that sign-in can't connect it here any more.`,
  changed: "This changed in the meantime, and nothing was moved.",
} as const;

/** A space of an account whose name another space on this computer already has. */
export const TAKEN_COPY = {
  byHand: (space: string, server?: string): string => `Not added: this computer already has another space called "${space}", added by hand.${server ? ` It points to ${server}.` : ""}`,
  /** The account says that its space isn't available, or what is saved of the other one can't be told apart. */
  notNow: "Your account's space can't take the name right now. Choose Refresh to look again.",
  here: (space: string): string => `Not added: this computer runs a space of its own called "${space}", and that one stays.`,
  account: (space: string): string => `Not added: "${space}" on this computer already belongs to another account.`,
  use: "Use the space from your account",
  adding: "Adding the space from your account…",
  checking: "Looking at your spaces…",
  failed: (label: string): string => `${label} wasn't added`,
  title: (label: string, host: string): string => `Use ${label} from your account at ${host}?`,
  /** What happens to the one added by hand, and what the account's space does here after that. */
  text: (space: string, server?: string): string => `"${space}" then means your account's space on this computer. Cotal keeps the entry that was added by hand${server ? ` (${server})` : ""} beside your list of spaces, and what it points to goes on running. If your account's space is on for this computer, Cotal connects it by itself.`,
  selected: "It's also the space that your terminal uses now. Commands there then ask you to choose one again.",
  kept: (space: string, file: string): string => `"${space}" now means your account's space on this computer. Cotal kept the entry that was added by hand in this file:\n${file}`,
} as const;

/** What the question says before a space is turned on once more, while nobody knows whether the first time worked. */
export const ADD_QUESTION = {
  title: (space: string): string => `Turn on ${space} once more?`,
  text: "Cotal doesn't see it on this computer yet. What you started before may still be on its way.",
} as const;

export const CONNECTION_COPY = {
  offline: { title: "No internet connection", description: "Cotal reconnects by itself when this computer is back online.", icon: "offline" },
  unreachable: { title: "Can't reach your space", description: "Cotal reconnects by itself when the space answers again.", icon: "warning" },
} as const;

export type SurfaceCause = "checking" | "connected" | "no-app" | "apps-failed" | "no-space" | "account-only" | "starting" | "offline" | "unreachable" | "service-unreachable" | "service-removed" | "service-starting" | "service-stopping" | "updating" | "update-failed"
  | "service-silent" | "service-not-running" | "disk-full" | "accounts-unread" | "account-retrying" | "computer-record" | "sign-in" | "computer-removed" | "stopped" | "not-set-up" | "signed-out" | "spaces-need-you" | "needs-fix";

const KEEPS_TRYING = "Cotal keeps trying by itself.";

/** The word, the title, the sentence under it, and the part of the title that is marked. */
export const SURFACE_COPY: Record<SurfaceCause, { word: SurfaceWord; title: string; description: string; mark?: string }> = {
  connected: { word: "Working", title: "This computer is connected", description: "Your spaces can use the agent apps on this computer.", mark: "connected" },
  checking: { word: "Reconnecting", title: "Checking this computer", description: "Asking the background service how it is doing." },
  "no-app": { word: "Needs you", title: "Install an agent app", description: "Your spaces are connected. They need an agent app on this computer, like Claude Code or Codex, before they can run agents here.", mark: "agent app" },
  "apps-failed": { word: "Needs you", title: "Cotal couldn't get an agent app ready", description: "Your spaces are connected, but no agent can run here yet. Choose Try again on the space below.", mark: "agent app" },
  "no-space": { word: "Working", title: "No space is using this computer", description: "Turn on a space below, and it can run agents here." },
  "account-only": { word: "Working", title: "This computer is connected to your account", description: "Turn on a space below, and it can run agents here.", mark: "connected" },
  updating: { word: "Working", title: "Cotal is updating", description: "Checking the background service…" },
  starting: { word: "Reconnecting", title: "Connecting your spaces", description: "Each space below shows how far it is.", mark: "Connecting" },
  offline: { word: "Reconnecting", ...CONNECTION_COPY.offline, mark: CONNECTION_COPY.offline.title },
  unreachable: { word: "Reconnecting", ...CONNECTION_COPY.unreachable, mark: "Can't reach" },
  "service-unreachable": { word: "Reconnecting", title: "The background service is restarting", description: "Cotal reconnects by itself.", mark: "restarting" },
  "service-removed": { word: "Needs you", title: "The background service's program was removed", description: "Its copy of Cotal is gone, and the service can't start. Your spaces and sign-in stay as they are.", mark: "was removed" },
  "service-starting": { word: "Reconnecting", title: "The background service is starting", description: "Cotal reconnects by itself.", mark: "starting" },
  "service-stopping": { word: "Reconnecting", title: "The background service is stopping", description: "Any agents on this computer stop with it.", mark: "stopping" },
  "service-silent": { word: "Needs you", title: "Can't reach the background service", description: "It has not answered for a while. Restart it to use this computer from your spaces again.", mark: "Can't reach" },
  "service-not-running": { word: "Needs you", title: "The background service isn't running", description: "It stopped and didn't start again by itself. Start it to use this computer from your spaces again.", mark: "isn't running" },
  "update-failed": { word: "Needs you", title: "Cotal couldn't finish updating", description: "Restart the background service to finish it." },
  "disk-full": { word: "Needs you", title: "Your disk is full", description: "Free up space on this computer. Cotal continues by itself once there is room.", mark: "disk is full" },
  "accounts-unread": { word: "Needs you", title: "Cotal can't read your saved accounts", description: "Cotal couldn't read the accounts saved on this computer.", mark: "can't read" },
  "account-retrying": { word: "Reconnecting", title: "Reconnecting your account", description: "Cotal asks again by itself.", mark: "Reconnecting" },
  "computer-record": { word: "Needs you", title: "Cotal can't read this computer's record", description: "Changes from your account don't reach this computer.", mark: "can't read" },
  "sign-in": { word: "Needs you", title: "Sign in to keep this computer connected", description: "Approve this computer in your browser to keep managing its spaces.", mark: "Sign in" },
  "computer-removed": { word: "Needs you", title: "Sign in to keep this computer connected", description: "This computer was removed from your account. Sign in to add it back.", mark: "Sign in" },
  stopped: { word: "Needs you", title: "The background service is stopped", description: "Start it to manage agents on this computer.", mark: "stopped" },
  "not-set-up": { word: "Needs you", title: "Connect this computer", description: "Sign in, and agents such as Claude Code and Codex can work on this computer for your spaces. A space is where you and your team work with agents." },
  "signed-out": { word: "Needs you", title: "You signed out", description: "Sign in to use this computer from your spaces again." },
  "spaces-need-you": { word: "Needs you", title: "Can't connect to your spaces", description: "Each space below shows what happened." },
  "needs-fix": { word: "Needs you", title: "The background service needs you", description: "It can't run your agents until this is settled.", mark: "needs you" },
};

export function surfaceOf(cause: SurfaceCause): SurfaceState {
  const { word, title, description } = SURFACE_COPY[cause];
  return { word, dot: SURFACE_DOT[word], title, description, cause };
}

/** The word beside the computer in the sidebar, where a plainer one than Working, Reconnecting or Needs you says how it is. */
const SIDEBAR_WORD: Partial<Record<SurfaceCause, string>> = { checking: "Checking", starting: "Connecting", "service-stopping": "Stopping", stopped: "Stopped", "not-set-up": "Not set up", "signed-out": "Signed out" };
/** Before the first sign-in the background service can run already, so the word names what is missing. */
export const sidebarWord = ({ cause, word, action }: SurfaceState & { action?: { step: string } }): string => cause === "not-set-up" && action?.step === "sign-in" ? "Not signed in" : SIDEBAR_WORD[cause] ?? word;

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

export const APP_RETRY_COPY = {
  running: "Setting up agent apps…",
  title: "Trying to get your agent apps ready",
  description: "Cotal is reconnecting a space to try setting up its agent apps again.",
  failed: "Your agent apps still aren't ready",
  stillFailed: "Cotal tried setting up the agent apps again, but they still can't run agents here.",
  waitsForWorkflow: "A workflow is running in this space, so Cotal hasn't set up the agent apps again. Try again when the workflow has finished.",
} as const;

/** The title when some spaces are not connected yet and the others are. */
export const WAITING_TITLE = {
  unreachable: (count: number): string => count === 1 ? "Can't reach one of your spaces" : `Can't reach ${count} of your spaces`,
  starting: (count: number): string => count === 1 ? "One of your spaces isn't connected yet" : `${count} of your spaces aren't connected yet`,
} as const;

/** What a space's row says, apart from how far it is with connecting. */
export const ROW_COPY = {
  connected: "Connected. Agents can run here.",
  removed: "Off. No agent can run here.",
  leaving: "Cotal is turning this space off.",
  stopping: "This space is stopping on this computer.",
  offline: "No internet connection. Cotal connects again when it's back.",
  unreachable: `Can't reach this space. ${KEEPS_TRYING}`,
  slowSystem: `This computer is taking long to start it. ${KEEPS_TRYING}`,
  systemSilent: "This computer took too long to start it.",
  silent: "This space hasn't answered for a while.",
  stopped: "Stopped. Choose Try again to connect it.",
  registrationRefused: "This space refused this computer's registration. Choose Register again to ask for a new one.",
  savedUnusable: "Cotal can't use what this computer saved about this space.",
  folderRefused: "Cotal can't use a folder it needs on this computer.",
  signIn: "Sign in again to use this space.",
  signInLater: "You can sign in once Cotal can read your saved accounts. Settings says what is wrong with them.",
  spaceAccessUnconfirmed: "Cotal couldn't confirm this computer's access to this space. Your agents there keep running. Cotal keeps trying.",
  spaceOwnerMustAllow: "The space owner needs to allow this computer to start agents in this space. When they have, choose Check again.",
  removeRefused: `Couldn't turn this space off. ${KEEPS_TRYING}`,
  removeStopFailed: "Couldn't turn this space off.",
  oldRegistration: "An old registration of this computer is still in this space. Turn the space off to clear it.",
  otherSpace: "This space isn't the one that this computer knew before. If its owner set it up again, turn it off, then on again.",
  unnamedSpace: "This space doesn't say whether it is still the one that this computer knew before. To use it as it is now, turn it off, then on again.",
  notSaved: "This space won't connect by itself after a restart, because Cotal couldn't save that.",
  updatingConnected: "Cotal is updating. This space is connected.",
  updatingSpace: "Cotal is updating this space. It connects again by itself.",
  unlisted: "The background service doesn't say whether this space is on this computer. Restart it to find out.",
  spacesUnreadable: "Some of your spaces couldn't be read on this computer, so there may be more than these.",
  waitsForService: "Waiting for the background service.",
  serviceStopped: "No agent can run here while the background service is stopped.",
  serviceNotSetUp: "No agent can run here until the background service is set up.",
  unnamedHost: "Connected. This computer isn't known in the space yet, so no agent can start here.",
  unsaidApps: "Connected. Cotal doesn't know yet which agent apps it can use here.",
  noApp: "Connected. Install an agent app to run agents here.",
  appsStarting: "Connected. Cotal is setting up an agent app.",
  appsFailed: "Connected. Cotal couldn't get an agent app ready to run agents here.",
} as const;

/** What a start does at the moment, by the part that the service names. */
const CONNECTING: Record<string, string> = {
  asking: "Asking the space to let this computer in…",
  checking: "Checking the space…",
  clearing: "Tidying up after last time…",
  joining: "Almost there…",
  resuming: "Picking up earlier work…",
  apps: "Setting up your agent apps…",
  program: "Getting Cotal ready for your agents. This takes longer the first time…",
};
/** How far a space is with connecting. Where its part can be counted, it says how much of it is done. `again` is a start after one that failed. */
export function connectingCopy(step?: unknown, done?: unknown, total?: unknown, again = false): string {
  const what = typeof step === "string" && Object.hasOwn(CONNECTING, step) ? CONNECTING[step]! : undefined, lead = again ? "Trying again" : "Connecting";
  if (!what) return `${lead}…`;
  const counted = typeof done === "number" && typeof total === "number" && Number.isFinite(total) && done >= 0 && done < total;
  return counted && step !== "checking" ? `${lead}. ${what.slice(0, -1)} (${Math.floor(100 * done / total)}%)…` : `${lead}. ${what}`;
}

export const AGENT_ACTION_COPY = {
  spaceAccessUnconfirmed: SPACE_ACCESS_ACTION_REFUSAL,
} as const;
