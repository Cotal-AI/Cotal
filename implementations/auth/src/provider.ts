import { exchangeRateLimit, readAuthResponseJson, type ExchangeRateLimit } from "./response-json.js";
import { conversationLogoutLogin, idpSessionDir } from "./session-context.js";
import { exchangeBody, isGatewayOutage, postRemoteExchange } from "./remote-exchange.js";
import { managerAuthorityDenialKind, type ManagerAuthorityDenialKind } from "./manager-authority-denial.js";
import { foldCloudManagerAuthorityRoute, loadManagerAuthorityRoute, managerAuthorityRouteUrl, pinManagerAuthorityRoute } from "./manager-authority-route.js";
/**
 * The core `auth-provider` extension — how a composition root gets user-mode auth WITHOUT importing
 * this package from the CLI (`bin/cotal.ts` imports `@cotal-ai/auth`; `@cotal-ai/cli` resolves the
 * provider from the registry, generically).
 *
 * `prepareServer` is the `cotal up --user-auth` hook. It receives the NARROW provisioning input
 * (core's {@link AuthPrepareInput}: operator seed + data-account pub/signingSeed + the space-scoped
 * state dir — never the whole space bundle), makes all persisted material exist, projects the ONE
 * signing seed the daemon may hold into `service-keys.json`, and hands back:
 *  - the callout account for the broker config preload,
 *  - the non-secret client metadata (trust pins) the workstation registry records ({@link
 *    assertUserAuthInfo} shape — typed in workspace, opaque to core),
 *  - the service handle: the `auth-service` command name + the readiness contract (poll the
 *    discovery file the daemon writes only after BOTH planes are bound, then confirm /health).
 */
import { assertDerivedOwnerToken, assertLifecycleToken, assertManagedGrantCustody, isCredentialTransportUrl, registry, retryAfterSeconds, type AuthPreflightInput, type AuthPreflightVerdict, type AuthPrepareInput, type AuthPrepared, type AuthProvider, type RemoteManagerAdminAuthorizationRequest, type RemoteManagerAdminAuthorizationResult, type RemoteManagerAuthorityMaterial, type RemoteManagerAuthorityRequest, type RemoteManagerGoalIndexScanRequest, type RemoteManagerGoalIndexScanResult, type RemoteManagerMaintenanceRequest, type RemoteManagerMaintenanceResult, type RemoteManagerParticipationAuthorizationRequest, type RemoteManagerParticipationAuthorizationResult, type RemoteManagedAgentEnrollmentRequest, type RemoteManagedAgentEnrollmentResult, type RemoteManagedAgentPrepareRetirementRequest, type RemoteManagedAgentPrepareRetirementResult, type RemoteManagedAgentRuntimeRequest, type RemoteManagedAgentRuntimeResult, type RemoteRetainedAgentValidationAnswer, type RemoteRetainedAgentValidationRequest, type RemoteRunAdmissionRequest, type RemoteRunAdmissionResult, type RemoteRunAttemptRequest, type RemoteRunAttemptResult, type SecretStore, type UserAuthGrant, type ManagerInstanceListing, type UserCredentialsRequest, type UserCredentialsResult } from "@cotal-ai/core";
import { readLocalSpawnRouting, readRegisteredSpawnRouting, type SpawnBroker } from "./spawn-routing-observation.js";
import { loginRecoveryCommand, assertUserAuthInfo, canonicalRoot, credentialFailure, findMesh, homeCotalDir, isCommandFailure, isMeshRegistryError, loadMeshes, probeLiveness, readMesh, spaceSegment, userAuthStateDir, type UserAuthInfo } from "@cotal-ai/workspace";
import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { AGENT_LIFECYCLE_HELD, AgentGrantConflictError, EP_ERROR_CODES, EpEnvelopeError, agentLifecycleHeld, type AgentLifecycleRelease, type EpEffectOutcome, type EpErrorCode } from "@cotal-ai/core";
import { parseServiceAuthorityEnvelope, parseServiceAuthorityRequest } from "@cotal-ai/core";
import { parseRemoteEndpointDeregisterRequest, parseRemoteEndpointDeregisterResult } from "@cotal-ai/core";
import { CommandFailure, type ConversationAccount } from "@cotal-ai/workspace";
import { readRemoteServiceAuthorityInfo, postRemoteServiceAuthority, serviceAuthorityUrl, withServiceAuthorityBudget, assertServiceViewFreshness } from "./service-authority-client.js";
import { closeServiceRegistrationProposal } from "./service-registration-repair.js";
import { parseOptionalRootExpiresAt } from "@cotal-ai/core";
import { LOCAL_RETAINED_EXPIRY_PATH } from "./retained-manager-validation.js";
import { conversationAccountKey, deleteIdpSpaceCatalog, fetchIdpJwt, hasIdpSessions, hasIdpSpaceCatalog, IdpSessionRejectedError, idpTimeoutMs, IdpTokenServerError, IdpUnreachableError, loadIdpSession, normalizeIdpUrl, prepareIdpSpaceCatalogs, probeIdpJwks, requireIdpSession } from "./login.js";
import { deriveOwnerForIdpSubject } from "./derive.js";
import { findActorUnified, findInteractiveActor, hashActorToken, newActorToken, notGrantedReason, withManagedGrantTransaction } from "./ledger.js";
import { userAuthTrustFingerprint, validateRetainedManagedAgent } from "./continuity.js";
import { serviceEndpointRenewal } from "./service-endpoint-renewal.js";
import {
  AUTH_PROVIDER_NAME,
  authCalloutKey,
  authClientSentinelKey,
  authIssuerKey,
  authOwnerSecretKey,
  authServiceKeysKey,
  checkPinnedIdp,
  ensureCalloutAuth,
  ensureIssuer,
  ensureOwnerSecret,
  ensurePinnedIdp,
  loadAuthServiceInfo,
  loadAuthServiceRefusal,
  loadCalloutAuth,
  loadOwnerSecret,
  loadPinnedIdp,
  loadServiceKeys,
  saveServiceKeys,
  type AuthServiceRefusal,
} from "./store.js";

function registeredSpawnBroker(dir: string, space: string): SpawnBroker | undefined {
  let entry;
  try { entry = readMesh(space); }
  catch (error) {
    if (isMeshRegistryError(error)) return undefined;
    throw error;
  }
  if (entry?.mode !== "user" || entry.userAuth?.provider !== AUTH_PROVIDER_NAME || entry.userAuth.remote === true || entry.unchecked === true || entry.stoppedByDown === true)
    return undefined;
  let ledgerDir;
  try { ledgerDir = userAuthStateDir(entry.root, space, { readOnly: true }); }
  catch (error) {
    if (isCommandFailure(error) && error.code === "LIFECYCLE_BLOCKED") return undefined;
    throw error;
  }
  if (canonicalRoot(dir) !== canonicalRoot(ledgerDir)) return undefined;
  return { server: entry.server, ...(entry.tlsRequired === true ? { tlsRequired: true } : {}) };
}

async function localSpawnRouting(store: SecretStore, dir: string, space: string, explicit: SpawnBroker | undefined): Promise<boolean> {
  // A stopped/damaged registration, legacy layout or non-answering registered broker keeps the
  // local write on legacy rules. The issuance checks are in service-exchange-routes.ts:265 and ledger.ts:753.
  const broker = explicit ?? registeredSpawnBroker(dir, space);
  if (!broker) return false;
  const keys = await loadServiceKeys(store, space);
  if (!keys) throw new Error("delegated grant requires local auth service signing material to read channel routing state");
  const observation = { ...broker, space, dataAccount: keys.dataAccount };
  return explicit ? readLocalSpawnRouting(observation) : readRegisteredSpawnRouting(observation);
}

/** The pre-effect half of {@link cotalAuthProvider.prepareServer}: the space segment, the IdP pin
 *  requirement and match, and on a first enable the JWKS probe. Reads only: no directory, pin, key
 *  or daemon is created. `prepareServer` runs this same function first and throws its message, so
 *  the checks and their sentences cannot drift. The reason is set by which check refused, never by
 *  matching message text. */
async function preflightServerInput({ space, dir, idpUrl }: AuthPreflightInput): Promise<AuthPreflightVerdict> {
  const refuse = (reason: Exclude<AuthPreflightVerdict, { ok: true }>["reason"], error: unknown): AuthPreflightVerdict => ({ ok: false, reason, message: error instanceof Error ? error.message : String(error) });
  // Fail BEFORE mutation: a degenerate space (`.`/`..`/empty) must be refused before the IdP
  // probe/pin below can touch anything at a caller-provided dir.
  try { spaceSegment(space); } catch (error) { return refuse("invalid", error); }
  // An existing pin is read first. An unreadable pin, or one the given `--idp` does not match, is
  // a conflict with persisted state; neither is replaced here.
  let existing;
  try { existing = loadPinnedIdp(dir); } catch (error) { return refuse("conflict", error); }
  let checked;
  try { checked = checkPinnedIdp(dir, idpUrl); } catch (error) { return refuse(existing ? "conflict" : idpUrl === undefined ? "required" : "invalid", error); }
  // On a FRESH enable, prove the IdP actually serves a JWKS before a space is provisioned around
  // it. Skip on re-up: an already-pinned IdP was validated at first enable, and re-probing every
  // boot would couple mesh liveness to IdP liveness.
  if (checked.fresh) {
    try { await probeIdpJwks(idpUrl ?? checked.pin.url); } catch (error) { return refuse("unavailable", error); }
  }
  return { ok: true };
}

const READY_TIMEOUT_MS = 15_000;
/** The pid-bound extension of the readiness wait (#1931): while the daemon the caller LAUNCHED
 *  (or found live) is provably alive, the wait continues past READY_TIMEOUT_MS up to this bound.
 *  The daemon's startup is bounded work (a plane open that resolves, two listener binds, one
 *  discovery write), so a start still unfinished here is a wedge (an open that never returns),
 *  and the wait must end in a loud refusal rather than following the daemon forever. A full
 *  minute is 4x the base budget with no daemon startup step anywhere near it on a healthy
 *  machine; the pre-2.0 era when 15s also served as the sole budget keeps its role for callers
 *  that pass no pid. */
const READY_MAX_WAIT_MS = 60_000;

/** Present only if PROVEN present. `probeLiveness` resolves EPERM (another user's process) to
 *  `alive`, which is the defect this fixes: the old two-state probe called that dead. `unknown`
 *  reads as NOT present, matching the behaviour this replaced, because a readiness caller that
 *  accepts an undeterminable pid hands out an endpoint nothing is listening on. */
function pidAlive(pid: number): boolean {
  return probeLiveness(pid) === "alive";
}

/** The daemon's recorded startup refusal, rebuilt as the typed error it threw: a caller keys on
 *  the code and `details[].reason` (a plane-claim refusal's, SPEC 13.13), never on the copy. */
function startupRefusal(r: AuthServiceRefusal): EpEnvelopeError {
  if (!(EP_ERROR_CODES as readonly string[]).includes(r.code))
    throw new Error(`auth service refused to start with an unknown error code (${JSON.stringify(r.code)}) - its log names the refusal`);
  return new EpEnvelopeError(r.code as EpErrorCode, `auth service refused to start - the process (pid ${r.pid}) exited: ${r.message}`, r.details);
}

