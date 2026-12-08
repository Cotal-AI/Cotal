/**
 * What a Jcode seat answers to `usage` on its `agent` endpoint (SPEC 13.22): the context Jcode's last
 * provider call used, against the size of the model's context. Jcode reports no cost.
 *
 * The size is the budget Jcode sends with each call (`effective_budget`, Jcode 1.x), else the context
 * window Jcode's `info` runtime command reports for the session's model. Jcode 0.99.0 sends no budget
 * with a call (measured: none in 10 `token_usage` frames over 4 turns) and its `info` answers the
 * window its own context meter uses (`provider.context_window()`).
 */
import { HarnessError, type ApiEvent, type JcodeClient } from "@1jehuang/jcode-sdk";
import type { AgentUsage } from "@cotal-ai/connector-core";

/** The fields of Jcode's `token_usage` event this reads, for its session's last provider call.
 *  `cache_creation_input` and `effective_budget` come from Jcode 1.x and the SDK types neither. */
export interface JcodeTokenUsage {
  readonly input: number;
  readonly cache_read_input?: number;
  readonly cache_creation_input?: number;
  readonly effective_budget?: number;
}

/** The context window Jcode's `info` reported, and the model it reported it for. */
export interface JcodeContextWindow {
  readonly model: string;
  readonly size: number;
}

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** The usage fields of a `token_usage` event, or undefined when it carries none Jcode documents. */
export function readTokenUsage(event: Record<string, unknown>): JcodeTokenUsage | undefined {
  const input = count(event.input);
  if (input === undefined) return undefined;
  const cacheRead = count(event.cache_read_input), cacheCreation = count(event.cache_creation_input), budget = count(event.effective_budget);
  return {
    input,
    ...(cacheRead !== undefined ? { cache_read_input: cacheRead } : {}),
    ...(cacheCreation !== undefined ? { cache_creation_input: cacheCreation } : {}),
    ...(budget ? { effective_budget: budget } : {}),
  };
}

/**
 * The context window Jcode's `info` runtime command reports for `sessionId`, or undefined when this
 * bridge runs no runtime commands or the answer names no window. Jcode answers `info` only while no
 * turn holds the session, and refuses it as busy otherwise: that refusal is undefined too, and the
 * caller reads again when the session is next idle. Any other failure throws.
 */
export async function readContextWindow(client: Pick<JcodeClient, "supports" | "request">, sessionId: string): Promise<JcodeContextWindow | undefined> {
  if (!client.supports("runtime_commands")) return undefined;
  // The SDK 1.1.0 request union predates `runtime_command`, which the bridge serves (jcode-harness-api
  // `Request::RuntimeCommand`, advertised as the `runtime_commands` capability).
  const reply = (await client.request({ req: "runtime_command", session_id: sessionId, command: "info" } as unknown as Parameters<JcodeClient["request"]>[0])) as unknown as Record<string, unknown>;
  if (reply.ev === "error") {
    if (/busy/i.test(String(reply.message ?? ""))) return undefined;
    throw new HarnessError(String(reply.code ?? "internal"), String(reply.message ?? "Jcode refused `info`"));
  }
  const data = reply.ev === "runtime_command_result" && typeof reply.data === "object" && reply.data !== null ? (reply.data as Record<string, unknown>) : undefined;
  const size = count(data?.context_window);
  const model = typeof data?.model === "string" ? data.model : undefined;
  return size && model ? { model, size } : undefined;
}

/** What {@link followContextWindow} reads and keeps: the seat's session, the model it runs, its last
 *  call's usage and the window last read. */
export interface ContextWindowState {
  sessionId?: string;
  model?: string;
  tokenUsage?: JcodeTokenUsage;
  contextWindow?: JcodeContextWindow;
}

/**
 * Keep `state.model` and `state.contextWindow` current from `client`'s events for the seat's
 * session. A Jcode that sends no budget with a call, as 0.99.0 does, reports the model's context
 * window through `info`, which it answers only while no turn holds the session. So the window is read
 * when the session runs a model it has none for, and again at each turn's end until it has one. A
 * read that fails for another reason than a busy session goes to `failed`.
 */
export function followContextWindow(client: Pick<JcodeClient, "supports" | "request" | "on">, state: ContextWindowState, failed: (e: Error) => void): void {
  let reading = false;
  const read = (): void => {
    const sessionId = state.sessionId;
    if (reading || !sessionId || state.tokenUsage?.effective_budget || state.contextWindow?.model === state.model) return;
    reading = true;
    readContextWindow(client, sessionId)
      .then((window) => { if (window && sessionId === state.sessionId) state.contextWindow = window; })
      .catch(failed)
      .finally(() => { reading = false; });
  };
  const mine = (event: ApiEvent): boolean => "session_id" in event && event.session_id === state.sessionId;
  for (const kind of ["runtime_info", "model_info"] as const)
    client.on(kind, (event: ApiEvent) => {
      if (!mine(event) || !("model" in event) || typeof event.model !== "string" || event.model === state.model) return;
      state.model = event.model;
      read();
    });
  client.on("turn_done", (event: ApiEvent) => {
    if (mine(event)) read();
  });
}

/** The tokens in context after one call, read as Jcode reads them for its own context meter
 *  (jcode-compaction-core `effective_context_tokens_from_usage`). OpenAI counts cache reads and
 *  writes inside `input`; Anthropic reports them apart, so they are added back. */
function contextTokens(provider: string, usage: JcodeTokenUsage): number {
  const read = usage.cache_read_input ?? 0, creation = usage.cache_creation_input ?? 0;
  const name = provider.toLowerCase();
  if (name.includes("openai") || name.includes("codex")) return usage.input;
  const split = name.includes("anthropic") || name.includes("claude") || creation > 0 || read > usage.input;
  return split ? usage.input + read + creation : usage.input;
}

/** The context in use against its size: the budget Jcode sent with the call, else the window `info`
 *  reported for the model the session runs now. With neither, the context is left out. */
export function jcodeUsage(provider: string | undefined, usage: JcodeTokenUsage | undefined, window?: JcodeContextWindow, model?: string): AgentUsage {
  if (!usage) return {};
  const size = usage.effective_budget ?? (window && window.model === model ? window.size : undefined);
  if (!size) return {};
  return { context: { used: contextTokens(provider ?? "", usage), size } };
}
