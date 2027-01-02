/**
 * The auth service's SELF-MINTED data-account connections (R1). The service already holds the
 * data account's signing seed (minting scoped users IS its function), so its own infrastructure
 * access is signed from that seed directly — a ledgered `cred.`/`epcred.` row would create no
 * enforcement point (connect never re-reads the reader's own row) and would be enumerated by the
 * lifecycle barriers as if it were an agent's. The revoke story is the D5 class: stop the service
 * or rotate the data-account signing seed. A genuinely LEDGERED infra-credential family is the
 * deferred infra-mint work; migrate onto it there, do not invent it here.
 *
 * Two connections, least-privilege by construction:
 *  - the CONNECT READER (`cotal:auth-reader:<space>`): read-only over both authority stores
 *    ({@link authConnectReaderGrants}), supervised — shape-proved on EVERY (re)bind, unproved
 *    while disconnected, so a reader that cannot currently prove its stores DENIES every connect.
 *  - the MINT WRITER (`cotal:auth-mint:<space>`): the exchange-time issuance executor
 *    ({@link authorityWriterGrants}) — store ensure + the activation saga + the root-credential
 *    mint protocol. Its unfenced reads only feed revision-pinned CASes (a stale read LOSES) or a
 *    bearer stamp the leader-served connect arm re-checks, so bind-time proof suffices.
 *
 * RENEWAL IS A FAIL-CLOSED BOUNDARY: each connection authenticates with a SHORT-exp user JWT over
 * a stable nkey, re-minted in-process at a random point between 50% and 80% of its lifetime, spaced
 * from the process's other renewals in the space; a reconnecting connection then moves onto the
 * fresh mint once no request is in flight, so the broker never expires it. The supervised reader
 * is replaced instead (see {@link openSupervisedConnectReader}). A renewal-mint failure fires
 * {@link AuthorityClientOpts.onRenewalFailure} IMMEDIATELY — the supervised reader downs itself
 * on it (unproved + connection closed), so connects DENY from the moment the renewal fails, not
 * only when the old credential eventually expires. A downed reader never comes back without a
 * service restart; there is no file-only fallback.
 */
import { AuthorizationError, ProtocolError, UserAuthenticationExpiredError, type NatsConnection } from "@nats-io/transport-node";
import { encodeUser, type ClaimsData, type User } from "@nats-io/jwt";
import { encode, fromPublic } from "@nats-io/nkeys";
import { decodeNatsJwt, MAX_MINTED_JWT_BYTES, ReconnectBusyError, requestSafeReconnect } from "@cotal-ai/core";
import { SESSION_TRANSFER_SIDES, armRenewal, jitteredBackoffMs, nativeNkeySigner, epRequestObservationFilter, EpEnvelopeError, admissionBucket, dialerFor, sessionsBucket, assertInboxConnId, endpointToken, epAuthBucket, epcStreamName, epfStreamName, newIdentity, recordsBucket, retirementFrontierStreams, spacePrefix, assertPoolToken, principalTags, principalKey, remoteManagerRegistrationProof, assertLifecycleToken, epcredFamilyPrefix, epgateKey, eprepairKey, GOVERN_HEAD, RECORD_KINDS, recordAtomicKey, recordSpecKey, recordStatusKey, BASELINE_LIFECYCLE_ENDPOINT, epCallerGrantRows, instanceOnlyManagerCapabilities, type EpCaller, type PlaneConnTuple } from "@cotal-ai/core";
import { chatAuthorityWriteSubjects } from "./chat-session-store.js";
import { authConnectReaderGrants, openConnectReader, type ConnectReader } from "./connect-reader.js";
import { environmentManagerAdmissionIndexBucket } from "./environment-manager-admission-index.js";
import type { ServiceWriteScope } from "./service-write.js";
import type { ServiceKeys } from "./store.js";

/** Self-minted infra-credential TTL (fact-3 pin: SHORT expiry + in-process renewal, a bounded
 *  in-memory credential that closes with the service — never an unbounded persisted one). */
export const AUTHORITY_CLIENT_TTL_SEC = 15 * 60;

/** Signing the connection's own JWT failed: no connection was attempted. */
class AuthorityMintFailure extends Error {}

/** The least wait before a renewal, so a failed mint retried late in a JWT's life is paced. */
const AUTHORITY_RENEWAL_FLOOR_MS = 5_000;

/** The longest window one service host effect credential covers: one service host invocation. */
export const SERVICE_HOST_INVOCATION_MS = 60_000;
/** The fixed CONNZ name of every service host effect connection in `space`. */
export const serviceHostEffectLabel = (space: string) => `cotal:service-host-effect:${space}`;

/**
 * The MINT WRITER's scoped credential grant (SPEC 13.9): the exchange-time issuance executor.
 * Exactly the store-ensure + activation-saga + root-mint surface:
 *
 *  - `$JS.API.STREAM.CREATE` on both authority KV streams and `STREAM.UPDATE` on records (the
 *    boot-time `ensureAuthorityStores`), `STREAM.INFO` on both (ensure verify + §13.12 bind
 *    proof), `STREAM.MSG.GET` on both (auth-store KV reads are leader-only by shape; fenced
 *    record reads), and records `DIRECT.GET` (the records bucket is Direct-capable and its KV
 *    reads here only feed revision-pinned CASes, which a stale read LOSES — fail-closed).
 *  - `$KV` writes on EXACTLY the issuance keys: auth `gate.` / `cred.` / `bysrc.` (the gate CAS
 *    fence and the mint's rows), auth `natkey.` (the callout's create-only native-key issuance
 *    evidence), auth `consent.*` (create-only consent issuance evidence), auth `agentid.` / `agentchain.` and the
 *    five `agentlink…` families (a managed agent's permanent ID, drawn at its sign-in), auth `conn.` (the connection
 *    record the full service's user-mode callout writes, callout-authority.ts recordIssuance) and records `lifecycle.` / `uid.` (the alias head and the space-global uid
 *    reservation). No `srcgate.`/`stage.`/`session.` writes: root issuance
 *    presents no handles and runs no takeover; barriers are NOT this credential's job.
 *
 * Named residuals (D32 class, not pretend-confined): `STREAM.MSG.GET` is body-selected, so this
 * is a stream-wide METADATA read of both stores; the `$KV` prefixes span every uid/alias (broker
 * ACLs cannot scope "only the row you are minting"), so a compromised writer can forge issuance
 * rows — it is the ISSUANCE AUTHORITY, that authority is exactly what it holds; and every raw
 * MSG.GET/DIRECT.GET profile carries the caller-selected-reply injection class.
 */
function baseAuthorityWriterGrants(space: string, connId: string): { publish: string[]; subscribe: string[] } {
  const auth = `KV_${epAuthBucket(space)}`;
  const records = `KV_${recordsBucket(space)}`;
  // Same connId hygiene as authConnectReaderGrants: the only untrusted subject-forming input goes
  // through the shared inbox grammar so it can never widen the scoped inbox.
  const inbox = assertInboxConnId(connId);
  return {
    publish: [
      "$JS.API.INFO",
      `$JS.API.STREAM.CREATE.${auth}`,
      `$JS.API.STREAM.CREATE.${records}`,
      `$JS.API.STREAM.UPDATE.${records}`,
      `$JS.API.STREAM.INFO.${auth}`,
      `$JS.API.STREAM.INFO.${records}`,
      `$JS.API.STREAM.MSG.GET.${auth}`,
      `$JS.API.STREAM.MSG.GET.${records}`,
      `$JS.API.DIRECT.GET.${records}`,
      `$JS.API.DIRECT.GET.${records}.>`,
      `$KV.${epAuthBucket(space)}.gate.>`,
      `$KV.${epAuthBucket(space)}.cred.>`,
      `$KV.${epAuthBucket(space)}.bysrc.>`,
      `$KV.${epAuthBucket(space)}.natkey.>`,
      `$KV.${recordsBucket(space)}.lifecycle.>`,
      `$KV.${recordsBucket(space)}.uid.>`,
    ],
    subscribe: [`_INBOX_${inbox}.>`],
  };
}

