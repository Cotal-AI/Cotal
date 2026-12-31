/**
 * The signer holder's start-up for an endpoint the delivery daemon serves (A1, plan section 2, E1).
 *
 * Order matters and is the plan's: the daemon starts first and binds Plane-3 and the delivery-admin
 * rail with the endpoint `unbound`. Only then does this run, because registration's barrier verify-
 * evicts a superseded serve family through that same rail, so a registration before the daemon had no
 * eviction oracle to call. Then:
 *
 *  1. load or create the persisted instance id and serve identity (the same on every start, so a
 *     restart is a takeover of the same registration);
 *  2. register and mint the serve credential behind the issuance fence (`registerDaemonEndpoint`), have
 *     the broker take the space's request account (`renewRequestAccount`), and mint the endpoint's request
 *     reader and store credentials;
 *  3. write every credential to the store the daemon reads;
 *  4. ask the daemon to adopt, with a fresh adoption op id; the daemon re-derives the grant, checks the
 *     candidate's rows, binds and answers what bound;
 *  5. ask the endpoint to describe itself, as any agent of the space can; the daemon ends a bind that no request
 *     reaches;
 *  6. write `ready` only when the endpoint answered, and the daemon then still reports the bind of the op id just
 *     sent, and that a request reached it.
 *
 * Any failure throws and `ready` is not written, so the caller (`ensureDelivery`) reports the endpoint loudly.
 * Nothing here falls back to serving without the daemon's proof. A bind that a request did reach may serve on
 * when a later step failed.
 */
import {
  ARTIFACTS_ENDPOINT, artifactsClusterArtifacts, artifactsContractArtifactValues, credsClaims, describeEndpoint, DEV_OWNER, dialerFor, drainAndClose,
  LIVE_CHANNEL_ENDPOINT, liveChannelContracts,
  mintCreds, mintLifecycleUid, newIdentity, standaloneConnectOpts, type ControlReply, type Profile, type SecretStore, type SpaceAuth,
} from "@cotal-ai/core";
import {
  ARTIFACT_DATA_CREDS_KIND, ARTIFACT_SWEEPER_CREDS_KIND,
  daemonEndpointKey, DAEMON_ENDPOINT_REQUEST_CREDS_KIND, DAEMON_ENDPOINT_SERVE_CREDS_KIND, loadOrCreateDaemonEndpointInstanceId,
  loadOrCreateDaemonEndpointServeIdentity, readDaemonEndpointInstanceId,
} from "./daemon-endpoint-material.js";
import { credentialFingerprint, registerDaemonEndpoint, remintDaemonEndpointServe, remintDaemonEndpointServeWithDeadline, renewRequestAccount, writeDaemonEndpointReady, type DaemonEndpointContract } from "./daemon-endpoint-registration.js";
import { assertClaimsPublishable } from "./broker-revocation.js";
import { mintRequestReader, readRequestAccount } from "./request-account.js";
import { DELIVERY_ADMIN_BOOT_WAIT_MS, isUnansweredDeliveryAdmin, untilDeliveryAdminAnswers, withScopedEndpoint } from "./endpoint-evict.js";

/** A store credential a served endpoint needs beside its serve credential: the profile it is minted
 *  under and the material kind it is written to. Its nkey is fresh on every mint. */
export interface DaemonEndpointStoreCred {
  profile: Profile;
  kind: string;
}

/** What one delivery-served endpoint needs from the signer holder. */
export interface DaemonEndpointBootstrap extends DaemonEndpointContract {
  storeCreds: readonly DaemonEndpointStoreCred[];
}

type DaemonEndpointBootstrapTarget = { auth: SpaceAuth; servers: string; space: string; tls?: boolean; store: SecretStore;
  log: (line: string) => void; lifetimeSeconds?: number;
  /** Only for `artifacts`: the deadline this hand-over sets for the space, as a whole Unix second, never earlier than the
   *  stored one. Without it the stored one stays. */
  serveUntil?: number };

