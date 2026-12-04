import { join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir, readLocalRecordSource } from "@cotal-ai/workspace";

type Activation = "pending" | "released" | "ready" | "failed" | "not-needed" | "deferred" | "interrupted";
interface WindowsActivationResult {
  v: 1;
  nonce: string;
  source: string;
  target: string;
  activation: Activation;
  observedAt: number;
}

const resultPath = () => join(homeCotalDir(), "update-windows-activation.json");
export const windowsActivationDeferred = "The installed release takes effect the next time the background service starts.";

export function readWindowsActivation(): WindowsActivationResult | undefined {
  const bytes = readLocalRecordSource(resultPath(), 64 * 1024, true);
  if (!bytes) return undefined;
  const result = JSON.parse(bytes.toString("utf8")) as WindowsActivationResult;
  if (result?.v !== 1 || !/^[a-f0-9]{32}$/.test(result.nonce) || typeof result.source !== "string"
      || typeof result.target !== "string" || !["pending", "released", "ready", "failed", "not-needed", "deferred", "interrupted"].includes(result.activation)
      || !Number.isFinite(result.observedAt)) throw new Error("invalid Windows activation result");
  return result;
}

export function saveWindowsActivation(result: WindowsActivationResult): void {
  writeSecretFileAtomic(resultPath(), `${JSON.stringify(result)}\n`);
}

export function windowsActivationDeferral(target: string): string | undefined {
  const result = readWindowsActivation();
  if (result?.activation === "pending") return "The automatic update is still finishing.";
  if (result?.target === target && ["deferred", "interrupted", "failed"].includes(result.activation)) return windowsActivationDeferred;
}

export function confirmWindowsActivation(version: string): void {
  const result = readWindowsActivation();
  if (result?.activation === "released" && result.target === version)
    saveWindowsActivation({ ...result, activation: "ready", observedAt: Date.now() });
}
