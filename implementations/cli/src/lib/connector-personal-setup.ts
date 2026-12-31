import type { ConnectorSetupInput, ConnectorSetupProvider } from "@cotal-ai/core";
import { resolvedWindowsCodex, type MeshEntry } from "@cotal-ai/workspace";
import { setupProviderAvailable } from "../commands/setup-harness-readiness.js";
import { signedInSpace } from "./conversation-identity.js";
import { connectorPrograms } from "./self-exec.js";

type Wrote = NonNullable<ConnectorSetupInput["wrote"]>;

/** What a connector's own setup action receives: this installation's cotal argv, the write report, and the space's sign-in when
 *  `entry` is a space whose members sign in. The caller resolves the entry once, and an absent one means no space; nothing here
 *  looks a space up again. `cotal setup` and the desktop app both build it here. */
export async function connectorPersonalSetupInput(provider: Pick<ConnectorSetupProvider, "name">, entry: Pick<MeshEntry, "space" | "mode" | "userAuth"> | undefined, wrote: Wrote): Promise<ConnectorSetupInput> {
  const signedIn = entry?.mode === "user" ? await signedInSpace(entry) : undefined;
  return { ...connectorPrograms(), wrote, ...(signedIn ? { signedIn } : {}), ...(provider.name === "codex" ? resolvedWindowsCodex() : {}) };
}

/** Run a provider's own setup action once, for the person's own chats. */
export async function runConnectorPersonalSetup(provider: ConnectorSetupProvider, entry: Pick<MeshEntry, "space" | "mode" | "userAuth"> | undefined, wrote: Wrote, resolvedPath?: string): Promise<string> {
  const action = provider.connector;
  if (!action) throw new Error(`${provider.name} has no setup of its own`);
  if (!setupProviderAvailable(provider, resolvedPath)) throw new Error(`${provider.name} is unavailable; ${action.title} did not run`);
  const input = await connectorPersonalSetupInput(provider, entry, wrote);
  return action.run(resolvedPath === undefined ? input : { ...input, resolvedPath });
}

export { setupProviderAvailable };
