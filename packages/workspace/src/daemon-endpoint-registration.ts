/**
 * Register an endpoint the delivery daemon serves, and mint its serve credential (A1, plan option A).
 *
 * The daemon holds no signer, so the signer holder does this for it: `ensureDelivery` at start and the
 * manager's credential renewal after. The ceremony is the one every registered endpoint walks: publish
 * the contract artifacts, provision the issuance gate bound to a persisted serve principal, run the
 * registration barrier (which verify-evicts a superseded serve family on a restart, through the delivery
 * daemon's own eviction oracle), then mint `endpoint-serve` behind the fence.
 *
 * It does NOT write `ready` status. The daemon reports a candidate bound only after it has checked the
 * credential's rows against the grant it derived itself and the broker accepted every subscription, and
 * names that candidate by its credential fingerprint. `writeDaemonEndpointReady` writes `ready` only when
 * the daemon's report names the credential minted here.
 *
 * Generic over the endpoint so a later delivery-served endpoint reuses it unchanged.
 */
import { createHash } from "node:crypto";
import {
  authorizeServeGrant, contractArtifactCanonicalBytes, contractStoreContext,
  DEV_OWNER, endpointRegistrationBarrier, epgateKey, GateReconcileRefused, mintCreds, mintLifecycleUid, newIdentity, parseEndpointGate, reconcileAttributedFreeze, reconcileEndpointGate,
  principalKey, provisionEndpointGateOpen, publishContractArtifact, readEndpointGateGeneration,
  registerServiceInstance, serveIssuanceGateKv, SERVICE_READY, withEndpointServeExecutorSession,
  writeServiceStatus, jwtFromCreds, credentialIdOf, credsClaims, type EpServeLedgerRow, type SecretStore,
  type ClusterDocument, type ContractClosureManifest, type EpServeGrant, type Identity,
  type ServiceNameAuthority, type SpaceAuth, type GateOpExecutor, type GateReconcileReport, type RecoveredLegacyKey,
} from "@cotal-ai/core";
import { DELIVERY_ADMIN_BOOT_WAIT_MS, makeManagerEndpointHolderEvictor } from "./endpoint-evict.js";
import { makeManagerHolderLivenessProbe } from "./holder-liveness.js";
import { brokerRevocationUnavailable, recordSingleUseKey, revokeUserKeysAtBroker } from "./broker-revocation.js";
import { membershipObserverCredsKey } from "./space-segmentation.js";
import { daemonEndpointKey, DAEMON_ENDPOINT_SERVE_CREDS_KIND } from "./daemon-endpoint-material.js";
import { attributedRepairFor, executorTtl, isRootStore, PostReopenFailure, recordsStream, registrationAttribution, repairSession } from "./daemon-endpoint-heal.js";

/** Spaces whose missing broker-revocation step this process has already reported. */
const warnedWithoutStep = new Set<string>();

/** What a daemon-served endpoint brings: its name and its built-in contract. */
export interface DaemonEndpointContract {
  endpoint: string;
  cluster: { document: ClusterDocument; rootDigest: string; manifest: ContractClosureManifest; closureDigest: string };
  /** Every schema artifact the cluster document's commands name. */
  artifactValues: () => unknown[];
}

/** Where the endpoint is registered and who signs for it. */
export interface DaemonEndpointTarget {
  auth: SpaceAuth;
  servers: string;
  space: string;
  tls?: boolean;
  /** The persisted instance id: the same id on every start, so a restart is a takeover. */
  instanceId: string;
  /** The persisted serve identity: the gate's principal on every start. Its public key is the principal's
   *  actor; each serve credential is signed on a fresh key of its own under that principal. */
  serveIdentity: Identity;
  log: (line: string) => void;
  /** The space's secret store. With it, a takeover revokes the superseded serve keys at the broker (SPEC
   *  13.1): it holds the claim lock, the retained serve credential for a pre-upgrade row, and the observer
   *  credential for the single-server proof. */
  store?: SecretStore;
  /** Test seam: the registration and repair executors' lifetime in seconds, below the 180 s default. */
  registrationExecutorTtlSec?: number;
  /** Test seam: the serve credential's lifetime in seconds, below the profile default. */
  serveCredentialTtlSec?: number;
}

/** The SHA-256 of a credential's user JWT, hex: the token a daemon's `serveState` reports. */
export function credentialFingerprint(creds: string): string {
  const jwt = jwtFromCreds(creds);
  if (!jwt) throw new Error("credentialFingerprint: no NATS user JWT in the credential");
  return createHash("sha256").update(jwt).digest("hex");
}

