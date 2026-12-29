/** What the background service finds when it checks itself, and the button that puts it right. A button says what it does, or opens the
 *  list of everything it would do, and choosing it sends the plan it was read from and nothing else. */
import { ownWords } from "./failures.js";
import { canonicalProvider, COTAL_CLOUD_IDP, DaemonRefusal, hostOf, type AccessTarget, type Request } from "./model.js";
import { accessTargetCopy, readAccessTarget } from "./logout-review.js";
import type { Part } from "./question.js";

const CONSENTS = ["takeover", "start-stopped", "remove-old-registration", "replace-service-registration", "fix-file-access"] as const;
type Consent = (typeof CONSENTS)[number];
export interface PlanStep { step: string; outcome: "ok" | "fix" | "needs-you" | "cannot" | "unchecked"; found: string; digest?: string; change?: string; changed?: string; failed?: string; failureReason?: string; /** The old registration is gone, and this didn't finish after it. */ afterRemoval?: "start" | "disconnect"; detail?: string; consent?: Consent; access?: AccessTarget; space?: string; spaces?: string[]; action?: "update" | "reinstall" | "move"; disconnected?: true; finishDisconnect?: true; agentsUnknown?: true; keepsAgents?: true; resumesMove?: true; removed?: true; agents?: { space: string; name: string; application: string }[]; owner?: { kind: "app" | "cli" } }
export interface Plan { digest: string; steps: PlanStep[] }
export type Handover = { target: string; until: number };

/** Validate a plan the background service returned before the window trusts it. */
export function readPlan(value: Record<string, unknown>, platform?: string): Plan {
  if (typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest) || !Array.isArray(value.steps)) throw new Error("The background service returned an unsupported check.");
  return { digest: value.digest, steps: readSteps(value.steps, platform) };
}

const isText = (value: unknown): boolean => typeof value === "string", isYes = (value: unknown): boolean => value === true, among = (...known: string[]) => (value: unknown): boolean => known.includes(value as string);
/** What the window reads of a step, and what each of it looks like. What is left out is fine. */
const FIELDS: { readonly [K in Exclude<keyof PlanStep, "step" | "outcome" | "found" | "access" | "digest">]-?: (value: unknown) => boolean } = {
  change: isText, changed: isText, failed: isText, failureReason: isText, detail: isText, space: isText,
  afterRemoval: among("start", "disconnect"), consent: among(...CONSENTS), action: among("update", "reinstall", "move"),
  spaces: value => Array.isArray(value) && value.every(isText),
  agents: value => Array.isArray(value) && value.every(item => item !== null && typeof item === "object" && [item.space, item.name, item.application].every(isText)),
  owner: value => value !== null && typeof value === "object" && among("app", "cli")((value as { kind?: unknown }).kind),
  disconnected: isYes, finishDisconnect: isYes, agentsUnknown: isYes, keepsAgents: isYes, resumesMove: isYes, removed: isYes,
};
function readable(item: unknown): item is PlanStep {
  const raw = item as Record<string, unknown> | null;
  return raw !== null && typeof raw === "object" && isText(raw.step) && isText(raw.found) && among("ok", "fix", "needs-you", "cannot", "unchecked")(raw.outcome)
    && Object.entries(FIELDS).every(([field, fits]) => raw[field] === undefined || fits(raw[field]));
}

export function readSteps(value: readonly unknown[], platform?: string): PlanStep[] {
  return value.map(raw => {
    if (!readable(raw)) throw new Error("The background service returned an unsupported check.");
    if (raw.step === "folder-permissions") {
      if ((platform !== "linux" && platform !== "win32") || raw.outcome !== "fix" || raw.consent !== "fix-file-access" || raw.access !== undefined || !raw.change || typeof raw.digest !== "string" || !/^[0-9a-f]{64}$/.test(raw.digest))
        throw new Error("The background service returned an unsupported folder permissions step.");
      return raw;
    }
    if (Object.hasOwn(raw, "access") || raw.consent === "fix-file-access") {
      const access = readAccessTarget(raw.access);
      if (!access || raw.step !== "sign-out-cleanup" || raw.outcome !== "fix" || raw.consent !== "fix-file-access"
        || (platform !== "linux" && platform !== "darwin")) throw new Error("The background service returned an unsupported file access step.");
      return { step: "sign-out-cleanup", outcome: "fix", found: CLOSED_FILE, consent: "fix-file-access", access };
    }
    return raw;
  });
}
const CLOSED_FILE = "Cotal can’t open an item it needs to finish cleaning up after sign-out.";

