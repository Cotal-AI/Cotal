/**
 * The daemon's own service connection to a space (A2c): its registered `ai.cotal.machine` instance,
 * connected as a stock service and accepted by the space as ready.
 *
 * - The witness comes from the stored service renewal proof, or before activation from replaying
 *   the daemon's persisted register request unchanged (`daemonWitness`). Without a register request
 *   nothing is sent. A human sign-in is not needed while the service proof remains current.
 * - The credentials come from the stock renewal source (`AuthProvider.serviceEndpointRenewal`) over
 *   the daemon's private store in the machine home. Only the renewal and ready records live there;
 *   the source's other reads (the space's sentinel) come from the space's own workspace store, which
 *   the daemon never writes.
 * - The connection is a real `CotalEndpoint` with the source as its bearer function, admitted by the
 *   space's native service callout. Its reconnect and refresh schedule is the endpoint's own.
 * - `connected` means both: the endpoint reports its broker connection up, and the space answered
 *   stock `ready` for this witness. The broker connection is read from the endpoint's `transport`
 *   edge (a transient loss while nats.js reconnects) and its `connection` edge (a rebuild, teardown
 *   or close). Either going down withdraws `connected` at once, as `connecting`; it is claimed again
 *   only after the broker is back and the space answers a fresh `ready`.
 *
 * A connection that reached `connected` records that intent at
 * `<COTAL_HOME>/daemon/<space segment>/service-connect.json`. `service-disconnect` removes it and
 * the connection's renewal store, registration request and identity after shutting down the source.
 * A restarted daemon reads those records and connects each space again, so the connections it held
 * before a crash come back without anyone running `service-connect`. Only a connection the space
 * accepted is recorded, so a refused space is not retried on every start. An unavailable resume
 * retries with bounded backoff until dependencies recover; other refusals stop the retry.
 *
 * The stock guest seam verifies each pulled credential against the registered authority's issuer
 * and keys and this daemon's embedded closure. Each opened transport binds the existing void
 * `machine-status` responder before ready. Its public descriptor includes the endpoint, derived
 * owner token and command schemas; broker caller grants still control invoke access. It reports no vitals or machine metadata. No token, proof
 * or provider text leaves this module; every message is fixed text.
 */
