import { basename, dirname, join } from "node:path";
import { hasDuplicateNames, realDirNoSymlink } from "@cotal-ai/core";
import { localRecordObject, readLocalRecordSource, userCotalDir } from "@cotal-ai/workspace";

/** A workstation preference, independent of the selected workspace. Only absence supplies a default.
 * This is not permission to start anything: the host must separately establish authority and continuity. */
export function readRestartSetting(home = userCotalDir()): "on" | "off" | "setting-unreadable" {
  try {
    const directory = realDirNoSymlink(dirname(home), basename(home), "daemon");
    if (!directory) return "on";
    const bytes = readLocalRecordSource(join(directory, "restart-recovery.json"), 1024, true);
    if (!bytes) return "on";
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const row = localRecordObject(JSON.parse(text), ["v", "enabled"]);
    if (row.v !== 1 || typeof row.enabled !== "boolean" || hasDuplicateNames(text).duplicate) return "setting-unreadable";
    return row.enabled ? "on" : "off";
  } catch { return "setting-unreadable"; }
}
