import type { RunStepUsage } from "@cotal-ai/connector-core";

const count = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

/** The model as OpenCode names it everywhere else, `<provider>/<model>`. */
export const modelOf = (providerID: unknown, modelID: unknown): string | undefined =>
  typeof providerID === "string" && providerID !== "" && typeof modelID === "string" && modelID !== "" ? `${providerID}/${modelID}` : undefined;

/**
 * One OpenCode model step in the units of `cotal.usage`. OpenCode's `input` leaves out the cache and
 * its `output` leaves out reasoning (its own `total` is the sum of all five), so the cache is added to
 * the input and the reasoning to the output. A step that spent nothing is not a report: OpenCode
 * writes zeros when it creates the step, before the call has answered. A cost of zero is left out for
 * the same reason `usage` leaves it out: it is what OpenCode writes for a model it has no price for.
 */
export function openCodeStep(tokens: unknown, cost: unknown, model: string | undefined): RunStepUsage | undefined {
  const t = tokens as { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } } | null | undefined;
  if (typeof t !== "object" || t === null || typeof t.input !== "number") return undefined;
  const cacheRead = count(t.cache?.read), cacheWrite = count(t.cache?.write), reasoning = count(t.reasoning);
  const input = count(t.input) + cacheRead + cacheWrite, output = count(t.output) + reasoning;
  if (input + output === 0) return undefined;
  return {
    input, cacheRead, cacheWrite, output, reasoning,
    ...(count(cost) > 0 ? { costUsd: count(cost) } : {}),
    ...(model ? { model } : {}),
  };
}

/** The tools OpenCode runs a subagent session through. The subagent's own steps are in a session of
 *  its own, so a run that called one spent more than its record shows. */
export const DELEGATES: ReadonlySet<string> = new Set(["task", "subagent"]);
