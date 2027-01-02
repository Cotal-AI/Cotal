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
  ARTIFACTS_ENDPOINT, authorizeServeGrant, contractArtifactCanonicalBytes, contractStoreContext, removeExpiredArtifactsRows,
  DEV_OWNER, endpointRegistrationBarrier, epgateKey, GateReconcileRefused, mintCreds, mintLifecycleUid, newIdentity, parseEndpointGate, reconcileEndpointGate,
  principalKey, provisionEndpointGateOpen, publishContractArtifact, readEndpointGateGeneration,
  ARTIFACTS_SERVE_DEADLINE_MARGIN_SECONDS, initializeArtifactsServeDeadline, markArtifactsDeadlineGate, readArtifactsServeDeadline, STANDING_RENEWABLE_TTL_SEC,
  registerServiceInstance, serveIssuanceGateKv, SERVICE_READY, withEndpointServeExecutorSession,
  writeServiceStatus, jwtFromCreds, credentialIdOf, credsClaims, AccountClaimRefused, decodeNatsJwt, idFromCreds, retireRequestReader, retireRequestReaders,
  type ArtifactsServeDeadline, type EpServeLedgerRow, type RequestAccountAuth, type SecretStore,
  type ClusterDocument, type ContractClosureManifest, type EpServeGrant, type Identity,
  type ServiceNameAuthority, type SpaceAuth,
} from "@cotal-ai/core";
import { DELIVERY_ADMIN_BOOT_WAIT_MS, makeManagerEndpointHolderEvictor, withScopedEndpoint } from "./endpoint-evict.js";
import { makeManagerHolderLivenessProbe } from "./holder-liveness.js";
import { brokerRevocationUnavailable, recordSingleUseKey, revokeUserKeysAtBroker, singleUseKeyRelease, updateAccountClaims, type BrokerRevocationTarget } from "./broker-revocation.js";
import { requestAccountFor, saveRequestAccount } from "./request-account.js";
import { membershipObserverCredsKey } from "./space-segmentation.js";
import { daemonEndpointKey, DAEMON_ENDPOINT_REQUEST_CREDS_KIND, DAEMON_ENDPOINT_SERVE_CREDS_KIND } from "./daemon-endpoint-material.js";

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
  /** Optional requested lifetime in seconds. A stored artifacts deadline can only shorten it. */
  lifetimeSeconds?: number;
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
}

/** The SHA-256 of a credential's user JWT, hex: the token a daemon's `serveState` reports. */
export function credentialFingerprint(creds: string): string {
  const jwt = jwtFromCreds(creds);
  if (!jwt) throw new Error("credentialFingerprint: no NATS user JWT in the credential");
  return createHash("sha256").update(jwt).digest("hex");
}

/** The executor session arguments for this endpoint instance. */
const sessionArgs = (t: DaemonEndpointTarget) => ({ auth: t.auth, servers: t.servers, space: t.space, tls: t.tls === true });

/** The core-name authority: the signer holder authorizes exactly this endpoint for exactly
 *  DEV_OWNER, never a general authority (the `manager` rule). */
function nameAuthority(endpoint: string): ServiceNameAuthority {
  return { authorize: (name, owner) => ({ authorized: name === endpoint && owner === DEV_OWNER, revision: 0 }) };
}

/** The serving deadline a host sets with a mint. A number may come without `expectedRevision`: it then replaces the deadline that
 *  the mint itself reads, and never an earlier one. Clearing the deadline needs the revision that the host read. A write of
 *  another host in between is refused either way. */
export type ArtifactsDeadlineChange = { serveUntil: ArtifactsServeDeadline; expectedRevision: number } | { serveUntil: number; expectedRevision?: undefined };

/** Register and mint the serve credential behind the fence (a takeover on restart). Returns the grant at
 *  the committed epoch and the minted serve credential. With `change` the first credential already ends at that
 *  deadline, and a registration is possible whose stored deadline has passed. */
export async function registerDaemonEndpoint(t: DaemonEndpointTarget, contract: DaemonEndpointContract,
  change?: ArtifactsDeadlineChange): Promise<{ grant: EpServeGrant; creds: string; fingerprint: string }> {
  if (change) await assertDeadlineChange(t, contract, change);
  return withDaemonEndpointSession(t, contract, "register", change);
}

/** Re-mint the serve credential for the SAME registration at the CURRENT epoch (renewal): no barrier, no
 *  epoch advance. The fence still refuses unless the gate is open at the grant's epoch and revisions. */
export async function remintDaemonEndpointServe(t: DaemonEndpointTarget, contract: DaemonEndpointContract): Promise<{ grant: EpServeGrant; creds: string; fingerprint: string }> {
  return withDaemonEndpointSession(t, contract, "remint");
}

