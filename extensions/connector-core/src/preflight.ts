/**
 * Connector-side `cotal_preflight` overview formatting, answer guards and safe error mapping.
 * Presents one shared `yes | no | unknown` vocabulary across Manager actions and scoped endpoint
 * commands, keeps hidden targets opaque, never fabricates availability or cursors, and never
 * forwards raw transport errors to the model.
 */
import {
  capabilityWithin,
  EpEnvelopeError,
  isPermissionDenied,
  PREFLIGHT_DEFAULT_LIMIT,
  PREFLIGHT_MAX_LIMIT,
  renderPreflightShortAnswer,
  renderPreflightShortOverview,
  type PreflightAnswer,
  type RegistryEndpointsOutput,
} from "@cotal-ai/core";
import type { AgentConfig } from "./config.js";

/** Narrow a wire reply payload to a v1 advisory {@link PreflightAnswer}. */
export function isPreflightAnswer(value: unknown): value is PreflightAnswer {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return r.v === 1
    && r.advisory === true
    && typeof r.observedAt === "number"
    && typeof r.action === "string"
    && typeof r.verdict === "string"
    && typeof r.permission === "string"
    && typeof r.availability === "string"
    && typeof r.compatibility === "string"
    && typeof r.scope === "string"
    && typeof r.reason === "string"
    && typeof r.nextStep === "string"
    && r.target !== null
    && typeof r.target === "object"
    && r.generation !== null
    && typeof r.generation === "object";
}

/** Map an unexpected error from preflight transport/validation to a fixed safe message.
 *  Never returns raw `e.message` so NATS subjects, host paths or foreign owners cannot leak. */
export function safePreflightError(e: unknown): string {
  if (isPermissionDenied(e)) return "Preflight check failed: permission denied";
  if (e instanceof EpEnvelopeError) return `Preflight check failed: ${e.code}`;
  return "Preflight check failed: service unavailable";
}

/** Render a live `cotal_preflight` overview from the session's config and registry listing page.
 *  Manager availability is reported as `accepting` only when backed by a real `checkOnly` answer;
 *  without one, a visible Manager with `spawn` capability is reported as `unknown`. Pagination
 *  cursors come strictly from the registry's `page.next`. */
export function renderConnectorPreflightOverview(
  config: AgentConfig,
  page: RegistryEndpointsOutput | undefined,
  opts: { detail?: "short" | "full"; limit?: number; observedAt?: number; managerCheck?: PreflightAnswer } = {},
): { text: string; data: unknown } {
  const observedAt = opts.observedAt ?? Date.now();
  const limit = Math.min(Math.max(1, opts.limit ?? PREFLIGHT_DEFAULT_LIMIT), PREFLIGHT_MAX_LIMIT);
  const rows = page?.rows ?? [];
  const truncated = page?.next !== undefined;
  const shown = rows.slice(0, limit);
  const canSpawn = capabilityWithin(config.capabilities ?? [], "spawn");
  const accepting: string[] = [];
  const exceptions: Array<{ id: string; state: string; reason: string }> = [];
  if (config.managerInstanceId) {
    if (!canSpawn) {
      exceptions.push({ id: config.managerInstanceId, state: "denied", reason: "missing spawn capability" });
    } else if (opts.managerCheck !== undefined) {
      if (opts.managerCheck.availability === "accepting" && opts.managerCheck.permission !== "denied") {
        accepting.push(config.managerInstanceId);
      } else {
        const state = opts.managerCheck.permission === "denied"
          ? "denied"
          : opts.managerCheck.availability === "not-accepting"
            ? "not-accepting"
            : "unknown";
        exceptions.push({ id: config.managerInstanceId, state, reason: opts.managerCheck.reason });
      }
    } else {
      exceptions.push({
        id: config.managerInstanceId,
        state: "unknown",
        reason: "availability not checked; run exact manager.spawn check",
      });
    }
  }
  const limits = [
    "role delegation needs role:<r> capability",
    `channels read [${config.allowSubscribe.join(", ") || "none"}] post [${config.allowPublish.join(", ") || "none"}]`,
  ].join("; ");
  const items = shown.map((r) => ({
    endpoint: r.endpoint,
    instances: r.instances.map((i) => i.instanceId),
    summary: r.commands.map((c) => c.name).join(", ") || "(unprojected)",
  }));
  const overview = {
    observedAt,
    generation: { caller: config.lifecycleUid ?? "unbound", source: page?.source ?? ("recorded-ceiling" as const) },
    managers: { visible: config.managerInstanceId ? 1 : 0, complete: true, accepting, exceptions, limits },
    endpoints: { visible: rows.length, complete: !truncated, items },
    complete: !truncated,
    truncated,
    ...(page?.next !== undefined ? { next: page.next } : {}),
  };
  if (opts.detail === "full") {
    return { text: JSON.stringify(overview, null, 2), data: overview };
  }
  return { text: renderPreflightShortOverview(overview), data: overview };
}

/** Render a single exact `cotal_preflight` answer in the stock two-line format. */
export function formatConnectorPreflightAnswer(answer: PreflightAnswer): string {
  return renderPreflightShortAnswer(answer);
}
