import type { SurfaceState, SurfaceWord } from "./model.js";
import { SPACE_ACCESS_ACTION_REFUSAL } from "../../bin/daemon/account-state.js";

// Every word and sentence the main screen, the tray and a space row show for Working, Reconnecting and Needs you
// lives in this file, so the wording can be changed in one edit.

export const SURFACE_DOT: Record<SurfaceWord, "ok" | "waiting" | "problem"> = { Working: "ok", Reconnecting: "waiting", "Needs you": "problem" };

/** The one question every Remove on a space row asks, before it removes. */
export const removeConfirmationCopy = {
  title: (space: string): string => `Remove ${space} from this computer?`,
  checking: "Checking which agents are running…",
  unknown: "Cotal couldn't check which agents are running. Any that are running from this space stop.",
  changed: "The running agents changed. Check the list again.",
  older: "Cotal can't show which agents stop until its background service restarts. Restart it, then remove the space again. Nothing was stopped or removed.",
  cancel: "Cancel",
  remove: "Remove",
} as const;

/** The one button on the main screen that opens the space row a person has to act on. */
export const OPEN_ROW_LABEL = "Show this space";

export const CONNECTION_COPY = {
  offline: { title: "No internet connection", description: "Cotal reconnects by itself when this computer is back online.", icon: "offline" },
  unreachable: { title: "Can't reach your space", description: "Cotal reconnects by itself when the space answers again.", icon: "warning" },
} as const;

export type SurfaceCause = "connected" | "no-space" | "account-only" | "starting" | "offline" | "unreachable" | "service-unreachable" | "updating" | "update-failed"
  | "service-silent" | "start-stuck" | "disk-full" | "sign-in" | "computer-removed" | "stopped" | "not-set-up" | "signed-out" | "spaces-need-you" | "repair";

const KEEPS_TRYING = "Cotal keeps trying by itself.";

/** The word, the title, the sentence under it, and the part of the title that is marked. */
export const SURFACE_COPY: Record<SurfaceCause, { word: SurfaceWord; title: string; description: string; mark?: string }> = {
  connected: { word: "Working", title: "This computer is connected", description: "Your spaces can use the agent applications on this computer.", mark: "connected" },
  "no-space": { word: "Working", title: "No space is using this computer", description: "Turn on the spaces that can use it in the dashboard." },
  "account-only": { word: "Working", title: "This computer is connected to your account", description: "Turn on the spaces that can use it in the dashboard.", mark: "connected" },
  updating: { word: "Working", title: "Cotal is updating", description: "Checking the background service…" },
  starting: { word: "Reconnecting", title: "This computer is starting", description: "It connects by itself once the spaces are ready.", mark: "starting" },
  offline: { word: "Reconnecting", ...CONNECTION_COPY.offline, mark: CONNECTION_COPY.offline.title },
  unreachable: { word: "Reconnecting", ...CONNECTION_COPY.unreachable, mark: "Can't reach" },
  "service-unreachable": { word: "Reconnecting", title: "The background service is restarting", description: "Cotal reconnects by itself.", mark: "restarting" },
  "service-silent": { word: "Needs you", title: "Can't reach the background service", description: "The background service isn't answering. Repair gets it running again.", mark: "Can't reach" },
  "start-stuck": { word: "Needs you", title: "This space didn't start", description: "Repair checks it and starts it again if it can." },
  "update-failed": { word: "Needs you", title: "Cotal couldn't finish updating", description: "Repair it to use it from your spaces again." },
  "disk-full": { word: "Needs you", title: "Your disk is full", description: "Free up space on this computer. Cotal continues by itself once there is room.", mark: "disk is full" },
  "sign-in": { word: "Needs you", title: "Sign in to keep this computer connected", description: "Approve this computer in your browser to keep managing its spaces.", mark: "Sign in" },
  "computer-removed": { word: "Needs you", title: "Sign in to keep this computer connected", description: "This computer was removed from your account. Sign in to add it back.", mark: "Sign in" },
  stopped: { word: "Needs you", title: "The background service is stopped", description: "Start it to manage agents on this computer.", mark: "stopped" },
  "not-set-up": { word: "Needs you", title: "This computer is not set up", description: "Set it up to use it from your spaces.", mark: "not set up" },
  "signed-out": { word: "Needs you", title: "You signed out", description: "Sign in to use this computer from your spaces again." },
  "spaces-need-you": { word: "Needs you", title: "Can't connect to your spaces", description: "Each space below shows what happened." },
  repair: { word: "Needs you", title: "This computer needs a repair", description: "Repair it to use it from your spaces again.", mark: "needs a repair" },
};

export function surfaceOf(cause: SurfaceCause): SurfaceState {
  const { word, title, description } = SURFACE_COPY[cause];
  return { word, dot: SURFACE_DOT[word], title, description, cause };
}

/** The one button a silent background service gets once it has been silent for 2 minutes. */
export const SILENCE_FIX = { action: "repair", label: "Repair" } as const;

/** The title when spaces need the person: `working` says a space beside them is connected. */
export function spacesNeedYouTitle(count: number, working: boolean): string {
  if (!working) return SURFACE_COPY["spaces-need-you"].title;
  return count === 1 ? "Can't connect to one of your spaces" : `Can't connect to ${count} of your spaces`;
}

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
  removed: "Removed on this computer",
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