const deprovisionSecretKeys = (space: string) => [authCalloutKey(space), authIssuerKey(space), authOwnerSecretKey(space), authServiceKeysKey(space), authClientSentinelKey(space)];

/** For the command line's own reads, which load this module and not the whole package. */
export { listIdpAccounts, normalizeIdpUrl } from "./login.js";

export const cotalAuthProvider: AuthProvider = {
  kind: "auth-provider",
  name: AUTH_PROVIDER_NAME,
  async deregisterEndpoint({ store, dir, request }) {
    const parsed = parseRemoteEndpointDeregisterRequest(request);
    let route: Awaited<ReturnType<typeof managerAuthorityEndpoint>> | undefined;
    let idpJwt: string;
    try {
      route = await managerAuthorityEndpoint(store, dir, request.space, "removing a stale manager registration");
      const session = requireIdpSession(idpSessionDir(), route.idpUrl);
      idpJwt = await fetchIdpJwt(route.idpUrl, session.token);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "signed-out" || error instanceof IdpSessionRejectedError)
        throw new CommandFailure("refused", "AUTH_REQUIRED", `not signed in to ${route?.idpUrl ?? "this space's provider"}; endpoint deregistration was not sent`, {
          ...(route?.idpUrl ? { remedy: `run \`${loginRecoveryCommand(route.idpUrl)}\`, then retry` } : {}),
        });
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "endpoint deregistration was not sent; restore the original authority and sign-in before retrying");
    }
    const endpoint = route.endpoint.replace(/\/manager-service-authority$/, "/endpoint-deregister");
    try {
      return parseRemoteEndpointDeregisterResult(await postManagerAuthority(endpoint, route.idpUrl, route.authorization, parsed, "endpoint deregistration", idpJwt), parsed);
    } catch (error) {
      if (error instanceof ManagerAuthorityRefusal && [400, 401, 403, 404, 405, 415, 429].includes(error.status))
        throw new CommandFailure("refused", error.status === 404 ? "UNSUPPORTED" : "PERMISSION_DENIED", "the governing auth service refused endpoint deregistration", {
          remedy: error.status === 404 ? "the hosted authority must serve authenticated /endpoint-deregister using the native guarded removal door; no local signer was substituted" : "verify your current supervise grant and ownership of this manager registration",
        });
      throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "endpoint deregistration returned no confirmed result; inspect the same registration before another request");
    }
  },
  async requestRemoteRunSubmission({ store, dir, request }) {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "keyed run submission");
    return postManagerAuthority(endpoint, idpUrl, authorization, request, "keyed run submission") as Promise<import("@cotal-ai/core").RemoteRunSubmissionResult>;
  },
  async requestRemoteRunAdmission({ store, dir, request }: { store: SecretStore; dir: string; request: RemoteRunAdmissionRequest }): Promise<RemoteRunAdmissionResult> {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "admitting a hosted run");
    return postManagerAuthority(endpoint, idpUrl, authorization, request, "manager run admission") as Promise<RemoteRunAdmissionResult>;
  },
  async requestRemoteRunAttempt({ store, dir, request }: { store: SecretStore; dir: string; request: RemoteRunAttemptRequest }): Promise<RemoteRunAttemptResult> {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "issuing hosted run credentials");
    try {
      return await postManagerAuthority(endpoint, idpUrl, authorization, request, "manager run issuance") as RemoteRunAttemptResult;
    } catch (error) {
      if (isRunAuthorityOutage(error, request.space)) {
        if (request.operator && request.operator.answers === undefined) {
          const message = error instanceof ManagerAuthorityRefusal && isGatewayOutage(error.status)
            ? "the run authority is temporarily unavailable; retry the read in a few seconds" : error.message;
          throw new EpEnvelopeError("unavailable", message, undefined, "not-executed");
        }
        if (request.attempt && request.attempt.served === undefined)
          throw new EpEnvelopeError("unavailable", error.message, undefined,
            error instanceof IdpTokenServerError || error instanceof IdpUnreachableError ? "not-executed" : "unknown");
      }
      throw error;
    }
  },
  async requestRemoteRunCancel({ store, dir, request }) {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "cancelling a hosted run");
    try {
      return await postManagerAuthority(endpoint, idpUrl, authorization, request, "manager run cancel") as import("@cotal-ai/core").RemoteRunCancelResult;
    } catch (error) {
      // Inspect grants nothing, so a host refusal there executed nothing. The sentence is fixed: the host's
      // own words differ by cause and would tell an unknown run from an unauthorized caller.
      if (request.stage === "inspect" && error instanceof ManagerAuthorityRefusal && error.status < 500 && error.status !== 429)
        throw new EpEnvelopeError("permission-denied", "run-cancel request is not authorized", undefined, "not-executed");
      throw error;
    }
  },
  async requestRemoteRunRevoke({ store, dir, request }) {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "revoking a hosted run");
    return postManagerAuthority(endpoint, idpUrl, authorization, request, "manager run revoke") as Promise<import("@cotal-ai/core").RemoteRunRevokeResult>;
  },
  async preloadAccounts({ store, space }) {
    const callout = await loadCalloutAuth(store, space);
    if (!callout) throw new Error(`space "${space}" has user auth enabled but its callout account is missing - restore it from backup before starting the broker`);
    return [{ pub: callout.account.pub, jwt: callout.account.jwt }];
  },
  prepareSpaceCatalogs: prepareIdpSpaceCatalogs,
  syncSpaceCatalogAfterLogin: async ({ dir, idpUrl, validate, apply }) => {
    const results = await prepareIdpSpaceCatalogs({ dir, idpUrl, force: true, validate, apply });
    const failed = results.find((r) => r.state === "failed");
    if (failed) throw new (failed.sessionRejected ? IdpSessionRejectedError : Error)(`space catalog for ${idpUrl} failed after login: ${failed.error}`);
    return results;
  },
  hasSpaceCatalog: ({ dir, idpUrl, sub }) => hasIdpSpaceCatalog(dir, idpUrl, sub),
  removeSpaceCatalog: ({ dir, idpUrl, sub }) => deleteIdpSpaceCatalog(dir, idpUrl, sub),
  preflightServer: preflightServerInput,
  async prepareServer(input: AuthPrepareInput): Promise<AuthPrepared> {
    const { space, store, dir, idpUrl } = input;
    // The same read-only checks a caller may already have run through `preflightServer`. They run
    // again here because this call is authoritative: a pin written by another process between the
    // two calls is honored by `ensurePinnedIdp` below exactly as before.
    const verdict = await preflightServerInput({ space, dir, idpUrl });
    if (!verdict.ok) throw new Error(verdict.message);
    // Pin the IdP FIRST, so a fresh `up --user-auth` without --idp fails on the config error before
    // any key material is generated.
    const idp = ensurePinnedIdp(dir, idpUrl);
    await ensureOwnerSecret(store, space);
    await ensureIssuer(store, space);
    const callout = await ensureCalloutAuth(store, { space, operatorSeed: input.operatorSeed, accountPub: input.account.pub });
    await store.put(authClientSentinelKey(space), callout.sentinelCreds);
    // The daemon's ONLY signing material: the data-account user-minting seed. Written by this
    // (briefly privileged) call; the long-lived service loads this projection, never the space bundle.
    await saveServiceKeys(store, space, { dataAccount: { pub: input.account.pub, signingSeed: input.account.signingSeed } });

    const publicAuth: UserAuthInfo = assertUserAuthInfo({
      provider: AUTH_PROVIDER_NAME,
      idp: { url: idp.url, issuer: idp.issuer, audience: idp.audience },
    });
    return {
      extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }],
      publicAuth: publicAuth as unknown as Record<string, unknown>,
      service: {
        // The hidden twin of `auth-service`, so `up` does not print the deprecation warning.
        command: "__daemon-auth-service",
        // Readiness = the daemon wrote its discovery file (which it does only after the callout SUB
        // is flushed AND the HTTP listener is bound) and /health answers. Poll until timeoutMs,
        // then THROW with the reason — the caller (`up`) surfaces it loudly (U5), never records a
        // usable user mesh on a half-started service. With `pid`, the wait is bound to the daemon
        // PROCESS (#1931): the clock alone misreported a same-root refresh's live, still-binding
        // daemon as dead at a fixed 15s. Past timeoutMs the wait continues while THAT pid is
        // provably alive, up to maxWaitMs (a wedged daemon still ends in a loud refusal); the
        // moment the pid is provably gone the wait ends at once with the exit, so a dead daemon
        // is never waited on.
        async ready({ dir: stateDir, timeoutMs = READY_TIMEOUT_MS, pid, maxWaitMs = READY_MAX_WAIT_MS }) {
          // `pid` is the daemon process the CALLER launched (or found live): 0/absent means the
          // caller cannot name one (a yielded slot, a spawn failure) and the wait is clock-only.
          // A value that claims to name a process but cannot be one is a caller bug; polling the
          // discovery file to the bound would silently disable the process binding it exists for.
          if (pid !== undefined && pid !== 0 && !(Number.isSafeInteger(pid) && pid > 0))
            throw new Error(`auth service readiness was given a pid that cannot name a process (${pid})`);
          const daemonPid = pid === undefined || pid === 0 ? undefined : pid;
          // Process-bound: the base clock is the floor, the bound the ceiling — a live daemon
          // extends the wait past the old fixed 15s, and nothing extends it past the bound.
          const deadline = Date.now() + (daemonPid === undefined ? timeoutMs : Math.max(timeoutMs, maxWaitMs));
          let lastReason = "the auth service has not written its discovery file yet";
          while (Date.now() < deadline) {
            try {
              const info = loadAuthServiceInfo(stateDir);
              if (info && pidAlive(info.pid)) {
                // pid-liveness first: a STALE file from a dead prior daemon must never satisfy
                // this poll (the daemon also scrubs it at startup and on exit — belt and braces).
                const res = await fetch(`${info.url}/health`, { signal: AbortSignal.timeout(2000) });
                // `publicUrl` (when the public exchange face is enabled) rides along so `up` can
                // record it in the registry's convenience endpoint; `cap` NEVER leaves this file.
                if (res.ok) return { url: info.url, ...(info.publicUrl !== undefined ? { publicUrl: info.publicUrl } : {}) };
                lastReason = `health probe at ${info.url}/health returned HTTP ${res.status}`;
              } else if (info) {
                // Do not assert "not running" about a pid we could not attribute. The POLICY is
                // unchanged (unknown is not ready, and no HTTP call is made), but the REASON has to
                // be true: one of these is an observation and the other is a guess wearing its clothes.
                lastReason =
                  probeLiveness(info.pid) === "unknown"
                    ? `discovery file names pid ${info.pid}, whose liveness cannot be determined (a seccomp filter or LSM policy answers kill(pid,0) with an arbitrary errno) - not treating it as ready`
                    : `discovery file names pid ${info.pid}, which is not running (stale entry)`;
              }
            } catch (e) {
              lastReason = e instanceof Error ? e.message : String(e);
            }
            // The process-bound half of the contract: a daemon that EXITED can never become
            // ready, so the wait ends AT ONCE (not at the clock) and the refusal says so. A daemon
            // that refused its start left the typed refusal; it reaches the caller as itself.
            if (daemonPid !== undefined && probeLiveness(daemonPid) === "dead") {
              const refusal = loadAuthServiceRefusal(stateDir);
              if (refusal?.pid === daemonPid) throw startupRefusal(refusal);
              throw new Error(`auth service not ready - the process (pid ${daemonPid}) exited before becoming ready (${lastReason})`);
            }
            await new Promise((r) => setTimeout(r, 200));
          }
          if (daemonPid !== undefined && probeLiveness(daemonPid) === "alive")
            // The bound, and the daemon is STILL alive: name both facts. The daemon did not die,
            // it never finished starting — a plane open that never returns is the wedge case, and
            // this is where the wait stops following it. The pidfile and the service log (which
            // the caller's wrapper appends) are where the operator looks next.
            throw new Error(
              `auth service not ready after ${maxWaitMs}ms - the process (pid ${daemonPid}) is alive and still starting (${lastReason}); a start this slow is wedged, not slow - stop it with \`cotal down\` and check the service log`,
            );
          // No log-path guess here — the CALLER owns the daemon's log location and appends it.
          throw new Error(`auth service not ready after ${timeoutMs}ms (${lastReason})`);
        },
      },
    };
  },

  /** Client side: this machine's login session → a fresh IdP JWT → the local auth service's
   *  exchange → the Cotal bearer, plus the space's sentinel creds. NO fallback anywhere; each
   *  failure is one sentence with the exact operator action (U1/U10/U11 acceptance strings). */
  async userCredentials(request: UserCredentialsRequest) {
    const { store, dir, space, actor, view } = request;
    const idp = loadPinnedIdp(dir);
    const callout = await loadCalloutAuth(store, space);
    // No local material: this machine may still hold a REMOTE registration (\`cotal meshes add
    // --from\`), whose registry entry pinned the IdP + public exchange at registration time. The
    // remote arm consumes exactly what registration pinned - it discovers nothing at connect time.
    if (!idp || !callout) return remoteUserCredentials(request);
    // The no-fallback login gate: throws the exact `cotal login --idp …` line when not signed in.
    const session = requireIdpSession(idpSessionDir(), idp.url);
    // Daemon liveness BEFORE the IdP round-trip: a down auth service must surface its exact
    // restart recovery (U10) without spending an IdP /token call — and without an unrelated
    // IdP/network failure masking it. Missing-login stays primary (the session gate above).
    const info = loadAuthServiceInfo(dir);
    if (info && probeLiveness(info.pid) === "unknown")
      throw new Error(
        `the user-auth service for space "${space}" records pid ${info.pid}, whose liveness cannot be determined - the kernel answered neither "running" nor "no such process" (a seccomp filter or LSM policy does this inside some sandboxes).\n` +
          `Refusing rather than claiming it is down: verify with \`ps -p ${info.pid}\` before restarting anything.`,
      );
    if (!info || !pidAlive(info.pid))
      throw credentialFailure(
        "unavailable",
        `the user-auth service for space "${space}" is not running - restart it with \`cotal up\` (or \`cotal auth-service --space ${space} --server <broker>\`)`,
      );
    // Fresh short-lived IdP proof per connect — IdP-side revocation bites HERE, at the next fetch.
    const idpJwt = await fetchIdpJwt(idp.url, session.token);
    let res: Response;
    try {
      res = await fetch(`${info.url}/exchange`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", authorization: `Bearer ${info.cap}` },
        body: exchangeBody(idpJwt, request),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw credentialFailure(
        "unavailable",
        `the user-auth service for space "${space}" did not answer at ${info.url} (${e instanceof Error ? e.message : String(e)}) - restart it with \`cotal up\``,
      );
    }
    if (res.status >= 300 && res.status < 400)
      throw credentialFailure("refused", `the auth service's exchange at ${info.url}/exchange answered ${res.status} with redirect Location ${JSON.stringify(res.headers.get("location") ?? "")} - redirects are refused so the login proof cannot be walked onto another host`);
    if (!res.ok) {
      // A 5xx is the service failing, not it denying this caller: the same outage the remote arm
      // reports, so a classified view exchange reads as a dependency, never as a permission.
      if (res.status >= 500) {
        await res.body?.cancel().catch(() => {});
        throw credentialFailure(
          "unavailable",
          `the user-auth service for space "${space}" answered HTTP ${res.status} at ${info.url}/exchange - restart it with \`cotal up\` (or \`cotal auth-service --space ${space} --server <broker>\`)`,
        );
      }
      const body = (await readAuthResponseJson(res, `the auth service's exchange at ${info.url}/exchange`)) as { error?: string };
      const limited = exchangeRateLimit(res.status, body, actor);
      if (limited) throw rateLimitedFailure(limited);
      // A refused exchange is an authenticated denial with the reason (an ungranted actor names
      // the grant command); surface it verbatim — the service's copy is already operator-exact.
      throw credentialFailure(
        "refused",
        `signed in, but the exchange for actor "${actor}"${view ? ` (view "${view}")` : ""} was refused: ${body.error ?? `HTTP ${res.status}`}`,
      );
    }
    const out = (await readAuthResponseJson(res, `the auth service's exchange at ${info.url}/exchange`)) as { token?: string; owner?: unknown; grant?: unknown };
    if (typeof out.token !== "string" || !out.token)
      throw new Error(`the auth service's exchange returned no token - its build may be stale; restart it with \`cotal up\``);
    return { bearer: out.token, sentinelCreds: callout.sentinelCreds, ...exchangeAuthority(out, `the auth service's exchange at ${info.url}/exchange`) };
  },

  /** Client side: this machine's login session -> a fresh IdP JWT -> the auth service's
   *  `/manager-instances`, local or pinned remote, as {@link userCredentials} reaches `/exchange`.
   *  A refused or malformed answer throws; nothing is read into a failure. */
  async listManagerInstances({ store, dir, space }) {
    const idp = loadPinnedIdp(dir);
    const callout = await loadCalloutAuth(store, space);
    const remote = !idp || !callout ? remoteUserAuthEntry(dir, space) : undefined;
    if ((!idp || !callout) && !remote)
      throw new Error(
        `space "${space}" has no user-auth material on this machine - run \`cotal up --user-auth\` where the mesh runs, or register a remote user mesh with \`cotal meshes add ${space} --from <url>\` and sign in with \`cotal login --idp <idp-url>\``,
      );
    const idpUrl = remote ? remote.idp.url : idp!.url;
    // A remote pin's transport rule is static, so it is checked before the login gate, as the exchange does.
    const remoteUrl = remote ? managerInstancesUrl(remote.endpoints.url, space) : undefined;
    const session = requireIdpSession(idpSessionDir(), idpUrl);
    let url: string;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (remoteUrl) url = remoteUrl;
    else {
      const info = loadAuthServiceInfo(dir);
      if (!info || !pidAlive(info.pid))
        throw credentialFailure("unavailable", `the user-auth service for space "${space}" is not running - restart it with \`cotal up\``);
      url = `${info.url}/manager-instances`;
      headers.authorization = `Bearer ${info.cap}`;
    }
    const idpToken = await fetchIdpJwt(idpUrl, session.token);
    let res: Response;
    try {
      res = await fetch(url, { method: "POST", redirect: "manual", headers, body: JSON.stringify({ idpToken }), signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw credentialFailure("unavailable", `the user-auth service for space "${space}" did not answer its manager list at ${url} (${e instanceof Error ? e.message : String(e)})`);
    }
    if (res.status >= 300 && res.status < 400)
      throw credentialFailure("refused", `the auth service's manager list at ${url} answered ${res.status} with redirect Location ${JSON.stringify(res.headers.get("location") ?? "")} - redirects are refused so the login proof cannot be walked onto another host`);
    const body = await readAuthResponseJson(res, `the auth service's manager list at ${url}`);
    if (!res.ok)
      throw credentialFailure("refused", `signed in, but the manager list for space "${space}" was refused: ${(body as { error?: string } | null)?.error ?? `HTTP ${res.status}`}`);
    return managerInstanceList(body, url);
  },

  async serviceEndpointInfo({ store, dir, space, signal }) {
    const target = serviceClientTarget(store, dir, space);
    return readRemoteServiceAuthorityInfo(target.base, space, signal);
  },

  serviceEndpointRenewal(opts) {
    return serviceEndpointRenewal(cotalAuthProvider, opts);
  },

  async serviceEndpointAuthority({ store, dir, sessionDir, request: raw, proof, timeoutMs, signal }) {
    const startedAt = performance.now(), request = parseServiceAuthorityRequest(raw);
    return withServiceAuthorityBudget(request.operation, { timeoutMs, signal }, async (budget) => {
      const target = serviceClientTarget(store, dir, request.space);
      serviceAuthorityUrl(target.base);
      if (proof !== undefined && proof.kind !== "service-renewal" && proof.kind !== "service-access")
        throw new Error("service authority client accepts only its own login or a service proof");
      const checked = parseServiceAuthorityEnvelope({ request, proof: proof ?? { kind: "idp", token: "pending-login" } });
      const sentinelCreds = await target.readSentinel();
      budget.check();
      if (!sentinelCreds) throw new Error("service authority client has no sentinel projection; refresh the registered space before setup");
      const actualProof = proof === undefined
        ? { kind: "idp" as const, token: await fetchIdpJwt(target.idpUrl, requireIdpSession(sessionDir ?? homeCotalDir(), target.idpUrl).token, budget.signal) }
        : checked.proof;
      budget.check();
      const result = await postRemoteServiceAuthority(target.base, { request, proof: actualProof }, { signal: budget.signal, timeoutMs: budget.remainingMs() });
      budget.check();
      assertServiceViewFreshness(result, startedAt);
      return { result, sentinelCreds };
    }, startedAt);
  },

  /** Client side of chat admission: a fresh IdP proof plus the holder HASH. The holder secret
   *  itself stays with the caller. The route this open resolved is kept, in this process only, for
   *  the session's later bearer exchanges and its retirement. */
  async openChatSession({ store, dir, space, holderHash, label, read, post, ttlSec, expect }) {
    const route = await resolveChatSessionRoute(store, dir, space);
    if (expect !== undefined) assertChatRouteExpected(route, space, expect);
    const r = (await postChatSession(route, space, "open", { holderHash, ...(label !== undefined ? { label } : {}), read, post, ttlSec })) as { actor?: unknown; lifecycleUid?: unknown; expiresAt?: unknown };
    if (typeof r.actor !== "string" || typeof r.lifecycleUid !== "string" || typeof r.expiresAt !== "number")
      throw new EpEnvelopeError("unavailable", `the chat-session open for space "${space}" answered without a session; a reservation it made is reclaimed by the service's sweep`, undefined, "unknown");
    CHAT_SESSION_ROUTES.set(chatRouteKey(dir, space, r.actor), route);
    return { actor: r.actor, lifecycleUid: r.lifecycleUid, expiresAt: r.expiresAt };
  },

  /** A fresh IdP proof plus the holder proof for one short bearer of the ACTIVE session, sent to
   *  the route its open resolved. */
  async chatSessionBearer({ dir, space, actor, holderProof }) {
    const route = pinnedChatSessionRoute(dir, space, actor);
    const r = (await postChatSession(route, space, "bearer", { actor, holderProof })) as { token?: unknown; exp?: unknown };
    if (typeof r.token !== "string" || r.token === "" || typeof r.exp !== "number")
      throw new EpEnvelopeError("unavailable", `the chat-session bearer exchange for space "${space}" returned no bearer - the auth service build may be stale`, undefined, "not-executed");
    return { bearer: r.token, sentinelCreds: route.sentinelCreds, exp: r.exp };
  },

  /** Retire the session at the route its open resolved. `failed` comes back with its pending
   *  reason and is never success; the kept route goes once the retirement is terminal. */
  async retireChatSession({ dir, space, actor, lifecycleUid, holderProof }) {
    const route = pinnedChatSessionRoute(dir, space, actor);
    const r = (await postChatSession(route, space, "retire", { actor, lifecycleUid, holderProof })) as { outcome?: unknown; pending?: unknown };
    if (r.outcome !== "retired" && r.outcome !== "alreadyRetired" && r.outcome !== "notStarted" && r.outcome !== "failed")
      throw new EpEnvelopeError("unavailable", `the chat-session retirement for space "${space}" answered without an outcome`, undefined, "unknown");
    if (r.outcome !== "failed") CHAT_SESSION_ROUTES.delete(chatRouteKey(dir, space, actor));
    return { outcome: r.outcome, ...(typeof r.pending === "string" ? { pending: r.pending } : {}) };
  },

  async managerServiceAuthority({ store, dir, request, starting }: { store: SecretStore; dir: string; request: RemoteManagerAuthorityRequest; starting?: boolean }): Promise<RemoteManagerAuthorityMaterial> {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "requesting manager-service authority");
    const proof = starting ? await managerStartProof(idpUrl) : undefined;
    try {
      return await postManagerAuthority(endpoint, idpUrl, authorization, request, "manager-service authority", proof) as RemoteManagerAuthorityMaterial;
    } catch (error) {
      if (error instanceof ManagerAuthorityRefusal && error.status === 503 && request.operation === "renewStandingBundle")
        throw new EpEnvelopeError("unavailable", error.message, undefined, "unknown");
      throw error;
    }
  },

  async maintainRemoteManager({ store, dir, request, starting }: { store: SecretStore; dir: string; request: RemoteManagerMaintenanceRequest; starting?: boolean }): Promise<RemoteManagerMaintenanceResult> {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "requesting manager maintenance");
    const proof = starting ? await managerStartProof(idpUrl) : undefined;
    return postManagerAuthority(endpoint, idpUrl, authorization, request, "manager maintenance", proof) as Promise<RemoteManagerMaintenanceResult>;
  },

  async scanRemoteManagerGoalIndex({ store, dir, request }: { store: SecretStore; dir: string; request: RemoteManagerGoalIndexScanRequest }): Promise<RemoteManagerGoalIndexScanResult> {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "scanning manager goal indexes");
    return postManagerAuthority(endpoint, idpUrl, authorization, request, "manager goal-index scan") as Promise<RemoteManagerGoalIndexScanResult>;
  },

  async authorizeRemoteManagerAdmin({ store, dir, request }: { store: SecretStore; dir: string; request: RemoteManagerAdminAuthorizationRequest }): Promise<RemoteManagerAdminAuthorizationResult> {
    // Leave room for the manager's reply inside the control caller's 10-second invocation limit.
    // The same signal bounds token acquisition, POST headers and the complete response body.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    timer.unref();
    try {
      const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "authorizing manager admin reach");
      return await postManagerAuthority(endpoint, idpUrl, authorization, request, "manager admin authorization", undefined, controller.signal) as RemoteManagerAdminAuthorizationResult;
    } catch (error) {
      if (controller.signal.aborted)
        throw new EpEnvelopeError("unavailable", "manager admin authorization exceeded its 5000ms dependency budget; check the space's auth service, then retry", undefined, "not-executed");
      if (error instanceof ManagerAuthorityTransportError || error instanceof IdpTokenServerError ||
        (error instanceof ManagerAuthorityRefusal && error.status >= 500))
        throw credentialFailure("unavailable", error.message, "check the space's auth service and identity provider, then retry");
      throw error;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  },

  async authorizeRemoteManagerParticipation({ store, dir, request }: { store: SecretStore; dir: string; request: RemoteManagerParticipationAuthorizationRequest }): Promise<RemoteManagerParticipationAuthorizationResult> {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "authorizing native workflow participation");
    return postManagerAuthority(endpoint, idpUrl, authorization, request, "manager participation authorization") as Promise<RemoteManagerParticipationAuthorizationResult>;
  },

  async authorizeRemoteManagerSkills({ store, dir, request }) {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "checking skills authority");
    return await postManagerAuthority(endpoint, idpUrl, authorization, request, "skills authorization", undefined, AbortSignal.timeout(5_000)) as import("@cotal-ai/core").RemoteManagerSkillsAuthorizationResult;
  },

  async validateRemoteRetainedAgent({ store, dir, request }: { store: SecretStore; dir: string; request: RemoteRetainedAgentValidationRequest }): Promise<RemoteRetainedAgentValidationAnswer> {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "validating retained manager authority");
    return postManagerAuthority(endpoint, idpUrl, authorization, request, "manager retained-agent validation") as Promise<RemoteRetainedAgentValidationAnswer>;
  },

  /** Client half of host-owned managed agent enrollment (#1972 §3.4). The request carries only the
   *  digest of the standing actorToken — the participant wrote the plaintext at 0600 before calling
   *  — so a refused or lost response never leaks an agent's exchange secret. Redirects are refused
   *  for the same reason the retained-validation client refuses them: a 302 could walk the login
   *  proof, and the enrollment it authorizes, onto another host. A host 4xx is its refusal, so it
   *  enrolled nothing: that rejects as a `permission-denied` envelope whose outcome is `not-executed`,
   *  or as `conflict` for a 409, which carries the host's typed held answer when it sent one.
   *  A 5xx or no answer says nothing about what the host did, so that failure keeps no outcome. */
  async enrollRemoteManagedAgent({ store, dir, request }: { store: SecretStore; dir: string; request: RemoteManagedAgentEnrollmentRequest }): Promise<RemoteManagedAgentEnrollmentResult> {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "enrolling a managed agent");
    try {
      return await postManagerAuthority(endpoint, idpUrl, authorization, request, "managed agent enrollment") as RemoteManagedAgentEnrollmentResult;
    } catch (error) {
      if (error instanceof ManagerAuthorityRefusal && error.status === 409) throw heldConflict(error.message, error.body, request.target.actor);
      if (error instanceof ManagerAuthorityRefusal && error.status < 500)
        throw new EpEnvelopeError("permission-denied", error.message, undefined, "not-executed");
      throw error;
    }
  },

  /** Client half of host-owned terminal release preparation (#1972 phase P0/P1). The opId is derived
   *  from the target lifecycle, so a retry after a dropped response re-enters the SAME host
   *  operation rather than opening a second one. */
  async prepareRemoteManagedAgentRetirement({ store, dir, request }: { store: SecretStore; dir: string; request: RemoteManagedAgentPrepareRetirementRequest }): Promise<RemoteManagedAgentPrepareRetirementResult> {
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, "preparing a managed agent retirement");
    return postManagerAuthority(endpoint, idpUrl, authorization, request, "managed agent retirement preparation") as Promise<RemoteManagedAgentPrepareRetirementResult>;
  },

  /** Client half of a hosted runtime create or status read. The body comes back verbatim; the
   *  manager binds it to its request before reading the state. */
  async requestRemoteManagedAgentRuntime({ store, dir, request }: { store: SecretStore; dir: string; request: RemoteManagedAgentRuntimeRequest }): Promise<RemoteManagedAgentRuntimeResult> {
    const what = request.kind === "manager-managed-agent-runtime-create" ? "managed agent runtime create" : "managed agent runtime status";
    const { endpoint, idpUrl, authorization } = await managerAuthorityEndpoint(store, dir, request.space, `requesting a ${what}`);
    return postManagerAuthority(endpoint, idpUrl, authorization, request, what) as Promise<RemoteManagedAgentRuntimeResult>;
  },

  /** WHO the local login is, as this space's derived owner — offline (cached session sub + the
   *  space's owner secret; no IdP round trip). The spawn paths' "whose agents are these" answer. */
  async ownerForLogin({ store, dir, space }) {
    const idp = loadPinnedIdp(dir);
    const secret = await loadOwnerSecret(store, space);
    if (!idp || !secret)
      throw new Error(`space "${space}" has no user-auth material on this machine - spawns for a user-auth space run where \`cotal up --user-auth\` provisioned it`);
    const session = requireIdpSession(idpSessionDir(), idp.url);
    if (!session.sub)
      throw new Error(`your cached login for ${idp.url} predates this build (no subject recorded) - re-run \`${loginRecoveryCommand(idp.url)}\``);
    return deriveOwnerForIdpSubject(secret, idp.issuer, session.sub);
  },

  /** Client half of remote agent provisioning (U6 §2): the login proof for `idpUrl` rides the
   *  request, so the POST lives here — the CLI names the pinned URL and the actor, and validates
   *  the material that comes back; this method never touches the session cache's contents beyond
   *  presenting them. Redirects are refused for the same reason registration refuses them: a 302
   *  could walk the proof onto another host or onto plaintext. */
  async postAgentProvisioning({ url, idpUrl, actor }: { url: string; idpUrl: string; actor: string }): Promise<unknown> {
    // The no-fallback login gate: throws the exact `cotal login --idp …` line when not signed in.
    const session = requireIdpSession(idpSessionDir(), idpUrl);
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
        body: JSON.stringify({ actor }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new Error(`the mesh's agent-provisioning endpoint did not answer at ${url} (${e instanceof Error ? e.message : String(e)})`);
    }
    if (res.status >= 300 && res.status < 400)
      throw new Error(
        `the mesh's agent-provisioning endpoint answered ${res.status} with redirect Location ${JSON.stringify(res.headers.get("location") ?? "")} - redirects are refused so the login proof cannot be walked onto another host`,
      );
    const body: unknown = await readAuthResponseJson(res, `the mesh's agent-provisioning endpoint at ${url}`);
    if (!res.ok) {
      const reason = (body as { error?: string }).error ?? `HTTP ${res.status}`;
      // 401 is the one refusal with a local remedy, and a typed held answer says the name is held,
      // so nothing was provisioned. Anything else is the mesh's own word: the endpoint is the
      // deployment's, and nothing pins what its answer left behind, so it carries no code.
      if (res.status === 401)
        throw new Error(`the mesh refused this login for agent provisioning: ${reason} - your session may have expired; re-run \`${loginRecoveryCommand(idpUrl)}\``);
      if (res.status === 409 && agentLifecycleHeld(body)) throw heldConflict(`the mesh did not provision agent "${actor}": ${reason}`, body, actor);
      throw Object.assign(new Error(`the mesh's agent-provisioning endpoint answered HTTP ${res.status}: ${reason}; whether "${actor}" was provisioned is unknown`), { status: res.status, reason });
    }
    return body;
  },

  async releaseAgentLifecycle({ url, idpUrl, lifecycleUid, actor }: { url: string; idpUrl: string; lifecycleUid: string; actor?: string }): Promise<AgentLifecycleRelease> {
    const session = requireIdpSession(idpSessionDir(), idpUrl);
    const call = async (method: "GET" | "DELETE", target: string): Promise<{ status: number; body: unknown }> => {
      let res: Response;
      try {
        res = await fetch(target, { method, redirect: "manual", headers: { authorization: `Bearer ${session.token}` }, signal: AbortSignal.timeout(30_000) });
      } catch (e) {
        throw new Error(`the mesh's agent endpoint did not answer at ${target} (${e instanceof Error ? e.message : String(e)})`);
      }
      if (res.status >= 300 && res.status < 400)
        throw new Error(`the mesh's agent endpoint answered ${res.status} with redirect Location ${JSON.stringify(res.headers.get("location") ?? "")} - redirects are refused so the login proof cannot be walked onto another host`);
      return { status: res.status, body: await readAuthResponseJson(res, `the mesh's agent endpoint at ${target}`) };
    };
    const reasonOf = (r: { status: number; body: unknown }) => (r.body as { error?: unknown } | null)?.error;
    const listed = await call("GET", url);
    if (listed.status === 401)
      throw new Error(`the mesh refused this login when listing its agents: ${String(reasonOf(listed) ?? "HTTP 401")} - your session may have expired; re-run \`${loginRecoveryCommand(idpUrl)}\``);
    if (listed.status !== 200 || !Array.isArray((listed.body as { agents?: unknown } | null)?.agents))
      throw new Error(`the mesh's agent endpoint answered HTTP ${listed.status} when listing its agents${typeof reasonOf(listed) === "string" ? `: ${reasonOf(listed)}` : ""}`);
    // Only the registrations at this exact lifecycle, never another of the same name.
    const atUid = ((listed.body as { agents: unknown[] }).agents).filter((row): row is { id: string; actor: string; revoked: boolean } => {
      const r = row as { id?: unknown; lifecycleUid?: unknown; actor?: unknown; revoked?: unknown } | null;
      return typeof r?.id === "string" && typeof r.actor === "string" && typeof r.revoked === "boolean" && r.lifecycleUid === lifecycleUid && (actor === undefined || r.actor === actor);
    });
    const rows = atUid.filter((row) => !row.revoked);
    if (rows.length === 0) return atUid.length ? { outcome: "already-revoked", agentId: atUid[0]!.id, actor: atUid[0]!.actor } : { outcome: "not-found" };
    if (rows.length > 1) throw new Error(`the mesh lists ${rows.length} unrevoked registrations at lifecycle ${lifecycleUid}, so none was released`);
    const row = rows[0]!;
    const released = await call("DELETE", `${url.replace(/\/$/, "")}/${encodeURIComponent(row.id)}`);
    const answer = released.body as { ok?: unknown; removed?: unknown; alreadyRevoked?: unknown } | null;
    const at = { agentId: row.id, actor: row.actor };
    if (released.status === 200 && answer?.ok === true && answer.removed === true) return { outcome: "revoked", ...at };
    if (released.status === 200 && answer?.ok === true && answer.alreadyRevoked === true) return { outcome: "already-revoked", ...at };
    if (released.status === 404) return { outcome: "not-found", ...at };
    const reason = reasonOf(released);
    return { outcome: "unknown", ...at, status: released.status, ...(typeof reason === "string" ? { reason } : {}) };
  },

  requestConversationIdentity: sendConversationIdentity,

  /** Redeem one pre-minted remote enrollment. The URL itself carries the one-time secret, so this
   *  method names it nowhere, sends no Authorization header, and performs exactly one manual-redirect
   *  GET. A provider-level login conflict check runs before the GET so refusing the ambiguous input
   *  cannot consume the token. */
  async postAgentEnrollment({ url, idpUrl }: { url: string; idpUrl?: string }): Promise<unknown> {
    if (!idpUrl && hasIdpSessions(homeCotalDir()))
      throw new Error("both a cached login and an enrollment were supplied - log out first or remove the enrollment input; refusing before redeeming the one-time enrollment");
    if (idpUrl && loadIdpSession(idpSessionDir(), idpUrl))
      throw new Error("both a cached login and an enrollment were supplied - log out first or remove the enrollment input; refusing before redeeming the one-time enrollment");
    // WHATWG parsing rewrites many inputs into a different URL than the owner minted: it folds
    // backslashes into slashes, erases empty userinfo, lowercases the scheme and host, drops a
    // default port, resolves dot segments, and canonicalizes short host forms. Accepting any of
    // those means redeeming a URL the owner never issued, so the raw string is held to a positive
    // grammar first and then required to be its own canonical serialization.
    if (!url.startsWith("https://") && !url.startsWith("http://"))
      throw new Error("the enrollment URL must begin with https:// or http:// in lowercase");
    for (const [char, label] of [["\\", "a backslash"], ["@", "userinfo"], ["?", "a query"], ["#", "a fragment"]] as const)
      if (url.includes(char)) throw new Error(`the enrollment URL must not contain ${label}`);
    if (/[\s\u0000-\u001f\u007f]/.test(url) || /%(0[0-9a-f]|1[0-9a-f]|20|7f)/i.test(url))
      throw new Error("the enrollment URL must not contain whitespace or control characters, encoded or literal");
    let enrollment: URL;
    try {
      enrollment = new URL(url);
    } catch {
      throw new Error("the enrollment URL is not a valid URL");
    }
    if (enrollment.href !== url)
      throw new Error("the enrollment URL is not in canonical form - redeem the URL exactly as the mesh owner minted it");
    if (enrollment.username || enrollment.password || enrollment.search || enrollment.hash)
      throw new Error("the enrollment URL must carry no userinfo, query, or fragment");
    if (!enrollment.pathname.split("/").filter(Boolean).at(-1))
      throw new Error("the enrollment URL must end with the one-time secret path segment");
    if (!isCredentialTransportUrl(enrollment))
      throw new Error("the enrollment URL must be https://, except for a loopback HTTP literal on this machine");
    let res: Response;
    try {
      res = await fetch(enrollment, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error("the enrollment endpoint did not answer");
    }
    if (res.status >= 300 && res.status < 400)
      throw new Error(`the enrollment endpoint answered ${res.status} with a redirect - redirects are refused because the enrollment URL is the credential`);
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw new Error("enrollment refused: unknown, expired, or already-used; ask the owner for a fresh one");
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new Error("the enrollment endpoint returned a 200 response that is not JSON");
    }
    return body;
  },

  /** Offline status read: the pinned IdP, this machine's cached login, and (when the local ledger
   *  has material) the actor's grant row. No IdP round trip, no service call, no mint — `cotal
   *  status` must be able to say "not signed in" without becoming a connect.
   *
   *  A space with no LOCAL pin may still be a REMOTE registration (a `meshes add --from` entry, or
   *  catalog discovery): its IdP pins live in the registry entry itself, exactly where
   *  {@link remoteUserCredentials} reads them. The remote arm answers the same offline questions
   *  from the entry — with `grant` absent, because the ledger that holds the row runs where the
   *  space was provisioned, and the renderer already says "grant not checkable on this machine
   *  (no local ledger)" for that shape. No entry either is the one state that stays a refusal. */
  async userStatus({ store, dir, space, actor }) {
    const idp = loadPinnedIdp(dir);
    const ua = idp ? undefined : remoteUserAuthEntry(dir, space);
    if (!idp && !ua)
      throw new Error(
        `space "${space}" has no user-auth material on this machine - user-mode status reads run where \`cotal up --user-auth\` provisioned the space, or where the discovered/registered entry for it lives`,
      );
    const idpUrl = idp ? idp.url : ua!.idp.url;
    const session = loadIdpSession(idpSessionDir(), idpUrl);
    if (!session?.sub) return { idpUrl };
    const login = { sub: session.sub, expiresAt: session.expiresAt, ...(session.name ? { name: session.name } : {}) };
    if (!idp) return { idpUrl, login };
    const secret = await loadOwnerSecret(store, space);
    if (!secret) return { idpUrl, login };
    const owner = deriveOwnerForIdpSubject(secret, idp.issuer, session.sub);
    const row = findInteractiveActor(dir, owner, actor);
    return {
      idpUrl,
      login,
      owner,
      grant: row
        ? {
            scope: row.scope,
            allowSubscribe: row.allowSubscribe,
            allowPublish: row.allowPublish,
            ...(row.role ? { role: row.role } : {}),
            ...(row.label ? { label: row.label } : {}),
          }
        : "not-granted",
    };
  },

  async confirmLogin({ dir, space }) {
    const idpUrl = loadPinnedIdp(dir)?.url ?? remoteUserAuthEntry(dir, space)?.idp.url;
    if (!idpUrl) throw new Error(`space "${space}" has no user-auth material on this machine`);
    const session = loadIdpSession(idpSessionDir(), idpUrl);
    if (!session) return "signed-out";
    try { await fetchIdpJwt(idpUrl, session.token); }
    catch (e) {
      if (e instanceof IdpSessionRejectedError) return "rejected";
      throw e;
    }
    return "confirmed";
  },

  /** Spawn-path grant authorship: one atomic MANAGED-AGENT row (its own row space — never
   *  IdP-exchangeable by construction) carrying the agent's ACLs + the hash of a fresh per-agent
   *  secret. Upsert semantics rotate the secret on respawn — a captured old secret dies the moment
   *  its agent is respawned. */
  async grantAgent({ store, dir, space, broker, owner, actor, scope, allowSubscribe, allowPublish, eventPayloads, role, parent, label, lifecycleUid, fresh, custody }) {
    // Async work first: the callout material is loaded before the transaction, never inside it.
    const callout = await loadCalloutAuth(store, space);
    if (!callout)
      throw new Error(`space "${space}" has no user-auth material under ${dir} - enable it with \`cotal up --user-auth --idp <url>\` before spawning user-mode agents`);
    if (custody?.kind !== "local-manager" && custody?.kind !== "foreground")
      throw new Error("grantAgent: custody is required and is local-manager or foreground; a remote-manager row is written only by the auth service's enrollment");
    const enabled = parent === undefined ? false : await localSpawnRouting(store, dir, space, broker);
    // ONE synchronous transaction: the `fresh` occupancy read, the token mint and the write are
    // decided under the same lock, so no other writer can land between the read and the upsert.
    // An earlier occupancy read by the caller authorizes nothing here; this one is authoritative.
    const actorToken = withManagedGrantTransaction(dir, (tx) => {
      if (fresh && tx.read(owner, actor) !== undefined)
        throw new AgentGrantConflictError(actor);
      const minted = newActorToken();
      tx.grantManaged({
        owner,
        actor,
        scope,
        allowSubscribe,
        allowPublish,
        ...(eventPayloads === false ? { eventPayloads } : {}),
        ...(role ? { role } : {}),
        ...(parent ? { parent } : {}),
        ...(label ? { label } : {}),
        tokenHash: minted.tokenHash,
        lifecycleUid,
        custody,
      }, enabled);
      return minted.actorToken;
    });
    return { actorToken, sentinelCreds: callout.sentinelCreds };
  },

  async revokeAgent({ dir, owner, actor, lifecycleUid, actorToken, expectCustody, heldBy }) {
    if ((expectCustody !== undefined || heldBy !== undefined) && lifecycleUid === undefined)
      throw new Error("revokeAgent: a custody pins an exact lifecycle, so lifecycleUid is required with it");
    if (heldBy !== undefined) assertManagedGrantCustody(heldBy);
    // The token check and the removal are one transaction: the row compared is the row removed.
    return withManagedGrantTransaction(dir, (tx) => {
      if (actorToken !== undefined && tx.read(owner, actor)?.tokenHash !== hashActorToken(actorToken)) return false;
      if (expectCustody !== undefined) return tx.revokeManagedIf(owner, actor, { lifecycleUid: lifecycleUid!, custody: expectCustody }) === "revoked";
      if (heldBy !== undefined && tx.read(owner, actor)?.custody !== undefined) {
        const result = tx.revokeManagedIf(owner, actor, { lifecycleUid: lifecycleUid!, custody: heldBy });
        if (result === "custody-mismatch") throw new Error(`the grant of "${actor}" at lifecycle ${lifecycleUid} is held by another Manager or by a foreground start, so it was left`);
        return result === "revoked";
      }
      return lifecycleUid === undefined ? tx.revokeManaged(owner, actor) : tx.revokeManagedAt(owner, actor, lifecycleUid);
    });
  },

  deprovisionSecretKeys,

  /** The delete half of the seam pair: drop secrets and the client sentinel projection, attempting
   *  every key even when one fails (idempotent deletes — a failed pass re-runs as-is), then fail loud
   *  with everything that failed. The caller sweeps its non-seam local state only after this. */
  async deprovisionSecrets({ store, space }) {
    const keys = deprovisionSecretKeys(space);
    const failures: string[] = [];
    for (const key of keys) {
      try {
        await store.delete(key);
      } catch (e) {
        failures.push(`${key}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (failures.length)
      throw new Error(
        `auth secret deprovision failed for ${failures.length} of ${keys.length} keys (${failures.join("; ")}) - the deletes are idempotent, re-run the reset`,
      );
  },

  /** Fresh read across BOTH row spaces (actor names are disjoint between them, so the unified
   *  lookup is unambiguous): the manager's control authorization must see an operator's
   *  `actor grant` scope edit — or a revoke — on the very next stop/attach, hence no caching. */
  async actorScope({ dir, owner, actor }) {
    const row = findActorUnified(dir, owner, actor);
    return row ? [...row.scope] : undefined;
  },

  /** The same fresh unified read as {@link actorScope}, with the row's channel lists. */
  async actorGrant({ dir, owner, actor }) {
    const row = findActorUnified(dir, owner, actor);
    return row ? { scope: [...row.scope], allowSubscribe: [...row.allowSubscribe], allowPublish: [...row.allowPublish] } : undefined;
  },

  async trustFingerprint({ store, dir, space }) {
    return userAuthTrustFingerprint(store, dir, space);
  },

  async validateRetainedAgent(opts) {
    const authority = await validateRetainedManagedAgent(opts);
    if (opts.lifecycleUid !== undefined && authority.lifecycleUid !== opts.lifecycleUid)
      throw new EpEnvelopeError("expired", "the retained agent grant was replaced", undefined, "not-executed");
    if (!opts.includeRootExpiry || opts.managerInstanceId === undefined) return authority;
    const instanceId = assertLifecycleToken(opts.managerInstanceId, "Manager instance id");
    const info = loadAuthServiceInfo(opts.dir);
    if (!info || !pidAlive(info.pid)) return authority;
    const url = new URL(LOCAL_RETAINED_EXPIRY_PATH, info.url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password)
      throw new Error("local retained expiry requires the auth service's loopback listener");
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${info.cap}`, "content-type": "application/json" },
      body: JSON.stringify({ space: opts.space, owner: authority.owner, actor: authority.actor, actorToken: opts.actorToken, sentinelCreds: opts.sentinelCreds, instanceId }),
      signal: AbortSignal.timeout(5_000),
    });
    const result = await readAuthResponseJson(res, "local retained agent expiry") as { lifecycleUid?: unknown; rootExpiresAt?: unknown; error?: string; code?: unknown; outcome?: unknown };
    if (res.status === 404) return authority;
    if (res.status === 403 && result.code === "permission-denied" && result.outcome === "not-executed")
      throw new EpEnvelopeError("permission-denied", result.error ?? "the Manager does not hold this retained agent", undefined, "not-executed");
    if (!res.ok) throw new Error(result.error ?? `local retained agent expiry returned HTTP ${res.status}`);
    if (result.lifecycleUid !== authority.lifecycleUid) throw new Error("retained agent lifecycle changed while reading root expiry");
    const rootExpiresAt = parseOptionalRootExpiresAt(result.rootExpiresAt, "local retained agent expiry");
    return rootExpiresAt === undefined ? authority : { ...authority, rootExpiresAt };
  },

  agentBearerCommand: "agent-bearer",
};