/** Only the auth mint writer records consents. Derived host writers use the shared base without it. */
export function authorityWriterGrants(space: string, connId: string, checkedEndpointIngress = false): { publish: string[]; subscribe: string[] } {
  const base = baseAuthorityWriterGrants(space, connId);
  // Chat admission and the chat sweep run on this writer: the holder index, the owner quota and
  // the sweep cursor, each an exact-arity family (SPEC 13.9). Derived host writers do not get them.
  //
  // The §13.6 SESSION EXPIRY SWEEP also runs here, and only here: it revokes a per-session
  // credential by name, which needs the `cred.>` and `epcred.>` writes of the base, and a callout
  // replica holds neither, so a replica reads these rows and never sweeps them. The sweep adds the
  // sessions store's leader-served reads and ONE write family, `session.>`, which is every key of
  // that store: the rows it transitions and marks. It creates no consumer on that stream in any
  // form, and holds no delete.
  return { publish: [...base.publish, `$KV.${epAuthBucket(space)}.sessionconn.*`, `$KV.${epAuthBucket(space)}.consent.*`, `$KV.${epAuthBucket(space)}.conn.>`,
    ...(checkedEndpointIngress ? [`$KV.${epAuthBucket(space)}.checked-ingress.>`] : []),
    `$JS.API.STREAM.INFO.KV_${sessionsBucket(space)}`,
    `$JS.API.STREAM.MSG.GET.KV_${sessionsBucket(space)}`,
    `$KV.${sessionsBucket(space)}.session.>`,
    ...agentLinkWriteSubjects(space),
    ...chatAuthorityWriteSubjects(space)], subscribe: base.subscribe };
}

/** The link of a permanent agent ID, written at a managed agent's sign-in (SPEC 13.1). The switch `agentlink.enable` is not
 *  among them: this writer only reads it. */
function agentLinkWriteSubjects(space: string): string[] {
  return ["agentid.*", "agentchain.*", "agentlinkproof.*", "agentlinkreserve.*", "agentlinkjournal.*.*", "agentlinkbinding.*", "agentlinkwinner.*"]
    .map(key => `$KV.${epAuthBucket(space)}.${key}`);
}

/** Host-private environment reservation writer. It adds manager gates and multi-segment operation
 * staging, never session release pins or a guest credential. */
export function environmentManagerAdmissionWriterGrants(space: string, connId: string): { publish: string[]; subscribe: string[] } {
  const base = baseAuthorityWriterGrants(space, connId);
  return {
    publish: [...base.publish,
      `$KV.${epAuthBucket(space)}.epgate.manager.>`,
      `$KV.${epAuthBucket(space)}.stage.*.environment-manager`,
      `$KV.${epAuthBucket(space)}.stage.*.environment-manager-gate`,
      `$KV.${epAuthBucket(space)}.stage.*.environment-bootstrap-mint`,
    ],
    subscribe: base.subscribe,
  };
}

/** Dedicated private-index custody and creation. No auth-store, lifecycle or workload authority. */
export function environmentManagerAdmissionIndexGrants(space: string, connId: string): { publish: string[]; subscribe: string[] } {
  const bucket = environmentManagerAdmissionIndexBucket(space);
  return { publish: ["$JS.API.INFO", `$JS.API.STREAM.CREATE.KV_${bucket}`, `$JS.API.STREAM.INFO.KV_${bucket}`,
    `$JS.API.STREAM.MSG.GET.KV_${bucket}`, `$KV.${bucket}.manager.*`],
  subscribe: [`_INBOX_${assertInboxConnId(connId)}.>`] };
}

/** The host-side REMOTE MANAGER ISSUER adds only the endpoint-instance gate/credential family
 * needed by the typed manager-service protocol. It carries no generic profile/mint endpoint; the
 * HTTP handler chooses fixed profiles and caller-generated nkeys. */
export function remoteManagerIssuerGrants(space: string, connId: string): { publish: string[]; subscribe: string[] } {
  const base = baseAuthorityWriterGrants(space, connId);
  const admission = `KV_${admissionBucket(space)}`;
  return {
    publish: [
      ...base.publish,
      // The typed activation phase mints the manager instance's endpoint-serve credential through
      // serveIssuanceGateKv. That fence stages one `epcred.manager.<instance>.<credential>` row and
      // revision-touches the matching `epgate.manager.<instance>` row. The host issuer serves many
      // manager instances, so the instance tail is necessarily open, but the endpoint label stays
      // fixed to `manager`: no participant credential receives these rows, and no other endpoint's
      // issuance family is reachable through this server-side connection.
      `$KV.${epAuthBucket(space)}.epgate.manager.>`,
      `$KV.${epAuthBucket(space)}.epcred.manager.>`,
      // The key of every credential signed for a Manager instance, and since when they are recorded.
      `$KV.${epAuthBucket(space)}.epkey.manager.*.*`,
      `$KV.${epAuthBucket(space)}.epkey.since`,
      `$KV.${epAuthBucket(space)}.agentlinkchildprepared.*`,
      `$KV.${epAuthBucket(space)}.agentlinkchildadmitted.*`,
      `$KV.${epAuthBucket(space)}.agentlinkchildreleased.*`,
      `$KV.${epAuthBucket(space)}.agentlinkchildconsumed.*`,
      `$KV.${epAuthBucket(space)}.liveclaim.*.*`,
      `$KV.${epAuthBucket(space)}.liverecv.*.*`,
      // Standing renewal re-derives the serve surface from the registered spec's content-addressed
      // cluster artifacts: read-only Direct Get on the space's contract store, nothing else.
      `$JS.API.DIRECT.GET.${epcStreamName(space)}.${spacePrefix(space)}.epc.>`,
      `$JS.API.DIRECT.GET.${epcStreamName(space)}`,
      // Run attempt authorization reads the run's admission record from the admission KV store:
      `$JS.API.STREAM.INFO.${admission}`,
      `$JS.API.STREAM.MSG.GET.${admission}`,
      `$JS.API.DIRECT.GET.${admission}`,
      `$JS.API.DIRECT.GET.${admission}.>`,
      // #2312: user-mode session redemption leader-reads the ONE `session.<id>` row the manager's
      // redemption wrote (body-selected MSG.GET, never DIRECT.GET; no write) plus the bind INFO.
      `$JS.API.STREAM.INFO.KV_${sessionsBucket(space)}`,
      `$JS.API.STREAM.MSG.GET.KV_${sessionsBucket(space)}`,
    ],
    subscribe: [...base.subscribe, ...servedRunRequestSubjects(space), servedRunCancelRequestSubject(space), ...servedSpawnRequestSubjects(space)],
  };
}

/** The CALLOUT REPLICA's store credential: what a callout-only replica reads to answer
 * a connect, and the evidence each answer writes. Leader reads of the auth, records and sessions
 * stores (`STREAM.INFO`, `STREAM.MSG.GET`), records `DIRECT.GET`, and `$KV` writes for native-key
 * issuance, exact session connection receipts (create and revision-pinned purge) and the `conn.`
 * connection record, which the lane's user-mode callout writes through this connection
 * (callout-lane.ts, via callout-authority.ts recordIssuance). It holds no
 * `STREAM.CREATE` or `UPDATE` and no gate, credential, source, lifecycle or uid write. A replica
 * runs no barrier. Its targeted sweep calls delivery on a separate, short-lived `supervisor` credential. */
export function calloutReplicaGrants(space: string, connId: string): { publish: string[]; subscribe: string[] } {
  const auth = `KV_${epAuthBucket(space)}`;
  const records = `KV_${recordsBucket(space)}`;
  const sessions = `KV_${sessionsBucket(space)}`;
  return {
    publish: [
      "$JS.API.INFO",
      `$JS.API.STREAM.INFO.${auth}`,
      `$JS.API.STREAM.INFO.${records}`,
      `$JS.API.STREAM.INFO.${sessions}`,
      `$JS.API.STREAM.MSG.GET.${auth}`,
      `$JS.API.STREAM.MSG.GET.${records}`,
      `$JS.API.STREAM.MSG.GET.${sessions}`,
      `$JS.API.DIRECT.GET.${records}`,
      `$JS.API.DIRECT.GET.${records}.>`,
      `$KV.${epAuthBucket(space)}.natkey.>`,
      `$KV.${epAuthBucket(space)}.sessionconn.*`,
      `$KV.${epAuthBucket(space)}.conn.>`,
    ],
    subscribe: [`_INBOX_${assertInboxConnId(connId)}.>`],
  };
}

/** The PLATFORM READINESS reader (SPEC 13.9): `describe` and `status` of one manager instance on
 * its `inst` rail only, the contract-store read `resolveService` verifies the describe answer with,
 * and its own reply rail and inbox. No other command, instance, class route or store. */
