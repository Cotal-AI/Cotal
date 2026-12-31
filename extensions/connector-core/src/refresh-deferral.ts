/** Why a connector's integration refresh did not run this pass. The refresh changed nothing, and a later automatic
 *  update or service start retries it. A closed list, so a caller can name the cause without parsing a sentence. */
export type RefreshDeferralReason = "executable-missing" | "marketplace-protected" | "config-protected";

/** Thrown by a provider's refresh when it defers. The CLI reads it by `name` and `reason`, as it reads the foreign
 *  registration refusal, so it needs no import of this package; the message is the sentence the person reads. */
export class ConnectorRefreshDeferredError extends Error {
  override readonly name = "ConnectorRefreshDeferredError";
  constructor(readonly reason: RefreshDeferralReason, message: string) {
    super(message);
  }
}
