/** What Cotal Cloud may ask about the sign-in of an agent app on this computer (SPEC 13.22), and the closed answers. Loaded by every client of
 *  the service. */
import { among, APP_NAME, appOperationTime, exact, matches, ONE_TIME } from "./remote-agent-app-contract.js";

export type AppAccountAction = "sign-in" | "sign-out" | "set-key";
export type AppAccountStart = { readonly op: "start"; readonly operationId: string; readonly name: string; readonly action: AppAccountAction };
export type AppAccountRequest =
  | AppAccountStart
  | { readonly op: "confirm"; readonly operationId: string; readonly confirmation: string }
  | { readonly op: "seal"; readonly operationId: string; readonly sealed: string }
  | { readonly op: "cancel"; readonly operationId: string }
  | { readonly op: "read"; readonly operationId: string };
/** As with an app change, the service asks back before anything happens, and the Manager answers for its caller. */
export type HostedAccountRequest = AppAccountRequest | { readonly op: "go"; readonly operationId: string; readonly ask: string };

export const APP_ACCOUNT_REFUSALS = [
  /** Cotal can't do this for this app, or for this copy of it. */
  "not-available",
  /** This app takes no API key from Cotal. It can be set on the computer itself. */
  "unsupported",
  "switched-off", "not-authorized", "stale-id", "conflict",
  /** This app or the background service is being changed, or the app is being signed in. */
  "busy",
  "not-installed",
  /** The app uses an account, or doesn't say which of the two it uses. */
  "already-signed-in",
  /** The app uses an API key. */
  "already-has-key",
  "already-signed-out",
  /** This version of the app has no device approval. */
  "app-update-needed",
  /** A Manager on this computer is too old to keep new agents out while the app is signed out. */
  "manager-update-needed",
  /** The person has to allow device approvals at the provider first. */
  "device-approval-disabled",
  /** The app gave another address or code than its declaration allows. */
  "approval-invalid",
  "approval-expired",
  /** The provider or the app ended the sign-in, or the app didn't take the key. */
  "sign-in-failed",
  /** No sealed key came in time. */
  "key-not-received",
  /** It doesn't open, was made for another operation or computer, or is no key. */
  "key-invalid",
  "cancelled",
  /** An agent of another person uses the app. */
  "other-owner",
  /** The running agents can't be read, so nothing is stopped or signed out. */
  "agents-unconfirmed",
  /** Another agent has started since the question. */
  "agents-changed",
  /** The app went from an account to a key or back since the question. */
  "sign-in-changed",
  "state-unreadable", "confirmation-invalid", "confirmation-expired",
  /** It ended before anything was changed. */
  "interrupted",
] as const;
export type AppAccountRefusal = typeof APP_ACCOUNT_REFUSALS[number];

/** Why an app isn't signed out everywhere on this computer. With the first one it is still signed in. */
export const SIGN_OUT_GAPS = ["agent-end-unconfirmed", "environment-sign-in", "agent-profile-copy", "state-unreadable"] as const;
export type SignOutGap = typeof SIGN_OUT_GAPS[number];

/** For the person who began the sign-in, and nobody else. It stands in no record, log or event. `expiresAt` is in epoch milliseconds. */
export type AppApproval = { readonly url: string; readonly userCode: string; readonly expiresAt: number };

/** What the person's own client seals their API key with. The other half stays in the memory of the computer's service. */
export type AppSealKey = { readonly kty: "EC"; readonly crv: "P-256"; readonly x: string; readonly y: string };
export type AppSeal = { readonly key: AppSealKey; readonly expiresAt: number };
/** What a person has to do while an operation is open. */
export type AppNeed =
  | { readonly reason: "approval-required"; readonly approval: AppApproval }
  | { readonly reason: "key-required"; readonly seal: AppSeal };
/** Which of the two an app is signed in with. */
export type AppUse = "account" | "key";
/** Why an app that is signed in is not signed in once more. */
export const signedInWith = (use: AppUse | undefined): "already-signed-in" | "already-has-key" => use === "key" ? "already-has-key" : "already-signed-in";

const UNKNOWNS = ["unconfirmed", "change-failed"] as const;
const DONE = ["signed-in", "key-set", "signed-out"] as const;
export type AppAccountDone = typeof DONE[number];
/** A compact JWE that names no key of its own to unwrap, so its second part is empty. */
const SEALED = /^[A-Za-z0-9_-]{1,1024}\.\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{1,700}\.[A-Za-z0-9_-]{22}$/;
const COORDINATE = /^[A-Za-z0-9_-]{43}$/;
export type AppAccountView = { readonly operationId: string } & (
  | { readonly phase: "pending" }
  | ({ readonly phase: "needs-user" } & AppNeed)
  | { readonly phase: "needs-user"; readonly reason: "confirmation-required"; readonly confirmation: string; readonly agents: number; readonly use?: AppUse }
  | { readonly phase: "succeeded"; readonly result: AppAccountDone }
  | { readonly phase: "incomplete"; readonly reasons: readonly SignOutGap[] }
  | { readonly phase: "refused"; readonly reason: AppAccountRefusal }
  | { readonly phase: "unknown"; readonly reason: typeof UNKNOWNS[number] }
);
export type AppAccountAnswer = { readonly view: AppAccountView; readonly ask?: string };

