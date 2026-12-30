import { Kvm } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";
import { ClosedConnectionError, RequestError } from "@nats-io/transport-node";
import {
  CotalEndpoint, DEV_OWNER, EpEnvelopeError, REGISTRY_ENDPOINT, SERVICE_EXITED, SERVICE_READY,
  authorizeServeGrant, epAuthBucket, mintCreds, newIdentity, principalKey, recordsBucket,
  registerServiceInstance, registryClusterArtifacts, registryContractArtifactValues, serveIssuanceGateKv,
  writeServiceStatus, type RegistryService, type RegistryServiceHandle, type RegistryServiceInputs, type SecretStore,
} from "@cotal-ai/core";
import { openAuthorityClient, registrationExecutorGrants, type AuthorityClient, type AuthorityClientOpts } from "./authority-client.js";
import { makeDeliveryAdminHolderEvictor } from "./barrier-evict.js";
import type { DiscoveryState } from "./discovery-decision.js";
import { makeDeliveryAdminPrincipalOracle } from "./plane-claim.js";
import { claimRegistryIdentity } from "./registry-state.js";
import { contractArtifactReader, registerSelfAuthorizedInstance, selfNameAuthority } from "./service-registration.js";
import { dataAccountAuth, type ServiceKeys } from "./store.js";

/** How long the close waits for an executor whose request was just rejected to finish closing. */
const EXECUTOR_CLOSE_SETTLE_MS = 1_000;

/** Write EXITED for a stopping registry. A write lost with its own executor may or may not have reached
 *  the broker, so it is logged as unconfirmed and not rethrown. Any other failure is rethrown unchanged,
 *  whatever happens to the connection afterwards. */
async function publishExited(write: (state: string) => Promise<void>, executor: AuthorityClient | undefined, ended: () => boolean, log: (line: string) => void): Promise<void> {
  try { await write(SERVICE_EXITED); }
  catch (error) {
    // Two loss shapes only, in nats-core 3.5.0: the connection was already closed when the write was
    // sent, or the request was rejected by that connection's own close, whose RequestError becomes the
    // cause (muxsubscription.js:76-80, request.js:263-276). A permission denial, no-responders or any
    // cause type this client does not produce today is not a loss and is rethrown.
    const loss = error instanceof ClosedConnectionError || (error instanceof RequestError && error.cause instanceof RequestError);
    if (!loss || !executor) throw error;
    // nats-core rejects the requests a connection held just before its terminal close resolves.
    let settle: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([executor.closeClass, new Promise((r) => { settle = setTimeout(r, EXECUTOR_CLOSE_SETTLE_MS); })]); }
    finally { clearTimeout(settle); }
    if (!ended()) throw error;
    log("registry: the exited status is unconfirmed because the registration connection closed during the stop");
  }
}

/** Register the registry's serving instance over its executor, reconciling a held gate through the
 *  delivery oracle and evictor. `available` is checked around every oracle call, so a fence or close
 *  stops a reconciliation in flight. */
async function registerRegistryInstance(executor: AuthorityClient, o: {
  server: string; space: string; dataAccount: ServiceKeys["dataAccount"]; log: (line: string) => void;
  onConnection?: AuthorityClientOpts["onConnection"]; instanceId: string; serveIdentityId: string;
  cluster: ReturnType<typeof registryClusterArtifacts>; artifacts: unknown[]; available: () => void;
}) {
  const { server, space, dataAccount, log, onConnection, available } = o;
  const principalOracle = makeDeliveryAdminPrincipalOracle({ server, space, dataAccount, log, onConnection });
  const evict = makeDeliveryAdminHolderEvictor({ server, space, dataAccount, log, onConnection });
  return await registerSelfAuthorizedInstance(executor.nc, {
    space, endpoint: REGISTRY_ENDPOINT, instanceId: o.instanceId,
    principal: principalKey(DEV_OWNER, o.serveIdentityId).key,
    clusterDigest: o.cluster.closureDigest, artifacts: o.artifacts,
    recovery: {
      probeHolder: async (principal) => {
        available();
        const result = await principalOracle(principal);
        available();
        return { state: result.state, detail: result.note ?? `delivery principal sweep complete=${String(result.sweepComplete)}` };
      },
      evictHolders: async (holders) => {
        available();
        const result = await evict(holders);
        available();
        return result.map((r) => r.verifiedGone);
      },
      log,
    },
  }, registerServiceInstance);
}