export function platformReadinessGrants(space: string, connId: string, caller: EpCaller, instanceId: string): { publish: string[]; subscribe: string[] } {
  const rows = epCallerGrantRows(space, instanceOnlyManagerCapabilities(
    ["describe", "status"].map((command) => ({ endpoint: BASELINE_LIFECYCLE_ENDPOINT, command })),
    instanceId,
  ), caller);
  return {
    publish: [`$JS.API.DIRECT.GET.${epcStreamName(space)}.${spacePrefix(space)}.epc.>`, ...rows.pub],
    subscribe: [`_INBOX_${assertInboxConnId(connId)}.>`, ...rows.sub],
  };
}

/** The manager request subjects whose served form a participant manager forwards for a run
 *  admission, a resume or an answer (SPEC 14.8), on both routes a caller addresses a manager by.
 *  The issuing host reads them and never replies: the broker let only the caller's ceiling publish
 *  each one, so observing it is the host's own evidence that the caller asked. */
export function servedRunRequestSubjects(space: string): string[] {
  const filters = (command: string, issued: boolean) => (["inst", "one"] as const)
    .map((route) => epRequestObservationFilter(space, { route, endpoint: "manager", command, issued }));
  return [
    ...["run-start", "run-resume", "run-answer", "run-start-keyed", "run-submission-status"].flatMap((command) => filters(command, true)),
    // A managed seat answers on the legacy rail, the relay path; nothing else served there is forwarded.
    ...filters("run-answer", false),
  ];
}

/** The manager request subjects a participant manager forwards with a hosted enrollment (SPEC 13.6), on both
 *  rails and both routes: `spawn`, and the two commands of a saved session's transfer (SPEC 13.22). The issuing host reads them and never replies:
 *  observing one is its own evidence of which caller asked for the helper. */
export function servedSpawnRequestSubjects(space: string): string[] {
  return ["spawn", ...Object.values(SESSION_TRANSFER_SIDES).map((side) => side.command)].flatMap((command) =>
    [true, false].flatMap((issued) => (["inst", "one"] as const)
      .map((route) => epRequestObservationFilter(space, { route, endpoint: "manager", command, issued }))));
}

/** Cancellation observes only the issued untargeted exact-instance rail. */
export function servedRunCancelRequestSubject(space: string): string {
  return epRequestObservationFilter(space, { route: "inst", endpoint: "manager", command: "run-cancel", issued: true });
}

export { remoteManagerRegistrationProof };

/**
 * The registration executor grant for one instance of an endpoint the AUTH PLANE self-authorizes
 * (#399 M2): its own `(auth, instanceId)` at boot (`registerServiceInstance` +
 * `authorizeServeGrant` + `writeServiceStatus` + the §13.7 contract-artifact publish), and a
 * platform host's configured endpoint (SPEC 13.16, the registration and publish only). Mirrored
 * from the manager's `endpointServeExecutorPermissions` (`packages/core/src/provision.ts:2426`)
 * but built directly (the auth plane self-authorizes its own name with the space signing seed,
 * exactly as the manager self-authorizes `manager`, so this rides the same self-minted
 * `openAuthorityClient` door as the writer/barrier connections rather than a `mintCreds` profile).
 * Key-pinned to exactly this instance's gate/cred/repair rows and its two `svc.<endpoint>.<instanceId>`
 * record keys plus the endpoint's `govern.<endpoint>` head; the contract-artifact publish is the same
 * single-token `epc.*` form {@link contractPublisherGrants} uses (never the wide `epc.>`).
 */
export function registrationExecutorGrants(space: string, connId: string, endpoint: string, instanceId: string): { publish: string[]; subscribe: string[] } {
  const auth = `KV_${epAuthBucket(space)}`;
  const records = `KV_${recordsBucket(space)}`;
  const gateKey = epgateKey(endpoint, instanceId);
  const credPrefix = epcredFamilyPrefix(endpoint, instanceId);
  const repairKey = eprepairKey(endpoint, instanceId);
  const recordKeys = [
    recordSpecKey(RECORD_KINDS.svc, [endpoint, assertLifecycleToken(instanceId, "instanceId")]),
    recordStatusKey(RECORD_KINDS.svc, [endpoint, assertLifecycleToken(instanceId, "instanceId")]),
    recordAtomicKey(GOVERN_HEAD, [endpoint]),
  ];
  const inbox = assertInboxConnId(connId);
  return {
    publish: [
      "$JS.API.INFO",
      `$JS.API.STREAM.MSG.GET.${auth}`,
      `$JS.API.STREAM.MSG.GET.${records}`,
      // Registration Phase 2 enumerates the epcred family (`kv.keys('epcred.<endpoint>.<instanceId>.>')`)
      // to revoke + verify-evict a superseded serve family before publishing a new spec (SPEC 13.1).
      // `kv.keys()` opens an ephemeral ordered consumer, so the executor needs CONSUMER lifecycle on
      // the auth stream, scoped the same as the manager's own mirror (`endpointServeExecutorPermissions`,
      // provision.ts:2477-2479): the whole bucket, since a subject-wildcard consumer cannot be key-pinned
      // tighter by a broker ACL.
      `$JS.API.CONSUMER.CREATE.${auth}.>`,
      `$JS.API.CONSUMER.INFO.${auth}.>`,
      `$JS.API.CONSUMER.DELETE.${auth}.>`,
      `$JS.API.DIRECT.GET.${recordsBucket(space)}`,
      `$JS.API.DIRECT.GET.${recordsBucket(space)}.>`,
      `$KV.${epAuthBucket(space)}.${gateKey}`,
      `$KV.${epAuthBucket(space)}.${repairKey}`,
      `$KV.${epAuthBucket(space)}.${credPrefix}.>`,
      ...recordKeys.map((k) => `$KV.${recordsBucket(space)}.${k}`),
      `${spacePrefix(space)}.epc.*`,
      `$JS.API.DIRECT.GET.${epcStreamName(space)}.${spacePrefix(space)}.epc.>`,
    ],
    subscribe: [`_INBOX_${inbox}.>`],
  };
}

/**
 * The BARRIER EXECUTOR's scoped credential grant (SPEC 13.9): the lifecycle-barrier surface —
 * exactly what the takeover barrier (and its retirement sibling) reaches through the sealed
 * registry, on its OWN connection so the latency-sensitive mint writer never carries barrier
 * authority (its own doc pins "barriers are NOT this credential's job"):
 *
 *  - `STREAM.INFO` on both stores (the registry's §13.12 bind proof), `STREAM.MSG.GET` on both
 *    (leader-served gate/cred/intent and head reads), and records `DIRECT.GET` (reads that only
 *    feed revision-pinned CASes — the mint writer's own discipline).
 *  - NO auth-stream `CONSUMER.CREATE` at all (46e778f re-verify): a consumer-create BODY is not
 *    subject-ACL confinable, so any create grant admits a durable PUSH exporter surviving revoke
 *    (nats-server#8274). This profile therefore does NOT enumerate: the barrier's
 *    family/intent/lineage LastPerSubject scans run on the SEALED auth-ledger scanner, a SEPARATE
 *    dedicated credential that holds the only auth-stream `CONSUMER.CREATE` and never escapes the
 *    process (`ledger-scanner.ts`). The `STREAM.MSG.GET` here is only this profile's leader-served
 *    POINT reads (a specific gate/cred/intent/head `last_by_subj`), never a family scan. No consumer
 *    authority on either stream.
 *  - `$KV` writes on EXACTLY the barrier keys: auth `gate.` (the freeze/reopen CAS), `cred.`
 *    (the family revokes), `stage.` (the durable operation intent), and records `lifecycle.`
 *    (the containment/epoch head CASes). No `bysrc.`/`uid.` (a barrier never mints), no
 *    `srcgate.`/`session.` (handle revocation and session reconcile are injected seams, not
 *    this credential's job).
 *
 * Named residuals (D32 class, not pretend-confined): the stream-wide body-selected `MSG.GET`
 * metadata read (a ONE-SHOT read to the requester's own inbox while the credential is live — not
 * a durable/push exporter) and the caller-selected-reply injection class ride this profile like
 * its siblings; and the `$KV` prefixes span every uid (broker ACLs cannot scope "only the family
 * you are containing") — the executor IS the barrier authority, and that authority is exactly
 * what it holds.
 */
