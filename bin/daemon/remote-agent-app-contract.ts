/** What Cotal Cloud may ask about an agent app on this computer, and the closed answers. The sign-in has a file of its own beside this one.
 *  Loaded by every client of the service, so it imports nothing. */

/** How long the service keeps an operation, so that asking again never starts it twice. */
export const APP_OPERATION_RETENTION_MS = 24 * 60 * 60 * 1000;
/** How long a removal waits for its owner's yes. */
export const APP_CONFIRMATION_MS = 5 * 60 * 1000;
/** A caller's clock may be this far ahead of this computer's. */
const CLOCK_AHEAD_MS = 10 * 60 * 1000;

/** An id carries the time its caller made it. One older than the kept operations could be a finished one that was forgotten. */
export function appOperationIsFresh(issuedAt: number, now: number): boolean {
  return issuedAt > now - APP_OPERATION_RETENTION_MS && issuedAt <= now + CLOCK_AHEAD_MS;
}

export type AppAction = "install" | "update" | "remove";
export type AppState = { readonly state: "missing" } | { readonly state: "installed"; readonly version: string };

export type AppManagementStart = {
  readonly op: "start"; readonly operationId: string; readonly name: string; readonly action: AppAction; readonly precondition: AppState;
};
export type AppManagementRequest =
  | AppManagementStart
  | { readonly op: "confirm"; readonly operationId: string; readonly confirmation: string }
  | { readonly op: "read"; readonly operationId: string };

/** What the Manager sends to the service: the caller's request, and once the service is about to change something, that the caller may
 *  still ask for it. */
export type HostedAppRequest = AppManagementRequest | { readonly op: "go"; readonly operationId: string; readonly ask: string };

export const APP_REFUSALS = [
  /** Cotal doesn't do this for this app on this system. */
  "not-available",
  /** The computer's user switched changes from Cloud off. */
  "switched-off",
  "not-authorized",
  /** The id was made too long ago, or before this computer's record began. Only a new id starts anything. */
  "stale-id",
  /** The id already stands for something else. */
  "conflict",
  /** The app is not in the state the caller saw. */
  "precondition-changed",
  /** This app or the background service is being changed. */
  "busy",
  /** Running agents use the app, or a program holds its files open. */
  "in-use",
  /** The running agents can't be read, so nothing is removed. */
  "agents-unconfirmed",
  /** Only a copy that Cotal installed is removed. */
  "not-installed-by-cotal",
  /** The maker's installer needs a program that this computer doesn't have. */
  "requirements-missing",
  /** The app's own state can't be read. */
  "state-unreadable",
  "confirmation-invalid",
  "confirmation-expired",
  /** It ended before anything was changed. */
  "interrupted",
] as const;
export type AppManagementRefusal = typeof APP_REFUSALS[number];

export const APP_UNKNOWNS = [
  /** The change began, and its result can't be confirmed. */
  "unconfirmed",
  /** The app's own installer, update or removal stopped with an error. */
  "change-failed",
] as const;
export type AppManagementUnknown = typeof APP_UNKNOWNS[number];

/** The state after a change. A copy whose version can't be told has none. */
export type AppResult = { readonly state: "missing" } | { readonly state: "installed"; readonly version?: string };

export type AppManagementView = { readonly operationId: string } & (
  | { readonly phase: "pending" }
  | { readonly phase: "needs-user"; readonly reason: "confirmation-required"; readonly confirmation: string }
  | { readonly phase: "refused"; readonly reason: AppManagementRefusal }
  | { readonly phase: "unknown"; readonly reason: AppManagementUnknown }
  | { readonly phase: "succeeded"; readonly app: AppResult }
);
/** With `ask`, the change is ready and starts only after a `go` that repeats it. */
export type AppManagementAnswer = { readonly view: AppManagementView; readonly ask?: string };

export const APP_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,79}$/;
export const ONE_TIME = /^[A-Za-z0-9_-]{22}$/;

export function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
export const matches = (pattern: RegExp, value: unknown): value is string => typeof value === "string" && pattern.test(value);
export const among = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === "string" && (list as readonly string[]).includes(value);

/** An id is the time it was made, in milliseconds, and 32 hex digits of chance. */
export function appOperationTime(id: string): number | undefined {
  const match = /^(\d{13})-[a-f0-9]{32}$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

function parsePrecondition(value: unknown): AppState | undefined {
  if (exact(value, ["state"]) && value.state === "missing") return { state: "missing" };
  if (exact(value, ["state", "version"]) && value.state === "installed" && matches(VERSION, value.version)) return { state: "installed", version: value.version };
  return undefined;
}

export function parseHostedAppRequest(value: unknown): HostedAppRequest | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { op, operationId, name, action, precondition, confirmation, ask } = value as Record<string, unknown>;
  if (typeof operationId !== "string" || appOperationTime(operationId) === undefined) return undefined;
  if (op === "read") return exact(value, ["op", "operationId"]) ? { op, operationId } : undefined;
  if (op === "confirm") return exact(value, ["op", "operationId", "confirmation"]) && matches(ONE_TIME, confirmation) ? { op, operationId, confirmation } : undefined;
  if (op === "go") return exact(value, ["op", "operationId", "ask"]) && matches(ONE_TIME, ask) ? { op, operationId, ask } : undefined;
  const seen = parsePrecondition(precondition);
  if (op !== "start" || !exact(value, ["op", "operationId", "name", "action", "precondition"]) || !matches(APP_NAME, name) ||
    (action !== "install" && action !== "update" && action !== "remove") || !seen) return undefined;
  return { op, operationId, name, action, precondition: seen };
}

export function appResult(value: unknown): AppResult | undefined {
  if (exact(value, ["state"])) return value.state === "missing" || value.state === "installed" ? { state: value.state } : undefined;
  return exact(value, ["state", "version"]) && value.state === "installed" && matches(VERSION, value.version) ? { state: "installed", version: value.version } : undefined;
}

function isAppManagementView(value: unknown, id: string): value is AppManagementView {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  if (raw.operationId !== id) return false;
  switch (raw.phase) {
    case "pending": return exact(raw, ["operationId", "phase"]);
    case "refused": return exact(raw, ["operationId", "phase", "reason"]) && among(APP_REFUSALS, raw.reason);
    case "unknown": return exact(raw, ["operationId", "phase", "reason"]) && among(APP_UNKNOWNS, raw.reason);
    case "needs-user": return exact(raw, ["operationId", "phase", "reason", "confirmation"]) && raw.reason === "confirmation-required" && matches(ONE_TIME, raw.confirmation);
    case "succeeded": return exact(raw, ["operationId", "phase", "app"]) && appResult(raw.app) !== undefined;
    default: return false;
  }
}

export function isAppManagementAnswer(value: unknown, id: string): value is AppManagementAnswer {
  if (exact(value, ["view"])) return isAppManagementView(value.view, id);
  return exact(value, ["view", "ask"]) && isAppManagementView(value.view, id) && matches(ONE_TIME, value.ask);
}
