import { lstatSync } from "node:fs";
import { shellPath } from "./local-record-source.js";

/** Why the `seed` folder of a connector set keeps that set, or nothing. Only this account gets through the private folder
 *  above it, so it doesn't matter that others may read here, as they may in a copy of an older folder. Others who may
 *  write could fake or hide the marks of a writer. `strict` refuses whatever is no folder of this account, and decides
 *  alone on Windows. */
export function seedFolderReason(seed: string, strict: (path: string) => void): string | undefined {
  const stat = lstatSync(seed, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (process.platform === "win32" || !stat.isDirectory() || stat.uid !== process.getuid?.()) { strict(seed); return undefined; }
  return stat.mode & 0o022 ? `others can write to ${seed}; \`chmod go-w ${shellPath(seed)}\` closes it for them` : undefined;
}
