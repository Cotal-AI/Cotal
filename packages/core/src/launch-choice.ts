import { rejectionText } from "./cleanup.js";
import type { Connector, LaunchModes, ModelCatalog, ModelCatalogOpts, ModelInfo } from "./connector.js";

/** What a launch chose besides the model, checked against the connector's catalog. */
export interface LaunchChoice {
  model?: string;
  variant?: string;
  modes?: LaunchModes;
}

const quoted = (values: readonly string[]): string => values.map((v) => JSON.stringify(v)).join(", ");

/** Read the connector's catalog and refuse one that contradicts itself: two default models, a default
 *  variant that is not one of the model's variants, or a mode whose kind, options or default do not
 *  fit or that is unavailable without a reason. Every catalog a launch is checked against is read
 *  through this, so a connector's mistake surfaces as an unreadable catalog rather than as a default
 *  no launch can choose. */
export async function readModelCatalog(connector: Pick<Connector, "name" | "listModels">, opts: ModelCatalogOpts): Promise<ModelCatalog> {
  if (!connector.listModels) throw new Error(`${connector.name} connector lists no model catalog`);
  const catalog = await connector.listModels(opts);
  checkModelCatalog(catalog);
  return catalog;
}

/** Why a launch on `connector` cannot run the model, variant or modes it chose: the catalog does not
 *  list the model, or does not list the variant or modes for it. A model the catalog lists neither as
 *  a row nor as an alias counts as the model the harness resolves it to, when the connector can ask.
 *  A variant or modes need a catalog to be checked, so they are also refused when the connector lists
 *  no catalog, the host reports none, or `read` or the resolution failed. A model alone is then left to
 *  the harness, which reports a model it cannot run, and so is one an incomplete catalog does not
 *  list. A connector may also defer a model-only choice to its starting session. `read` supplies the
 *  catalog, kept or read now, and `opts` reach the harness a resolution asks. */
export async function catalogChoiceRefusal(connector: Pick<Connector, "name" | "listModels" | "resolveModel" | "deferModelOnlyPreflight">, choice: LaunchChoice, read: () => Promise<ModelCatalog>, opts: ModelCatalogOpts = {}): Promise<string | undefined> {
  const chosen = choice.variant !== undefined || choice.modes !== undefined;
  if (!chosen && choice.model === undefined) return undefined;
  if (!connector.listModels) return chosen ? `${connector.name} connector lists no model catalog, so a launch cannot choose a variant or modes on it` : undefined;
  let catalog: ModelCatalog;
  let runs: string | undefined;
  try {
    if (!chosen && await connector.deferModelOnlyPreflight?.(opts)) return undefined;
    catalog = await read();
  } catch (e) {
    return chosen ? `${connector.name} model catalog could not be read, so the launch's choice cannot be checked: ${rejectionText(e)}` : undefined;
  }
  try {
    runs = await resolvedModel(connector, catalog, choice, opts);
  } catch (e) {
    return chosen ? `${connector.name} could not say which model it runs for ${JSON.stringify(choice.model)}, so the launch's choice cannot be checked: ${rejectionText(e)}` : undefined;
  }
  return launchChoiceRefusal(connector.name, catalog, choice, runs);
}

/** The model the harness runs for a launch's model that the catalog lists neither as a row nor as an
 *  alias, asked only when the answer can change the verdict: not for a model an incomplete catalog
 *  leaves to the harness anyway. */
async function resolvedModel(connector: Pick<Connector, "resolveModel">, catalog: ModelCatalog, choice: LaunchChoice, opts: ModelCatalogOpts): Promise<string | undefined> {
  const named = choice.model;
  if (named === undefined || !connector.resolveModel || catalog.unavailable !== undefined || rowNamed(catalog, named)) return undefined;
  if (catalog.incomplete !== undefined && choice.variant === undefined && choice.modes === undefined) return undefined;
  return connector.resolveModel(named, opts);
}

/** The row a value names: by its id, or among its aliases. */
function rowNamed(catalog: ModelCatalog, model: string): ModelInfo | undefined {
  return catalog.models.find((m) => m.id === model) ?? catalog.models.find((m) => m.aliases?.includes(model));
}

