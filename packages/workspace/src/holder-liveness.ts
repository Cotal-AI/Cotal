/**
 * The gate reconciler's AFFIRMATIVE freeze-holder check (Cotal #391), over the delivery daemon's
 * `ctl.delivery-admin` rail — the READ twin of {@link makeManagerEndpointEvictionEvidence}, and
 * deliberately shaped like it so the two guards of the same repair read the same way.
 *
 * The `$SYS` CONNZ capability lives with the DELIVERY DAEMON (co-located with the broker), never in
 * a seed-holding process — the same rail split the evictor obeys. This reaches it with a
 * per-call SCOPED `endpoint-evictor` credential: pub the delivery-admin subject + reply +
 * `$JS.API.INFO`, nothing else. That credential names eviction because it is the rail's existing
 * scope; the VERB it calls here is read-only, and the daemon-side executor opens only the CONNZ
 * observer cred — the kick-capable evictor cred is never read on that path.
 *
 * EVERY FAILURE IS A REFUSAL, NEVER A PASS. Unlike the evictor — whose no-oracle case throws so the
 * barrier fails closed — this returns a STRUCTURED verdict, because the reconciler must tell the
 * operator WHICH condition refused. The mapping is total and there is no branch that infers death:
 *   - a reachable daemon's `live` / `gone` / `unknown` verdict passes through as-is;
 *   - a daemon refusal, an unreachable rail, or a REQUEST TIMEOUT is `unestablishable` — a timeout
 *     is the canonical "absence of evidence", and reading it as death is the exact defect this
 *     command exists to avoid;
 *   - a garbled reply, or one that does not ECHO the principal asked about, is `unestablishable` —
 *     a result that does not verifiably describe THIS principal never authorizes.
 *
 * Each query also reads the delivery lease (`lease.0`) before it is sent, and a refusal or an
 * unreachable rail reads it again, so the refusal names what is blocking the rail instead of always
 * advising a restart (#1062). Those reads are diagnostic only: they change the copy, never the verdict.
 */
import { parsePrincipalLivenessResult, type ControlReply, type DeliveryLeaseInfo, type HolderLiveness, type SpaceAuth } from "@cotal-ai/core";
import { untilDeliveryAdminAnswers, readScopedPluginChannelState, withScopedEndpoint } from "./endpoint-evict.js";

/**
 * Map a delivery-admin reply to the reconciler's verdict — the whole trust-boundary decision, as
 * ONE pure function so the rail probe and the tests exercise the SAME mapping rather than two
 * copies that can drift. Every non-verdict is `unestablishable`; nothing here can yield `gone`
 * except an oracle that affirmatively said so under a complete sweep.
 */
export function holderLivenessFromReply(data: unknown, principal: string): HolderLiveness {
  // Closed + ECHO-BOUND parse: the reply crosses a trust boundary, and one that describes a
  // different principal (or no principal) tells us nothing about ours.
  const parsed = parsePrincipalLivenessResult(data, principal);
  if (parsed === undefined)
    return {
      state: "unestablishable",
      detail: `garbled or foreign liveness result (${JSON.stringify(data ?? null)}); a result that does not verifiably describe "${principal}" never authorizes`,
    };
  // An internally CONTRADICTORY success never authorizes: `gone` is (sweep complete, none remain),
  // so `gone` under an incomplete sweep is a broken oracle, not a verdict.
  if (parsed.state === "gone" && parsed.sweepComplete !== true)
    return {
      state: "unestablishable",
      detail: "the oracle reported gone with sweepComplete=false; a contradictory result never authorizes",
    };
  return {
    state: parsed.state,
    detail: `delivery-daemon CONNZ sweep, sweepComplete=${String(parsed.sweepComplete)}${parsed.note ? `: ${parsed.note}` : ""}`,
  };
}

/** What `lease.0` says about the daemon that should have answered. `absent` and `unreadable` stay
 *  apart for the reason `readDeliveryLeaseEntry` keeps them apart: a row that cannot be read is not
 *  evidence that nobody holds the shard. */
type DeliveryLeaseReading =
  | { state: "absent" }
  /** `remedy` replaces the advice to fix the lease read where the lease read is not what failed.
   *  `unfinished` marks a read that failed or did not answer, as against a row that was read. */
  | { state: "unreadable"; error: string; remedy?: string; unfinished?: true }
  | { state: "held"; lease: DeliveryLeaseInfo };

/** A lease time the diagnosis can print. Finite is not enough: `Date` stops at ±8.64e15 ms, and
 *  `toISOString()` throws past it. */
function isLeaseTime(t: unknown): t is number {
  return typeof t === "number" && !Number.isNaN(new Date(t).getTime());
}

function leaseTime(t: number, now: number): string {
  return `${new Date(t).toISOString()} (${Math.max(0, Math.round((now - t) / 1000))}s ago)`;
}

