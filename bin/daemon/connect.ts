/**
 * The daemon's connection readiness for one space (A2b.1). It answers whether this machine's daemon
 * could register with the space as its own service, and if not, exactly why. It never registers,
 * persists no bearer and starts nothing.
 *
 * Every input is stock: the mesh registry entry (`findMesh`), the machine's stock IdP session
 * (`loadIdpSession` and `fetchIdpJwt`), and the registered auth provider's `serviceEndpointInfo`,
 * which reads the space's stock service authority route (GET only, no redirects, closed parser).
 * A 404 there means the
 * space does not host service endpoints (stock `serviceEndpoints` is off by default); the daemon
 * reports that, and never falls back to a Manager view, `manager.vitals` or static credentials.
 *
 * The daemon's identity is its own, separate from the stock Manager identity: one record per
 * (machine home, space) under `<COTAL_HOME>/daemon/<space segment>/service-identity.json`, created
 * once through stock `claimIdentityRecord` (exclusive create, one winner). It pins the space's
 * DATA account on first sight; a later different account is a mismatch, never a silent repin. It
 * holds no credential, owner, hostname or hardware id.
 */
import { join } from "node:path";
import { base64url, decodeJwt, decodeProtectedHeader } from "jose";
import { mintLifecycleUid, resolveAuthProvider } from "@cotal-ai/core";
import { claimIdentityRecord, codeSpan, findMesh, findPreparedSpace, hasUserAuthState, homeCotalDir, isDiskFull, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { fetchIdpJwt, IdpRateLimitedError, IdpSessionRejectedError, IdpTokenServerError, IdpUnreachableError, loadIdpSession } from "@cotal-ai/auth";
import type { ConnectCheckResult, HostingCheckResult } from "./protocol.js";
import { daemonCommandCopy, NON_USER_AUTH_MESSAGE, NON_USER_AUTH_REMEDY } from "./guidance.js";
import { diskFullRefusal } from "./disk-state.js";
import { DAEMON_ENDPOINT, daemonIdentityFile, hasDaemonServiceRegistrationRecords, parseDaemonServiceIdentity, registeredAccount, serviceIdentityRepairState, SERVICE_IDENTITY_KIND, type DaemonServiceIdentity } from "./service-records.js";
import type { ObserveWrite } from "./write-observation.js";

/** Shared diagnosis when the live authority no longer matches the daemon's pinned account. */
export const ACCOUNT_MISMATCH_MESSAGE = "the space now answers with a different account than this daemon pinned; nothing was changed. Confirm the space was not replaced before removing the daemon's identity for it by hand";

/** Fixed clock diagnosis for a provider proof already expired on this machine. */
const IDP_CREDENTIAL_EXPIRED_MESSAGE = "the sign-in provider returned a credential that is expired according to this machine's clock; check this machine's and the authority's clocks, then connect again; nothing is connected";

class MissingRegisteredServiceIdentity extends Error {}

/** Read an existing daemon identity without ever minting a replacement. */
export function readDaemonServiceIdentity(space: string, home: string): DaemonServiceIdentity {
  return claimIdentityRecord(daemonIdentityFile(space, home), "daemon service identity", parseDaemonServiceIdentity(space), () => {
    throw new Error("the daemon service identity is missing");
  });
}

/** The fixed sentence per failure. Nothing from the remote side is quoted. */
const SENTENCE = {
  "not-registered": "this space is not registered on this machine; add it with `cotal meshes add`",
  "not-signed-in": "this machine is not signed in to the space's provider",
  "unsupported-by-space": "the space's auth service does not host service endpoints, so the daemon cannot register with it",
  unreachable: "the space's auth service could not be reached",
  refused: "the space's auth service gave an answer the daemon cannot use",
} as const;

type ObserveRefusal = (cause: "sign-in-required" | "permission-denied") => void;

/** The account the space answers with, once its sign-in provider has accepted this machine's session, or what stands in the way.
 *  It writes nothing. */
async function answeringAccount(space: string, home: string, signal?: AbortSignal, observeRefusal?: ObserveRefusal): Promise<{ accountPublicKey: string } | Exclude<ConnectCheckResult, { outcome: "ready-to-register" }>> {
  signal?.throwIfAborted();
  const entry = findMesh(space);
  if (!entry) {
    // Stopping a local stack replaces its mesh registration with a preparation record.
    const prepared = findPreparedSpace(space);
    if (!prepared || hasUserAuthState(prepared.root, space, { readOnly: true }))
      return { outcome: "not-registered", space, message: SENTENCE["not-registered"] };
  }
  const ua = entry?.mode === "user" ? entry.userAuth : undefined;
  if (!entry || !ua) return { outcome: "not-user-auth", space, message: NON_USER_AUTH_MESSAGE, remedy: NON_USER_AUTH_REMEDY };
  let session;
  try { session = loadIdpSession(home, ua.idp.url); } catch { session = undefined; }
  if (!session) return { outcome: "not-signed-in", space, message: SENTENCE["not-signed-in"],
    remedy: `run ${codeSpan(daemonCommandCopy("login", home, [["--idp", ua.idp.url]]))}` };
  // The cached handle's presence and advisory expiry do not prove the IdP still accepts it.
  // Reuse the stock bounded JWT cache, so readiness and registration agree on revocation.
  try {
    const jwt = await fetchIdpJwt(ua.idp.url, session.token, signal);
    const header = decodeProtectedHeader(jwt), claims = decodeJwt(jwt);
    const signature = jwt.split(".")[2] ?? "";
    const now = Date.now() / 1000;
    // This is a usability check only. The space still verifies the signature and pinned claims.
    if (typeof header.alg !== "string" || !header.alg || header.alg === "none" || !/^[A-Za-z0-9_-]+$/.test(signature) || base64url.decode(signature).length === 0
      || typeof claims.sub !== "string" || !claims.sub
      || typeof claims.exp !== "number" || !Number.isFinite(claims.exp)
      || (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf > now)))
      return { outcome: "refused", space, message: "the space's sign-in provider gave an answer the daemon cannot use" };
    if (claims.exp <= now) return { outcome: "credential-expired", space, message: IDP_CREDENTIAL_EXPIRED_MESSAGE };
  }
  catch (e) {
    if (e instanceof IdpSessionRejectedError) return { outcome: "not-signed-in", space, message: SENTENCE["not-signed-in"],
      remedy: `run ${codeSpan(daemonCommandCopy("login", home, [["--idp", ua.idp.url]]))}` };
    // A busy or failing provider keeps the sign-in, as the account poll does.
    if (e instanceof IdpUnreachableError || e instanceof IdpRateLimitedError || e instanceof IdpTokenServerError)
      return { outcome: "unreachable", space, message: "the space's sign-in provider could not be reached" };
    if ((e as { httpStatus?: number } | null)?.httpStatus === 403) observeRefusal?.("sign-in-required");
    return { outcome: "refused", space, message: "the space's sign-in provider gave an answer the daemon cannot use" };
  }

  try {
    const provider = resolveAuthProvider();
    if (!provider.serviceEndpointInfo) return { outcome: "unsupported-by-space", space, message: SENTENCE["unsupported-by-space"] };
    const info = await provider.serviceEndpointInfo({ store: workspaceSecretStore(entry.root), dir: userAuthStateDir(entry.root, space, { readOnly: true }), space, signal });
    return { accountPublicKey: info.accountPublicKey };
  } catch (e) {
    const status = (e as { httpStatus?: number }).httpStatus;
    if (status === 404) return { outcome: "unsupported-by-space", space, message: SENTENCE["unsupported-by-space"] };
    if (status === 401 || status === 403) observeRefusal?.(status === 401 ? "sign-in-required" : "permission-denied");
    if (status === undefined && (e as { outcome?: string }).outcome === "not-executed" && /did not return a response/.test((e as Error).message))
      return { outcome: "unreachable", space, message: SENTENCE.unreachable };
    return { outcome: "refused", space, message: SENTENCE.refused };
  }
}