/** What a repair of the gate needs: the target without the serve identity, which only a mint uses. */
export type RepairTarget = Omit<DaemonEndpointTarget, "serveIdentity">;

/** The executor session arguments for this endpoint instance. */
const sessionArgs = (t: RepairTarget) => ({ auth: t.auth, servers: t.servers, space: t.space, tls: t.tls === true });

/** The core-name authority: the signer holder authorizes exactly this endpoint for exactly
 *  DEV_OWNER, never a general authority (the `manager` rule). */
function nameAuthority(endpoint: string): ServiceNameAuthority {
  return { authorize: (name, owner) => ({ authorized: name === endpoint && owner === DEV_OWNER, revision: 0 }) };
}

/** Register and mint the serve credential behind the fence (a takeover on restart). Returns the grant at
 *  the committed epoch and the minted serve credential. */
export async function registerDaemonEndpoint(t: DaemonEndpointTarget, contract: DaemonEndpointContract): Promise<{ grant: EpServeGrant; creds: string; fingerprint: string }> {
  return withDaemonEndpointSession(t, contract, "register");
}

/** Re-mint the serve credential for the SAME registration at the CURRENT epoch (renewal): no barrier, no
 *  epoch advance. The fence still refuses unless the gate is open at the grant's epoch and revisions. */
export async function remintDaemonEndpointServe(t: DaemonEndpointTarget, contract: DaemonEndpointContract): Promise<{ grant: EpServeGrant; creds: string; fingerprint: string }> {
  return withDaemonEndpointSession(t, contract, "remint");
}

type Minted = { grant: EpServeGrant; creds: string; fingerprint: string };

/** One daemon-endpoint session: `register` freezes and registers under a fresh op, `remint` re-mints at
 *  the open gate, and `heal` repairs the observed attributed freeze and then re-mints, without a second
 *  registration (SPEC 13.1). Each runs in its own executor session, named for its op or repair. */
async function withDaemonEndpointSession(t: DaemonEndpointTarget, contract: DaemonEndpointContract, mode: "register" | "remint" | "heal", observed?: ObservedFreeze): Promise<Minted> {
  const { endpoint } = contract;
  const opId = mintLifecycleUid();
  const heal = mode === "heal" ? repairSession(t) : undefined;
  const sessionOpts = heal ? heal.opts : mode === "register" ? { actor: `epexec_${opId}`, expiresInSeconds: executorTtl(t) } : {};
  return withEndpointServeExecutorSession(sessionArgs(t), { endpoint, instanceId: t.instanceId }, async (s) => {
    const fence = serveIssuanceGateKv(s.authKv, t.space, { endpoint, instanceId: t.instanceId });
    if (mode === "register") return mintServeInSession(t, contract, s.recordsKv, fence, await registerInSession(t, contract, s, opId));
    if (mode === "heal") await healInSession(t, endpoint, s, observed!, heal!.repairId);
    const processEpoch = await openGateEpoch(t, endpoint, fence);
    try {
      return await mintServeInSession(t, contract, s.recordsKv, fence, processEpoch);
    } catch (e) {
      throw new PostReopenFailure(endpoint, mode === "heal", processEpoch, "the serve credential mint", e);
    }
  }, sessionOpts);
}

type ExecutorSession = Parameters<Parameters<typeof withEndpointServeExecutorSession>[2]>[0];

/** Publish the contract, take over a frozen gate if one is left, and register under `opId`. An
 *  attributed registration (a root on disk with a broker step) records its executor and intent on the
 *  freeze and signs its spec write; its broker step publishes nothing once its executor has ended. */