export function authorityBarrierGrants(space: string, connId: string): { publish: string[]; subscribe: string[] } {
  const auth = `KV_${epAuthBucket(space)}`;
  const records = `KV_${recordsBucket(space)}`;
  // Same connId hygiene as its siblings: the only untrusted subject-forming input goes through
  // the shared inbox grammar so it can never widen the scoped inbox.
  const inbox = assertInboxConnId(connId);
  // The §13.1 frontier step reads the last sequence of every stream in the retirement's
  // `frontierStreams` (a subset of the CLOSED {@link retirementFrontierStreams} set). Grant
  // STREAM.INFO for exactly that set, from the same source the intent is validated against, so the
  // frontier authority and the frontier-writable set never drift (a real callout broker denies an
  // ungranted INFO and the resume wedges forever). records INFO is already listed; the frontier set
  // adds EPF/EPW/EPE (records dedups below).
  const frontierInfo = retirementFrontierStreams(space).map((s) => `$JS.API.STREAM.INFO.${s}`);
  return {
    publish: [
      "$JS.API.INFO",
      `$JS.API.STREAM.INFO.${auth}`,
      `$JS.API.STREAM.INFO.${records}`,
      ...frontierInfo.filter((r) => r !== `$JS.API.STREAM.INFO.${records}`),
      `$JS.API.STREAM.MSG.GET.${auth}`,
      `$JS.API.STREAM.MSG.GET.${records}`,
      `$JS.API.DIRECT.GET.${records}`,
      `$JS.API.DIRECT.GET.${records}.>`,
      // NO auth-stream `CONSUMER.CREATE` (security/fact/distsys/freelance, 46e778f re-verify): the
      // extended `CONSUMER.CREATE.<auth>.<name>.<filter>` API pins name+filter on the SUBJECT but
      // the request BODY is not subject-ACL confinable — a holder can set `durable_name`
      // (== the subject name token) + PUSH `deliver_subject` (nats-server#8274) and leave a DURABLE
      // exporter of every current/future gate/cred/stage row that SURVIVES this connection and JWT
      // revoke. Subject-token pinning cannot stop it; only holding no create can. The barrier's
      // family/intent/lineage enumerations therefore run on the SEALED auth-ledger scanner — a
      // SEPARATE dedicated credential that holds the only auth-stream `CONSUMER.CREATE` and never
      // escapes the process (ledger-scanner.ts) — NOT on this profile. The `STREAM.MSG.GET` granted
      // above is only this profile's leader-served POINT reads (a specific gate/cred/intent/head
      // `last_by_subj`). Remaining D32 residual (unchanged, accepted): that stream-wide `MSG.GET`
      // while the credential is LIVE is a one-shot read to the requester's own inbox carrying the
      // caller-selected-reply injection class — never a durable/push exporter.
      `$KV.${epAuthBucket(space)}.gate.>`,
      `$KV.${epAuthBucket(space)}.cred.>`,
      // ONE token: the barrier's own durable operation intents `stage.<opId>` — never `stage.>`,
      // which would also reach the session ledger's `stage.session.<sid>.<c|s>` release pins (a
      // family the SESSION writer owns). The documented-future takeover/registration successor
      // artifacts (`stage.<opId>.…`) have no writer yet; compose `stage.*.>` in the slice that
      // introduces them, so forgetting fails loud here instead of widening silently now.
      `$KV.${epAuthBucket(space)}.stage.*`,
      // The PLANE CLAIM (#29 HIGH 3, SPEC 13.13): the ONE exact never-deleted key the plane-open
      // create/CAS protocol writes (`plane` — no `.>`/`.*` widen; the row binds the two sealed
      // scanner connection tuples and its held/released state). Reads ride the leader-served
      // `STREAM.MSG.GET` above. Only this profile writes it; the claim IS the cross-process
      // single-plane exclusion, so a wider row here would hand takeover authority to whatever
      // else composes onto this profile.
      `$KV.${epAuthBucket(space)}.plane`,
      `$KV.${recordsBucket(space)}.lifecycle.>`,
      // The retirement FRONTIER record `frontier.<lifecycleUid>` (§13.7: create-only, never
      // deleted, one key per retired lifecycle, recorded once under its own operation's opId
      // BEFORE the gate/head terminals): the barrier is its one writer, and the exact-arity
      // `frontier.*` row is that authority (#29 piece 4; a barrier without it is broker-denied
      // at step 6 on a real callout broker, masked by super-user smoke brokers).
      `$KV.${recordsBucket(space)}.frontier.*`,
    ],
    subscribe: [`_INBOX_${inbox}.>`],
  };
}

/** The RETIREMENT SETTLEMENT EXECUTOR's op-bounded rows (SPEC 13.9 "Retirement settlement",
 *  the ceee1a1 authority split): COMPOSED onto {@link authorityBarrierGrants} for ONE retirement
 *  operation over its EFFECTIVE INVENTORY endpoint/pools (the target's accepted obligation routes
 *  UNIONED with the durable intent's trusted additive hints) — never a standing grant, never
 *  minted without a live intent. Per effective-inventory pool: the lease-record CAS write
 *  (`lease.<endpoint>.<pool>.…` — create for the worker-less expiry sentinel, revision-pinned
 *  update otherwise) and the lease-derived `wrk` terminal create-only publish
 *  (`epf.<endpoint>.wrk.<pool>.>`, first terminal wins). Plus the leader-served EPF fencing
 *  reads (`STREAM.MSG.GET.EPF_<space>`: the acceptance-decision re-derivation and the
 *  terminal-observe/CAS-loser reads); the records-side fencing/CAS reads ride the barrier
 *  profile this composes onto. The `epw.>` ENQUEUE row is deliberately absent: the executor's
 *  reconcile is reachable only for items at/past their own `workExpiry` (the settlement seam
 *  refuses `expired` before the horizon), which structurally never takes the re-enqueue repair
 *  branch — if a code change ever reached it, the broker denies and the barrier fails loud.
 *
 *  D32 residuals, EXPLICIT (the relocated forge the bounded cleaner does NOT carry): KV subject
 *  permissions cannot distinguish CAS from overwrite or DEL/PURGE markers, and the `wrk`
 *  publish is payload-blind, so a compromised executor can forge a lease settlement or work
 *  terminal WITHIN its EFFECTIVE-INVENTORY pools (never beyond them); the space-wide EPF
 *  `STREAM.MSG.GET` exposure and the caller-selected-reply injection ride it like every
 *  API-holding profile. Op-bounded, effective-inventory-confined, revoked with the operation. */
export function barrierExecutorSettlementGrants(space: string, endpoint: string, pools: string[]): { publish: string[] } {
  if (!Array.isArray(pools) || pools.length === 0)
    throw new EpEnvelopeError("failed-precondition", "an executor settlement grant lists at least one exact pool (SPEC 13.9: the op intent enumerates them; a poolless settlement authority is none)");
  const e = endpointToken(endpoint);
  const publish: string[] = [];
  for (const pool of pools) {
    const p = assertPoolToken(pool);
    publish.push(
      `${spacePrefix(space)}.epf.${e}.wrk.${p}.>`,
      `$KV.${recordsBucket(space)}.lease.${e}.${p}.>`,
    );
  }
  publish.push(`$JS.API.STREAM.MSG.GET.${epfStreamName(space)}`);
  return { publish };
}

/** The SERVICE HOST DISCOVERY reader: `STREAM.INFO` and leader-served `STREAM.MSG.GET` on both
 *  authority KV streams, and its own inbox. It publishes no `$KV` subject at all.
 *
 *  Named residual: `MSG.GET` is body-selected, so its reads are stream-wide on both stores. The
 *  same reads ride every effect credential; write confinement is exact-key, read confinement is
 *  not offered. */