function conversationLogin(idp: string) {
  return conversationLogoutLogin(normalizeIdpUrl(idp)) ?? requireIdpSession(idpSessionDir(), idp);
}

const conversationAccount: ConversationAccount = {
  kind: "conversation-account", name: AUTH_PROVIDER_NAME,
  async key(idp) {
    const session = conversationLogoutLogin(normalizeIdpUrl(idp)) ?? loadIdpSession(idpSessionDir(), normalizeIdpUrl(idp));
    const key = session && conversationAccountKey(idp, session.sub);
    if (!key) return undefined;
    // The cached expiry is advisory (IdpSession). Once it has passed, the provider decides.
    if (session.expiresAt <= Date.now() / 1000) {
      try { await fetchIdpJwt(idp, session.token, undefined, true); }
      catch (error) {
        if (error instanceof IdpSessionRejectedError) return undefined;
        throw error;
      }
    }
    return key;
  },
  async request(key, input) { return sendConversationIdentity(input, key); },
};

async function sendConversationIdentity({ url, idpUrl, method, body, signal }: Parameters<NonNullable<AuthProvider["requestConversationIdentity"]>>[0], key?: string) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash)
    throw new Error("conversation identity authority must use HTTPS without userinfo or a fragment");
  const session = conversationLogin(idpUrl);
  if (key !== undefined && conversationAccountKey(idpUrl, session.sub) !== key)
    throw new Error("the sign-in changed to another account before the request; nothing was sent");
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method,
      redirect: "manual",
      credentials: "omit",
      headers: { authorization: `Bearer ${session.token}`, ...(body ? { "content-type": "application/json" } : {}),
        ...(method === "POST" ? { "Cotal-Conversation-Refusals": "1" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error("conversation identity request outcome is unknown; retain its saved request and retry that same lifecycle");
  }
  if (response.status >= 300 && response.status < 400)
    throw new Error("conversation identity authority returned a redirect; no redirect was followed");
  const parsed: unknown = await response.json().catch(() => undefined);
  if (parsed === undefined && response.status === 401)
    throw new Error("conversation identity authority answered HTTP 401 with no JSON; retain its saved request for recovery");
  if (parsed === undefined)
    throw new Error("conversation identity authority returned no JSON; retain its saved request for recovery");
  return { status: response.status, body: parsed };
}

registry.register(cotalAuthProvider, conversationAccount);

/** The pinned exchange base -> the POST target. Same composition as `agent-bearer
 *  --exchange-url` (append `/exchange`, drop search/hash), same transport rule as the
 *  registration probe: HTTPS, with a loopback-LITERAL http exception (nothing leaves the box;
 *  it is also what keeps the suites honest without a TLS fixture). */
function pinnedExchangeUrl(base: string, space: string): string {
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new Error(
      `space "${space}" pins a malformed exchange URL (${JSON.stringify(base)}) - re-register with \`cotal meshes add ${space} --from <url>\``,
    );
  }
  if (!isCredentialTransportUrl(u))
    throw new Error(
      `space "${space}" pins a non-HTTPS exchange (${base}) - the login proof rides the request body and must never cross plaintext off this machine; re-register with \`cotal meshes add ${space} --from <https-url>\``,
    );
  u.pathname = `${u.pathname.replace(/\/$/, "")}/exchange`;
  u.search = "";
  u.hash = "";
  return u.toString();
}

