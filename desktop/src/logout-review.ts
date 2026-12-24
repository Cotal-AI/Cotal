import { applicationName, shownAgentName } from "./agents";
import { beginActionProgress, creditPress, progressCopy } from "./action-progress";
import { approvalUrl, DaemonRefusal, isCotalCloudIdp, logoutFailureOutcome, type AccessTarget, type LogoutAccount, type LogoutFile, type Request, type ReviewedLogout } from "./model";

type SpaceReview = { space: string; agents: { id: string; name: string; application: string }[] | null };
type AccessOutcome = "changed" | "changed-not-confirmed" | "not-changed";
type LogoutReview = Omit<ReviewedLogout, "spaces"> & { kind: "logout-review"; spaces: SpaceReview[] };
type ReviewTarget = { provider: string; localFile?: LogoutFile };

const reviewRequired = "Review which agents will stop before you sign out. Nothing was stopped or signed out.";
const serviceRestart = "Cotal can’t show what signing out stops until its background service restarts. Restart it, then sign out again. Nothing was stopped or signed out.";
export const accessRestored = "Cotal can read its files again. You’re still signed in.";
export const accessMore = "Cotal found more items it can’t open.";
export const accessChanged = "These items changed since you were asked. Nothing was changed.";

export function readAccessTarget(value: unknown): AccessTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { path, kind, from, to, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length || typeof path !== "string" || !path || path.length > 4096
    || /[\\\p{Cc}]/u.test(path) || /^[A-Za-z]:/.test(path) || path !== "." && path.split("/").some(part => !part || part === "." || part === "..")
    || kind !== "file" && kind !== "folder" || typeof from !== "string" || typeof to !== "string"
    || from.length !== 4 || to.length !== 4 || !/^[0-7]{4}$/.test(from) || !/^[0-7]{4}$/.test(to)) return;
  const before = parseInt(from, 8), after = parseInt(to, 8);
  if ((before & after) !== before || ((before ^ after) & ~0o700) !== 0 || before === after) return;
  return { path, kind, from, to };
}

export function accessTargets(error: unknown, platform: string): AccessTarget[] | undefined {
  if (platform !== "linux" && platform !== "darwin" || !(error instanceof DaemonRefusal)
    || error.code !== "REVIEW_REQUIRED" && error.detail?.fix !== "permissions") return;
  const repair = error.repair as { targets?: unknown } | undefined;
  if (!repair || Object.keys(repair).length !== 1 || !Array.isArray(repair.targets) || !repair.targets.length) return;
  const targets = repair.targets.map(readAccessTarget);
  if (targets.some(target => !target) || new Set(targets.map(target => target?.path)).size !== targets.length) return;
  return targets as AccessTarget[];
}

function accessPath({ path }: AccessTarget): string { return path === "." ? "Cotal folder" : path; }

export function accessTargetCopy(target: AccessTarget): string {
  const added = parseInt(target.from, 8) ^ parseInt(target.to, 8);
  const open = target.kind === "folder" && (added & 0o500) !== 0;
  const change = open ? `your account can open${added & 0o200 ? " and change" : ""} it again`
    : target.kind === "file" && added === 0o400 ? "your account can read it again"
      : target.kind === "file" && added === 0o600 ? "your account can read and change it again"
        : `access changes from ${target.from} to ${target.to}`;
  return `${accessPath(target)}: ${change}`;
}

export function openAccessQuestion(targets: readonly AccessTarget[], lead = ""): string {
  const copy = [lead, "Cotal can’t open these items, so it can’t sign out. This changes who can open them on this computer. It doesn’t sign you out."].filter(Boolean).join(" ");
  document.getElementById("account-confirm-title")!.textContent = "Let Cotal read its files again?";
  document.getElementById("account-confirm-copy")!.textContent = copy;
  const rows = targets.map(target => Object.assign(document.createElement("li"), { textContent: accessTargetCopy(target) }));
  const list = document.getElementById("account-confirm-spaces")!;
  list.setAttribute("aria-label", "Items whose access would change");
  list.replaceChildren(...rows);
  document.getElementById("account-confirm")!.textContent = "Fix access";
  return [copy, ...rows.map(row => row.textContent)].join(" ");
}

export function bindLocalAccessRecovery(onPress: () => void): void {
  const button = Object.assign(document.createElement("button"), {
    id: "account-outcome-local", className: "text-button", type: "button", textContent: "Sign out on this computer only", hidden: true,
  });
  document.getElementById("account-outcome-retry")!.after(button);
  button.addEventListener("click", onPress);
}

export function renderLocalAccessRecovery(show: boolean, busy: boolean): void {
  const button = document.querySelector<HTMLButtonElement>("#account-outcome-local")!;
  button.hidden = !show;
  button.disabled = busy;
}

