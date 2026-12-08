import { addAbortListener } from "node:events";
import { AGENT_CONTRACTS, type ModelChoice } from "@cotal-ai/core";
import type { HostTurnState } from "./host-turns.js";
import { bareModelId } from "./route-identity.js";

type Host = Pick<HostTurnState, "client" | "sessionId" | "turnActive" | "driving" | "reconnecting">;
const MAX_NATIVE_ROWS = 4096;

export function servesJcodeModelChoices(release: string | undefined): boolean {
  return release === "0.99.0" || release === "1.3.2";
}

/** The SDK does not accept a signal. Retire the owner's read on abort, but hold the single lookup
 *  slot until the SDK request actually settles. No setting or turn waits for this read. */
export function jcodeModelChoices(host: Host): (signal: AbortSignal) => Promise<ModelChoice[]> {
  let busy = false;
  return async (signal) => {
    signal.throwIfAborted();
    if (busy) throw new Error("a Jcode model lookup is already running");
    busy = true;
    return new Promise<ModelChoice[]>((resolve, reject) => {
      const stop = addAbortListener(signal, () => reject(signal.reason));
      const finish = () => { busy = false; stop[Symbol.dispose](); };
      void readChoices(host, signal).then(
        rows => { finish(); resolve(rows); },
        error => { finish(); reject(error); },
      );
    });
  };
}

async function readChoices(host: Host, signal: AbortSignal): Promise<ModelChoice[]> {
  const { client, sessionId } = host;
  const current = () => {
    signal.throwIfAborted();
    if (host.client !== client || host.sessionId !== sessionId || host.reconnecting || host.turnActive || host.driving)
      throw new Error("Jcode has no current idle session for model choices");
  };
  if (!client || !sessionId) throw new Error("Jcode's session is not ready");
  current();
  const listed = await client.request({ req: "list_models", session_id: sessionId });
  current();
  if (listed.ev !== "models" || listed.session_id !== sessionId || !Array.isArray(listed.models) || listed.models.length > MAX_NATIVE_ROWS)
    throw new Error("Jcode did not return a bounded model list for this session");
  const runtime = await client.request({ req: "get_runtime_info", session_id: sessionId });
  current();
  if (runtime.ev !== "runtime_info" || runtime.session_id !== sessionId || typeof runtime.provider !== "string" || !runtime.provider ||
    typeof runtime.model !== "string" || runtime.model !== listed.current || !Array.isArray(runtime.routes) || runtime.routes.length > MAX_NATIVE_ROWS)
    throw new Error("Jcode did not return the model list's runtime routes");
  return availableChoices(listed.models, runtime.routes, runtime.provider);
}

/** Jcode switches by bare ID. Leave out other providers and IDs that would name several providers. */
function availableChoices(models: readonly unknown[], routes: readonly unknown[], provider: string): ModelChoice[] {
  const available = new Map<string, string | false>();
  for (const route of routes) {
    if (!route || typeof route !== "object") throw new Error("Jcode returned an invalid route");
    const { model, provider: name, available: ready } = route as Record<string, unknown>;
    if (typeof model !== "string" || typeof name !== "string" || !name || typeof ready !== "boolean")
      throw new Error("Jcode returned an invalid route");
    if (!ready) continue;
    const previous = available.get(model);
    available.set(model, previous === undefined || previous === name ? name : false);
  }
  const items: ModelChoice[] = [];
  const valid = AGENT_CONTRACTS["set-model"].input.validate;
  for (const model of new Set(models)) {
    if (typeof model !== "string") throw new Error("Jcode returned an invalid model ID");
    if (available.get(model) === provider && bareModelId(model).ok && valid({ model })) items.push({ model, variants: [] });
  }
  return items;
}