function checkModelCatalog(catalog: ModelCatalog): void {
  const defaults = catalog.models.filter((m) => m.isDefault === true).map((m) => m.id);
  if (defaults.length > 1) throw new Error(`the catalog marks ${defaults.length} default models (${quoted(defaults)}); at most one model is the harness default`);
  for (const model of catalog.models) {
    const at = `model ${JSON.stringify(model.id)}`;
    if (model.defaultVariant !== undefined && !model.variants?.some((v) => v.name === model.defaultVariant))
      throw new Error(`${at} names default variant ${JSON.stringify(model.defaultVariant)}, which is not one of its variants`);
    const ids = new Set<string>();
    for (const mode of model.modes ?? []) {
      // A connector may be plain JavaScript, so the kind and default are read as the values they are.
      const { id, kind, default: fallback, unavailable } = mode as { id: string; kind: unknown; default: unknown; unavailable: unknown };
      const named = `${at} mode ${JSON.stringify(id)}`;
      if (ids.has(id)) throw new Error(`${at} lists mode ${JSON.stringify(id)} twice`);
      ids.add(id);
      if (unavailable !== undefined && (typeof unavailable !== "string" || !unavailable.trim()))
        throw new Error(`${named} is marked unavailable with no reason`);
      if (kind === "toggle" && typeof fallback !== "boolean") throw new Error(`${named} is a toggle whose default is not true or false`);
      if (kind === "choice") {
        const options = (mode as { options: { id: string }[] }).options.map((o) => o.id);
        if (!options.length || new Set(options).size !== options.length) throw new Error(`${named} is a choice without distinct options`);
        if (!options.includes(fallback as string)) throw new Error(`${named} defaults to ${JSON.stringify(fallback)}, which is not one of its options`);
      }
      if (kind !== "toggle" && kind !== "choice") throw new Error(`${named} has kind ${JSON.stringify(kind)}; a mode is a toggle or a choice`);
    }
  }
}

/** With no model named, the choice is checked against the row the catalog marks as the default. A
 *  named model matches a row by its id or one of its aliases, or else by `runs`, the model the harness
 *  resolves it to. */
function launchChoiceRefusal(agent: string, catalog: ModelCatalog, choice: LaunchChoice, runs: string | undefined): string | undefined {
  const field = [choice.variant !== undefined && "variant", choice.modes !== undefined && "modes"].filter(Boolean).join(" and ");
  if (catalog.unavailable !== undefined)
    return field ? `${agent} has no model catalog on this host (${catalog.unavailable}), so a launch's ${field} cannot be checked (${field})` : undefined;
  const named = choice.model;
  const model = named === undefined
    ? catalog.models.find((m) => m.isDefault === true)
    : rowNamed(catalog, named) ?? (runs === undefined ? undefined : rowNamed(catalog, runs));
  if (model) return variantRefusal(agent, model, choice.variant) ?? modesRefusal(agent, model, choice.modes);
  if (named === undefined) return `${agent}'s catalog marks no default model, so name the model to choose its ${field} (model)`;
  if (!field && catalog.incomplete !== undefined) return undefined;
  return `${agent}'s catalog does not list model ${JSON.stringify(named)}${field ? `, so its ${field} cannot be checked` : ""}; \`cotal models -H ${agent}\` lists the models (model)`;
}

function variantRefusal(agent: string, model: ModelInfo, variant: string | undefined): string | undefined {
  if (variant === undefined || model.variants?.some((v) => v.name === variant)) return undefined;
  const listed = model.variants?.map((v) => v.name) ?? [];
  return `${agent} lists ${listed.length ? `variants ${quoted(listed)}` : "no variants"} for model ${JSON.stringify(model.id)}, not ${JSON.stringify(variant)} (variant)`;
}

function modesRefusal(agent: string, model: ModelInfo, modes: LaunchModes | undefined): string | undefined {
  for (const [id, value] of Object.entries(modes ?? {})) {
    const mode = model.modes?.find((m) => m.id === id);
    if (!mode) {
      const listed = model.modes?.map((m) => m.id) ?? [];
      return `${agent} lists ${listed.length ? `modes ${quoted(listed)}` : "no modes"} for model ${JSON.stringify(model.id)}, not ${JSON.stringify(id)} (modes)`;
    }
    if (mode.kind === "toggle" && typeof value !== "boolean")
      return `mode ${JSON.stringify(id)} of model ${JSON.stringify(model.id)} is a toggle, so it takes true or false, not ${JSON.stringify(value)} (modes)`;
    if (mode.kind === "choice" && !mode.options.some((o) => o.id === value))
      return `mode ${JSON.stringify(id)} of model ${JSON.stringify(model.id)} takes one of ${quoted(mode.options.map((o) => o.id))}, not ${JSON.stringify(value)} (modes)`;
    // An unavailable mode can still be set off: a toggle to false, a choice to its default.
    const turnsOn = mode.kind === "toggle" ? value === true : value !== mode.default;
    if (mode.unavailable !== undefined && turnsOn)
      return `mode ${JSON.stringify(id)} of model ${JSON.stringify(model.id)} is unavailable: ${mode.unavailable} (modes)`;
  }
  return undefined;
}
