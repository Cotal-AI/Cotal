import { createHash } from "node:crypto";
import { readLocalRecordSource } from "@cotal-ai/workspace";
import type { DaemonPaths } from "./endpoint.js";
import { recordedServiceProgram, recordedTaskFiles } from "./install-identity.js";
import { systemdProgramFiles } from "./install-linux-repair.js";
import { readReceipt } from "./install-receipt.js";
import { packageRemoved, programState } from "./program-state.js";

/** Whether the package that the recorded service starts was removed, as `npm uninstall -g` does. It is, only when the runtime that starts it is
 *  still there and the package is gone from a folder that is still there (`packageRemoved`). Anything else, a service of the app or of a shell
 *  installation whose runtime goes with it, a record or a path that can't be read, is not removed. Reads and changes nothing. */
export function recordedPackageRemoved(paths: Pick<DaemonPaths, "state">): boolean {
  try {
    const receipt = readReceipt(paths);
    const bytes = receipt && readLocalRecordSource(receipt.unitPath, 64 * 1024, true);
    if (!receipt || !bytes) return false;
    const mechanism = receipt.mechanism ?? "systemd-user";
    if (createHash("sha256").update(bytes).digest("hex") !== receipt.unitSha256) return false;
    const files = process.platform === "linux" && mechanism === "systemd-user" ? systemdProgramFiles(bytes.toString("utf8"))
      : process.platform === "win32" && mechanism === "scheduled-task" ? recordedTaskFiles(bytes)
      : process.platform === "darwin" && mechanism === "launchd-agent" ? launchAgentFiles(bytes) : [];
    const [runtime, entry] = files;
    return runtime !== undefined && entry !== undefined && programState(runtime) === "there" && packageRemoved(entry) === "gone";
  } catch { return false; }
}

/** The Node.js a recorded LaunchAgent starts, and the program of its package. */
function launchAgentFiles(bytes: Buffer): string[] {
  const { executable, entry } = recordedServiceProgram(bytes, "launchd-agent");
  return [executable, entry];
}
