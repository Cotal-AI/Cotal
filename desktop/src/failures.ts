/** What a failed operation says and what the person can do next. Every sentence is for the row it happened on. */
import { DaemonRefusal, forTerminal } from "./model.js";
import { codeOf, uncertain } from "./lib/bridge.js";
import { AGENT_ACTION_COPY, CONNECTION_COPY } from "./surface-copy.js";

export type NextStep = "retry" | "sign-in" | "apps" | "check" | "start" | "restart" | "installer" | "move" | "open" | "clear-service" | "take-over" | "none";
export interface Failure { title: string; text: string; next: NextStep; label: string }

const say = (title: string, text: string, next: NextStep = "none", label = ""): Failure => ({ title, text, next, label });
const again = (title: string, text: string): Failure => say(title, text, "retry", "Try again");

/** Nothing does by itself later what the person wanted. */
const NOT_DONE = "Check your connection, then try again.";
const TEMPORARY = "This copy is running from a disk image or a temporary App Translocation folder.";

const KNOWN: Record<string, () => Failure> = {
  SIGN_IN_UNREACHABLE: () => again("The sign-in service isn't answering", "Check your connection, then try again."),
  ADDRESS_UNREACHABLE: () => again("This address isn't answering", "Check the address and your connection, then try again."),
  NOT_COTAL: () => again("This address didn't answer as Cotal", "Check the address. If it opens another sign-in page first, this app can't get past that page."),
  AUTHORIZATION_REFUSED: () => again("The sign-in service refused the request", "Check the sign-in address or ask your account administrator for help."),
  DENIED: () => again("Sign-in was declined", "This computer was not approved in your browser."),
  EXPIRED: () => say("Your code has expired", "It can no longer approve your sign-in.", "retry", "Get a new code"),
  CREDENTIAL_EXPIRED: () => say("Sign in again", "Your saved sign-in has expired.", "sign-in", "Sign in"),
  AUTH_REQUIRED: () => say("Sign in to continue", "This computer is not signed in.", "sign-in", "Sign in"),
  NOT_SIGNED_IN: () => say("Sign in to continue", "This computer is not signed in.", "sign-in", "Sign in"),
  LOGIN_IN_PROGRESS: () => again("Another sign-in is running", "Finish or cancel it first."),
  SERVICE_MANAGER_SILENT: () => again("This space can't connect yet", "This computer took too long to start it."),
  MANAGER_START_NOT_ADMITTED: () => again("This space can't connect yet", "Cotal was still starting. Try again in a moment."),
  SEATS_ACTIVE: () => again("Agents are still running", "This can't change while agents use it."),
  SETUP_INTERRUPTED: () => say("Setup was interrupted", "This copy of Cotal did not finish installing. Download the installer and run it again.", "installer", "Download installer"),
  SETUP_RUNNING: () => say("Cotal is being updated", "Setup is still replacing Cotal's files. Try again once it finishes.", "retry", "Try again"),
  HANDOVER_PENDING: () => again("Cotal is being updated", "It restarts the background service itself. Try again once the update is done."),
  SERVICE_CHANGE_RUNNING: () => again("The background service is busy", "Another change to it is still running. Nothing was changed."),
  HANDOFF_BUSY: () => again("The background service is busy", "Another change to it is still running. Nothing was changed."),
  PLAN_CHANGED: () => again("Something changed in the meantime", "Nothing was changed. Try again."),
  NOT_RUNNING: () => say("The background service is not running", "Start it, then try again.", "start", "Start background service"),
  SERVICE_STOPPED: () => say("The background service is stopped", "Start it, then try again.", "start", "Start background service"),
  DAEMON_LOST: () => say("The background service stopped", "It stopped before Cotal could confirm the result.", "restart", "Restart background service"),
  NOT_ANSWERING: () => say("The background service has not started", "Cotal asked it to start, and it has not answered.", "restart", "Restart background service"),
  TASK_REGISTRATION_REFUSED: () => again("The background service couldn't be set up again", "Its scheduled task is missing and Windows refused to add it back. If this keeps happening, something on this PC is stopping Cotal from adding scheduled tasks."),
  DISK_FULL: () => again("Your disk is full", "Free up space on this computer, then try again."),
  NO_RUNTIME_DIR: () => again("Cotal can't reach its background service", "The private folder this computer makes for your account when you sign in is missing or can't be used. Sign out of the computer and sign in again."),
  SOCKET_IN_USE: () => again("The background service can't start", "Another program is using its place on this computer. Restart the computer, then try again."),
  PEER_NOT_LOCK_OWNER: () => again("The background service can't be verified", "Cotal can't confirm that the program answering for it is its own. Restart this computer, then try again."),
  LEFTOVER_IN_USE: () => say("An older background service is in the way", "Cotal has no record of it, and agents may still run on it. Removing it stops them.", "clear-service", "Remove the old service"),
  LEFTOVER_END_UNCONFIRMED: () => again("The old background service hasn't ended yet", "It is no longer registered. Try again in a minute, or restart this computer first."),
  SPACE_ACCESS_UNCONFIRMED: () => again("Cotal couldn't do this yet", AGENT_ACTION_COPY.spaceAccessUnconfirmed),
  ANOTHER_INSTALLATION: () => say("Another copy of Cotal runs the background service", "This app can take it over. Your spaces and your sign-in stay as they are.", "take-over", "Use this app"),
  SERVICE_CHANGED: () => again("The background service changed in the meantime", "Another run of it took its place. Nothing was changed."),
  SERVICE_RUN_UNREAD: () => again("Cotal can't tell which run of the background service this is", "It may not be the one you were asked about. Nothing was changed."),
  SERVICE_KEPT: () => say("Another copy of Cotal set up the background service", "This app left it as it is. Nothing was changed.", "take-over", "Use this app"),
  SERVICE_ABSENT: () => say("No background service is set up", "Set it up, and your spaces can run agents on this computer.", "start", "Set up background service"),
  RUNNING_WITHOUT_UNIT: () => say("A background service is already running", "Cotal did not set it up, so this app can't use it or stop it. Restarting this computer stops it."),
  PEER_UID_MISMATCH: () => say("The background service belongs to another user account", "This app can't change it."),
  OFFLINE: () => again(CONNECTION_COPY.offline.title, NOT_DONE),
  SPACE_UNREACHABLE: () => again(CONNECTION_COPY.unreachable.title, NOT_DONE),
  UNREACHABLE: () => again(CONNECTION_COPY.unreachable.title, NOT_DONE),
  VERSION_MISMATCH: () => say("Cotal was updated", "Restart the background service to finish the update.", "restart", "Restart background service"),
  TRANSIENT_LOCATION: () => say("Move Cotal to Applications", `${TEMPORARY} Move it to set this computer up.`, "move", "Move to Applications"),
  MOVE_DESTINATION_EXISTS: () => say("Cotal is already in Applications", "The copy there was not replaced. Open it from there; this copy quits.", "open", "Open Cotal from Applications"),
  MOVE_NOT_PERMITTED: () => say("This account can't add apps to Applications", "Ask an administrator to install Cotal in Applications, then open it from there."),
  MOVE_COPY_FAILED: () => say("Cotal could not be copied", "Nothing was added to Applications.", "move", "Try again"),
  MOVE_COPY_INCOMPLETE: () => say("Cotal couldn't finish moving", "A copy remains in Applications that may be incomplete. Remove it in Finder, then move Cotal again.", "move", "Move to Applications"),
  MOVE_QUARANTINE_KEPT: () => say("Cotal could not finish moving", "The copy in Applications could not be confirmed as this app, so Cotal removed it again. Nothing else was changed.", "move", "Try again"),
  // The second time in a row: moving this copy again won't help, so the one step is a fresh copy from the installer.
  MOVE_QUARANTINE_REPEATED: () => say("Cotal could not finish moving", "This copy could not be confirmed as Cotal in Applications twice. Download the installer and open Cotal from the new copy.", "installer", "Download installer"),
  MOVE_REOPEN_FAILED: () => say("Open Cotal from Applications", "Cotal was copied to Applications but could not reopen by itself.", "open", "Open Cotal from Applications"),
  MOVE_OPEN_FAILED: () => say("Open Cotal from Applications", "Cotal is in Applications but could not be opened from here. Open it from Applications in Finder."),
  MOVE_INSTALLED_MISSING: () => say("Cotal isn't in Applications", "There is no copy of Cotal in Applications to open. Move this copy there first.", "move", "Move to Applications"),
  MOVE_NOT_NEEDED: () => say("Cotal doesn't need moving", "This copy isn't on a disk image or in a temporary App Translocation folder.", "check", "Check again"),
};