export const planRequest = (space?: string, handover?: Handover): Request => ({ op: "repair-plan", ...(space ? { space } : {}), ...(handover ? { handover } : {}) });
export const applyRequest = (plan: Plan, space?: string, handover?: Handover): Request => ({ op: "repair-apply", digest: plan.digest, consent: consents(plan), ...(space ? { space } : {}), ...(handover ? { handover } : {}) });

export const folderStep = (plan: Plan): PlanStep | undefined => plan.steps.find(step => step.step === "folder-permissions");
const fixes = (plan: Plan) => plan.steps.filter(step => step.outcome === "fix" && step.step !== "folder-permissions");
export const consents = (plan: Plan): Consent[] => [...new Set(fixes(plan).flatMap(step => step.consent ? [step.consent] : []))];

type Name = (space: string) => string;
const asIs: Name = space => space;
const spacesOf = (step: PlanStep, name: Name): string[] => (step.spaces ?? (step.space ? [step.space] : [])).map(name);
/** These steps are about a space, and their sentence doesn't always say which. */
const IN_SPACES = ["stale-registration", "service-registration", "space-reconnect", "spaces"];

/** A space that finds no agent app is no trouble with the service: most often none is installed. The Agent apps page lists them, and its
 *  Check again lets the service look for them too. */
const noTrouble = (step: PlanStep): boolean => step.step === "agent-apps" && step.outcome === "fix";

/** What the check found that somebody has to act on, in the service's own plain words. */
export function findings(steps: readonly PlanStep[], name = asIs): string[] {
  return [...new Set(steps.filter(step => step.outcome !== "ok" && step.outcome !== "unchecked" && !noTrouble(step)).map(step => {
    const unsaid = IN_SPACES.includes(step.step) && !spacesOf(step, asIs).some(space => step.found.includes(space)) ? spacesOf(step, name) : [];
    return unsaid.length ? `${unsaid.join(", ")}: ${step.found}` : step.found;
  }))];
}

/** What the top of Home says and offers. */
interface HomeSays { readonly working: boolean; readonly connectors: boolean; readonly signIn?: boolean }

/** Something else changes the service now, so nothing could be checked. The check says what it waits for, and nothing is wrong yet. */
export function waitsFor({ steps }: Plan): string | undefined {
  const checks = steps.filter(step => step.step !== "cotal-home" && step.step !== "folder-permissions");
  return checks.length === 1 && checks[0]!.outcome === "unchecked" ? checks[0]!.found : undefined;
}

/** Whether Home says all of this in its place already, each with a button of its own: a space's row, the sign-in, the connectors and a
 *  service that doesn't run at the top, the row of an older service. Another copy of Cotal that runs a service which works is the person's
 *  choice, and no trouble. The sign-in at the top sets up the service too. */
const saidOnHome = ({ steps }: Plan, { working, connectors, signIn }: HomeSays): boolean => steps.every(step => ["ok", "unchecked"].includes(step.outcome)
  || signIn && called(step).label === SET_UP
  || [...IN_SPACES, "account", "agent-apps", "service-running"].includes(step.step) || connectors && step.step === "connectors"
  || working && step.consent === "takeover" && !step.resumesMove);

/** Whether what was found has its card on Home, or the page says it already. A question that is open always has it. */
export const cardOnHome = (found: { readonly plan: Plan; readonly asking: boolean; readonly waits?: true }, at: HomeSays): boolean =>
  found.asking || !(found.waits ? at.working && !folderStep(found.plan) : saidOnHome(found.plan, at));

/** `doing` is what the row says while the change runs, and `confirm` is what the question's own button says where it is another word. */
export interface PlanButton { label: string; doing: string; act: "folder" | "apply" | "sign-in" | "update" | "reinstall" | "move"; confirm?: string; provider?: string }

/** What one change is called. */
export const folderAction = (platform?: string) => platform === "win32"
  ? { label: "Fix folder permissions", doing: "Limiting access…", confirm: "Limit access" }
  : { label: "Fix folder permissions", doing: "Removing write access…", confirm: "Remove write access" };