async function registerInSession(t: DaemonEndpointTarget, contract: DaemonEndpointContract, s: ExecutorSession, opId: string): Promise<number> {
  const { endpoint, cluster } = contract;
  const { recordsKv, authKv, nc } = s;
  const fence = serveIssuanceGateKv(authKv, t.space, { endpoint, instanceId: t.instanceId });
  const ctx = await contractStoreContext(nc, t.space);
  for (const value of [...contract.artifactValues(), cluster.document, cluster.manifest])
    await publishContractArtifact(ctx, contractArtifactCanonicalBytes(value));
  const prior = await fence.observe();
  if (prior === null)
    await provisionEndpointGateOpen(authKv, { endpoint, instanceId: t.instanceId, principal: principalKey(DEV_OWNER, t.serveIdentity.id).key });
  else if (prior.state === "frozen" && prior.op.executor)
    throw new Error(`${endpoint}/${t.instanceId}: the issuance gate is frozen by an attributed registration (${prior.op.executor.principal}); it is healed before a registration, never resumed by one`);
  else if (prior.state === "frozen")
    // A registration that died holding the freeze (E10): finish THAT op by its recorded id, behind
    // the affirmative holder-gone guard, before this one starts. A fresh op id against a frozen gate
    // would never resume it, and the barrier's freeze CAS would refuse forever.
    await resumeFrozenRegistration(t, authKv, recordsKv, endpoint);
  const spec = { endpoint, owner: DEV_OWNER, clusterDigests: [cluster.closureDigest], protocol: { v: 1 as const } };
  const step = t.store ? await brokerRevocationForDaemonEndpoint(t, t.store, endpoint) : {};
  const attributed = step.revokeAtBroker && isRootStore(t.store) ? registrationAttribution(s.executor, spec, () => nc.isClosed(), await recordsStream(nc, t.space)) : undefined;
  const barrier = endpointRegistrationBarrier(authKv, t.space, {
    endpoint, instanceId: t.instanceId, opId,
    evict: makeManagerEndpointHolderEvictor({ space: t.space, servers: t.servers, auth: t.auth, tlsRequired: t.tls, log: t.log, unreachableWaitMs: DELIVERY_ADMIN_BOOT_WAIT_MS }),
    ...step,
    ...(attributed && step.revokeAtBroker ? { attribution: attributed.attribution, revokeAtBroker: (keys: readonly { key: string; at: number; raise?: true }[]) => step.revokeAtBroker!(keys, attributed.beforePublish) } : {}),
  });
  const { processEpoch } = await registerServiceInstance(recordsKv, {
    space: t.space, spec, instanceId: t.instanceId, registrant: { owner: DEV_OWNER }, authority: nameAuthority(endpoint), barrier,
    readClusterArtifact: clusterReader(contract), observeHolderGeneration: (holder) => readEndpointGateGeneration(authKv, { endpoint, instanceId: holder }),
  });
  return processEpoch;
}

/** The open gate's epoch for a re-mint, refusing a gate that is not open or names another principal. */
async function openGateEpoch(t: DaemonEndpointTarget, endpoint: string, fence: ReturnType<typeof serveIssuanceGateKv>): Promise<number> {
  const gate = await fence.observe();
  if (gate === null || gate.state !== "open")
    throw new Error(`${endpoint}/${t.instanceId}: the issuance gate is ${gate?.state ?? "absent"}, so nothing is re-minted; a restart re-registers`);
  if (gate.principal !== principalKey(DEV_OWNER, t.serveIdentity.id).key)
    throw new Error(`${endpoint}/${t.instanceId}: the issuance gate names ${gate.principal}, not the persisted serve principal; nothing is re-minted`);
  return gate.processEpoch;
}

/** Authorize the serve grant at `processEpoch` and mint the serve credential behind the fence. */
async function mintServeInSession(t: DaemonEndpointTarget, contract: DaemonEndpointContract, recordsKv: ExecutorSession["recordsKv"], fence: ReturnType<typeof serveIssuanceGateKv>, processEpoch: number): Promise<Minted> {
  const { endpoint } = contract;
  const readProcessEpoch = async (): Promise<number> => {
    const gate = await fence.observe();
    if (gate === null) throw new Error(`no issuance gate for ${endpoint}/${t.instanceId} after its registration`);
    return gate.processEpoch;
  };
  const grant = await authorizeServeGrant(recordsKv, {
    space: t.space, endpoint, instanceId: t.instanceId, epoch: processEpoch, holder: { owner: DEV_OWNER }, authority: nameAuthority(endpoint),
    readClusterArtifact: clusterReader(contract), readProcessEpoch,
  });
  // Every serve credential is minted on its own fresh user key under the persisted serve principal, so a
  // superseded credential's key can be revoked at the broker without touching its successor's (SPEC 13.1).
  const key = newIdentity();
  const creds = await mintCreds(t.auth, key, "endpoint-serve", { serveIssuance: fence, endpointServe: grant, principal: { owner: DEV_OWNER, actor: t.serveIdentity.id },
    ...(t.serveCredentialTtlSec !== undefined ? { expiresInSeconds: t.serveCredentialTtlSec } : {}) });
  // That key signs this one JWT, so once the broker holds it expired, its revocation is spent (SPEC 13.1).
  const exp = credsClaims(creds).exp;
  if (t.store && exp !== undefined) await recordSingleUseKey(t.store, t.space, key.id, exp);
  return { grant, creds, fingerprint: credentialFingerprint(creds) };
}

