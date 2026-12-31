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

function setupHarnessRemedy(candidate: SetupConnectorCandidate): string {
  if (candidate.value === "codex" && candidate.unavailable && (process.platform === "darwin" || process.platform === "linux"))
    return "install the Codex CLI and put `codex` on PATH, or install the ChatGPT desktop app, then run the same setup again";
  return `install or repair ${candidate.missing.join(", ")}, then run the same setup again`;
}

export function setupHarnessProblem(candidate: SetupConnectorCandidate): { message: string; remedy: string } {
  if (candidate.value === "pi" && candidate.unavailable && process.platform === "win32" && resolveOnPath("pi", process.env)) {
    return {
      message: "Personal Pi chats aren't supported on Windows yet. Agents you start from the app, the dashboard or with `cotal spawn --detach` don't need this setup, only Pi from its official Windows installer",
      remedy: "start a Pi agent in one of those ways",
    };
  }
  const message = candidate.unavailable
    ? `${candidate.value} is unavailable, so its own setup did not run`
    : `${candidate.value} needs ${candidate.missing.join(", ")} on PATH, so its own setup did not run`;
  return { message, remedy: setupHarnessRemedy(candidate) };
}