/** The endpoints the signer holder can bootstrap for a delivery daemon, by the name `--serve` takes. */
export const DAEMON_ENDPOINT_BOOTSTRAPS: Readonly<Record<string, () => DaemonEndpointBootstrap>> = Object.freeze({
  [ARTIFACTS_ENDPOINT]: () => ({
    endpoint: ARTIFACTS_ENDPOINT,
    cluster: artifactsClusterArtifacts(),
    artifactValues: artifactsContractArtifactValues,
    storeCreds: [
      { profile: "artifact-data" as const, kind: ARTIFACT_DATA_CREDS_KIND },
      { profile: "artifact-sweeper" as const, kind: ARTIFACT_SWEEPER_CREDS_KIND },
    ],
  }),
  [LIVE_CHANNEL_ENDPOINT]: () => liveChannelBootstrap(),
});

/** Use the same explicit post switch as the hosted Delivery service. */
export function liveChannelBootstrap(post = false, ask = false, follow = false): DaemonEndpointBootstrap {
  const { cluster, artifactValues } = liveChannelContracts(post, ask, follow);
  return { endpoint: LIVE_CHANNEL_ENDPOINT, cluster, artifactValues, storeCreds: [] };
}

/** Parse the endpoint names `cotal up --serve` takes: comma-separated, deduplicated, each one an
 *  endpoint the signer holder can bootstrap. Throws naming the unknown names and the known ones. */
export function parseServeEndpoints(raw: string): string[] {
  const names = [...new Set(raw.split(",").map((n) => n.trim()).filter((n) => n.length > 0))];
  if (names.length === 0) throw new Error("--serve needs an endpoint name (for example --serve artifacts)");
  const unknown = names.filter((n) => !Object.hasOwn(DAEMON_ENDPOINT_BOOTSTRAPS, n));
  if (unknown.length)
    throw new Error(`--serve ${unknown.join(",")}: the delivery daemon serves only ${Object.keys(DAEMON_ENDPOINT_BOOTSTRAPS).join(", ")}`);
  return names;
}

/** A daemon whose lease is ready but whose start-up has not finished refuses an adoption with this
 *  text, adopting nothing. The launcher returns as soon as the lease is ready, so the first adoption
 *  can land in that window; it is waited out like an unanswered rail, not reported as a failure. */
const STILL_STARTING = /has not finished starting; nothing adopted/;

class DaemonStillStarting extends Error {}

/** A daemon whose lease came into question during a bind answers with this text, and nothing is bound. */
const LEASE_IN_QUESTION = /the daemon stopped serving its shard /;

/** Whether a failed {@link renewDaemonEndpoint} met a daemon that did not answer, had not finished starting or
 *  was checking its lease. Any other failure is a refusal of the renewal. */
export function isDaemonNotReady(e: unknown): boolean {
  const text = e instanceof Error ? e.message : String(e);
  return isUnansweredDeliveryAdmin(e) || STILL_STARTING.test(text) || LEASE_IN_QUESTION.test(text);
}

/** What the daemon says about one endpoint. `lease-lost` is the one unbound state that a renewal by the signer
 *  holder ends: it served, or was about to, and stopped to check its lease. `other` is everything else: never bound,
 *  which a registration under way looks like too, a refused bind, an unfamiliar cause, or no answer. */
export type DaemonEndpointAnswer = "bound" | "lease-lost" | "other";

/** Read the daemon's reply to `serveState` for one endpoint. */
export function daemonEndpointAnswer(reply: ControlReply): DaemonEndpointAnswer {
  const data = reply.ok ? reply.data as { bound?: unknown; cause?: unknown } | undefined : undefined;
  if (data?.bound === true) return "bound";
  return data?.bound === false && typeof data.cause === "string" && LEASE_IN_QUESTION.test(data.cause) ? "lease-lost" : "other";
}

/** What names this space's registration of `endpoint`: its instance and the serve credential stored for it.
 *  `undefined` when the space holds no complete registration. */
export async function daemonEndpointRegistration(store: SecretStore, space: string, endpoint: string): Promise<string | undefined> {
  const instanceId = await readDaemonEndpointInstanceId(store, space, endpoint);
  const creds = await store.get(daemonEndpointKey(space, endpoint, DAEMON_ENDPOINT_SERVE_CREDS_KIND));
  return instanceId === undefined || creds === undefined ? undefined : `${instanceId} ${credentialFingerprint(creds)}`;
}

/** Send one delivery-admin request on a scoped, short-lived `endpoint-evictor` credential: the one
 *  profile that publishes exactly that rail and nothing else. */
