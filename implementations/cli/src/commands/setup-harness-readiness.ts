import type { ConnectorSetupProvider } from "@cotal-ai/core";
import { preferredWindowsCodex, resolveOnPath } from "@cotal-ai/workspace";
import type { SetupConnectorCandidate } from "./setup.js";

/** Provider-owned readiness or the declared executable check. An unavailable harness is skipped;
 * an installed integration's refresh obligation is checked separately, without this filter. */
export function setupProviderAvailable(provider: Pick<ConnectorSetupProvider, "requires" | "available">, resolvedPath?: string): boolean {
  if (provider.available) return provider.available(resolvedPath);
  const env = resolvedPath === undefined ? process.env : { ...process.env, PATH: resolvedPath };
  return (provider.requires ?? []).every(command => !!resolveOnPath(command === "codex" ? preferredWindowsCodex() ?? command : command, env));
}

export function setupHarnessRemedy(candidate: SetupConnectorCandidate): string {
  if (candidate.value === "codex" && candidate.unavailable && (process.platform === "darwin" || process.platform === "linux"))
    return "install the Codex CLI and put `codex` on PATH, or install the ChatGPT desktop app, then run the same setup again";
  return `install or repair ${candidate.missing.join(", ")}, then run the same setup again`;
}
