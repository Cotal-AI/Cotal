import { assertLifecycleToken, EpEnvelopeError, parseOptionalRootExpiresAt, type AuthProvider } from "@cotal-ai/core";
import { probeLiveness } from "@cotal-ai/workspace";
import { validateRetainedManagedAgent } from "./continuity.js";
import { LOCAL_RETAINED_EXPIRY_PATH, LOCAL_RETAINED_STATUS_PATH } from "./retained-manager-validation.js";
import { readAuthResponseJson } from "./response-json.js";
import { loadAuthServiceInfo } from "./store.js";

export const validateLocalRetainedAgent: AuthProvider["validateRetainedAgent"] = async (opts) => {
  const authority = await validateRetainedManagedAgent(opts);
  if (opts.lifecycleUid !== undefined && authority.lifecycleUid !== opts.lifecycleUid)
    throw new EpEnvelopeError("expired", "the retained agent grant was replaced", undefined, "not-executed");
  if (opts.managerInstanceId === undefined) return authority;
  const instanceId = assertLifecycleToken(opts.managerInstanceId, "Manager instance id");
  const info = loadAuthServiceInfo(opts.dir);
  if (!info || probeLiveness(info.pid) !== "alive") return authority;
  const url = new URL(opts.includeRootExpiry ? LOCAL_RETAINED_EXPIRY_PATH : LOCAL_RETAINED_STATUS_PATH, info.url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password)
    throw new Error("local retained expiry requires the auth service's loopback listener");
  const res = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${info.cap}`, "content-type": "application/json" },
    body: JSON.stringify({ space: opts.space, owner: authority.owner, actor: authority.actor, actorToken: opts.actorToken, sentinelCreds: opts.sentinelCreds, instanceId }),
    signal: AbortSignal.timeout(5_000),
  });
  const result = await readAuthResponseJson(res, "local retained agent expiry") as { lifecycleUid?: unknown; rootExpiresAt?: unknown; error?: string; code?: unknown; outcome?: unknown };
  if (res.status === 404) return authority;
  if (!res.ok) checkRetainedExpiryRefusal(result);
  if (res.status === 403 && result.code === "permission-denied" && result.outcome === "not-executed")
    throw new EpEnvelopeError("permission-denied", result.error ?? "the Manager does not hold this retained agent", undefined, "not-executed");
  if (!res.ok) throw new Error(result.error ?? `local retained agent expiry returned HTTP ${res.status}`);
  if (result.lifecycleUid !== authority.lifecycleUid) throw new Error("retained agent lifecycle changed while reading root expiry");
  const rootExpiresAt = opts.includeRootExpiry ? parseOptionalRootExpiresAt(result.rootExpiresAt, "local retained agent expiry") : undefined;
  if (rootExpiresAt !== undefined && rootExpiresAt <= Date.now())
    throw new EpEnvelopeError("expired", "the retained agent grant expired", undefined, "not-executed");
  const current = await validateRetainedManagedAgent(opts);
  if (current.lifecycleUid !== authority.lifecycleUid)
    throw new EpEnvelopeError("expired", "the retained agent grant was replaced", undefined, "not-executed");
  return rootExpiresAt === undefined ? current : { ...current, rootExpiresAt };
};

export function checkRetainedExpiryRefusal(body: unknown): void {
  const refusal = body as { code?: unknown; outcome?: unknown; error?: unknown } | null | undefined;
  if (refusal?.code === "expired" && refusal.outcome === "not-executed" && typeof refusal.error === "string")
    throw new EpEnvelopeError("expired", refusal.error, undefined, "not-executed");
}