async function deliveryAdmin(
  target: { space: string; servers: string; auth: SpaceAuth; tls?: boolean },
  op: string,
  args: Record<string, unknown>,
  log: (line: string) => void,
): Promise<ControlReply> {
  let last: ControlReply | undefined;
  try {
    return await untilDeliveryAdminAnswers(DELIVERY_ADMIN_BOOT_WAIT_MS, async (requestMs) => {
      const reply = await withScopedEndpoint({ space: target.space, servers: target.servers, auth: target.auth, tlsRequired: target.tls }, "endpoint-evictor", `delivery-endpoint-${op}`,
        (ep) => ep.requestDeliveryAdmin(op, args, requestMs(20_000)));
      if (!reply.ok && STILL_STARTING.test(reply.error ?? "")) { last = reply; throw new DaemonStillStarting(reply.error); }
      return reply;
    },
    (reason, delayMs) => log(`• ${String(args.endpoint)}: waiting for the delivery daemon's admin rail (${reason}); retrying in ${delayMs}ms`),
    (e) => e instanceof DaemonStillStarting || isUnansweredDeliveryAdmin(e));
  } catch (e) {
    // The wait ended while the daemon was still starting: its own refusal is the answer.
    if (e instanceof DaemonStillStarting && last !== undefined) return last;
    throw e;
  }
}

/** Register a delivery-served endpoint, hand its credentials to the daemon, and write `ready` on the
 *  daemon's proof. Returns the epoch it bound at. */
export async function bootstrapDaemonEndpoint(
  target: DaemonEndpointBootstrapTarget,
  endpoint: DaemonEndpointBootstrap,
): Promise<{ epoch: number; instanceId: string }> {
  return handOver(target, endpoint, "register");
}

/** {@link bootstrapDaemonEndpoint} for a start that found the broker and the daemon running. Registering again an endpoint the
 *  daemon already serves would end the calls it is serving, and a failure there would fail a start that changes nothing. So it
 *  is left alone, or renewed once its credential is past half its life: without a manager a repeated start is what renews it.
 *  After a renewal that failed, the daemon keeps serving on the credential it has. Anything unclear is registered again. */
export async function ensureDaemonEndpoint(
  target: Parameters<typeof bootstrapDaemonEndpoint>[0],
  endpoint: DaemonEndpointBootstrap,
  now: () => number = Date.now,
): Promise<void> {
  const name = endpoint.endpoint, { log } = target;
  const served = await servedRegistration(target, name);
  if (served !== undefined) {
    if (now() / 1000 < (served.iat + served.exp) / 2) { log(`• ${name}: the running delivery daemon already serves it`); return; }
    try { await renewDaemonEndpoint(target, endpoint); return; }
    catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      const daemon = await daemonServes(target, name);
      const since = daemon?.reached && daemon.registration === served.registration ? served : await servedRegistration(target, name);
      if (since !== undefined && now() / 1000 < since.exp) {
        log(since === served
          ? `! ${name}: its credential was not renewed (${why}). The running delivery daemon serves it until ${new Date(served.exp * 1000).toISOString()}; run \`cotal up\` again before then`
          : `• ${name}: this renewal did not finish (${why}), and the running delivery daemon already serves a newer credential`);
        return;
      }
      log(`! ${name}: its credential was not renewed (${why}), and the delivery daemon does not confirm that it still serves; registering it again`);
    }
  }
  await bootstrapDaemonEndpoint(target, endpoint);
}

/** How long a start waits for a renewal that another process, such as the manager, has under way. */
const RENEWAL_SETTLE_MS = 15_000;

/** The registration this store holds, with the life of its credential, when the daemon serves that one and a request reached it.
 *  While another process renews it, the daemon serves another credential than the stored one, or one that no request has
 *  reached yet. So a daemon that serves is asked again for {@link RENEWAL_SETTLE_MS} before the answer is no. */
async function servedRegistration(target: Parameters<typeof bootstrapDaemonEndpoint>[0], name: string): Promise<{ registration: string; iat: number; exp: number } | undefined> {
  const { store, space } = target;
  for (const until = performance.now() + RENEWAL_SETTLE_MS; ; await new Promise((r) => setTimeout(r, 500))) {
    const daemon = await daemonServes(target, name);
    if (daemon === undefined) return undefined;
    if (daemon.reached && daemon.registration === await daemonEndpointRegistration(store, space, name)) {
      const creds = await store.get(daemonEndpointKey(space, name, DAEMON_ENDPOINT_SERVE_CREDS_KIND));
      if (creds === undefined) return undefined;
      const { iat, exp } = credsClaims(creds);
      return iat === undefined || exp === undefined ? undefined : { registration: daemon.registration, iat, exp };
    }
    if (performance.now() >= until) return undefined;
  }
}