/** The contract's own cluster artifacts, by digest. */
function clusterReader(contract: DaemonEndpointContract): (digest: string) => unknown {
  const { cluster } = contract;
  const store = new Map<string, unknown>([[cluster.rootDigest, cluster.document], [cluster.closureDigest, cluster.manifest]]);
  return (digest) => store.get(digest);
}

/** A daemon endpoint's composed broker step: none on a root that retained no system seed. `beforePublish`
 *  runs inside the claim lock before the claim is re-signed, saved or sent. */
export interface DaemonBrokerStep {
  revokeAtBroker?: (keys: readonly { key: string; at: number; raise?: true }[], beforePublish?: () => void) => Promise<void>;
  recoverLegacyKey?: (row: EpServeLedgerRow) => Promise<RecoveredLegacyKey | undefined>;
}

/** The barrier's broker-revocation inputs for a daemon-served endpoint: the stock step, and the recovery of a
 *  pre-upgrade row's key from the retained serve credential bound to that exact row (its digest is the
 *  row's `credentialId`, its subject's principal is the row's holder, its expiry is the row's). A store
 *  without an observer credential cannot prove a single server, so the step refuses there. Every caller that
 *  finishes a daemon-served endpoint's barrier composes this, `cotal manager reconcile-gate` included.
 *
 *  A workstation root no space of which retained the broker's system seed composes no step: its takeovers
 *  complete as they did before broker revocation, evicting the superseded family without refusing it at the
 *  broker, and the reason is logged once per root, endpoint and space (SPEC 13.1).
 *  A missing trust record, a stripped signer, a seed that cannot be trusted, or an unanswered publication an
 *  earlier step left composes the step, which refuses once it has keys to revoke; so does the barrier or
 *  reconciler when the op's cursor already recorded keys for the step. */
export async function brokerRevocationForDaemonEndpoint(t: Pick<DaemonEndpointTarget, "space" | "servers" | "tls" | "auth" | "log">, store: SecretStore, endpoint: string): Promise<DaemonBrokerStep> {
  const composition = store.identity?.kind === "fs" ? { injected: false as const, root: store.identity.root } : { injected: true as const };
  // A refusal here is left to the step, which repeats this check when it has keys to revoke: a registration with
  // nothing superseded is not refused, and the repair reports the refusal as the step's own.
  const unavailable = await brokerRevocationUnavailable(store, t.space).catch(() => undefined);
  if (unavailable) {
    const warned = `${composition.injected ? "" : composition.root}\0${endpoint}\0${t.space}`;
    if (!warnedWithoutStep.has(warned)) {
      warnedWithoutStep.add(warned);
      t.log(`⚠ ${endpoint}: takeovers in space "${t.space}" do not revoke superseded serve credentials at the broker: ${unavailable}. They are evicted as before and stay valid until they expire.`);
    }
    return {};
  }
  return {
    revokeAtBroker: async (keys: readonly { key: string; at: number; raise?: true }[], beforePublish?: () => void) => {
      await brokerRevocationUnavailable(store, t.space); // its refusals name the cause before the topology does
      const observerCreds = await store.get(membershipObserverCredsKey(t.space, composition));
      if (!observerCreds) throw new Error("no membership observer credential is stored for this space, so the broker's topology cannot be proven; nothing was revoked");
      // The caller's keys may repeat one key across rows; the step takes each key once.
      const distinct = [...new Map(keys.map((k) => [k.key, k])).values()];
      await revokeUserKeysAtBroker({ space: t.space, servers: t.servers, tls: t.tls, store, auth: t.auth, observerCreds, log: t.log, ...(beforePublish ? { beforePublish } : {}) }, distinct);
    },
    recoverLegacyKey: async (row: EpServeLedgerRow) => {
      const retained = await store.get(daemonEndpointKey(t.space, endpoint, DAEMON_ENDPOINT_SERVE_CREDS_KIND));
      if (!retained || credentialIdOf(retained) !== row.credentialId) return undefined;
      const claims = credsClaims(retained);
      if (!claims.sub || principalKey(DEV_OWNER, claims.sub).key !== row.holderPrincipal || claims.exp !== row.exp) return undefined;
      // With its issue time, the key is recorded on the row once the broker confirms it revoked (SPEC 13.1).
      return claims.iat !== undefined ? { key: claims.sub, iat: claims.iat } : claims.sub;
    },
  };
}

