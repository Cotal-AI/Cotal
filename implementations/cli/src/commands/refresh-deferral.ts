/** A connector whose refresh deferred this pass; nothing it installed changed, and a later pass retries it. */
export interface RefreshDeferral { connector: string; reason: string; message: string }

/** A provider's refresh deferred: the typed refusal from @cotal-ai/connector-core, read by name as its contract says. */
export function refreshDeferral(error: unknown): { reason: string; message: string } | undefined {
  if (!(error instanceof Error) || error.name !== "ConnectorRefreshDeferredError") return undefined;
  const reason = (error as { reason?: unknown }).reason;
  return typeof reason === "string" ? { reason, message: error.message } : undefined;
}