export function accessResultCopy(result: Record<string, unknown>, expected: readonly AccessTarget[]): string | undefined {
  if (result.kind !== "logout-repair" || !Array.isArray(result.targets) || result.targets.length !== expected.length) throw new Error();
  const groups: Record<AccessOutcome, string[]> = { changed: [], "changed-not-confirmed": [], "not-changed": [] };
  let stopped = false;
  for (const [i, target] of expected.entries()) {
    const raw = result.targets[i];
    if (!raw || typeof raw !== "object") throw new Error();
    const { outcome, ...rest } = raw;
    const row = readAccessTarget(rest);
    if (!row || row.path !== target.path || row.kind !== target.kind || row.from !== target.from || row.to !== target.to
      || (outcome !== "changed" && outcome !== "changed-not-confirmed" && outcome !== "not-changed")
      || stopped && outcome !== "not-changed") throw new Error();
    groups[outcome as AccessOutcome].push(accessPath(target));
    if (outcome !== "changed") stopped = true;
  }
  if (!stopped) return;
  return ([
    ["Changed", groups.changed], ["Changed, but Cotal still can’t open it", groups["changed-not-confirmed"]], ["Not changed", groups["not-changed"]],
  ] as const).filter(([, paths]) => paths.length).map(([label, paths]) => [label, ...paths].join("\n")).join("\n\n");
}

export function accessFailureCopy(error: unknown): string {
  if (error instanceof DaemonRefusal) {
    if (error.detail?.stateChanged === true) return "Cotal can read its files again. Nothing was changed. Check again before signing out.";
    if (error.code === "LOGIN_IN_PROGRESS") return "Another sign-in or sign-out is in progress. Check again when it finishes.";
  }
  return "Cotal couldn’t confirm whether it changed access. Check again to see what it can open now.";
}


function invalidReview(): never { throw new Error("Cotal couldn’t read the sign-out review. Nothing was stopped or signed out."); }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidReview();
  return value as Record<string, unknown>;
}

function fields(row: Record<string, unknown>, ...keys: string[]): void {
  if (Object.keys(row).length !== keys.length || !keys.every(key => Object.hasOwn(row, key))) invalidReview();
}

function accountOf(value: unknown): LogoutAccount {
  const row = record(value);
  if (row.kind === "signed-in" && typeof row.owner === "string" && /^[0-9a-f]{64}$/.test(row.owner)) {
    fields(row, "kind", "owner");
    return { kind: row.kind, owner: row.owner };
  }
  if (row.kind !== "absent") invalidReview();
  fields(row, "kind");
  return { kind: row.kind };
}

export function spaceOf(value: unknown, spaces: Set<string>): SpaceReview {
  const row = record(value);
  fields(row, "space", "agents");
  if (typeof row.space !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(row.space) || spaces.has(row.space)) invalidReview();
  spaces.add(row.space);
  if (row.agents === null) return { space: row.space, agents: null };
  if (!Array.isArray(row.agents)) invalidReview();
  const ids = new Set<string>();
  const agents = row.agents.map((value: unknown) => {
    const { id, name, application, ...extra } = record(value);
    if (Object.keys(extra).length || typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || ids.has(id)
      || typeof name !== "string" || typeof application !== "string") invalidReview();
    ids.add(id);
    return { id, name, application };
  });
  return { space: row.space, agents };
}

