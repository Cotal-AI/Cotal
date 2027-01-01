/**
 * `cotal login` client — device-authorization sign-in (RFC 8628) plus the machine-local IdP
 * session cache (plan §"How it lands in today's code" → Client).
 *
 * Flow: ask the IdP for a device code, show the human a verification URL + user code, poll until
 * the sign-in is approved in a browser. What comes back — and the ONLY thing ever persisted — is
 * the IdP SESSION token. The short-lived IdP JWT the bridge exchanges is fetched from `/token`
 * ({@link fetchIdpJwt}) and held in memory for at most {@link JWT_CACHE_CAP_MS} (and never past
 * its own `exp` minus a margin), one entry per (IdP, session), concurrent callers sharing one
 * request. Persisting the JWT would let a revoked session keep minting mesh access until the JWT
 * expired; the bounded in-process hold means revocation at the IdP bites within a minute, and a
 * 401 surfaces as a legible "run `cotal login` again", never a silent hang. Without the hold, a
 * manager hosting dozens of runs posted one `/token` per authority call and tripped the IdP's
 * per-source rate limit, failing unrelated spawns and reads with a bare HTTP 429.
 *
 * Device code, not auth-code+PKCE: it works headless (agents, SSH) and needs nothing beyond the
 * IdP's device endpoints — no OIDC provider metadata, no loopback redirect server (the plan
 * explicitly avoids Better Auth's draft OIDC-provider surface). Better Auth's
 * `deviceAuthorization` plugin is the reference IdP; the wire contract this client assumes is
 * pinned by the login smoke against a real instance. One deliberate deviation from strict
 * RFC 8628 §3.4: bodies are posted as JSON, because Better Auth's endpoint layer REJECTS
 * `application/x-www-form-urlencoded` (415). A strict-RFC IdP plugs in via a thin adapter, not
 * by bending the reference client.
 *
 * `idpUrl` throughout is the IdP's AUTH BASE URL — every endpoint resolves under it (Better
 * Auth: `<origin>/api/auth`). Same origin posture as the JWKS pin: https, or http on a loopback IP
 * literal for local dev; embedded `user:pass@` credentials are refused (the @-confusion host spoof).
 *
 * Every IdP request carries a hard per-request timeout ({@link idpFetch}) — Node's global fetch
 * has none, and the poll deadline is only checked between polls, so a hung IdP would otherwise
 * stall a login (or a non-interactive `requireIdpSession`→`fetchIdpJwt` on an agent connect)
 * forever. Override the 30s default with `COTAL_IDP_TIMEOUT_MS` for a slow IdP.
 */
import { idpSessionDir } from "./session-context.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createLocalJWKSet, decodeJwt } from "jose";
import { isCredentialTransportUrl, keptSignInKey, writeSecretFileAtomic, type AuthSpaceCatalogAccount, type AuthSpaceCatalogResult } from "@cotal-ai/core";
import { loginRecoveryCommand, serviceLoginRecovery, CommandFailure, acquireLock, acquireLockAsync, chatNameProblem, credentialFailure, checkIdpUrl, inspectLock, keepPrivateDir } from "@cotal-ai/workspace";

/** A cached IdP login. `token` is the IdP session bearer (Better Auth: `session.token`) — an
 *  opaque revocable handle, never a JWT. `expiresAt` (unix seconds) is advisory for messages;
 *  the server is the authority (a revoked session dies earlier). */
export interface IdpSession {
  token: string;
  expiresAt: number;
  /** The IdP subject this session proved at login (display + local owner derivation). Absent only
   *  in caches written by older builds — consumers that need it fail loud naming `cotal login`. */
  sub?: string;
  /** The handle a chat session appears as by default: the IdP's preferred_username, else its
   *  email's local part, else its name, the first that is a chat name. Display only. Absent when
   *  none is, and in caches written by older builds. */
  name?: string;
  /** Account display label returned by the provider, never an authorization identity. */
  label?: string;
}

const SPACE_CATALOG_REL = "https://cotal.ai/relations/space-catalog";
export const CATALOG_FRESH_MS = 5_000;
const CATALOG_FILE = "space-catalogs.json";
const CATALOG_VER = 1;
const CATALOG_LOCK = "space-catalogs.lock";

interface CatalogAccountState {
  idpUrl: string;
  issuer: string;
  sub: string;
  ownerKey: string;
  catalogUrl?: string;
  advertised: boolean;
  advertisementCheckedAt?: string;
  etag?: string;
  fetchedAt?: string;
  snapshot?: unknown;
  /** The consumer applied this snapshot in full. Absent while a fetched snapshot is being applied,
   *  so a preparation that finds it absent applies the cached snapshot again. */
  applied?: boolean;
  /** The last refresh failed. A successful refresh clears it. */
  failing?: boolean;
}

interface CatalogsFile {
  ver: number;
  accounts: Record<string, CatalogAccountState>;
}

/** What the human must be shown to approve the sign-in. */
export interface DeviceLoginPrompt {
  verificationUri: string;
  verificationUriComplete: string;
  userCode: string;
  expiresInSec: number;
}

export interface DeviceLoginOpts {
  /** The IdP auth base URL (Better Auth: `<origin>/api/auth`). */
  idpUrl: string;
  /** The OAuth client id this CLI presents; the IdP may pin it via its validateClient hook. */
  clientId: string;
  /** Retained auth URL when this approval is part of a native migration. */
  migrationFrom?: string;
  /** Shows the human the verification URL + code. Called exactly once; polling starts only after
   *  it settles, a rejection fails the login, and the device code's lifetime bounds it. */
  onPrompt: (prompt: DeviceLoginPrompt) => void | Promise<void>;
  /** Stops this sign-in: no further IdP request is sent and nothing is persisted. It is local only
   *  and revokes nothing at the IdP. Omitted, the sign-in runs until approval, denial or expiry. */
  signal?: AbortSignal;
}

/** Normalize + guard the IdP base URL: https (or http on a loopback IP literal for dev), no
 *  query/hash, no trailing slash — the normalized string is also the session-cache key, so
 *  `…/api/auth` and `…/api/auth/` must land on the same entry. */
export function normalizeIdpUrl(idpUrl: string): string {
  const checked = checkIdpUrl(idpUrl);
  if (!checked.ok) {
    switch (checked.reason) {
      case "invalid-url": throw new Error(`idp url "${idpUrl}" is not a valid URL`);
      case "scheme": throw new Error(`idp url must be https (or http on a loopback IP literal such as 127.0.0.1 for local dev) - got "${idpUrl}"`);
      case "query-or-fragment": throw new Error(`idp url must not carry a query or fragment - got "${idpUrl}"`);
      case "credentials": throw new Error(`idp url must not embed credentials before the host - the host it would actually contact is "${checked.host}"`);
    }
  }
  return checked.url.origin + checked.url.pathname.replace(/\/+$/, "");
}

/** Stable within an IdP, without saving the provider's raw subject in conversation records. */
export function conversationAccountKey(idp: string, subject: string | undefined): string | undefined {
  return subject ? keptSignInKey(normalizeIdpUrl(idp), subject) : undefined;
}

interface OAuthError {
  error?: string;
  error_description?: string;
  /** The answer was read, and it names no reason the way a sign-in server does. */
  unnamed?: true;
}
async function oauthError(url: string, res: Response, cancel?: AbortSignal): Promise<OAuthError> {
  try {
    const body: unknown = await res.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) return { unnamed: true };
    const fields = body as Record<string, unknown>;
    // OAuth names a reason in `error`, the sign-in library beside it in `code`.
    const named = [fields.error, fields.code].some(reason => typeof reason === "string" && reason);
    return {
      ...(typeof fields.error === "string" && fields.error ? { error: fields.error } : {}),
      ...(typeof fields.error_description === "string" ? { error_description: fields.error_description } : {}),
      ...(named ? {} : { unnamed: true }),
    };
  } catch (error) {
    // An unreadable error body is treated as "no detail", unless the caller cancelled mid-read. One that never ends is no answer.
    throwIfCancelled(cancel);
    if (error instanceof DOMException && error.name === "TimeoutError") throw new IdpRequestTimeoutError(stalledBody(url));
    return error instanceof SyntaxError ? { unnamed: true } : {};
  }
}

/** Local IdP configuration that must be corrected before making a request. */
export class IdpConfigurationError extends Error {}

/** Per-request timeout budget (ms). Default 30s, or the caller's `fallback`; `COTAL_IDP_TIMEOUT_MS`
 *  overrides both for a slow IdP (or a test). Requires whole milliseconds from 1 to 2147483647, the
 *  non-overflowing Node timer range. A malformed override fails loud rather than silently reverting to the default. */
export function idpTimeoutMs(fallback = 30_000): number {
  const raw = process.env.COTAL_IDP_TIMEOUT_MS;
  if (raw === undefined) return fallback;
  const n = Number(raw);
  // AbortSignal.timeout rejects fractions; its underlying timer clamps larger delays to 1ms.
  if (!Number.isInteger(n) || n < 1 || n > 2_147_483_647)
    throw new IdpConfigurationError(`COTAL_IDP_TIMEOUT_MS must be a whole number of milliseconds from 1 to 2147483647 - got "${raw}"`);
  return n;
}

/** An IdP request that got no answer: the transport failed or the per-request timeout fired. */
export class IdpUnreachableError extends Error {
  readonly code = "unavailable";
  readonly remedy = "check that this computer can reach the identity provider, then retry the original command";
}

