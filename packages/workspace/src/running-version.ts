import { retainConnectorSeat } from "./connector-retention.js";

const AGAIN_MS = 60_000;

/** Keep the files of the installed version that this process runs until the process ends. An update removes a version that no record names, and a
 *  Manager reads files of its version whenever it starts an agent. Loading a connector leaves such a record too, but it also fixes which copy of the
 *  connectors the process uses. This record leaves that open, so a connector that is added later still counts. It waits for an update that is
 *  running, so the caller doesn't wait for it. `report` gets the reason when the record can't be made yet. */
export async function keepRunningVersion(report?: (line: string) => void): Promise<void> {
  // On Windows the record that every program makes beside the kept versions covers a Manager too.
  if (process.platform === "win32") return;
  try {
    const record = await retainConnectorSeat("process", `manager-${process.pid}`);
    if (!record.active) return;
    process.once("exit", () => record.ended());
    record.launched(process.pid);
  } catch (error) {
    report?.(`could not record that this version of Cotal is in use, trying again every minute: ${error instanceof Error ? error.message.replace(/[\r\n]+/g, " ") : String(error)}`);
    setTimeout(() => void keepRunningVersion(), AGAIN_MS).unref();
  }
}
