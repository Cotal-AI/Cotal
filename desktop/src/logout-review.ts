import { applicationName, shownAgentName } from "./agents";
import { progressCopy } from "./action-progress";
import { approvalUrl, DaemonRefusal, isCotalCloudIdp, logoutFailureOutcome, type Request } from "./model";

type LogoutMode = "ordinary" | "local" | "local-only";
type LogoutAccount = { kind: "signed-in"; owner: string } | { kind: "absent" };
type SpaceReview = { space: string; agents: { id: string; name: string; application: string }[] | null };
export type LogoutFile = "account-spaces" | "meshes" | "daemon" | "session";
export type ReviewedLogout = {
  idp: string; mode: LogoutMode; account: LogoutAccount;
  spaces: { space: string; agents: string[] | null }[];
};
type LogoutReview = Omit<ReviewedLogout, "spaces"> & { kind: "logout-review"; spaces: SpaceReview[] };
type ReviewTarget = { provider: string; localFile?: LogoutFile };

const reviewRequired = "Review which agents will stop before you sign out. Nothing was stopped or signed out.";
const serviceRestart = "Cotal can’t show what signing out stops until its background service restarts. Restart it, then sign out again. Nothing was stopped or signed out.";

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

function spaceOf(value: unknown, spaces: Set<string>): SpaceReview {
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

export function openLogoutQuestion(providerName: string, localOnly: boolean, reopened: boolean) {
  const label = localOnly ? "Sign out on this computer only" : "Sign out";
  const warning = reopened ? `${reviewRequired} ` : "";
  const checking = warning + progressCopy.reviewSignOut;
  document.getElementById("account-confirm-title")!.textContent = localOnly ? `${label}?` : `Sign out of ${providerName}?`;
  document.getElementById("account-confirm-copy")!.textContent = checking;
  document.getElementById("account-confirm-spaces")!.replaceChildren();
  document.getElementById("account-confirm")!.textContent = label;
  return { warning, checking };
}

export function renderAccountConfirmation(action: { kind: string; reviewed?: ReviewedLogout } | undefined, busy: boolean, signingIn: boolean): void {
  const checking = action?.kind === "logout" && !action.reviewed;
  const confirm = document.querySelector<HTMLButtonElement>("#account-confirm")!;
  confirm.disabled = busy || signingIn || checking;
  if (checking) confirm.setAttribute("aria-describedby", "account-confirm-copy");
  else confirm.removeAttribute("aria-describedby");
  document.querySelector<HTMLButtonElement>("#account-cancel")!.disabled = busy || signingIn;
  const region = document.getElementById("account-confirmation")!;
  region.hidden = !action;
  region.setAttribute("aria-busy", String(busy));
}

function agentLabel(agent: { name: string; application: string }): string {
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