/** The HTTP request deadline elapsed before the provider's answer was complete. */
class IdpRequestTimeoutError extends IdpUnreachableError {}

/** The IdP answered a token request with a server error. */
export class IdpTokenServerError extends Error {}

/** The provider refused the initial device-code request, before approval or persistence. */
export class IdpDeviceAuthorizationRefusedError extends Error {}

const NOT_COTAL = "not-cotal";
/** Whether the address did answer a sign-in, but not the way a Cotal server does: with a redirect, another page or no such route. */
export const isNotCotal = (error: unknown): boolean => error instanceof Error && error.cause === NOT_COTAL;

/** The provider explicitly denied this device approval. */
export class IdpDeviceApprovalDeniedError extends Error {}

/** The device approval grant expired without a session. An unanswered provider is a separate failure. */
export class IdpDeviceCodeExpiredError extends Error {}

/** `idp-sessions.json` or `space-catalogs.json` on this computer can't be read or is damaged. No provider said so. */
export class SavedAccountsUnreadableError extends Error {
  constructor(message: string, readonly path?: string) { super(message); }
}

/** The IdP answered 401 to a cached session: it expired or was revoked there. */
export class IdpSessionRejectedError extends Error {
  readonly code = "session-rejected";
}

/** A token read still answered 429. The provider's minimum delay is in seconds, without the
 *  client's retry floor, or undefined when neither retry header is usable. */
export class IdpRateLimitedError extends Error {
  readonly status = 429;
  constructor(message: string, readonly retryAfterSeconds?: number) {
    super(message);
  }
}

/** A sign-in stopped by the caller's AbortSignal. It stops this local operation only: nothing
 *  is revoked at the IdP, and an approval already given there is left as it is. */
export class IdpLoginCancelled extends Error {}

const CANCELLED = "idp login: the sign-in was cancelled on this machine; nothing was saved and nothing was revoked at the IdP";

/** Throw {@link IdpLoginCancelled} when the caller's signal has fired. */
function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new IdpLoginCancelled(CANCELLED);
}

/** A promise that rejects with {@link IdpLoginCancelled} once `signal` fires, and never settles
 *  without one. `dispose` removes the listener so a finished race leaves nothing attached. */
function cancelled(signal: AbortSignal | undefined): { promise: Promise<never>; dispose: () => void } {
  if (!signal) return { promise: new Promise<never>(() => {}), dispose: () => {} };
  let onAbort: () => void = () => {};
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new IdpLoginCancelled(CANCELLED));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  promise.catch(() => {});
  return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
}

/** Sleep `ms`, or reject with {@link IdpLoginCancelled} as soon as `signal` fires. */
async function sleepUnlessCancelled(ms: number, signal: AbortSignal | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = cancelled(signal);
  try {
    await Promise.race([new Promise<void>((r) => { timer = setTimeout(r, ms); }), stop.promise]);
  } finally {
    clearTimeout(timer);
    stop.dispose();
  }
}

/** `fetch` with a hard per-request timeout, so a hung IdP connection can never stall the client
 *  (Node's global fetch has no default timeout). A timeout or transport failure surfaces as a
 *  legible sentence rather than a raw DOMException/TypeError. */
async function idpFetch(url: string, init?: RequestInit, cancel?: AbortSignal, ms = idpTimeoutMs()): Promise<Response> {
  throwIfCancelled(cancel);
  try {
    const timeout = AbortSignal.timeout(ms);
    return await fetch(url, { ...init, signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout });
  } catch (e) {
    throwIfCancelled(cancel);
    if (e instanceof DOMException && e.name === "TimeoutError")
      throw new IdpRequestTimeoutError(`idp request to ${url} timed out after ${ms}ms - the IdP is unreachable or not responding`);
    throw new IdpUnreachableError(`idp request to ${url} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const stalledBody = (url: string): string => `idp request to ${url} timed out reading the response body - the IdP flushed headers then stalled`;

/** Read a JSON body under the SAME normalization as {@link idpFetch}. The request timeout can fire
 *  DURING the body read (an IdP that flushes headers then stalls or truncates the body), and that
 *  abort is raised from `res.json()` — outside idpFetch's catch — so without this it would leak a
 *  raw DOMException/parse error instead of the legible "idp request to …" sentence. `notJson` marks
 *  the error for an answer that is complete and isn't JSON. */
async function idpJson<T>(url: string, res: Response, cancel?: AbortSignal, notJson?: typeof NOT_COTAL): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch (e) {
    throwIfCancelled(cancel);
    if (e instanceof DOMException && e.name === "TimeoutError")
      throw new IdpUnreachableError(stalledBody(url));
    throw new Error(`idp request to ${url} returned an unreadable response body: ${e instanceof Error ? e.message : String(e)}`, notJson && e instanceof SyntaxError ? { cause: notJson } : undefined);
  }
}

/** Refuse an IdP answer that is a redirect, naming its status and Location. The routes that call
 *  this carry a session token, a device code or a client id, so none of them follows one. `fail`
 *  builds the error the route's caller already handles. */
async function refuseRedirect(res: Response, url: string, fail: (message: string) => Error = (message) => new Error(message)): Promise<void> {
  if (res.status < 300 || res.status >= 400) return;
  await res.body?.cancel().catch(() => {});
  throw fail(`idp request to ${url} answered ${res.status} with redirect Location ${JSON.stringify(res.headers.get("location") ?? "")} - redirects are refused so the request cannot be walked onto another host`);
}

/** Reachability and signing-key check of an IdP's JWKS. Used at the FIRST `--user-auth` enable
 *  so the CLI can refuse an unreachable IdP or a set without an importable Ed25519 verification
 *  key before it provisions a space. Checks the same `<base>/jwks` URL the space pins and does
 *  not follow redirects. */
export async function probeIdpJwks(idpUrl: string): Promise<void> {
  const jwksUri = `${normalizeIdpUrl(idpUrl)}/jwks`; // a bad scheme throws its own message here
  const res = await idpFetch(jwksUri, { redirect: "manual" });
  if (res.status >= 300 && res.status < 400)
    throw new Error(`the IdP at ${idpUrl} answered ${jwksUri} with HTTP ${res.status}, a redirect; redirects are refused, so its target was not fetched. Check --idp <auth base URL>; it must serve <base>/jwks itself.`);
  if (!res.ok)
    throw new Error(`the IdP at ${idpUrl} did not serve a JWKS: ${jwksUri} returned HTTP ${res.status}. Check --idp <auth base URL>.`);
  const body = await idpJson<{ keys?: unknown } | null>(jwksUri, res);
  if (!Array.isArray(body?.keys) || body.keys.some((key) => !key || typeof key !== "object" || Array.isArray(key)))
    throw new Error(`the IdP at ${idpUrl} did not return a JWKS key set at ${jwksUri}. Check --idp <auth base URL>; it must expose <base>/jwks.`);
  for (const key of body.keys) {
    if (key.crv !== "Ed25519") continue;
    try {
      await createLocalJWKSet({ keys: [key] })({ alg: "EdDSA" });
      return;
    } catch {
      // One unusable candidate does not disqualify another public verification key.
    }
  }
  throw new Error(`the IdP at ${idpUrl} did not return a usable Ed25519 signing key at ${jwksUri}. Check --idp <auth base URL>; its JWKS must expose a public Ed25519 verification key.`);
}

/** True if `s` parses as a JWT — used to REJECT a JWT where an opaque session token is required.
 *  The revocation model depends on the cached token being revocable; a JWT stays valid until it
 *  expires regardless of revocation, so one must never be cached as the session handle. */
function looksLikeJwt(s: string): boolean {
  try {
    decodeJwt(s);
    return true;
  } catch {
    return false;
  }
}

/** How long before a device code expires its last poll is sent, so the answer still arrives in time. */
const LAST_POLL_LEAD_MS = 2_000;

/** The wait before the next poll: the provider's interval. When only one more poll fits, it is sent
 *  shortly before the code expires instead, if the interval would send it earlier. An approval after
 *  the last poll would be lost although the code was still valid. */
function devicePollWait(interval: number, remaining: number): number {
  return remaining <= 2 * interval ? Math.max(interval, remaining - LAST_POLL_LEAD_MS) : interval;
}

/** Sign in via the RFC 8628 device flow and return the IdP session. Fail-loud on every non-happy
 *  path: a deny, an expiry, or an unknown poll error is a thrown human sentence, never a retry
 *  loop. Blocks (polling at the server's stated interval) until the human approves. */
export async function deviceLogin(opts: DeviceLoginOpts): Promise<IdpSession> {
  const base = normalizeIdpUrl(opts.idpUrl);
  const res = await idpFetch(`${base}/device/code`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: opts.clientId }),
  }, opts.signal);
  await refuseRedirect(res, `${base}/device/code`, (message) => new IdpDeviceAuthorizationRefusedError(message, { cause: NOT_COTAL }));
  if (res.status >= 500) {
    await res.body?.cancel().catch(() => {});
    throw new IdpUnreachableError(`idp login: ${base}/device/code failed (HTTP ${res.status})`);
  }
  if (!res.ok) {
    const e = await oauthError(`${base}/device/code`, res, opts.signal);
    throw new IdpDeviceAuthorizationRefusedError(
      `idp login: ${base} refused the device authorization (${e.error ?? `HTTP ${res.status}`}: ${e.error_description ?? "no detail"})`,
      // A Cotal server has this route and names its reason. Whatever stands before it may ask to wait.
      res.status === 404 || res.status === 405 || (e.unnamed && res.status !== 408 && res.status !== 429) ? { cause: NOT_COTAL } : undefined,
    );
  }
  const grant = await idpJson<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  }>(`${base}/device/code`, res, opts.signal, NOT_COTAL);
  // The WHOLE grant is shape-checked before anything is shown or polled — the timing fields
  // especially: a malicious IdP handing back `interval: "abc"` or a non-finite/absurd
  // `expires_in` would otherwise turn the poll loop into a tight (setTimeout coerces garbage to
  // ~1ms) or unbounded one. Bounds: a device code living past 24h or a poll interval past 5min
  // is not a sane grant — refuse, don't clamp.
  const sane = (v: unknown, max: number): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= max;
  if (
    !grant || typeof grant.device_code !== "string" || !grant.device_code ||
    typeof grant.user_code !== "string" || !grant.user_code ||
    typeof grant.verification_uri !== "string" || !grant.verification_uri ||
    typeof grant.verification_uri_complete !== "string" || !grant.verification_uri_complete ||
    !sane(grant.expires_in, 86_400) ||
    (grant.interval !== undefined && !sane(grant.interval, 300))
  )
    throw new Error(`idp login: ${base} returned a malformed device grant - refusing to poll on it`, { cause: NOT_COTAL });
  const retry = opts.migrationFrom === undefined ? "repeat your original login command with the same provider and options" : `run \`cotal login --migrate-from ${normalizeIdpUrl(opts.migrationFrom)}\` again`;
  const expired = `idp login: the device code expired after ${grant.expires_in}s without approval - ${retry}`;
  // The code's lifetime runs from the grant, so a prompt that never settles fails the login at
  // expiry instead of holding it open.
  const deadline = Date.now() + grant.expires_in * 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = cancelled(opts.signal);
  try {
    await Promise.race([
      opts.onPrompt({
        verificationUri: grant.verification_uri,
        verificationUriComplete: grant.verification_uri_complete,
        userCode: grant.user_code,
        expiresInSec: grant.expires_in,
      }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new IdpDeviceCodeExpiredError(expired)), deadline - Date.now()); }),
      stop.promise,
    ]);
  } finally {
    clearTimeout(timer);
    stop.dispose();
  }

  // RFC 8628 §3.5: poll at the server's interval; `slow_down` adds 5s to it, permanently.
  // A poll the provider could not answer (no connection, a 5xx such as a proxy's error page) says
  // nothing about the approval, so polling goes on until the code's own expiry. If the provider was
  // still unreachable then, that is the refusal, not an expiry the person could not have caused.
  let intervalSec = Math.max(1, grant.interval || 5);
  let unanswered: IdpUnreachableError | undefined;
  const noAnswer = (error: unknown): void => {
    if (!(error instanceof IdpUnreachableError)) throw error;
    // RFC 8628 §3.5 requires slower polling after a connection timeout.
    if (error instanceof IdpRequestTimeoutError) intervalSec *= 2;
    unanswered = new IdpUnreachableError(`idp login: ${base} could not be reached while waiting for approval, and the device code expired - ${error.message}`);
  };
  for (;;) {
    const remaining = Math.max(0, deadline - Date.now());
    const wait = devicePollWait(intervalSec * 1000, remaining);
    await sleepUnlessCancelled(Math.min(wait, remaining), opts.signal);
    const remainingForPoll = deadline - Date.now();
    if (remaining <= wait || remainingForPoll <= 0) throw unanswered ?? new IdpDeviceCodeExpiredError(expired);
    let poll: Response;
    try {
      poll = await idpFetch(`${base}/device/token`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: grant.device_code,
          client_id: opts.clientId,
        }),
      }, opts.signal, Math.min(idpTimeoutMs(), Math.ceil(remainingForPoll)));
    } catch (error) { noAnswer(error); continue; }
    await refuseRedirect(poll, `${base}/device/token`);
    if (poll.status >= 500) {
      await poll.body?.cancel().catch(() => {});
      throwIfCancelled(opts.signal);
      unanswered = new IdpUnreachableError(`idp login: ${base} answered HTTP ${poll.status} while waiting for approval, and the device code expired - ${retry} once it answers`);
      continue;
    }
    unanswered = undefined;
    if (poll.status === 429) {
      await poll.body?.cancel().catch(() => {});
      intervalSec += 5;
      continue;
    }
    if (poll.ok) {
      const tok = await idpJson<{ access_token: string; expires_in: number } | null>(`${base}/device/token`, poll, opts.signal);
      // Bound the session lifetime like the device grant's timing fields above (finite, positive,
      // not past a year). `expiresAt` is advisory only — the server is the revocation authority —
      // so this is a legibility/symmetry guard, not a security boundary: it refuses a hostile
      // `expires_in: 1e12` rather than caching it and printing "Session cached … until <year 33000>".
      if (!tok || typeof tok.access_token !== "string" || !tok.access_token || !sane(tok.expires_in, 31_536_000))
        throw new Error(`idp login: ${base} returned a malformed token response`);
      // Defense-in-depth for the revocation model: we cache the OPAQUE session handle precisely so
      // that IdP revocation bites at the next /token fetch. A JWT outlives its session, so if a
      // misconfigured IdP hands one back as the device token, refuse rather than silently cache a
      // credential that can't be revoked.
      if (looksLikeJwt(tok.access_token))
        throw new Error(`idp login: ${base} returned a JWT as the device access token - the session token must be an opaque revocable handle, refusing to cache it; re-run \`cotal login\` after fixing the IdP`);
      return { token: tok.access_token, expiresAt: Math.floor(Date.now() / 1000) + tok.expires_in };
    }
    let e: OAuthError;
    try { e = await oauthError(`${base}/device/token`, poll, opts.signal); }
    catch (error) { noAnswer(error); continue; }
    if (e.error === "authorization_pending") continue;
    if (e.error === "slow_down") {
      intervalSec += 5;
      continue;
    }
    if (e.error === "access_denied")
      throw new IdpDeviceApprovalDeniedError("idp login: the sign-in was denied at the verification page");
    if (e.error === "expired_token")
      throw new IdpDeviceCodeExpiredError(`idp login: the device code expired before the sign-in was approved - ${retry}`);
    throw new Error(
      `idp login: ${base} rejected the poll (${e.error ?? `HTTP ${poll.status}`}: ${e.error_description ?? "no detail"})`,
    );
  }
}

