/**
 * The manager's VERIFIED-EVICTION seam for its own endpoint-registration barrier (SPEC 13.1). A
 * restart re-registers the SAME logical instanceId with an ADVANCED epoch, and
 * §13.1 requires the SUPERSEDED serve family to die BEFORE the new authority is visible — so the
 * registration barrier's PHASE 2 must VERIFY-EVICT the predecessor's serve principal. The `$SYS`
 * scan → KICK → verify capability lives with the DELIVERY DAEMON (co-located with the broker), never
 * in this process (the manager holds the DATA signing seed; the rail split keeps `$SYS` material
 * out of any seed-holder). This reaches the daemon over the privileged `ctl.delivery-admin` rail
 * with a per-call SCOPED `endpoint-evictor` credential (pub the delivery-admin subject + reply +
 * `$JS.API.INFO`, nothing else — narrower than the `supervisor` profile auth's barrier-evict reuses).
 *
 * NO-ORACLE = LOUD (no-fallbacks): if the daemon is unreachable the evictor THROWS an error NAMING
 * THE CURE, so the barrier's PHASE-2 failure carries it and the gate stays frozen for reconciliation
 * — a crash-restart on an auth mesh NEVER skips eviction. A reachable daemon that REFUSES throws its
 * own reason instead (it answered, so it is never reported as unreachable), and a garbled or
 * contradictory answer throws too; the barrier treats all of these as fail-closed. Verified-gone is
 * conclusive only as (scan complete, none remain).
 */
import { CotalEndpoint, EVICT_PRINCIPALS_MAX, LEASE_TTL_MS, mintCreds, newIdentity, readPluginChannelSpaceState, rejectionText, type ControlReply, type EvictionResult, type PluginChannelSpaceSnapshot, type SpaceAuth } from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import { RequestError, TimeoutError, type NatsConnection } from "@nats-io/transport-node";

/** How long a manager BOOT waits out a `ctl.delivery-admin` rail that does not answer (#871): two
 *  delivery lease TTLs. `cotal up` starts the daemon before the manager, but a daemon that binds
 *  after the CLI's readiness wait, or one that quiesced to re-check its lease and re-acquires it once
 *  the stale row lapses, leaves the rail silent for up to about one TTL. Giving up on the first miss
 *  turned that window into a dead manager and, at re-registration, a frozen gate. */
export const DELIVERY_ADMIN_BOOT_WAIT_MS = 2 * LEASE_TTL_MS;

/** True only for a delivery-admin request that went UNANSWERED: it timed out, or the broker reported
 *  no responder. A reply that does not decode was answered, and an auth or local failure is not the
 *  daemon's silence, so boot never waits either out (#871). */
export function isUnansweredDeliveryAdmin(e: unknown): boolean {
  return e instanceof TimeoutError || (e instanceof RequestError && e.isNoResponders());
}

/** Run `attempt` until it resolves, retrying at once and then at one-second intervals while
 *  `retryable` accepts the failure, and settle within `waitMs` on the monotonic clock (#871). The
 *  wait ends on time even inside an attempt that is still minting, connecting or reading, so it must be safe to
 *  abandon: it sizes its request with `requestMs(capMs)`, which cuts the cap to what is left and
 *  throws once nothing is, so an abandoned attempt sends nothing. No retry sleeps longer than half of
 *  what is left, because a no-responder failure is immediate and a daemon that binds in the last
 *  stretch must still be asked. When the wait ends, the last failure is rethrown unchanged, so the
 *  caller's fail-closed refusal reads the same with or without the wait. `waitMs` 0 is one attempt at
 *  the cap. */