/** Host-only policy change and mint. Requires the space data-account signer, not a serving or
 *  renewal-only credential. Stop older registering processes before first activation: the
 *  compatibility marker denies old software at this gate, not at an unrelated new instance. */
export async function remintDaemonEndpointServeWithDeadline(t: DaemonEndpointTarget, contract: DaemonEndpointContract,
  input: ArtifactsDeadlineChange): Promise<{ grant: EpServeGrant; creds: string; fingerprint: string }> {
  await assertDeadlineChange(t, contract, input);
  return withDaemonEndpointSession(t, contract, "remint", input);
}

/** Refuse a deadline that cannot be set, or that the delivery lane could not keep for the links it signs. */
async function assertDeadlineChange(t: DaemonEndpointTarget, contract: DaemonEndpointContract, input: ArtifactsDeadlineChange): Promise<void> {
  if (contract.endpoint !== "artifacts") throw new Error("a serving deadline is supported only for artifacts");
  if (!input || (input.serveUntil !== "none" && (!Number.isSafeInteger(input.serveUntil) || input.serveUntil - ARTIFACTS_SERVE_DEADLINE_MARGIN_SECONDS <= Math.floor(Date.now() / 1000))))
    throw new Error(`the artifacts deadline must be a whole Unix second more than ${ARTIFACTS_SERVE_DEADLINE_MARGIN_SECONDS} seconds from now, or explicit none; no deadline moved`);
  if (input.expectedRevision !== undefined && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0))
    throw new Error("the artifacts deadline's expected revision must be a whole number from 0; no deadline moved");
  if (input.serveUntil === "none" && input.expectedRevision === undefined)
    throw new Error("clearing the artifacts deadline requires the revision that was read; no deadline moved");
  if (input.serveUntil !== "none") {
    const proof = await withScopedEndpoint({ space: t.space, servers: t.servers, auth: t.auth, tlsRequired: t.tls },
      "endpoint-evictor", "artifacts-deadline-probe", ep => ep.requestDeliveryAdmin("serveState", { endpoint: "artifacts" }, 5_000))
      .catch((e: Error) => ({ ok: false as const, error: e.message }));
    if (!proof.ok) throw new Error(`the delivery lane did not say whether it can end signed artifact links: ${proof.error}; no deadline moved`);
    const bounded = (proof.data as { signedLinkDeadlines?: unknown } | undefined)?.signedLinkDeadlines;
    if (bounded === false) throw new Error("the store this space serves from cannot end a signed artifact link at a set time; no deadline moved");
    if (bounded !== true) throw new Error("the delivery lane needs a Cotal version with signed artifact link deadlines; no deadline moved");
  }
}