type IdpJwtResult = { jwt: string; response: Response };

/** Longest an IdP JWT is reused from memory. The bound on how long a session revoked at the IdP
 *  can still mint mesh access from a process that already held a JWT. */
const JWT_CACHE_CAP_MS = 60_000;
/** A held JWT is dropped this long before its own `exp`, so a reuse never hands the bridge a
 *  token that expires in flight. */
const JWT_CACHE_MARGIN_MS = 30_000;
type JwtCacheEntry = { result: IdpJwtResult; until: number } | { inflight: Promise<IdpJwtResult> };
const jwtCache = new Map<string, JwtCacheEntry>();

/** When a JWT stops being reusable: the cap, or its `exp` minus the margin, whichever is sooner.
 *  A token with no decodable `exp` is never held, because nothing bounds its lifetime. */
function jwtCacheUntil(jwt: string, now: number): number {
  let exp: unknown;
  try {
    exp = decodeJwt(jwt).exp;
  } catch {
    return now;
  }
  if (typeof exp !== "number" || !Number.isFinite(exp)) return now;
  return Math.min(now + JWT_CACHE_CAP_MS, exp * 1000 - JWT_CACHE_MARGIN_MS);
}

/** A short-lived IdP user JWT for the cached session — the input to the bridge exchange. A 401
 *  means the session was revoked or expired at the IdP: the error says exactly how to recover.
 *  The JWT is held in memory within the bounds above and never written anywhere; a failure is
 *  never held, so a rate-limited or unreachable IdP is retried on the next call. Concurrent
 *  callers without a cancel signal share one proof fetch and the budget its first caller gave it, so
 *  a caller that joins gets what is left of that budget, longer or shorter than its own `timeoutMs`.
 *  A cancellable call makes its own fetch, so one caller's abort rejects nobody else. `fresh` skips both the held JWT and a fetch another
 *  caller already started, for a check that must see a revocation at once. */
async function fetchIdpJwtResponse(idpUrl: string, sessionToken: string, cancel?: AbortSignal, fresh = false, timeoutMs = idpTimeoutMs()): Promise<IdpJwtResult> {
  const base = normalizeIdpUrl(idpUrl);
  const key = `${base}\0${sessionToken}`;
  const now = Date.now();
  const hit = fresh ? undefined : jwtCache.get(key);
  if (hit) {
    if ("inflight" in hit) {
      if (!cancel) return hit.inflight;
    } else if (hit.until > now) return hit.result;
    else jwtCache.delete(key);
  }
  const inflight = fetchIdpJwtUncached(base, sessionToken, timeoutMs, cancel).then(
    (result) => {
      for (const [k, e] of jwtCache) if ("until" in e && e.until <= Date.now()) jwtCache.delete(k);
      const until = jwtCacheUntil(result.jwt, Date.now());
      if (until > Date.now()) jwtCache.set(key, { result, until });
      else if (jwtCache.get(key) === entry) jwtCache.delete(key);
      return result;
    },
    (e: unknown) => {
      if (jwtCache.get(key) === entry) jwtCache.delete(key);
      throw e;
    },
  );
  const entry: JwtCacheEntry = { inflight };
  if (!cancel) jwtCache.set(key, entry);
  return inflight;
}

