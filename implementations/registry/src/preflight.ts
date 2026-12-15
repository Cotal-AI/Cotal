/**
 * Exact keyed registry preflight (`preflightEndpoint`), revision-1 caller guard,
 * caller-isolated revision-keyed cache, and per-caller rate limiter. Performs zero
 * target-endpoint requests, bounds `args` size with uniform `bad-request`, and exits
 * before any `svc.*` read whenever the caller's publish ceiling does not cover the target.
 */
import { randomBytes } from "node:crypto";
import {
  canonicalJson,
  compileContractSchema,
  ContractInvalidError,
  contractDigest,
  derivePreflightVerdict,
  EP_AUTHZ_MODES,
  EpEnvelopeError,
  epRequestSubject,
  isIssuedCaller,
  issuedPermitsSubject,
  mintLifecycleUid,
  parseClosureManifest,
  PREFLIGHT_MAX_ARGS_BYTES,
  preflightNotVisibleAnswer,
  preflightThrottledAnswer,
  rawDigest,
  SCHEMA_PROFILE,
  verifyClusterManifest,
  verifyClusterRoot,
  type ClusterCommand,
  type ClusterDocument,
  type ContractValidator,
  type EpAuthzMode,
  type EpCaller,
  type EpServeContext,
  type EpTarget,
  type IssuedEvidence,
  type IssuedSubjectPermission,
  type PreflightAnswer,
  type PreflightAvailabilityState,
  type PreflightCompatibilityState,
  type PreflightGeneration,
  type PreflightTarget,
  type RegistryPreflightInput,
} from "@cotal-ai/core";
import type { RegistryAnswerOptions, RegistryReads } from "./answer.js";

export const REGISTRY_PREFLIGHT_MIN_REVISION = 2;
export const PREFLIGHT_CACHE_DEFAULT_TTL_MS = 5_000;

const UNIFORM_OVER_BOUND_ARGS = "preflight args exceed maximum size or depth";

/** Caller-isolated preflight cache keyed by caller principal, generation, ceiling digest, revisions and query. */
export interface PreflightCache {
  get(key: string, nowMs?: number): PreflightAnswer | undefined;
  set(key: string, answer: PreflightAnswer, nowMs?: number): void;
  size(): number;
}