type RegistryCustody = { refuse(): void; close(): Promise<void> };

interface RegistryHostOptions {
  server: string;
  space: string;
  store: SecretStore;
  dataAccount: ServiceKeys["dataAccount"];
  implementation: RegistryService;
  signal: AbortSignal;
  log: (line: string) => void;
  onConnection?: AuthorityClientOpts["onConnection"];
  onFailure: (reason: string) => void;
  /** Retain cleanup before startup has effects, including a failed start whose close must retry. */
  onCustody: (handle: RegistryCustody) => void;
  /** Trusted-host fixture option; ordinary endpoint renewal still owns the timer and fenced mint. */
  ttlSeconds?: number;
  /** Trusted source for the non-policy setting. Deployments without a source keep their existing host configuration. */
  readDiscoveryDecision?: () => Promise<DiscoveryState>;
  releaseSupported?: RegistryServiceInputs["releaseSupported"];
  nameBindings?: RegistryServiceInputs["nameBindings"];
}

/** This is opened only under the auth lane's held plane claim. The factory gets no signing key. */
export async function openAuthRegistry(opts: RegistryHostOptions): Promise<RegistryCustody & {
  refreshDiscovery(): Promise<{ state: "on" } | { state: "off"; closed: true }>;
}> {
  const controller = new AbortController();
  const signal = AbortSignal.any([opts.signal, controller.signal]);
  let running: RegistryCustody | undefined;
  let serving = false;
  let tail = Promise.resolve();
  const source = opts.readDiscoveryDecision;
  const readDiscovery = source && (async () => {
    try {
      const state = await source();
      if (state === "on" || state === "off") return state;
    } catch { /* An unreadable source has no decision to apply. */ }
    return "unknown" as const;
  });
  const available = () => {
    if (signal.aborted) throw new EpEnvelopeError("unavailable", "the registry's auth lane is unavailable");
  };
  const stop = async () => {
    serving = false;
    await running?.close();
    running = undefined;
  };
  const confirmOff = async () => {
    const hadLane = running !== undefined;
    await stop();
    if (hadLane && await readDiscovery?.() !== "off")
      throw new EpEnvelopeError("unavailable", "the discovery setting changed during registry close");
    available();
    return { state: "off", closed: true } as const;
  };
  const refreshDiscovery = () => {
    const refresh = tail.then(async () => {
      available();
      const state = readDiscovery ? await readDiscovery() : "on";
      available();
      if (state === "unknown") throw new EpEnvelopeError("unavailable", "the discovery setting is unavailable");
      if (state === "off") return confirmOff();
      if (!serving) {
        await stop();
        available();
        await startRegistryLane({ ...opts, ...(readDiscovery ? { readDiscoveryDecision: readDiscovery } : {}),
          onCustody: (handle) => { running = handle; },
          onFailure: (reason) => { controller.abort(); opts.onFailure(reason); },
        });
        if (readDiscovery) {
          const current = await readDiscovery();
          if (current === "off") return confirmOff();
          if (current === "unknown") {
            await stop();
            throw new EpEnvelopeError("unavailable", "the discovery setting changed during registry start");
          }
        }
        serving = true;
      }
      available();
      return { state } as const;
    });
    tail = refresh.then(() => {}, () => {});
    return refresh;
  };
  const refuse = () => {
    controller.abort();
    running?.refuse();
  };
  const close = () => {
    refuse();
    const closed = tail.then(stop);
    tail = closed.then(() => {}, () => {});
    return closed;
  };
  opts.onCustody({ refuse, close });
  await refreshDiscovery();
  return { refuse, close, refreshDiscovery };
}