import { dirname, join } from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  CotalEndpoint, authorizeGuestServeGrant, compileContract, resolveAuthProvider, serveAuthenticityOf, serveEndpoint,
  ServiceAccessNotYetValidError, ServiceAuthorityTransportError, serviceWitnessDigest, VOID_SCHEMA,
  type EpServeGrant, type EpServeHandle, type SecretStore, type ServiceEndpointRenewal, type ServiceRegistrationWitness,
} from "@cotal-ai/core";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { SERVICE_REGISTRATION_ACTIVE, SERVICE_REGISTRATION_UNCONFIRMED } from "@cotal-ai/auth";
import { codeSpan, FsSecretStore, findMesh, homeCotalDir, spaceSegment, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { closeLostServiceRegistration, closedProposalReason, computerRegistrationRefusal, DAEMON_REGISTRATION, daemonWitness, registerDaemon, storedServiceState, type UnconfirmedAssertedRegistrations } from "./register.js";
import { ACCOUNT_MISMATCH_MESSAGE } from "./connect.js";
import type { RegisterResult, ServiceConnectionResult, ServiceConnectionState } from "./protocol.js";
import { daemonCommandCopy } from "./guidance.js";
import { serviceIdentityRepairState, removeServiceRecords } from "./service-records.js";
import { observeAsyncWrite, observeWrite, writeDirectory, type ObserveWrite } from "./write-observation.js";
import { forgetMachineAssertion, machineAssertionFor } from "./machine-assertion.js";

/** Map registration outcomes consistently for setup and service status. */
export function fromRegister(r: RegisterResult): ServiceConnectionState {
  switch (r.outcome) {
    case "approval-required": case "pending": return "approval-pending";
    case "refused": return "reason" in r ? "refused" : "unavailable";
    case "not-signed-in": return "not-signed-in";
    case "not-registered": return "not-registered";
    case "not-user-auth": case "unsupported-by-space": return "unsupported";
    case "account-mismatch": return "account-mismatch";
    case "conflict": return "conflict";
    case "local-state-error": return "local-state-error";
    case "credential-expired": return "credential-expired";
    default: return "unavailable";
  }
}

const SENTENCE: Record<ServiceConnectionState, string> = {
  "reconnect-not-saved": "This space won't reconnect by itself after a restart, because Cotal couldn't save that.",
  "not-requested": "this daemon has not requested registration with this space",
  "not-registered": "this space is not registered on this machine; add it with `cotal meshes add`",
  "not-signed-in": "this machine is not signed in to the space's provider",
  unsupported: "the space's auth service does not host service endpoints, so the daemon cannot connect to it",
  "approval-pending": "the space owner has not approved this daemon yet, or the space is still registering it; nothing is connected",
  refused: "the space refused this daemon's registration; nothing is connected",
  "account-mismatch": ACCOUNT_MISMATCH_MESSAGE,
  conflict: "this daemon's registration does not match what the space holds; nothing is connected",
  connecting: "the daemon is connecting to the space; it is not connected yet",
  connected: "connected: the broker accepted this daemon's service connection and the space accepted it as ready",
  unavailable: "the space or its broker could not be reached; nothing is connected, and connecting again retries the same requests",
  "credential-not-yet-valid": "the space returned a service credential that is not yet valid according to this machine's clock; check this machine's and the space authority's clocks, then connect again; nothing is connected",
  "credential-expired": "the space returned a service credential that is expired according to this machine's clock; check this machine's and the space authority's clocks, then connect again; nothing is connected",
  "local-state-error": "the daemon could not use its local service records; inspect its identity, registration, ready and renewal records and their permissions, and restore the original record if damaged; nothing is connected",
  ended: "the space ended this daemon's service authority; nothing is connected, and connecting again will not reconnect it",
  disconnected: "not connected",
};

/** Codes reported by name when the space ends the connection. Any other is `unrecognized`. */
const ENDED = new Set(["expired", "approval-revoked", "root-revoked", "stale-witness", "permission-denied", "unauthenticated", "proof-mismatch",
  "unsupported", "conflict", "resource-exhausted", "registration-pending", "bad-request", "registration-active", "approval-mismatch", "not-found"]);

/** The renewal source's own record keys go to the daemon's private store; every other key the source
 *  reads (the space's client sentinel) comes from the space's workspace store, read only. */
function daemonServiceStore(home: string, space: string, workspace: SecretStore, observe?: ObserveWrite): SecretStore {
  const root = join(home, "daemon", spaceSegment(space), "service-store");
  const own = new FsSecretStore(root);
  const ownKey = (k: string) => k.startsWith(`auth/${spaceSegment(space)}/service-renewal/`) || k.startsWith("daemon-ready/");
  const mutate = <T>(k: string, write: () => Promise<T>) => {
    if (!ownKey(k)) throw new Error("the daemon writes only its own service records");
    return observeAsyncWrite(observe, dirname(join(root, k)), write);
  };
  return {
    get identity() { return observeWrite(observe, root, () => own.identity); },
    get: (k) => (ownKey(k) ? own.get(k) : workspace.get(k)),
    put: (k, v) => mutate(k, () => own.put(k, v)),
    create: (k, v) => mutate(k, () => own.create(k, v)),
    delete: (k) => mutate(k, () => own.delete(k)),
  };
}

const HEX32 = /^[0-9a-f]{32}$/;
const readyKey = (witness: ServiceRegistrationWitness) => `daemon-ready/${serviceWitnessDigest(witness).slice("sha256:".length)}.json`;
const readyId = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  try {
    const o = JSON.parse(raw) as { v?: unknown; requestId?: unknown };
    return o.v === 1 && typeof o.requestId === "string" && HEX32.test(o.requestId) ? o.requestId : undefined;
  } catch { return undefined; }
};

/** The one persisted ready request id for `witness`, minted and created before its first use.
 *  `undefined` when the store fails or holds a record that is not one (never its text). */
async function readyRequestId(store: SecretStore, witness: ServiceRegistrationWitness): Promise<string | undefined> {
  const key = readyKey(witness);
  try {
    const stored = await store.get(key);
    if (stored !== undefined) return readyId(stored);
    const minted = randomBytes(16).toString("hex");
    if (await store.create(key, JSON.stringify({ v: 1, requestId: minted }))) return minted;
    return readyId(await store.get(key));
  } catch { return undefined; }
}