/** What the daemon serves under `name`, as {@link daemonEndpointRegistration} writes it, and whether a request reached it. It is
 *  asked for as long as a registration would wait for the same answer, so a slow daemon does not look like one that serves nothing. */
async function daemonServes(target: Parameters<typeof bootstrapDaemonEndpoint>[0], name: string): Promise<{ registration: string; reached: boolean } | undefined> {
  const reply = await deliveryAdmin(target, "serveState", { endpoint: name }, target.log).catch(() => undefined);
  const data = reply?.ok ? reply.data as { bound?: unknown; state?: { instanceId?: unknown; credentialFingerprint?: unknown; reached?: unknown } } | undefined : undefined;
  return data?.bound === true && data.state !== undefined
    ? { registration: `${data.state.instanceId} ${data.state.credentialFingerprint}`, reached: data.state.reached === true } : undefined;
}

/** Renew a delivery-served endpoint's credentials (the manager's renewal pass): re-mint the serve
 *  credential for the same registration at the current epoch behind the fence, re-mint the request reader
 *  and the store credentials, and have the daemon adopt them. The daemon binds the candidate only after its own
 *  checks, and keeps the last-good connection serving on any refusal; `ready` is rewritten only when
 *  it reports this exact credential bound. Throws on any refusal, so the caller records it loudly. */
export async function renewDaemonEndpoint(
  target: DaemonEndpointBootstrapTarget,
  endpoint: DaemonEndpointBootstrap,
): Promise<{ epoch: number; instanceId: string }> {
  return handOver(target, endpoint, "remint");
}

async function handOver(
  target: DaemonEndpointBootstrapTarget,
  endpoint: DaemonEndpointBootstrap,
  mode: "register" | "remint",
): Promise<{ epoch: number; instanceId: string }> {
  const { store, space, log } = target;
  const name = endpoint.endpoint;
  // Registering ends the request readers issued before, which takes a claim the broker confirms. A root that can
  // publish none is refused before anything it has is replaced.
  if (mode === "register") await assertClaimsPublishable({ space, store, auth: target.auth }).catch((e: Error) => {
    throw new Error(`${name}: this root cannot end the request credentials issued before, so the endpoint is not registered: ${e.message}`, { cause: e });
  });
  const instanceId = await loadOrCreateDaemonEndpointInstanceId(store, space, name);
  const serveIdentity = await loadOrCreateDaemonEndpointServeIdentity(store, space, name);
  const reg = { auth: target.auth, servers: target.servers, space, tls: target.tls, lifetimeSeconds: target.lifetimeSeconds, instanceId, serveIdentity, log, store };
  const change = target.serveUntil === undefined ? undefined : { serveUntil: target.serveUntil };
  if (change) {
    // The daemon may still be starting, so it is waited for here. Setting the deadline asks it a second time and does not wait.
    const ready = await deliveryAdmin(target, "serveState", { endpoint: name }, log);
    if (!ready.ok) throw new Error(`${name}: the delivery daemon did not report its serve state: ${ready.error}; no deadline moved`);
  }
  const minted = mode === "register" ? await registerDaemonEndpoint(reg, endpoint, change)
    : change ? await remintDaemonEndpointServeWithDeadline(reg, endpoint, change) : await remintDaemonEndpointServe(reg, endpoint);
  const requests = mode === "register" ? await renewRequestAccount(reg, store, name) : await readRequestAccount(store, space);
  if (requests === undefined) throw new Error(`${name}: space "${space}" has no request account, so its daemon could take no request; a restart registers the endpoint again and makes one`);
  await store.put(daemonEndpointKey(space, name, DAEMON_ENDPOINT_REQUEST_CREDS_KIND), await mintRequestReader(requests, { endpoint: name, instanceId, commands: minted.grant.commands }));
  for (const cred of endpoint.storeCreds)
    await store.put(daemonEndpointKey(space, name, cred.kind), await mintCreds(target.auth, newIdentity(), cred.profile));
  await store.put(daemonEndpointKey(space, name, DAEMON_ENDPOINT_SERVE_CREDS_KIND), minted.creds);
  const adoptionOpId = mintLifecycleUid();
  const adopted = await deliveryAdmin(target, "adoptEndpointCreds", { endpoint: name, adoptionOpId }, log);
  if (!adopted.ok) throw new Error(`${name}: the delivery daemon did not bind the credential just minted: ${adopted.error}`);
  await askAsAgent(target, name, (adopted.data as { epoch: number }).epoch);
  const reply = await deliveryAdmin(target, "serveState", { endpoint: name }, log);
  if (!reply.ok) throw new Error(`${name}: the delivery daemon did not report its serve state: ${reply.error}`);
  const state = reply.data as { bound?: boolean; state?: { epoch?: unknown; credentialFingerprint?: unknown; adoptionOpId?: unknown; instanceId?: unknown; reached?: unknown } } | undefined;
  const s = state?.state;
  if (state?.bound !== true || s === undefined || typeof s.epoch !== "number" || typeof s.credentialFingerprint !== "string")
    throw new Error(`${name}: the delivery daemon reports it unbound after adoption (${JSON.stringify(state ?? null)}); ready was not written`);
  if (s.adoptionOpId !== adoptionOpId || s.instanceId !== instanceId)
    throw new Error(`${name}: the delivery daemon reports a bind from another adoption (op ${String(s.adoptionOpId)}), not the one just sent; ready was not written`);
  if (s.reached !== true) throw new Error(`${name}: the delivery daemon reports that no request of the space has reached this bind; ready was not written`);
  await writeDaemonEndpointReady(reg, name, minted, { epoch: s.epoch, credentialFingerprint: s.credentialFingerprint });
  log(`✓ ${name}: ${mode === "register" ? "registered" : "renewed"}, bound by the delivery daemon at epoch ${s.epoch}, ready`);
  return { epoch: s.epoch, instanceId };
}

