import { readFileSync } from "node:fs";
import { EpEnvelopeError, retryAfterSeconds, RUN_NOT_HOSTED_DETAIL_KIND, RunReadRefused } from "@cotal-ai/core";
import { fetchIdpJwt, requireIdpSession } from "./login.js";
import { managerAuthorityDenialKind, type ManagerAuthorityDenialKind } from "./manager-authority-denial.js";
import { isGatewayOutage } from "./remote-exchange.js";
import { idpSessionDir } from "./session-context.js";
import { liveManagerRequest } from "./live-manager-admission.js";

/** POST one typed manager-authority request with this machine's fresh login proof. Redirects are
 *  refused: a 302 could walk the proof, and the authority it buys, onto a host the registry never
 *  pinned. The parsed body comes back verbatim; the caller binds it to its own request. */
export async function postManagerAuthority(
  endpoint: string,
  idpUrl: string,
  authorization: string | undefined,
  request: unknown,
  what: string,
  preparedIdpJwt?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const idpJwt = preparedIdpJwt ?? await fetchIdpJwt(idpUrl, requireIdpSession(idpSessionDir(), idpUrl).token, signal);
  signal?.throwIfAborted();
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ idpToken: idpJwt, request }),
    signal: signal ?? AbortSignal.timeout(30_000),
  }).catch((error: unknown) => {
    const message = `the ${what} endpoint did not answer at ${endpoint} (${error instanceof Error ? error.message : String(error)})`;
    throw isManagerAuthorityTransportOutage(error) ? new ManagerAuthorityTransportError(message, { cause: error }) : new Error(message, { cause: error });
  });
  if (response.status >= 300 && response.status < 400)
    throw new Error(`the ${what} endpoint answered ${response.status} with redirect Location ${JSON.stringify(response.headers.get("location") ?? "")} - redirects are refused`);
  // A stand-in object would reach the caller as a result the endpoint never sent.
  const body = await response.json().catch((error: unknown) => {
    const message = `the ${what} endpoint at ${endpoint} answered HTTP ${response.status} with a body that could not be read as JSON`;
    if (isGatewayOutage(response.status)) throw new ManagerAuthorityRefusal(message, response.status, undefined);
    if (response.ok && isManagerAuthorityTransportOutage(error)) throw new ManagerAuthorityTransportError(message, { cause: error });
    // A rate-limit answer whose body is not JSON keeps this message and carries its status beside it.
    if (response.status === 429) {
      const retryAfter = retryAfterSeconds(response.headers.get("retry-after"));
      throw Object.assign(new Error(message), { status: response.status, ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}) });
    }
    if (response.status >= 400 && response.status < 500) throw Object.assign(new Error(message), { status: response.status });
    throw new Error(message);
  });
  signal?.throwIfAborted();
  if (!response.ok) throw managerAuthorityRefusal(what, request, body, response.status, response.status === 429 ? retryAfterSeconds(response.headers.get("retry-after")) : undefined);
  return body;
}

/** This build's version. The release group versions every package in lockstep, so it is also the
 *  version of the manager whose requests this client sends. */
const COTAL_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

export class ManagerAuthorityTransportError extends Error {}

function isManagerAuthorityTransportOutage(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "TimeoutError") return true;
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(code);
}

/** A host's non-2xx answer to a manager-authority request, with the HTTP status and body it answered. */
export class ManagerAuthorityRefusal extends Error {
  /** Why the host refused, when its answer says so in a kind this build knows. */
  readonly refusal?: ManagerAuthorityDenialKind;
  constructor(message: string, readonly status: number, readonly body: unknown, readonly retryAfterSeconds?: number) {
    super(message);
    this.refusal = managerAuthorityDenialKind((body as { refusal?: unknown } | null | undefined)?.refusal);
  }
}

/** An explicit pre-effect refusal from the issuing host for a dedicated start. */
export function dedicatedManagerRefusal(error: unknown, space: string, subject: string | undefined): EpEnvelopeError | undefined {
  if (!(error instanceof ManagerAuthorityRefusal) || !subject || !liveManagerRequest(space, subject)) return undefined;
  const body = error.body as { code?: unknown; outcome?: unknown } | null;
  if (body?.outcome !== "not-executed") return undefined;
  const code = body.code;
  if (code !== "permission-denied" && code !== "unavailable" && code !== "deadline-exceeded" && code !== "conflict") return undefined;
  return new EpEnvelopeError(code, error.message, undefined, "not-executed");
}

/** The host's refusal of a run's channel read itself (SPEC 14.8). A host that could not read, that is full, or that
 *  refused this manager's own sign-in or registration has not answered for the read. */
export function runReadRefusal(error: unknown): RunReadRefused | undefined {
  if (!(error instanceof ManagerAuthorityRefusal)) return undefined;
  const { code, details } = (error.body ?? {}) as { code?: unknown; details?: unknown };
  const elsewhere = code === "permission-denied" && Array.isArray(details) && details.some((d: { kind?: unknown } | null) => d?.kind === RUN_NOT_HOSTED_DETAIL_KIND);
  return elsewhere || code === "failed-precondition" || code === "bad-request" ? new RunReadRefused(code as "permission-denied" | "failed-precondition" | "bad-request", error.message) : undefined;
}

/** A manager-authority refusal, with the host's reason verbatim. The protocol is closed, so a host
 *  that names a field this request carries as unknown predates that field: say it is version skew
 *  and which side has to move. The field is never dropped to fit the older host. */
function managerAuthorityRefusal(what: string, request: unknown, body: unknown, status: number, retryAfterSeconds?: number): ManagerAuthorityRefusal {
  const why = (body as { error?: unknown } | null)?.error;
  const reason = typeof why === "string" ? why : `HTTP ${status}`;
  const field = /unknown field "?([A-Za-z_$][\w$]*)"?/.exec(reason)?.[1];
  const skew = field !== undefined && carriesField(request, field)
    ? ` - version skew: this manager runs Cotal ${COTAL_VERSION} and the host's auth service predates the field "${field}" it sends; it needs a host at Cotal ${COTAL_VERSION} or later`
    : "";
  return new ManagerAuthorityRefusal(`signed in, but ${what} was refused: ${reason}${skew}`, status, body, retryAfterSeconds);
}

function carriesField(value: unknown, field: string): boolean {
  return value !== null && typeof value === "object" &&
    (Object.hasOwn(value, field) || Object.values(value).some((v) => carriesField(v, field)));
}