/** Retry only an explicitly rate-limited proof read, never the operation that consumes its JWT.
 * Both attempts, their bodies and the server's wait share the original IdP timeout. */
async function fetchIdpJwtUncached(base: string, sessionToken: string, timeoutMs: number, cancel?: AbortSignal): Promise<IdpJwtResult> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    throwIfCancelled(cancel);
    if (remaining <= 0) throw new IdpUnreachableError(`idp request to ${base}/token timed out before the retry`);
    const res = await idpFetch(`${base}/token`, { redirect: "manual", headers: { authorization: `Bearer ${sessionToken}` } }, cancel, remaining);
    await refuseRedirect(res, `${base}/token`, (message) => Object.assign(new Error(message), { httpStatus: res.status }));
    if (res.status === 429) {
      const delays = ["retry-after", "x-retry-after"].map((name) => {
        const value = res.headers.get(name)?.trim();
        return value && /^\d+$/.test(value) ? Number(value) * 1000
          : value && name === "retry-after" ? Date.parse(value) - Date.now() : NaN;
      }).filter(Number.isFinite);
      const wait = Math.max(1000, ...delays);
      if (attempt === 0 && delays.length && wait < deadline - Date.now()) {
        await res.body?.cancel();
        await sleepUnlessCancelled(wait, cancel);
        continue;
      }
      throw new IdpRateLimitedError(
        `idp session: ${base}/token failed (HTTP 429)`,
        delays.length ? Math.max(0, ...delays) / 1000 : undefined,
      );
    }
    if (res.status === 401)
      throw new IdpSessionRejectedError(
        `idp session: ${base} rejected the cached session (expired or revoked) - ${serviceLoginRecovery(base, idpSessionDir())}`,
      );
    if (!res.ok) {
      const message = `idp session: ${base}/token failed (HTTP ${res.status})`;
      throw res.status >= 500 ? new IdpTokenServerError(message) : Object.assign(new Error(message), { httpStatus: res.status });
    }
    const body = await idpJson<{ token?: string }>(`${base}/token`, res, cancel);
    if (typeof body.token !== "string" || !body.token) throw new Error(`idp session: ${base}/token returned no token`);
    return { jwt: body.token, response: res };
  }
}

export async function fetchIdpJwt(idpUrl: string, sessionToken: string, signal?: AbortSignal, fresh = false, timeoutMs = idpTimeoutMs()): Promise<string> {
  return (await fetchIdpJwtResponse(idpUrl, sessionToken, signal, fresh, timeoutMs)).jwt;
}

/** Optional expected identity claims checked before a staged login can be committed.
 * Claims are decoded from the provider response. Signature verification remains server-side. */
export interface IdpLoginPins {
  idpUrl?: string;
  issuer: string;
  audience: string;
  sub?: string;
}

/** An in-memory login proof. Its bearer and advertisement are private to this module. */
export interface StagedIdpSession {
  readonly sub: string;
  readonly issuer?: string;
  readonly audience?: string | readonly string[];
}

interface StagedLoginState {
  opts: DeviceLoginOpts & { dir: string; expectedPins?: IdpLoginPins; migrationFrom?: string };
  session: IdpSession;
  claims: Record<string, unknown>;
  link: string | null;
  previousSub?: string;
  baseline?: string;
}
const stagedLogins = new WeakMap<StagedIdpSession, StagedLoginState>();

function assertLoginPins(claims: Record<string, unknown>, pins?: IdpLoginPins): void {
  if (!pins) return;
  const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
  if (claims.iss !== pins.issuer || !Array.isArray(audiences) || !audiences.every(a => typeof a === "string") || !audiences.includes(pins.audience) || (pins.sub !== undefined && claims.sub !== pins.sub))
    throw new Error("idp login: the approved account does not match the expected issuer, audience or subject; nothing was saved");
}

/** Approve and prove a fresh login without writing any local state.
 * `migrationFrom` fences the retained account used to validate a native migration. */
export async function stageIdpSession(
  opts: DeviceLoginOpts & { dir: string; expectedPins?: IdpLoginPins; migrationFrom?: string },
): Promise<StagedIdpSession> {
  // Refuse damaged local state before asking the person to approve a sign-in.
  const initial = readCatalogPreparationState(opts.dir);
  const baseline = opts.migrationFrom === undefined ? undefined : migrationDependency(initial, opts.migrationFrom);
  opts = { ...opts, ...(opts.expectedPins ? { expectedPins: { ...opts.expectedPins } } : {}) };
  if (opts.expectedPins?.idpUrl !== undefined && normalizeIdpUrl(opts.idpUrl) !== normalizeIdpUrl(opts.expectedPins.idpUrl))
    throw new Error("idp login: the provider URL does not match the expected login URL; nothing was saved");
  const previousSub = loadIdpSession(opts.dir, opts.idpUrl)?.sub;
  const session = await deviceLogin(opts);
  const tokenResult = await fetchIdpJwtResponse(opts.idpUrl, session.token, opts.signal);
  const jwt = tokenResult.jwt;
  let claims: Record<string, unknown>;
  try {
    claims = decodeJwt(jwt);
  } catch {
    // fetchIdpJwt only guarantees a non-empty string; a hostile IdP returning /token 200 with a
    // non-JWT body would otherwise surface jose's raw "Invalid JWT" here.
    throw new Error(`idp login: ${normalizeIdpUrl(opts.idpUrl)} returned a /token value that is not a decodable JWT - refusing to cache the session; re-run \`cotal login\` after fixing the IdP`);
  }
  const sub = claims.sub;
  if (typeof sub !== "string" || !sub)
    throw new Error(`idp login: ${normalizeIdpUrl(opts.idpUrl)} minted a user JWT without a sub - refusing to cache the session; re-run \`cotal login\` after fixing the IdP`);
  assertLoginPins(claims, opts.expectedPins);
  session.sub = sub; // proven above — cached so owner derivation (spawn paths) stays offline
  const label = [claims.email, claims.name, claims.preferred_username].find(
    (c): c is string => typeof c === "string" && c.length > 0,
  );
  const at = typeof claims.email === "string" ? claims.email.lastIndexOf("@") : -1;
  const local = at > 0 ? (claims.email as string).slice(0, at) : undefined;
  const handle = [claims.preferred_username, local, claims.name].find(
    (c): c is string => typeof c === "string" && chatNameProblem(c) === undefined,
  );
  if (label) session.label = label;
  if (handle) session.name = handle;
  throwIfCancelled(opts.signal);
  const candidate: StagedIdpSession = Object.freeze({ sub,
    ...(typeof claims.iss === "string" ? { issuer: claims.iss } : {}),
    ...(typeof claims.aud === "string" ? { audience: claims.aud } : Array.isArray(claims.aud) && claims.aud.every(a => typeof a === "string") ? { audience: Object.freeze([...claims.aud]) } : {}),
  });
  stagedLogins.set(candidate, { opts, session, claims, previousSub, baseline, link: tokenResult.response.headers.get("link") });
  return candidate;
}

function stagedState(candidate: StagedIdpSession): StagedLoginState {
  const state = stagedLogins.get(candidate);
  if (!state) throw new Error("idp login: unknown or already committed staged login");
  return state;
}

/** Fetch a fresh candidate catalog without caching it or applying registrations. */
export async function fetchStagedIdpSpaceCatalog(candidate: StagedIdpSession, validate: (snapshot: unknown, account: AuthSpaceCatalogAccount) => void): Promise<{ snapshot: unknown; account: AuthSpaceCatalogAccount }> {
  const { opts, session, claims, link } = stagedState(candidate);
  throwIfCancelled(opts.signal);
  const idpUrl = normalizeIdpUrl(opts.idpUrl);
  const catalogUrl = catalogUrlFromLink(idpUrl, link);
  if (!catalogUrl) throw new Error("idp login: the approved provider did not advertise a same-origin catalog");
  if (typeof claims.iss !== "string" || !claims.iss) throw new Error("idp login: the approved provider did not supply an issuer");
  const account = { idpUrl, issuer: claims.iss, sub: candidate.sub, ownerKey: ownerKey(idpUrl, candidate.sub), catalogUrl };
  const response = await idpFetch(catalogUrl, { headers: { authorization: `Bearer ${session.token}` }, redirect: "manual" }, opts.signal);
  if (!response.ok) throw new Error(`idp login: candidate catalog failed (HTTP ${response.status})`);
  const snapshot = await idpJson<unknown>(catalogUrl, response, opts.signal);
  validate(snapshot, account);
  throwIfCancelled(opts.signal);
  return { snapshot, account };
}

/** Persist a staged proof after the caller has checked its migration pins. Not a multi-file transaction. */
export function commitStagedIdpSession(candidate: StagedIdpSession): { session: IdpSession; sub: string; previousSub?: string; label?: string } {
  const { opts, session, claims, previousSub, baseline, link } = stagedState(candidate);
  // The persistence fence: a cancel that lands after approval, while the proof was in flight,
  // must leave no session and no catalog entry on disk.
  throwIfCancelled(opts.signal);
  assertLoginPins(claims, opts.expectedPins);
  // Approval can take minutes. Recheck before writing if another process changed the cache.
  const current = readCatalogPreparationState(opts.dir);
  if (opts.migrationFrom !== undefined && migrationDependency(current, opts.migrationFrom) !== baseline)
    throw new Error("idp login: the old account sign-in or catalog state changed during approval; nothing was saved; retry `cotal login --migrate-from " + normalizeIdpUrl(opts.migrationFrom) + "`");
  stagedLogins.delete(candidate);
  saveIdpSession(opts.dir, opts.idpUrl, session);
  saveCatalogAdvertisement(opts.dir, opts.idpUrl, claims.iss, candidate.sub, link);
  return { session, sub: candidate.sub, ...(previousSub && previousSub !== candidate.sub ? { previousSub } : {}), ...(session.label ? { label: session.label } : {}) };
}