interface Live {
  asserted?: boolean;
  abort: AbortController;
  state: ServiceConnectionState;
  reason?: string;
  remedy?: string;
  instanceId?: string;
  source?: ServiceEndpointRenewal;
  sourceClosing?: Promise<void>;
  endpoint?: CotalEndpoint;
  serving: Map<EpServeHandle, () => Promise<void>>;
  flush?: () => Promise<void>;
  brokerUp: boolean;
  readying?: Promise<void>;
  closing?: Promise<void>;
}

export interface ServiceConnections {
  /** Register without connecting, retaining the outcome for offline status. */
  register(space: string, repair?: true, again?: boolean): Promise<RegisterResult>;
  connect(space: string): Promise<ServiceConnectionResult>;
  disconnect(space: string): Promise<ServiceConnectionResult>;
  status(space: string): ServiceConnectionResult;
  retryingComputerPossession?(space: string): boolean | Promise<boolean>;
  snapshot?(): readonly ServiceConnectionResult[];
  /** Connect every space with a recorded intent. Resolves with the spaces that reached `connected`. */
  resume(progress?: (completed: number, total: number) => void): Promise<readonly string[]>;
  /** Cancel retries and close every connection, source and endpoint. Used at daemon shutdown. */
  close(): Promise<void>;
}

export function serviceReconnectStatus(services: ServiceConnections): { reconnectNotSaved?: string[] } {
  const spaces = services.snapshot?.().filter(row => row.state === "reconnect-not-saved").map(row => row.space).sort();
  return spaces?.length ? { reconnectNotSaved: spaces } : {};
}

/** Where a space's connect intent is recorded, beside its register request. */
export function daemonConnectIntentFile(space: string, home: string = homeCotalDir()): string {
  return join(home, "daemon", spaceSegment(space), "service-connect.json");
}

