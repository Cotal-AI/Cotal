/**
 * Where a Manager composes its takeover's broker step and its admissible mints (SPEC 13.1): the restart barrier,
 * the boot self-heal, `cotal manager reconcile-gate`, and every mint on one of its persisted keys.
 */
import type { EpGateState, SpaceAuth } from "@cotal-ai/core";
import { brokerRevocationForManager, mintAdmissible, type ManagerBrokerRevocation } from "@cotal-ai/workspace";
import type { ManagerConfig } from "./manager-config.js";
import { loadRemoteManagerPublicKeys } from "./remote-authority.js";

const log = (line: string) => console.error(line);

/** The broker step for a takeover of `instanceId`, composed only when this Manager holds local signing trust. */
export async function managerBrokerStep(
  config: Pick<Readonly<ManagerConfig>, "space" | "workspaceRoot" | "secrets">, auth: SpaceAuth | undefined, instanceId: string, servers: string, tls = false,
): Promise<ManagerBrokerRevocation | Record<string, never>> {
  if (!auth) return {};
  const remote = loadRemoteManagerPublicKeys(config.workspaceRoot, config.space);
  return brokerRevocationForManager({ space: config.space, servers, tls, root: config.workspaceRoot, instanceId, auth, ...(remote ? { remote } : {}), log }, config.secrets);
}

/** The gate coordinate a start's registration committed, which its standing mints are fenced on. */
export type CommittedGate = { processEpoch: number; registrationRevision: number };

/** Refuse a start's standing mint when the gate no longer stands at the coordinate the start committed: a later
 *  barrier reopened it for a successor, and this start lost. A renewal passes no coordinate and is unaffected. */
export function assertCommittedGate(observed: Pick<EpGateState, "state" | "processEpoch" | "registrationRevision">, committed: CommittedGate | undefined, what: string): void {
  if (!committed) return;
  if (observed.state !== "open" || observed.processEpoch !== committed.processEpoch || observed.registrationRevision !== committed.registrationRevision)
    throw new Error(`the ${what} credential was not minted: the manager gate moved after this start registered (processEpoch ${observed.processEpoch}, registrationRevision ${observed.registrationRevision}, state ${observed.state}), so a later start superseded this one (SPEC 13.1)`);
}

/** `mint` on the persisted key `key`, minted past its broker cutoff. With no local signing trust it mints as before. */
export function admissibleMint(
  config: Pick<Readonly<ManagerConfig>, "space" | "secrets">, auth: SpaceAuth | undefined, servers: string, key: string, mint: () => Promise<string>,
): Promise<string> {
  if (!auth) return mint();
  return mintAdmissible({ space: config.space, servers, store: config.secrets, auth, log }, key, mint);
}
