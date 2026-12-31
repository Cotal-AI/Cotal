/**
 * The daemon side of the endpoints the delivery daemon serves (A1): which endpoints it was asked to
 * serve, where each one's material comes from, and the delivery-admin hooks that adopt and report.
 *
 * Opt-in only (plan section 2, C4). A daemon started without `--serve` (or a hosted context without
 * `endpoints`) builds none of this, serves nothing new and opens no new connection. A daemon asked to
 * serve an endpoint starts with it `unbound`: it binds Plane-3 and the delivery-admin rail first, so
 * the signer holder's registration barrier has its eviction oracle, and binds the endpoint only when the
 * signer holder asks it to adopt a freshly minted serve credential.
 *
 * The daemon never holds a grant from the store. On every adoption it re-reads the serve credential, the
 * credential that reads the endpoint's requests, the instance id and the serve nkey's public half, then re-derives the grant from leader reads
 * (`endpoint-bind.ts`).
 */
import type { JetStreamManager } from "@nats-io/jetstream";
import { ARTIFACT_STORE_KIND, ARTIFACTS_ENDPOINT, LIVE_CHANNEL_ENDPOINT, isArtifactStoreBlockBytes, isArtifactStoreMaterialKinds, registry, type ArtifactStore, type CotalEndpoint, type EpServeContext, type NativeConnectionBinding, type SecretStore } from "@cotal-ai/core";
import { daemonEndpointKey, DAEMON_ENDPOINT_REQUEST_CREDS_KIND, DAEMON_ENDPOINT_SERVE_CREDS_KIND, manifestExtensionNames, materializeFromManifest, readArtifactStoreBinding, readDaemonEndpointInstanceId, readDaemonEndpointServeId } from "@cotal-ai/workspace";
import { readFileSync } from "node:fs";

/** This package's version: every first-party package releases at one version, so an installed
 *  first-party store must carry the same one. */
const DELIVERY_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
import { DaemonEndpointBinder, type DaemonServedEndpoint, type ServeState } from "./endpoint-bind.js";
import { JETSTREAM_ARTIFACT_STORE } from "./stores/jetstream-name.js";

/** Every endpoint a delivery daemon knows how to serve, by name. A name outside this list is refused
 *  at start, before anything dials. Names only: the factories are built per daemon, after what they
 *  depend on (the artifact store) is resolved. */
export const SERVED_ENDPOINT_NAMES: readonly string[] = Object.freeze([ARTIFACTS_ENDPOINT, LIVE_CHANNEL_ENDPOINT]);

/** One daemon's factories for the endpoints it serves, built once its dependencies are resolved. */
type ServedEndpointCatalog = Readonly<Record<string, (ctx: ServedEndpointContext) => DaemonServedEndpoint>>;

/** A read-only decision bound by the embedding authority to this account and space. */
export type ArtifactGrantReader = (request: {
  caller: { owner: string; actor: string; lifecycleUid: string };
  command: string;
  signal: AbortSignal;
  deadline?: number;
}) => Promise<"allowed" | "denied" | "unavailable">;

/** What a served endpoint's factory is handed: where to dial, the store holding its material, the
 *  daemon's own endpoint for fresh ACL reads, and the daemon's log. */
export interface ServedEndpointContext {
  authorizeArtifacts?: ArtifactGrantReader;
  authorizeChannelRead?: (context: EpServeContext, channel: string, guard: () => void) => Promise<boolean>;
  space: string;
  servers: string;
  tls: boolean;
  store: SecretStore;
  /** The daemon's delivery endpoint: the live read ACL by alias, and whether a lifecycle was retired, ride its connection. */
  delivery: Pick<CotalEndpoint, "aclForAlias" | "lifecycleRetired">;
  /** The daemon's delivery connection's JetStream manager, for the leader reads the delivery
   *  credential holds (confirm-attach's chat entry). Throws before the first adoption. */
  deliveryJsm: () => JetStreamManager;
  log: (line: string) => void;
}

/** Check a list of endpoint names, as a lane's manifest `serve` gives them: each one a name this daemon
 *  serves, deduplicated. Every element is checked as it is, never split. */
