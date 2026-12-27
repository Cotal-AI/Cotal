import { resolve, toNamespacedPath } from "node:path";
import { mkSecretDir } from "@cotal-ai/core";
import { installedBindingMayLoad, win32ProcessBinding } from "./win32-process.js";
import type { WindowsSecurity } from "./windows-writer-gap.js";

const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
const FILE_ALL_ACCESS = 0x001f01ff;
const FILES_AND_FOLDERS = 0x3;

/** Whether a folder has the very access list that core's `hardenPrivate` gives one: `self`, the system and administrators, each with every
 *  right and passed on to files and folders, nobody else, and nothing taken on from the folder above. An owner can change the list, so it
 *  has to be one of the three. A link, a list that says more or less, or a reader that leaves something out is a no. */
export function exactlyPrivateDir({ directory, reparse, owner, inherits, dacl }: WindowsSecurity, self: string): boolean {
  const all = [...new Set([self, SYSTEM, ADMINISTRATORS])];
  return directory === true && reparse === false && inherits === false && all.includes(owner) && dacl !== null && dacl.length === all.length
    && all.every(sid => dacl.some(ace => ace.sid === sid && ace.type === 0 && ace.mask === FILE_ALL_ACCESS && ace.flags === FILES_AND_FOLDERS));
}

let looksFirst = false;

/** Let {@link keepPrivateDir} look at a folder before it sets the access list, in this process and on Windows only. The look loads the
 *  installed native reader, and Windows keeps that file in use until the process ends. So a process that may replace its own installation
 *  doesn't ask for it. */
export function lookBeforeHardening(): void { looksFirst = process.platform === "win32"; }

/** Core's `mkSecretDir` for a folder that is written to often, like the Cotal home. On Windows every setting of the access list writes the
 *  list of everything below the folder again, while the process stands still. After {@link lookBeforeHardening} a folder that already has
 *  exactly that list is left as it is. Anything that was moved into it then keeps the list it came with, so what has to be private is
 *  protected by itself, as core's `writeSecretFile` does. */
export function keepPrivateDir(path: string): void {
  if (!looksFirst || !alreadyPrivate(path)) mkSecretDir(path);
}

function alreadyPrivate(path: string): boolean {
  // An empty path means no folder, and must not become the one the process works in.
  if (!path || !installedBindingMayLoad()) return false;
  try {
    const native = win32ProcessBinding();
    return exactlyPrivateDir(native.securityInfo(toNamespacedPath(resolve(path))), native.userSid());
  } catch { return false; /* It isn't there or can't be read: mkSecretDir makes it private or says what is in the way. */ }
}
