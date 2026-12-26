import { setTimeout as delay } from "node:timers/promises";
import { Kvm } from "@nats-io/kv";
import { AuthorizationError, ConnectionError, TimeoutError, UserAuthenticationExpiredError, type NatsConnection } from "@nats-io/transport-node";
import {
  accountFromCreds,
  credsClaims,
  contractArtifactCanonicalBytes,
  contractArtifactDigestHex,
  contractRefToHex,
  contractStoreContext,
  dialerFor,
  endpointRegistrationBarrier,
  epAuthBucket,
  EpEnvelopeError,
  fetchContractArtifact,
  foreignSlotHeldFrom,
  GovernanceSlotCasLost,
  principalKey,
  provisionEndpointGateOpen,
  publishContractArtifact,
  readEndpointGateGeneration,
  rejectionText,
  recordsBucket,
  registerServingInstance,
  serveIssuanceGateKv,
  standaloneConnectOpts,
  unansweredDial,
  type EpServeGrant,
} from "@cotal-ai/core";
import { MANAGER_ENDPOINT, managerAuthorityContractSource, managerClusterArtifacts } from "./manager-service-contract.js";
import { logCredentialHistory, registrationProgress, watchFamilyRead } from "./registration-progress.js";
import { managerFamilyCopyFile } from "./family-copy-file.js";

