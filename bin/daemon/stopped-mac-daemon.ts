import { CommandFailure, codeSpan } from "@cotal-ai/workspace";
import type { DaemonPaths, EndpointRefusal } from "./endpoint.js";
import { daemonCommandCopy } from "./guidance.js";
import { personStopped } from "./install-linux-autostart.js";
import { readReceipt } from "./install-receipt.js";
import { nativeDaemonLog } from "./native-log.js";

/** What `daemon status` answers on macOS when no daemon answers: the step that fits what is recorded for this daemon home. */
export function stoppedMacDaemonFailure(error: EndpointRefusal, paths: Pick<DaemonPaths, "state">, home?: string): CommandFailure {
  const start = codeSpan(daemonCommandCopy("start", home));
  const failure = (message: string, remedy: string) => new CommandFailure("refused", "TARGET_UNAVAILABLE", message, { remedy, native: { code: error.code } });
  if (personStopped(paths)) return failure("You stopped the background service. It stays installed.", `start it again with ${start}`);
  const receipt = readReceipt(paths);
  if (receipt?.mechanism === "launchd-agent" && receipt.daemonHome === home)
    return failure(error.message, `start the recorded service with ${start}. If it doesn't start, read ${nativeDaemonLog(paths.state)} for its last launch output`);
  return failure(error.message, `set up the background service with ${codeSpan(daemonCommandCopy("setup", home))}`);
}