/** The manager-authority route shares the verified exchange origin. A registry convenience field
 * cannot redirect secret-bearing manager requests to another origin or to plaintext. */
function managerAuthorityUrl(base: string, space: string): string {
  const u = new URL(pinnedExchangeUrl(base, space));
  u.pathname = `${u.pathname.slice(0, -"/exchange".length)}/manager-service-authority`;
  return u.toString();
}

/** The manager list shares the verified exchange origin, as the manager-authority route does. */
function managerInstancesUrl(base: string, space: string): string {
  const u = new URL(pinnedExchangeUrl(base, space));
  u.pathname = `${u.pathname.slice(0, -"/exchange".length)}/manager-instances`;
  return u.toString();
}

const MANAGER_INSTANCE_STATES: ReadonlySet<string> = new Set(["candidate", "unknown", "not open", "not this owner's", "not registered"]);

/** The catalog `/manager-instances` answers, checked whole. Anything else is an error, never a
 *  partial list. */
function managerInstanceList(body: unknown, url: string): ManagerInstanceListing[] {
  const malformed = () => new Error(`the auth service's manager list at ${url} is malformed - its build may be stale; restart it with \`cotal up\``);
  const o = body as { v?: unknown; complete?: unknown; instances?: unknown } | null;
  if (!o || o.v !== 1 || o.complete !== true || !Array.isArray(o.instances)) throw malformed();
  return o.instances.map((i: unknown): ManagerInstanceListing => {
    const r = i as { instanceId?: unknown; placement?: unknown; state?: unknown } | null;
    if (!r || typeof r.instanceId !== "string" || (r.placement !== "remote" && r.placement !== "local") || typeof r.state !== "string" || !MANAGER_INSTANCE_STATES.has(r.state))
      throw malformed();
    return { instanceId: assertLifecycleToken(r.instanceId, "managerInstanceId"), placement: r.placement, state: r.state as ManagerInstanceListing["state"] };
  });
}

