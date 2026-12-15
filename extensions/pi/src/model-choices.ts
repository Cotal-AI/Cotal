import { AGENT_CONTRACTS, AGENT_MODEL_CHOICE_VARIANTS_MAX, type ModelChoice } from "@cotal-ai/core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const MAX_INVENTORY = 4096;

/** These Pi builds expose the live scope and the same pure effort helper as their selector. */
export const piModelCatalogVersion = (version: string): boolean => version === "0.84.3" || version === "1.7.0";

const modelName = (model: Pick<Model<Api>, "provider" | "id">): string => `${model.provider}/${model.id}`;

type ModelScope = readonly { readonly model: Model<Api> }[];

/** Read the launch-owned Pi session's available models without selecting any of them. */
export async function listPiModelChoices(
  session: () => ExtensionContext | undefined, custody: { id: string; cwd: string }, signal: AbortSignal,
): Promise<ModelChoice[]> {
  const ctx = session();
  if (!ctx || ctx.cwd !== custody.cwd || ctx.sessionManager.getCwd() !== custody.cwd || ctx.sessionManager.getSessionId() !== custody.id)
    throw new Error("the Pi session does not match the managed launch");
  // The host's extension loader supplies Pi's copy, not Cotal's build-time dependency.
  const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
  signal.throwIfAborted();
  if (session() !== ctx || ctx.sessionManager.getCwd() !== custody.cwd || ctx.sessionManager.getSessionId() !== custody.id)
    throw new Error("the Pi session changed while loading model choices");
  const scope = (ctx as ExtensionContext & { scopedModels?: ModelScope }).scopedModels;
  const available = ctx.modelRegistry.getAvailable();
  if (!Array.isArray(scope) || !Array.isArray(available) || scope.length > MAX_INVENTORY || available.length > MAX_INVENTORY)
    throw new Error("invalid Pi model inventory");
  const scoped = new Set((scope as ModelScope).map(row => modelName(row.model)));
  return projectPiModels(available, scoped, getSupportedThinkingLevels);
}

function projectPiModels(models: Model<Api>[], scoped: ReadonlySet<string>, levels: (model: Model<Api>) => string[]): ModelChoice[] {
  const choices = new Map<string, ModelChoice>();
  const selectable = AGENT_CONTRACTS["set-model"].input;
  for (const available of models) {
    const model = modelName(available);
    if (scoped.size && !scoped.has(model)) continue;
    if (!available.provider || !available.id || !selectable.validate({ model }) || choices.has(model)) throw new Error("invalid Pi model row");
    const variants = levels(available);
    if (!Array.isArray(variants) || variants.length > AGENT_MODEL_CHOICE_VARIANTS_MAX || new Set(variants).size !== variants.length ||
      variants.some(variant => !selectable.validate({ model, variant }))) throw new Error("invalid Pi thinking levels");
    choices.set(model, { model, variants });
  }
  return [...choices.values()];
}