export function checkServeNames(names: readonly string[], known: readonly string[]): string[] {
  const unknown = names.filter((n) => !known.includes(n));
  if (unknown.length)
    throw new Error(`delivery: serve ${unknown.map((n) => JSON.stringify(n)).join(", ")}: this daemon serves only ${known.join(", ") || "no endpoint"}`);
  return [...new Set(names)];
}

/** Parse `--serve <a,b>` into endpoint names: deduplicated, each one a name this daemon serves. */
export function parseServeFlag(raw: string | undefined, known: readonly string[]): string[] {
  if (raw === undefined) return [];
  const names = raw.split(",").map((n) => n.trim()).filter((n) => n.length > 0);
  if (names.length === 0) throw new Error("delivery: --serve needs an endpoint name (for example --serve artifacts)");
  const unknown = names.filter((n) => !known.includes(n));
  if (unknown.length)
    throw new Error(`delivery: --serve ${unknown.join(",")}: this daemon serves only ${known.join(", ") || "no endpoint"}`);
  return [...new Set(names)];
}

/** The artifact store a daemon serving `artifacts` for `space` uses, resolved once at start and
 *  before anything dials. The space's binding names it; no binding means the default store. A
 *  binding that is not a store name, a name nobody registered, or a store whose block size is out of
 *  range refuses by name, and nothing falls back to another store. The daemon logs which store it took. */
export async function resolveArtifactStore(store: SecretStore, space: string, log: (line: string) => void, opts: { installed?: boolean } = {}): Promise<ArtifactStore> {
  const bound = await readArtifactStoreBinding(store, space);
  const name = bound ?? JETSTREAM_ARTIFACT_STORE;
  let resolved: ArtifactStore;
  try { resolved = registry.resolve<ArtifactStore>(ARTIFACT_STORE_KIND, name); }
  catch {
    // A store nobody registered in this process may be an installed extension. Only an operator
    // daemon (no injected secret store) looks there; a hosted composition imports its stores itself.
    if (opts.installed !== true || !manifestExtensionNames(ARTIFACT_STORE_KIND).includes(name))
      throw new Error(`delivery: no artifact store "${name}" is registered; nothing was started`);
    try { resolved = await materializeFromManifest<ArtifactStore>({ kind: ARTIFACT_STORE_KIND, name }, { expectedGeneration: DELIVERY_VERSION }); }
    catch (e) { throw new Error(`delivery: the artifact store "${name}" failed to load (${loadCause(e)}); nothing was started`); }
  }
  if (!isArtifactStoreBlockBytes(resolved.blockBytes))
    throw new Error(`delivery: artifact store "${name}" declares an invalid block size; nothing was started`);
  if (resolved.direct === true && !isArtifactStoreMaterialKinds(resolved.materialKinds))
    throw new Error(`delivery: artifact store "${name}" takes bytes directly but declares no valid material kinds; nothing was started`);
  log(`• ${ARTIFACTS_ENDPOINT}: artifact store "${name}" (${bound === undefined ? "no binding: the default" : "bound for this space"})`);
  return resolved;
}