/** Retain provider-owned nonsecret routing before a hosted Manager can register. */
export async function retainManagerAuthorityRoute(store: SecretStore, dir: string, space: string): Promise<void> {
  await managerAuthorityEndpoint(store, dir, space, "retaining hosted Manager cleanup authority");
}

/** Verify the retained or pinned Manager authority route and return its IdP URL without mutating state. */
export async function preflightManagerAuthorityRoute(store: SecretStore, dir: string, space: string): Promise<{ idpUrl: string }> {
  const { idpUrl } = await managerAuthorityEndpoint(store, dir, space, "removing a hosted Manager registration");
  return { idpUrl };
}

/** The route a space's remote registration names, as {@link managerAuthorityEndpoint} computes it. */
function registeredManagerAuthorityRoute(space: string): { endpoint: string; idpUrl: string } | undefined {
  const entry = findMesh(space);
  const ua = entry?.mode === "user" ? entry.userAuth : undefined;
  if (ua?.remote !== true || typeof ua.endpoints?.url !== "string" || ua.provider !== AUTH_PROVIDER_NAME) return undefined;
  pinnedExchangeUrl(ua.endpoints.url, space);
  return { endpoint: managerAuthorityUrl(managerAuthorityRouteUrl(ua.endpoints.url), space), idpUrl: managerAuthorityRouteUrl(ua.idp.url) };
}