/** The whole login operation, in the only safe order: device sign-in, then PROVE the session
 *  mints a user JWT, and only then persist it. A session that can't produce a JWT must never
 *  land on disk, because it would pass {@link requireIdpSession}'s no-fallback gate as a dud and
 *  defer the failure to some later connect. Returns the session plus the JWT's `sub`, and a human
 *  `label` (email/name/preferred_username when the IdP mints one). Both are display-only: the
 *  operator must be able to read which human signed in, but verification is the bridge/callout's
 *  job, server-side. */
export async function establishIdpSession(opts: DeviceLoginOpts & { dir: string; expectedPins?: IdpLoginPins }): Promise<{ session: IdpSession; sub: string; previousSub?: string; label?: string }> {
  return commitStagedIdpSession(await stageIdpSession(opts));
}

function ownerKey(idpUrl: string, sub: string): string {
  return createHash("sha256").update(`${new URL(idpUrl).origin}\0${sub}`).digest("hex");
}

function readCatalogsFile(dir: string): CatalogsFile {
  const path = join(dir, CATALOG_FILE);
  if (!existsSync(path)) return { ver: CATALOG_VER, accounts: {} };
  let parsed: CatalogsFile;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as CatalogsFile;
  } catch (e) {
    throw new SavedAccountsUnreadableError(`${path}: the space catalog cache is not valid JSON (${e instanceof Error ? e.message : String(e)}) - delete it and run \`cotal sync\``, path);
  }
  if (parsed?.ver !== CATALOG_VER || parsed.accounts === null || typeof parsed.accounts !== "object" || Array.isArray(parsed.accounts))
    throw new SavedAccountsUnreadableError(`${path}: malformed or unsupported space catalog cache`, path);
  return parsed;
}

function writeCatalogsFile(dir: string, file: CatalogsFile): void {
  keepPrivateDir(dir);
  writeSecretFileAtomic(join(dir, CATALOG_FILE), JSON.stringify(file, null, 2));
}

class CatalogCacheBusy extends CommandFailure {
  constructor() {
    super("failed", "OPERATION_FAILED", "the local space catalog cache was busy and could not be replaced", {
      native: { code: "EBUSY" }, remedy: "retry the command once the local catalog cache is no longer busy",
    });
  }
}

/** Retry only the local save while the preparation lock is held, never the fetch or registry apply. */
async function savePreparedCatalog(dir: string, file: CatalogsFile): Promise<void> {
  for (let retried = false; ; retried = true) {
    try { writeCatalogsFile(dir, file); return; }
    catch (error) {
      const e = error as NodeJS.ErrnoException & { dest?: string };
      if (e?.code !== "EBUSY" || e.syscall !== "rename" || e.dest !== join(dir, CATALOG_FILE)) throw error;
      if (retried) throw new CatalogCacheBusy();
      await new Promise<void>((done) => setTimeout(done, 50));
    }
  }
}

function catalogUrlFromLink(idpUrl: string, link: string | null): string | undefined {
  if (!link) return undefined;
  const base = normalizeIdpUrl(idpUrl);
  const origin = new URL(base).origin;
  for (const value of link.split(/,\s*(?=<)/)) {
    const match = value.match(/^\s*<([^>]+)>\s*((?:;[^,]*)*)$/);
    if (!match) continue;
    const rel = [...match[2].matchAll(/;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))/gi)][0];
    const rels = (rel?.[1] ?? rel?.[2] ?? "").split(/\s+/);
    if (!rels.includes(SPACE_CATALOG_REL)) continue;
    let url: URL;
    try {
      url = new URL(match[1], `${base}/token`);
    } catch {
      return undefined;
    }
    if (url.origin !== origin || !isCredentialTransportUrl(url) || url.username || url.password)
      return undefined;
    return url.toString();
  }
  return undefined;
}

function saveCatalogAdvertisement(dir: string, idpUrl: string, issuer: unknown, sub: string, link: string | null): void {
  const normalized = normalizeIdpUrl(idpUrl);
  const key = ownerKey(normalized, sub);
  const file = readCatalogsFile(dir);
  const catalogUrl = catalogUrlFromLink(normalized, link);
  file.accounts[key] = {
    idpUrl: normalized,
    issuer: typeof issuer === "string" && issuer ? issuer : new URL(normalized).origin,
    sub,
    ownerKey: key,
    advertised: true,
    advertisementCheckedAt: new Date().toISOString(),
    ...(catalogUrl ? { catalogUrl } : {}),
  };
  writeCatalogsFile(dir, file);
}

function accountView(state: CatalogAccountState): AuthSpaceCatalogAccount {
  return {
    idpUrl: state.idpUrl,
    issuer: state.issuer,
    sub: state.sub,
    ownerKey: state.ownerKey,
    ...(state.catalogUrl ? { catalogUrl: state.catalogUrl } : {}),
  };
}

function fresh(state: CatalogAccountState): boolean {
  return typeof state.fetchedAt === "string" && Date.now() - Date.parse(state.fetchedAt) < CATALOG_FRESH_MS;
}

async function discoverAdvertisement(state: CatalogAccountState, session: IdpSession): Promise<CatalogAccountState> {
  const result = await fetchIdpJwtResponse(state.idpUrl, session.token);
  const claims = decodeJwt(result.jwt);
  if (claims.sub !== state.sub)
    throw new Error(`idp session: ${state.idpUrl} proved a different subject than the cached session - run \`${loginRecoveryCommand(state.idpUrl)}\` again`);
  const catalogUrl = catalogUrlFromLink(state.idpUrl, result.response.headers.get("link"));
  return {
    ...state,
    issuer: typeof claims.iss === "string" && claims.iss ? claims.iss : state.issuer,
    advertised: true,
    advertisementCheckedAt: new Date().toISOString(),
    ...(catalogUrl ? { catalogUrl } : { catalogUrl: undefined }),
  };
}

/** Retained account identities, including signed-out holders. No session proofs are returned. */
export function knownMachineAccounts(dir: string): AuthSpaceCatalogAccount[] {
  return Object.values(readCatalogsFile(dir).accounts).map(accountView);
}

/** Account identities available to a machine client. Session proofs stay inside this module. */
export function signedInMachineAccounts(dir: string): AuthSpaceCatalogAccount[] {
  const { sessions, file } = readCatalogPreparationState(dir);
  return Object.keys(sessions).sort().flatMap((idpUrl) => {
    const session = loadIdpSession(dir, idpUrl);
    if (!session?.sub) return [];
    const key = ownerKey(idpUrl, session.sub);
    return [accountView(file.accounts[key] ?? { idpUrl, issuer: new URL(idpUrl).origin, sub: session.sub, ownerKey: key, advertised: false })];
  });
}

type AccountMachineMetadata = { name: string; platform: "linux" | "darwin" | "win32"; daemonVersion: string; managers: readonly { spaceId: string; instanceId: string }[]; managerStartFailures?: readonly { spaceId: string; code: string; message?: string; action: "repair" | "sign-in" | "none" }[]; vitals?: { sampledAt: string; cpu: { logicalCount: number; utilisationPercent: number; intervalMs: number; load1?: number; load5?: number; load15?: number }; memory: { totalBytes: number; availableBytes: number }; filesystems: Array<{ mount: string; totalBytes: number; freeBytes: number }>; uptimeSeconds: number }; capabilities?: readonly string[]; repair?: object; processes?: { completeness: string; items: readonly object[] }; computerAssertion?: { spaces: readonly [] }; stopAcks?: readonly object[]; host?: { machine: string; boot: string } };
/** The most bytes the account host reads in one registration. */
const REGISTRATION_MAX_BYTES = 16384;

/** The registration, small enough for the host. What the account can do without goes first: the end of the
 *  list of agents, then that list, then what shows installations of one machine together, then the message of
 *  each Manager start failure, then those failures, then the Repair answer, then the answers to Stop orders. */
function registrationBody(metadata: AccountMachineMetadata): { body: string; repairOmitted: boolean } {
  const { processes, ...told } = metadata, { host, ...own } = told, { managerStartFailures, repair, ...rest } = own;
  const brief = managerStartFailures?.map(({ spaceId, code, action }) => ({ spaceId, code, action }));
  const lists = processes ? [processes, ...[48, 32, 16, 8].filter((count) => count < processes.items.length)
    .map((count) => ({ completeness: processes.completeness === "partial" ? "partial" : "truncated", items: processes.items.slice(0, count) }))] : [];
  const choices: Partial<AccountMachineMetadata>[] = [...lists.map((list) => ({ ...told, processes: list })), told, own, { ...own, managerStartFailures: brief }, { ...rest, repair }, { ...rest, managerStartFailures: brief }, rest, { ...rest, stopAcks: undefined }];
  const chosen = choices.find((choice) => Buffer.byteLength(JSON.stringify(choice), "utf8") <= REGISTRATION_MAX_BYTES);
  if (!chosen) throw new Error(`invalid computer registration exceeds ${REGISTRATION_MAX_BYTES} bytes`);
  return { body: JSON.stringify(chosen), repairOmitted: repair !== undefined && chosen.repair === undefined };
}