async function withDaemonEndpointSession(t: DaemonEndpointTarget, contract: DaemonEndpointContract, mode: "register" | "remint",
  change?: ArtifactsDeadlineChange): Promise<{ grant: EpServeGrant; creds: string; fingerprint: string }> {
  const { endpoint, cluster } = contract;
  const store = new Map<string, unknown>([[cluster.rootDigest, cluster.document], [cluster.closureDigest, cluster.manifest]]);
  const readClusterArtifact = (digest: string): unknown => store.get(digest);
  const authority = nameAuthority(endpoint);
  const principal = principalKey(DEV_OWNER, t.serveIdentity.id).key;
  const opId = mintLifecycleUid();
  const ttl = t.lifetimeSeconds ?? STANDING_RENEWABLE_TTL_SEC;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > STANDING_RENEWABLE_TTL_SEC)
    throw new Error("daemon serve lifetime must be a whole number of seconds from 1 through 86400");
  return withEndpointServeExecutorSession(sessionArgs(t), { endpoint, instanceId: t.instanceId,
    ...(change ? { changeArtifactsDeadline: true } : {}) }, async ({ recordsKv, authKv, nc }) => {
    let policy = endpoint === "artifacts" ? await readArtifactsServeDeadline(authKv) : undefined;
    const existing = serveIssuanceGateKv(authKv, t.space, { endpoint, instanceId: t.instanceId });
    const prior = await existing.observe();
    // A restore can precreate the gate before this first local deadline initialization.
    if (endpoint === "artifacts" && mode === "register" && (prior === null || prior.generation === 0) && policy?.revision === 0) {
      policy = await withEndpointServeExecutorSession(sessionArgs(t), { endpoint, instanceId: t.instanceId, changeArtifactsDeadline: true },
        ({ authKv }) => initializeArtifactsServeDeadline(authKv, change?.serveUntil ?? "none"));
    }
    if (change?.expectedRevision !== undefined && change.expectedRevision !== policy?.revision) throw new Error("artifacts serving deadline revision changed");
    if (typeof policy?.serveUntil === "number" && typeof change?.serveUntil === "number" && change.serveUntil < policy.serveUntil)
      throw new Error("cannot shorten a stored deadline over credentials or links already issued");
    const deadline = change?.serveUntil ?? policy?.serveUntil;
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = Math.min(now + ttl, typeof deadline === "number" ? deadline - ARTIFACTS_SERVE_DEADLINE_MARGIN_SECONDS : Infinity);
    if (expiresAt <= now) throw new Error("artifacts serving deadline has passed or is too close to mint");
    const fence = serveIssuanceGateKv(authKv, t.space, { endpoint, instanceId: t.instanceId,
      ...(policy ? { artifactsDeadline: { ...policy, replacement: change?.serveUntil } } : {}) });
    const readProcessEpoch = async (): Promise<number> => {
      const gate = await fence.observe();
      if (gate === null) throw new Error(`no issuance gate for ${endpoint}/${t.instanceId} after its registration`);
      return gate.processEpoch;
    };
    let processEpoch: number;
    if (mode === "register") {
      const ctx = await contractStoreContext(nc, t.space);
      for (const value of [...contract.artifactValues(), cluster.document, cluster.manifest])
        await publishContractArtifact(ctx, contractArtifactCanonicalBytes(value));
      if (prior === null)
        await provisionEndpointGateOpen(authKv, { endpoint, instanceId: t.instanceId, principal });
      else if (prior.state === "frozen")
        // A registration that died holding the freeze (E10): finish THAT op by its recorded id, behind
        // the affirmative holder-gone guard, before this one starts. A fresh op id against a frozen gate
        // would never resume it, and the barrier's freeze CAS would refuse forever.
        await resumeFrozenRegistration(t, authKv, recordsKv, endpoint);
      const barrier = endpointRegistrationBarrier(authKv, t.space, {
        endpoint, instanceId: t.instanceId, opId,
        evict: makeManagerEndpointHolderEvictor({ space: t.space, servers: t.servers, auth: t.auth, tlsRequired: t.tls, log: t.log, unreachableWaitMs: DELIVERY_ADMIN_BOOT_WAIT_MS }),
        ...(t.store ? await brokerRevocationForDaemonEndpoint(t, t.store, endpoint) : {}),
      });
      const spec = { endpoint, owner: DEV_OWNER, clusterDigests: [cluster.closureDigest], protocol: { v: 1 as const } };
      ({ processEpoch } = await registerServiceInstance(recordsKv, {
        space: t.space, spec, instanceId: t.instanceId, registrant: { owner: DEV_OWNER }, authority, barrier, readClusterArtifact,
        observeHolderGeneration: (holder) => readEndpointGateGeneration(authKv, { endpoint, instanceId: holder }),
      }));
    } else {
      const gate = await fence.observe();
      if (gate === null || gate.state !== "open")
        throw new Error(`${endpoint}/${t.instanceId}: the issuance gate is ${gate?.state ?? "absent"}, so nothing is re-minted; a restart re-registers`);
      if (gate.principal !== principal)
        throw new Error(`${endpoint}/${t.instanceId}: the issuance gate names ${gate.principal}, not the persisted serve principal; nothing is re-minted`);
      processEpoch = gate.processEpoch;
    }
    if (typeof deadline === "number") await markArtifactsDeadlineGate(authKv, t.instanceId);
    const grant = await authorizeServeGrant(recordsKv, {
      space: t.space, endpoint, instanceId: t.instanceId, epoch: processEpoch, holder: { owner: DEV_OWNER }, authority, readClusterArtifact, readProcessEpoch,
    });
    // Every serve credential is minted on its own fresh user key under the persisted serve principal, so a
    // superseded credential's key can be revoked at the broker without touching its successor's (SPEC 13.1).
    const key = newIdentity();
    if (expiresAt <= Math.floor(Date.now() / 1000)) throw new Error("daemon serving window elapsed before mint");
    const creds = await mintCreds(t.auth, key, "endpoint-serve", { serveIssuance: fence, endpointServe: grant,
      principal: { owner: DEV_OWNER, actor: t.serveIdentity.id }, expiresAt });
    // That key signs this one JWT, so once the broker holds it expired, its revocation is spent (SPEC 13.1).
    const exp = credsClaims(creds).exp;
    if (t.store && exp !== undefined) await recordSingleUseKey(t.store, t.space, key.id, exp);
    if (endpoint === ARTIFACTS_ENDPOINT) await removeExpiredRows(t, authKv);
    return { grant, creds, fingerprint: credentialFingerprint(creds) };
  });
}