export async function untilDeliveryAdminAnswers<T>(
  waitMs: number,
  attempt: (requestMs: (capMs: number) => number) => Promise<T>,
  onRetry: (reason: string, delayMs: number) => void,
  retryable: (e: unknown) => boolean = isUnansweredDeliveryAdmin,
): Promise<T> {
  if (waitMs <= 0) return attempt((capMs) => capMs);
  const deadline = performance.now() + waitMs;
  const leftMs = () => deadline - performance.now();
  const requestMs = (capMs: number) => {
    const left = leftMs();
    if (left <= 0) throw new TimeoutError();
    return Math.min(capMs, Math.ceil(left));
  };
  const ended = new TimeoutError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitEnds = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(ended), waitMs)));
  let failure: unknown = ended;
  try {
    for (let retry = 0; leftMs() > 0; retry++) {
      try {
        return await Promise.race([attempt(requestMs), waitEnds]);
      } catch (e) {
        if (e === ended) break;
        if (!retryable(e)) throw e;
        failure = e;
      }
      const remaining = leftMs();
      if (remaining <= 0) break;
      const sleepMs = retry === 0 ? 0 : Math.ceil(Math.min(1_000, remaining / 2));
      onRetry(failure instanceof Error ? failure.message : String(failure), sleepMs);
      await new Promise((r) => setTimeout(r, sleepMs));
    }
    throw failure;
  } finally {
    clearTimeout(timer);
  }
}

/** Run `work` on a short-lived, non-participating endpoint holding one `profile` credential: the one
 *  place the evictors, the liveness probe and spawn onboarding decide how they connect. The lifetime
 *  is 60s, which bounds a copied credential to a minute, unless the caller names a longer window; the
 *  profile default is never used because `observer` has none. The endpoint's stop neither replaces
 *  nor delays the outcome. Only an `observer` takes the space's plugin channel mode. */
export function withScopedEndpoint<T>(
  opts: { space: string; servers: string; auth: SpaceAuth; tlsRequired?: boolean },
  profile: "observer",
  name: string,
  work: (ep: CotalEndpoint) => Promise<T>,
  expiresInSeconds: number,
  pluginChannelsEnabled: boolean,
): Promise<T>;
export function withScopedEndpoint<T>(
  opts: { space: string; servers: string; auth: SpaceAuth; tlsRequired?: boolean },
  profile: "endpoint-evictor" | "observer" | "provisioner",
  name: string,
  work: (ep: CotalEndpoint) => Promise<T>,
  expiresInSeconds?: number,
): Promise<T>;
export async function withScopedEndpoint<T>(
  opts: { space: string; servers: string; auth: SpaceAuth; tlsRequired?: boolean },
  profile: "endpoint-evictor" | "observer" | "provisioner",
  name: string,
  work: (ep: CotalEndpoint) => Promise<T>,
  expiresInSeconds = 60,
  pluginChannelsEnabled?: boolean,
): Promise<T> {
  const id = newIdentity();
  let ep: CotalEndpoint | undefined;
  try {
    ep = new CotalEndpoint({
      space: opts.space,
      servers: opts.servers,
      tls: opts.tlsRequired,
      creds: await mintCreds(opts.auth, id, profile, { expiresInSeconds, pluginChannelsEnabled }),
      card: { id: id.id, name, kind: "endpoint" },
      channels: [],
      consume: false,
      watchChannels: false,
      watchPresence: false,
      registerPresence: false,
    });
    ep.on("error", () => {});
    await ep.start();
    return await work(ep);
  } finally {
    void ep?.stop().catch(() => {});
  }
}

/** A space's plugin channel record as one operation read it from the leader. */
export type ScopedPluginChannelState = PluginChannelSpaceSnapshot & { readonly space: string };

/** Read the space's plugin channel record on a `provisioner` credential that lives 60s. Only this
 *  function sees the connection, and it stops the endpoint without waiting for that. The connect and the read
 *  each give up after 5s. A failed read throws; it never reads as a space with plugin channels off. */
export async function readScopedPluginChannelState(
  opts: { space: string; servers: string; auth: SpaceAuth; tlsRequired?: boolean },
): Promise<ScopedPluginChannelState> {
  const id = newIdentity();
  let connection: NatsConnection | undefined;
  let ep: CotalEndpoint | undefined;
  try {
    ep = new CotalEndpoint({
      space: opts.space,
      servers: opts.servers,
      tls: opts.tlsRequired,
      creds: await mintCreds(opts.auth, id, "provisioner", { expiresInSeconds: 60 }),
      card: { id: id.id, name: "plugin-channel-state", kind: "endpoint" },
      channels: [],
      consume: false,
      watchChannels: false,
      watchPresence: false,
      registerPresence: false,
      transportConnectTimeoutMs: 5_000,
      onConnection: (nc) => { connection = nc; },
    });
    ep.on("error", () => {});
    await ep.start();
    if (!connection) throw new Error("the provisioner connection is not available");
    const read = await readPluginChannelSpaceState(await jetstreamManager(connection, { checkAPI: false, timeout: 5_000 }), opts.space);
    return { space: opts.space, ...read };
  } catch (error) {
    throw new Error(`plugin-channel-state-unavailable: ${rejectionText(error)}`, { cause: error });
  } finally {
    void ep?.stop().catch(() => {});
  }
}