/** Asks the host to take this computer's own key. A host that takes one echoes it. */
const COMPUTER_KEY_HEADER = "cotal-computer-assertion", COMPUTER_KEY_VERSION = "v1", KEY_STATE_HEADER = "cotal-computer-key";

/** Call only the account-computer routes on the signed-in provider's origin. `proof` is a function that signs the request with this
 *  computer's own key, or `"ask"` in a registration, which asks whether the host takes such a key. `takesKey` is the host's echo,
 *  and `keyState` is its word about the key that signed. */
export async function requestAccountMachine(opts: {
  dir: string; idpUrl: string; machineId: string; method: "PUT" | "GET";
  metadata?: AccountMachineMetadata;
  etag?: string; signal?: AbortSignal;
  intent?: { spaceId: string; enabled: boolean; expectedRevision: number };
  proof?: "ask" | ((method: "PUT" | "GET", url: string) => Promise<string>);
}): Promise<{ status: number; etag?: string; body?: unknown; retryAfterMs?: number; repairOmitted?: true; takesKey?: true; keyState?: string }> {
  const idp = normalizeIdpUrl(opts.idpUrl);
  if (!/^[0-9a-f-]{36}$/.test(opts.machineId)) throw new Error("invalid computer identity");
  const session = requireIdpSession(opts.dir, idp);
  if (opts.intent && (opts.method !== "PUT" || !/^[A-Za-z0-9_-]{1,128}$/.test(opts.intent.spaceId) || !Number.isSafeInteger(opts.intent.expectedRevision) || opts.intent.expectedRevision < 0)) throw new Error("invalid computer space intent");
  const url = opts.intent
    ? `${new URL(idp).origin}/api/machines/${opts.machineId}/spaces/${encodeURIComponent(opts.intent.spaceId)}`
    : `${new URL(idp).origin}/api/cli/machines/${opts.machineId}${opts.method === "GET" ? "/spaces" : ""}`;
  const headers: Record<string, string> = { authorization: `Bearer ${session.token}` };
  if (opts.etag) headers["if-none-match"] = opts.etag;
  if (opts.method === "PUT") headers["content-type"] = "application/json";
  const { proof } = opts, proves = typeof proof === "function";
  // An empty list asks for nothing besides the key.
  const registration = opts.method === "PUT" && !opts.intent ? registrationBody({ ...opts.metadata!, ...(proves ? { computerAssertion: { spaces: [] } } : {}) }) : undefined;
  if (registration && proof) headers[COMPUTER_KEY_HEADER] = COMPUTER_KEY_VERSION;
  if (proves) headers.dpop = await proof(opts.method, url);
  const body = opts.intent ? JSON.stringify({ enabled: opts.intent.enabled, expectedRevision: opts.intent.expectedRevision }) : registration?.body;
  const response = await idpFetch(url, { method: opts.method, headers, redirect: "manual", ...(opts.method === "PUT" ? { body } : {}) }, opts.signal);
  const etag = response.headers.get("etag");
  // A refusal can name a removed computer. Other error bodies stay unread.
  const errorBody = !response.ok && (response.status === 401 || response.status === 403 || response.status === 404)
    ? await readAccountRefusal(response) : undefined;
  const retryAfterMs = response.status === 429 ? accountRetryAfterHeader(response.headers.get("retry-after")) : undefined;
  return { status: response.status, ...(etag ? { etag } : {}), ...(response.ok ? { body: await idpJson<unknown>(url, response, opts.signal) } : {}), ...(errorBody ? { body: errorBody } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}), ...(registration?.repairOmitted ? { repairOmitted: true } : {}),
    ...(registration && proof && response.headers.get(COMPUTER_KEY_HEADER) === COMPUTER_KEY_VERSION ? { takesKey: true, ...(proves ? { keyState: response.headers.get(KEY_STATE_HEADER) ?? undefined } : {}) } : {}) };
}

/** The account's server refused a question or a sample for somebody who is looking at this computer. */
export class AccountMachineLiveRefused extends Error {
  constructor(readonly status: number, readonly retryAfterMs?: number) { super(`the account's server answered ${status}`); }
}

type AccountMachineLive = { dir: string; idpUrl: string; machineId: string; signal: AbortSignal };
/** The server holds the question while nobody looks, for less than a minute. */
const WATCH_TIMEOUT_MS = 90_000;
const WATCH_MIN_INTERVAL_MS = 500, WATCH_MAX_MS = 300_000;

/** One request about this computer's vitals, to the signed-in provider's origin. Only `200`, `204` and `409` are answers. */
async function accountMachineLive(opts: AccountMachineLive, route: "watch" | "vitals", init: { method: "GET" | "PUT"; body?: string }, ms?: number): Promise<{ status: number; body?: unknown }> {
  const idp = normalizeIdpUrl(opts.idpUrl);
  if (!/^[0-9a-f-]{36}$/.test(opts.machineId)) throw new Error("invalid computer identity");
  const session = requireIdpSession(opts.dir, idp), url = `${new URL(idp).origin}/api/cli/machines/${opts.machineId}/${route}`;
  const response = await idpFetch(url, { ...init, redirect: "manual", headers: { authorization: `Bearer ${session.token}`, ...(init.body ? { "content-type": "application/json" } : {}) } }, opts.signal, ms);
  if (response.status === 200) return { status: 200, body: await idpJson<unknown>(url, response, opts.signal) };
  await response.body?.cancel().catch(() => {});
  if (response.status !== 204 && response.status !== 409) throw new AccountMachineLiveRefused(response.status, response.status === 429 ? accountRetryAfterHeader(response.headers.get("retry-after")) : undefined);
  return { status: response.status };
}

/** Ask whether somebody is looking at this computer's vitals. Answers how often to send a sample and for how long from now, or nothing where nobody looks. */
export async function askAccountMachineWatch(opts: AccountMachineLive): Promise<{ intervalMs: number; forMs: number } | undefined> {
  const { status, body } = await accountMachineLive(opts, "watch", { method: "GET" }, WATCH_TIMEOUT_MS);
  if (status === 204) return undefined;
  const { intervalMs, forMs } = (body ?? {}) as { intervalMs?: unknown; forMs?: unknown };
  if (status !== 200 || !Number.isSafeInteger(intervalMs) || Number(intervalMs) < WATCH_MIN_INTERVAL_MS || !Number.isSafeInteger(forMs) || Number(forMs) <= 0 || Number(forMs) > WATCH_MAX_MS)
    throw new Error("invalid answer to who looks at this computer's vitals");
  return { intervalMs: Number(intervalMs), forMs: Number(forMs) };
}

/** Send one sample. False when nobody looks any more. */
export async function sendAccountMachineVitals(opts: AccountMachineLive & { vitals: NonNullable<AccountMachineMetadata["vitals"]> }): Promise<boolean> {
  return (await accountMachineLive(opts, "vitals", { method: "PUT", body: JSON.stringify(opts.vitals) })).status !== 409;
}

/** A delay in seconds, or an HTTP date, as milliseconds from now. Absent when the header is not usable. */
function accountRetryAfterHeader(header: string | null): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/** A small JSON refusal, or nothing. A body that is not JSON, or is too large, is discarded. */
async function readAccountRefusal(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => "");
  if (!text || text.length > 4096) return undefined;
  try {
    const body: unknown = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

interface PrepareCatalogOpts {
  dir: string;
  idpUrl?: string;
  force?: boolean;
  validate(snapshot: unknown, account: AuthSpaceCatalogAccount): void;
  apply(result: AuthSpaceCatalogResult): void;
}

function readCatalogPreparationState(dir: string) {
  let sessions: SessionsFile["sessions"];
  let file: CatalogsFile;
  try { sessions = readSessionsFile(dir).sessions; }
  catch {
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the local sign-in cache (idp-sessions.json) could not be read; no catalog refresh or registry application was attempted", {
      target: { path: join(dir, SESSIONS_FILE) }, remedy: "inspect and restore the sign-in cache before retrying; its contents were not printed or replaced",
    });
  }
  try { file = readCatalogsFile(dir); }
  catch {
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the local space catalog cache (space-catalogs.json) could not be read; no catalog refresh or registry application was attempted", {
      target: { path: join(dir, CATALOG_FILE) }, remedy: "inspect and restore the catalog cache before retrying; its contents were not printed or replaced",
    });
  }
  return { sessions, file };
}

/** Only the retained account supplies migration authority. Refresh timing is not authority. */
function migrationDependency(state: ReturnType<typeof readCatalogPreparationState>, from: string): string {
  const idpUrl = normalizeIdpUrl(from);
  const session = state.sessions[idpUrl];
  const account = session?.sub ? state.file.accounts[ownerKey(idpUrl, session.sub)] : undefined;
  const catalog = account ? { ...account } : undefined;
  if (catalog) delete catalog.fetchedAt;
  return JSON.stringify({ session, catalog });
}

const catalogPreparations = new Map<string, Promise<AuthSpaceCatalogResult[]>>();

/** One stderr line before a preparation waits on another process's catalog refresh. */
function announceCatalogWait(lockPath: string): void {
  const held = inspectLock(lockPath);
  console.error(held.state === "active"
    ? `waiting for another cotal command (pid ${held.owner.pid}) to finish refreshing the space catalog`
    : "waiting for another cotal command to finish refreshing the space catalog");
}