function brokerDialFailed(error: unknown, server: string): boolean {
  if (unansweredDial(error)) return true;
  const cause = error instanceof ConnectionError ? error.cause : error;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EHOSTDOWN|ENOTFOUND|EAI_AGAIN)$/.test(code ?? "") ||
    (error instanceof ConnectionError && (/^wss?:\/\//i.test(server.trim()) || error.message === "error connecting - node provided an undefined error"));
}

async function registerAfterContention<T>(register: () => Promise<T>, deadline: number): Promise<T> {
  for (let retries = 0; ; retries++) {
    try {
      return await register();
    } catch (error) {
      // A fresh attempt re-reads the governance head and validates the registration under its gate.
      if (!(error instanceof GovernanceSlotCasLost) && foreignSlotHeldFrom(error)?.condition !== "in-flight") throw error;
      const wait = Math.random() * Math.min(15_000, 250 * 2 ** retries);
      if (Date.now() + wait >= deadline) throw error;
      await delay(wait);
      if (Date.now() >= deadline) throw error;
    }
  }
}

/** After this long, a batch of contract reads that times out is not asked again, and a connection that was left is not dialed
 *  anew. An attempt already under way still ends by its own timeout. That leaves room before the background service stops a
 *  start that reports nothing new for 90 seconds. */
const RECONNECT_MS = 60_000;

/** How often one start leaves a connection on which the credential rows crawl. A link that is slow on every connection
 *  finishes on the last one. */
const SLOW_READ_REDIALS = 3;

/** The contracts read so far, over every connection of one start: `verified` counts whole batches, `since` is when the batch
 *  after them began, and `failure` is how its reads ended on the last connection it was asked on. */
type ContractProgress = { readonly read: Set<string>; verified: number; since?: number; failure?: unknown };

const inTime = (since: number | undefined): boolean => since !== undefined && Date.now() - since < RECONNECT_MS;

const unanswered = (error: unknown): boolean => error instanceof EpEnvelopeError && error.cause instanceof TimeoutError;

/** A new connection did not come about: no answer in time, a refused or lost connection, a host name that can't be looked up,
 *  any failure to open a WebSocket, or a broker that closed it because the sign-in on it took too long to arrive. */
const unopened = (error: unknown, server: string): boolean =>
  brokerDialFailed(error, server) || (error instanceof AuthorizationError && /authentication timeout/i.test(error.message));

/** The stores a registration reads and writes, over one connection. */
async function openStores(nc: NatsConnection, space: string) {
  const kvm = new Kvm(nc);
  return { recordsKv: await kvm.open(recordsBucket(space)), authKv: await kvm.open(epAuthBucket(space)), store: await contractStoreContext(nc, space) };
}

async function verifyContractArtifacts(
  store: Awaited<ReturnType<typeof contractStoreContext>>,
  all: Parameters<typeof contractArtifactCanonicalBytes>[0][],
  progress: ContractProgress,
): Promise<void> {
  // A restart usually finds the same immutable artifacts. Read and verify them instead of
  // spending a failed create before each read. Publish only on an observed miss, using the
  // same create-only fence in case another Manager publishes the artifact first.
  while (progress.verified < all.length) {
    // The time of a batch can run out while a new connection opens. It is then not asked again.
    if (progress.failure !== undefined && !inTime(progress.since)) throw progress.failure;
    progress.since ??= Date.now();
    // Settle all work in the batch before closing a failed connection.
    const results = await Promise.allSettled(all.slice(progress.verified, progress.verified + 32).map(async value => {
      const bytes = contractArtifactCanonicalBytes(value);
      const digestHex = contractArtifactDigestHex(bytes);
      if (progress.read.has(digestHex)) return;
      if (await fetchContractArtifact(store, digestHex) === undefined)
        await publishContractArtifact(store, bytes);
      progress.read.add(digestHex);
    }));
    // A failure that asking again cannot change ends the start, also beside reads that only got no answer.
    const failed = results.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
    if (failed.length) throw failed.find(error => !unanswered(error)) ?? failed[0];
    progress.since = progress.failure = undefined;
    progress.verified += results.length;
    console.error(`manager registration: verified ${progress.verified} of ${all.length} contract artifacts`);
  }
}

type Evict = (holders: readonly string[]) => Promise<boolean[]>;

/** The host's eviction for the registration's barrier. `refused` keeps what the host refused, and `verified` the holders it proved gone. */
function hostEviction(evict: Evict, verified: Set<string>, refused: (error: unknown) => void): Evict {
  return async holders => {
    try {
      const gone = await evict(holders);
      if (gone.length !== holders.length || holders.some((_, i) => gone[i] !== true))
        refused(new Error("host eviction did not verify every requested holder"));
      if (gone.length === holders.length) {
        const before = verified.size;
        for (const [index, holder] of holders.entries()) if (gone[index] === true) verified.add(holder);
        if (verified.size > before) console.error(`manager registration: verified eviction for ${verified.size} superseded holders`);
      }
      // Core still records successful verdicts before reporting any unverified holders.
      return gone;
    } catch (error) {
      refused(error);
      throw error;
    }
  };
}

/**
 * Run registration with host-issued prepare authority, scoped to one manager instance. Fresh
 * prepare authority can resume the same frozen operation after the broker expires its executor.
 */
export async function registerRemoteManagerAuthority(args: {
  space: string;
  server: string;
  owner: string;
  instanceId: string;
  serveActor: string;
  prepareCreds: string;
  /** Reissue prepare authority for the same lifecycle and held executor nkey after expiry.
   *  Host refusals propagate. Registration resumes its existing frozen operation. */
  refreshPrepareCreds?: () => Promise<string>;
  /** Whether the registered broker REQUIRES TLS, carried from the mesh record rather than decided
   *  here. A participant reaches its host through whatever the record says, so this can be a
   *  `wss://` edge; hardcoding `false` would send the prepare credential to it in the clear. */
  tlsRequired: boolean;
  onBrokerUnavailable?: () => Promise<void>;
  evict: (principals: readonly string[]) => Promise<boolean[]>;
  /** Host-side guarded repair for a foreign manager slot holder, used once before a retry. */
  reconcileForeignRegistration?: (instanceId: string) => Promise<void>;
  /** Fields the registration's first status carries, such as the session anchors. */
  status?: Parameters<typeof registerServingInstance>[1]["status"];
  workspaceRoot?: string;
}): Promise<{ registrationRevision: number; processEpoch: number; serveGrant: EpServeGrant }> {
  let prepareCreds = args.prepareCreds;
  const identity = credsClaims(prepareCreds).sub;
  const account = accountFromCreds(prepareCreds);
  let contentionDeadline: number | undefined;
  const contracts: ContractProgress = { read: new Set(), verified: 0 };
  let slowReads = 0;
  let leftAt: number | undefined;
  const verifiedHolders = new Set<string>();
  const progress = registrationProgress();
  for (;;) {
    const expiry = credsClaims(prepareCreds).exp;
    const refresh = async () => {
      const next = await args.refreshPrepareCreds!();
      const claims = credsClaims(next);
      if (claims.sub !== identity || accountFromCreds(next) !== account)
        throw new Error("manager registration prepare refresh must keep the same account and executor identity");
      if (typeof claims.exp !== "number" || claims.exp <= (expiry ?? 0) || claims.exp * 1000 <= Date.now())
        throw new Error("manager registration prepare refresh must advance the executor expiry");
      prepareCreds = next;
      console.error(`manager registration: executor expired; resuming operation ${args.instanceId} with fresh scoped authority`);
    };
    if (args.refreshPrepareCreds && expiry !== undefined && expiry * 1000 <= Date.now()) {
      await refresh();
      continue;
    }
    let nc: NatsConnection | undefined, opened = false;
    // Host maintenance runs on a separate authority connection. Its refusal must survive even
    // when the prepare connection expires before core can save a partial eviction verdict.
    let maintenanceFailure: { error: unknown } | undefined;
    // A connection can stay silent or crawl while a new one to the same broker is fast: after lost packets, the old one
    // waits longer and longer before it sends again. Reads move to a new connection. The registration resumes its own freeze.
    let left = false;
    const leave = (why: string) => { left = true; leftAt = contracts.since ?? Date.now(); console.error(`manager registration: ${why}; connecting again`); };
    const slowRead = () => {
      if (left || slowReads++ >= SLOW_READ_REDIALS) return;
      leave("the retained credential rows arrive too slowly on this connection");
      void nc?.close().catch(() => {});
    };
    try {
      // Follow the recorded URL, including ws/wss edges, without widening the executor's grants.
      nc = await dialerFor(args.server)({ servers: args.server, ...standaloneConnectOpts({ creds: prepareCreds, tls: args.tlsRequired }), reconnect: false, maxReconnectAttempts: 0 });
      const { recordsKv, authKv, store } = await openStores(nc, args.space);
      opened = true;
      const artifacts = managerClusterArtifacts();
      const all = [...managerAuthorityContractSource().artifacts, artifacts.document, artifacts.manifest];
      console.error(`manager registration: verifying ${all.length} contract artifacts and publishing any that are missing`);
      await verifyContractArtifacts(store, all, contracts);
      console.error("manager registration: contract artifacts verified; acquiring the serving registration");
      const readClusterArtifact = async (digest: string): Promise<unknown> => {
        // Manifest references include sha256:, but the store uses the bare hex digest.
        const bytes = await fetchContractArtifact(store, contractRefToHex(digest));
        return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
      };
      const principal = principalKey(args.owner, args.serveActor).key;
      if ((await serveIssuanceGateKv(authKv, args.space, { endpoint: MANAGER_ENDPOINT, instanceId: args.instanceId }).observe()) === null)
        await provisionEndpointGateOpen(authKv, { endpoint: MANAGER_ENDPOINT, instanceId: args.instanceId, principal });
      const authority = { authorize: (endpoint: string, owner: string) => ({ authorized: endpoint === MANAGER_ENDPOINT && owner === args.owner, revision: 0 }) };
      const barrier = endpointRegistrationBarrier(authKv, args.space, {
        endpoint: MANAGER_ENDPOINT,
        instanceId: args.instanceId,
        opId: args.instanceId,
        onFamilyReadComplete: logCredentialHistory,
        ...(args.workspaceRoot !== undefined ? { familyCopy: managerFamilyCopyFile(args.workspaceRoot, {
          space: args.space, endpoint: MANAGER_ENDPOINT, instanceId: args.instanceId,
        }, true) } : {}),
        evict: hostEviction(args.evict, verifiedHolders, error => { maintenanceFailure = { error }; }),
      });
      const register = () => registerServingInstance(recordsKv, {
        space: args.space,
        spec: { endpoint: MANAGER_ENDPOINT, owner: args.owner, clusterDigests: [artifacts.closureDigest], protocol: { v: 1 } },
        instanceId: args.instanceId,
        registrant: { owner: args.owner },
        authority,
        barrier: { ...barrier, ...progress,
          enumerate: report => watchFamilyRead(row => barrier.enumerate(read => { report?.(read); row(read); }), slowRead) },
        readClusterArtifact,
        // A foreign slot is reclaimed only after its gate provably reopens past the slot stamp.
        observeHolderGeneration: (holderInstanceId) =>
          readEndpointGateGeneration(authKv, { endpoint: MANAGER_ENDPOINT, instanceId: holderInstanceId }),
        ...(args.status !== undefined ? { status: args.status } : {}),
      });
      let registered: Awaited<ReturnType<typeof register>>;
      try {
        contentionDeadline ??= Date.now() + 15_000;
        registered = await registerAfterContention(register, Math.min(contentionDeadline, (expiry ?? Infinity) * 1000));
      } catch (error) {
        // Only a holder still at the slot stamp needs guarded host reconciliation.
        const held = foreignSlotHeldFrom(error);
        if (held?.condition !== "in-flight" || !args.reconcileForeignRegistration) throw error;
        try {
          await args.reconcileForeignRegistration(held.holderInstanceId);
        } catch (error) {
          maintenanceFailure = { error };
          throw error;
        }
        registered = await register();
      }
      const { registrationRevision, processEpoch, grant } = registered;
      return { registrationRevision, processEpoch, serveGrant: grant };
    } catch (error) {
      if (maintenanceFailure) throw maintenanceFailure.error;
      if (unanswered(error) && inTime(contracts.since)) { contracts.failure = error; leave("contract reads got no answer in time"); }
      // While the path itself is down, the connection after one that was left fails too.
      if (!opened && unopened(error, args.server) && inTime(leftAt)) {
        await delay(1_000);
        left = inTime(leftAt);
        if (left) console.error("manager registration: the new connection failed; trying again");
      }
      if (!nc && !left && brokerDialFailed(error, args.server)) await args.onBrokerUnavailable?.();
      if (left) { contentionDeadline = undefined; continue; }
      // Retry only an authentication-expiry error or an elapsed credential on a closed connection.
      // Completed row CASes and verified-holder progress belong to the same freeze.
      // Some transports close without retaining the broker's expiry error. In that case require
      // both the executor's elapsed expiry and a closed-connection refusal, never a barrier refusal.
      const expired = error instanceof UserAuthenticationExpiredError || (nc?.isClosed() && (
        await nc.closed() instanceof UserAuthenticationExpiredError
        || (expiry !== undefined && expiry * 1000 <= Date.now()
          && /connection closed|closed connection/i.test(rejectionText(error)))
      ));
      if (!args.refreshPrepareCreds || !expired) throw error;
      await refresh();
    } finally {
      // This executor serves no inbound work. Every request and revoke batch has settled, so
      // close directly rather than draining through a PING that expiry can leave unanswered.
      // A connection that was left may not finish closing, so the next one does not wait for it.
      const closed = nc?.close();
      if (left) closed?.catch(() => {});
      else await closed;
    }
  }
}
