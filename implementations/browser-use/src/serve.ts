/**
 * Serving Browser Use sessions as a registered Cotal endpoint, on the path `cotal linear serve`
 * takes. {@link runBrowserUseEndpoint} serves the fixed contract on an already-authorized serve
 * bundle. {@link registerBrowserUseEndpoint} is the local operator setup for a static-auth mesh: it
 * walks the registration path every ordinary endpoint walks (contract-store publish, issuance gate,
 * registration barrier, serve grant, ready status, fenced `endpoint-serve` mint) over one-shot
 * `endpoint-serve-executor` connections, and keeps the space signer inside the operator process for
 * renewal. The signer is never returned, logged, or passed to the runner. User-auth serving uses
 * the remote authority in user-auth-serve.ts and never enters this signer path.
 */
import { credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { drainAndClose } from "@cotal-ai/core";
import { Kvm, type KV } from "@nats-io/kv";
import {
  authorizeServeGrant,
  contractArtifactCanonicalBytes,
  contractStoreContext,
  deregisterServiceInstance,
  DEV_OWNER,
  dialerFor,
  endpointRegistrationBarrier,
  epAuthBucket,
  inspectCredHealth,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  principalKey,
  provisionEndpointGateOpen,
  publishContractArtifact,
  readEndpointGateGeneration,
  recordsBucket,
  registerServiceInstance,
  serveEndpoint,
  serveIssuanceGateKv,
  SERVICE_READY,
  standaloneConnectOpts,
  writeServiceStatus,
  type EpServeGrant,
  type EpServeHandle,
  type Identity,
  type ServiceNameAuthority,
  type SpaceAuth,
} from "@cotal-ai/core";
import { browserUseClusterArtifacts, browserUseCommandDefs, browserUseContractArtifactValues } from "./contract.js";
import type { BrowserUseSessions } from "./sessions.js";

/** A reverse-DNS endpoint name: at least two lowercase labels, as the operator configured it. */
export function assertBrowserUseEndpointName(name: string): string {
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(name) || name.length > 200)
    throw new Error(`"${name}" is not a reverse-DNS endpoint name (for example com.example.browser-use); use a namespace you own`);
  return name;
}

/** An authorized, scoped serve bundle. `creds` returns the CURRENT serve credential and is read on
 *  every (re)connect, so a renewed credential is adopted without re-registering. */
export interface BrowserUseServeBundle {
  servers: string;
  space: string;
  tls: boolean;
  identity: Identity;
  grant: EpServeGrant;
  creds: () => string;
}

export interface BrowserUseEndpointHandle {
  readonly endpoint: string;
  readonly instanceId: string;
  readonly epoch: number;
  /** Stop serving within `graceMs`, then stop every browser the sessions opened. Resolves to that count. */
  stop(graceMs?: number): Promise<number>;
  /** Resolves when the serve connection closes for good. */
  closed: Promise<Error | undefined>;
}

function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms).unref())]);
}

/** Serve the fixed Browser Use contract on an authorized bundle. */
export async function runBrowserUseEndpoint(bundle: BrowserUseServeBundle, sessions: BrowserUseSessions): Promise<BrowserUseEndpointHandle> {
  const enc = new TextEncoder();
  const nc: NatsConnection = await dialerFor(bundle.servers)({
    servers: bundle.servers,
    ...(bundle.tls ? { tls: {} } : {}),
    authenticator: (nonce?: string) => credsAuthenticator(enc.encode(bundle.creds()))(nonce),
    inboxPrefix: `_INBOX_${bundle.identity.id}`,
    maxReconnectAttempts: -1,
  });
  let handle: EpServeHandle;
  try {
    handle = serveEndpoint(nc, bundle.space, bundle.grant, browserUseCommandDefs(sessions), { public: true });
  } catch (e) {
    await drainAndClose(nc);
    throw e;
  }
  return {
    endpoint: bundle.grant.endpoint,
    instanceId: bundle.grant.instanceId,
    epoch: bundle.grant.epoch,
    closed: nc.closed().then((e) => e ?? undefined),
    async stop(graceMs = 10_000) {
      await within(handle.stop(), graceMs);
      const stopped = await sessions.shutdown();
      await drainAndClose(nc, graceMs);
      return stopped;
    },
  };
}

export interface BrowserUseRegistration {
  bundle: BrowserUseServeBundle;
  /** Re-mint the serve credential through the same fenced issuance. */
  renew(): Promise<string>;
  /** Remove this instance's service record. The issuance gate stays, as for every endpoint. */
  deregister(): Promise<void>;
}

/**
 * Register `endpoint` as a fresh instance on a static-auth mesh and mint its serve credential.
 * `auth` is the operator's own space authority; it stays in this closure for renewal and
 * deregistration and is never placed in the returned bundle.
 */
