/**
 * Auth-host read-only Manager owner index key (`mgrbyowner`) and read-only spawn delegation
 * preflight (`preflightSpawnAuth`). Performs zero ledger writes, never shares cache entries across
 * callers, immediately reflects live revocation, and never discloses owner/actor tokens in reasons.
 */
import {
  assertDerivedOwnerToken,
  assertLifecycleToken,
  assertRoleOnlyNextStep,
  canonicalJson,
  capabilityWithin,
  derivePreflightVerdict,
  preflightNotVisibleAnswer,
  preflightThrottledAnswer,
  rawDigest,
  type PreflightAnswer,
  type PreflightGeneration,
  type PreflightMissingGrants,
} from "@cotal-ai/core";
import { findActorUnified, measureSpawnerOverreach } from "./ledger.js";

/** Auth-host-only owner index key for one Manager instance (`mgrbyowner.<owner>.<instanceId>`). */
export function managerOwnerIndexKey(owner: string, instanceId: string): string {
  return `mgrbyowner.${assertDerivedOwnerToken(owner)}.${assertLifecycleToken(instanceId, "managerInstanceId")}`;
}

export const AUTH_PREFLIGHT_CACHE_DEFAULT_TTL_MS = 5_000;

export interface AuthPreflightCache {
  get(key: string, nowMs?: number): PreflightAnswer | undefined;
  set(key: string, answer: PreflightAnswer, nowMs?: number): void;
  size(): number;
}

export function createAuthPreflightCache(maxEntries = 2048, ttlMs = AUTH_PREFLIGHT_CACHE_DEFAULT_TTL_MS): AuthPreflightCache {
  const entries = new Map<string, { answer: PreflightAnswer; expiresAt: number }>();
  return {
    get(key: string, nowMs = Date.now()): PreflightAnswer | undefined {
      const hit = entries.get(key);
      if (!hit) return undefined;
      if (nowMs >= hit.expiresAt) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, hit);
      return hit.answer;
    },
    set(key: string, answer: PreflightAnswer, nowMs = answer.observedAt): void {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, { answer, expiresAt: nowMs + ttlMs });
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value as string);
    },
    size: () => entries.size,
  };
}

export interface AuthPreflightRateLimiter {
  take(callerKey: string, nowMs: number): boolean;
}

export function createAuthPreflightRateLimiter(opts: { maxPerWindow: number; windowMs: number; maxBuckets?: number }): AuthPreflightRateLimiter {
  const maxBuckets = opts.maxBuckets ?? 1024;
  const buckets = new Map<string, number[]>();
  return {
    take(callerKey: string, nowMs: number): boolean {
      const existing = buckets.get(callerKey);
      let stamps: number[];
      if (existing !== undefined) {
        buckets.delete(callerKey);
        buckets.set(callerKey, existing);
        stamps = existing;
      } else {
        if (buckets.size >= maxBuckets) buckets.delete(buckets.keys().next().value as string);
        stamps = [];
        buckets.set(callerKey, stamps);
      }
      while (stamps.length > 0 && nowMs - stamps[0]! >= opts.windowMs) stamps.shift();
      if (stamps.length >= opts.maxPerWindow) return false;
      stamps.push(nowMs);
      return true;
    },
  };
}

export interface PreflightSpawnAuthOptions {
  space: string;
  dir: string;
  caller: { owner: string; actor: string; generation: string };
  targetSpace?: string;
  managerInstanceId: string;
  child: {
    role?: string;
    capabilities?: string[];
    allowSubscribe?: string[];
    allowPublish?: string[];
  };
  ownerManagers: (owner: string) => Promise<ReadonlyArray<{ instanceId: string; state: "candidate" | "not-live" }>>;
  pluginChannelsEnabled?: boolean;
  cache?: AuthPreflightCache;
  limiter?: AuthPreflightRateLimiter;
  now?: () => number;
}

function buildDeficitCopy(missing: PreflightMissingGrants, role?: string): { reason: string; nextStep: string } {
  if (missing.roles?.length) {
    const need = missing.roles[0]!;
    return {
      reason: `missing ${need} capability`,
      nextStep: assertRoleOnlyNextStep(`spawn without role ${JSON.stringify(role ?? need.slice("role:".length))} or request ${need}`),
    };
  }
  if (missing.capabilities?.length) {
    const need = missing.capabilities.join(", ");
    return {
      reason: `missing capability [${need}]`,
      nextStep: assertRoleOnlyNextStep(`spawn without [${need}] or request capability grant`),
    };
  }
  if (missing.read?.length || missing.post?.length) {
    const parts = [
      ...(missing.read?.length ? [`read [${missing.read.join(", ")}]`] : []),
      ...(missing.post?.length ? [`post [${missing.post.join(", ")}]`] : []),
    ];
    return {
      reason: `channel grant exceeds caller scope (${parts.join("; ")})`,
      nextStep: assertRoleOnlyNextStep("narrow child channels to caller scope or request channel grant"),
    };
  }
  return {
    reason: "delegation exceeds active grant",
    nextStep: assertRoleOnlyNextStep("narrow requested spawn options to current grant"),
  };
}

