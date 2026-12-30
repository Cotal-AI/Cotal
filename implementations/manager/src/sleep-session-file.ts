import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { macAccessListGap, realDirNoSymlink } from "@cotal-ai/core";
import { openFolderWriterGap } from "@cotal-ai/workspace";

const CLAUDE_FOLDER_UNREADABLE = "its Claude project folder could not be checked for other writers";

/** Check the canonical checkpoint folder itself, without following a replacement link. On macOS the folder and the file must have no access list. */
export function claudeSleepFolderRefusal(path: string | undefined): string | undefined {
  if (path === undefined) return CLAUDE_FOLDER_UNREADABLE;
  try {
    const fd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const gap = openFolderWriterGap(fd);
      if (gap !== undefined) return `its Claude project folder ${gap}`;
      const listed = macAccessListGap([dirname(path), path]);
      return listed && `its ${listed.path === path ? "conversation file" : "Claude project folder"} ${listed.reason}`;
    } finally { closeSync(fd); }
  } catch { return CLAUDE_FOLDER_UNREADABLE; }
}

/** Resolve the existing directory prefix at sleep, leaving the file itself for the no-link check. */
export function canonicalSleepSessionFile(path: string): string | undefined {
  if (!isAbsolute(path) || path !== resolve(path) || path.includes("\0")) return undefined;
  try {
    let parent = dirname(path);
    while (!lstatSync(parent, { throwIfNoEntry: false })) {
      const higher = dirname(parent);
      if (higher === parent) return undefined;
      parent = higher;
    }
    return join(realpathSync.native(parent), relative(parent, path));
  } catch {
    return undefined;
  }
}

/** An absent component proves absence; an unreadable path, link or non-file proves nothing. */
export function inspectSleepSessionFile(path: string, hash = false):
  { state: "missing" | "unknown" } | { state: "present"; digest?: string } {
  if (!isAbsolute(path) || path !== resolve(path) || path.includes("\0")) return { state: "unknown" };
  const { root } = parse(path);
  try {
    const parents = dirname(path).slice(root.length).split(sep).filter(Boolean);
    if (realDirNoSymlink(root, ...parents) === null) return { state: "missing" };
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) return { state: "missing" };
    if (!file.isFile() || file.nlink !== 1) return { state: "unknown" };
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(path, flags);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== file.dev || opened.ino !== file.ino)
        return { state: "unknown" };
      return { state: "present", ...(hash ? { digest: createHash("sha256").update(readFileSync(fd)).digest("hex") } : {}) };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { state: "unknown" };
  }
}
