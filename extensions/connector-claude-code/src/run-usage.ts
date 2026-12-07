import type { RunStepUsage, RunUsageLedger } from "@cotal-ai/connector-core";

const count = (n: unknown): number | undefined => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined);

/**
 * One Claude model response in the units of `cotal.usage`, from the `usage` Claude Code records for it.
 * Anthropic's `input_tokens` leaves out the cache, so the cache reads and writes are added to it and
 * the cache counts are parts of the input. `thinking_tokens` is a part of `output_tokens`. Cost is not
 * here: the transcript has none, and the session figure Claude Code reports cannot be cut into runs.
 *
 * A response is not a report when its counts cannot be its own: no prompt at all, or no output for a
 * response that wrote something. Claude Code records zeros for a response cut off before its counts
 * arrived, and a total missing that response would be a wrong number, so the field is left out and
 * the run publishes no count for it.
 */
export function claudeStep(usage: unknown, model: unknown, wrote: boolean): RunStepUsage | undefined {
  const u = usage as { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown; output_tokens_details?: { thinking_tokens?: unknown } } | null | undefined;
  if (typeof u !== "object" || u === null) return undefined;
  const fresh = count(u.input_tokens), read = count(u.cache_read_input_tokens) ?? 0, write = count(u.cache_creation_input_tokens) ?? 0;
  const out = count(u.output_tokens), thinking = count(u.output_tokens_details?.thinking_tokens);
  const input = fresh === undefined ? undefined : fresh + read + write;
  const step: RunStepUsage = {};
  if (input !== undefined && input > 0) Object.assign(step, { input, cacheRead: read, cacheWrite: write });
  if (out !== undefined && (out > 0 || !wrote)) {
    step.output = out;
    if (thinking !== undefined && thinking <= out) step.reasoning = thinking;
  }
  if (typeof model === "string" && model !== "" && model !== "<synthetic>") step.model = model;
  return step;
}

/**
 * One assistant entry of a run into the run's ledger. The transcript writes a model response as one
 * entry per content block, each with the response's `id`, model and usage, so the id keys it. Claude
 * Code's own synthetic and API-error entries are not model calls. A run that handed work to a
 * subagent spent more than its own transcript shows, because the subagent's responses are in a file
 * of their own, so such a run reports no counts at all.
 *
 * A transcript entry is the only sign of a response, and one that is still being written has none
 * yet, so the run's last recorded response is what shows whether another is missing: the run reports
 * only while that response ended the turn, whatever way the run closed.
 */
export function noteResponse(ledger: RunUsageLedger, runId: string, entry: ResponseEntry): void {
  const message = entry.message;
  if (entry.isSidechain === true) return ledger.begin(runId, `${runId}:delegated`);
  if (entry.isApiErrorMessage === true || message?.model === "<synthetic>") return;
  const blocks = (Array.isArray(message?.content) ? message.content : []) as { type?: string; name?: string }[];
  if (blocks.some((b) => b.type === "tool_use" && (b.name === "Task" || b.name === "Agent"))) ledger.begin(runId, `${runId}:delegated`);
  const wrote = blocks.some((b) => b.type === "text" || b.type === "thinking" || b.type === "redacted_thinking" || b.type === "tool_use" || b.type === "server_tool_use");
  ledger.attach(runId, message?.id ?? entry.uuid ?? "", { final: true, usage: claudeStep(message?.usage, message?.model, wrote) });
  ledger.attach(runId, `${runId}:tail`, { final: !CONTINUES.has(message?.stop_reason ?? null), guard: true });
}

/**
 * The run goes on after a response that ended the turn: an owner's steer, the feedback of a blocked
 * `Stop` hook, or text of the next response already streaming. The next response's transcript entry
 * is not read yet, so the run is not complete until {@link noteResponse} reads it, and a run that
 * closes first reports no block instead of the earlier response's counts alone.
 */
export function reopenTail(ledger: RunUsageLedger, runId: string): void {
  ledger.attach(runId, `${runId}:tail`, { final: false, guard: true });
}

/** Stop reasons after which the model has more to say: a run that ends on one has lost its final
 *  response, and a response with none is still being written. */
const CONTINUES: ReadonlySet<string | null> = new Set([null, "tool_use", "pause_turn"]);

interface ResponseEntry {
  uuid?: string;
  isSidechain?: boolean;
  isApiErrorMessage?: boolean;
  message?: { id?: string; model?: string; usage?: unknown; content?: unknown; stop_reason?: string | null };
}
