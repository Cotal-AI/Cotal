import { credentialFailure } from "@cotal-ai/workspace";
import type { UserCredentialsRequest } from "@cotal-ai/core";
import { fetchIdpJwt, IdpRequestTimeoutError, IdpUnreachableError } from "./login.js";
import { readAuthResponseJson } from "./response-json.js";
import { remoteExchangeRetryAllowed } from "./session-context.js";

export function isGatewayOutage(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/** The `/exchange` body both client arms send. It names each coordinate rather than spreading the
 *  request because the service also reads `owner`, `actorToken` and `ttlSec` from this body, and a
 *  wider object passed as the request must not reach them. */
export function exchangeBody(idpToken: string, { actor, view, managerInstanceId, sessionGrant, transferWriter }: UserCredentialsRequest): string {
  return JSON.stringify({ idpToken, actor, view, managerInstanceId, sessionGrant, transferWriter });
}

const UNANSWERED = Symbol.for("cotal.update.exchange-unanswered");
const ANSWERED = Symbol.for("cotal.update.exchange-answered");

function unanswered(error: Error, url: string): Error {
  return Object.assign(error, { [UNANSWERED]: url });
}

/** A connection that was never made or was dropped before any reply: refused, reset, unreachable, or a
 *  connect timeout. A TLS failure is not one: the server answered the handshake. */
const NO_RESPONSE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);
function noResponse(error: unknown, aborted: boolean): boolean {
  if (aborted) return true;
  for (let current: unknown = error, depth = 0; current instanceof Error && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && NO_RESPONSE_CODES.has(code)) return true;
    current = current.cause;
  }
  return false;
}

/** An error that already says the other side answered: a refusal by code, or an HTTP status. */
function answeredError(error: Error): boolean {
  const code = (error as { code?: unknown }).code;
  return ["refused", "session-rejected", "signed-out", "rate-limited"].includes(String(code)) || typeof (error as { httpStatus?: unknown }).httpStatus === "number";
}

/** The address that gave no response, when `error` (or an error it wraps) is one of these classes: the
 *  updater's budget running out while no attempt got a status, an exchange request that got no headers
 *  (a timeout, or a refused, reset or unreachable connection), or the sign-in service's request timeout
 *  or transport failure before its headers. Any status, a body that stalled after its headers, a TLS
 *  failure and every other failure are answers and return undefined. The walk stops at the first error
 *  that is itself an answer, so a refusal is never read as silence because of what it wraps. */
export function unansweredUpdateExchange(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 8; depth++) {
    const url = (current as Error & { [UNANSWERED]?: unknown })[UNANSWERED];
    if (typeof url === "string") return url;
    if (answeredError(current) || (current as Error & { [ANSWERED]?: unknown })[ANSWERED] !== undefined) return undefined;
    current = current.cause;
  }
  return undefined;
}

/** The address and status of an exchange that kept answering without a usable reply until the
 *  updater's budget ran out (a 5xx each time, or a reply whose body stalled). That is an answer: the
 *  update names what it answered, and does not call it silence. */
export function answeredUpdateExchange(error: unknown): { url: string; status: number } | undefined {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 8; depth++) {
    const mark = (current as Error & { [ANSWERED]?: { url: string; status: number } })[ANSWERED];
    if (mark) return mark;
    current = current.cause;
  }
  return undefined;
}

/** Post one remote exchange and return its answer. Inside the updater's retry scope a timeout or a
 *  5xx is retried; everything else is returned or thrown as it is. */
