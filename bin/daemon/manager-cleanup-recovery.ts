import { existsSync, rmSync } from "node:fs";
import { withIdpSessionDir } from "@cotal-ai/auth";
import { parseRemoteEndpointDeregisterResult, registry, type AuthProvider } from "@cotal-ai/core";
import { loadRemoteManagerInstanceId } from "@cotal-ai/manager/remote-authority";
import { findMesh, isCommandFailure, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { StaleManagerAuthorityRefusal, managerCleanupFile, readManagerCleanup, rebindRemovedManagerCleanup, validateManagerCleanupAuthority, writeManagerCleanup } from "./manager-cleanup.js";
import { daemonManagerRoot } from "./manager-root.js";
import { StaleCleanupRefusal, type StaleCleanup, type StaleCleanupDeps } from "./manager-stale-cleanup.js";
import { daemonManagerIntentFile } from "./manager-withdrawal.js";

export const CLEANUP_REPAIR = "Choose Remove old registration on this space in the app, or run `cotal daemon repair`.";

export function readStaleManagerCleanup(home: string, space: string): StaleCleanup | undefined {
  const recorded = readManagerCleanup(home, space)?.instanceId;
  if (!recorded) return undefined;
  const current = loadRemoteManagerInstanceId(daemonManagerRoot(space, home), space);
  return current !== recorded ? { space, recorded, current } : undefined;
}

export function staleCleanupDeps(home: string, space: string) {
  const cleanup = readManagerCleanup(home, space);
  const read = () => readStaleManagerCleanup(home, space);
  const original = read();
  const unchanged = () => {
    const now = read();
    const saved = readManagerCleanup(home, space);
    if (!cleanup || !original || now?.recorded !== original.recorded || now.current !== original.current
      || saved?.root !== cleanup.root || saved.provider !== cleanup.provider || saved.storeIdentity.id !== cleanup.storeIdentity.id)
      throw new Error("The Manager identity changed during recovery; its cleanup record was kept.");
  };
  const verifyAuthority = () => {
    unchanged();
    try { validateManagerCleanupAuthority(cleanup!); } catch (error) { throw new StaleManagerAuthorityRefusal(error); }
    const entry = findMesh(space);
    if (!entry || entry.mode !== "user" || entry.root !== cleanup!.root || entry.userAuth?.provider !== cleanup!.provider)
      throw new StaleManagerAuthorityRefusal(new Error("The old Manager registration's authority could not be verified."));
  };
  return {
    intended: () => existsSync(daemonManagerIntentFile(space, home)), read,
    verifyAuthority,
    deregister: async (request) => {
      if (request.instanceId !== original?.recorded) throw new Error("The Manager identity changed during recovery; its cleanup record was kept.");
      const provider = registry.has("auth-provider", cleanup!.provider) ? registry.resolve<AuthProvider>("auth-provider", cleanup!.provider) : undefined;
      if (!provider?.deregisterEndpoint) throw new StaleCleanupRefusal("unsupported", "The space does not support guarded Manager registration removal.");
      const deregister = provider.deregisterEndpoint.bind(provider);
      writeManagerCleanup(home, { ...cleanup!, phase: "unknown" });
      try {
        const result = parseRemoteEndpointDeregisterResult(await withIdpSessionDir(home, () => deregister({
          store: workspaceSecretStore(cleanup!.root), dir: userAuthStateDir(cleanup!.root, space, { readOnly: true }), request,
        })), request);
        if (result.state === "refused" && result.condition !== "not-registered") writeManagerCleanup(home, cleanup!);
        return result;
      } catch (error) {
        if (isCommandFailure(error) && error.outcome === "refused") writeManagerCleanup(home, cleanup!);
        throw error;
      }
    },
    rebind: (current) => {
      if (current !== original?.current) throw new Error("The Manager identity changed during recovery; its cleanup record was kept.");
      verifyAuthority();
      if (current === undefined) rmSync(managerCleanupFile(home, space));
      else rebindRemovedManagerCleanup(home, cleanup!, current);
    },
  } satisfies Omit<StaleCleanupDeps, "start" | "finishDisconnect">;
}
