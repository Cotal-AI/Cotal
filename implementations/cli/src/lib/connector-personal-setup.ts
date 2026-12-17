import type { ConnectorSetupInput, ConnectorSetupProvider } from "@cotal-ai/core";
import { findMesh, resolvedWindowsCodex } from "@cotal-ai/workspace";
import { setupProviderAvailable } from "../commands/setup-harness-readiness.js";
import { signedInSpace } from "./conversation-identity.js";
import { connectorArgv } from "./self-exec.js";

type Wrote = NonNullable<ConnectorSetupInput["wrote"]>;

/** What a connector's own setup action receives: this installation's cotal argv, the write report, and the space's sign-in when
 *  `space` is one whose members sign in. `cotal setup` and the desktop app both build it here. */
export async function connectorPersonalSetupInput(provider: Pick<ConnectorSetupProvider, "name">, space: string | undefined, wrote: Wrote): Promise<ConnectorSetupInput> {
  const entry = space === undefined ? undefined : findMesh(space);
  const signedIn = entry?.mode === "user" ? await signedInSpace(entry) : undefined;
  return { cotal: connectorArgv(), wrote, ...(signedIn ? { signedIn } : {}), ...(provider.name === "codex" ? resolvedWindowsCodex() : {}) };
}

/** Run a provider's own setup action once, for the person's own chats. */
export async function runConnectorPersonalSetup(provider: ConnectorSetupProvider, space: string | undefined, wrote: Wrote): Promise<string> {
  const action = provider.connector;
  if (!action) throw new Error(`${provider.name} has no setup of its own`);
  if (!setupProviderAvailable(provider)) throw new Error(`${provider.name} is unavailable; ${action.title} did not run`);
  return action.run(await connectorPersonalSetupInput(provider, space, wrote));
}
