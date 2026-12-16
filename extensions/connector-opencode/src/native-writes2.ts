import type { NativeActionOffer } from "@cotal-ai/core";
import { NativeRefused } from "@cotal-ai/connector-core";
import { array, identity, object } from "./native-rows2.js";
import { OpenCodeHttpError, type OpenCodeApi } from "./opencode2-http.js";

export function openCodeLocation(path: string, directory: string): string {
  return `${path}?${new URLSearchParams({ "location[directory]": directory })}`;
}

function mcpRoute(method: string, suffix = "") {
  return (directory: string, name: string) => ({
    path: openCodeLocation(`/api/experimental/mcp/${encodeURIComponent(name)}${suffix}`, directory), init: { method },
  });
}

const connect = mcpRoute("POST", "/connect");
export const mcpWrite = {
  "mcp-enable": connect,
  "mcp-reconnect": connect,
  "mcp-disable": mcpRoute("POST", "/disconnect"),
  "mcp-remove": mcpRoute("DELETE"),
};

export function mcpRecords(value: unknown) {
  return array(object(value).data).map(raw => {
    const entry = object(raw);
    const integration = typeof entry.integrationID === "string" && /^mcp_[a-f0-9]{16}$/.test(entry.integrationID) ? entry.integrationID : undefined;
    return { name: identity(entry.name), status: object(entry.status).status, title: entry.title, integration };
  });
}

export function mcpOffers(status: unknown, oauth: boolean): NativeActionOffer[] {
  const remove = { action: "mcp-remove", availability: "enabled", persistence: "session" } as const;
  const reconnect = { action: "mcp-reconnect", availability: "enabled" } as const;
  const disable = { action: "mcp-disable", availability: "enabled", persistence: "session" } as const;
  switch (status) {
    case "disabled": return [{ action: "mcp-enable", availability: "enabled", persistence: "session" }, remove];
    case "needs-auth": case "needs_auth": return [...(oauth ? [{ action: "mcp-sign-in", availability: "enabled" } as const] : []), disable, reconnect, remove];
    case "connected": case "failed": case "disconnected": return [disable, reconnect, remove];
    case "pending": case "connecting": return [disable, remove];
    default: return [];
  }
}

/** These fixed routes refuse before changing state on 400/401/403/404. A lost or ambiguous reply
 *  keeps the action unknown; the connector never repeats an unconfirmed mutation. */
export function callNativeWrite(api: OpenCodeApi, signal: AbortSignal) {
  return async (path: string, init?: RequestInit): Promise<unknown> => {
    const writing = init !== undefined;
    try {
      const bound = writing ? 20_000 : 3_000;
      return await api(path, { ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(bound)]) }, bound, 2 * 1024 * 1024);
    } catch (error) {
      if (writing && error instanceof OpenCodeHttpError) {
        if (error.status === 401 || error.status === 403) throw new NativeRefused("OpenCode denied the write.", "permission-denied");
        if (error.status === 404) throw new NativeRefused("The native resource is no longer available.", "not-found");
        if (error.status === 400) throw new NativeRefused("OpenCode rejected the write.", "bad-request");
      }
      throw error;
    }
  };
}
