/** The Repair panel: read the plan, show what each step found and will change, ask once for a step
 *  that stops agents or moves the background service, then run that plan and nothing else. */
import { forTerminal, type AccessTarget, type Request } from "./model";
import { accessTargetCopy, readAccessTarget } from "./logout-review";

export interface RepairStepView { step: string; outcome: "ok" | "fix" | "needs-you" | "cannot" | "unchecked"; found: string; change?: string; changed?: string; failed?: string; failureReason?: string; detail?: string; consent?: "takeover" | "start-stopped" | "remove-old-registration" | "replace-service-registration" | "fix-file-access"; access?: AccessTarget; space?: string; spaces?: string[]; action?: "update" | "reinstall" | "move"; disconnected?: true; finishDisconnect?: true; agentsUnknown?: true; keepsAgents?: true; resumesMove?: true; agents?: { space: string; name: string; application: string }[]; owner?: { kind: "app" | "cli" } }
export interface RepairPlanView { digest: string; steps: RepairStepView[] }
/** What applying returned: each step as applied, and what a new check finds still needs fixing. */
/** `waiting`: the new check found spaces the background service is still starting. */
export interface RepairResultView { steps: RepairStepView[]; repaired: boolean; remaining?: RepairStepView[]; waiting?: true }

/** The same sentence the account's repair report gives for those spaces. */
const STILL_STARTING = "Some spaces on this computer are still starting.";

/** The approval for every step that needs one, in plain words. Choosing the button approves all of
 *  them, so each is named. Empty when nothing needs asking. */