/** Whether this machine may run an agent host in `space`. An agent host needs no identity from here, so none is made. One that an
 *  earlier registration left still names the account that the space must answer with. One that is lost or damaged names none, and
 *  that holds up no agent. One that can't be read may name any, so Cotal can't tell whether this is still the same space. */
export async function hostingCheck(space: string, home: string = homeCotalDir(), signal?: AbortSignal, observeRefusal?: ObserveRefusal): Promise<HostingCheckResult> {
  const answer = await answeringAccount(space, home, signal, observeRefusal);
  if ("outcome" in answer) return answer;
  const { accountPublicKey } = answer;
  let pinned: string | undefined;
  try { pinned = registeredAccount(space, home); }
  catch {
    return { outcome: "local-state-error", space, reason: "saved-service-request",
      message: "Cotal couldn't read this computer's earlier registration in this space, so it can't tell whether this is still the same space.",
      remedy: `check that this account can read ${codeSpan(daemonIdentityFile(space, home))}` };
  }
  if (pinned !== undefined && pinned !== accountPublicKey) return mismatch(space, pinned, accountPublicKey);
  return { outcome: "ready-to-host", space, accountPublicKey, message: "this machine can run agents for the space" };
}

const mismatch = (space: string, pinnedAccountPublicKey: string, observedAccountPublicKey: string) =>
  ({ outcome: "account-mismatch" as const, space, pinnedAccountPublicKey, observedAccountPublicKey, message: ACCOUNT_MISMATCH_MESSAGE });

