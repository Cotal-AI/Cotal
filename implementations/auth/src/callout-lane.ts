/**
 * One space's membership of its `cotal-auth-callout` queue group: the connections, the authority
 * hooks and the callout subscription that answer that space's connects, with no process-level
 * concern of its own. A lane installs no signal handler and never exits the process, so one process
 * may hold a lane per space ({@link runCalloutHost}) or exactly one ({@link runAuthCalloutReplica}).
 *
 * A lane's signing material is bound to its closure: {@link serveCallout} passes this space's xkey,
 * auth account and data account into `startAuthCallout`, which captures them for the life of the
 * subscription. Nothing maps a space to a key at request time. The broker's own account isolation
 * decides which lane sees a request: the callout connection authenticates as this space's auth
 * account's only `auth_users` entry, and a NATS account is a disjoint subject namespace, so another
 * space's `$SYS.REQ.USER.AUTH` request cannot be delivered on it.
 *
 * A lane that loses a store connection or the broker closes itself and settles {@link CalloutLane.lost}.
 * It never answers a connect it cannot authorize from live reads.
 */
import { credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { dialerFor, EpEnvelopeError, holdIssuerSession, isReachable, type SecretStore } from "@cotal-ai/core";
import { loadManagerInstanceIdentity, userAuthStateDir } from "@cotal-ai/workspace";
import { calloutReplicaGrants, openAuthorityClient, openAuthorityClientInternal, type AuthorityClient, type AuthorityClientOpts, type AuthorityRenewalProbe } from "./authority-client.js";
import { makeDeliveryAdminEvictor } from "./barrier-evict.js";
import { calloutAuthority, managerGateReads, serveCallout } from "./callout-authority.js";
import type { AuthCalloutLimits } from "./callout.js";
import { chatConnectAuthority } from "./chat-session-authority.js";
import { authConnectReaderGrants, openConnectReader, type ConnectReader } from "./connect-reader.js";
import { openLifecycleRegistry, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { parseServiceAdmissionRecord } from "./service-host-ops.js";
import { ADMISSION_KEY } from "./service-host-kernel.js";
import { startSessionConnectionSweep } from "./session-connections.js";
import { startManagedConnectionSweep } from "./managed-connections.js";
import { dataAccountAuth, loadCalloutAuth, loadIssuer, loadServiceKeys, spaceIssuer } from "./store.js";

/** What one space's callout membership exposes to whoever holds it. */
export interface CalloutLane {
  readonly space: string;
  /** Settles with what this lane lost once it stops answering, by {@link close} or by a loss. It
   *  never rejects: a holder distinguishes the two by whether it asked for the close. */
  readonly lost: Promise<string>;
  /** Stop answering and release every connection, the callout connection first so the broker routes
   *  this space around the lane before its authority reads go. Safe to call more than once. */
  close(): Promise<void>;
}

/** Everything a lane needs. `secrets` is the one store a host opens for every space it serves. */
export interface CalloutLaneOptions {
  eventPayloadsWithheld?: boolean;
  space: string;
  server: string;
  root: string;
  secrets: SecretStore;
  limits?: AuthCalloutLimits;
  /** Diagnostics sink. Default `console.error`. Lines already name their space. */
  log?: (line: string) => void;
}

/** Smoke-only control of local renewal timers and proof timing. */
type LaneProbe = Pick<AuthorityClientOpts, "onConnection"> & {
  store?: NonNullable<AuthorityClientOpts["probeRenewal"]> & AuthorityRenewalProbe;
  reader?: NonNullable<AuthorityClientOpts["probeRenewal"]> & AuthorityRenewalProbe;
  beforeReaderProof?: () => Promise<void>;
  beforeStoreProof?: () => Promise<void>;
  holdReplySubject?: `smoke.renewal.${string}`;
};

/** Whether the space's service host admission is `open`. The first start of its full auth service
 *  with service endpoints opens it and nothing closes it. A lane refuses exactly such a space, and
 *  {@link admitsServiceEndpoints} answers with this same read. */
async function admissionOpen(registry: LifecycleRegistry): Promise<boolean> {
  const row = await registryStores(registry).authKv.get(ADMISSION_KEY);
  return row?.operation === "PUT" && parseServiceAdmissionRecord(row.json()).state === "open";
}

/** Whether a callout lane refuses `space` because it admits service endpoints: `true` once the
 *  space's full auth service has started with them, also after its setting drops them. It reads on a
 *  lane's own store grant with the lane's own check, so a manifest writer that keeps every `true`
 *  space off a callout host's manifest lists only spaces that refusal never names. Throws when the
 *  space's service keys are missing or its stores cannot be read. */
export async function admitsServiceEndpoints(options: { space: string; server: string; secrets: SecretStore }): Promise<boolean> {
  const { space, server, secrets } = options;
  const keys = await loadServiceKeys(secrets, space);
  if (!keys) throw new Error(`admitsServiceEndpoints: the service keys for space "${space}" are missing - the space's auth service is not provisioned`);
  const client = await openAuthorityClient({
    server, space, dataAccount: { pub: keys.dataAccount.pub, signingSeed: keys.dataAccount.signingSeed },
    label: `cotal:auth-replica-admission:${space}`, grants: (id) => calloutReplicaGrants(space, id), log: (l) => console.error(l), noReconnect: true,
  });
  try {
    return await admissionOpen(await openLifecycleRegistry(client.nc, space));
  } finally {
    await client.close().catch(() => {});
  }
}

/** Open one space's callout membership. Throws before holding anything when the space's material is
 *  missing, its issuer pin disagrees with its name, the broker is unreachable with its callout creds,
 *  or the space admits service endpoints, which a callout membership cannot issue. */
export function openCalloutLane(options: CalloutLaneOptions): Promise<CalloutLane> {
  return openCalloutLaneInternal(options);
}

async function loadLaneMaterial({ space, server, secrets }: CalloutLaneOptions) {
  const keys = await loadServiceKeys(secrets, space);
  const callout = await loadCalloutAuth(secrets, space);
  const issuer = await loadIssuer(secrets, space);
  if (!keys || !callout || !issuer) {
    const missing = [...(keys ? [] : ["service keys"]), ...(callout ? [] : ["callout account"]), ...(issuer ? [] : ["issuer keys"])];
    throw new Error(`auth-service --callout-only: user-auth material is missing (${missing.join(", ")}) for space "${space}" - a replica serves a space whose auth service is already provisioned`);
  }
  if (issuer.issuer !== spaceIssuer(space))
    throw new Error(`auth-service --callout-only: issuer pin ${issuer.issuer} does not match space "${space}"`);
  if (!(await isReachable(server, { creds: callout.calloutCreds })))
    throw new Error(`auth-service --callout-only: can't reach the broker at ${server} with the callout creds for space "${space}" - is the mesh up?`);
  return { keys, callout, issuer };
}

function startLaneSweeps(opts: {
  dir: string;
  space: string;
  server: string;
  dataAccount: { pub: string; signingSeed: string };
  recordsJsm: JetStreamManager;
  registry: LifecycleRegistry;
  reader: () => ConnectReader | Promise<ConnectReader>;
  authTimeoutMs?: number;
  canSweep: () => boolean;
  log: (line: string) => void;
}): () => Promise<void> {
  const { dir, space, server, dataAccount, recordsJsm, registry, reader, authTimeoutMs, canSweep, log } = opts;
  const kv = registryStores(registry).authKv;
  const stopSessionSweep = startSessionConnectionSweep({
    jsm: recordsJsm, kv, space, secret: dataAccount.signingSeed,
    releaseWindowMs: (authTimeoutMs ?? 2000) + 1000,
    canSweep, evict: makeDeliveryAdminEvictor({ space, server, dataAccount, log }), log,
  });
  const stopManagedSweep = startManagedConnectionSweep({
    dir, space, secret: dataAccount.signingSeed, jsm: recordsJsm, kv, reader,
    releaseWindowMs: authTimeoutMs ?? 2000,
    canSweep, evict: makeDeliveryAdminEvictor({ space, server, dataAccount, log: () => {} }), log,
  });
  return async () => { await Promise.all([stopSessionSweep(), stopManagedSweep()]); };
}

/** The lane composition. Only in-package smoke fixtures can supply a probe. */
export async function openCalloutLaneInternal(options: CalloutLaneOptions, probe?: LaneProbe): Promise<CalloutLane> {
  const { space, server, root } = options;
  const dir = userAuthStateDir(root, space);
  const log = options.log ?? ((l: string) => console.error(l));
  const { keys, callout, issuer } = await loadLaneMaterial(options);
  const dataAccount = { pub: keys.dataAccount.pub, signingSeed: keys.dataAccount.signingSeed };
  let stopping = false;
  let settle!: (what: string) => void;
  const lost = new Promise<string>((resolve) => { settle = resolve; });
  const clients: AuthorityClient[] = [];
  let calloutNc: NatsConnection | undefined;
  let stopSweeps: (() => Promise<void>) | undefined;
  let startupLoss: string | undefined;
  let serving = false;
  let reader: ConnectReader | undefined;
  let storesProved = false;
  let storeRebinding = false;
  let readerRebinding = false;
  let proof: Promise<ConnectReader> | undefined;
  let resolveProof: ((reader: ConnectReader) => void) | undefined;
  let rejectProof: ((reason: Error) => void) | undefined;
  // This lane's own held issuer session for user-caller issuance (SPEC 13.15). It is one session per
  // account, space and authority plane, private to this lane and never shared with another space's.
  const issuerSession = holdIssuerSession({ servers: server, space, auth: dataAccountAuth(space, dataAccount), tls: false, name: `cotal:auth-replica-issuer:${space}` });
  const closeAll = async (): Promise<void> => {
    // The callout connection goes first: from then on the queue group routes around this lane.
    await calloutNc?.close().catch(() => {});
    await stopSweeps?.();
    await issuerSession.close();
    for (const client of clients) await client.close().catch(() => {});
  };
  /** The one path off the answering state, for a loss and for a deliberate close alike. */
  const end = (what: string): void => {
    if (stopping) return;
    rejectProof?.(new Error("the connect-credential reader stopped before proving its bind"));
    if (!serving) {
      startupLoss ??= what;
      return;
    }
    stopping = true;
    void closeAll().then(() => settle(what));
  };
  try {
    const currentReader = () => {
      if (stopping || startupLoss || !reader) throw new EpEnvelopeError("unavailable", "the connect-credential reader is not currently bound and shape-proved");
      return reader;
    };
    const open = async (role: "store" | "reader", grants: AuthorityClientOpts["grants"], hooks?: Pick<NonNullable<AuthorityClientOpts["calloutRenewal"]>, "unbound" | "prove">) => {
      const label = `cotal:auth-replica-${role}:${space}`;
      const client = await openAuthorityClientInternal({ server, space, dataAccount, label, grants, log,
        ...(probe?.onConnection ? { onConnection: probe.onConnection } : {}),
        ...(probe?.[role] ? { probeRenewal: probe[role] } : {}),
        calloutRenewal: { lost: () => end("its store connection"), ...hooks },
        onRenewalFailure: (error) => end(`its ${role} credential renewal (${error instanceof Error ? error.message : String(error)})`),
      }, probe?.[role]);
      clients.push(client);
      return client;
    };
    const stores = await open("store", (id) => {
      const grants = calloutReplicaGrants(space, id);
      if (probe?.holdReplySubject === `smoke.renewal.${space}`) grants.publish.push(probe.holdReplySubject);
      return grants;
    }, {
      unbound: () => { storeRebinding = true; storesProved = false; },
      prove: async (nc, signal) => {
        await probe?.beforeStoreProof?.();
        signal.throwIfAborted();
        await openLifecycleRegistry(nc, space);
        signal.throwIfAborted();
        if (!stopping && !startupLoss) storesProved = true;
      },
    });
    const registry = await openLifecycleRegistry(stores.nc, space);
    if (!storeRebinding) storesProved = true;
    // A lane cannot issue a service-endpoint connection, so in a space that admits them it would
    // deny the service connects the broker routes to it. It refuses to open there instead, before its
    // reader connection: a host retries a refused space, and each retry should hold as little as it can.
    if (await admissionOpen(registry))
      throw new Error(`auth-service --callout-only: space "${space}" admits service endpoints (its auth service runs with --service-endpoints, or once did, and that admission stays open), and a callout replica cannot issue a service-endpoint connection - serve no lane for this space`);
    const readerClient = await open("reader", (id) => authConnectReaderGrants(space, id), {
      unbound: () => {
        readerRebinding = true;
        reader = undefined;
        proof = new Promise<ConnectReader>((resolve, reject) => { resolveProof = resolve; rejectProof = reject; });
        void proof.catch(() => {});
      },
      prove: async (nc, signal) => {
        await probe?.beforeReaderProof?.();
        signal.throwIfAborted();
        const proved = await openConnectReader(nc, space);
        signal.throwIfAborted();
        if (stopping || startupLoss) return;
        reader = proved;
        resolveProof?.(proved);
        proof = undefined;
        resolveProof = rejectProof = undefined;
      },
    });
    const firstReader = await openConnectReader(readerClient.nc, space);
    if (!readerRebinding) reader = firstReader;
    const recordsJsm = await jetstreamManager(stores.nc);
    const hooks = calloutAuthority({
      space, issuer: issuerSession, dir, dataAccount, registry, reader: () => proof ?? currentReader(),
      chat: chatConnectAuthority({ space, dir, registry, now: Date.now }),
      gate: managerGateReads({ space, authKv: registryStores(registry).authKv, recordsJsm, localManager: () => loadManagerInstanceIdentity(root, space) }),
      recordsJsm,
      refuse: () => {
        if (stopping) throw new EpEnvelopeError("unavailable", `this auth callout lane for space "${space}" is stopping; retry shortly`);
      },
    });
    calloutNc = await dialerFor(server)({
      servers: server,
      authenticator: credsAuthenticator(new TextEncoder().encode(callout.calloutCreds)),
      name: `cotal:auth-callout-replica:${space}`,
    });
    // This space's signing material enters the request path here and nowhere else.
    serveCallout(calloutNc as never, { space, dir, callout, dataAccount, issuer, hooks, beforeRelease: () => {
      currentReader();
      if (!storesProved) throw new EpEnvelopeError("unavailable", "the callout stores are not currently bound and shape-proved");
    }, eventPayloadsWithheld: options.eventPayloadsWithheld, ...(options.limits !== undefined ? { limits: options.limits } : {}) });
    await calloutNc.flush();
    if (startupLoss) throw new Error(`auth callout lane lost ${startupLoss} during startup`);
    stopSweeps = startLaneSweeps({
      dir, space, server, dataAccount, recordsJsm, registry, reader: () => proof ?? currentReader(),
      authTimeoutMs: options.limits?.authTimeoutMs, canSweep: () => !stopping, log,
    });
    serving = true;
  } catch (e) {
    stopping = true;
    rejectProof?.(e instanceof Error ? e : new Error(String(e)));
    await closeAll();
    throw e;
  }

  void calloutNc.closed().then(() => end("its broker connection"));

  return {
    space,
    lost,
    close: async () => {
      end("a deliberate close");
      await lost;
    },
  };
}
