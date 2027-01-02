import { agentIdentityKey, isDerivedOwner, parseAgentIdentityRecord, parsePrincipalKey } from "@cotal-ai/core";
import { enumerateRootRows } from "./closed-ledger-scans.js";
import { readUidReservation, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import type { PolicyObligation } from "./policy-change-document.js";

type ActiveRoot = { readonly lifecycle: string; readonly credentialId: string };
export type ActiveRoots = ReadonlyMap<string, readonly ActiveRoot[]>;
export type ObligationOwners = { readonly lifecycles: ReadonlyMap<string, string>; readonly agents: ReadonlyMap<string, string> };

export async function readActiveRoots(registry: LifecycleRegistry): Promise<ActiveRoots> {
  const { roots } = await enumerateRootRows(registry);
  const byOwner = new Map<string, ActiveRoot[]>();
  for (const { row } of roots) {
    if (row.state !== "active") continue;
    const owner = parsePrincipalKey(row.holderPrincipal)?.owner;
    if (owner === undefined || !isDerivedOwner(owner)) throw new Error("An active root has no person owner");
    const root = { lifecycle: row.lifecycleUid, credentialId: row.credentialId }, held = byOwner.get(owner);
    if (held) held.push(root);
    else byOwner.set(owner, [root]);
  }
  return byOwner;
}

/** Both owner records are permanent. Read them first, then read the active roots for this round. */
export async function readObligationOwners(registry: LifecycleRegistry, obligations: readonly Pick<PolicyObligation, "lifecycle" | "principal">[]): Promise<ObligationOwners> {
  const lifecycles = new Map<string, string>(), agents = new Map<string, string>();
  const { authKv } = registryStores(registry);
  for (const { lifecycle, principal } of obligations) {
    if (!lifecycles.has(lifecycle)) {
      const owner = (await readUidReservation(registry, lifecycle))?.owner;
      if (owner === undefined || !isDerivedOwner(owner)) throw new Error(`Lifecycle ${lifecycle} has no readable person owner`);
      lifecycles.set(lifecycle, owner);
    }
    if (principal.kind === "person" || agents.has(principal.id)) continue;
    const key = agentIdentityKey(principal.id), row = await authKv.get(key);
    if (row?.operation !== "PUT") throw new Error(`Agent ${principal.id} has no readable identity record`);
    const owner = parseAgentIdentityRecord(key, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(row.value))).owner;
    if (!isDerivedOwner(owner)) throw new Error(`Agent ${principal.id} has no person owner`);
    agents.set(principal.id, owner);
  }
  return { lifecycles, agents };
}