/** The lease row as facts. The row records no account, so the account named is the space account
 *  whose lease bucket holds it, the only account its writer can have authenticated in. */
function deliveryLeaseFacts(reading: DeliveryLeaseReading, account: string, now: number = Date.now()): string {
  if (reading.state === "absent") return "lease.0 is absent: no delivery daemon holds the shard";
  if (reading.state === "unreadable") return `lease.0 is unreadable (${reading.unfinished ? "the diagnosis did not finish, " : ""}${reading.error})`;
  const { holder, acquiredAt, since, ready } = reading.lease;
  const acquired = acquiredAt === undefined ? "acquired at an unknown time (the row predates that field)" : `acquired ${leaseTime(acquiredAt, now)}`;
  return `lease.0 is held by "${holder}" (account ${account}), ${ready ? "ready" : "NOT ready"}, ${acquired}, row written ${leaseTime(since, now)}`;
}

const isUnfinished = (reading: DeliveryLeaseReading) => reading.state === "unreadable" && reading.unfinished === true;

/** The lease facts a refusal prints. When the final diagnosis does not finish, the last reading an
 *  attempt completed still stands. */
function finalLeaseFacts(final: DeliveryLeaseReading, established: DeliveryLeaseReading | undefined, account: string): string {
  if (final.state !== "unreadable" || !final.unfinished || established === undefined) return deliveryLeaseFacts(final, account);
  return `${deliveryLeaseFacts(established, account)}, as last read; the diagnosis did not finish, ${final.error}`;
}

/** Did one run of one daemon hold `lease.0` both before the query and after it failed? Only then can
 *  the holder read afterwards be the daemon that left the query unanswered. A row with no incarnation
 *  predates the field, and two of them cannot be proven the same run. */
function sameLeaseHolder(before: DeliveryLeaseReading, after: DeliveryLeaseReading): boolean {
  return (
    before.state === "held" &&
    after.state === "held" &&
    before.lease.holder === after.lease.holder &&
    before.lease.incarnation !== undefined &&
    before.lease.incarnation === after.lease.incarnation
  );
}

/** Who to act on when the rail did not answer at all. Only an absent lease means no daemon is
 *  running; every other reading names something that starting another daemon would not fix. A
 *  holder that took the shard while the query was outstanding was never asked, so it is not named
 *  as the blocker. Even the same ready holder on both reads is not proof it was asked: the rail is
 *  queue-grouped, and a stopped daemon whose lease lapsed can stay subscribed and take the query. */
function unansweredRailBlocker(before: DeliveryLeaseReading, after: DeliveryLeaseReading): string {
  if (after.state === "absent") return "Start the delivery daemon (`cotal up` runs it) and re-run";
  if (after.state === "unreadable")
    return `The daemon that should answer cannot be named, so do not assume none is running: ${after.remedy ?? "fix the lease read, then re-run"}`;
  const { holder, ready } = after.lease;
  if (!sameLeaseHolder(before, after)) {
    const was = before.state === "held" ? `held by "${before.lease.holder}" (incarnation ${before.lease.incarnation ?? "unknown"})` : before.state;
    return `lease.0 was ${was} when the query was sent, so "${holder}" may not be the daemon that left it unanswered. Re-run before stopping anything`;
  }
  return ready
    ? `"${holder}" held the shard as ready before and after the query, but the rail is queue-grouped, so the query may have gone to another daemon still subscribed to it, such as a stopped one whose lease lapsed. Re-run before stopping anything. If no run gets an answer, stop any other delivery daemon still running for this space, then stop or restart "${holder}"; another daemon cannot take the lease while it is held`
    : `The blocker is "${holder}": it claimed the shard and has not bound its rails. Wait for it to become ready, or stop it so its lease lapses, then re-run`;
}

/** Read `lease.0` under a per-call read-only `observer` credential, the profile `cotal status` reads
 *  it with; the evictor credential holds no lease read by design. The observer is minted in the shape
 *  the plugin channel record, read first, asks for. `stillWanted` throws once the caller has given up
 *  waiting, and no observer is minted after it. Never throws: a failed read is itself a reading. */