/** The bucket handle the reconciler takes, without a direct `@nats-io/kv` dependency here. */
type GateKv = Parameters<typeof reconcileEndpointGate>[0]["kv"];

/** Reconcile a frozen registration gate with the reconciler the manager's boot self-heal uses: the
 *  freeze-holder must be affirmatively gone (a CONNZ sweep through the delivery daemon), then the dead
 *  op's own obligation is completed under ITS op id and the gate reopens. Live, unknown and
 *  unestablishable holders, and a freeze under another op kind, stay loud refusals. A concurrent
 *  reconciler that already reopened the gate is not a failure. */
async function resumeFrozenRegistration(t: DaemonEndpointTarget, authKv: GateKv, recordsKv: GateKv, endpoint: string): Promise<void> {
  const key = epgateKey(endpoint, t.instanceId);
  try {
    const report = await reconcileEndpointGate({
      kv: authKv, recordsKv, space: t.space, endpoint, instanceId: t.instanceId,
      probeHolder: makeManagerHolderLivenessProbe({ space: t.space, servers: t.servers, auth: t.auth, tlsRequired: t.tls, log: t.log, unreachableWaitMs: DELIVERY_ADMIN_BOOT_WAIT_MS }),
      evictHolders: makeManagerEndpointHolderEvictor({ space: t.space, servers: t.servers, auth: t.auth, tlsRequired: t.tls, log: t.log, unreachableWaitMs: DELIVERY_ADMIN_BOOT_WAIT_MS }),
      ...(t.store ? await brokerRevocationForDaemonEndpoint(t, t.store, endpoint) : {}),
      log: t.log,
    });
    t.log(`✓ ${endpoint}/${t.instanceId}: a frozen registration was completed and its gate reopened at generation ${report.reopenedAtGeneration}; registering`);
  } catch (e) {
    if (e instanceof GateReconcileRefused && (e.condition === "not-frozen" || e.condition === "raced")) {
      const latest = await authKv.get(key);
      if (latest?.operation === "PUT" && parseEndpointGate(latest.value, key).state === "open") return;
    }
    throw new Error(`${endpoint}/${t.instanceId}: the issuance gate is frozen by an earlier registration that cannot be completed, so nothing registers: ${(e as Error).message}`);
  }
}

/** The frozen op a renewal or bootstrap observed, by id and by the freeze's own revision. */
export interface ObservedFreeze {
  opId: string;
  opToken: number;
  executor?: GateOpExecutor;
}

/** Read the gate once in a short read-only executor session: open, an observed freeze, or something
 *  a renewal does not repair (another op kind, retired, absent). */
export async function observeDaemonEndpointGate(t: RepairTarget, endpoint: string): Promise<{ state: "open" } | { state: "frozen"; freeze: ObservedFreeze } | { state: "other"; detail: string }> {
  return withEndpointServeExecutorSession(sessionArgs(t), { endpoint, instanceId: t.instanceId }, async ({ authKv }) => {
    const key = epgateKey(endpoint, t.instanceId);
    const entry = await authKv.get(key);
    if (!entry || entry.operation !== "PUT") return { state: "other" as const, detail: "absent" };
    const row = parseEndpointGate(entry.value, key);
    if (row.state === "open") return { state: "open" as const };
    if (row.state !== "frozen" || row.op.kind !== "registration") return { state: "other" as const, detail: `${row.state} under a ${row.op.kind} op` };
    const opToken = row.op.repairClaim?.freezeToken ?? entry.revision;
    return { state: "frozen" as const, freeze: { opId: row.op.opId, opToken, ...(row.op.executor ? { executor: row.op.executor } : {}) } };
  });
}

/** Repair an observed attributed freeze in this `eprep_` session (SPEC 13.1): the guarded reconcile,
 *  pinned to the observed op, with this session's executor proving and claiming it. */