export function createPreflightCache(maxEntries = 2048, ttlMs = PREFLIGHT_CACHE_DEFAULT_TTL_MS): PreflightCache {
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

/** Per-caller rolling-window rate limiter; keyed strictly by caller principal, never by target. */
export interface PreflightRateLimiter {
  take(callerKey: string, nowMs: number): boolean;
}

export function createPreflightRateLimiter(opts: { maxPerWindow: number; windowMs: number; maxBuckets?: number }): PreflightRateLimiter {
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

export interface RegistryPreflightOptions extends RegistryAnswerOptions {
  cache?: PreflightCache;
  limiter?: PreflightRateLimiter;
  rateLimiter?: PreflightRateLimiter;
  policyRev?: () => number;
  registrationRev?: () => number;
  maxArgsBytes?: number;
  now?: () => number;
}

export interface PreflightEndpointsRevisionGuardInput {
  observedAt: number;
  generation: PreflightGeneration;
  target: PreflightTarget;
  clusterDocument: Pick<ClusterDocument, "revision" | "commands">;
  sendPreflight: () => PreflightAnswer;
}

/** Refuse sending `endpoints.preflight` to a revision-1 registry and answer `unknown` without sending. */
export function preflightEndpointsRevisionGuard(input: PreflightEndpointsRevisionGuardInput): PreflightAnswer {
  if (input.clusterDocument.revision < REGISTRY_PREFLIGHT_MIN_REVISION) {
    return {
      v: 1,
      advisory: true,
      observedAt: input.observedAt,
      generation: input.generation,
      action: "endpoint.invoke",
      target: input.target,
      verdict: "unknown",
      permission: "unknown",
      availability: "unknown",
      compatibility: "unknown",
      scope: "none",
      reason: "registry predates endpoints preflight mode",
      nextStep: "upgrade registry to revision 2 or newer for endpoints preflight mode",
    };
  }
  return input.sendPreflight();
}

function exceedsMaxDepth(value: unknown, maxDepth: number, depth = 0): boolean {
  if (depth > maxDepth) return true;
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (const item of value) if (exceedsMaxDepth(item, maxDepth, depth + 1)) return true;
    return false;
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    if (exceedsMaxDepth(child, maxDepth, depth + 1)) return true;
  }
  return false;
}

function assertBoundedPreflightArgs(args: Record<string, unknown> | undefined, maxBytes: number): void {
  if (args === undefined) return;
  if (exceedsMaxDepth(args, SCHEMA_PROFILE.maxDepth))
    throw new EpEnvelopeError("bad-request", UNIFORM_OVER_BOUND_ARGS, undefined, "not-executed");
  let encoded: string;
  try {
    encoded = JSON.stringify(args);
  } catch {
    throw new EpEnvelopeError("bad-request", UNIFORM_OVER_BOUND_ARGS, undefined, "not-executed");
  }
  if (Buffer.byteLength(encoded, "utf8") > maxBytes)
    throw new EpEnvelopeError("bad-request", UNIFORM_OVER_BOUND_ARGS, undefined, "not-executed");
}

function buildTarget(input: RegistryPreflightInput, callerOwner: string): EpTarget | undefined {
  if (input.mode === undefined) return undefined;
  if (input.mode === "self") return { mode: "self" };
  if (input.mode === "handle" || input.mode === "exact") {
    return {
      mode: input.mode,
      tOwner: input.targetOwner ?? callerOwner,
      tActor: input.targetActor ?? "target",
      tUid: input.targetUid ?? mintLifecycleUid(),
    };
  }
  return { mode: input.mode as Exclude<EpAuthzMode, "self" | "handle" | "exact">, tOwner: input.targetOwner ?? callerOwner };
}

function ceilingPermitsTarget(
  space: string,
  publish: IssuedSubjectPermission,
  caller: EpCaller,
  input: RegistryPreflightInput,
): boolean {
  const nonce = randomBytes(16).toString("base64url");
  const target = buildTarget(input, caller.owner);
  const routes = input.instanceId !== undefined
    ? [{ mode: "inst" as const, instanceId: input.instanceId }, { mode: "one" as const }]
    : [{ mode: "one" as const }];
  const callers: EpCaller[] = isIssuedCaller(caller)
    ? [caller, { owner: caller.owner, actor: caller.actor, uid: caller.uid }]
    : [caller];
  for (const c of callers) {
    for (const route of routes) {
      try {
        const subject = epRequestSubject(space, {
          route,
          endpoint: input.endpoint,
          command: input.command,
          ...(target !== undefined ? { target } : {}),
          caller: c,
          nonce,
        });
        if (issuedPermitsSubject(publish, subject)) return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

const schemaCache = new Map<string, ContractValidator>();

async function validateInputArgs(reads: RegistryReads, inputDigest: string, args: unknown): Promise<"compatible" | "incompatible" | "unknown" | "contract-invalid"> {
  let validator = schemaCache.get(inputDigest);
  if (!validator) {
    const manifestRaw = await reads.artifact(inputDigest.replace(/^sha256:/, ""));
    if (manifestRaw === undefined) return "unknown";
    if (contractDigest(manifestRaw) !== inputDigest) return "unknown";
    try {
      const manifest = parseClosureManifest(manifestRaw, "input closure manifest");
      const root = await reads.artifact(manifest.root.replace(/^sha256:/, ""));
      if (root === undefined || contractDigest(root) !== manifest.root) return "unknown";
      const members: Record<string, unknown> = {};
      for (const ref of manifest.members) {
        const doc = await reads.artifact(ref.replace(/^sha256:/, ""));
        if (doc === undefined || contractDigest(doc) !== ref) return "unknown";
        members[ref] = doc;
      }
      validator = compileContractSchema({ root, members });
    } catch (e) {
      if (e instanceof ContractInvalidError) return "contract-invalid";
      throw e;
    }
    if (schemaCache.size >= 256) schemaCache.delete(schemaCache.keys().next().value as string);
    schemaCache.set(inputDigest, validator);
  }
  return validator(args) ? "compatible" : "incompatible";
}

async function readCommandDeclaration(reads: RegistryReads, endpoint: string, instanceId: string, commandName: string): Promise<ClusterCommand | undefined> {
  const digests = await reads.clusterDigests(endpoint, instanceId);
  if (digests === undefined) return undefined;
  for (const digest of digests) {
    const manifest = await reads.artifact(digest.replace(/^sha256:/, ""));
    if (manifest === undefined) return undefined;
    try {
      const root = verifyClusterManifest(digest, manifest).root;
      const document = await reads.artifact(root.replace(/^sha256:/, ""));
      if (document === undefined) return undefined;
      const found = verifyClusterRoot(root, document).commands.find((c) => c.name === commandName);
      if (found) return found;
    } catch (e) {
      if (e instanceof ContractInvalidError) return undefined;
      throw e;
    }
  }
  return undefined;
}

const PREFLIGHT_INPUT_KEYS = new Set(["space", "endpoint", "instanceId", "command", "mode", "targetOwner", "targetActor", "targetUid", "args"]);

/** Validate a served `endpoints.preflight` request body into a closed {@link RegistryPreflightInput}. */
export function parseRegistryPreflightInput(raw: unknown, maxArgsBytes = PREFLIGHT_MAX_ARGS_BYTES): RegistryPreflightInput {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    throw new EpEnvelopeError("bad-request", "preflight input must be an object", undefined, "not-executed");
  const o = raw as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!PREFLIGHT_INPUT_KEYS.has(key))
      throw new EpEnvelopeError("bad-request", "preflight input carries an unknown field", undefined, "not-executed");
  }
  const reqStr = (field: string, max: number): string => {
    const v = o[field];
    if (typeof v !== "string" || v.length === 0 || v.length > max)
      throw new EpEnvelopeError("bad-request", `preflight.${field} must be a non-empty string up to ${max} characters`, undefined, "not-executed");
    return v;
  };
  const optStr = (field: string, max: number): string | undefined => {
    const v = o[field];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v.length === 0 || v.length > max)
      throw new EpEnvelopeError("bad-request", `preflight.${field} must be a non-empty string up to ${max} characters`, undefined, "not-executed");
    return v;
  };
  let mode: EpAuthzMode | undefined;
  if (o.mode !== undefined) {
    const matched = typeof o.mode === "string" ? EP_AUTHZ_MODES.find((m) => m === o.mode) : undefined;
    if (matched === undefined)
      throw new EpEnvelopeError("bad-request", "preflight.mode is not a valid authorization mode", undefined, "not-executed");
    mode = matched;
  }
  let args: Record<string, unknown> | undefined;
  if (o.args !== undefined) {
    if (o.args === null || typeof o.args !== "object" || Array.isArray(o.args))
      throw new EpEnvelopeError("bad-request", "preflight.args must be an object when present", undefined, "not-executed");
    args = o.args as Record<string, unknown>;
    assertBoundedPreflightArgs(args, maxArgsBytes);
  }
  const space = optStr("space", 64);
  const instanceId = optStr("instanceId", 64);
  const targetOwner = optStr("targetOwner", 64);
  const targetActor = optStr("targetActor", 64);
  const targetUid = optStr("targetUid", 64);
  return {
    endpoint: reqStr("endpoint", 128),
    command: reqStr("command", 64),
    ...(space !== undefined ? { space } : {}),
    ...(instanceId !== undefined ? { instanceId } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(targetOwner !== undefined ? { targetOwner } : {}),
    ...(targetActor !== undefined ? { targetActor } : {}),
    ...(targetUid !== undefined ? { targetUid } : {}),
    ...(args !== undefined ? { args } : {}),
  };
}

/** Answer one exact `"can I call command C on endpoint instance E with args"` query without calling E. */
export async function preflightEndpoint(
  opts: RegistryPreflightOptions,
  ctx: Pick<EpServeContext, "subject">,
  input: RegistryPreflightInput,
): Promise<PreflightAnswer> {
  const maxArgsBytes = opts.maxArgsBytes ?? PREFLIGHT_MAX_ARGS_BYTES;
  assertBoundedPreflightArgs(input.args, maxArgsBytes);
  const observedAt = opts.now ? opts.now() : Date.now();
  const caller = ctx.subject.caller;
  const callerGen = isIssuedCaller(caller) ? caller.generation : "unbound";
  const source = opts.mode === "authed" ? "recorded-ceiling" : "no-permission-system";
  const policyRev = opts.policyRev?.();
  const registrationRev = opts.registrationRev?.();
  const generation: PreflightGeneration = {
    caller: callerGen,
    source,
    ...(policyRev !== undefined ? { policyRev } : {}),
    ...(registrationRev !== undefined ? { registrationRev } : {}),
  };
  const target = {
    endpoint: input.endpoint,
    ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
    command: input.command,
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
  };
  const callerKey = `${caller.owner}.${caller.actor}.${caller.uid}`;
  const limiter = opts.rateLimiter ?? opts.limiter;
  if (limiter && !limiter.take(callerKey, observedAt))
    return preflightThrottledAnswer({ observedAt, generation, action: "endpoint.invoke", target });
  if (input.space !== undefined && input.space !== opts.space)
    return preflightNotVisibleAnswer({ observedAt, generation, action: "endpoint.invoke", target });

  let evidence: IssuedEvidence | undefined;
  let ceilingDigest = "open";
  if (opts.mode === "authed") {
    if (!isIssuedCaller(caller))
      return preflightNotVisibleAnswer({ observedAt, generation, action: "endpoint.invoke", target });
    try {
      evidence = await opts.reads.observe({ space: opts.space, owner: caller.owner, actor: caller.actor, uid: caller.uid, generation: caller.generation });
    } catch {
      return {
        v: 1, advisory: true, observedAt, generation, action: "endpoint.invoke", target,
        verdict: "unknown", permission: "unknown", availability: "stale", compatibility: "unknown",
        scope: "none", reason: "live caller generation could not be confirmed",
        nextStep: "retry cotal_preflight once authority state is reachable",
      };
    }
    if (!ceilingPermitsTarget(opts.space, evidence.permissions.publish, caller, input))
      return preflightNotVisibleAnswer({ observedAt, generation, action: "endpoint.invoke", target });
    ceilingDigest = rawDigest(canonicalJson(evidence.permissions.publish));
  }

  const cacheKey = opts.cache
    ? canonicalJson([callerKey, callerGen, ceilingDigest, policyRev ?? null, registrationRev ?? null, opts.space, input.endpoint, input.instanceId ?? "", input.command, input.mode ?? "", input.targetOwner ?? "", input.targetActor ?? "", input.targetUid ?? "", input.args ?? null])
    : undefined;
  if (cacheKey !== undefined) {
    const cached = opts.cache!.get(cacheKey, observedAt);
    if (cached !== undefined) return { ...cached, observedAt };
  }

  const instanceId = input.instanceId;
  if (instanceId === undefined)
    return preflightNotVisibleAnswer({ observedAt, generation, action: "endpoint.invoke", target });
  const cmd = await readCommandDeclaration(opts.reads, input.endpoint, instanceId, input.command);
  if (cmd === undefined)
    return preflightNotVisibleAnswer({ observedAt, generation, action: "endpoint.invoke", target });
  if (cmd.admissionCeiling !== undefined)
    assertBoundedPreflightArgs(input.args, Math.min(maxArgsBytes, cmd.admissionCeiling.maxBytes));
  const svcState = await opts.reads.state(input.endpoint, instanceId);
  const availability: PreflightAvailabilityState = svcState === "ready" ? "accepting" : svcState === null ? "unknown" : "not-accepting";
  let compatibility: PreflightCompatibilityState = "compatible";
  let invalidContract = false;
  if (cmd.targeted !== (input.mode !== undefined) || (cmd.targeted && !(cmd.modes ?? []).includes(input.mode!))) {
    compatibility = "incompatible";
  } else if (input.args !== undefined) {
    const checked = await validateInputArgs(opts.reads, cmd.inputDigest, input.args);
    if (checked === "contract-invalid") {
      invalidContract = true;
      compatibility = "unknown";
    } else {
      compatibility = checked;
    }
  }
  const permission = "unknown" as const;
  const verdict = derivePreflightVerdict({ permission, availability, compatibility });
  const reason = invalidContract
    ? "command input contract invalid"
    : compatibility === "incompatible"
      ? "arguments or mode failed command contract"
      : availability === "not-accepting"
        ? "endpoint instance is not serving"
        : "ceiling permits; server-side check past ceiling";
  const nextStep = invalidContract
    ? `re-register ${input.endpoint}:${input.command} with a profile-valid schema`
    : compatibility === "incompatible"
      ? `fix arguments for ${input.endpoint}:${input.command}`
      : `invoke ${input.endpoint}/${instanceId}:${input.command} within own scope`;
  const scopeParts = [`instance=${instanceId}`, ...(input.mode ? [`mode=${input.mode}`] : [])];
  const answer: PreflightAnswer = {
    v: 1, advisory: true, observedAt, generation, action: "endpoint.invoke", target,
    verdict, permission, availability, compatibility,
    scope: scopeParts.join(", "), reason, nextStep,
  };
  if (cacheKey !== undefined) opts.cache!.set(cacheKey, answer, observedAt);
  return answer;
}