/** After the Cotal Cloud address fold moved a space's registration, move its retained
 *  Manager authority route with it. Call ONLY once the registration itself is proven folded: same
 *  person through the two Cloud addresses, same issuer and stable space id. The route module accepts
 *  just the old-to-current Cloud origin move with an identical path; any other difference moves
 *  nothing and the endpoint keeps refusing it. Returns whether the pin moved. */
export function foldManagerAuthorityRoute(store: SecretStore, dir: string, space: string): boolean {
  const route = registeredManagerAuthorityRoute(space);
  return route !== undefined && foldCloudManagerAuthorityRoute(store, dir, space, route);
}

/** Resolve local authority or the original pinned remote route without substituting credentials. */
async function managerAuthorityEndpoint(
  store: SecretStore,
  dir: string,
  space: string,
  what: string,
): Promise<{ endpoint: string; idpUrl: string; authorization?: string }> {
  const retained = loadManagerAuthorityRoute(store, dir, space);
  const entry = findMesh(space);
  if (!retained) {
    const idp = loadPinnedIdp(dir);
    const callout = await loadCalloutAuth(store, space);
    if (idp && callout) {
      const info = loadAuthServiceInfo(dir);
      if (!info || !pidAlive(info.pid))
        throw new Error(`the user-auth service for space "${space}" is not running - restart it with \`cotal up\` before ${what}`);
      return { endpoint: `${info.url}/manager-service-authority`, idpUrl: idp.url, authorization: `Bearer ${info.cap}` };
    }
  }
  if (retained || entry?.mode === "user" && entry.userAuth?.remote === true) {
    if (!entry) return retained!;
    const ua = entry.mode === "user" ? entry.userAuth : undefined;
    if (ua?.remote !== true || typeof ua.endpoints?.url !== "string" || ua.provider !== AUTH_PROVIDER_NAME)
      throw new Error(`space "${space}" has a changed remote manager-authority registration or directory`);
    pinnedExchangeUrl(ua.endpoints.url, space);
    // Validate the raw base before managerAuthorityUrl can discard a query or fragment.
    const route = {
      endpoint: managerAuthorityUrl(managerAuthorityRouteUrl(ua.endpoints.url), space),
      idpUrl: managerAuthorityRouteUrl(ua.idp.url),
    };
    if (retained && (retained.endpoint !== route.endpoint || retained.idpUrl !== route.idpUrl))
      throw new Error(`space "${space}" has a changed remote manager-authority route; refusing another authority`);
    return pinManagerAuthorityRoute(store, dir, space, route);
  }
  throw new Error(`space "${space}" has no pinned remote manager-authority endpoint - re-register it with \`cotal meshes add ${space} --from <url>\``);
}