/** Read-only auth-host evaluation of `"may caller spawn child on managerInstanceId"`. */
export async function preflightSpawnAuth(opts: PreflightSpawnAuthOptions): Promise<PreflightAnswer> {
  const observedAt = opts.now ? opts.now() : Date.now();
  const generation: PreflightGeneration = { caller: opts.caller.generation, source: "live-ledger" };
  const target = { endpoint: "manager", instanceId: opts.managerInstanceId, command: "spawn" };
  const callerKey = `${opts.caller.owner}.${opts.caller.actor}`;
  if (opts.limiter && !opts.limiter.take(callerKey, observedAt))
    return preflightThrottledAnswer({ observedAt, generation, action: "manager.spawn", target });
  if (opts.targetSpace !== undefined && opts.targetSpace !== opts.space)
    return preflightNotVisibleAnswer({ observedAt, generation, action: "manager.spawn", target });

  const managers = await opts.ownerManagers(opts.caller.owner);
  const manager = managers.find((m) => m.instanceId === opts.managerInstanceId);
  if (manager === undefined)
    return preflightNotVisibleAnswer({ observedAt, generation, action: "manager.spawn", target });

  const availability = manager.state === "candidate" ? "accepting" as const : "not-accepting" as const;
  const callerRow = findActorUnified(opts.dir, opts.caller.owner, opts.caller.actor);
  if (!callerRow) {
    return {
      v: 1, advisory: true, observedAt, generation, action: "manager.spawn", target,
      verdict: "no", permission: "denied", availability, compatibility: "unknown",
      scope: `instance=${opts.managerInstanceId}`,
      missingGrants: { capabilities: ["spawn"] },
      reason: "caller holds no active grant",
      nextStep: "request spawn capability grant",
    };
  }

  const report = measureSpawnerOverreach(opts.dir, {
    owner: opts.caller.owner,
    actor: "_preflight_child",
    parent: callerKey,
    scope: opts.child.capabilities ?? [],
    allowSubscribe: opts.child.allowSubscribe ?? [],
    allowPublish: opts.child.allowPublish ?? [],
    ...(opts.child.role !== undefined ? { role: opts.child.role } : {}),
  }, opts.pluginChannelsEnabled ?? false);

  const policyDigest = rawDigest(canonicalJson([
    callerRow.scope, callerRow.allowSubscribe, callerRow.allowPublish, callerRow.lifecycleUid ?? "", callerRow.grantedAt,
    report.chainDigestInput,
  ]));
  const cacheKey = opts.cache
    ? canonicalJson([callerKey, opts.caller.generation, policyDigest, opts.space, opts.managerInstanceId, manager.state, opts.child])
    : undefined;
  if (cacheKey !== undefined) {
    const cached = opts.cache!.get(cacheKey, observedAt);
    if (cached !== undefined) return { ...cached, observedAt };
  }

  let answer: PreflightAnswer;
  if (!capabilityWithin(callerRow.scope, "spawn")) {
    answer = {
      v: 1, advisory: true, observedAt, generation, action: "manager.spawn", target,
      verdict: "no", permission: "denied", availability, compatibility: "unknown",
      scope: `instance=${opts.managerInstanceId}`,
      missingGrants: { capabilities: ["spawn"] },
      reason: "missing spawn capability",
      nextStep: "request spawn capability grant",
    };
  } else if (!report.ok) {
    const missingGrants: PreflightMissingGrants = {
      ...(report.missingRoles.length ? { roles: report.missingRoles } : {}),
      ...(report.missingCapabilities.length ? { capabilities: report.missingCapabilities } : {}),
      ...(report.missingRead.length ? { read: report.missingRead } : {}),
      ...(report.missingPost.length ? { post: report.missingPost } : {}),
    };
    const hasMissing = Object.keys(missingGrants).length > 0;
    const { reason, nextStep } = buildDeficitCopy(missingGrants, opts.child.role);
    answer = {
      v: 1, advisory: true, observedAt, generation, action: "manager.spawn", target,
      verdict: "no", permission: "denied", availability, compatibility: "compatible",
      scope: `instance=${opts.managerInstanceId}`,
      ...(hasMissing ? { missingGrants } : {}),
      reason,
      nextStep,
    };
  } else {
    const permission = "allowed" as const;
    const compatibility = "compatible" as const;
    answer = {
      v: 1, advisory: true, observedAt, generation, action: "manager.spawn", target,
      verdict: derivePreflightVerdict({ permission, availability, compatibility }),
      permission,
      availability,
      compatibility,
      scope: `instance=${opts.managerInstanceId}`,
      reason: availability === "accepting" ? "grant allows spawn" : "manager gate is not live",
      nextStep: availability === "accepting" ? `spawn on manager ${opts.managerInstanceId}` : "choose an accepting manager",
    };
  }
  if (cacheKey !== undefined) opts.cache!.set(cacheKey, answer, observedAt);
  return answer;
}