/** The service's own first sentence, when it is written for a person and not for a terminal. */
export function ownWords(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.trim();
  if (!text || forTerminal(text)) return "";
  const sentence = text[0]!.toUpperCase() + text.slice(1);
  return /[.!?…]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** What the service says to do about it, where that is written for a person. */
function remedyOf(error: unknown): string {
  const remedy = error instanceof DaemonRefusal ? error.remedy : undefined;
  return remedy ? ` ${ownWords(new Error(remedy))}`.trimEnd() : "";
}

/** `title` names what the person tried, for a failure Cotal has no words of its own for. */
export function failureOf(error: unknown, title: string): Failure {
  const code = codeOf(error);
  const look = (title: string, text: string) => say(title, text, "check", "Check again");
  // Nobody saw how it ended, so the title can't say that it failed, and the button only looks.
  if (uncertain(error)) return look("This may not have finished", ownWords(error) || "Cotal couldn't confirm the result.");
  if (error instanceof DaemonRefusal && error.detail?.recovery === "check-again") return look(title, ownWords(error) || "It isn't as it was any more.");
  const known = code && Object.hasOwn(KNOWN, code) ? KNOWN[code]!() : undefined;
  if (known) return known;
  const outer = error instanceof DaemonRefusal && Object.hasOwn(KNOWN, error.code) ? KNOWN[error.code]!() : undefined;
  const silent = error instanceof DaemonRefusal ? "The background service refused the request." : "Something went wrong in the app.";
  return outer ?? again(title, `${ownWords(error) || `${silent} Nothing is assumed to have changed.`}${remedyOf(error)}`);
}
