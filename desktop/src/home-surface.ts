/** The one sentence at the top of Home, and the one button beside it. It is worked out from what is known, with no window needed. */
import { failureOf, type NextStep } from "./failures";
import { COTAL_CLOUD_IDP, isSignedOutComputerAccount, type ComputerAccount, type SurfaceState } from "./model";
import type { SpaceRow } from "./space-rows";
import { notRunning, type ServiceState } from "./state/service";
import { ROW_COPY, SURFACE_COPY, spacesNeedYouTitle, surfaceOf } from "./surface-copy";
import type { UpdateView } from "./updates-view";

export type HomeStep = "dashboard" | "set-up" | "reinstall" | NextStep;
export interface HomeAction { readonly step: HomeStep; readonly label: string; /** Whose sign-in it is. */ readonly provider?: string }
export interface HomeSurface extends SurfaceState { readonly action?: HomeAction }

export interface HomeInput {
  readonly service: ServiceState;
  readonly rows: readonly SpaceRow[];
  readonly accounts: readonly ComputerAccount[];
  readonly update: Pick<UpdateView, "progress" | "finish">;
}

const RESTART: HomeAction = { step: "restart", label: "Restart background service" };
const START: HomeAction = { step: "start", label: "Start background service" };
const signIn = (provider: string | undefined): HomeAction => ({ step: "sign-in", label: "Sign in", provider: provider ?? COTAL_CLOUD_IDP });

function silentSurface({ service, rows }: HomeInput): HomeSurface {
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

function readySurface({ service, rows, accounts }: HomeInput): HomeSurface {
  const using = rows.filter(row => row.group !== "other"), works = using.some(row => row.word === "Working");
  if (using.some(row => row.network === "offline")) return surfaceOf("offline");
  if (service.status?.diskFull === true) return surfaceOf("disk-full");
  const expired = accounts.find(account => account.mode === "sign-in-required");
  if (expired) return { ...surfaceOf((expired as { reason?: unknown }).reason === "computer-removed" ? "computer-removed" : "sign-in"), action: signIn(expired.idpUrl) };
  if (service.status?.recovery != null) return surfaceOf("needs-fix");
  const waiting = using.filter(row => row.word === "Needs you" && !row.works);
  // A state only the space's owner can change stays on its row while anything else works.
  const mine = waiting.filter(row => row.fix && row.fix.text !== ROW_COPY.spaceOwnerMustAllow);
  if (waiting.length && (mine.length || waiting.length === using.length)) {
    if (!works && mine.length && mine.every(row => row.fix!.action === "apps")) return { ...surfaceOf("no-app"), action: { step: "apps", label: "Set up agent apps" } };
    return { ...surfaceOf("spaces-need-you"), title: spacesNeedYouTitle(waiting.length, works), openRow: waiting[0]!.space };
  }
  if (works) return { ...surfaceOf("connected"), action: { step: "dashboard", label: "Open dashboard" } };
  if (using.some(row => row.network === "unreachable")) return surfaceOf("unreachable");
  if (using.some(row => row.word === "Reconnecting")) return surfaceOf("starting");
  const signedOut = accounts.find(isSignedOutComputerAccount);
  if (signedOut && accounts.every(isSignedOutComputerAccount)) return { ...surfaceOf("signed-out"), action: signIn(signedOut.idpUrl) };
  if (!accounts.length && !rows.length) return { ...surfaceOf("not-set-up"), action: signIn(undefined) };
  return surfaceOf(rows.length ? "no-space" : "account-only");
}

export function homeSurface(input: HomeInput): HomeSurface {
  const { service, rows, update: { progress, finish } } = input;
  if (finish) return { ...surfaceOf("update-failed"), title: finish.title, description: finish.text, action: { step: finish.action.step === "reinstall" ? "reinstall" : "installer", label: finish.action.label } };
  if (progress) return progress.failed ? { ...surfaceOf("update-failed"), description: progress.text, action: RESTART } : { ...surfaceOf("updating"), description: progress.text };
  switch (service.phase) {
    case "checking": return surfaceOf("checking");
    case "ready": return readySurface(input);
    case "silent": return silentSurface(input);
    case "setup-running": return { ...surfaceOf("updating"), description: "Installing Cotal…" };
    case "stopped": return { ...surfaceOf("stopped"), action: START };
    // A computer that was used before only needs its service back. The sign-in and the spaces are still here.
    case "not-set-up": return rows.length || service.account
      ? { ...surfaceOf("not-set-up"), title: "The background service isn't set up", description: "Set it up, and your spaces can run agents on this computer again.", action: { step: "set-up", label: "Set up background service" } }
      : { ...surfaceOf("not-set-up"), action: signIn(undefined) };
    default: return problemSurface(input);
  }
}
