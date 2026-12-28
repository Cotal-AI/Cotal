import { credentialFailure } from "@cotal-ai/workspace";
import { retryAfterSeconds, type UserCredentialsRequest } from "@cotal-ai/core";
import { fetchIdpJwt } from "./login.js";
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

/** Post one remote exchange and return its answer. Inside the updater's retry scope a timeout or a
 *  5xx is retried; everything else is returned or thrown as it is. */
export async function postRemoteExchange(request: UserCredentialsRequest, exchangeUrl: string, idpUrl: string, sessionToken: string): Promise<{ res: Response; body: unknown }> {
  const { space, view } = request;
  // Only the updater opts in, and only repeatable base/Manager-view credential issuance retries.
  // Each attempt still checks the current grant and keeps the original Manager instance pin.
  // The budget starts here, so it covers this exchange alone.
  const deadline = (view === undefined || view === "manager-caller") && remoteExchangeRetryAllowed() ? Date.now() + 120_000 : undefined;
  const hostUnavailable = () => credentialFailure("unavailable", `the host at ${exchangeUrl} did not answer the continuity exchange for space "${space}" within 120 seconds`, "restore the host connection, then run `cotal update` again");
  const signInUnavailable = () => credentialFailure("unavailable", `the sign-in service at ${idpUrl} did not answer for space "${space}" within 120 seconds`, "check the sign-in service, then run `cotal update` again");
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
    catch (e) { if (proofSignal?.aborted) throw signInUnavailable(); throw e; }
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
        throw credentialFailure(
          "unavailable",
          `the exchange for space "${space}" did not answer at ${exchangeUrl} (${e instanceof Error ? e.message : String(e)}) - check the network, or re-register with \`cotal meshes add ${space} --from <url>\` if the mesh moved`,
        );
      }
      res = undefined;
    }
    if (res && res.status >= 300 && res.status < 400)
      throw credentialFailure("refused", `the exchange at ${exchangeUrl} answered ${res.status} with redirect Location ${JSON.stringify(res.headers.get("location") ?? "")} - redirects are refused so the login proof cannot be walked onto another host`);
    // A 5xx is the exchange failing, not it denying this caller: a 500 with a JSON body is an
    // outage in a denial's shape, so the body is never parsed as one.
    if (res && deadline === undefined && res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      throw credentialFailure("unavailable", `the credential exchange for space "${space}" answered HTTP ${res.status}`, "check the space's auth service and gateway, then retry once the exchange is available");
    }
    if (res && (deadline === undefined || res.status < 500 || res.status > 599)) {
      try { body = await readAuthResponseJson(res, `the exchange at ${exchangeUrl}`); break; }
      catch (e) {
        if (res.status === 429 && e instanceof Error)
          throw Object.assign(e, { code: "rate-limited", retryAfterSeconds: retryAfterSeconds(res.headers.get("retry-after")) });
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
