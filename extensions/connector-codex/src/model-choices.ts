import { AGENT_CONTRACTS, AGENT_MODEL_CHOICE_VARIANTS_MAX, type ModelChoice } from "@cotal-ai/core";
import type { AppServerDriver, CodexModel } from "./app-server.js";

type ModelChoiceHost = Pick<AppServerDriver, "gen" | "thread" | "isCurrent" | "nativeRequest" | "listModels" | "qualifiedModelProvider">;

/** Read the visible catalog for the seat's own provider, fenced to its loaded thread. */
export async function listModelChoices(host: ModelChoiceHost, signal: AbortSignal): Promise<ModelChoice[]> {
  const { gen, thread, qualifiedModelProvider: provider } = host;
  if (!thread || !provider) throw new Error("this Codex thread has no qualified model provider");
  const checkProvider = async () => {
    signal.throwIfAborted();
    const answer = await host.nativeRequest("thread/read", { threadId: thread, includeTurns: false }) as
      { thread?: { id?: string; modelProvider?: string } } | undefined;
    if (!host.isCurrent(gen) || host.thread !== thread || answer?.thread?.id !== thread || answer.thread.modelProvider !== provider)
      throw new Error("the Codex thread or its model provider changed");
  };
  await checkProvider();
  const rows = await host.listModels({ provider, signal });
  await checkProvider();
  return projectRows(rows);
}

function projectRows(rows: CodexModel[]): ModelChoice[] {
  const choices = new Map<string, ModelChoice>();
  const selectable = AGENT_CONTRACTS["set-model"].input;
  for (const { model, defaultReasoningEffort, supportedReasoningEfforts } of rows) {
    if (!model || !defaultReasoningEffort || !selectable.validate({ model, variant: defaultReasoningEffort }) ||
        !Array.isArray(supportedReasoningEfforts) || supportedReasoningEfforts.length > AGENT_MODEL_CHOICE_VARIANTS_MAX || choices.has(model))
      throw new Error("invalid Codex model row");
    const variants = new Set<string>();
    for (const { reasoningEffort } of supportedReasoningEfforts) {
      if (!reasoningEffort || !selectable.validate({ model, variant: reasoningEffort }) || variants.has(reasoningEffort))
        throw new Error("invalid Codex reasoning effort");
      variants.add(reasoningEffort);
    }
    choices.set(model, { model, variants: [...variants] });
  }
  return [...choices.values()];
}