export function prepareIdpSpaceCatalogs(opts: PrepareCatalogOpts): Promise<AuthSpaceCatalogResult[]> {
  const key = `${opts.dir}\0${opts.idpUrl ? normalizeIdpUrl(opts.idpUrl) : "*"}`;
  const active = catalogPreparations.get(key);
  if (active) return active;
  const work = prepareIdpSpaceCatalogsLocked(opts).finally(() => catalogPreparations.delete(key));
  catalogPreparations.set(key, work);
  return work;
}

async function proveLegacyCatalogSignIn(idpUrl: string, session: IdpSession) {
  try {
    const token = await fetchIdpJwtResponse(idpUrl, session.token);
    let claims: ReturnType<typeof decodeJwt>;
    try { claims = decodeJwt(token.jwt); }
    catch { throw new Error(`idp session: ${idpUrl} returned a token that is not a decodable JWT - run \`${loginRecoveryCommand(idpUrl)}\` again`); }
    const { iss, sub } = claims;
    if (typeof sub !== "string" || !sub)
      throw new Error(`idp session: ${idpUrl} minted a user JWT without a sub - run \`${loginRecoveryCommand(idpUrl)}\` again`);
    return { ok: true as const, iss, sub, link: token.response.headers.get("link") };
  } catch (error) { return unprovedCatalogSignIn(idpUrl, error); }
}

/** The failure of one account whose old sign-in could not be proved. A report without a proved owner never reaches the catalog consumer. */
function unprovedCatalogSignIn(idpUrl: string, error: unknown) {
  return { ok: false as const, failure: {
    account: { idpUrl, issuer: new URL(idpUrl).origin, sub: "", ownerKey: "" },
    state: "failed",
    error: error instanceof Error ? error.message : String(error),
    ...(error instanceof IdpSessionRejectedError ? { sessionRejected: true } : {}),
  } satisfies AuthSpaceCatalogResult };
}

/** Writes down the person that an old sign-in was just proved to belong to, and says which sign-in counts from here on. The proof took a
 *  request, and what the cache holds now decides: nothing after a sign-out, and a newer sign-in as it stands. */
function keepProvedSignIn(dir: string, idpUrl: string, session: IdpSession, proof: { iss: unknown; sub: string; link: string | null }): IdpSession | undefined {
  const proved = { ...session, sub: proof.sub };
  const kept = withIdpSessionLock(dir, () => {
    const now = loadIdpSession(dir, idpUrl);
    if (now?.token !== session.token) return now;
    saveIdpSessionLocked(dir, idpUrl, proved);
    return proved;
  });
  if (kept === proved) saveCatalogAdvertisement(dir, idpUrl, proof.iss, proof.sub, proof.link);
  return kept;
}

const OLD_SIGN_IN_PROOFS = 3;

/** Proves an old sign-in until the one that counts has its person, is gone, or its proof fails. Another process can save a sign-in
 *  without its person during the request, so the one that is there afterwards is asked again. Each round proves the token it read. */
async function proveCurrentSignIn(dir: string, idpUrl: string, first: IdpSession, beforeWrite: () => Promise<void>): Promise<{ session?: IdpSession; failure?: AuthSpaceCatalogResult }> {
  let session: IdpSession | undefined = first;
  for (let round = 0; session && !session.sub; round++) {
    const proof = round < OLD_SIGN_IN_PROOFS ? await proveLegacyCatalogSignIn(idpUrl, session)
      : unprovedCatalogSignIn(idpUrl, new Error(`idp session: ${idpUrl} was signed in again ${OLD_SIGN_IN_PROOFS} times while its sign-in was checked; run the command again`));
    if (!proof.ok) return { failure: proof.failure };
    await beforeWrite();
    session = keepProvedSignIn(dir, idpUrl, session, proof);
  }
  return { session };
}

async function prepareIdpSpaceCatalogsLocked(opts: PrepareCatalogOpts): Promise<AuthSpaceCatalogResult[]> {
  const requested = opts.idpUrl ? normalizeIdpUrl(opts.idpUrl) : undefined;
  // No account means no catalog work. Do not create a control directory just to lock an empty
  // observation. Active accounts are read again under the lock before any refresh or application.
  const initial = readCatalogPreparationState(opts.dir);
  const signedOut = () => new CommandFailure("refused", "AUTH_REQUIRED", "the requested IdP has no cached sign-in; no catalog refresh or registry application was attempted", {
    target: { idp: requested }, remedy: `run \`${loginRecoveryCommand(requested!)}\` before syncing this account`,
  });
  if (!Object.keys(initial.sessions).some((idp) => !requested || idp === requested)) {
    if (requested) throw signedOut();
    return [];
  }
  const lockPath = join(opts.dir, CATALOG_LOCK);
  const lock = await acquireLockAsync(lockPath, { label: "space catalog sync", waitMs: 30_000, onWait: () => announceCatalogWait(lockPath) });
  try {
    const current = readCatalogPreparationState(opts.dir);
    const sessions = current.sessions;
    let file = current.file;
    const idps = Object.keys(sessions).filter((idp) => !requested || idp === requested).sort();
    if (requested && idps.length === 0) throw signedOut();
    const results: AuthSpaceCatalogResult[] = [];
    let changed = false;
    for (const idpUrl of idps) {
      let session = loadIdpSession(opts.dir, idpUrl);
      // Signed out by another process since the lock was taken, for example while an account before this one was refreshed.
      if (!session) { if (requested) throw signedOut(); continue; }
      if (!session.sub) {
        // The file is read again below, so what the accounts before this one brought is saved first.
        const now = await proveCurrentSignIn(opts.dir, idpUrl, session, async () => { if (changed) { await savePreparedCatalog(opts.dir, file); changed = false; } });
        if (now.failure) { results.push(now.failure); continue; }
        session = now.session;
        if (!session) { if (requested) throw signedOut(); continue; }
        file = readCatalogsFile(opts.dir);
      }
      const sub = session.sub;
      if (!sub) throw new Error(`idp session: ${idpUrl} has no proved subject`);
      const key = ownerKey(idpUrl, sub);
      let state = file.accounts[key] ?? {
        idpUrl,
        issuer: new URL(idpUrl).origin,
        sub,
        ownerKey: key,
        advertised: false,
      };
      try {
        const advertisementFresh = typeof state.advertisementCheckedAt === "string" && Date.now() - Date.parse(state.advertisementCheckedAt) < CATALOG_FRESH_MS;
        const ask = !state.advertised || (!state.catalogUrl && (opts.force || !advertisementFresh));
        if (ask) {
          state = await discoverAdvertisement(state, session);
          file.accounts[key] = state;
          changed = true;
        }
        const catalogUrl = state.catalogUrl;
        if (!catalogUrl) {
          // Only an answer ends an outage. A command that didn't ask leaves the mark, so the next one stays quiet.
          if (ask && state.failing) {
            state = { ...state, failing: undefined };
            file.accounts[key] = state;
            changed = true;
          }
          results.push({ account: accountView(state), state: "no-catalog", ...(state.snapshot !== undefined ? { snapshot: state.snapshot } : {}) });
          continue;
        }
        // A cached snapshot whose application never finished (the applying process died or is
        // paused; this process holds the lock, so it is not running) is applied again before any
        // freshness or conditional answer can present it as complete.
        if (state.snapshot !== undefined && !state.applied) {
          const result: AuthSpaceCatalogResult = { account: accountView(state), state: "updated", snapshot: state.snapshot, fetchedAt: state.fetchedAt };
          opts.apply(result);
          state = { ...state, applied: true };
          file.accounts[key] = state;
          changed = true;
          if (!opts.force && fresh(state)) {
            results.push(result);
            continue;
          }
        }
        if (!opts.force && fresh(state)) {
          results.push({ account: accountView(state), state: "fresh", snapshot: state.snapshot, fetchedAt: state.fetchedAt });
          continue;
        }
        const headers: Record<string, string> = { authorization: `Bearer ${session.token}` };
        if (state.etag) headers["if-none-match"] = state.etag;
        const response = await idpFetch(catalogUrl, { headers, redirect: "manual" });
        if (response.status === 304) {
          if (state.snapshot === undefined) throw new Error("the catalog returned 304 before this machine had a snapshot");
          state = { ...state, fetchedAt: new Date().toISOString(), failing: undefined };
          file.accounts[key] = state;
          changed = true;
          const result: AuthSpaceCatalogResult = { account: accountView(state), state: "not-modified", snapshot: state.snapshot, fetchedAt: state.fetchedAt };
          opts.apply(result);
          results.push(result);
          continue;
        }
        if (response.status === 401)
          throw new IdpSessionRejectedError(`idp session: ${idpUrl} rejected the cached session (expired or revoked) - ${serviceLoginRecovery(idpUrl, opts.dir)}`);
        if (!response.ok) throw new Error(`${catalogUrl} failed (HTTP ${response.status})`);
        const snapshot = await idpJson<unknown>(catalogUrl, response);
        opts.validate(snapshot, accountView(state));
        state = {
          ...state,
          snapshot,
          fetchedAt: new Date().toISOString(),
          ...(response.headers.get("etag") ? { etag: response.headers.get("etag")! } : { etag: undefined }),
          applied: false,
          failing: undefined,
        };
        // Commit the candidate as NOT applied before the first registry write. A death anywhere in
        // the application leaves a cache that names the snapshot and says it is incomplete.
        file.accounts[key] = state;
        await savePreparedCatalog(opts.dir, file);
        changed = false;
        const result: AuthSpaceCatalogResult = { account: accountView(state), state: "updated", snapshot, fetchedAt: state.fetchedAt };
        opts.apply(result);
        state = { ...state, applied: true };
        file.accounts[key] = state;
        changed = true;
        results.push(result);
      } catch (e) {
        if (e instanceof CatalogCacheBusy) throw e; // A local save failure is not an account outage.
        const ongoing = state.failing === true;
        if (!ongoing) {
          state = { ...state, failing: true };
          file.accounts[key] = state;
          changed = true;
        }
        // A saved record that lost one of these doesn't say which account it is. The failure names it by its sign-in, which writes a new
        // record in the Cotal home it runs in.
        const damaged = [state.idpUrl, state.issuer, state.sub, state.ownerKey].some((value) => typeof value !== "string" || value === "");
        const message = e instanceof Error ? e.message : String(e);
        const result: AuthSpaceCatalogResult = {
          account: damaged ? { idpUrl, issuer: new URL(idpUrl).origin, sub, ownerKey: key } : accountView(state),
          state: "failed",
          ...(state.snapshot !== undefined ? { snapshot: state.snapshot } : {}),
          ...(state.fetchedAt ? { fetchedAt: state.fetchedAt } : {}),
          error: damaged ? `the saved record of this account in ${join(opts.dir, CATALOG_FILE)} is damaged (${message}) - run \`${loginRecoveryCommand(idpUrl)}\` to sign in again, with COTAL_HOME set to the file's folder if that isn't your own Cotal folder` : message,
          ...(e instanceof IdpSessionRejectedError ? { sessionRejected: true } : {}),
          ...(ongoing ? { ongoing: true } : {}),
        };
        opts.apply(result);
        results.push(result);
      }
    }
    if (changed) await savePreparedCatalog(opts.dir, file);
    return results;
  } finally {
    lock.release();
  }
}