function normalizeProvider(value: string): string {
  const url = new URL(approvalUrl(value));
  if (url.search || url.hash) invalidReview();
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function parseReview(value: unknown): LogoutReview {
  const row = record(value);
  fields(row, "kind", "idp", "mode", "account", "spaces");
  const { kind, idp, mode } = row;
  if (kind !== "logout-review" || typeof idp !== "string" || idp !== normalizeProvider(idp)
    || (mode !== "ordinary" && mode !== "local" && mode !== "local-only") || !Array.isArray(row.spaces)) invalidReview();
  const spaces = new Set<string>();
  return { kind, idp, mode, account: accountOf(row.account), spaces: row.spaces.map(row => spaceOf(row, spaces)) };
}

export function reviewFor(value: unknown, target: ReviewTarget): LogoutReview {
  const review = parseReview(value);
  if (review.idp !== normalizeProvider(target.provider) || review.mode !== (target.localFile ? "local-only" : "ordinary")) invalidReview();
  return review;
}

export function changedLogoutAccount(previous: ReviewedLogout, { account }: LogoutReview): string | undefined {
  if (account.kind === "absent") return previous.account.kind === "absent" ? undefined
    : "This account is already signed out on this computer. Nothing was stopped.";
  if (previous.account.kind !== "signed-in" || previous.account.owner !== account.owner) {
    return "A different account is signed in now. Nothing was stopped or signed out. Check the account, then sign out again.";
  }
}

export function logoutReviewRequest(target: ReviewTarget): Request {
  return { op: "logout-review", idp: target.provider, ...(target.localFile ? { localOnly: true } : {}) };
}

export function logoutRequest(target: ReviewTarget, reviewed: ReviewedLogout): Request {
  return { ...logoutReviewRequest(target), op: "logout", stopAgents: true, reviewed };
}

export function reviewedLogout({ idp, mode, account, spaces }: LogoutReview): ReviewedLogout {
  return { idp, mode, account, spaces: spaces.map(({ space, agents }) => ({ space, agents: agents?.map(agent => agent.id) ?? null })) };
}

function stopping(agents: readonly string[]): string {
  const list = new Intl.ListFormat("en", { type: "conjunction" }).format(agents);
  return `stops ${agents.length} running agent${agents.length === 1 ? "" : "s"} (${list}) and `;
}

function localCopy(provider: string, file: LogoutFile, agents: readonly string[]): string {
  const host = isCotalCloudIdp(provider) ? "Cotal Cloud" : new URL(provider).host;
  const local = `This ${agents.length ? stopping(agents) : ""}disconnects your spaces on this computer.`;
  const remote = `It does not revoke your sign-in at ${host}.`;
  return file === "session" ? `${local} ${remote}` : `${local} Those spaces stay listed at ${host} until you remove this computer there. ${remote}`;
}

export function logoutReviewCopy(review: LogoutReview, localFile: LogoutFile | undefined, spaceLabel: (space: string) => string): string {
  const agents = review.spaces.flatMap(row => row.agents ?? []).map(agentLabel);
  const unknown = review.spaces.filter(row => row.agents === null).map(row => spaceLabel(row.space));
  const base = localFile ? localCopy(review.idp, localFile, agents)
    : `Signing out ${agents.length ? stopping(agents) : ""}disconnects this computer from your spaces${agents.length ? "" : " and ends your sign-in here"}. Your spaces come back automatically when you sign in again.`;
  const list = new Intl.ListFormat("en", { type: "conjunction" }).format(unknown);
  return list ? `${base} Cotal couldn’t check which agents are running in ${list}. Any agents there stop too.` : base;
}

/** Open the question and return the sentence a reopened one starts with. */
export function openLogoutQuestion(providerName: string, localOnly: boolean, reopened: boolean): string {
  const label = localOnly ? "Sign out on this computer only" : "Sign out";
  const warning = reopened ? `${reviewRequired} ` : "";
  document.getElementById("account-confirm-title")!.textContent = localOnly ? `${label}?` : `Sign out of ${providerName}?`;
  document.getElementById("account-confirm-copy")!.textContent = warning.trimEnd();
  document.getElementById("account-confirm-spaces")!.replaceChildren();
  document.getElementById("account-confirm")!.textContent = label;
  return warning;
}

let endReviewProgress: (() => void) | undefined;

export function renderAccountConfirmation(action: { kind: string; reviewed?: ReviewedLogout; reviews?: unknown } | undefined, busy: boolean, signingIn: boolean): void {
  const checking = action?.kind === "logout" && !action.reviewed || action?.kind === "disconnect" && !action.reviews;
  const confirm = document.querySelector<HTMLButtonElement>("#account-confirm")!;
  confirm.disabled = busy || signingIn || checking;
  if (checking) confirm.setAttribute("aria-describedby", "action-progress");
  else confirm.removeAttribute("aria-describedby");
  document.querySelector<HTMLButtonElement>("#account-cancel")!.disabled = busy || signingIn;
  const region = document.getElementById("account-confirmation")!;
  region.hidden = !action;
  region.setAttribute("aria-busy", String(busy));
  if (checking && !endReviewProgress) {
    // The question hides the button that was pressed, so the sentence shows the spinner.
    creditPress(undefined);
    endReviewProgress = beginActionProgress(progressCopy.reviewSignOut, "account-confirm-copy");
  } else if (!checking) {
    endReviewProgress?.();
    endReviewProgress = undefined;
  }
}

export function agentLabel(agent: { name: string; application: string }): string {
  return `${shownAgentName(agent.name)} (${applicationName(agent.application)})`;
}

export function logoutOutcome(error: unknown, spaceLabel: (space: string) => string, reading: boolean, localOnly: boolean) {
  if (reading && error instanceof DaemonRefusal && ["UNKNOWN_OP", "UNKNOWN_FIELD", "VERSION_MISMATCH"].includes(error.code)) {
    return { summary: serviceRestart, detail: "", action: { kind: "restart-service", label: "Restart background service" } as const };
  }
  const out = logoutFailureOutcome(error, spaceLabel, agentLabel);
  const plain = reading && out.action.kind === "retry" ? { ...out, summary: out.detail || out.summary, detail: "" } : out;
  return localOnly && (reading || out.action.kind === "local-only") ? { ...plain, action: { kind: "none" } as const } : plain;
}