/** The first line of a load failure, without paths of this machine. */
function loadCause(e: unknown): string {
  const line = String((e as Error)?.message ?? e).split("\n")[0]!;
  return line.replace(/\/[^\s'"]+/g, "<path>").slice(0, 300);
}

/** The daemon's served endpoints: one binder each, and the two delivery-admin hooks. */
export class ServedEndpoints {
  private readonly binders = new Map<string, DaemonEndpointBinder>();

  /** The daemon's delivery connection's JetStream manager, as the last adoption handed it over. */
  private deliveryJsm: JetStreamManager | undefined;

  constructor(private readonly opts: {
    space: string;
    servers: string;
    tls: boolean;
    names: readonly string[];
    catalog: ServedEndpointCatalog;
    authorizeArtifacts?: ArtifactGrantReader;
    authorizeChannelRead?: ServedEndpointContext["authorizeChannelRead"];
    /** The store the signer holder writes each endpoint's material to: the delivery cred's store. */
    store: SecretStore;
    delivery: ServedEndpointContext["delivery"];
    log: (line: string) => void;
  }) {
    const ctx: ServedEndpointContext = {
      space: opts.space, servers: opts.servers, tls: opts.tls, store: opts.store, delivery: opts.delivery, log: opts.log,
      authorizeArtifacts: opts.authorizeArtifacts,
      authorizeChannelRead: opts.authorizeChannelRead,
      deliveryJsm: () => {
        if (this.deliveryJsm === undefined) throw new Error("the delivery connection has not handed over its JetStream manager yet");
        return this.deliveryJsm;
      },
    };
    for (const name of opts.names) {
      const factory = opts.catalog[name];
      if (factory === undefined) throw new Error(`delivery: no served endpoint named ${name}`);
      this.binders.set(name, new DaemonEndpointBinder({
        space: opts.space, servers: opts.servers, tls: opts.tls, endpoint: factory(ctx), log: opts.log,
      }));
    }
  }

  get names(): string[] {
    return [...this.binders.keys()];
  }

  private binder(endpoint: string): DaemonEndpointBinder {
    const binder = this.binders.get(endpoint);
    if (binder === undefined)
      throw new Error(`this daemon does not serve ${endpoint}${this.binders.size ? ` (it serves ${this.names.join(", ")})` : ""}`);
    return binder;
  }

  /** delivery-admin `adoptEndpointCreds`: re-read the endpoint's material and bind it. `jsm` is the
   *  daemon's own connection's manager; the bind's gate and spec reads ride it, and so do the handlers'
   *  delivery-connection reads (confirm-attach's chat entry), through {@link ServedEndpointContext.deliveryJsm}. */
  async adopt(endpoint: string, adoptionOpId: string, jsm: JetStreamManager): Promise<ServeState> {
    this.deliveryJsm = jsm;
    const binder = this.binder(endpoint);
    const { store, space } = this.opts;
    const [creds, requestCreds, instanceId, serveId] = await Promise.all([
      store.get(daemonEndpointKey(space, endpoint, DAEMON_ENDPOINT_SERVE_CREDS_KIND)),
      store.get(daemonEndpointKey(space, endpoint, DAEMON_ENDPOINT_REQUEST_CREDS_KIND)),
      readDaemonEndpointInstanceId(store, space, endpoint),
      readDaemonEndpointServeId(store, space, endpoint),
    ]);
    if (creds === undefined || requestCreds === undefined || instanceId === undefined || serveId === undefined)
      throw new Error(`${endpoint}: the signer holder has not registered it yet (no ${[creds === undefined ? "serve credential" : "", requestCreds === undefined ? "request credential" : "", instanceId === undefined ? "instance id" : "", serveId === undefined ? "serve identity" : ""].filter(Boolean).join(", ")}); nothing adopted`);
    return binder.adopt({ creds, requestCreds, instanceId, serveId, adoptionOpId, jsm });
  }

  /** delivery-admin `serveState`. */
  state(endpoint: string): ReturnType<DaemonEndpointBinder["serveState"]> {
    return this.binder(endpoint).serveState();
  }

  /** delivery-admin `artifactHolders` and `artifactUsage`: answered by the endpoint itself, only while this
   *  daemon holds the lease, so a daemon that lost it never answers for the index. */
  async indexRead(endpoint: string, read: "holders" | "usage"): Promise<unknown> {
    const binder = this.binder(endpoint);
    if (!binder.leaseIsHeld()) throw new Error(`${endpoint}: this daemon does not hold the space's lease; it cannot say what the index holds`);
    return binder.indexRead(read);
  }

  /** The startup line: what was asked for and what is bound. */
  describe(): string {
    return this.names.map((n) => {
      const s = this.binder(n).serveState();
      return s.bound ? `${n} bound at epoch ${s.state.epoch}` : `${n} unbound (${s.cause})`;
    }).join("; ");
  }

  async quiesce(cause: string): Promise<void> {
    await Promise.all([...this.binders.values()].map((b) => b.quiesce(cause)));
  }

  leaseRegained(): void {
    for (const b of this.binders.values()) b.leaseRegained();
  }

  nativeConnections(): { label: string; binding: NativeConnectionBinding }[] {
    return [...this.binders.values()].flatMap((b) => b.nativeConnections());
  }

  async close(): Promise<void> {
    await Promise.all([...this.binders.values()].map((b) => b.close()));
  }
}