export function deleteIdpSpaceCatalog(dir: string, idpUrl: string, sub: string): string {
  const file = readCatalogsFile(dir);
  const key = ownerKey(normalizeIdpUrl(idpUrl), sub);
  if (key in file.accounts) {
    delete file.accounts[key];
    writeCatalogsFile(dir, file);
  }
  return key;
}

export function hasIdpSpaceCatalog(dir: string, idpUrl: string, sub: string): boolean {
  return Boolean(readCatalogsFile(dir).accounts[ownerKey(normalizeIdpUrl(idpUrl), sub)]?.catalogUrl);
}

/** Revoke the session server-side (sign out). A 401 back means the session is already dead —
 *  the goal state, treated as success; any other failure is thrown because a still-live
 *  server-side session is a real leak the operator must hear about. */
export async function revokeIdpSession(idpUrl: string, sessionToken: string, cancel?: AbortSignal): Promise<void> {
  const base = normalizeIdpUrl(idpUrl);
  jwtCache.delete(`${base}\0${sessionToken}`); // this process stops minting from it now, not within the hold
  const res = await idpFetch(`${base}/sign-out`, {
    method: "POST",
    redirect: "manual",
    headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
    body: "{}",
  }, cancel);
  if (!res.ok && res.status !== 401) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`idp logout: ${base}/sign-out failed (HTTP ${res.status}) - the server-side session may still be alive`);
  }
}

// ---- the machine-local session cache ----
// Explicit-dir APIs like the workspace auth-path helpers: the caller (the `login` command) picks
// the directory (`homeCotalDir()`); nothing here discovers paths ambiently. One file, all IdPs,
// keyed by normalized base URL; 0700 dir / 0600 file via core's secret-file helpers.

export const SESSIONS_FILE = "idp-sessions.json";
const SESSIONS_VER = 1;

interface SessionsFile {
  ver: number;
  sessions: Record<string, IdpSession>;
}

function readSessionsFile(dir: string): SessionsFile {
  const f = join(dir, SESSIONS_FILE);
  // A torn write or a hand-edit must not reach requireIdpSession (the no-fallback gate) as a raw
  // "SyntaxError: Unexpected token" — say what's wrong and how to recover, like everywhere else.
  let parsed: SessionsFile;
  try {
    parsed = JSON.parse(readFileSync(f, "utf8")) as SessionsFile;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ver: SESSIONS_VER, sessions: {} };
    throw new SavedAccountsUnreadableError(`${f}: the session cache is not valid JSON (${e instanceof Error ? e.message : String(e)}) - delete it and run \`cotal login\` again`, f);
  }
  if (parsed === null || typeof parsed !== "object")
    throw new SavedAccountsUnreadableError(`${f}: the session cache is not a JSON object - delete it and run \`cotal login\` again`, f);
  if (parsed.ver !== SESSIONS_VER)
    throw new SavedAccountsUnreadableError(`${f}: unknown version ${String(parsed.ver)} (expected ${SESSIONS_VER}) - refusing to guess at a credential file`, f);
  if (parsed.sessions === null || typeof parsed.sessions !== "object" || Array.isArray(parsed.sessions))
    throw new SavedAccountsUnreadableError(`${f}: malformed sessions map`, f);
  for (const [idp, session] of Object.entries(parsed.sessions)) {
    if (!checkIdpUrl(idp).ok || normalizeIdpUrl(idp) !== idp || !session || typeof session !== "object" || Array.isArray(session)
      || typeof session.token !== "string" || !session.token
      || typeof session.expiresAt !== "number" || !Number.isFinite(session.expiresAt))
      throw new SavedAccountsUnreadableError(`${f}: malformed session record`, f);
  }
  return parsed;
}

/** Account-picker metadata only. Session tokens never leave this helper. */
export function listIdpAccounts(dir: string): { idp: string; sub?: string; expiresAt: number }[] {
  return Object.entries(readSessionsFile(dir).sessions).map(([idp, session]) => {
    return { idp, expiresAt: session.expiresAt, ...(typeof session.sub === "string" ? { sub: session.sub } : {}) };
  });
}

export function loadIdpSession(dir: string, idpUrl: string): IdpSession | undefined {
  const key = normalizeIdpUrl(idpUrl);
  const s = readSessionsFile(dir).sessions[key];
  if (s === undefined) return undefined;
  // `sub` rides the cache round-trip (offline owner derivation for the spawn paths) — every
  // consumer of ownerForLogin is a SEPARATE process re-reading this file, so dropping it here
  // broke both user-mode spawn entry points while every in-process test passed.
  return {
    token: s.token,
    expiresAt: s.expiresAt,
    ...(typeof s.sub === "string" && s.sub ? { sub: s.sub } : {}),
    ...(typeof s.label === "string" && s.label ? { label: s.label } : {}),
    ...(typeof s.name === "string" && s.name ? { name: s.name } : {}),
  };
}

/** Whether this machine carries any cached human login. Enrollment URLs are single-use credentials,
 *  so an unregistered-mesh client must resolve the login-vs-enrollment conflict before it GETs the
 *  URL and learns which IdP the response names. */
export function hasIdpSessions(dir: string): boolean {
  return Object.keys(readSessionsFile(dir).sessions).length > 0;
}

const sessionLocks = new Set<string>();

/** Serialize a read-modify-write of one session cache, including service-store propagation. */
export function withIdpSessionLock<T>(dir: string, run: () => T): T {
  const path = resolve(dir, "idp-sessions.lock");
  if (sessionLocks.has(path)) return run();
  keepPrivateDir(dir);
  const lock = acquireLock(path, { label: "IdP session cache", waitMs: 5000 });
  sessionLocks.add(path);
  try { return run(); }
  finally { sessionLocks.delete(path); lock.release(); }
}

export function saveIdpSession(dir: string, idpUrl: string, session: IdpSession): void {
  withIdpSessionLock(dir, () => saveIdpSessionLocked(dir, idpUrl, session));
}

function saveIdpSessionLocked(dir: string, idpUrl: string, session: IdpSession): void {
  const file = readSessionsFile(dir);
  file.sessions[normalizeIdpUrl(idpUrl)] = {
    token: session.token,
    expiresAt: session.expiresAt,
    ...(session.sub ? { sub: session.sub } : {}),
    ...(session.label ? { label: session.label } : {}),
    ...(session.name ? { name: session.name } : {}),
  };
  keepPrivateDir(dir); // harden the dir BEFORE the secret lands (0700 POSIX, private ACL win32)
  writeSecretFileAtomic(join(dir, SESSIONS_FILE), JSON.stringify(file, null, 2));
}

/** Remove the cached session. Returns false when there was nothing to remove. */
export function deleteIdpSession(dir: string, idpUrl: string): boolean {
  if (!existsSync(join(dir, SESSIONS_FILE))) return false;
  return withIdpSessionLock(dir, () => deleteIdpSessionLocked(dir, idpUrl));
}

function deleteIdpSessionLocked(dir: string, idpUrl: string): boolean {
  const key = normalizeIdpUrl(idpUrl);
  const file = readSessionsFile(dir);
  if (!(key in file.sessions)) return false;
  delete file.sessions[key];
  keepPrivateDir(dir);
  writeSecretFileAtomic(join(dir, SESSIONS_FILE), JSON.stringify(file, null, 2));
  return true;
}

/** The no-fallback gate the user-mode connect path consumes: a session or a thrown sentence that
 *  says exactly how to get one. There is no anonymous degradation when a space requires a user. */
export function requireIdpSession(dir: string, idpUrl: string): IdpSession {
  const key = normalizeIdpUrl(idpUrl);
  const s = loadIdpSession(dir, key);
  if (!s)
    throw credentialFailure(
      "signed-out",
      `not logged in to ${key} - this space requires a user identity and there is no anonymous fallback; ${serviceLoginRecovery(key, dir)}`,
    );
  return s;
}