/** The login proof for a request of a Manager's start. No person waits for it, and a start that gives up begins again
 *  from nothing, so an answer that is only slow is worth waiting for: on a bad path some took up to 39 s. With the 30 s
 *  the request itself may take, a start still reports progress within the 90 s its supervisor allows. */
async function managerStartProof(idpUrl: string): Promise<string> {
  return fetchIdpJwt(idpUrl, requireIdpSession(idpSessionDir(), idpUrl).token, undefined, false, idpTimeoutMs(50_000));
}

/** POST one typed manager-authority request with this machine's fresh login proof. Redirects are
 *  refused: a 302 could walk the proof, and the authority it buys, onto a host the registry never
 *  pinned. The parsed body comes back verbatim — the CALLER binds it to its own request. */
async function postManagerAuthority(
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

function isRunAuthorityOutage(error: unknown, space: string): error is Error {
  if (error instanceof ManagerAuthorityTransportError || error instanceof IdpTokenServerError || error instanceof IdpUnreachableError) return true;
  if (!(error instanceof ManagerAuthorityRefusal)) return false;
  // Some issuers report a restart as 403. Only the exact restart refusal is temporary.
  // A 429 or 501 is not an outage here: the caller receives the refusal, and recovery reads its status.
  return isGatewayOutage(error.status) || (error.status === 403 && (error.body as { error?: unknown } | null)?.error ===
    `the auth service for space "${space}" is momentarily unavailable (it detected a fault and is restarting); retry shortly`);
}

/** A host's non-2xx answer to a manager-authority request, with the HTTP status and body it answered. */
class ManagerAuthorityRefusal extends Error {
  /** Why the host refused, when its answer says so in a kind this build knows. */
  readonly refusal?: ManagerAuthorityDenialKind;
  constructor(message: string, readonly status: number, readonly body: unknown, readonly retryAfterSeconds?: number) {
    super(message);
    this.refusal = managerAuthorityDenialKind((body as { refusal?: unknown } | null | undefined)?.refusal);
  }
}

/** A host's 409 about `actor`: nothing was done, and its typed held answer, when it sent one, rides
 *  verbatim with the actor it answered about. */
function heldConflict(message: string, body: unknown, actor: string): EpEnvelopeError {
  const held = agentLifecycleHeld(body);
  return new EpEnvelopeError("conflict", message, held ? [{ kind: AGENT_LIFECYCLE_HELD, code: "AGENT_LIFECYCLE_HELD", actor, held }] : undefined, "not-executed");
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

/** The registry entry's user-auth position for a REMOTE space, bound to the CALLER'S state dir the
 *  way {@link remoteUserCredentials} binds it. A discovered entry may bind a separate project root,
 *  while its sentinel stays under the catalog custody root. Both coordinates come from the same
 *  registry row. Existing catalog contexts and the bound project remain usable; another root cannot
 *  borrow the entry. `undefined` when the
 *  registry holds no such remote entry. This is the ONE read of the entry's pins — connect and the
 *  offline status read consume the same trust position, so they cannot drift. */
function remoteUserAuthEntry(
  dir: string,
  space: string,
): (UserAuthInfo & { remote: true; endpoints: { url: string }; sentinelCredsPath: string }) | undefined {
  const entry = findMesh(space);
  const ua = entry?.mode === "user" ? entry.userAuth : undefined;
  const callerDir = entry ? userAuthStateDir(entry.root, space) : undefined;
  const custodyDir = entry ? userAuthStateDir(entry.catalogRoot ?? entry.root, space) : undefined;
  const bound =
    ua?.remote === true &&
    typeof ua.endpoints?.url === "string" &&
    typeof ua.sentinelCredsPath === "string" &&
    callerDir !== undefined &&
    custodyDir !== undefined &&
    (resolve(dir) === resolve(callerDir) || resolve(dir) === resolve(custodyDir)) &&
    resolve(ua.sentinelCredsPath).startsWith(resolve(custodyDir) + sep);
  return bound ? (ua as UserAuthInfo & { remote: true; endpoints: { url: string }; sentinelCredsPath: string }) : undefined;
}

/** The next step after a remote space refuses an ungranted account: the spaces the same sign-in
 *  discovered, or the sync that discovers them. */
function discoveredSpacesRemedy(space: string, idpUrl: string): string {
  const idp = normalizeIdpUrl(idpUrl);
  const names = loadMeshes()
    .filter((m) => m.origin === "catalog" && m.space !== space && m.userAuth && normalizeIdpUrl(m.userAuth.idp.url) === idp)
    .map((m) => m.space)
    .sort();
  return names.length
    ? `your account's spaces are ${names.join(", ")}; select one with \`cotal use <name>\``
    : "run `cotal sync` to discover the spaces your account has, then select one with `cotal use <name>`";
}

/** Client-only service transport. The local arm reads a powerless sentinel projection, never
 * the callout account document. It sends no loopback capability. Remote pins remain dir-bound. */
function serviceClientTarget(store: SecretStore, dir: string, space: string): {
  base: string; idpUrl: string; readSentinel(): Promise<string | undefined>;
} {
  const remote = remoteUserAuthEntry(dir, space);
  if (remote) return {
    base: remote.endpoints.url, idpUrl: remote.idp.url,
    readSentinel: async () => readFileSync(remote.sentinelCredsPath, "utf8"),
  };
  const idp = loadPinnedIdp(dir);
  const info = loadAuthServiceInfo(dir);
  if (!idp || !info || !pidAlive(info.pid))
    throw new Error("service authority has no live local service or pinned remote registration; configure the user-auth space before setup");
  return { base: info.url, idpUrl: idp.url, readSentinel: () => store.get(authClientSentinelKey(space)) };
}

export function closeRemoteServiceRegistration(input: Parameters<typeof closeServiceRegistrationProposal>[1] & { store: SecretStore; dir: string }) {
  return closeServiceRegistrationProposal(serviceClientTarget(input.store, input.dir, input.request.space), input);
}

/** The exchange's rate limit as a `rate-limited` credential failure, carrying its wait and bucket. */
function rateLimitedFailure(limited: ExchangeRateLimit): Error {
  return credentialFailure("rate-limited", limited.message, limited.remedy, { retryAfterSeconds: limited.retryAfterSeconds, limit: limited.limit });
}

/** Client side of a REMOTE user mesh: the registry entry `cotal meshes add --from` recorded is
 *  the whole trust position (IdP pins, public exchange URL, sentinel path) - registration pinned
 *  it, connect consumes it, nothing is discovered here. The flow mirrors the local arm exactly
 *  (login session -> fresh IdP JWT -> exchange -> bearer + sentinel), with two deliberate
 *  differences: the POST goes to the PUBLIC exchange face (capless - the idpToken IS the
 *  credential; the 0600 capability file exists only where the daemon runs), and the sentinel
 *  creds come from the 0600 file registration landed rather than the local secret store. */
async function remoteUserCredentials(request: UserCredentialsRequest): Promise<UserCredentialsResult> {
  const { dir, space, actor, view } = request;
  const remote = remoteUserAuthEntry(dir, space);
  if (!remote)
    throw new Error(
      `space "${space}" has no user-auth material on this machine - run \`cotal up --user-auth\` where the mesh runs, or register a remote user mesh with \`cotal meshes add ${space} --from <url>\` and sign in with \`cotal login --idp <idp-url>\``,
    );
  let sentinelCreds: string;
  try {
    sentinelCreds = readFileSync(remote.sentinelCredsPath, "utf8");
  } catch (e) {
    throw new Error(
      `space "${space}" is registered as a remote user mesh but its sentinel credential at ${remote.sentinelCredsPath} cannot be read (${e instanceof Error ? e.message : String(e)}) - re-register with \`cotal meshes add ${space} --from <url>\``,
    );
  }
  // The pin's transport rule is a STATIC check - run it before spending an IdP round trip on a
  // mint that is doomed either way (same ordering discipline as the local arm's liveness-first).
  const exchangeUrl = pinnedExchangeUrl(remote.endpoints.url, space);
  // The no-fallback login gate: throws the exact `cotal login --idp ...` line when not signed in.
  const session = requireIdpSession(idpSessionDir(), remote.idp.url);
  const { res, body } = await postRemoteExchange(request, exchangeUrl, remote.idp.url, session.token);
  if (!res.ok) {
    const refusal = (body ?? {}) as { error?: string };
    const reason = typeof refusal.error === "string" ? refusal.error : "";
    const limited = exchangeRateLimit(res.status, refusal, actor);
    if (limited) throw rateLimitedFailure(limited);
    // A refused exchange is an authenticated denial with the reason; surface it verbatim - the
    // service's copy is already operator-exact (god-view, history-purge, deployer, and
    // manager-service stay loopback-only, and that refusal names the face). But the PUBLIC face
    // (#2158) is not this repository's and may withhold the service's reason; when it supplies
    // none, say so rather than presenting the bare HTTP status as if it were the reason - this
    // client cannot tell a real service sentence from a status code dressed up as one.
    const actorLabel = `actor "${actor}"${view ? ` (view "${view}")` : ""}`;
    // This machine holds no ledger for the space, so the operator's grant command that follows a
    // not-granted reason is not a step this user can take. The spaces the account discovered are.
    if (res.status !== 429 && reason.startsWith(notGrantedReason(actor)))
      throw credentialFailure("refused", `signed in, but space "${space}" has not granted ${actorLabel} to this account, and only that space's operator can grant it`, discoveredSpacesRemedy(space, remote.idp.url));
    const refused = credentialFailure(
      "refused",
      reason
        ? `signed in, but the exchange for ${actorLabel} was refused: ${reason}`
        : `signed in, but the exchange for ${actorLabel} was refused, and the exchange face withheld the reason (HTTP ${res.status})`,
    );
    // Without the typed shape a 429 stays a refusal. A launch reads the status and the wait.
    throw res.status === 429 ? Object.assign(refused, { status: 429, retryAfterSeconds: retryAfterSeconds(res.headers.get("retry-after")) }) : refused;
  }
  const out = body as { token?: string; owner?: unknown; grant?: unknown };
  if (typeof out.token !== "string" || !out.token)
    throw new Error(`the exchange at ${exchangeUrl} returned no token - the mesh's auth service build may be stale`);
  return { bearer: out.token, sentinelCreds, ...exchangeAuthority(out, `the exchange at ${exchangeUrl}`) };
}

/** Read the stock issuer's authority response. An older issuer that returns no grant remains usable,
 *  but supplies no authority to infer from. Once either field is present the pair is closed and
 *  validated, so malformed server output is unavailable rather than partially trusted. */
function exchangeAuthority(out: { owner?: unknown; grant?: unknown }, source: string): Pick<UserCredentialsResult, "authority"> {
  if (out.grant === undefined) return {};
  if (typeof out.owner !== "string" || out.grant === null || typeof out.grant !== "object" || Array.isArray(out.grant))
    throw new Error(`${source} returned malformed authority - its build may be stale`);
  assertDerivedOwnerToken(out.owner);
  const grant = out.grant as Record<string, unknown>;
  const strings = (field: "scope" | "allowSubscribe" | "allowPublish"): string[] => {
    const value = grant[field];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
      throw new Error(`${source} returned malformed authority.${field} - its build may be stale`);
    return [...value];
  };
  if (grant.dmHistory !== "own") throw new Error(`${source} returned malformed authority.dmHistory - its build may be stale`);
  const current: UserAuthGrant = {
    scope: strings("scope"),
    allowSubscribe: strings("allowSubscribe"),
    allowPublish: strings("allowPublish"),
    dmHistory: "own",
  };
  return { authority: { owner: out.owner, grant: current } };
}

/** The auth service's chat-session routes are `/chat-session/<op>` (its `CHAT_SESSION_PATHS`). */
type ChatSessionOp = "open" | "bearer" | "retire";

/** Where one chat session's requests go and how this machine proves itself there, fixed at its
 *  open. `local`: the auth service recorded under this target's own state dir, whose URL and 0600
 *  capability are re-read from that dir per request (a restart moves them), under the IdP the open
 *  pinned. `remote`: the exchange origin the registry entry pinned at open, capless. The sentinel
 *  creds are read once, at open. */
export type ChatSessionRoute =
  | { kind: "local"; dir: string; idpUrl: string; sentinelCreds: string }
  | { kind: "remote"; base: string; idpUrl: string; sentinelCreds: string };

/** Each open session's route, by `(state dir, space, actor)`, in this process's memory only. The
 *  holder secret lives in the same process, so no other process can use the session anyway. */
const CHAT_SESSION_ROUTES = new Map<string, ChatSessionRoute>();
const chatRouteKey = (dir: string, space: string, actor: string): string => `${resolve(dir)}\0${space}\0${actor}`;

/** The route a later request of an open session must use. A session this process did not open
 *  has none, and the request refuses before anything is sent. */
function pinnedChatSessionRoute(dir: string, space: string, actor: string): ChatSessionRoute {
  const route = CHAT_SESSION_ROUTES.get(chatRouteKey(dir, space, actor));
  if (route === undefined)
    throw new EpEnvelopeError("failed-precondition", `chat session "${actor}" in space "${space}" was not opened by this process; its holder secret and route exist only there - open a new session`, undefined, "not-executed");
  return route;
}

/** Resolve a space's chat-session route once, at open: the local service when this machine hosts
 *  the space's user-auth material, else the registry entry's pinned exchange origin. */
async function resolveChatSessionRoute(store: SecretStore, dir: string, space: string): Promise<ChatSessionRoute> {
  const idp = loadPinnedIdp(dir);
  const callout = await loadCalloutAuth(store, space);
  if (idp && callout) return { kind: "local", dir, idpUrl: idp.url, sentinelCreds: callout.sentinelCreds };
  const remote = remoteUserAuthEntry(dir, space);
  if (!remote)
    throw new EpEnvelopeError("unimplemented", `space "${space}" has no user-auth material on this machine - run \`cotal up --user-auth\` where the mesh runs, or register a remote user mesh with \`cotal meshes add ${space} --from <url>\``, undefined, "not-executed");
  const u = new URL(pinnedExchangeUrl(remote.endpoints.url, space));
  u.pathname = u.pathname.slice(0, -"/exchange".length);
  let sentinelCreds: string;
  try {
    sentinelCreds = readFileSync(remote.sentinelCredsPath, "utf8");
  } catch (e) {
    throw new EpEnvelopeError("unavailable", `space "${space}" is registered as a remote user mesh but its sentinel credential at ${remote.sentinelCredsPath} cannot be read (${e instanceof Error ? e.message : String(e)}) - re-register with \`cotal meshes add ${space} --from <url>\``, undefined, "not-executed");
  }
  return { kind: "remote", base: u.toString().replace(/\/$/, ""), idpUrl: remote.idp.url, sentinelCreds };
}

/** The open's narrowing check: the route resolved here must be the position the caller resolved.
 *  A remote route needs the same exchange origin, a local route needs no `exchangeUrl`, and both need
 *  the same IdP, each compared after the normalization that pinned it. Refuses before any request. */
export function assertChatRouteExpected(route: ChatSessionRoute, space: string, expect: { idpUrl: string; exchangeUrl?: string }): void {
  const differs = (what: string): never => {
    throw new EpEnvelopeError("failed-precondition", `the user-auth position for space "${space}" is not the one this command resolved (${what}); nothing was sent - run the command again`, undefined, "not-executed");
  };
  let sameIdp: boolean;
  try {
    sameIdp = normalizeIdpUrl(route.idpUrl) === normalizeIdpUrl(expect.idpUrl);
  } catch {
    return differs("an IdP URL does not normalize");
  }
  if (!sameIdp) differs("its IdP changed");
  if (route.kind === "local") {
    if (expect.exchangeUrl !== undefined) differs("it resolved a remote mesh, and this machine hosts the space");
    return;
  }
  if (expect.exchangeUrl === undefined) differs("it resolved a local mesh, and the registry names a remote one");
  let expected: string;
  try {
    const u = new URL(pinnedExchangeUrl(expect.exchangeUrl as string, space));
    u.pathname = u.pathname.slice(0, -"/exchange".length);
    expected = u.toString().replace(/\/$/, "");
  } catch {
    return differs("its exchange URL does not normalize");
  }
  if (expected !== route.base) differs("its exchange origin changed");
}

/** The URL and authorization for one request on a route. A local route re-reads the service record
 *  from its own state dir and refuses when that dir's pinned IdP is no longer the one the open used. */
function chatSessionTarget(route: ChatSessionRoute, space: string, op: ChatSessionOp): { url: string; authorization?: string } {
  if (route.kind === "remote") return { url: `${route.base}/chat-session/${op}` };
  if (loadPinnedIdp(route.dir)?.url !== route.idpUrl)
    throw new EpEnvelopeError("failed-precondition", `the user-auth IdP recorded for space "${space}" changed after this chat session opened; open a new session`, undefined, "not-executed");
  const info = loadAuthServiceInfo(route.dir);
  if (info && probeLiveness(info.pid) === "unknown")
    throw new EpEnvelopeError("unavailable", `the user-auth service for space "${space}" records pid ${info.pid}, whose liveness cannot be determined; verify with \`ps -p ${info.pid}\` before restarting anything`, undefined, "not-executed");
  if (!info || !pidAlive(info.pid))
    throw new EpEnvelopeError("unavailable", `the user-auth service for space "${space}" is not running - restart it with \`cotal up\``, undefined, "not-executed");
  return { url: `${info.url}/chat-session/${op}`, authorization: `Bearer ${info.cap}` };
}

/** POST one chat-session request with this machine's fresh IdP proof for the route's IdP. Redirects
 *  are refused and their outcome is unknown, because whatever answered may have acted first. A
 *  refusal keeps the service's own code and its `executed`, `not-executed` or `unknown` outcome; an
 *  answer that states no outcome, a transport failure or an unreadable body is unknown. The holder
 *  proof rides only the request body, never an error string. */
async function postChatSession(route: ChatSessionRoute, space: string, op: ChatSessionOp, fields: Record<string, unknown>): Promise<object> {
  const target = chatSessionTarget(route, space, op);
  const session = requireIdpSession(idpSessionDir(), route.idpUrl);
  const idpToken = await fetchIdpJwt(route.idpUrl, session.token);
  let res: Response;
  try {
    res = await fetch(target.url, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json", ...(target.authorization ? { authorization: target.authorization } : {}) },
      body: JSON.stringify({ idpToken, ...fields }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new EpEnvelopeError("unavailable", `the chat-session ${op} for space "${space}" did not answer at ${target.url} (${e instanceof Error ? e.message : String(e)}); its outcome is unknown`, undefined, "unknown");
  }
  if (res.status >= 300 && res.status < 400)
    throw new EpEnvelopeError("unavailable", `the chat-session ${op} endpoint answered ${res.status} with a redirect; redirects are refused and the request's outcome is unknown`, undefined, "unknown");
  const body = (await res.json().catch(() => undefined)) as unknown;
  if (!res.ok) {
    const b = (body ?? {}) as { error?: unknown; code?: unknown; outcome?: unknown };
    const code: EpErrorCode = typeof b.code === "string" && (EP_ERROR_CODES as readonly string[]).includes(b.code) ? (b.code as EpErrorCode) : "unavailable";
    const outcome: EpEffectOutcome = b.outcome === "executed" || b.outcome === "not-executed" ? b.outcome : "unknown";
    const why = typeof b.error === "string" && b.error !== "" ? b.error : `HTTP ${res.status}`;
    throw new EpEnvelopeError(code, `signed in, but the chat-session ${op} for space "${space}" was refused: ${why}`, undefined, outcome);
  }
  if (body === undefined || body === null || typeof body !== "object")
    throw new EpEnvelopeError("unavailable", `the chat-session ${op} for space "${space}" answered HTTP ${res.status} with a body that could not be read; its outcome is unknown`, undefined, "unknown");
  return body;
}
