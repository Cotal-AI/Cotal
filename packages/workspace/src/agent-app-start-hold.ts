/** While Cotal signs an agent app out on this computer, Cotal starts no agent of the account that uses it (SPEC 13.22). The hold is a
 *  lock of the process that signs out. It ends with the sign-out, with that process and after a limited time, so a sign-out that stops or
 *  hangs never leaves it standing. */
import { join } from "node:path";
import { acquireLock, ensureDirNoSymlink, inspectLock } from "@cotal-ai/core";
import { userCotalDir } from "./cotal-home.js";
import { keepPrivateDir } from "./private-dir.js";

export const APP_START_HOLD_MS = 10 * 60_000;

/** Every Manager of the account and every start in a terminal looks here, whatever its `COTAL_HOME` is. */
const holdFile = (app: string): string => join(userCotalDir(), "daemon", `agent-app-${app === "claude-code" ? "claude" : app}.starts-held`);

/** Refuse new agents of this app until the returned function runs. It throws while another process holds them. */
export function holdAppStarts(app: string): () => void {
  // Where the service runs under a `COTAL_HOME` of its own, the user's own Cotal folder may not be there yet.
  keepPrivateDir(userCotalDir());
  ensureDirNoSymlink(userCotalDir(), "daemon");
  const held = acquireLock(holdFile(app), { waitMs: 0, label: "agent app sign-out" });
  return () => { held.release(); };
}

/** Whether the app is being signed out right now. A file there that is no lock, or that can't be read, holds nothing: no sign-out could
 *  have taken it. */
export function appStartsHeld(app: string, now = Date.now()): boolean {
  try {
    const held = inspectLock(holdFile(app));
    return held.state === "active" && Math.abs(now - held.owner.ts) < APP_START_HOLD_MS;
  } catch { return false; }
}

/** Why an agent of this app can't start right now. Nothing where it can. */
export const appStartRefusal = (app: string): string | undefined => appStartsHeld(app)
  ? `${app} is being signed out on this computer, so no agent that uses it can start right now. Try again in a moment.` : undefined;