export function consentCopy(plan: RepairPlanView): string {
  const list = (items: readonly string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(items);
  const parts: string[] = [];
  const takeover = plan.steps.find(step => step.outcome === "fix" && step.consent === "takeover");
  if (takeover?.resumesMove) parts.push("Repair checks which installation runs the service and finishes or undoes the move without stopping agents.");
  else if (takeover?.keepsAgents) parts.push("Use this app for the background service. Running agents keep running.");
  else if (takeover) {
    const copy = takeover.owner?.kind === "app" ? "another copy of the Cotal app" : "a command-line install of Cotal";
    const count = takeover.agents?.length ?? 0;
    const stops = takeover.agentsUnknown
      ? ` Cotal could not list the agents it runs, so any agents it runs stop and don't start again by themselves.${count ? " These are known to stop:" : ""}`
      : count ? ` ${count === 1 ? "This agent stops and doesn't start again by itself" : `These ${count} agents stop and don't start again by themselves`}:` : "";
    parts.push(`The background service is now run by ${copy}. Repair moves it to this app, so that copy stops running it. Your spaces and sign-in stay as they are.${stops}`);
  }
  if (plan.steps.some(step => step.outcome === "fix" && step.consent === "start-stopped")) parts.push("The background service was stopped on this computer. Repair starts it again.");
  const stale = plan.steps.filter(step => step.outcome === "fix" && step.consent === "remove-old-registration" && step.space);
  if (stale.length) {
    const hosted = stale.filter(step => !step.disconnected).map(step => step.space!), left = stale.filter(step => step.disconnected && !step.finishDisconnect).map(step => step.space!);
    const where = [
      ...(hosted.length ? [`in ${list(hosted)} and starts ${hosted.length === 1 ? "its agent host" : "their agent hosts"} again`] : []),
      ...(left.length ? [`${hosted.length ? "" : "in "}${list(left)}, which ${left.length === 1 ? "stays" : "stay"} disconnected from this computer`] : []),
    ];
    if (where.length) parts.push(`Repair ${parts.length ? "also " : ""}removes this computer's old agent host registration ${where.join(", and in ")}. If an older copy still answers there, Repair leaves it alone.`);
    const unfinished = stale.filter(step => step.finishDisconnect).map(step => step.space!);
    if (unfinished.length) parts.push(`Repair finishes disconnecting ${list(unfinished)} from this computer.`);
  }
  if (plan.steps.some(step => step.outcome === "fix" && step.consent === "replace-service-registration"))
    parts.push("Repair closes the old registration request and sends a new one. The space owner will be asked to approve this computer again.");
  if (plan.steps.some(step => step.outcome === "fix" && step.consent === "fix-file-access"))
    parts.push("Repair changes who can open the listed items on this computer.");
  return parts.join(" ");
}

/** The button label: one plain verb for what applying does. `retried` marks a plan that already
 *  stopped at a step: its apply button is not offered again unchanged. */
export function applyLabel(plan: RepairPlanView, retried = false): string {
  if (retried || !plan.steps.some(step => step.outcome === "fix")) return signInNeeded(plan) ? "Sign in" : updateNeeded(plan) ? "Check for updates" : reinstallNeeded(plan) ? "Download installer" : moveNeeded(plan) ? "Move to Applications" : "Done";
  return plan.steps.some(step => step.consent === "takeover" && step.outcome === "fix" && !step.resumesMove) ? "Use this app" : "Repair";
}

/** This copy runs from a disk image or App Translocation: moving it to Applications is the fix. */
export function moveNeeded(plan: RepairPlanView): boolean {
  return plan.steps.some(step => step.outcome === "cannot" && step.action === "move");
}

/** The service record can't be verified: installing Cotal again replaces it. Repair can't. */
export function reinstallNeeded(plan: RepairPlanView): boolean {
  return plan.steps.some(step => step.outcome === "cannot" && step.action === "reinstall");
}

/** A newer copy of Cotal runs the service: updating this app is the fix, not a move. */
export function updateNeeded(plan: RepairPlanView): boolean {
  return plan.steps.some(step => step.outcome === "cannot" && step.action === "update");
}

/** What a row left after Repair offers: its one button. */
export type RepairRowAction = "repair" | "finish-removal" | "sign-in" | "update" | "reinstall" | "move";
export interface RepairResultRow { key: string; text: string; outcome: string; action?: RepairRowAction; provider?: string }
/** The screen after applying: one line for what was fixed, then only what still needs the person. */
export interface RepairResultScreen { line: string; rows: RepairResultRow[] }

const ROW_BUTTON: Record<RepairRowAction, string> = { repair: "Repair again", "finish-removal": "Repair", "sign-in": "Sign in", update: "Check for updates", reinstall: "Download installer", move: "Move to Applications" };
/** One row per step and space: a step named by the run and again by the new check is one row. */
export const stepKey = (step: RepairStepView): string => `${step.step}|${step.space ?? ""}|${(step.spaces ?? []).join(",")}`;

function rowAction(step: RepairStepView): RepairRowAction | undefined {
  if (step.outcome === "fix") return "repair";
  if (step.step === "account" && step.outcome === "needs-you") return "sign-in";
  return step.outcome === "cannot" ? step.action : undefined;
}

/** A run's words for a step it left as it was: not a fix, whatever the new check says. */
const leftAsItWas = (changed: string): boolean => /^Nothing needed|\bleft it (?:alone|as it was)\b/.test(changed);
const removalReasons = {
  authority: "Cotal couldn't confirm that registration belongs to this computer, so it left it in place.",
  "still-running": "The old agent host is still running, so Cotal left its registration in place.",
  "liveness-uncertain": "Cotal couldn't confirm that the old agent host stopped, so it left the registration in place.",
  "registration-changing": "The registration was changing while Repair checked it, so Cotal left it in place.",
  unsupported: "This space doesn't support removing the old registration through Repair.",
  unconfirmed: "The space didn't confirm whether the registration was removed.",
} as const;

function removalFailure(step: RepairStepView): string {
  if (step.failureReason === "unfinished" && step.disconnected) return `Cotal removed the old registration in ${step.space}, but couldn't finish disconnecting the space.`;
  const reason = step.failureReason && Object.hasOwn(removalReasons, step.failureReason) ? removalReasons[step.failureReason as keyof typeof removalReasons] : undefined;
  return [step.failureReason === "unfinished" ? `Repair could not finish the step in ${step.space}.` : `${step.found} Repair could not remove the old registration.`, reason].filter(Boolean).join(" ");
}

/** What the person approves about one fix step: what changes, where, and which agents stop. */
function approvalOf(step: RepairStepView): string {
  const agents = (step.agents ?? []).map(agent => `${agent.space}/${agent.name}/${agent.application}`).sort();
  const { access } = step;
  return JSON.stringify([step.step, step.consent ?? "", step.space ?? "", [...(step.spaces ?? [])].sort(), agents, step.agentsUnknown === true, step.keepsAgents === true, step.resumesMove === true, step.owner?.kind ?? "", step.disconnected === true, step.finishDisconnect === true, step.action ?? "", access && [access.path, access.kind, access.from, access.to]]);
}

/** A fresh plan may run without asking again only when every change it would make was approved
 *  exactly as it stands: the same step, spaces and agents. Anything new or different is shown first. */
export function approvedAlready(fresh: RepairPlanView, approved: RepairPlanView): boolean {
  const given = new Set(approved.steps.filter(step => step.outcome === "fix").map(approvalOf));
  const changes = fresh.steps.filter(step => step.outcome === "fix");
  // What the window shows of a file access step does not say which sign-out or which file it is for. The digest does.
  if (fresh.digest !== approved.digest && changes.some(step => step.consent === "fix-file-access" || step.keepsAgents)) return false;
  return changes.length > 0 && changes.every(step => given.has(approvalOf(step)));
}

export function resultScreen(result: RepairResultView): RepairResultScreen {
  const steps = result.steps;
  const failed = steps.find(step => step.failed);
  // A repaired computer was checked again and nothing was left.
  const remaining = result.remaining ?? (result.repaired ? [] : undefined);
  const left = new Set((remaining ?? []).map(stepKey));
  // Fixed: the step changed something and the new check no longer finds it.
  const fixed = steps.flatMap(step => step.changed && !left.has(stepKey(step)) && !leftAsItWas(step.changed) ? [step.changed] : []);
  const rows = new Map<string, RepairResultRow>();
  const add = (step: RepairStepView) => {
    if (step.outcome === "ok" || step.outcome === "unchecked" || rows.has(stepKey(step))) return;
    const action = rowAction(step);
    rows.set(stepKey(step), { key: stepKey(step), text: step.found, outcome: step.outcome, ...(action ? { action } : {}), ...(action === "sign-in" && step.space ? { provider: step.space } : {}) });
  };
  if (failed) rows.set(stepKey(failed), { key: stepKey(failed), text: failed.step === "stale-registration" ? removalFailure(failed) : failed.step === "service-registration" ? `Repair couldn't finish. ${failed.failed}` : failed.failed!, outcome: "failed", ...(failed.failureReason === "unfinished" && failed.disconnected ? { action: "finish-removal" } : {}) });
  if (remaining) remaining.forEach(add);
  // No new check: a step the run left as it was is still left, never a fix.
  else steps.filter(step => step.changed && leftAsItWas(step.changed)).forEach(add);
  const count = rows.size;
  const tail = failed ? (fixed.length ? "Then Repair stopped at a step it couldn't finish." : "Repair stopped at a step it couldn't finish.")
    : !remaining ? "Repair couldn't check this computer again."
    : fixed.length ? "" : count ? (count === 1 ? "1 step still needs you." : `${count} steps still need you.`) : result.waiting ? "" : "Nothing needed to change.";
  // The new check found spaces the background service is still starting: Repair changes nothing for them.
  return { line: [...fixed, tail, result.waiting ? STILL_STARTING : ""].filter(Boolean).join(" "), rows: [...rows.values()] };
}

/** What Details shows for a failed step: the service's words, unless they are written for a terminal
 *  (a command, a path or an address), in which case the step's own plain words (rule 0). */
export function failedDetail(step: RepairStepView): string {
  if (step.step === "stale-registration") return removalFailure(step);
  return step.detail && !forTerminal(step.detail) ? step.detail : step.failed ?? "Repair could not finish this step.";
}

/** A sign-in only the person can give: Repair cannot fix it, so its one button is Sign in. */
export function signInNeeded(plan: RepairPlanView): boolean {
  return signInStep(plan) !== undefined;
}

export function signInStep(plan: RepairPlanView): RepairStepView | undefined {
  return plan.steps.find(step => step.step === "account" && step.outcome === "needs-you");
}

/** Consents the person gives by choosing the apply button. */
export function consents(plan: RepairPlanView): NonNullable<RepairStepView["consent"]>[] {
  return [...new Set(plan.steps.flatMap(step => step.outcome === "fix" && step.consent ? [step.consent] : []))];
}

export type RepairHandover = { target: string; until: number };

/** The two Repair requests. While an installed update may still be handing the service over, both carry the same fact. */
export function repairPlanRequest(space: string | undefined, handover: RepairHandover | undefined): Request {
  return { op: "repair-plan", ...(space ? { space } : {}), ...(handover ? { handover } : {}) };
}
export function repairApplyRequest(digest: string, consent: string[], space: string | undefined, handover: RepairHandover | undefined): Request {
  return { op: "repair-apply", digest, consent, ...(space ? { space } : {}), ...(handover ? { handover } : {}) };
}

export function renderRepair(root: HTMLElement, plan: RepairPlanView, retried = false): void {
  root.querySelector("#repair-title")!.textContent = "Repair this computer";
  root.querySelector<HTMLElement>("#repair-cancel")!.hidden = false;
  const list = root.querySelector<HTMLOListElement>("#repair-steps")!;
  list.replaceChildren(...plan.steps.map(step => {
    const li = document.createElement("li");
    li.dataset.outcome = step.outcome;
    const found = document.createElement("span"); found.textContent = step.found;
    li.append(found);
    const next = step.failed ?? step.changed ?? (step.outcome === "fix" ? step.access ? accessTargetCopy(step.access) : step.change : undefined);
    if (next) { const change = document.createElement("small"); change.textContent = next; li.append(change); }
    if (step.failed) li.dataset.outcome = "failed";
    return li;
  }));
  const consent = root.querySelector<HTMLElement>("#repair-consent")!;
  const agents = root.querySelector<HTMLUListElement>("#repair-agents")!;
  const copy = retried ? "" : consentCopy(plan);
  consent.textContent = copy; consent.hidden = !copy;
  const stopping = retried ? [] : plan.steps.find(step => step.consent === "takeover" && step.outcome === "fix")?.agents ?? [];
  agents.replaceChildren(...stopping.map(agent => { const li = document.createElement("li"); li.textContent = `${agent.name} (${agent.application}) in ${agent.space}`; return li; }));
  agents.hidden = !stopping.length;
  root.querySelector<HTMLButtonElement>("#repair-apply")!.textContent = applyLabel(plan, retried);
}

/** The finished screen: the result, the remaining actions, and a way home. */
export function renderRepairResult(root: HTMLElement, screen: RepairResultScreen, act: (action: RepairRowAction, provider?: string) => void): void {
  root.querySelector("#repair-title")!.textContent = screen.line;
  root.querySelector<HTMLOListElement>("#repair-steps")!.replaceChildren(...screen.rows.map((row, index) => {
    const li = document.createElement("li");
    li.dataset.outcome = row.outcome; li.className = "repair-left";
    const text = document.createElement("span"); text.textContent = row.text; text.id = `repair-left-${index}`;
    li.append(text);
    if (row.action) {
      const action = row.action, button = document.createElement("button");
      button.type = "button"; button.className = "button"; button.textContent = ROW_BUTTON[action];
      // Two rows can carry the same label: the row's own sentence tells them apart for a screen reader.
      button.setAttribute("aria-describedby", text.id);
      button.addEventListener("click", () => act(action, row.provider));
      li.append(button);
    }
    return li;
  }));
  for (const id of ["#repair-consent", "#repair-agents", "#repair-cancel"]) root.querySelector<HTMLElement>(id)!.hidden = true;
  root.querySelector<HTMLButtonElement>("#repair-apply")!.textContent = "Home";
}

export type RepairRequest = (request: Request & { digest?: string; consent?: string[] }) => Promise<Record<string, unknown>>;

/** Validate a plan the background service returned before the window trusts it. */
export function readPlan(value: Record<string, unknown>, platform?: string): RepairPlanView {
  if (typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest) || !Array.isArray(value.steps)) throw new Error("Repair returned an unsupported plan.");
  const steps = value.steps.map((raw): RepairStepView => {
    if (!raw || typeof raw !== "object" || typeof raw.step !== "string" || typeof raw.found !== "string" || !["ok", "fix", "needs-you", "cannot", "unchecked"].includes(raw.outcome)) throw new Error("Repair returned an unsupported step.");
    if (Object.hasOwn(raw, "access") || raw.consent === "fix-file-access") {
      const access = readAccessTarget(raw.access);
      if (!access || raw.step !== "sign-out-cleanup" || raw.outcome !== "fix" || raw.consent !== "fix-file-access"
        || (platform !== "linux" && platform !== "darwin")) throw new Error("Repair returned an unsupported file access step.");
      return { step: "sign-out-cleanup", outcome: "fix", found: "Cotal can’t open an item it needs to finish cleaning up after sign-out.", consent: "fix-file-access", access };
    }
    return raw as RepairStepView;
  });
  return { digest: value.digest, steps };
}

/** What Repair answered after running a plan. */
export function readResult(value: Record<string, unknown>): RepairResultView {
  return { steps: Array.isArray(value.steps) ? value.steps : [], repaired: value.repaired === true, ...(Array.isArray(value.remaining) ? { remaining: value.remaining } : {}), ...(value.waiting === true ? { waiting: true as const } : {}) };
}