async function readDeliveryLeaseForDiagnosis(
  opts: { space: string; servers: string; auth: SpaceAuth; tlsRequired?: boolean },
  stillWanted: () => void,
): Promise<DeliveryLeaseReading> {
  let enabled: boolean;
  try {
    enabled = (await readScopedPluginChannelState(opts)).state.enabled;
  } catch (e) {
    return { state: "unreadable", unfinished: true, error: e instanceof Error ? e.message : String(e), remedy: "fix the plugin channel record read, then re-run" };
  }
  try {
    stillWanted();
    return await withScopedEndpoint(opts, "observer", "manager-lease-diagnosis", async (ep): Promise<DeliveryLeaseReading> => {
      const entry = await ep.readDeliveryLeaseEntry(0);
      if (!entry) return { state: "absent" };
      const { holder, acquiredAt, since, ready } = entry.info;
      if (typeof holder !== "string" || typeof ready !== "boolean" || !isLeaseTime(since) || (acquiredAt !== undefined && !isLeaseTime(acquiredAt)))
        return { state: "unreadable", error: `row is not a lease record: ${JSON.stringify(entry.info)}` };
      return { state: "held", lease: entry.info };
    }, 60, enabled);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    // No lease bucket means no daemon can hold the shard, the reading `cotal status --components` gives it.
    return /stream not found/i.test(error) ? { state: "absent" } : { state: "unreadable", unfinished: true, error };
  }
}

/** Build the reconciler's `probeHolder(principal) → verdict`. Per-call connection, exactly as the
 *  evictor does: a standing privileged connection would be a wider surface holding nothing. */
export function makeManagerHolderLivenessProbe(opts: {
  space: string;
  servers: string;
  auth: SpaceAuth;
  tlsRequired?: boolean;
  log: (line: string) => void;
  /** How long an UNREACHABLE rail is retried before the probe answers `unestablishable` (#871).
   *  Manager boot passes a wait; the operator's `cotal reconcile-gate` answers on one attempt. */
  unreachableWaitMs?: number;
}): (principal: string) => Promise<HolderLiveness> {
  return async (principal: string): Promise<HolderLiveness> => {
    // Read before each query so a failed query can be pinned to the holder it could have reached.
    // Unknown until an attempt reads it: the wait can abandon an attempt before its read finishes.
    let leaseBefore: DeliveryLeaseReading = { state: "unreadable", unfinished: true, error: "the wait ended before it was read" };
    let established: DeliveryLeaseReading | undefined;
    let sent = false;
    // One diagnosis at a time: the wait can abandon an attempt while it is still reading.
    let reading = false;
    const diagnose = async (stillWanted: () => void = () => {}): Promise<DeliveryLeaseReading> => {
      if (reading) return { state: "unreadable", unfinished: true, error: "an abandoned attempt is still running", remedy: "re-run" };
      reading = true;
      try {
        return await readDeliveryLeaseForDiagnosis(opts, stillWanted);
      } finally {
        reading = false;
      }
    };
    const ask = async (requestMs: (capMs: number) => number): Promise<ControlReply> => {
      // `requestMs` throws once the wait is over, on the monotonic clock: no mint starts after it.
      requestMs(1);
      leaseBefore = await diagnose(() => { requestMs(1); });
      if (!isUnfinished(leaseBefore)) established = leaseBefore;
      requestMs(1);
      return withScopedEndpoint(opts, "endpoint-evictor", "manager-holder-liveness", (ep) => {
        const timeoutMs = requestMs(15_000);
        sent = true;
        return ep.requestDeliveryAdmin("principalLiveness", { principal }, timeoutMs);
      });
    };
    try {
      const r = await untilDeliveryAdminAnswers(opts.unreachableWaitMs ?? 0, ask, (reason, delayMs) =>
        opts.log(`manager-holder-liveness: ${principal}: the ctl.delivery-admin rail did not answer (${reason}); retrying in ${delayMs / 1000}s`));
      if (!r.ok)
        return {
          state: "unestablishable",
          detail: `the delivery daemon refused the liveness query: ${r.error ?? "(no error copy)"}; ${finalLeaseFacts(await diagnose(), established, opts.auth.account.pub)}`,
        };
      const verdict = holderLivenessFromReply(r.data, principal);
      opts.log(`manager-holder-liveness: ${principal}: ${verdict.state} (${verdict.detail})`);
      return verdict;
    } catch (e) {
      // The rail is unreachable, or the request TIMED OUT. Both are UNKNOWABILITY, and neither is
      // death: this is the branch a mutation would have to corrupt to turn verify-dead into
      // assume-dead-on-timeout, and it is the reason the reconciler refuses instead of proceeding.
      // Taken now, so an abandoned attempt that finishes its read later cannot pass for "before".
      const before = leaseBefore, known = established, asked = sent;
      const lease = await diagnose();
      return {
        state: "unestablishable",
        detail:
          `${asked ? "the delivery daemon is not reachable on the ctl.delivery-admin rail" : "the liveness query was not sent to the delivery daemon"} (${e instanceof Error ? e.message : String(e)}); ` +
          `${finalLeaseFacts(lease, known, opts.auth.account.pub)}. ${!asked && lease.state === "held" ? "The daemon was never asked. Re-run" : unansweredRailBlocker(before, lease)}. ` +
          `Without the liveness oracle the freeze-holder "${principal}" cannot be proven gone, and this repair never infers death from silence`,
      };
    }
  };
}
