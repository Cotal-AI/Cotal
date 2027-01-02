import { join } from "node:path";
import { ensureDirNoSymlink, realDirNoSymlink, writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir, userCotalDir } from "./cotal-home.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { prepareCotalHomeForWrite } from "./protected-records.js";

/** One thing that Cotal Cloud may do on this computer until its user says no. */
export interface CloudSwitch {
  path(): string;
  /** The saved choice that blocks it: this home's first, then the user's own home. */
  blockedBy(): string | undefined;
  set(allow: boolean): void;
}

/** On without a saved choice. A service may run under a `COTAL_HOME` of its own. A `deny` in either home holds, and so does a setting
 *  that cannot be read, so the computer's user does not have to know which home it uses. */
export function cloudSwitch(file: string): CloudSwitch {
  const path = (home = homeCotalDir()) => join(home, "daemon", file);
  const allowedIn = (home: string): boolean => {
    try {
      if (!realDirNoSymlink(home, "daemon")) return true;
      const bytes = readLocalRecordSource(path(home), 1024, true);
      if (bytes === undefined) return true;
      const saved = JSON.parse(bytes.toString("utf8"));
      return saved?.v === 1 && saved.allow === true && Object.keys(saved).length === 2;
    } catch { return false; }
  };
  return {
    path: () => path(),
    blockedBy: () => {
      const home = [homeCotalDir(), userCotalDir()].find((dir) => !allowedIn(dir));
      return home === undefined ? undefined : path(home);
    },
    set(allow) {
      prepareCotalHomeForWrite();
      ensureDirNoSymlink(homeCotalDir(), "daemon");
      writeSecretFileAtomic(path(), `${JSON.stringify({ v: 1, allow })}\n`);
    },
  };
}