/** Ask the endpoint to describe itself, on a one-minute credential of an ordinary agent, three times at most: the
 *  proof that a request from the space reaches the daemon with its publisher stated, and that the answer gets
 *  back. It says nothing about the other commands. A bind that it does not reach, the daemon ends itself. */
async function askAsAgent(target: { auth: SpaceAuth; servers: string; space: string; tls?: boolean }, endpoint: string, epoch: number): Promise<void> {
  const id = newIdentity(), uid = mintLifecycleUid();
  const creds = await mintCreds(target.auth, id, "agent", { lifecycleUid: uid, allowSubscribe: [], allowPublish: [], expiresInSeconds: 60 });
  const nc = await dialerFor(target.servers)({ servers: target.servers, ...standaloneConnectOpts({ creds, tls: target.tls === true }), name: `cotal-${endpoint}-check`, reconnect: false });
  try {
    for (let tries = 1; ; tries++) {
      try { await describeEndpoint(nc, target.space, endpoint, { owner: DEV_OWNER, actor: id.id, uid }, { minEpoch: epoch, deadlineMs: 10_000 }); return; }
      catch (e) {
        if (tries === 3) throw new Error(`${endpoint}: the delivery daemon bound it, but a request from the space got no answer (${(e as Error).message}); ready was not written, and the daemon ends the bind unless a request reaches it`);
      }
    }
  } finally {
    await drainAndClose(nc);
  }
}

/** Ask the delivery daemon one read-only question about the `artifacts` endpoint (`serveState`,
 *  `artifactHolders` or `artifactUsage`), once, with a short wait: an operator command reports a daemon that does not
 *  answer rather than waiting for one to start. Throws when the rail is unanswered or the daemon
 *  refuses, with its own text. */
export async function askArtifactsEndpoint(
  target: { space: string; servers: string; auth: SpaceAuth; tls?: boolean },
  op: "serveState" | "artifactHolders" | "artifactUsage",
): Promise<unknown> {
  const reply = await withScopedEndpoint({ space: target.space, servers: target.servers, auth: target.auth, tlsRequired: target.tls }, "endpoint-evictor", `artifacts-${op}`,
    (ep) => ep.requestDeliveryAdmin(op, { endpoint: ARTIFACTS_ENDPOINT }, 20_000));
  if (!reply.ok) throw new Error(reply.error ?? `${op}: the delivery daemon refused`);
  return reply.data;
}