export async function registerBrowserUseEndpoint(opts: {
  auth: SpaceAuth;
  servers: string;
  space: string;
  tls: boolean;
  endpoint: string;
}): Promise<BrowserUseRegistration> {
  const { auth, servers, space, tls } = opts;
  if (auth.space !== space) throw new Error(`the space authority is for "${auth.space}", not "${space}"`);
  const endpoint = assertBrowserUseEndpointName(opts.endpoint);
  const instanceId = mintLifecycleUid();
  const opId = mintLifecycleUid();
  const identity = newIdentity();
  const artifacts = browserUseClusterArtifacts();
  const store = new Map<string, unknown>([[artifacts.rootDigest, artifacts.document], [artifacts.closureDigest, artifacts.manifest]]);
  const readClusterArtifact = (digest: string): unknown => store.get(digest);
  // Operator configuration is the trusted source: this name, for the local owner, and nothing else.
  const authority: ServiceNameAuthority = {
    authorize: (name, owner) => ({ authorized: name === endpoint && owner === DEV_OWNER, revision: 0 }),
  };

  const withExecutor = async <T>(fn: (kv: { recordsKv: KV; authKv: KV; nc: NatsConnection }) => Promise<T>): Promise<T> => {
    const creds = await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint, instanceId } });
    const nc = await dialerFor(servers)({ servers, ...standaloneConnectOpts({ creds, tls }), maxReconnectAttempts: 0 });
    try {
      const kvm = new Kvm(nc);
      return await fn({ recordsKv: await kvm.open(recordsBucket(space)), authKv: await kvm.open(epAuthBucket(space)), nc });
    } finally {
      await drainAndClose(nc);
    }
  };
  const fenceOf = (authKv: KV) => serveIssuanceGateKv(authKv, space, { endpoint, instanceId });
  const epochOf = (authKv: KV) => async (): Promise<number> => {
    const g = await fenceOf(authKv).observe();
    if (g === null) throw new Error(`no issuance gate for ${endpoint}/${instanceId}`);
    return g.processEpoch;
  };

  const { grant, creds: first } = await withExecutor(async ({ recordsKv, authKv, nc }) => {
    const storeCtx = await contractStoreContext(nc, space);
    for (const value of [...browserUseContractArtifactValues(), artifacts.document, artifacts.manifest])
      await publishContractArtifact(storeCtx, contractArtifactCanonicalBytes(value));
    await provisionEndpointGateOpen(authKv, { endpoint, instanceId, principal: principalKey(DEV_OWNER, identity.id).key });
    // A fresh instance has an empty credential family, so the barrier has nothing to evict.
    const barrier = endpointRegistrationBarrier(authKv, space, { endpoint, instanceId, opId });
    const spec = { endpoint, owner: DEV_OWNER, clusterDigests: [artifacts.closureDigest], protocol: { v: 1 as const } };
    const { registrationRevision } = await registerServiceInstance(recordsKv, {
      space, spec, instanceId, registrant: { owner: DEV_OWNER }, authority, barrier, readClusterArtifact,
      observeHolderGeneration: (holder) => readEndpointGateGeneration(authKv, { endpoint, instanceId: holder }),
    });
    // The record exists from here on. A failure in any later step takes it back down before the
    // error is reported, so a start that never reaches serving leaves no advertised instance; when
    // the rollback itself fails, the error says so instead of claiming a clean refusal.
    try {
      const fence = fenceOf(authKv);
      const observed = await fence.observe();
      if (observed === null) throw new Error(`the issuance gate for ${endpoint}/${instanceId} vanished after registration`);
      const grant = await authorizeServeGrant(recordsKv, {
        space, endpoint, instanceId, epoch: observed.processEpoch, holder: { owner: DEV_OWNER }, authority, readClusterArtifact,
        readProcessEpoch: epochOf(authKv),
      });
      await writeServiceStatus(recordsKv, {
        endpoint, instanceId, epoch: observed.processEpoch,
        status: { state: SERVICE_READY, epoch: observed.processEpoch, observedSpecRevision: registrationRevision },
        readProcessEpoch: epochOf(authKv),
      });
      const creds = await mintCreds(auth, identity, "endpoint-serve", { serveIssuance: fence, endpointServe: grant });
      return { grant, creds };
    } catch (e) {
      const why = (e as Error).message;
      try {
        await deregisterServiceInstance(recordsKv, { endpoint, instanceId, observeGeneration: () => readEndpointGateGeneration(authKv, { endpoint, instanceId }) });
      } catch (d) {
        throw new Error(`${why}; the service record for ${endpoint}/${instanceId} could not be removed afterwards (${(d as Error).message}) and still advertises an instance nobody serves`);
      }
      throw new Error(`${why}; the service record for ${endpoint}/${instanceId} was removed again`);
    }
  });

  let current = first;
  const renew = async (): Promise<string> => {
    current = await withExecutor(({ authKv }) => mintCreds(auth, identity, "endpoint-serve", { serveIssuance: fenceOf(authKv), endpointServe: grant }));
    return current;
  };
  const deregister = async (): Promise<void> => {
    await withExecutor(async ({ recordsKv, authKv }) => {
      await deregisterServiceInstance(recordsKv, { endpoint, instanceId, observeGeneration: () => readEndpointGateGeneration(authKv, { endpoint, instanceId }) });
    });
  };
  return { bundle: { servers, space, tls, identity, grant, creds: () => current }, renew, deregister };
}

/** Milliseconds until a credential reaches 75% of its remaining lifetime, or undefined when it is
 *  unbounded. */
export function renewalDelayMs(creds: string, nowMs = Date.now()): number | undefined {
  const exp = inspectCredHealth(creds).exp;
  if (exp === undefined) return undefined;
  return Math.max(1_000, Math.floor((exp * 1000 - nowMs) * 0.75));
}
