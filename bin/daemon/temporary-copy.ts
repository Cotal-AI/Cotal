/** One definition of a temporary copy of Cotal, shared by setup's refusal and Repair, so they can't disagree. */
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { daemonArgv } from "@cotal-ai/cli/self-exec";
import { CommandFailure } from "@cotal-ai/workspace";

/** A mounted file system: where it is mounted and whether it is mounted read-only. */
export interface Mount { readonly at: string; readonly readOnly: boolean }

/** macOS `mount` lines: `/dev/disk4s1 on /Volumes/Cotal (hfs, local, read-only, mounted by ada)`. */
export function parseDarwinMounts(text: string): Mount[] {
  return text.split("\n").flatMap((line) => {
    const match = /^.+? on (\/.*) \(([^()]*)\)$/.exec(line.trim());
    if (!match) return [];
    const flags = match[2]!.split(",").map((flag) => flag.trim());
    // The sealed system volume is mounted read-only, but nothing installable lives on it:
    // /Applications and the account's folders reach the writable Data volume through firmlinks.
    const sealedRoot = match[1] === "/" || flags.includes("sealed");
    return [{ at: match[1]!, readOnly: flags.includes("read-only") && !sealedRoot }];
  });
}

/** This Mac's mounts. Disk images and App Translocation exist only on macOS, so elsewhere there are none, and a
 *  read-only container root never makes a copy temporary. If `mount` can't be read, none counts as read-only, so
 *  nothing is called temporary on a guess. */
export function readMounts(platform: NodeJS.Platform = process.platform): Mount[] {
  if (platform !== "darwin") return [];
  try { return parseDarwinMounts(execFileSync("/sbin/mount", [], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true })); }
  catch { return []; }
}

/** The mount that holds `path`: the longest mount point it sits inside. Mac paths are POSIX. */
function mountOf(path: string, mounts: readonly Mount[]): Mount | undefined {
  const inside = (root: string) => root === "/" || path === root || path.startsWith(root.endsWith("/") ? root : root + "/");
  return mounts.filter((mount) => inside(mount.at)).sort((a, b) => b.at.length - a.at.length)[0];
}

/** A copy of Cotal that will not be there later: under App Translocation, or on a read-only volume such as a
 *  mounted disk image. Read-only comes from the volume's mount, not from whether this user can write the folder,
 *  so an admin-installed /Applications copy is ordinary. Downloads and a writable external disk are ordinary too. */
export function temporaryCopy(entry: string, mounts: readonly Mount[] = readMounts()): boolean {
  let real = entry;
  try { real = realpathSync.native(entry); } catch { /* gone: judge the recorded path */ }
  if ([entry, real].some((path) => path.split(/[\\/]/).includes("AppTranslocation"))) return true;
  return mountOf(real, mounts)?.readOnly === true;
}

/** The app's packaged runtime, not a terminal install: only the app can be moved to Applications. */
export function appCopy(entry: string): boolean {
  return existsSync(join(dirname(dirname(entry)), "desktop-runtime.json"));
}

/** A copy of the app that can't keep running from where it is. A terminal install is left as on main
 *  wherever it is: it has no app to move, and a CLI on a disk that stays mounted is durable. */
export function temporaryAppCopy(entry: string, mounts?: readonly Mount[]): boolean {
  return appCopy(entry) && temporaryCopy(entry, mounts);
}

/** Refuse a NEW background service registration from a temporary app copy, before anything is written
 *  or stopped. Updating or repairing an already-registered service never calls this, so it completes as
 *  on main wherever this copy is. */
export function refuseTemporaryRegistration(entry: string, mounts?: readonly Mount[]): void {
  if (!temporaryAppCopy(entry, mounts)) return;
  throw new CommandFailure("refused", "CONFLICT", "this copy is on a disk image or in an App Translocation folder, so its background service was not registered", {
    remedy: "Move Cotal to Applications, then set it up from there.",
    native: { code: "TRANSIENT_LOCATION" },
  });
}

/** This installation's own entry, the program a new registration would name. */
function ownEntry(): string | undefined {
  const entry = daemonArgv().at(-1);
  return entry && isAbsolute(entry) ? entry : undefined;
}

/** This copy of the app can't keep running from where it is (`temporaryAppCopy`). */
export function thisCopyTemporary(): boolean {
  const entry = ownEntry();
  return entry !== undefined && temporaryAppCopy(entry);
}

/** A new registration, or a takeover of a working service, names this CLI's entry; refuse it from a
 *  temporary copy before anything is written or stopped, so a takeover never stops a working service
 *  only to be refused. Updating or repairing a recorded service never comes here. */
export function refuseTemporaryEntry(): void {
  const entry = ownEntry();
  if (entry) refuseTemporaryRegistration(entry);
}
