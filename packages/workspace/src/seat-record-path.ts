import { join } from "node:path";

export const heldSeatRecordRemedies = "Upgrade this Manager to a release that can continue that agent, or start a new agent under another name.";

export function seatRecordPath(root: string, space: string, name: string): string {
  return join(root, ".cotal", "seat-records", space, `${name}.json`);
}