const SET_UP = "Set up background service";
function called(step: PlanStep): { label: string; doing: string; confirm?: string } {
  const say = (label: string, doing: string) => ({ label, doing });
  switch (step.consent) {
    case "takeover": return step.resumesMove ? say("Finish the move", "Finishing the move…") : say("Use this app", "Moving the background service to this app…");
    case "start-stopped": return say("Start background service", "Starting the background service…");
    case "remove-old-registration": return step.finishDisconnect ? say("Finish turning it off", "Turning it off…") : say("Remove old registration", "Removing the old registration…");
    case "replace-service-registration": return say("Register again", "Registering this computer again…");
    case "fix-file-access": return say("Fix access", "Changing access to Cotal's files…");
  }
  switch (step.step) {
    case "service-running": return say("Restart background service", "Restarting the background service…");
    case "space-reconnect": return say("Try again", "Trying again…");
    case "spaces": return say("Start spaces", "Starting your spaces…");
    case "agent-apps": case "connectors": return say("Set up agent apps again", "Setting up agent apps…");
    case "sign-out-cleanup": return say("Finish signing out", "Finishing the sign-out…");
  }
  if (/set up|Setup/.test(`${step.change ?? ""} ${step.found}`)) return say(SET_UP, "Setting up the background service…");
  return step.step === "service-owner" ? say("Restore the service record", "Restoring the service record…") : say("Finish it", "Finishing…");
}

const OTHERWISE = { update: "Check for updates", reinstall: "Download installer", move: "Move to Applications" } as const;

/** The accounts that the person has to sign in to, each one once. One that isn't named is Cotal Cloud's. */
function accountsToSignIn(plan: Plan): string[] {
  const all = new Map<string, string>();
  for (const { step, outcome, space } of plan.steps) if (step === "account" && outcome === "needs-you") {
    const provider = space ?? COTAL_CLOUD_IDP;
    let key: string;
    // Nobody can sign in to something that is no address. The page still says what was found.
    try { key = canonicalProvider(provider); } catch { continue; }
    if (!all.has(key)) all.set(key, provider);
  }
  return [...all.values()];
}

/** The buttons for what was found. What Cotal can change itself has one, named after the change, or it opens the list where there are changes of
 *  more than one kind. What only the person can do has one for each account and each way out. */
export function planButtons(plan: Plan, platform?: string): PlanButton[] {
  const [first, ...others] = fixes(plan).map(called), accounts = accountsToSignIn(plan);
  const folder = folderStep(plan);
  const ways = new Set(plan.steps.flatMap(step => step.outcome === "cannot" && step.action ? [step.action] : []));
  return [
    ...first ? [others.every(other => other.label === first.label) ? { act: "apply" as const, ...first } : { act: "apply" as const, label: "Review changes", doing: "Making the changes…", confirm: "Make these changes" }] : [],
    ...accounts.map(provider => ({ act: "sign-in" as const, label: accounts.length > 1 ? `Sign in to ${hostOf(provider)}` : "Sign in", doing: "", provider })),
    ...[...ways].map(act => ({ act, label: OTHERWISE[act], doing: "" })),
    ...(folder ? [{ act: "folder" as const, ...folderAction(platform) }] : []),
  ];
}
export const planButton = (plan: Plan): PlanButton | undefined => planButtons(plan)[0];

const takeoverOf = (plan: Plan): PlanStep | undefined => fixes(plan).find(step => step.consent === "takeover" && !step.keepsAgents && !step.resumesMove);
/** Whether the change may stop agents. */
export const stopsAgents = (plan: Plan): boolean => takeoverOf(plan) !== undefined;

function changeOf(step: PlanStep, name: Name): string {
  const change = step.access ? "Change access to the files below and finish cleaning up after sign-out." : step.change || `${called(step).label}.`, spaces = spacesOf(step, name);
  return spaces.length ? `${spaces.join(", ")}: ${change}` : change;
}

/** These do more than their button can say: ask somebody else again, start agents again, or end the other way round. */
const saysMore = (step: PlanStep): boolean => step.consent === "replace-service-registration" || step.consent === "remove-old-registration" && !step.finishDisconnect || step.resumesMove === true;

/** What a person has to know before the plan runs: every change it makes and where, which copy gives way, which agents stop, which files
 *  open up. Nothing when it is the one change that the button they pressed is named after, and that button says all of it. */
export function planQuestion(plan: Plan, { name = asIs, pressed }: { name?: Name; pressed?: string } = {}): Part[] | undefined {
  const parts: Part[] = [], changes = fixes(plan), takeover = takeoverOf(plan);
  if (!changes.length) return undefined;
  const items = changes.map(step => changeOf(step, name));
  if (changes.length > 1) parts.push({ text: `This makes ${changes.length} changes:`, items });
  else if (pressed !== undefined && pressed !== called(changes[0]!).label) parts.push({ text: "Cotal checked again, and this is what it would do now:", items });
  else if (saysMore(changes[0]!)) parts.push({ text: items[0]! });
  if (takeover) {
    const copy = takeover.owner?.kind === "app" ? "another copy of the Cotal app" : "a command-line install of Cotal", agents = takeover.agents ?? [];
    const stop = takeover.agentsUnknown ? `Cotal could not list the agents it runs, so any it runs stop and don't start again by themselves.${agents.length ? " These are known to stop:" : ""}`
      : agents.length === 1 ? "This agent stops and doesn't start again by itself:" : agents.length ? `These ${agents.length} agents stop and don't start again by themselves:` : "";
    parts.push({ text: `The background service is now run by ${copy}. This moves it to this app. Your spaces and sign-in stay as they are. ${stop}`.trim(), items: agents.map(agent => `${agent.name} (${agent.application}) in ${name(agent.space)}`) });
  }
  const files = changes.flatMap(step => step.access ? [accessTargetCopy(step.access)] : []);
  if (files.length) parts.push({ text: "This changes who can open these items on this computer:", items: files });
  return parts.length ? parts : undefined;
}

