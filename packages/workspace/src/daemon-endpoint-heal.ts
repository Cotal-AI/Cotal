/**
 * The heal of a daemon-served endpoint whose registration froze its own gate (SPEC 13.1).
 *
 * A daemon-endpoint registration on a root on disk that composes a broker step runs under an executor
 * named `local.epexec_<opId>`, with a short lifetime, and records that executor and its intended spec on
 * the freeze. Such a freeze is repaired, while the daemon keeps serving, once the executor is provably
 * finished: past its expiry by the broker's clock and absent from a complete sweep. The repair runs in its
 * own `local.eprep_<repairId>` executor session, which the gate claim records. Everything else keeps the
 * freeze-holder-gone repair, and a renewal refuses it.
 */
import {
  mintLifecycleUid, observeAccountLivenessWithCreds, SKEW_MARGIN_SEC, specIntentDigest,
  recordsBucket, type AttributedRepair, type EndpointServeExecutorCredential, type GateOpExecutor, type SecretStore, type SpecStream,
} from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { spentUserKeys } from "./broker-revocation.js";
import { membershipObserverCredsKey } from "./space-segmentation.js";
import type { DaemonEndpointTarget } from "./daemon-endpoint-registration.js";

/** A daemon-endpoint registration executor's lifetime: its broker push budget (30 s) plus an eviction
 *  that can wait 60 s for an unreachable daemon, plus the sweeps, with room. */
export const DAEMON_REGISTRATION_EXECUTOR_TTL_SEC = 180;

/** The refusal a renewal gives for a freeze with no executor attribution. */
export const LEGACY_FREEZE_REFUSAL = "the frozen registration carries no executor attribution, so it is repaired only by a restart: run `cotal down`, then `cotal up`";

/** The executor lifetime a target asks for: the daemon default, or its test seam. */
export const executorTtl = (t: Pick<DaemonEndpointTarget, "registrationExecutorTtlSec">): number => t.registrationExecutorTtlSec ?? DAEMON_REGISTRATION_EXECUTOR_TTL_SEC;

/** A store on disk, the only one whose claim lock excludes another process's push. */
export const isRootStore = (store: SecretStore | undefined): boolean => store?.identity?.kind === "fs";

/** The evidence an attributed repair reads: one sweep of the space account through the membership
 *  observer credential, and the push's own spent-key rule. */
export function attributedRepairFor(
  t: Pick<DaemonEndpointTarget, "space" | "servers" | "tls" | "auth">,
  store: SecretStore,
  executor: EndpointServeExecutorCredential,
  repairId: string,
  stream: SpecStream,
): AttributedRepair {
  const composition = store.identity?.kind === "fs" ? { injected: false as const, root: store.identity.root } : { injected: true as const };
  return {
    executor, repairId, stream,
    sweep: async () => {
      const observerCreds = await store.get(membershipObserverCredsKey(t.space, composition));
      if (!observerCreds) throw new Error("no membership observer credential is stored for this space, so the frozen registration's executor cannot be proven finished; nothing was written");
      return observeAccountLivenessWithCreds({ servers: t.servers, observerCreds, accountId: t.auth.account.pub, tls: t.tls === true });
    },
    spentKeys: (keys, serverNow) => spentUserKeys(store, t.space, keys, serverNow),
  };
}

/** A fresh repair id and the executor session options that name it. */
export function repairSession(t: Pick<DaemonEndpointTarget, "registrationExecutorTtlSec">): { repairId: string; opts: { actor: string; expiresInSeconds: number } } {
  const repairId = mintLifecycleUid();
  return { repairId, opts: { actor: `eprep_${repairId}`, expiresInSeconds: executorTtl(t) } };
}

/** The attribution an attributed registration's freeze records, and the push guard its broker step
 *  runs: a closed executor connection, or one within 5 s of its expiry, publishes nothing. */
export function registrationAttribution(
  executor: EndpointServeExecutorCredential,
  spec: unknown,
  isClosed: () => boolean,
  stream: SpecStream,
): { attribution: { executor: GateOpExecutor; intent: { specDigest: string }; stream: SpecStream }; beforePublish: () => void } {
  return {
    attribution: { executor, intent: { specDigest: specIntentDigest(spec) }, stream },
    beforePublish: () => {
      if (isClosed() || Math.floor(Date.now() / 1000) >= executor.exp - 5)
        throw new Error("this registration's executor has ended, so it publishes nothing");
    },
  };
}

/** When an attributed freeze's executor is past its bound, in Unix ms by the local clock. The repair
 *  itself checks the broker's clock; this only times a wait or a timer. */
export const eligibleAtMs = (executor: GateOpExecutor): number => (executor.exp + SKEW_MARGIN_SEC + 1) * 1000;

/** A failure after the gate is open, in a heal or a re-mint: the mint, a store-credential put or the
 *  adoption. The gate stands, and the renewal owner retries every minute until the daemon reports the
 *  credential bound or the gate has left the open state at `epoch`. */
export class PostReopenFailure extends Error {
  constructor(readonly endpoint: string, readonly healed: boolean, readonly epoch: number, readonly step: string, cause: unknown) {
    super(`${endpoint}: ${healed ? "the frozen registration was completed (or aborted) and the gate is open" : "the gate is open"} at epoch ${epoch}, but ${step} failed: ${(cause as Error)?.message ?? String(cause)}; retrying every minute`);
    this.name = "PostReopenFailure";
  }
}

/** The ready write failed after the daemon reported the credential bound. The endpoint serves at
 *  `epoch`; only its `ready` status is stale. Nothing is retried for it: a re-mint would replace a
 *  credential that works, and the next renewal pass writes `ready` again. */
export class ReadyWriteFailed extends Error {
  constructor(readonly endpoint: string, readonly epoch: number, cause: unknown) {
    super(`${endpoint}: bound and serving at epoch ${epoch}; only its ready status is stale: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = "ReadyWriteFailed";
  }
}

/** A renewal refused because the frozen registration's executor is not yet past its bound. */
export class HealNotYetEligible extends Error {
  constructor(readonly eligibleAt: number, message: string) {
    super(message);
    this.name = "HealNotYetEligible";
  }
}

/** The records stream of `space`, reached through the executor session's own connection. */
export async function recordsStream(nc: NatsConnection, space: string): Promise<SpecStream> {
  return { jsm: await jetstreamManager(nc), bucket: recordsBucket(space) };
}
