import { join } from "node:path";
import { ensureDirNoSymlink, realDirNoSymlink, writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir, userCotalDir } from "./cotal-home.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { prepareCotalHomeForWrite } from "./protected-records.js";

export const SKILLS_FROM_CLOUD_NOTICE = "By default your signed-in client can add and change skills for your agents on this computer; run `cotal host skills deny` here to block adding and changing.";

const file = "skills-from-cloud.json";
export const skillsConsentPath = () => join(homeCotalDir(), "daemon", file);

function allowedIn(home: string): boolean {
  try {
    if (!realDirNoSymlink(home, "daemon")) return true;
    const bytes = readLocalRecordSource(join(home, "daemon", file), 1024, true);
    if (bytes === undefined) return true;
    const saved = JSON.parse(bytes.toString("utf8"));
    return saved?.v === 1 && saved.allow === true && Object.keys(saved).length === 2;
  } catch { return false; }
}

/** A Manager may run under a `COTAL_HOME` of its own. A `deny` in either home holds, and so does a setting that cannot
 *  be read, so the computer's user does not have to know which home a Manager uses. */
export function skillsConsent(): boolean {
  return skillsBlockedBy() === undefined;
}

/** The saved choice that blocks changes: this home's first, then the user's own home. */
export function skillsBlockedBy(): string | undefined {
  const home = [homeCotalDir(), userCotalDir()].find((dir) => !allowedIn(dir));
  return home === undefined ? undefined : join(home, "daemon", file);
}

export function setSkillsConsent(allow: boolean): void {
  prepareCotalHomeForWrite();
  ensureDirNoSymlink(homeCotalDir(), "daemon");
  writeSecretFileAtomic(skillsConsentPath(), `${JSON.stringify({ v: 1, allow })}\n`);
}