/** Remove what earlier mints of the artifacts endpoint left and nothing needs any more (SPEC 13.1). Without a store nothing
 *  goes, since the key records that say so are in it. The new credential is already recorded, so a failure here is reported
 *  and left to the next mint. */
async function removeExpiredRows(t: DaemonEndpointTarget, authKv: GateKv): Promise<void> {
  const { store, space, auth } = t;
  if (!store) return;
  let release: ((key: string) => Promise<boolean>) | undefined;
  try {
    await removeExpiredArtifactsRows(authKv, t.instanceId, async (key) => (release ??= await singleUseKeyRelease({ space, store, auth }))(key));
  } catch (e) {
    t.log(`⚠ ${ARTIFACTS_ENDPOINT}: expired credential rows of space "${space}" were not removed: ${(e as Error).message}. The next credential tries again.`);
  }
}

type ClaimTarget = Pick<DaemonEndpointTarget, "space" | "servers" | "tls" | "auth" | "log">;

/** What a step that publishes the space's account claims works on. */
async function claimTarget(t: ClaimTarget, store: SecretStore): Promise<BrokerRevocationTarget> {
  const composition = store.identity?.kind === "fs" ? { injected: false as const, root: store.identity.root } : { injected: true as const };
  const observerCreds = await store.get(membershipObserverCredsKey(t.space, composition));
  if (!observerCreds) throw new Error("no membership observer credential is stored for this space, so the broker's topology cannot be proven; nothing was revoked");
  return { space: t.space, servers: t.servers, tls: t.tls, store, auth: t.auth, observerCreds, log: t.log };
}

/** Have the running broker take the space's request account, and end every request reader minted before (SPEC
 *  13.2): what a registration does before it mints the reader its daemon gets. The account is made on first use.
 *
 *  A broker takes a pushed account only when it resolves accounts from its directory, or knows the account
 *  already. Otherwise it learns of it at its next start, for which the account is saved here, and this refuses.
 *  It refuses too when the broker did not confirm that the earlier readers ended. */
export async function renewRequestAccount(t: ClaimTarget, store: SecretStore, endpoint?: string): Promise<RequestAccountAuth> {
  const restart = `the broker does not know the request account of space "${t.space}"; it is saved now, so the broker loads it at its next start: \`cotal down\`, then \`cotal up\` with the same --serve`;
  let requests: RequestAccountAuth | undefined;
  try {
    await updateAccountClaims(await claimTarget(t, store), async (current) => {
      const made = await requestAccountFor(store, current, endpoint);
      while ((decodeNatsJwt<{ iat?: number }>(made.requests.account.jwt).iat ?? 0) >= Math.floor(Date.now() / 1000)) await new Promise((r) => setTimeout(r, 100));
      const previousKey = endpoint === undefined ? undefined : daemonEndpointKey(t.space, endpoint, DAEMON_ENDPOINT_REQUEST_CREDS_KIND);
      const previous = previousKey === undefined ? undefined : await store.get(previousKey);
      const now = Math.floor(Date.now() / 1000);
      requests = endpoint === undefined || made.requests.endpoints.length === 1
        ? await retireRequestReaders(current, made.requests, now)
        : previous === undefined ? made.requests : await retireRequestReader(current, made.requests, idFromCreds(previous), now);
      await saveRequestAccount(store, requests);
      return { jwt: made.jwt, first: [{ pub: requests.account.pub, jwt: requests.account.jwt }] };
    });
  } catch (e) {
    throw e instanceof AccountClaimRefused && e.account === requests?.account.pub ? new Error(restart, { cause: e }) : e;
  }
  return requests!;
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
export async function brokerRevocationForDaemonEndpoint(t: ClaimTarget, store: SecretStore, endpoint: string) {
  // A refusal here is left to the step, which repeats this check when it has keys to revoke: a registration with
  // nothing superseded is not refused, and the repair reports the refusal as the step's own.
  const unavailable = await brokerRevocationUnavailable(store, t.space).catch(() => undefined);
  if (unavailable) {
    const warned = `${store.identity?.kind === "fs" ? store.identity.root : ""}\0${endpoint}\0${t.space}`;
    if (!warnedWithoutStep.has(warned)) {
      warnedWithoutStep.add(warned);
      t.log(`⚠ ${endpoint}: takeovers in space "${t.space}" do not revoke superseded serve credentials at the broker: ${unavailable}. They are evicted as before and stay valid until they expire.`);
    }
    return {};
  }
  return {
    revokeAtBroker: async (keys: readonly { key: string; at: number; raise?: true }[]) => {
      await brokerRevocationUnavailable(store, t.space); // its refusals name the cause before the topology does
      await revokeUserKeysAtBroker(await claimTarget(t, store), keys);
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
