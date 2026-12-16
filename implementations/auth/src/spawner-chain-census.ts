import { EpEnvelopeError, type EpError } from "@cotal-ai/core";
import { loadActorLedger } from "./ledger.js";

const SHOWN = 5;

/** The census of enablement step 1 for managed rows (SPEC 15.3): the step is refused while a live managed row lacks a recorded `spawnerChain`. */
export type SpawnerChainCensus = { ok: true } | { ok: false; error: EpError };

/**
 * Reads the whole ledger fresh and writes nothing. A row that cannot be read throws rather than
 * counting as recorded. The refusal is the `ai.cotal.access.enable-refused` shape with
 * `incompatible: null`.
 */
export function spawnerChainCensus(dir: string): SpawnerChainCensus {
  const missing = loadActorLedger(dir)
    .filter((row) => row.kind === "managed-agent" && row.spawnerChain === undefined)
    .map((row) => `${row.owner}.${row.actor}`);
  if (missing.length === 0) return { ok: true };
  const named = missing.slice(0, SHOWN).join(", ") + (missing.length > SHOWN ? `, and ${missing.length - SHOWN} more` : "");
  const refusal = new EpEnvelopeError(
    "failed-precondition",
    `enabling access is refused: ${missing.length} live managed row${missing.length === 1 ? " has" : "s have"} no recorded spawnerChain (${named}); respawn each one or retire it, then enable again`,
    [{ kind: "ai.cotal.access.enable-refused", step: 1, incompatible: null }],
    "not-executed",
  );
  return { ok: false, error: refusal.toEpError() };
}