async function healInSession(t: RepairTarget, endpoint: string, s: ExecutorSession, observed: ObservedFreeze, repairId: string): Promise<GateReconcileReport> {
  if (!t.store || !isRootStore(t.store))
    throw new Error(`${endpoint}/${t.instanceId}: an attributed freeze is healed only on a root on disk, whose claim lock excludes another push; nothing was written`);
  const step = await brokerRevocationForDaemonEndpoint(t, t.store, endpoint);
  const report = await reconcileAttributedFreeze({
    kv: s.authKv, recordsKv: s.recordsKv, space: t.space, endpoint, instanceId: t.instanceId,
    probeHolder: async () => ({ state: "unestablishable", detail: "an attributed freeze is never repaired on the holder's absence" }),
    evictHolders: makeManagerEndpointHolderEvictor({ space: t.space, servers: t.servers, auth: t.auth, tlsRequired: t.tls, log: t.log, unreachableWaitMs: DELIVERY_ADMIN_BOOT_WAIT_MS }),
    ...step,
    expectedFreeze: { opId: observed.opId, opToken: observed.opToken },
    attributedRepair: attributedRepairFor(t, t.store, s.executor, repairId, await recordsStream(s.nc, t.space)),
    log: t.log,
  });
  t.log(`✓ ${endpoint}/${t.instanceId}: the frozen registration was settled by repair ${repairId}; the gate reopened at generation ${report.reopenedAtGeneration}, epoch ${report.after.processEpoch}`);
  return report;
}

/** Heal an observed attributed freeze and re-mint at the reopened gate, in one `eprep_` session. */
export async function healDaemonEndpointServe(t: DaemonEndpointTarget, contract: DaemonEndpointContract, observed: ObservedFreeze): Promise<Minted> {
  return withDaemonEndpointSession(t, contract, "heal", observed);
}

/** Heal an observed attributed freeze only, closing its `eprep_` session when the gate reopens. */
export async function healDaemonEndpointGate(t: DaemonEndpointTarget, endpoint: string, observed: ObservedFreeze): Promise<void> {
  const { repairId, opts } = repairSession(t);
  await withEndpointServeExecutorSession(sessionArgs(t), { endpoint, instanceId: t.instanceId }, (s) => healInSession(t, endpoint, s, observed, repairId), opts);
}

/** `cotal manager reconcile-gate` on a daemon endpoint: an attributed freeze is repaired as the renewal
 *  heals it, in a fresh `eprep_` session with the daemon TTL. It reopens the gate only; it mints and adopts
 *  nothing, and the next renewal does. `undefined` when the gate is not under an attributed freeze, which
 *  leaves the freeze-holder-gone repair to the caller. */
export async function reconcileAttributedDaemonGate(t: RepairTarget, endpoint: string): Promise<GateReconcileReport | undefined> {
  const gate = await observeDaemonEndpointGate(t, endpoint);
  if (gate.state !== "frozen" || !gate.freeze.executor) return undefined;
  const { repairId, opts } = repairSession(t);
  return withEndpointServeExecutorSession(sessionArgs(t), { endpoint, instanceId: t.instanceId }, (s) => healInSession(t, endpoint, s, gate.freeze, repairId), opts);
}

/** Write `ready` for the instance only when the daemon reported the credential minted here as bound
 *  at the grant's epoch. A report naming another credential (a last-good connection at the same epoch)
 *  writes nothing and throws, so `ready` never stands for a candidate that did not bind. */
export async function writeDaemonEndpointReady(
  t: DaemonEndpointTarget,
  endpoint: string,
  minted: { grant: EpServeGrant; fingerprint: string },
  reported: { epoch: number; credentialFingerprint: string },
): Promise<void> {
  if (reported.epoch !== minted.grant.epoch || reported.credentialFingerprint !== minted.fingerprint)
    throw new Error(`the delivery daemon reports ${endpoint} bound at epoch ${reported.epoch} on another credential, not the one just minted at epoch ${minted.grant.epoch}; ready was not written`);
  await withEndpointServeExecutorSession(sessionArgs(t), { endpoint, instanceId: t.instanceId }, async ({ recordsKv, authKv }) => {
    const fence = serveIssuanceGateKv(authKv, t.space, { endpoint, instanceId: t.instanceId });
    const readProcessEpoch = async (): Promise<number> => {
      const gate = await fence.observe();
      if (gate === null) throw new Error(`no issuance gate for ${endpoint}/${t.instanceId}`);
      return gate.processEpoch;
    };
    await writeServiceStatus(recordsKv, {
      endpoint, instanceId: t.instanceId, epoch: minted.grant.epoch,
      status: { state: SERVICE_READY, epoch: minted.grant.epoch, observedSpecRevision: minted.grant.registrationRevision },
      readProcessEpoch,
    });
  });
}
