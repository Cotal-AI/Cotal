import { join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir, readWindowsUpdateRecord } from "@cotal-ai/workspace";

const activations = ["pending", "released", "ready", "failed", "not-needed", "deferred", "interrupted"] as const;
interface WindowsActivationResult {
  v: 1;
  nonce: string;
  source: string;
  target: string;
  activation: typeof activations[number];
  observedAt: number;
}

const resultPath = () => join(homeCotalDir(), "update-windows-activation.json");
export const windowsActivationDeferred = "The installed release takes effect the next time the background service starts.";

export function readWindowsActivation(): WindowsActivationResult | undefined {
  return readWindowsUpdateRecord<WindowsActivationResult>(resultPath(), 64 * 1024, "activation result", value => value.v === 1 && /^[a-f0-9]{32}$/.test(value.nonce)
    && typeof value.source === "string" && typeof value.target === "string" && activations.includes(value.activation) && Number.isFinite(value.observedAt));
}

export function saveWindowsActivation(result: WindowsActivationResult): void {
  writeSecretFileAtomic(resultPath(), `${JSON.stringify(result)}\n`);
}

export function windowsActivationDeferral(target: string): string | undefined {
  const result = readWindowsActivation();
  if (result?.activation === "pending") return "The automatic update is still finishing.";
  if (result?.target === target && ["deferred", "interrupted", "failed"].includes(result.activation)) return windowsActivationDeferred;
}

/** The service is up by then, so a record that can't be read or written doesn't stop it. Status says what is wrong with it. */
export function confirmWindowsActivation(version: string): void {
  try {
    const result = readWindowsActivation();
    if (result?.activation === "released" && result.target === version)
      saveWindowsActivation({ ...result, activation: "ready", observedAt: Date.now() });
  } catch { /* See above. */ }
}
