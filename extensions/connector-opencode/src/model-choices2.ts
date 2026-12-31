import { AGENT_CONTRACTS, type ModelChoice } from "@cotal-ai/core";
import { projectModels2 } from "./catalog2.js";
import type { OpenCodeApi } from "./opencode2-http.js";
import { awaitOpenCode2Plugins } from "./settled-models.js";

interface Root { id: string; directory: string }
const MAX_JSON_BYTES = 2 * 1024 * 1024;

/** Read the private server's settled model inventory only for the launch-owned root's directory. */
export async function listOpenCode2ModelChoices(api: OpenCodeApi, root: () => Root | undefined, signal: AbortSignal): Promise<ModelChoice[]> {
  const original = root();
  if (!original) throw new Error("OpenCode's launch session is not ready");
  const read = (path: string) => api<unknown>(path, { method: "GET", redirect: "error", signal }, undefined, MAX_JSON_BYTES);
  await awaitOpenCode2Plugins(read, signal);
  const reply = await read("/api/model");
  const location = (reply as { location?: { directory?: unknown } } | null)?.location;
  const now = root();
  if (signal.aborted || now?.id !== original.id || now.directory !== original.directory || location?.directory !== original.directory)
    throw new Error("the OpenCode model inventory does not match the launch session");
  const seen = new Set<string>();
  const valid = AGENT_CONTRACTS["set-model"].input.validate;
  return projectModels2(reply).map(({ id: model, provider, variants }) => {
    const names = (variants ?? []).map(({ name }) => name).sort();
    if (!provider || /[/#]/.test(provider) || model.includes("#") || !valid({ model }) || seen.has(model) ||
        names.some(variant => !valid({ model, variant })) || new Set(names).size !== names.length)
      throw new Error("OpenCode returned an invalid model or variant ID");
    seen.add(model);
    return { model, variants: names };
  });
}
