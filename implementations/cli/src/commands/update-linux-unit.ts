import { statSync } from "node:fs";
import { join } from "node:path";

/** The modes of the system updater's unit the CLI may start. */
export type PackageUpdateMode = "check" | "install" | "admin-install";

/**
 * The machine's automatic-installs policy, read from the worker's root-owned marker only: `off` when the marker exists, `on` when the
 * state folder reads as a folder and the marker is absent, `unknown` otherwise.
 */
export type InstallPolicy = "on" | "off" | "unknown";

/**
 * The unit an explicit update starts, by policy: the plain install unit while automatic installs are on, the administrator unit while
 * they are off, and none while the policy is unknown. The desktop's Update button makes the same choice; both are graded against the
 * shared cases' `installMode` rows.
 */
export function installMode(policy: InstallPolicy): PackageUpdateMode | undefined {
  return policy === "on" ? "install" : policy === "off" ? "admin-install" : undefined;
}

/**
 * The policy read three ways. The folder must read as a folder and the marker must be positively absent for `on`; a missing or
 * unreadable folder, or any error but absence on the marker, is `unknown`, never `on`.
 */
export function installPolicy(stateDirectory: string): InstallPolicy {
  try {
    if (!statSync(stateDirectory).isDirectory()) return "unknown";
  } catch {
    return "unknown";
  }
  try {
    statSync(join(stateDirectory, "automatic-off"));
    return "off";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "on" : "unknown";
  }
}

/** Whether the first start of this mode's unit may show the session's administrator prompt. Only the administrator unit may. */
export function mayPrompt(mode: PackageUpdateMode): boolean {
  return mode === "admin-install";
}