async function startRegistryLane(opts: RegistryHostOptions): Promise<void> {
  const { server, space, store, dataAccount, implementation, signal, log, onConnection } = opts;
  const ttl = opts.ttlSeconds;
  if (ttl !== undefined && (!Number.isSafeInteger(ttl) || ttl < 5 || ttl > 900))
    throw new Error("registry rehearsal credential lifetime must be an integer from 5 to 900 seconds");
  const lifetime = ttl === undefined ? {} : { expiresInSeconds: ttl };
  if (implementation.kind !== "registry-service" || typeof implementation.start !== "function")
    throw new Error("the registry implementation must be a registry-service extension");
  const controller = new AbortController();
  const handles = new Set<RegistryServiceHandle>();
  const pending = new Set<Promise<void>>();
  let executor: AuthorityClient | undefined;
  let reader: CotalEndpoint | undefined, serverEndpoint: CotalEndpoint | undefined;
  let readerNc: NatsConnection | undefined, servingNc: NatsConnection | undefined;
  let closing = false, ready = false, executorEnded = false, executorClosing = false;
  let publicationFailure: { error: unknown } | undefined; // kept, so a retried close fails the same way and the claim stays held
  let writeStatus: ((state: string) => Promise<void>) | undefined;
  const refuse = (): void => {
    controller.abort();
    for (const h of handles) h.refuse();
  };
  const available = (): void => {
    if (controller.signal.aborted || signal.aborted)
      throw new EpEnvelopeError("unavailable", "the registry's auth lane is unavailable");
  };
  const failure = (error: unknown): void => {
    refuse();
    if (!closing) opts.onFailure(`registry: ${error instanceof Error ? error.message : String(error)}`);
  };
  const onAbort = (): void => {
    refuse();
    // A plane fence must also stop registration/issuance already in progress during startup. That close
    // is the fence's own, not a second loss.
    executorClosing = true;
    void executor?.close().catch(failure);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  let closingPromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing = true;
    refuse();
    return closingPromise ??= (async () => {
      // Start drains before closing connections; a closed reader cancels pending disclosure reads.
      const stopped = await Promise.allSettled([
        ...[...handles].map((h) => h.stop()), reader?.stop(), serverEndpoint?.stop(),
      ]);
      // A failed start is not a failed close, but every start must settle before custody ends.
      await Promise.allSettled([...pending]);
      await Promise.all([...handles].map((h) => h.stop()));
      const failed = stopped.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
      if (publicationFailure) throw publicationFailure.error;
      // Kept before teardown, which runs whatever the publication did, so a teardown that throws cannot drop it.
      if (ready && !signal.aborted) publicationFailure = await publishExited(writeStatus!, executor, () => executorEnded, log).then(() => undefined, (error: unknown) => ({ error }));
      ready = false;
      executorClosing = true;
      await executor?.close();
      signal.removeEventListener("abort", onAbort);
      if (publicationFailure) throw publicationFailure.error;
    })().catch((error) => { closingPromise = undefined; throw error; });
  };
  opts.onCustody({ refuse, close });
  try {
    available();
    const identity = await claimRegistryIdentity(store, space, dataAccount.pub);
    available();
    const { instanceId, serveIdentity } = identity;
    const cluster = registryClusterArtifacts();
    const artifacts = [...registryContractArtifactValues(), cluster.document, cluster.manifest];
    executor = await openAuthorityClient({ server, space, dataAccount, log, onConnection,
      label: `cotal:registry-registration:${space}`,
      grants: (id) => registrationExecutorGrants(space, id, REGISTRY_ENDPOINT, instanceId),
      onRenewalFailure: () => failure(new Error("registry registration credential renewal failed")),
    });
    // A terminal close not caused by this close is a loss: while serving it fences through the registry's path.
    void executor.closeClass.then(() => { executorEnded = !executorClosing; if (!closing && !executorClosing) failure(new Error("registry registration connection closed")); });
    available();
    const registration = await registerRegistryInstance(executor, { server, space, dataAccount, log, onConnection, instanceId, serveIdentityId: serveIdentity.id, cluster, artifacts, available });
    available();
    const kvm = new Kvm(executor.nc);
    const records = await kvm.open(recordsBucket(space));
    const gate = serveIssuanceGateKv(await kvm.open(epAuthBucket(space)), space, { endpoint: REGISTRY_ENDPOINT, instanceId });
    const readProcessEpoch = async () => {
      const current = await gate.observe();
      if (!current) throw new EpEnvelopeError("unavailable", "the registry issuance gate is missing");
      return current.processEpoch;
    };
    const grant = await authorizeServeGrant(records, {
      space, endpoint: REGISTRY_ENDPOINT, instanceId, epoch: registration.processEpoch,
      holder: { owner: DEV_OWNER }, authority: selfNameAuthority(REGISTRY_ENDPOINT),
      readClusterArtifact: contractArtifactReader(artifacts), readProcessEpoch,
    });
    writeStatus = async (state) => {
      await writeServiceStatus(records, {
        endpoint: REGISTRY_ENDPOINT, instanceId, epoch: registration.processEpoch, readProcessEpoch,
        status: { state, epoch: registration.processEpoch, observedSpecRevision: registration.registrationRevision },
      });
    };
    const auth = dataAccountAuth(space, dataAccount);
    const readDiscovery = opts.readDiscoveryDecision;
    const checkListingDiscovery = readDiscovery && (async () => {
      const state = await readDiscovery();
      if (state !== "on") throw new EpEnvelopeError("unavailable", "the discovery setting is unavailable");
    });
    const readerIdentity = newIdentity();
    reader = new CotalEndpoint({
      space, servers: server, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
      card: { id: readerIdentity.id, name: "registry-reader", kind: "endpoint" },
      creds: async () => {
        try {
          available();
          const creds = await mintCreds(auth, readerIdentity, "registry-reader", lifetime);
          available();
          return creds;
        } catch (error) { failure(error); throw error; }
      },
      onConnection: (nc) => {
        readerNc = nc;
        onConnection?.(nc, `cotal:registry-reader:${space}`);
        void nc.closed().then(() => {
          if (!closing && !controller.signal.aborted) failure(new Error("registry reader connection closed"));
        });
      },
    });
    reader.on("error", failure);
    reader.on("warning", (error: Error) => log(`registry reader: ${error.message}`));
    await reader.start();
    available();
    serverEndpoint = new CotalEndpoint({
      space, servers: server, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
      card: { id: serveIdentity.id, name: "registry", kind: "endpoint" },
      creds: async () => {
        try {
          available();
          // Every renewal is an ordinary issuance CAS against the same captured grant, never a
          // re-sign of cached permissions or adoption of a successor's registration coordinates.
          const creds = await mintCreds(auth, serveIdentity, "endpoint-serve", {
            endpointServe: grant, serveIssuance: gate, ...lifetime,
          });
          available();
          return creds;
        } catch (error) { failure(error); throw error; }
      },
      onConnection: (nc) => {
        servingNc = nc;
        onConnection?.(nc, `cotal:registry-serve:${space}`);
        const bind = (async () => {
          available();
          const handle = await implementation.start({ space, connection: nc, reader: readerNc!, grant, signal: controller.signal, log,
            onFailure: failure, ...(checkListingDiscovery ? { checkListingDiscovery } : {}),
            releaseSupported: opts.releaseSupported, nameBindings: opts.nameBindings,
          });
          handles.add(handle);
          if (controller.signal.aborted) { handle.refuse(); await handle.stop(); }
          void nc.closed().then(() => {
            if (!closing && !controller.signal.aborted) failure(new Error("registry serving connection closed"));
            return handle.stop();
          }).catch(failure).finally(() => handles.delete(handle));
        })();
        pending.add(bind);
        void bind.catch(failure).finally(() => pending.delete(bind));
      },
    });
    serverEndpoint.on("error", failure);
    serverEndpoint.on("warning", (error: Error) => log(`registry serve: ${error.message}`));
    await serverEndpoint.start();
    await Promise.all([...pending]);
    available();
    await servingNc!.flush();
    // A lost ready acknowledgement can still have published the status; close must compensate.
    ready = true;
    await writeStatus(SERVICE_READY);
    available();
  } catch (error) {
    await close();
    throw error;
  }
}
