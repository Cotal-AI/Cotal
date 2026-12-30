/** The one sentence at the top of Home, and the one button beside it. It is worked out from what is known, with no window needed. */
import { failureOf, type NextStep } from "./failures";
import { APPS_FAILED, COTAL_CLOUD_IDP, hasDashboard, isSignedOutComputerAccount, type ComputerAccount, type SurfaceState } from "./model";
import { accountsUnread, type SpaceRow } from "./space-rows";
import { notRunning, programRemoved, unsureOf, type ServiceState } from "./state/service";
import { APP_RETRY_COPY, NOT_ALL_CONNECTED, ROW_COPY, SURFACE_COPY, spacesNeedYouTitle, surfaceOf, WAITING_TITLE } from "./surface-copy";
import type { UpdateView } from "./updates-view";

export type HomeStep = "dashboard" | "set-up" | "reinstall" | "connectors" | "result" | "sign-out" | NextStep;
export interface HomeAction { readonly step: HomeStep; readonly label: string; /** Whose sign-in it is. */ readonly provider?: string }
export interface HomeSurface extends SurfaceState { readonly action?: HomeAction }

export interface HomeInput {
  readonly service: ServiceState;
  /** The person started the service, and it says nothing itself until it runs. Or they stop it. */
  readonly turns?: "on" | "off";
  /** The person turns a space on here, and the service may not list it yet. */
  readonly connects: boolean;
  readonly appRetries: ReadonlyMap<string, "running" | "stopping" | "failed">;
  readonly rows: readonly SpaceRow[];
  readonly accounts: readonly ComputerAccount[];
  readonly update: HomeUpdate;
}
export type HomeUpdate = Pick<UpdateView, "progress" | "finish" | "ended">;

const RESTART: HomeAction = { step: "restart", label: "Restart background service" };
const START: HomeAction = { step: "start", label: "Start background service" };
const DASHBOARD: HomeAction = { step: "dashboard", label: "Open dashboard" };
const signIn = (provider: string | undefined): HomeAction => ({ step: "sign-in", label: "Sign in", provider: provider ?? COTAL_CLOUD_IDP });

function silentSurface({ service, rows }: HomeInput): HomeSurface {
  // Nothing will start it again, so it is not restarting. The card below has the same button, and the app moves it by itself where it may.
  if (programRemoved(service.error)) return { ...surfaceOf("service-removed"), action: { step: "take-over", label: "Use this app" } };
  if (service.overdue) return notRunning(service.error) ? { ...surfaceOf("service-not-running"), action: START } : { ...surfaceOf("service-silent"), action: RESTART };
  if (!service.starting) return surfaceOf("service-unreachable");
  // Nothing was ever connected here, so nothing connects again.
  return rows.length || service.account ? surfaceOf("service-starting") : { ...surfaceOf("not-set-up"), action: signIn(undefined) };
}

/** The service says what is wrong with it. What puts it right has its own card, so the sentence only names it. */
function problemSurface({ service }: HomeInput): HomeSurface {
  const { title, text, next, label } = failureOf(service.error, SURFACE_COPY["needs-fix"].title);
  const full = title === "Your disk is full";
  return { ...surfaceOf(full ? "disk-full" : "needs-fix"), title, description: text, ...(next === "none" ? {} : { action: { step: next, label } }) };
}

