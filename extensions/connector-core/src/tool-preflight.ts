import { z } from "zod";
import {
  capabilityWithin,
  EP_UNANSWERED,
  EP_UNDECLARED_ARG,
  EpEnvelopeError,
  isPermissionDenied,
  PREFLIGHT_DEFAULT_LIMIT,
  PREFLIGHT_MAX_LIMIT,
  preflightNotVisibleAnswer,
  type PreflightAnswer,
  type PreflightGeneration,
  type RegistryPreflightInput,
} from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";
import { logicPortOf, managerCallsOf } from "./agent-port-held.js";
import type { AgentConfig } from "./config.js";
import {
  formatConnectorPreflightAnswer,
  isPreflightAnswer,
  renderConnectorPreflightOverview,
  safePreflightError,
} from "./preflight.js";
import { err, ok, type CotalToolSpecDecl, type ToolResult } from "./tool-specs-shared.js";

const PREFLIGHT_CALL_DEADLINE_MS = 3_000;

interface PreflightToolInput {
  action?: "manager.spawn" | "endpoint.invoke";
  endpoint?: string;
  instance?: string;
  command?: string;
  mode?: "self" | "owner" | "any" | "child" | "ledger" | "handle" | "exact";
  args?: Record<string, unknown>;
  detail?: "short" | "full";
  after?: string;
  limit?: number;
}

function isDescribeUnanswered(e: unknown): boolean {
  return e instanceof EpEnvelopeError
    && e.details?.some((d) => d.kind === EP_UNANSWERED && d.command === "describe") === true;
}

function unknownAnswer(
  generation: PreflightGeneration,
  action: "manager.spawn" | "endpoint.invoke",
  target: { endpoint: string; instanceId?: string; command: string; mode?: string },
  opts: { availability?: "stale" | "unknown"; compatibility?: "incompatible" | "unknown"; reason: string; nextStep: string },
): PreflightAnswer {
  const verdict = opts.compatibility === "incompatible" ? "no" : "unknown";
  return {
    v: 1,
    advisory: true,
    observedAt: Date.now(),
    generation,
    action,
    target,
    verdict,
    permission: "unknown",
    availability: opts.availability ?? "unknown",
    compatibility: opts.compatibility ?? "unknown",
    scope: target.instanceId ? `instance=${target.instanceId}` : "none",
    reason: opts.reason,
    nextStep: opts.nextStep,
  };
}

function isUndeclaredCheckOnly(details: ReadonlyArray<{ kind: string; [key: string]: unknown }> | undefined): boolean {
  return details?.some((d) => d.kind === EP_UNDECLARED_ARG && d.property === "checkOnly") === true;
}

function handleManagerPreflightFailure(
  code: string | undefined,
  unansweredDescribe: boolean,
  details: ReadonlyArray<{ kind: string; [key: string]: unknown }> | undefined,
  generation: PreflightGeneration,
  target: { endpoint: string; instanceId?: string; command: string },
): ToolResult {
  if (code === "permission-denied" || code === "not-found" || unansweredDescribe) {
    return ok(formatConnectorPreflightAnswer(preflightNotVisibleAnswer({
      observedAt: Date.now(),
      generation,
      action: "manager.spawn",
      target,
    })));
  }
  if ((code === "bad-request" || code === "contract-mismatch") && isUndeclaredCheckOnly(details)) {
    return ok(formatConnectorPreflightAnswer(unknownAnswer(generation, "manager.spawn", target, {
      reason: "manager predates check-only spawn preflight",
      nextStep: "upgrade manager to revision 66 or newer for check-only spawn preflight",
    })));
  }
  if (code === "bad-request" || code === "contract-mismatch") {
    return ok(formatConnectorPreflightAnswer(unknownAnswer(generation, "manager.spawn", target, {
      compatibility: "incompatible",
      reason: "invalid spawn preflight arguments",
      nextStep: "check spawn arguments and retry cotal_preflight",
    })));
  }
  return ok(formatConnectorPreflightAnswer(unknownAnswer(generation, "manager.spawn", target, {
    availability: "stale",
    reason: "manager did not answer preflight check",
    nextStep: "retry cotal_preflight or select another accepting Manager",
  })));
}

