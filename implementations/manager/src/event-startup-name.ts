import { chatStream, checkEventStartup, isPermissionDenied, type CotalEndpoint } from "@cotal-ai/core";

export class LegacyEventCountPermissionError extends Error {}

export function checkEventStartupName(ep: Pick<CotalEndpoint, "chatRetention">, workspaceRoot: string, space: string, principal: { owner: string; actor: string }) {
  return checkEventStartup({
    workspaceRoot,
    space,
    principal,
    retainedMessages: async () => {
      try {
        return (await ep.chatRetention()).senders;
      } catch (error) {
        // An older host can lack this metadata grant. Let the connector check its transcript state.
        if (!isPermissionDenied(error)) throw error;
        console.error(`! event startup name check: missing $JS.API.STREAM.INFO.${chatStream(space)} permission; launching "${principal.actor}" unchanged so the agent checks its transcript state`);
        throw new LegacyEventCountPermissionError();
      }
    },
  });
}