function readySurface({ service, connects, rows, accounts, appRetries }: HomeInput): HomeSurface {
  // A space can wait for the person while its agents run. It still works.
  const page = accounts.some(hasDashboard) ? { action: DASHBOARD } : {}, using = rows.filter(row => row.group !== "other"), works = using.some(row => row.word === "Working" || row.word === "Needs you" && row.works);
  if (using.some(row => row.network === "offline")) return surfaceOf("offline");
  if (service.status?.diskFull === true) return surfaceOf("disk-full");
  // A sign-in would be saved in the file that can't be read. The spaces that work go on without it.
  const unread = accountsUnread(service.status);
  if (unread && !works) return { ...surfaceOf("accounts-unread"), description: unread };
  const expired = unread ? undefined : accounts.find(account => account.mode === "sign-in-required");
  if (expired) return { ...surfaceOf(expired.reason === "computer-removed" ? "computer-removed" : "sign-in"), action: signIn(expired.idpUrl) };
  if (service.status?.recovery != null) return surfaceOf("needs-fix");
  const retrying = !works && using.find(row => appRetries.get(row.space) === "running");
  if (retrying) return { ...surfaceOf("starting"), title: APP_RETRY_COPY.title, description: APP_RETRY_COPY.description, openRow: retrying.space };
  // The account isn't asked while this computer's record for it can't be used. Signing out replaces a damaged one, and the service says so.
  const lost = works ? undefined : accounts.find(({ reason }) => reason?.startsWith("computer-record-"));
  if (lost) return { ...surfaceOf("computer-record"), ...(lost.message ? { description: lost.message } : {}), ...(lost.reason === "computer-record-damaged" ? { action: { step: "sign-out", label: "Sign out", provider: lost.idpUrl } } : {}) };
  const waiting = using.filter(row => row.word === "Needs you" && !row.works);
  // A state only the space's owner can change stays on its row while anything else works.
  const mine = waiting.filter(row => row.fix && row.fix.text !== ROW_COPY.spaceOwnerMustAllow);
  if (waiting.length && (mine.length || waiting.length === using.length)) {
    const failed = mine.find(row => row.fix === APPS_FAILED);
    if (!works && mine.length && mine.every(row => row.fix === APPS_FAILED || row.fix!.action === "apps")) {
      const cause = failed ? "apps-failed" : "no-app", rest = using.every(row => row.joined) ? {} : { description: NOT_ALL_CONNECTED[cause] };
      const retried = failed && mine.find(row => row.fix === APPS_FAILED && appRetries.get(row.space) === "failed");
      if (retried) return { ...surfaceOf(cause), title: APP_RETRY_COPY.failed, description: APP_RETRY_COPY.stillFailed, openRow: retried.space };
      return { ...surfaceOf(cause), ...rest, ...(failed ? { openRow: failed.space } : { action: { step: "apps", label: "Set up agent apps" } }) };
    }
    return { ...surfaceOf("spaces-need-you"), title: spacesNeedYouTitle(waiting.length, works), openRow: waiting[0]!.space };
  }
  // One space that works doesn't make up for one that doesn't, so that one is named first.
  for (const [cause, rest] of [["unreachable", using.filter(row => row.network === "unreachable")], ["starting", using.filter(row => row.word === "Reconnecting")]] as const) if (rest.length)
    return works ? { ...surfaceOf(cause), title: WAITING_TITLE[cause](rest.length), description: "Cotal keeps trying by itself. Each space below shows how it stands.", action: DASHBOARD } : { ...surfaceOf(cause), ...page };
  const noticeOf = ({ cloud }: Pick<ComputerAccount, "cloud">): string | undefined => cloud?.state === "retrying" && typeof cloud.notice === "string" && cloud.notice.trim() ? cloud.notice : undefined;
  const rawSessions = (service.status?.account as { sessions?: unknown } | undefined)?.sessions;
  const sessions = Array.isArray(rawSessions) ? rawSessions.filter((item): item is Pick<ComputerAccount, "cloud"> => item !== null && typeof item === "object") : [];
  const cloudNotice = unread || connects && !works ? undefined : [...accounts, ...sessions].map(noticeOf).find(notice => notice !== undefined);
  if (cloudNotice) return { ...surfaceOf("account-retrying"), description: cloudNotice, ...(works ? { action: DASHBOARD } : page) };
  if (works) return { ...surfaceOf("connected"), action: DASHBOARD };
  const signedOut = accounts.find(isSignedOutComputerAccount);
  if (signedOut && accounts.every(isSignedOutComputerAccount)) return { ...surfaceOf("signed-out"), action: signIn(signedOut.idpUrl) };
  if (!accounts.length && !rows.length) return { ...surfaceOf("not-set-up"), action: signIn(undefined) };
  return { ...surfaceOf(connects ? "starting" : rows.length ? "no-space" : "account-only"), ...page };
}

/** A computer that was used before only needs its service back. The sign-in and the spaces are still here. */
function notSetUpSurface({ service, rows }: HomeInput): HomeSurface {
  if (!rows.length && !service.account) return { ...surfaceOf("not-set-up"), action: signIn(undefined) };
  if (unsureOf(service)) return { ...surfaceOf("service-not-running"), description: "Start it, and your spaces can run agents on this computer again.", action: { ...START, step: "set-up" } };
  return { ...surfaceOf("not-set-up"), title: "The background service isn't set up", description: "Set it up, and your spaces can run agents on this computer again.", action: { step: "set-up", label: "Set up background service" } };
}

/** Setup kept the service from this window, and Cotal gave up waiting to hear how it ended. */
const unheardSurface = (text: string, again: boolean): HomeSurface => ({ ...surfaceOf("update-failed"), title: "Cotal may not have finished updating", description: text, ...(again ? { action: { step: "result", label: "Check again" } } : {}) });

export function homeSurface(input: HomeInput): HomeSurface {
  const { service, turns, rows, update: { progress, finish, ended } } = input;
  if (finish) return { ...surfaceOf("update-failed"), title: finish.title, description: finish.text, action: { step: finish.action.step === "reinstall" ? "reinstall" : "installer", label: finish.action.label } };
  if (progress) return progress.failed ? { ...surfaceOf("update-failed"), description: progress.text, action: progress.action?.step === "connectors" ? { step: "connectors", label: progress.action.label } : RESTART } : { ...surfaceOf("updating"), description: progress.text };
  if (turns === "off" && service.phase !== "stopped" && service.phase !== "not-set-up") return surfaceOf("service-stopping");
  // A computer without a space or a sign-in has nothing that connects again, so it goes on asking for that.
  if (turns === "on" && service.phase !== "ready" && (rows.length || service.account || service.overdue)) return surfaceOf("service-starting");
  switch (service.phase) {
    case "checking": return surfaceOf("checking");
    case "ready": return readySurface(input);
    case "silent": return silentSurface(input);
    case "setup-running": return ended ? unheardSurface(ended.text, ended.action?.step === "result") : { ...surfaceOf("updating"), description: "Installing Cotal…" };
    case "stopped": return { ...surfaceOf("stopped"), action: START };
    case "not-set-up": return notSetUpSurface(input);
    default: return problemSurface(input);
  }
}
