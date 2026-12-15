import { readMaintenanceJournal } from "./maintenance-journal.js";

export const DISPLAY_LABELS_OFF_OWED = "Display labels are off for this space: it is still served by a restore that an earlier release began. Stop and start the mesh once; labels are then available read-only.";

/** True while the root's maintenance journal records that this space's store still owes its display label seal. A journal that cannot be read throws. */
export function displayLabelSealOwed(root: string, space: string): boolean {
  const journal = readMaintenanceJournal(root);
  return journal !== undefined && journal.space === space && "launch" in journal && journal.launch.displayLabelSealOwed === true;
}
