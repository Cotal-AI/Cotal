import { EpEnvelopeError, type EpError } from "@cotal-ai/core";
import { loadActorLedger } from "./ledger.js";

/** The census of enablement step 1 for managed rows (SPEC 15.3): the step is refused while a live managed row lacks a recorded `spawnerChain`. */
export type SpawnerChainCensus = { ok: true } | { ok: false; error: EpError };

/**
 * Reads the whole ledger fresh and writes nothing. A row that cannot be read throws rather than
 * counting as recorded. The refusal is the `ai.cotal.access.enable-refused` shape with
 * `incompatible: null`.
 */
export function spawnerChainCensus(dir: string): SpawnerChainCensus {
  const missing = loadActorLedger(dir).filter((row) => row.kind === "managed-agent" && row.spawnerChain === undefined).length;
  if (missing === 0) return { ok: true };
  const refusal = new EpEnvelopeError(
    "failed-precondition",
    `a live managed row has no recorded spawnerChain (${missing} row${missing === 1 ? "" : "s"})`,
    [{ kind: "ai.cotal.access.enable-refused", step: 1, incompatible: null }],
    "not-executed",
  );
  return { ok: false, error: refusal.toEpError() };
}