async function runManagerSpawnPreflight(
  agent: MeshAgent,
  cfg: AgentConfig,
  input: PreflightToolInput,
  generation: PreflightGeneration,
): Promise<ToolResult> {
  const command = input.command ?? "spawn";
  const targetInstance = input.instance ?? cfg.managerInstanceId;
  const target = {
    endpoint: input.endpoint ?? "manager",
    ...(targetInstance !== undefined ? { instanceId: targetInstance } : {}),
    command,
  };
  if (target.endpoint !== "manager" || command !== "spawn") {
    return ok(formatConnectorPreflightAnswer(preflightNotVisibleAnswer({
      observedAt: Date.now(), generation, action: "manager.spawn", target,
    })));
  }
  if (!capabilityWithin(cfg.capabilities ?? [], "spawn")) {
    if (targetInstance !== undefined && targetInstance === cfg.managerInstanceId) {
      return ok(formatConnectorPreflightAnswer({
        v: 1,
        advisory: true,
        observedAt: Date.now(),
        generation,
        action: "manager.spawn",
        target: { endpoint: "manager", instanceId: cfg.managerInstanceId, command: "spawn" },
        verdict: "no",
        permission: "denied",
        availability: "unknown",
        compatibility: "unknown",
        scope: `instance=${cfg.managerInstanceId}`,
        reason: "missing spawn capability",
        nextStep: "request spawn capability",
      }));
    }
    return ok(formatConnectorPreflightAnswer(preflightNotVisibleAnswer({
      observedAt: Date.now(), generation, action: "manager.spawn", target,
    })));
  }
  const baseArgs = input.args !== undefined ? { ...input.args } : {};
  const spawnArgs: Record<string, unknown> = {
    ...baseArgs,
    name: typeof baseArgs.name === "string" && baseArgs.name.length > 0 ? baseArgs.name : " ",
    checkOnly: true,
  };
  try {
    if (cfg.userAuth) {
      const calls = managerCallsOf(agent);
      if (!calls) return ok(formatConnectorPreflightAnswer(unknownAnswer(generation, "manager.spawn", target, {
        reason: "manager call surface unavailable",
        nextStep: "retry cotal_preflight once connected",
      })));
      const reply = await calls.managerInvoke("spawn", spawnArgs, {
        ...(targetInstance !== undefined ? { instanceId: targetInstance } : {}),
        deadlineMs: PREFLIGHT_CALL_DEADLINE_MS,
      });
      if (reply.ok && isPreflightAnswer(reply.data)) return ok(formatConnectorPreflightAnswer(reply.data));
      const unanswered = reply.details?.some((d) => d.kind === EP_UNANSWERED && d.command === "describe") === true;
      return handleManagerPreflightFailure(reply.code, unanswered, reply.details, generation, target);
    }
    const reply = await logicPortOf(agent).call.invokeService("manager", "spawn", spawnArgs, {
      ...(targetInstance !== undefined ? { classInstanceId: targetInstance } : {}),
      deadlineMs: PREFLIGHT_CALL_DEADLINE_MS,
    });
    if (reply.reply.ok && isPreflightAnswer(reply.reply.data)) return ok(formatConnectorPreflightAnswer(reply.reply.data));
    const replyErr = reply.reply.ok ? undefined : reply.reply.error;
    return handleManagerPreflightFailure(replyErr?.code, false, replyErr?.details, generation, target);
  } catch (e) {
    if (isPermissionDenied(e)) return handleManagerPreflightFailure("permission-denied", false, undefined, generation, target);
    const code = e instanceof EpEnvelopeError ? e.code : undefined;
    const details = e instanceof EpEnvelopeError ? e.details : undefined;
    return handleManagerPreflightFailure(code, isDescribeUnanswered(e), details, generation, target);
  }
}

function handleRegistryPreflightFailure(
  code: string | undefined,
  generation: PreflightGeneration,
  target: { endpoint: string; instanceId?: string; command: string; mode?: string },
): ToolResult {
  if (code === "permission-denied" || code === "not-found") {
    return ok(formatConnectorPreflightAnswer(preflightNotVisibleAnswer({
      observedAt: Date.now(), generation, action: "endpoint.invoke", target,
    })));
  }
  if (code === "contract-mismatch") {
    return ok(formatConnectorPreflightAnswer(unknownAnswer(generation, "endpoint.invoke", target, {
      reason: "registry predates endpoints preflight mode",
      nextStep: "upgrade registry to revision 2 or newer for endpoints preflight mode",
    })));
  }
  if (code === "bad-request") {
    return ok(formatConnectorPreflightAnswer(unknownAnswer(generation, "endpoint.invoke", target, {
      compatibility: "incompatible",
      reason: "invalid endpoint preflight arguments",
      nextStep: "check endpoint, command, mode and args and retry cotal_preflight",
    })));
  }
  if (code === "resource-exhausted") {
    return ok(formatConnectorPreflightAnswer(unknownAnswer(generation, "endpoint.invoke", target, {
      reason: "preflight rate limit exceeded",
      nextStep: "wait briefly and retry cotal_preflight",
    })));
  }
  return ok(formatConnectorPreflightAnswer(unknownAnswer(generation, "endpoint.invoke", target, {
    availability: "stale",
    reason: "registry unavailable for preflight check",
    nextStep: "retry cotal_preflight",
  })));
}

