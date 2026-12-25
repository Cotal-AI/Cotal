/** What the background service finds when it checks itself, and the button that puts it right. A button says what it does,
 *  and choosing it sends the plan it was read from and nothing else. */
import { ownWords } from "./failures.js";
import { type AccessTarget, type Request } from "./model.js";
import { accessTargetCopy, readAccessTarget } from "./logout-review.js";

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

/** What the check found that somebody has to act on, in the service's own plain words. */
export function findings(steps: readonly PlanStep[]): string[] {
  return [...new Set(steps.filter(step => step.outcome !== "ok" && step.outcome !== "unchecked").map(step => step.found))];
}

/** `doing` is what the row says while the change runs. */
export interface PlanButton { label: string; doing: string; act: "apply" | "sign-in" | "update" | "reinstall" | "move"; provider?: string }

/** The one button for what was found. Its label is the change; nothing is hidden behind a general word. */
export function planButton(plan: Plan): PlanButton | undefined {
  const [first] = fixes(plan);
  if (first) {
    const apply = (label: string, doing: string): PlanButton => ({ act: "apply", label, doing });
    const takeover = fixes(plan).find(step => step.consent === "takeover");
    if (takeover) return takeover.resumesMove ? apply("Finish the move", "Finishing the move…") : apply("Use this app", "Moving the background service to this app…");
    if (first.consent === "start-stopped") return apply("Start background service", "Starting the background service…");
    if (first.consent === "remove-old-registration") return first.finishDisconnect ? apply("Finish removing", "Removing this space…") : apply("Remove old registration", "Removing the old registration…");
    if (first.consent === "replace-service-registration") return apply("Register again", "Registering this computer again…");
    if (first.consent === "fix-file-access") return apply("Fix access", "Changing access to Cotal's files…");
    if (first.step === "service-running") return apply("Restart background service", "Restarting the background service…");
    if (first.step === "space-reconnect") return apply("Try again", "Trying again…");
    if (first.step === "spaces") return apply("Start spaces", "Starting your spaces…");
    if (first.step === "agent-apps" || first.step === "connectors") return apply("Set up agent apps again", "Setting up agent apps…");
    if (first.step === "sign-out-cleanup") return apply("Finish signing out", "Finishing the sign-out…");
    if (/set up|Setup/.test(`${first.change ?? ""} ${first.found}`)) return apply("Set up background service", "Setting up the background service…");
    return first.step === "service-owner" ? apply("Restore the service record", "Restoring the service record…") : apply("Finish it", "Finishing…");
  }
  const signIn = plan.steps.find(step => step.step === "account" && step.outcome === "needs-you");
  if (signIn) return { act: "sign-in", label: "Sign in", doing: "", ...(signIn.space ? { provider: signIn.space } : {}) };
  const action = plan.steps.find(step => step.outcome === "cannot" && step.action)?.action;
  return action === "update" ? { act: "update", label: "Check for updates", doing: "" } : action === "reinstall" ? { act: "reinstall", label: "Download installer", doing: "" }
    : action === "move" ? { act: "move", label: "Move to Applications", doing: "" } : undefined;
}

/** What a person has to know before the change: which copy gives way, which agents stop, which files open up. Nothing when the
 *  button already says it all. */
export function planQuestion(plan: Plan): { text: string; items: string[] } | undefined {
  const parts: string[] = [], items: string[] = [];
  const takeover = fixes(plan).find(step => step.consent === "takeover");
  if (takeover && !takeover.keepsAgents && !takeover.resumesMove) {
    const copy = takeover.owner?.kind === "app" ? "another copy of the Cotal app" : "a command-line install of Cotal";
    const agents = takeover.agents ?? [];
    parts.push(`The background service is now run by ${copy}. This moves it to this app. Your spaces and sign-in stay as they are.`);
    if (takeover.agentsUnknown) parts.push(`Cotal could not list the agents it runs, so any it runs stop and don't start again by themselves.${agents.length ? " These are known to stop:" : ""}`);
    else if (agents.length) parts.push(agents.length === 1 ? "This agent stops and doesn't start again by itself:" : `These ${agents.length} agents stop and don't start again by themselves:`);
    items.push(...agents.map(agent => `${agent.name} (${agent.application}) in ${agent.space}`));
  }
  const files = fixes(plan).filter(step => step.access);
  if (files.length) { parts.push("This changes who can open these items on this computer:"); items.push(...files.map(step => accessTargetCopy(step.access!))); }
  if (!parts.length) return undefined;
  const others = fixes(plan).filter(step => step !== takeover && !step.access && step.change).map(step => step.change!);
  if (others.length) parts.unshift(others.join(" "));
  return { text: parts.join(" "), items };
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
