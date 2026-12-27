import { ChatNodeRefused } from "@cotal-ai/workspace";

/** A connector whose refresh deferred this pass; nothing it installed changed, and a later pass retries it. */
export interface RefreshDeferral { connector: string; reason: string; message: string }

/** A provider's refresh deferred: the typed refusal from @cotal-ai/connector-core, read by name as its contract says, or this
 *  CLI's own refusal of the chats' private Node, which must not stop the other integrations or the command that ran the pass. */
export function refreshDeferral(error: unknown): { reason: string; message: string } | undefined {
  if (error instanceof ChatNodeRefused) return { reason: "chat-node-refused", message: error.message };
  if (!(error instanceof Error) || error.name !== "ConnectorRefreshDeferredError") return undefined;
  const reason = (error as { reason?: unknown }).reason;
  return typeof reason === "string" ? { reason, message: error.message } : undefined;
}