/** Accept one daemon eviction result only when it verifiably describes `principal`. A garbled,
 *  foreign or internally contradictory result throws, so it never authorizes. */
function checkedEviction(principal: string, data: unknown, log: (line: string) => void): EvictionResult {
  const d = data as Partial<EvictionResult> | undefined;
  if (
    d === undefined || d === null || d.principal !== principal ||
    typeof d.kicked !== "number" || !Number.isSafeInteger(d.kicked) || d.kicked < 0 ||
    typeof d.remaining !== "number" || !Number.isSafeInteger(d.remaining) || d.remaining < 0 ||
    typeof d.verifiedGone !== "boolean" || typeof d.scanComplete !== "boolean"
  ) {
    log(`manager-endpoint-evict: ${principal}: garbled or foreign eviction result (${JSON.stringify(data ?? null)}); a result that does not verifiably describe this principal never authorizes`);
    throw new Error(`the delivery daemon returned garbled or foreign eviction evidence for "${principal}"`);
  }
  // An internally CONTRADICTORY success never authorizes (verified-gone is (scan complete, none remain)).
  if (d.verifiedGone === true && (d.scanComplete !== true || d.remaining !== 0)) {
    log(`manager-endpoint-evict: ${principal}: verifiedGone with scanComplete=${String(d.scanComplete)} remaining=${d.remaining}; a contradictory result never authorizes`);
    throw new Error(`the delivery daemon returned contradictory eviction evidence for "${principal}"`);
  }
  return d as EvictionResult;
}

/** Verify-evict ONE principal over the delivery daemon's `ctl.delivery-admin` rail, answering the
 *  daemon's evidence. Per-call connection (eviction is a rare, heavyweight barrier step; a standing
 *  privileged connection would be a wider surface holding nothing). */
export function makeManagerEndpointEvictionEvidence(opts: {
  space: string;
  servers: string;
  auth: SpaceAuth;
  tlsRequired?: boolean;
  log: (line: string) => void;
  /** How long an UNREACHABLE rail is retried before the evictor throws (#871). A refusal or an
   *  unusable answer is never retried: the daemon answered. Absent means one attempt. */
  unreachableWaitMs?: number;
}): (holderPrincipal: string) => Promise<EvictionResult> {
  return async (principal: string): Promise<EvictionResult> => {
    // A per-eviction SCOPED cred for ONE ~15s delivery-admin call. endpoint-evictor holds EXACTLY its
    // own delivery-admin request+reply rail — no lease, presence, store, consumer, KV, or executing right.
    const ask = (requestMs: (capMs: number) => number): Promise<ControlReply> =>
      withScopedEndpoint(opts, "endpoint-evictor", "manager-endpoint-evict", (ep) =>
        ep.requestDeliveryAdmin("evictPrincipal", { principal }, requestMs(15_000)));
    let r: ControlReply;
    try {
      r = await untilDeliveryAdminAnswers(opts.unreachableWaitMs ?? 0, ask, (reason, delayMs) =>
        opts.log(`manager-endpoint-evict: ${principal}: the ctl.delivery-admin rail did not answer (${reason}); retrying in ${delayMs / 1000}s`));
    } catch (e) {
      // NO-ORACLE = LOUD (SPEC 13.1, no-fallbacks): the delivery-admin rail is unreachable, so
      // eviction is UNKNOWN. THROW naming the cure so the barrier's PHASE-2 error carries it and the
      // gate stays frozen — never a silent skip that could resurrect old-epoch authority.
      throw new Error(
        `the delivery daemon is not reachable on the ctl.delivery-admin rail (${e instanceof Error ? e.message : String(e)}); ` +
        `a restart on an auth mesh cannot verify-evict the superseded serve family principal "${principal}" without the liveness oracle. ` +
        `Start the delivery daemon (\`cotal up\` runs it) and retry — eviction is never skipped (SPEC 13.1)`,
      );
    }
    // The daemon ANSWERED from here on, so nothing below is relabelled as unreachable: a refusal
    // carries the daemon's own reason (e.g. a missing $SYS cred and how to re-mint it).
    if (!r.ok) {
      // The daemon is REACHABLE but refused (e.g. the principal is still connected — a genuine live
      // predecessor). Not verified gone → fail-closed (the barrier leaves the gate frozen).
      opts.log(`manager-endpoint-evict: ${principal}: the delivery daemon refused the eviction: ${r.error ?? "(no error copy)"}`);
      throw new Error(`the delivery daemon refused eviction of "${principal}": ${r.error ?? "no error copy"}`);
    }
    return checkedEviction(principal, r.data, opts.log);
  };
}