/** The space a recorded intent names, or undefined when the record is not one this module wrote. */
function intentSpace(path: string): string | undefined {
  let o: unknown;
  try { o = JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
  if (!o || typeof o !== "object") return undefined;
  const r = o as Record<string, unknown>;
  if (r.v !== 1 || typeof r.space !== "string" || !r.space) return undefined;
  // The segment is derived from the name, so a record whose name does not round-trip to the
  // directory it sits in was not written for this space and is ignored rather than acted on.
  return daemonConnectIntentFile(r.space, join(path, "..", "..", "..")) === path ? r.space : undefined;
}

/** Whether this daemon already recorded a successful per-space connection. */
function hasDaemonConnectIntent(space: string, home: string): boolean {
  return intentSpace(daemonConnectIntentFile(space, home)) === space;
}

function cancel(l: Live): void {
  l.abort.abort();
  // Source close aborts its own credential pull. Retain that first close promise, because
  // a second close may return before the first one's pull has settled.
  l.sourceClosing ??= l.source?.close().catch(() => {});
}

async function teardown(l: Live): Promise<void> {
  l.closing ??= (async () => {
    const ep = l.endpoint;
    cancel(l);
    l.endpoint = undefined; l.source = undefined; l.brokerUp = false; l.flush = undefined;
    const drains = [...l.serving.keys()].map((handle) => handle.stop().catch(() => {}));
    await ep?.stop().catch(() => {});
    await Promise.all(drains);
    l.serving.clear();
    await l.sourceClosing;
    await l.readying;
  })();
  await l.closing;
  l.closing = undefined;
}

/** Ask the space to accept this witness as ready, on a fresh access bearer from the source, under
 *  one persisted ready request per witness. Sets `connected` only if the broker is still up. */
async function ready(l: Live, space: string, witness: ServiceRegistrationWitness, store: SecretStore, dir: string): Promise<void> {
  const signal = l.abort.signal;
  signal.throwIfAborted();
  const provider = resolveAuthProvider();
  const flush = l.flush;
  if (!flush) { l.state = "unavailable"; return; }
  await flush();
  signal.throwIfAborted();
  const requestId = await readyRequestId(store, witness);
  if (requestId === undefined) { l.state = "local-state-error"; return; }
  let token: string;
  try { token = await l.source!.bearer(); } catch { return sourceFailed(l); }
  let answer;
  try {
    answer = (await provider.serviceEndpointAuthority!({ store, dir, request: { v: 1, kind: "service-endpoint-authority", operation: "ready", requestId,
      space, accountPublicKey: witness.accountPublicKey, endpoint: witness.endpoint, instanceId: witness.instanceId, witness },
      proof: { kind: "service-access", token }, signal })).result;
  } catch (e) {
    if (!(e instanceof ServiceAuthorityTransportError)) { /* a local failure: no claim */ }
    l.state = "unavailable";
    return;
  }
  if (answer.state === "ready") {
    delete l.reason;
    if (l.brokerUp && l.endpoint && l.flush === flush && l.serving.size > 0) l.state = "connected";
    else if (l.state !== "unavailable") l.state = "connecting";
    return;
  }
  if (answer.state === "denied" && answer.reason === "rate-limited") { l.state = "unavailable"; return; }
  l.state = "ended";
  l.reason = answer.state === "denied" && ENDED.has(answer.reason) ? answer.reason : "unrecognized";
  // Do not await teardown from inside the ready promise it must settle.
  setImmediate(() => void teardown(l));
}

/** Start a `ready` for the current broker connection, at most one at a time. Never rejects: a
 *  failure leaves the state not connected. */
function readyOnce(l: Live, space: string, witness: ServiceRegistrationWitness, store: SecretStore, dir: string): Promise<void> {
  l.readying ??= ready(l, space, witness, store, dir)
    .catch(() => { if (l.state !== "ended") l.state = "unavailable"; })
    .finally(() => { l.readying = undefined; });
  return l.readying;
}

function sourceFailed(l: Live, error?: unknown): void {
  const s = l.source?.state();
  if (error instanceof ServiceAccessNotYetValidError) l.state = "credential-not-yet-valid";
  else if (s?.state === "ended") { l.state = "ended"; l.reason = ENDED.has(s.reason) ? s.reason : "unrecognized"; }
  else if (s?.state === "unavailable" && s.cause === "store") l.state = "local-state-error";
  else if (s?.state === "unavailable" && s.cause === "credential-expired") l.state = "credential-expired";
  else { l.state = "unavailable"; if (s?.state === "unavailable" && computerRegistrationRefusal(s.reason)) l.reason = s.reason; }
}

export function createServiceConnections(home: string = homeCotalDir(), observe?: ObserveWrite): ServiceConnections {
  const live = new Map<string, Live>();
  const unsavedIntent = new Set<string>();
  const queue = new Map<string, Promise<unknown>>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  const disconnecting = new Set<string>();
  const registering = new Map<string, AbortController>();
  const unconfirmedAssertions: UnconfirmedAssertedRegistrations = new Map();
  const repairUnconfirmed = new Set<string>();
  let closed = false;

  const result = (space: string): ServiceConnectionResult => {
    const l = live.get(space);
    const state = unsavedIntent.has(space) && (l?.state === "connected" || l?.state === "connecting" || l?.state === "unavailable")
      ? "reconnect-not-saved" : l?.state ?? storedServiceState(space, home);
    const source = l?.source?.state();
    const reason = source?.state === "unavailable" ? source.reason ?? l?.reason : l?.reason;
    const remedy = state === "not-requested" ? `run ${codeSpan(daemonCommandCopy("register", home, [["--space", space]]))} first`
      : state === "not-signed-in" ? l?.remedy : undefined;
    return { space, state, message: SENTENCE[state], ...(l?.instanceId ? { instanceId: l.instanceId } : {}),
      ...(repairUnconfirmed.has(space) ? { registrationRepairUnconfirmed: true as const } : {}),
      ...(remedy !== undefined ? { remedy } : {}),
      ...((state === "ended" || state === "refused" || computerRegistrationRefusal(reason)) && reason ? { reason } : {}) };
  };
  /** One operation per space at a time: concurrent connects share the outcome of the first. */
  const serial = <T>(space: string, op: () => Promise<T>): Promise<T> => {
    const next = (queue.get(space) ?? Promise.resolve()).then(op, op);
    queue.set(space, next.catch(() => {}));
    return next;
  };

  /** State changes from endpoint callbacks between awaits; read it fresh. */
  const stateOf = (l: Live): ServiceConnectionState => l.state;

  /** Any throw inside a connect leaves nothing running: the endpoint and source are torn down and
   *  the answer is a fixed failure classification. */
  async function connectOnce(space: string): Promise<ServiceConnectionResult> {
    try { return await connectInner(space); } catch {
      const l = live.get(space);
      if (l) { await teardown(l).catch(() => {}); if (l.state !== "ended") l.state = "unavailable"; }
      return result(space);
    }
  }

  async function connectInner(space: string): Promise<ServiceConnectionResult> {
    if (closed || disconnecting.has(space)) return { space, state: "disconnected", message: SENTENCE.disconnected };
    const current = live.get(space);
    if (current?.state === "ended") return result(space);
    if (current?.endpoint && current.state === "connected") return result(space);
    if (current) await teardown(current);
    if (closed || disconnecting.has(space)) return { space, state: "disconnected", message: SENTENCE.disconnected };
    // Keep the last dependency failure visible while retrying it, until a new outcome is known.
    const l: Live = { abort: new AbortController(), state: current?.state === "unavailable" ? "unavailable" : "connecting", brokerUp: false, serving: new Map() };
    const signal = l.abort.signal;
    live.set(space, l);

    const stored = storedServiceState(space, home);
    if (stored !== "disconnected") { l.state = stored; return result(space); }
    const entry = findMesh(space);
    if (!entry || entry.mode !== "user" || !entry.userAuth) { l.state = entry ? "unsupported" : "not-registered"; return result(space); }
    const w = await daemonWitness(space, home, signal, observe, unconfirmedAssertions);
    signal.throwIfAborted();
    if ("outcome" in w) {
      l.state = fromRegister(w); l.remedy = "remedy" in w ? w.remedy : undefined;
      if ("reason" in w && w.reason === "computer-possession-invalid") { l.state = "unavailable"; l.reason = w.reason; }
      else if ("reason" in w && closedProposalReason(w.reason)) l.reason = w.reason;
      return result(space);
    }
    const witness = w.witness;
    l.instanceId = witness.instanceId;
    const provider = resolveAuthProvider();
    if (!provider.serviceEndpointRenewal || !provider.serviceEndpointAuthority || !provider.serviceEndpointInfo) { l.state = "unsupported"; return result(space); }
    const store = daemonServiceStore(home, space, workspaceSecretStore(entry.root), observe);
    const dir = userAuthStateDir(entry.root, space, { readOnly: true });
    const source = provider.serviceEndpointRenewal({ store, dir, sessionDir: home, witness,
      computerAssertion: () => machineAssertionFor(home, space, witness.instanceId) });
    l.source = source;
    let grant: EpServeGrant;
    const pull = async () => {
      signal.throwIfAborted();
      const credential = await source.credential();
      signal.throwIfAborted();
      const info = await provider.serviceEndpointInfo!({ store, dir, space, signal });
      signal.throwIfAborted();
      if (info.accountPublicKey !== witness.accountPublicKey) throw new Error("the service authority account changed");
      grant = await authorizeGuestServeGrant({ accountPublicKey: witness.accountPublicKey, result: credential,
        registration: DAEMON_REGISTRATION, authenticity: serveAuthenticityOf(info) });
      l.asserted = grant.descriptor.endpointType === "asserted-machine-status";
      return credential.accessBearer;
    };
    try { await pull(); } catch (e) { sourceFailed(l, e); await teardown(l); return result(space); }
    signal.throwIfAborted();

    const onEnd = () => {
      // The source ends inside the endpoint's own refresh: tear down after that call returns.
      if (source.state().state === "ended" && l.source === source) { sourceFailed(l); setImmediate(() => void teardown(l)); }
    };
    const endpoint = new CotalEndpoint({
      space, servers: entry.server, sentinelCreds: source.sentinelCreds!,
      bearer: async () => { try { return await pull(); } finally { onEnd(); } },
      onConnection: (nc) => {
        if (signal.aborted || l.endpoint !== endpoint) return;
        const contract = compileContract({ root: VOID_SCHEMA });
        const handle = serveEndpoint(nc, space, grant, [{ command: "machine-status", contract: { input: contract, output: contract }, handler: () => null }], { public: true });
        const flush = () => nc.flush();
        l.serving.set(handle, flush);
        l.flush = flush;
        void nc.closed().then(() => handle.stop()).catch(() => {}).finally(() => {
          l.serving.delete(handle);
          if (l.flush === flush) l.flush = [...l.serving.values()].at(-1);
        });
      },
      overlapOnConnectionRenewal: true,
      card: { name: "cotal-daemon", kind: "endpoint", owner: witness.principal.owner, actor: witness.principal.actor },
      channels: [], registerPresence: false, watchPresence: false, watchChannels: false, consume: false,
    });
    // Conditions the endpoint survives (renewal retries, reconnects) are not reported: their text can
    // carry provider wording. State below is derived from the connection edge and the space's answers.
    endpoint.on("warning", () => {});
    endpoint.on("error", () => {});
    // The broker edge while nats.js reconnects on its own: no claim while it is down.
    endpoint.on("transport", (e: { connected: boolean }) => {
      if (l.endpoint !== endpoint) return;
      l.brokerUp = e.connected;
      if (!e.connected) { if (l.state === "connected") l.state = "connecting"; return; }
      if (l.state !== "ended") void readyOnce(l, space, witness, store, dir);
    });
    endpoint.on("connection", (e: { connected: boolean }) => {
      if (l.endpoint !== endpoint) return;
      l.brokerUp = e.connected;
      if (!e.connected) { if (l.state === "connected") l.state = "connecting"; return; }
      if (l.state !== "ended") void readyOnce(l, space, witness, store, dir);
    });
    l.endpoint = endpoint;
    try { await endpoint.start(); } catch (e) { if (stateOf(l) !== "ended") sourceFailed(l, e); await teardown(l); return result(space); }
    signal.throwIfAborted();
    l.brokerUp = true;
    await readyOnce(l, space, witness, store, dir);
    const after = stateOf(l);
    if (after !== "connected" && after !== "ended") {
      // There is no surviving endpoint to reconnect a broker lost during startup's ready call.
      if (after === "connecting") l.state = "unavailable";
      await teardown(l);
    }
    return result(space);
  }

  const remember = (space: string): void => {
    const path = daemonConnectIntentFile(space, home);
    observeWrite(observe, dirname(path), () => {
      mkSecretDir(dirname(path));
      writeSecretFileAtomic(path, `${JSON.stringify({ v: 1, space })}\n`);
    });
  };
  const cancelRetry = (space: string): void => {
    clearTimeout(retries.get(space));
    retries.delete(space);
  };
  /** Retry only remembered intent and only an unavailable attempt. Ten one-second retries cover
   *  short startup outages before exponential backoff. Recheck inside the per-space queue so a
   *  timer already queued when disconnect runs cannot restore a forgotten connection. */
  async function connectRemembered(space: string, delay = 1000, fastRetries = 10): Promise<ServiceConnectionResult> {
    if (closed || !hasDaemonConnectIntent(space, home)) return result(space);
    cancelRetry(space);
    const r = await connectOnce(space);
    if (!closed && !disconnecting.has(space) && r.state === "unavailable") {
      const wait = r.reason === "computer-possession-invalid" ? 30_000 : delay;
      const timer = setTimeout(() => {
        retries.delete(space);
        void serial(space, () => connectRemembered(space, fastRetries > 1 ? 1000 : Math.min(delay * 2, 30_000), Math.max(0, fastRetries - 1)));
      }, wait);
      timer.unref();
      retries.set(space, timer);
    }
    return r;
  }

  return {
    register: (space, repair, again = false) => serial(space, async () => {
      if (closed || disconnecting.has(space)) return { outcome: "refused", space,
        message: "the daemon is stopping or disconnecting this space; no registration request was sent" };
      const abort = new AbortController();
      registering.set(space, abort);
      try {
        if (repair) {
          const repairState = serviceIdentityRepairState(space, home);
          if (!repairState)
            return { outcome: "refused", space, message: "The registration changed while Repair was running." };
          if (live.get(space)?.endpoint) {
            repairUnconfirmed.add(space);
            return { outcome: "refused", space, message: SERVICE_REGISTRATION_ACTIVE };
          }
          try { await closeLostServiceRegistration(space, home, abort.signal); }
          catch (error) {
            repairUnconfirmed.add(space);
            return { outcome: "refused", space, message: error instanceof Error && error.message === SERVICE_REGISTRATION_ACTIVE ? SERVICE_REGISTRATION_ACTIVE : SERVICE_REGISTRATION_UNCONFIRMED };
          }
          abort.signal.throwIfAborted();
          if (JSON.stringify(serviceIdentityRepairState(space, home)) !== JSON.stringify(repairState)) return { outcome: "refused", space, message: "The registration changed while Repair was running." };
          cancelRetry(space);
          removeServiceRecords(home, space);
          unconfirmedAssertions.delete(space);
          live.delete(space);
          repairUnconfirmed.delete(space);
        }
        const prior = live.get(space);
        const fresh = again && !unconfirmedAssertions.has(space) && prior?.state === "refused" && closedProposalReason(prior.reason);
        const r = await registerDaemon(space, home, abort.signal, observe, fresh, again || repair === true, unconfirmedAssertions);
        if (fresh && r.outcome !== "approval-required") return r;
        const current = live.get(space);
        // Registration alone cannot replace a live transport's state or revive ended authority.
        if (!abort.signal.aborted && !closed && !current?.endpoint && current?.state !== "ended") {
          live.set(space, { abort: new AbortController(), state: r.outcome === "registered" ? "disconnected" : fromRegister(r),
            ...("reason" in r && (closedProposalReason(r.reason) || computerRegistrationRefusal(r.reason)) ? { reason: r.reason } : {}),
            brokerUp: false, serving: new Map(), ...("remedy" in r ? { remedy: r.remedy } : {}) });
        }
        return r;
      } finally {
        registering.delete(space);
      }
    }),
    connect: (space) => serial(space, async () => {
      cancelRetry(space);
      const r = hasDaemonConnectIntent(space, home) ? await connectRemembered(space) : await connectOnce(space);
      if (live.get(space)?.state !== "connected" || disconnecting.has(space) || closed) return r;
      if (!hasDaemonConnectIntent(space, home)) {
        try { remember(space); }
        catch { unsavedIntent.add(space); return result(space); }
      }
      unsavedIntent.delete(space);
      return result(space);
    }),
    async disconnect(space) {
      cancelRetry(space);
      // Cancellation must happen outside the queue: its head may be awaiting this space.
      disconnecting.add(space);
      registering.get(space)?.abort();
      const current = live.get(space);
      if (current) cancel(current);
      return serial(space, async () => {
        try {
          cancelRetry(space);
          const l = live.get(space);
          if (l) { await teardown(l); live.delete(space); }
          unsavedIntent.delete(space);
          let removedRecords: string[];
          try {
            forgetMachineAssertion(home, space);
            removedRecords = removeServiceRecords(home, space, l?.asserted);
            if (storedServiceState(space, home) === "not-requested") unconfirmedAssertions.delete(space);
            repairUnconfirmed.delete(space);
          }
          catch (error) {
            observe?.(error, writeDirectory(error, dirname(daemonConnectIntentFile(space, home))));
            live.set(space, { abort: new AbortController(), state: "local-state-error", brokerUp: false, serving: new Map() });
            return { ...result(space), message: "the connection is closed, but removing its local service records failed; some records may remain. Repair their permissions and retry service-disconnect; the remote record may remain until you remove the computer in the dashboard" };
          }
          return { space, state: "disconnected", removedRecords,
            message: `not connected; removed local service records: ${removedRecords.length ? removedRecords.join(", ") : "none remained"}. The remote record may remain; remove the computer in the dashboard to revoke its authority` };
        } finally {
          disconnecting.delete(space);
        }
      });
    },
    status: (space) => result(space),
    retryingComputerPossession: (space) => Boolean((live.get(space)?.endpoint || retries.has(space)) && result(space).reason === "computer-possession-invalid"),
    snapshot: () => [...new Set([...live.keys(), ...repairUnconfirmed])].map(result),
    async resume(progress) {
      let entries: string[];
      try { entries = readdirSync(join(home, "daemon")); } catch { return []; }
      const spaces: string[] = [];
      for (const entry of entries) {
        const space = intentSpace(join(home, "daemon", entry, "service-connect.json"));
        if (space !== undefined) spaces.push(space);
      }
      let completed = 0;
      const settled = await Promise.all(spaces.map((space) => serial(space, () => connectRemembered(space)).then(result => {
        progress?.(++completed, spaces.length);
        return result;
      })));
      return settled.filter((r) => r.state === "connected").map((r) => r.space);
    },
    async close() {
      closed = true;
      for (const space of retries.keys()) cancelRetry(space);
      for (const abort of registering.values()) abort.abort();
      for (const l of live.values()) cancel(l);
      await Promise.all([...queue.values()]);
      await Promise.all([...live.values()].map((l) => teardown(l)));
      live.clear();
    },
  };
}