/** Check whether this daemon could register with `space`. `home` is the machine home where the stock session and the daemon's
 *  own state live. */
export async function connectCheck(space: string, home: string = homeCotalDir(), signal?: AbortSignal, observeRefusal?: ObserveRefusal, observe?: ObserveWrite): Promise<ConnectCheckResult> {
  const answer = await answeringAccount(space, home, signal, observeRefusal);
  if ("outcome" in answer) return answer;
  const { accountPublicKey } = answer;
  signal?.throwIfAborted();
  let identity: DaemonServiceIdentity;
  try {
    identity = claimIdentityRecord(daemonIdentityFile(space, home), "daemon service identity", parseDaemonServiceIdentity(space), () => {
      if (hasDaemonServiceRegistrationRecords(space, home)) throw new MissingRegisteredServiceIdentity();
      return { v: 1, kind: SERVICE_IDENTITY_KIND, space, endpoint: DAEMON_ENDPOINT, instanceId: mintLifecycleUid(), accountPublicKey };
    });
  } catch (error) {
    if (error instanceof MissingRegisteredServiceIdentity) return { outcome: "local-state-error", space,
      message: "This computer's registration in this space was lost. Cotal can register it again.",
      remedy: `run ${codeSpan(daemonCommandCopy("repair", home))}` };
    observe?.(error, join(daemonIdentityFile(space, home), ".."));
    if (isDiskFull(error)) return { outcome: "local-state-error", space, message: diskFullRefusal("connect-check").message };
    try {
      if (serviceIdentityRepairState(space, home)?.kind === "damaged") return { outcome: "local-state-error", space, reason: "saved-service-identity",
        message: "This computer's saved registration for this space can't be used. Cotal can register it again." };
    } catch { /* The daemon could not establish that the saved identity can be repaired. */ }
    return { outcome: "local-state-error", space, reason: "saved-service-request",
      message: "Cotal couldn't read this computer's earlier registration request for this space, so it can't safely make a new one." };
  }
  if (identity.accountPublicKey !== accountPublicKey) return mismatch(space, identity.accountPublicKey, accountPublicKey);
  return { outcome: "ready-to-register", space, endpoint: DAEMON_ENDPOINT, instanceId: identity.instanceId, accountPublicKey,
    message: "this daemon can ask the space to register it; the space owner must still approve it, and nothing has been registered" };
}