type HolderEvictor = (holderPrincipals: readonly string[], userKeys?: readonly string[]) => Promise<boolean[]>;

/** Verify-evict a SET of holders with one `evictPrincipals` request (one shared daemon sweep) per
 *  {@link EVICT_PRINCIPALS_MAX} holders. Answers `verifiedGone` per holder in input order. A daemon
 *  that refuses, does not answer or answers unusably throws what happened, and nothing is reported
 *  verified. The caller adds what that leaves behind and the cure. */
export function makeHolderEvictor(opts: Parameters<typeof makeManagerEndpointEvictionEvidence>[0]): HolderEvictor {
  return async (principals, userKeys) => {
    const verified: boolean[] = [];
    for (let i = 0; i < principals.length; i += EVICT_PRINCIPALS_MAX) {
      const chunk = principals.slice(i, i + EVICT_PRINCIPALS_MAX);
      // Each attempt mints its own 60s credential, so waiting out a silent rail never leaves a
      // request riding a credential that expired during the wait.
      const ask = (requestMs: (capMs: number) => number): Promise<ControlReply> =>
        withScopedEndpoint(opts, "endpoint-evictor", "manager-endpoint-evict", (ep) =>
          ep.requestDeliveryAdmin("evictPrincipals", { principals: chunk, ...(userKeys?.length ? { userKeys: [...userKeys] } : {}) }, requestMs(15_000)));
      const r = await untilDeliveryAdminAnswers(opts.unreachableWaitMs ?? 0, ask, (reason, delayMs) =>
        opts.log(`manager-endpoint-evict: the ctl.delivery-admin rail did not answer (${reason}); retrying in ${delayMs / 1000}s`));
      if (!r.ok) {
        opts.log(`manager-endpoint-evict: the delivery daemon refused the family eviction: ${r.error ?? "(no error copy)"}`);
        throw new Error(`the delivery daemon refused the family eviction: ${r.error ?? "no error copy"}`);
      }
      if (!Array.isArray(r.data) || r.data.length !== chunk.length) {
        opts.log(`manager-endpoint-evict: the family eviction answered ${Array.isArray(r.data) ? r.data.length : "no"} result(s) for ${chunk.length} holder(s); a result set that does not match the request never authorizes`);
        throw new Error(`the delivery daemon returned a family eviction result set that does not match the ${chunk.length} holder(s) asked about`);
      }
      chunk.forEach((p, j) => verified.push(checkedEviction(p, (r.data as unknown[])[j], opts.log).verifiedGone));
    }
    return verified;
  };
}

/** {@link makeHolderEvictor} for the registration barrier and the frozen-gate repair: every failure
 *  leaves their gate frozen, and says so with the cure. */
export function makeManagerEndpointHolderEvictor(opts: Parameters<typeof makeManagerEndpointEvictionEvidence>[0]): HolderEvictor {
  const evict = makeHolderEvictor(opts);
  return async (principals, userKeys) => {
    try {
      return await evict(principals, userKeys);
    } catch (e) {
      throw new Error(
        `the delivery daemon could not verify-evict the credential family on the ctl.delivery-admin rail (${e instanceof Error ? e.message : String(e)}); ` +
        `the gate stays frozen. Start the delivery daemon (\`cotal up\` runs it) at this version and retry — eviction is never skipped (SPEC 13.1)`,
      );
    }
  };
}
