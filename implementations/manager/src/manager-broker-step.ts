/**
 * Where a Manager composes its takeover's broker step and its admissible mints (SPEC 13.1): the restart barrier,
 * the boot self-heal, `cotal manager reconcile-gate`, and every mint on one of its persisted keys.
 */
import { injectedSecretStoreIdentity, type EpGateState, type SecretStore, type SpaceAuth } from "@cotal-ai/core";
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

/** {@link managerBrokerStep} for a repair of a frozen gate (the boot self-heal, `cotal manager reconcile`). A refusal
 *  to compose is deferred to the plan, which the reconciler reads only after its gate and liveness guards and before
 *  any write, so a repair still reports `no-gate`, `not-frozen` or a live holder first, and otherwise refuses
 *  `broker-revocation-refused` with the cause (SPEC 13.1). */
export async function managerRepairStep(
  config: Pick<Readonly<ManagerConfig>, "space" | "workspaceRoot" | "secrets">, auth: SpaceAuth | undefined, instanceId: string, servers: string, tls = false,
): Promise<ManagerBrokerRevocation | Record<string, never>> {
  try {
    return await managerBrokerStep(config, auth, instanceId, servers, tls);
  } catch (refusal) {
    const refuse = () => Promise.reject(refusal);
    return { cursorMode: "holders", log, brokerPlan: refuse, revokeAtBroker: refuse };
  }
}

/** The gate coordinate a start's registration committed, which its standing mints are fenced on. */
export type CommittedGate = { processEpoch: number; registrationRevision: number };

/** Refuse a start's standing mint when the gate does not stand at the coordinate the start committed: a later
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

/** `store` carrying the identity the manager already names it by: its own, or the coordinate in `COTAL_SECRET_STORE`.
 *  Every writer of a space's account claim locks on that identity, so a store that declares none is given it here,
 *  with each method still called on the store itself. With neither, {@link injectedSecretStoreIdentity} refuses. */
export function withDeclaredIdentity(store: SecretStore): SecretStore {
  if (store.identity !== undefined) return store;
  return {
    identity: injectedSecretStoreIdentity(store),
    get: (key) => store.get(key),
    put: (key, value) => store.put(key, value),
    create: (key, value) => store.create(key, value),
    delete: (key) => store.delete(key),
  };
}