export function serviceHostDiscoveryGrants(space: string, connId: string): { publish: string[]; subscribe: string[] } {
  const auth = `KV_${epAuthBucket(space)}`;
  const records = `KV_${recordsBucket(space)}`;
  return {
    publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${auth}`, `$JS.API.STREAM.INFO.${records}`,
      `$JS.API.STREAM.MSG.GET.${auth}`, `$JS.API.STREAM.MSG.GET.${records}`],
    subscribe: [`_INBOX_${assertInboxConnId(connId)}.>`],
  };
}

const KV_KEY = /^[-/=\w]+(\.[-/=\w]+)*$/;
const KV_FAMILY = /^([-/=\w]+\.)+$/;
function scopeKey(pattern: RegExp, key: string, what: string): string {
  if (typeof key !== "string" || !pattern.test(key))
    throw new EpEnvelopeError("bad-request", `a service host effect grant names ${what} ${JSON.stringify(key)} that is not plain dotted key tokens`);
  return key;
}

/** One service host invocation's EFFECT credential: the discovery reads, plus a `$KV` publish on
 *  exactly each key of `keys` and on exactly one more token under each auth family (a root
 *  credential id minted during the write). No key carries a wildcard, so the grant's subjects can
 *  never be wider than the scope the engine guards every write with.
 *
 *  Named residual: this is publish-subject confinement only. Broker permissions do not restrict
 *  what a publish on a granted subject does; the engine's own writes are only creates and
 *  exact-revision CASes. */
export function serviceHostEffectGrants(space: string, connId: string, keys: ServiceWriteScope, reads: ServiceHostEffectReads = NO_EFFECT_READS): { publish: string[]; subscribe: string[] } {
  const base = serviceHostDiscoveryGrants(space, connId);
  const auth = epAuthBucket(space);
  const records = recordsBucket(space);
  const epc = epcStreamName(space), prefix = spacePrefix(space);
  return {
    publish: [...base.publish,
      ...keys.records.map((k) => `$KV.${records}.${scopeKey(KV_KEY, k, "the records key")}`),
      ...keys.auth.map((k) => `$KV.${auth}.${scopeKey(KV_KEY, k, "the auth key")}`),
      ...keys.authFamilies.map((f) => `$KV.${auth}.${scopeKey(KV_FAMILY, f, "the auth family")}*`),
      ...reads.records.map((k) => `$JS.API.DIRECT.GET.KV_${records}.$KV.${records}.${scopeKey(KV_KEY, k, "the records read")}`),
      ...reads.contract.flatMap((hex) => {
        if (!/^[0-9a-f]{64}$/.test(hex)) throw new EpEnvelopeError("bad-request", "a service host effect grant names a contract artifact that is not a sha256 hex digest");
        return [`${prefix}.epc.${hex}`, `$JS.API.DIRECT.GET.${epc}.${prefix}.epc.${hex}`];
      })],
    subscribe: base.subscribe,
  };
}

/** What a serving effect reads and publishes beyond its writes: exact records keys, granted by
 *  Direct Get, and exact contract artifacts it publishes create-only and reads back after a lost
 *  create. The registry's KV handles are bound without Direct Get, so their reads of those records
 *  keys are leader message gets (`STREAM.MSG.GET` last by subject) under the base grant. */
export interface ServiceHostEffectReads { readonly records: readonly string[]; readonly contract: readonly string[] }
const NO_EFFECT_READS: ServiceHostEffectReads = Object.freeze({ records: Object.freeze([]), contract: Object.freeze([]) });

/** The SERVICE CALLOUT writer: the base writer, plus the endpoint gate and endpoint credential
 *  families a native service connection's mint stages and touches.
 *
 *  Named residual: a broker ACL cannot confine one endpoint-token key family to service
 *  assignments, so these families also cover native control endpoints' rows. The native service
 *  mint writes only the bearer's own assignment rows, and every service gate parse refuses another
 *  authority family. The `conn.` grant is the service-endpoint arm's connection record
 *  (native-service-callout.ts), written on this connection and on no other. Its credential id is the
 *  service root's lifecycle token, one segment, so the key has exactly four tokens after `conn.`. */
export function serviceCalloutWriterGrants(space: string, connId: string): { publish: string[]; subscribe: string[] } {
  const base = baseAuthorityWriterGrants(space, connId), auth = epAuthBucket(space);
  return { publish: [...base.publish, `$KV.${auth}.epgate.*.*`, `$KV.${auth}.epcred.*.*.*`, `$KV.${auth}.conn.*.*.*.*`], subscribe: base.subscribe };
}

export interface AuthorityClientOpts {
  /** Package-internal connection custody for an embedded auth context. */
  onConnection?: (nc: NatsConnection, label: string) => void;
  server: string;
  tlsRequired?: boolean;
  /** Bounds a one-shot broker handshake. A host invocation uses its own earlier deadline. */
  connectTimeoutMs?: number;
  space: string;
  dataAccount: ServiceKeys["dataAccount"];
  /** The CONNZ-visible connection name (`cotal:auth-reader:<space>` / `cotal:auth-mint:<space>`). */
  label: string;
  /** The grant builder — called with the connection's stable identity so the scoped inbox is in
   *  the credential BEFORE the first connect. */
  grants: (connId: string) => { publish: string[]; subscribe: string[] };
  /** Optional CONNZ principal tag (`owner.actor`). A bare authority connection is identified only
   *  by its nkey, which the delivery daemon's principal-scan eviction cannot target (it kicks by
   *  `owner.actor` tag, evict-exec.ts). A connection that must be VERIFIED-EVICTABLE (the per-op
   *  retirement cleaner) sets this so CONNZ surfaces it and `evictPrincipal(<owner>.<actor>)` can
   *  kill it. Omit for connections that are only ever torn down by close/TTL (writer/barrier/reader). */
  principal?: { owner: string; actor: string };
  log: (line: string) => void;
  /** Fired when a renewal fails. Callout custody supplies its own terminal diagnostic. */
  onRenewalFailure?: (error: unknown) => void;
  /** Package-internal callout custody for a request-safe renewal and its store-loss boundary. */
  calloutRenewal?: { lost: () => void; unbound?: () => void; prove?: (nc: NatsConnection, signal: AbortSignal) => Promise<void> };
  /** Renew by REPLACEMENT: at the renewal point the client calls this instead of re-minting and
   *  reconnecting, and its owner opens and proves a successor before it retires this one. The
   *  supervised reader uses it, because an in-place reconnect leaves the reader unproved, and every
   *  connect is denied, until the rebind shape proof passes again. */
  onRenewalDue?: () => void;
  /** SMOKE-ONLY renewal interval and mint failure controls. */
  probeRenewal?: { intervalMs: number; fail?: boolean };
  /** NO auto-reconnect (`reconnect:false`, `maxReconnectAttempts:0`) for a PER-CALL connection that
   *  mints, does ONE write, and closes (the drain-repair applier/reconciler/canceller, #4). The
   *  default authority connection reconnects INFINITELY (`maxReconnectAttempts:-1`) so a standing
   *  reader/writer rides a broker blip — but a per-call repair connection must NOT: after the
   *  retirement barrier KICKs it at the drain-repair fence, an auto-reconnect with its still-valid
   *  bearer would resurrect it under a fresh cid, so the fence's verified-eviction never converges
   *  (the connection keeps coming back) and a write could land AFTER the fence. With no reconnect a
   *  KICK is durable in one round; a mid-write drop simply FAILS the repair (loud) and the drain
   *  re-mints on its next pass. Never combine with a standing/renewing role. */
  noReconnect?: boolean;
  /** #29 HIGH 3: open this connection as a PLANE-OWNED candidate — the ownership-bearing shape the
   *  sealed scanners connect with under the plane claim:
   *   - NON-RECONNECTING (`reconnect:false`): the claim row pins this connection's exact
   *     `(serverId, cid, userNkey)` tuple, so the identity must be STABLE and disappearance must
   *     mean the connection can never return (a reconnect would resurrect the identity under a
   *     fresh cid the claim doesn't cover — the split-brain the claim exists to exclude). A
   *     disconnect is a FENCING event the composition observes via {@link AuthorityClient.gone}.
   *   - NON-EXPIRING mint (no `exp`): a short-exp JWT would have the broker hard-disconnect the
   *     connection at expiry, fencing the plane on a timer. NAMED RESIDUAL (the fact-3 short-TTL
   *     pin relaxed for the two plane scanners and the separate two-connection tool-result custody
   *     profile): the credential
   *     never leaves process memory, and the data-account signing seed co-resident in the SAME
   *     memory is strictly stronger authority, so the marginal exposure is nil; revoke remains the
   *     D5 class (stop the service / rotate the seed). The renewal timer is skipped (nothing to
   *     renew, and a renewal could not be presented without the forbidden reconnect anyway). */
  planeCandidate?: boolean;
  /** INTERNAL tool-result custody only: non-expiring, non-reconnecting, no renewal timer.
   * Separate from a plane candidate: no plane claim tuple or scanner authority is implied.
   * The two custody credentials stay in process memory beside the stronger account signer.
   * A copied JWT plus identity seed loses the old 900-second leak bound: it remains usable
   * until signing-key removal. Service stop closes owned sockets, not an exfiltrated copy. */
  toolResultCustody?: boolean;
  /** One service host invocation's effect connection only: label {@link serviceHostEffectLabel},
   *  `noReconnect` required, never a plane, custody or renewing profile. `deadlineMs` is the
   *  invocation's ORIGINAL deadline: a safe integer after now and at most
   *  {@link SERVICE_HOST_INVOCATION_MS} ahead. The credential's one fixed `exp` is
   *  `ceil(deadlineMs / 1000)` whole seconds, so `exp * 1000` is never earlier than that deadline;
   *  it is never renewed, the connect is bounded by the remaining window, and {@link AuthorityClient.gone}
   *  resolves when the connection is gone.
   *
   *  Broker granularity, disclosed: nats-server checks `exp` in whole seconds against its own clock,
   *  refuses a connect once its current second is past `exp`, and arms one whole-second timer at
   *  connect to close a live connection. With a broker clock that agrees with this process's and
   *  timely broker and client scheduling, that timer fires inside the second after `exp`, up to
   *  about `deadlineMs + 1999` ms (observed on 2.12.12 and 2.14.0). That is timer granularity, not a
   *  guaranteed close time: a skewed clock or a paused or late broker or client moves the close
   *  either way. No close, at any time, proves that an earlier write cannot still settle. */
  serviceHostInvocation?: { deadlineMs: number };
}

export interface AuthorityClient {
  nc: NatsConnection;
  /** The stable user-nkey public key — the connection id its scoped inbox is keyed by. */
  connId: string;
  /** The CONNZ principal `owner.actor` dot-form when {@link AuthorityClientOpts.principal} was set
   *  (the verified-evictable identity); absent for bare nkey-only connections. */
  principal?: string;
  /** planeCandidate only: this connection's broker identity, captured from the protocol INFO at
   *  connect — what the plane claim row pins ({@link PlaneConnTuple}). */
  tuple?: PlaneConnTuple;
  /** planeCandidate and serviceHostInvocation only: resolves when the NON-RECONNECTING connection
   *  is permanently gone (the plane's fencing signal and the invocation's latch — close() also
   *  resolves it; the composition's `closing` flag tells a deliberate teardown from a mid-life
   *  death). */
  gone?: Promise<void>;
  /** Resolves once this connection has ended closed, never while it reconnects, with the fixed class of
   *  the error that closed it: authorization, authentication-expired, protocol, socket[:<code>] or none. */
  closeClass: Promise<string>;
  /** {@link AuthorityClientOpts.onRenewalDue} clients only: the expiry, in epoch seconds, of the
   *  JWT this connection authenticates with for its whole life. */
  exp?: number;
  close(): Promise<void>;
}

function refuseServiceHostEffect(detail: string): never {
  throw new EpEnvelopeError("failed-precondition", `a service host effect credential ${detail}`);
}

/** The service host effect profile's one fixed `exp`, derived from the original deadline alone. */
function serviceHostInvocationExpiry(opts: AuthorityClientOpts): { exp: number; deadlineMs: number } {
  if (opts.label !== serviceHostEffectLabel(opts.space)) refuseServiceHostEffect(`requires the label ${serviceHostEffectLabel(opts.space)}`);
  if (opts.noReconnect !== true) refuseServiceHostEffect("requires noReconnect");
  if (opts.planeCandidate || opts.toolResultCustody || opts.probeRenewal !== undefined || opts.onRenewalFailure !== undefined || opts.onRenewalDue !== undefined)
    refuseServiceHostEffect("is never a plane, custody or renewing profile");
  const deadlineMs: unknown = opts.serviceHostInvocation?.deadlineMs, now = Date.now();
  if (typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs)) refuseServiceHostEffect("requires a safe-integer original deadline in milliseconds");
  if (deadlineMs <= now || deadlineMs > now + SERVICE_HOST_INVOCATION_MS)
    refuseServiceHostEffect(`requires an original deadline after now and at most ${SERVICE_HOST_INVOCATION_MS} ms ahead`);
  // Whole seconds, never milliseconds: a millisecond-valued exp would pass the broker as a far-future second.
  const exp = Math.ceil(deadlineMs / 1000);
  if (!Number.isSafeInteger(exp) || exp * 1000 < deadlineMs || exp * 1000 - deadlineMs >= 1000) refuseServiceHostEffect("has no exact whole-second expiry");
  return { exp, deadlineMs };
}

/**
 * Open one self-minted data-account connection: a stable user nkey, a short-exp user JWT signed
 * by the data account's signing seed, re-minted in-process before it expires (see the module
 * header). The authenticator presents the FRESHEST mint on every (re)connect; see the module header
 * for why a failed renewal fail-closes instead of retrying on a lapsed credential.
 */
export function openAuthorityClient(opts: AuthorityClientOpts): Promise<AuthorityClient> {
  return openAuthorityClientInternal(opts);
}

/** Package-internal controls for a live renewal smoke. */
export interface AuthorityRenewalProbe {
  expireRenewedJwt?: boolean;
  ttlSeconds?: number;
  onAttempt?: (expiresAt: number) => void;
}

/** Use the CONNECT credential encoding for both the live mint and registration preflight. */
export function encodeAuthorityUserJwt(
  { label, dataAccount, principal }: Pick<AuthorityClientOpts, "label" | "dataAccount" | "principal">,
  id: string, grants: { publish: string[]; subscribe: string[] }, signer: ReturnType<typeof nativeNkeySigner>, exp?: number,
): Promise<string> {
  return encodeUser(label, fromPublic(id), fromPublic(dataAccount.pub),
    { pub: { allow: grants.publish }, sub: { allow: grants.subscribe },
      ...(principal ? { tags: principalTags(principal.owner, principal.actor) } : {}) },
    exp === undefined ? { signer } : { signer, exp });
}

/** Return the encoded JWT's byte size only if it cannot be used for a service host effect. */
export function oversizedServiceHostEffectJwtBytes(jwt: string): number | undefined {
  const bytes = Buffer.byteLength(jwt, "utf8");
  return bytes > MAX_MINTED_JWT_BYTES ? bytes : undefined;
}

export async function openAuthorityClientInternal(opts: AuthorityClientOpts, probe?: AuthorityRenewalProbe): Promise<AuthorityClient> {
  if (opts.toolResultCustody && (opts.planeCandidate || !["cotal:tool-result-snapshot", "cotal:tool-result-revocation"].includes(opts.label)))
    throw new Error("tool-result custody requires its dedicated internal reader or writer profile");
  // Checked before any identity, grant or connection exists.
  const invocation = opts.serviceHostInvocation === undefined ? undefined : serviceHostInvocationExpiry(opts);
  const uninterrupted = Boolean(opts.planeCandidate || opts.toolResultCustody);
  const identity = newIdentity();
  const grants = opts.grants(identity.id);
  const signer = nativeNkeySigner(new TextEncoder().encode(opts.dataAccount.signingSeed));
  // Plane scanners and the separate custody profile require uninterrupted identities. A service
  // host effect expires at its invocation's original deadline. Other connections renew.
  const mint = async (expiry = Math.floor(Date.now() / 1000) + (probe?.ttlSeconds ?? AUTHORITY_CLIENT_TTL_SEC)): Promise<string> =>
    encodeAuthorityUserJwt(opts, identity.id, grants, signer, uninterrupted ? undefined : invocation?.exp ?? expiry);
  let currentJwt = await mint().catch((e: unknown) => { throw new AuthorityMintFailure(e instanceof Error ? e.message : String(e), { cause: e }); });
  if (invocation) {
    const oversized = oversizedServiceHostEffectJwtBytes(currentJwt);
    if (oversized !== undefined) refuseServiceHostEffect(`is ${oversized} bytes, above the ${MAX_MINTED_JWT_BYTES}-byte JWT limit`);
  }
  const renew = async (): Promise<string> => {
    if (opts.probeRenewal?.fail) throw new Error("probe-forced renewal failure");
    return probe?.expireRenewedJwt ? mint(Math.floor(Date.now() / 1000) - 1) : mint();
  };
  // No uninterrupted profile can present renewal without its forbidden reconnect, and a service
  // host effect never outlives its one fixed expiry.
  const remaining = invocation ? invocation.deadlineMs - Date.now() : undefined;
  if (remaining !== undefined && remaining <= 0) refuseServiceHostEffect("its original deadline passed before the connect");
  const connectTimeout = remaining ?? opts.connectTimeoutMs;
  // The renewal point is drawn from the middle of the JWT's lifetime and spaced from this process's
  // other renewals in the space, and a new JWT moves the live connection onto itself at once. A
  // fixed half-life left every connection opened at boot for the broker to expire at one second,
  // and the supervised reader denying connects while it rebound.
  let nc: NatsConnection;
  let cancelRenewal: (() => void) | undefined;
  let renewing = !(uninterrupted || invocation);
  const refreshCallout = opts.calloutRenewal && calloutCredentialRefresh(opts.calloutRenewal);
  const renewalFailed = (e: unknown): void => {
    if (!renewing) return;
    if (refreshCallout) {
      opts.onRenewalFailure?.(e);
      return;
    }
    opts.log(`${opts.label}: credential renewal FAILED (${(e as Error)?.message ?? String(e)}) - failing closed NOW (fail-closed renewal boundary)`);
    opts.onRenewalFailure?.(e);
  };
  const armRenewalFor = (jwt: string): void => {
    if (!renewing) return;
    const fire = opts.onRenewalDue ?? ((): void => void renew().then(
      (fresh) => {
        if (!renewing) return;
        if (refreshCallout) {
          const expiresAt = decodeNatsJwt<ClaimsData<User>>(currentJwt).exp! * 1000;
          probe?.onAttempt?.(expiresAt);
          void refreshCallout.refresh(nc, expiresAt, () => { currentJwt = fresh; }).then(() => armRenewalFor(fresh), renewalFailed);
          return;
        }
        currentJwt = fresh;
        if (!opts.noReconnect && nc) void swapWhenQuiet(nc).catch(renewalFailed);
        armRenewalFor(fresh);
      },
      (e) => {
        renewalFailed(e);
        if (!refreshCallout) armRenewalFor(currentJwt);
      },
    ));
    if (opts.probeRenewal) {
      const timer = setTimeout(fire, opts.probeRenewal.intervalMs);
      cancelRenewal = () => clearTimeout(timer);
      return;
    }
    const { iat, exp } = decodeNatsJwt<ClaimsData<User>>(jwt);
    cancelRenewal = armRenewal(opts.space, iat * 1000, (exp ?? iat + AUTHORITY_CLIENT_TTL_SEC) * 1000, fire, AUTHORITY_RENEWAL_FLOOR_MS);
  };
  const stopRenewal = (): void => {
    renewing = false;
    cancelRenewal?.();
  };
  try {
    nc = await dialerFor(opts.server)({
      servers: opts.server,
      ...(opts.tlsRequired === true ? { tls: {} } : {}),
      name: opts.label,
      authenticator: (nonce) => {
        const seed = new TextEncoder().encode(identity.seed);
        let userSigner: ReturnType<typeof nativeNkeySigner> | undefined;
        try {
          userSigner = nativeNkeySigner(seed);
          return { jwt: currentJwt, nkey: identity.id, sig: nonce ? encode(userSigner.sign(new TextEncoder().encode(nonce))) : "" };
        } finally { seed.fill(0); userSigner?.clear(); }
      },
      inboxPrefix: `_INBOX_${identity.id}`,
      // Custody, plane candidates and per-call repairs never reconnect. Other standing
      // authority connections use stock renewal/reconnect semantics.
      ...(uninterrupted || opts.noReconnect ? { reconnect: false, maxReconnectAttempts: 0 } : { maxReconnectAttempts: -1 }),
      // A service host effect's handshake never outlasts its invocation.
      ...(connectTimeout !== undefined ? { timeout: connectTimeout } : {}),
    });
  } catch (e) {
    stopRenewal();
    throw e;
  }
  // Read once here, so a nats-core whose request multiplexer moved fails this open rather than
  // a renewal minutes later.
  requestsInFlight(nc);
  refreshCallout?.watch(nc);
  armRenewalFor(currentJwt);
  opts.onConnection?.(nc, opts.label);
  let tuple: PlaneConnTuple | undefined;
  let gone: Promise<void> | undefined;
  if (opts.planeCandidate) {
    // The claim row pins this exact identity; a connect whose INFO cannot supply it is unusable
    // as an ownership-bearing connection — fail loud, never claim over a hole.
    const info = nc.info as { server_id?: string; client_id?: number } | undefined;
    if (typeof info?.server_id !== "string" || info.server_id.length === 0 ||
        typeof info.client_id !== "number" || !Number.isSafeInteger(info.client_id) || info.client_id <= 0) {
      await nc.close().catch(() => {});
      throw new EpEnvelopeError("unavailable", `${opts.label}: the broker INFO carries no usable (server_id, client_id) for the plane claim (got server_id=${JSON.stringify(info?.server_id)}, client_id=${JSON.stringify(info?.client_id)}); an ownership-bearing scanner connection must be claim-pinnable (SPEC 13.13)`);
    }
    tuple = { serverId: info.server_id, cid: info.client_id, userNkey: identity.id };
  }
  const closed = nc.closed().then((e) => e instanceof Error ? e : undefined, (e: unknown) => e instanceof Error ? e : undefined);
  if (opts.planeCandidate || invocation) gone = closed.then(() => undefined);
  const closeClass = closed.then(connectionCloseClass);
  return {
    nc,
    connId: identity.id,
    ...(opts.principal ? { principal: principalKey(opts.principal.owner, opts.principal.actor).key } : {}),
    ...(tuple ? { tuple } : {}),
    ...(gone ? { gone } : {}),
    closeClass,
    ...(opts.onRenewalDue ? { exp: decodeNatsJwt<ClaimsData<User>>(currentJwt).exp } : {}),
    close: async () => {
      stopRenewal();
      try { await nc.close(); }
      catch (cause) { throw new Error(`auth connection ${opts.label} failed to close`, { cause }); }
      await nc.closed();
    },
  };
}

/** A closing error's fixed class, read from its type or code alone, never its message. nats-core reports
 *  the transport's socket error or else the last broker error it kept, and an earlier `-ERR` that left
 *  the link up stays kept, so the class names the last error seen, not proof of what closed it. */
function connectionCloseClass(error: Error | undefined): string {
  if (error === undefined) return "none";
  if (error instanceof AuthorizationError) return "authorization";
  if (error instanceof UserAuthenticationExpiredError) return "authentication-expired";
  if (error instanceof ProtocolError) return "protocol";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && SOCKET_CODES.has(code) ? `socket:${code}` : "socket";
}

/** The socket error codes an operator line may name; any other code is reported as plain socket. */
const SOCKET_CODES: ReadonlySet<string> = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED", "EAI_AGAIN"]);

/** nats-core keeps a connection's outstanding requests on its protocol handler, the same pinned
 *  internal surface CotalEndpoint uses for its reconnect switch; there is no public count. */
function requestsInFlight(nc: NatsConnection): number {
  const mux = (nc as unknown as { protocol?: { muxSubscriptions?: { size?: () => number } } }).protocol?.muxSubscriptions;
  if (typeof mux?.size !== "function")
    throw new Error("nats-core no longer exposes its request multiplexer; an authority connection cannot swap credentials without losing replies in flight");
  return mux.size();
}

/** How long a live credential swap waits for a moment with no request in flight. */
const QUIET_SWAP_WAIT_MS = 30_000;

/** For clients without callout custody, wait for a lull before asking NATS to reconnect.
 * At the wait limit an in-flight reply or a publish buffered before NATS resets its outbound
 * queue can be lost. Callout clients drain and gate requests instead. */
async function swapWhenQuiet(nc: NatsConnection): Promise<void> {
  const until = Date.now() + QUIET_SWAP_WAIT_MS;
  while (requestsInFlight(nc) > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  await nc.reconnect().catch(() => {});
}

function calloutCredentialRefresh(hooks: NonNullable<AuthorityClientOpts["calloutRenewal"]>) {
  let own: { forced: boolean; disconnected: boolean; refused: boolean } | undefined;
  const watch = (nc: NatsConnection) => {
    void (async () => {
      for await (const s of nc.status()) {
        if (s.type === "forceReconnect" && own && !own.forced) {
          own.forced = true;
        }
        if (own?.forced && s.type === "error" && (s.error instanceof AuthorizationError || s.error instanceof UserAuthenticationExpiredError))
          own.refused = true;
        if (s.type === "reconnect" && own) own.forced = false;
        if (s.type !== "disconnect") continue;
        if (own?.refused) continue;
        if (own?.forced && !own.disconnected) own.disconnected = true;
        else {
          hooks.unbound?.();
          hooks.lost();
          break;
        }
      }
    })();
    void nc.closed().then(() => { if (!own?.forced && !own?.refused) hooks.lost(); });
  };
  const refresh = async (nc: NatsConnection, expiresAt: number, useFresh: () => void) => {
    const deadline = expiresAt - 5_000;
    for (;;) {
      // A loss while waiting for outstanding replies is not a planned disconnect. Only the
      // native forceReconnect emitted after this callback can own the first disconnect.
      const beforeReconnect = () => {
        own = { forced: false, disconnected: false, refused: false };
        hooks.unbound?.();
        useFresh();
      };
      try {
        await requestSafeReconnect(nc, undefined, {
          drain: Date.now() + 10_000 >= deadline, deadline, failOnAuthError: true, beforeReconnect,
          ...(hooks.prove ? { afterReconnect: (signal: AbortSignal) => hooks.prove!(nc, signal) } : {}),
        });
        return;
      } catch (e) {
        if (!(e instanceof ReconnectBusyError)) throw e;
        if (Date.now() >= deadline) throw new Error("credential reconnect: credential refresh deadline elapsed", { cause: e });
      } finally {
        own = undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(250, deadline - Date.now()))));
    }
  };
  return { watch, refresh };
}

export interface SupervisedConnectReader {
  /** The currently PROVED reader. Throws (=> the callout denies the connect) while the reader is
   *  disconnected or its (re)bind shape proof has not yet passed — an unproved reader never
   *  serves a connect read (SPEC 13.12). */
  current(): ConnectReader;
  close(): Promise<void>;
}

/** How long a replaced reader keeps its connection, so a read already in flight on it completes. */
const READER_RETIRE_GRACE_MS = 10_000;

/**
 * Open the supervised connect reader: the self-minted reader connection plus the §13.12 bind
 * discipline ACROSS RECONNECTS. The shape proof re-runs on EVERY (re)bind, not just startup — a
 * dropped reader reconnecting could land on a mirror/follower, so it is UNPROVED from the moment
 * the connection drops until {@link openConnectReader} passes again, and `current()` refuses in
 * between. The initial proof is awaited: this constructor resolving IS the readiness signal.
 *
 * Renewal does not drop the connection. At its renewal point the supervisor opens a successor
 * connection on a fresh credential and proves a reader on it, and only then serves it; the
 * reader it replaces answers until that moment and keeps its connection for a grace period, so
 * a read already in flight completes. A rebind therefore leaves no window in which a connect is
 * denied. A successor that cannot connect is retried while the serving reader keeps answering; if
 * none is proved before the serving credential expires, the reader goes down and connects deny
 * until one is.
 */
export async function openSupervisedConnectReader(
  opts: Omit<AuthorityClientOpts, "grants" | "label">,
): Promise<SupervisedConnectReader> {
  const label = `cotal:auth-reader:${opts.space}`;
  let reader: ConnectReader | undefined;
  let client: AuthorityClient | undefined;
  let closed = false, downed = false, replaceFailures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined, expiry: ReturnType<typeof setTimeout> | undefined;
  const retiring = new Set<AuthorityClient>();
  const retire = (c: AuthorityClient, graceMs: number): void => {
    retiring.add(c);
    const t = setTimeout(() => { retiring.delete(c); void c.close().catch(() => {}); }, graceMs);
    t.unref?.();
  };
  // Renewal failure is a fail-closed boundary NOW: down the reader the instant a remint rejects, so
  // connects DENY immediately instead of riding the old credential to its expiry.
  const failClosed = (why: string): void => {
    if (closed || downed) return;
    downed = true;
    reader = undefined;
    clearTimeout(retry);
    clearTimeout(expiry);
    opts.log(`${label}: ${why} - reader downed NOW, connects deny until the service restarts (fail-closed)`);
    void client?.close().catch(() => {});
  };
  const openClient = (): Promise<AuthorityClient> => openAuthorityClient({
    ...opts,
    label,
    grants: (connId) => authConnectReaderGrants(opts.space, connId),
    onRenewalDue: () => void replace(),
  });
  const watch = (c: AuthorityClient): void => {
    void (async () => {
      for await (const s of c.nc.status()) {
        if (closed || c !== client) break;
        if (s.type === "disconnect") {
          reader = undefined;
          opts.log(`${label}: connection lost - connects DENY until the rebind shape proof passes`);
        } else if (s.type === "error") {
          // An -ERR leaves the bind as it was. nats.js reports every loss of the link as
          // `disconnect`, the losses an -ERR causes included, and an -ERR that keeps the link up
          // (a refused publish or subscribe) is followed by no `reconnect` that could restore it.
          opts.log(`${label}: broker error (${s.error.message})`);
        } else if (s.type === "reconnect") {
          try {
            const proved = await openConnectReader(c.nc, opts.space);
            if (c === client && !downed) reader = proved;
            opts.log(`${label}: rebound and shape-proved; connect reads resume`);
          } catch (e) {
            if (c === client) reader = undefined;
            opts.log(`${label}: REBIND SHAPE PROOF FAILED (${(e as Error)?.message ?? String(e)}) - connects stay denied`);
          }
        }
      }
    })();
  };
  const serve = (c: AuthorityClient, r: ConnectReader): void => {
    const old = client;
    client = c;
    reader = r;
    watch(c);
    clearTimeout(expiry);
    // A serving credential that reaches its expiry with no proved successor would otherwise make
    // the library redial with dead material for as long as the process lives.
    expiry = setTimeout(() => {
      if (client !== c || closed || downed) return;
      reader = undefined;
      client = undefined;
      retire(c, 0);
      opts.log(`${label}: its credential expired before a replacement reader was proved - connects DENY until one is`);
    }, Math.max(0, (c.exp ?? 0) * 1000 - Date.now() - 1_000));
    expiry.unref?.();
    if (old) retire(old, READER_RETIRE_GRACE_MS);
  };
  const retryLater = (why: string): void => {
    if (replaceFailures === 0) opts.log(`${label}: ${why} - retrying with backoff`);
    retry = setTimeout(() => void replace(), jitteredBackoffMs(replaceFailures++, 1_000, 60_000));
    retry.unref?.();
  };
  const replace = async (): Promise<void> => {
    if (closed || downed) return;
    let c: AuthorityClient;
    try {
      // The smoke-only probe forces the renewal mint to reject.
      if (opts.probeRenewal?.fail) throw new AuthorityMintFailure("probe-forced renewal failure");
      c = await openClient();
    } catch (e) {
      if (e instanceof AuthorityMintFailure) return failClosed(`credential renewal failed (${e.message})`);
      return retryLater(`could not connect a replacement reader (${(e as Error)?.message ?? String(e)}); the current one keeps serving`);
    }
    let r: ConnectReader;
    try {
      r = await openConnectReader(c.nc, opts.space);
    } catch (e) {
      await c.close().catch(() => {});
      // The stores failed the shape proof, and the serving reader reads the same stores.
      reader = undefined;
      opts.log(`${label}: REPLACEMENT SHAPE PROOF FAILED (${(e as Error)?.message ?? String(e)}) - connects stay denied`);
      return retryLater("no replacement reader is proved");
    }
    if (closed || downed) {
      await c.close().catch(() => {});
      return;
    }
    replaceFailures = 0;
    serve(c, r);
  };
  const first = await openClient();
  let firstReader: ConnectReader;
  try {
    firstReader = await openConnectReader(first.nc, opts.space);
  } catch (e) {
    await first.close();
    throw e;
  }
  serve(first, firstReader);
  return {
    current: () => {
      if (reader === undefined)
        throw new EpEnvelopeError("unavailable", "the connect-credential reader is not currently bound + shape-proved; a connect is never authorized without the live credential row (deny-new is fail-closed, SPEC 13.1/13.12)");
      return reader;
    },
    close: async () => {
      closed = true;
      reader = undefined; // a closed reader refuses immediately, not on the next status event
      clearTimeout(retry);
      clearTimeout(expiry);
      await Promise.all([client, ...retiring].map((c) => c?.close()));
    },
  };
}
