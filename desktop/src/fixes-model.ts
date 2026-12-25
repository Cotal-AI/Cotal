/** What the background service finds when it checks itself, and the button that puts it right. A button says what it does, or opens the
 *  list of everything it would do, and choosing it sends the plan it was read from and nothing else. */
import { ownWords } from "./failures.js";
import { type AccessTarget, type Request } from "./model.js";
import { accessTargetCopy, readAccessTarget } from "./logout-review.js";
import type { Part } from "./question.js";

type Consent = "takeover" | "start-stopped" | "remove-old-registration" | "replace-service-registration" | "fix-file-access";
export interface PlanStep { step: string; outcome: "ok" | "fix" | "needs-you" | "cannot" | "unchecked"; found: string; change?: string; changed?: string; failed?: string; failureReason?: string; detail?: string; consent?: Consent; access?: AccessTarget; space?: string; spaces?: string[]; action?: "update" | "reinstall" | "move"; disconnected?: true; finishDisconnect?: true; agentsUnknown?: true; keepsAgents?: true; resumesMove?: true; agents?: { space: string; name: string; application: string }[]; owner?: { kind: "app" | "cli" } }
export interface Plan { digest: string; steps: PlanStep[] }
export type Handover = { target: string; until: number };

/** Validate a plan the background service returned before the window trusts it. */
export function readPlan(value: Record<string, unknown>, platform?: string): Plan {
  if (typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest) || !Array.isArray(value.steps)) throw new Error("The background service returned an unsupported check.");
  return { digest: value.digest, steps: readSteps(value.steps, platform) };
}

export function readSteps(value: readonly unknown[], platform?: string): PlanStep[] {
  return value.map(item => {
    const raw = item as PlanStep | null;
    if (!raw || typeof raw !== "object" || typeof raw.step !== "string" || typeof raw.found !== "string" || !["ok", "fix", "needs-you", "cannot", "unchecked"].includes(raw.outcome)) throw new Error("The background service returned an unsupported check.");
    if (Object.hasOwn(raw, "access") || raw.consent === "fix-file-access") {
      const access = readAccessTarget(raw.access);
      if (!access || raw.step !== "sign-out-cleanup" || raw.outcome !== "fix" || raw.consent !== "fix-file-access"
        || (platform !== "linux" && platform !== "darwin")) throw new Error("The background service returned an unsupported file access step.");
      return { step: "sign-out-cleanup", outcome: "fix", found: "Cotal can’t open an item it needs to finish cleaning up after sign-out.", consent: "fix-file-access", access };
    }
    return raw;
  });
}

export const planRequest = (space?: string, handover?: Handover): Request => ({ op: "repair-plan", ...(space ? { space } : {}), ...(handover ? { handover } : {}) });
export const applyRequest = (plan: Plan, space?: string, handover?: Handover): Request => ({ op: "repair-apply", digest: plan.digest, consent: consents(plan), ...(space ? { space } : {}), ...(handover ? { handover } : {}) });

const fixes = (plan: Plan) => plan.steps.filter(step => step.outcome === "fix");
export const consents = (plan: Plan): Consent[] => [...new Set(fixes(plan).flatMap(step => step.consent ? [step.consent] : []))];

type Name = (space: string) => string;
const asIs: Name = space => space;
const spacesOf = (step: PlanStep, name: Name): string[] => (step.spaces ?? (step.space ? [step.space] : [])).map(name);
/** These steps are about a space, and their sentence doesn't always say which. */
const IN_SPACES = ["stale-registration", "service-registration", "space-reconnect", "spaces"];

/** What the check found that somebody has to act on, in the service's own plain words. */
export function findings(steps: readonly PlanStep[], name = asIs): string[] {
  return [...new Set(steps.filter(step => step.outcome !== "ok" && step.outcome !== "unchecked").map(step => {
    const unsaid = IN_SPACES.includes(step.step) && !spacesOf(step, asIs).some(space => step.found.includes(space)) ? spacesOf(step, name) : [];
    return unsaid.length ? `${unsaid.join(", ")}: ${step.found}` : step.found;
  }))];
}

/** `doing` is what the row says while the change runs, and `confirm` is what the question's own button says where it is another word. */
export interface PlanButton { label: string; doing: string; act: "apply" | "sign-in" | "update" | "reinstall" | "move"; confirm?: string; provider?: string }