export async function postRemoteExchange(request: UserCredentialsRequest, exchangeUrl: string, idpUrl: string, sessionToken: string): Promise<{ res: Response; body: unknown }> {
  const { space, view } = request;
  // Only the updater opts in, and only repeatable base/Manager-view credential issuance retries.
  // Each attempt still checks the current grant and keeps the original Manager instance pin.
  // The budget starts here, so it covers this exchange alone.
  const deadline = (view === undefined || view === "manager-caller") && remoteExchangeRetryAllowed() ? Date.now() + 120_000 : undefined;
  // The last status an attempt got, if any: a budget that ran out after a status is an answer, not silence.
  let lastStatus: number | undefined;
  const hostUnavailable = () => lastStatus === undefined
    ? unanswered(credentialFailure("unavailable", `the host at ${exchangeUrl} did not answer the continuity exchange for space "${space}" within 120 seconds`, "restore the host connection, then run `cotal update` again"), exchangeUrl)
    : Object.assign(credentialFailure("unavailable", `the host at ${exchangeUrl} answered HTTP ${lastStatus} for space "${space}" without a usable reply within 120 seconds`), { [ANSWERED]: { url: exchangeUrl, status: lastStatus } });
  const signInUnavailable = () => unanswered(credentialFailure("unavailable", `the sign-in service at ${idpUrl} did not answer for space "${space}" within 120 seconds`, "check the sign-in service, then run `cotal update` again"), idpUrl);
  // The exchange host is named only after this call has sent it a request.
  let attempts = 0;
  const outOfTime = () => attempts > 0 ? hostUnavailable() : signInUnavailable();
  let res: Response | undefined;
  let body: unknown;
  for (;;) {
    const remaining = deadline === undefined ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining <= 0) throw outOfTime();
    // Re-enter the proof reader on each attempt so its normal freshness/revocation bounds hold.
    const proofSignal = remaining === undefined ? undefined : AbortSignal.timeout(remaining);
    let idpJwt: string;
    try { idpJwt = await fetchIdpJwt(idpUrl, sessionToken, proofSignal); }
    catch (e) {
      if (proofSignal?.aborted) throw signInUnavailable();
      // The sign-in service gave no headers: its request timeout, or a connection that was never made.
      if (e instanceof IdpRequestTimeoutError || e instanceof IdpUnreachableError && noResponse(e.cause, false)) throw unanswered(e, idpUrl);
      throw e;
    }
    const exchangeRemaining = deadline === undefined ? 15_000 : deadline - Date.now();
    if (exchangeRemaining <= 0) throw outOfTime();
    const signal = AbortSignal.timeout(Math.min(15_000, exchangeRemaining));
    attempts++;
    try {
      res = await fetch(exchangeUrl, {
        method: "POST",
        redirect: "manual",
        // The public face is capless: the proof in the body is the whole credential.
        headers: { "content-type": "application/json" },
        body: exchangeBody(idpJwt, request),
        signal,
      });
    } catch (e) {
      if (deadline === undefined || !signal.aborted) {
        const failure = credentialFailure(
          "unavailable",
          `the exchange for space "${space}" did not answer at ${exchangeUrl} (${e instanceof Error ? e.message : String(e)}) - check the network, or re-register with \`cotal meshes add ${space} --from <url>\` if the mesh moved`,
        );
        // Only a request that got no headers is silence; a TLS or configuration failure is not.
        throw noResponse(e, signal.aborted) ? unanswered(failure, exchangeUrl) : failure;
      }
      res = undefined;
    }
    if (res) lastStatus = res.status;
    if (res && res.status >= 300 && res.status < 400)
      throw credentialFailure("refused", `the exchange at ${exchangeUrl} answered ${res.status} with redirect Location ${JSON.stringify(res.headers.get("location") ?? "")} - redirects are refused so the login proof cannot be walked onto another host`);
    if (res && deadline === undefined && isGatewayOutage(res.status)) {
      await res.body?.cancel().catch(() => {});
      throw credentialFailure("unavailable", `the credential exchange for space "${space}" answered HTTP ${res.status}`, "check the space's auth service and gateway, then retry once the exchange is available");
    }
    if (res && (deadline === undefined || res.status < 500 || res.status > 599)) {
      try { body = await readAuthResponseJson(res, `the exchange at ${exchangeUrl}`); break; }
      catch (e) {
        // A 4xx still refuses once, even if its body stalls. Only a timed-out success may retry.
        if (deadline === undefined || !res.ok || !signal.aborted) throw e;
      }
    }
    // Do not parse a proxy's 5xx body as a credential denial, or leave it holding a connection.
    if (res) await res.body?.cancel().catch(() => {});
    if (deadline === undefined) throw new Error("exchange retry requires a deadline");
    const wait = deadline - Date.now();
    if (wait <= 0) throw hostUnavailable();
    console.error(`host at ${exchangeUrl} is not answering the continuity exchange; retrying for up to ${Math.ceil(wait / 1000)}s`);
    await new Promise((resolve) => setTimeout(resolve, Math.min(5000, wait)));
  }
  return { res, body };
}