const ACTIONS = ["sign-in", "sign-out", "set-key"] as const;
export function parseHostedAccountRequest(value: unknown): HostedAccountRequest | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { op, operationId, name, action, confirmation, sealed, ask } = value as Record<string, unknown>;
  if (typeof operationId !== "string" || appOperationTime(operationId) === undefined) return undefined;
  if (op === "read" || op === "cancel") return exact(value, ["op", "operationId"]) ? { op, operationId } : undefined;
  if (op === "confirm") return exact(value, ["op", "operationId", "confirmation"]) && matches(ONE_TIME, confirmation) ? { op, operationId, confirmation } : undefined;
  if (op === "seal") return exact(value, ["op", "operationId", "sealed"]) && matches(SEALED, sealed) ? { op, operationId, sealed } : undefined;
  if (op === "go") return exact(value, ["op", "operationId", "ask"]) && matches(ONE_TIME, ask) ? { op, operationId, ask } : undefined;
  if (op !== "start" || !exact(value, ["op", "operationId", "name", "action"]) || !matches(APP_NAME, name) || !among(ACTIONS, action)) return undefined;
  return { op, operationId, name, action };
}

/** The result of an operation, as the record keeps it. */
export type AppAccountResult = { readonly account: AppAccountDone } | { readonly gaps: readonly SignOutGap[] };

export function appAccountResult(value: unknown): AppAccountResult | undefined {
  if (exact(value, ["account"])) return among(DONE, value.account) ? { account: value.account } : undefined;
  return exact(value, ["gaps"]) && isGaps(value.gaps) ? { gaps: value.gaps } : undefined;
}
const isGaps = (value: unknown): value is SignOutGap[] =>
  Array.isArray(value) && value.length > 0 && new Set(value).size === value.length && value.every(gap => among(SIGN_OUT_GAPS, gap));

function isApproval(value: unknown): value is AppApproval {
  return exact(value, ["url", "userCode", "expiresAt"]) && typeof value.url === "string" && value.url.length <= 300 && /^https:\/\/[a-z0-9.-]{1,253}\/[A-Za-z0-9._~/-]*$/.test(value.url) &&
    matches(/^[A-Z0-9][A-Z0-9-]{1,34}$/, value.userCode) && Number.isSafeInteger(value.expiresAt) && (value.expiresAt as number) > 0;
}

function isSeal(value: unknown): value is AppSeal {
  if (!exact(value, ["key", "expiresAt"]) || !Number.isSafeInteger(value.expiresAt) || (value.expiresAt as number) <= 0) return false;
  const { key } = value;
  return exact(key, ["kty", "crv", "x", "y"]) && key.kty === "EC" && key.crv === "P-256" && matches(COORDINATE, key.x) && matches(COORDINATE, key.y);
}

function isQuestion(raw: Record<string, unknown>): boolean {
  return exact(raw, ["operationId", "phase", "reason", "confirmation", "agents", ...("use" in raw ? ["use"] : [])]) && matches(ONE_TIME, raw.confirmation) &&
    Number.isSafeInteger(raw.agents) && (raw.agents as number) >= 0 && (raw.use === undefined || raw.use === "account" || raw.use === "key");
}

function isAccountView(value: unknown, id: string): value is AppAccountView {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  if (raw.operationId !== id) return false;
  switch (raw.phase) {
    case "pending": return exact(raw, ["operationId", "phase"]);
    case "needs-user": return raw.reason === "approval-required" ? exact(raw, ["operationId", "phase", "reason", "approval"]) && isApproval(raw.approval)
      : raw.reason === "key-required" ? exact(raw, ["operationId", "phase", "reason", "seal"]) && isSeal(raw.seal) : raw.reason === "confirmation-required" && isQuestion(raw);
    case "succeeded": return exact(raw, ["operationId", "phase", "result"]) && among(DONE, raw.result);
    case "incomplete": return exact(raw, ["operationId", "phase", "reasons"]) && isGaps(raw.reasons);
    case "refused": return exact(raw, ["operationId", "phase", "reason"]) && among(APP_ACCOUNT_REFUSALS, raw.reason);
    case "unknown": return exact(raw, ["operationId", "phase", "reason"]) && among(UNKNOWNS, raw.reason);
    default: return false;
  }
}

export function isAppAccountAnswer(value: unknown, id: string): value is AppAccountAnswer {
  if (exact(value, ["view"])) return isAccountView(value.view, id);
  return exact(value, ["view", "ask"]) && isAccountView(value.view, id) && matches(ONE_TIME, value.ask);
}