const REMOVAL_REASONS: Record<string, string> = {
  authority: "Cotal couldn't confirm that registration belongs to this computer, so it left it in place.",
  "still-running": "The old connection still answers, so Cotal left its registration in place.",
  "liveness-uncertain": "Cotal couldn't confirm that the old connection ended, so it left the registration in place.",
  "registration-changing": "The registration was changing while Cotal checked it, so it stays in place.",
  unsupported: "This space doesn't support removing the old registration from here.",
  unconfirmed: "The space didn't confirm whether the registration was removed.",
};

function stepFailure(failed: PlanStep, name: Name): string {
  if (failed.step === "folder-permissions") return failed.failed ?? "Cotal couldn't confirm the folder's permissions. Check again.";
  const reason = failed.failureReason ? REMOVAL_REASONS[failed.failureReason] : undefined, space = name(failed.space ?? ""), said = ownWords(failed.detail ?? "");
  // The old registration is called removed only where the service says that it is.
  if (failed.afterRemoval === "disconnect") return `Cotal removed the old registration in ${space}, but couldn't finish disconnecting the space.`;
  if (failed.afterRemoval === "start") return [`Cotal removed the old registration in ${space}, but the space didn't connect again.`, said].filter(Boolean).join(" ");
  if (failed.failureReason === "unfinished" && failed.disconnected) return `Cotal couldn't finish disconnecting ${space}, so its old registration may still be there.`;
  return reason ?? [failed.failed, said].filter(Boolean).join(" ");
}

/** The steps a change ran, or what a check after it found. How each of them ended stays with it, also where files were opened. */
function ranSteps(value: readonly unknown[]): PlanStep[] {
  if (!value.every(readable)) throw new DaemonRefusal("OPERATION_UNKNOWN", "The background service answered in a form this app doesn't know, so Cotal can't tell what was changed.");
  return value.map(({ access, ...step }) => access || step.consent === "fix-file-access" && step.step === "sign-out-cleanup" ? { ...step, found: CLOSED_FILE } : step);
}

export interface PlanOutcome {
  /** Every change that was made and holds, in the service's own words. */
  readonly done: readonly string[];
  /** Why it isn't finished. */
  readonly failed?: string;
  /** Nobody could look at the computer again after it. */
  readonly unchecked: boolean;
  /** There is more that Cotal can change. */
  readonly more: boolean;
  /** What is left that only the person can do something about. */
  readonly yours: readonly string[];
}

/** The service left something as it was and says so in place of a change. */
const leftAsItWas = (changed: string): boolean => /^Nothing needed|\bleft it (?:alone|as it was)\b/.test(changed);
const stepKey = (step: PlanStep): string => JSON.stringify([step.step, step.space ?? "", [...step.spaces ?? []].sort()]);

/** How a change ended: what it did, what stopped it, and whether something is left, by the check that followed it. */
export function planOutcome(result: Record<string, unknown>, name = asIs): PlanOutcome {
  const steps = ranSteps(Array.isArray(result.steps) ? result.steps : []);
  const remaining = Array.isArray(result.remaining) ? ranSteps(result.remaining) : result.repaired === true ? [] : undefined, left = new Set(remaining?.map(stepKey));
  const stopped = steps.find(step => step.failed), kept = steps.find(step => step.changed && leftAsItWas(step.changed) && (!remaining || left.has(stepKey(step))));
  return {
    done: [...steps.flatMap(step => step.changed && !left.has(stepKey(step)) && !leftAsItWas(step.changed) ? [step.changed] : []), ...result.waiting === true ? ["Some of your spaces are still starting."] : []],
    ...(stopped ? { failed: stepFailure(stopped, name) } : kept ? { failed: kept.changed! } : {}),
    unchecked: remaining === undefined,
    more: remaining?.some(step => step.outcome === "fix") === true,
    yours: findings(remaining?.filter(step => step.outcome !== "fix") ?? [], name),
  };
}