/** What one change is called. */
function called(step: PlanStep): { label: string; doing: string } {
  const say = (label: string, doing: string) => ({ label, doing });
  switch (step.consent) {
    case "takeover": return step.resumesMove ? say("Finish the move", "Finishing the move…") : say("Use this app", "Moving the background service to this app…");
    case "start-stopped": return say("Start background service", "Starting the background service…");
    case "remove-old-registration": return step.finishDisconnect ? say("Finish removing", "Removing this space…") : say("Remove old registration", "Removing the old registration…");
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
  if (/set up|Setup/.test(`${step.change ?? ""} ${step.found}`)) return say("Set up background service", "Setting up the background service…");
  return step.step === "service-owner" ? say("Restore the service record", "Restoring the service record…") : say("Finish it", "Finishing…");
}

/** The one button for what was found. Its label is the change. Where it would make changes of more than one kind, it opens the list of them. */
export function planButton(plan: Plan): PlanButton | undefined {
  const [first, ...others] = fixes(plan).map(called);
  if (first) return others.every(other => other.label === first.label) ? { act: "apply", ...first } : { act: "apply", label: "Review changes", doing: "Making the changes…", confirm: "Make these changes" };
  const signIn = plan.steps.find(step => step.step === "account" && step.outcome === "needs-you");
  if (signIn) return { act: "sign-in", label: "Sign in", doing: "", ...(signIn.space ? { provider: signIn.space } : {}) };
  const action = plan.steps.find(step => step.outcome === "cannot" && step.action)?.action;
  return action === "update" ? { act: "update", label: "Check for updates", doing: "" } : action === "reinstall" ? { act: "reinstall", label: "Download installer", doing: "" }
    : action === "move" ? { act: "move", label: "Move to Applications", doing: "" } : undefined;
}

const takeoverOf = (plan: Plan): PlanStep | undefined => fixes(plan).find(step => step.consent === "takeover" && !step.keepsAgents && !step.resumesMove);
/** Whether the change may stop agents. */
export const stopsAgents = (plan: Plan): boolean => takeoverOf(plan) !== undefined;

function changeOf(step: PlanStep, name: Name): string {
  const change = step.access ? "Change access to the files below and finish cleaning up after sign-out." : step.change || `${called(step).label}.`, spaces = spacesOf(step, name);
  return spaces.length ? `${spaces.join(", ")}: ${change}` : change;
}

/** What a person has to know before the plan runs: every change it makes and where, which copy gives way, which agents stop, which files
 *  open up. Nothing when it is the one change that the button they pressed is named after, and it does none of these. */
export function planQuestion(plan: Plan, { name = asIs, pressed }: { name?: Name; pressed?: string } = {}): Part[] | undefined {
  const parts: Part[] = [], changes = fixes(plan), takeover = takeoverOf(plan);
  if (!changes.length) return undefined;
  const items = changes.map(step => changeOf(step, name));
  if (changes.length > 1) parts.push({ text: `This makes ${changes.length} changes:`, items });
  else if (pressed !== undefined && pressed !== called(changes[0]!).label) parts.push({ text: "Cotal checked again, and this is what it would do now:", items });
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
  "still-running": "The old agent host is still running, so Cotal left its registration in place.",
  "liveness-uncertain": "Cotal couldn't confirm that the old agent host stopped, so it left the registration in place.",
  "registration-changing": "The registration was changing while Cotal checked it, so it stays in place.",
  unsupported: "This space doesn't support removing the old registration from here.",
  unconfirmed: "The space didn't confirm whether the registration was removed.",
};

/** Why the change stopped, or nothing when every step finished. */
export function planFailure(steps: readonly PlanStep[]): string | undefined {
  const failed = steps.find(step => step.failed);
  if (!failed) return undefined;
  const reason = failed.failureReason ? REMOVAL_REASONS[failed.failureReason] : undefined;
  if (failed.failureReason === "unfinished" && failed.disconnected) return `Cotal removed the old registration in ${failed.space}, but couldn't finish disconnecting the space.`;
  return reason ?? [failed.failed, ownWords(failed.detail ?? "")].filter(Boolean).join(" ");
}