async function runEndpointInvokePreflight(
  agent: MeshAgent,
  input: PreflightToolInput,
  generation: PreflightGeneration,
): Promise<ToolResult> {
  const target = {
    endpoint: input.endpoint ?? "unknown",
    ...(input.instance !== undefined ? { instanceId: input.instance } : {}),
    command: input.command ?? "unknown",
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
  };
  if (!input.endpoint || !input.command) {
    return ok(formatConnectorPreflightAnswer(preflightNotVisibleAnswer({
      observedAt: Date.now(), generation, action: "endpoint.invoke", target,
    })));
  }
  const preflight: RegistryPreflightInput = {
    endpoint: input.endpoint,
    ...(input.instance !== undefined ? { instanceId: input.instance } : {}),
    command: input.command,
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.args !== undefined ? { args: input.args } : {}),
  };
  try {
    const r = await logicPortOf(agent).call.listEndpoints({ preflight });
    if (r.unbound) {
      return ok(formatConnectorPreflightAnswer(preflightNotVisibleAnswer({
        observedAt: Date.now(), generation, action: "endpoint.invoke", target,
      })));
    }
    if (r.reply.reply.ok && isPreflightAnswer(r.reply.reply.data)) {
      return ok(formatConnectorPreflightAnswer(r.reply.reply.data));
    }
    const errCode = r.reply.reply.ok ? undefined : r.reply.reply.error?.code;
    return handleRegistryPreflightFailure(errCode, generation, target);
  } catch (e) {
    if (isPermissionDenied(e)) return handleRegistryPreflightFailure("permission-denied", generation, target);
    const code = e instanceof EpEnvelopeError ? e.code : undefined;
    return handleRegistryPreflightFailure(code, generation, target);
  }
}

export const preflightToolSpec: CotalToolSpecDecl = {
  name: "cotal_preflight",
  title: "Cotal: read-only permission and availability preflight",
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  description:
    "Inspect what this session can and cannot do before trying, without launching a worker or invoking a target endpoint. With no action, returns a short grouped overview of visible Managers and callable endpoints; pass action, endpoint, instance and command for an exact yes/no/unknown check with separate permission, availability and compatibility verdicts, or detail=\"full\" with after and limit for paginated drill-down.",
  schema: {
    action: z.enum(["manager.spawn", "endpoint.invoke"]).optional().describe("Exact action to check; omit for the grouped overview."),
    endpoint: z.string().min(1).max(128).optional().describe("Target endpoint name for exact checks."),
    instance: z.string().min(1).max(64).optional().describe("Target Manager or endpoint instance id."),
    command: z.string().min(1).max(64).optional().describe("Target command name for exact checks."),
    mode: z.enum(["self", "owner", "any", "child", "ledger", "handle", "exact"]).optional().describe("Optional authorization mode for targeted endpoint checks."),
    args: z.record(z.string(), z.unknown()).optional().describe("Optional candidate arguments for spawn or endpoint preflight."),
    detail: z.enum(["short", "full"]).optional().describe("`short` (default): grouped summary. `full`: paginated detail."),
    after: z.string().min(1).max(128).optional().describe("Pagination cursor from the previous page."),
    limit: z.number().int().min(1).max(PREFLIGHT_MAX_LIMIT).optional().describe(`Items per page (max ${PREFLIGHT_MAX_LIMIT}).`),
  },
  async run(agent, cfg, input: PreflightToolInput) {
    try {
      const generation: PreflightGeneration = { caller: cfg.lifecycleUid ?? "unbound", source: "recorded-ceiling" };
      if (input.action === "manager.spawn") return await runManagerSpawnPreflight(agent, cfg, input, generation);
      if (input.action === "endpoint.invoke") return await runEndpointInvokePreflight(agent, input, generation);
      const limit = Math.min(Math.max(1, input.limit ?? PREFLIGHT_DEFAULT_LIMIT), PREFLIGHT_MAX_LIMIT);
      const r = await logicPortOf(agent).call.listEndpoints({
        ...(input.after !== undefined ? { after: input.after } : {}),
        limit,
      });
      const page = r.unbound ? undefined : r.page;
      const rendered = renderConnectorPreflightOverview(cfg, page, { detail: input.detail, limit });
      return ok(rendered.text);
    } catch (e) {
      return err(safePreflightError(e));
    }
  },
};
