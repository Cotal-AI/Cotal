import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { mkSecretDir } from "@cotal-ai/core";
import { homeCotalDir } from "./cotal-home.js";
import { privateWindowsHostedDirectories } from "./execution-identity.js";
import { localWriterGapWin32 } from "./windows-writer-check.js";

/** Cotal could not make or trust the private Node of a person's chats. A setup that meets it stops before it writes anything, and a
 *  refresh is deferred: neither falls back to the app's own Node, which would stop the app's next update without saying so. */
export class ChatNodeRefused extends Error {
  override readonly name = "ChatNodeRefused";
}

/** The Node that keeps a person's chats connected, when it must not be `node`, the one that runs the CLI `entry`.
 *
 *  Windows can't replace a running program, so a chat on the desktop app's own `node.exe` stops every update of the app.
 *  Chats get a private copy of that file, beside the private copies Managers run, which the app's installer leaves alone.
 *  A copy is never changed or removed, because a chat's setup may still name it. Undefined only for an installation that is
 *  not the desktop app on Windows. Throws {@link ChatNodeRefused} when the app's Node or the copy can't be trusted. */
export function chatNode(node: string, entry: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  const runtime = dirname(dirname(entry)), source = join(dirname(runtime), "node.exe");
  if (!existsSync(join(runtime, "desktop-runtime.json")) || !existsSync(source) || realpathSync.native(node) !== realpathSync.native(source)) return undefined;
  try { return privateCopy(source); }
  catch (error) {
    throw new ChatNodeRefused(`Cotal can't keep a private copy of ${source} for your chats: ${error instanceof Error ? error.message : String(error)}. Your chats' setup was not changed. Fix that, then set up your chats again or run \`cotal update\`.`, { cause: error });
  }
}

function privateCopy(source: string): string {
  const hash = ownFileHash(source);
  const daemon = join(realpathSync.native(homeCotalDir()), "daemon"), copies = join(daemon, "mr"), store = join(copies, "chat-node");
  for (const folder of [daemon, copies, store]) if (!existsSync(folder)) mkSecretDir(folder);
  const folder = join(store, hash.slice(0, 24)), copy = join(folder, "cotal-node.exe");
  if (!privateWindowsHostedDirectories([daemon, copies, store])) throw new Error(`another account can use ${store}, so Cotal did not put a private Node there`);
  if (!existsSync(folder)) {
    const staging = mkdtempSync(join(store, ".copy-"));
    try {
      mkSecretDir(staging);
      const staged = join(staging, "cotal-node.exe");
      copyFileSync(source, staged);
      if (ownFileHash(staged) !== hash) throw new Error(`${source} changed while Cotal copied it`);
      try { renameSync(staging, folder); }
      catch (error) { if (!existsSync(folder)) throw error; } // Another setup published the same copy first.
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }
  if (!privateWindowsHostedDirectories([folder]) || ownFileHash(copy) !== hash)
    throw new Error(`${copy} is not the Node this Cotal app installed, and was left as it is`);
  return copy;
}

/** The content hash of a regular file that has one name and that no other account can write. */
function ownFileHash(path: string): string {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1) throw new Error(`${path} is not a regular file with one name`);
  const gap = localWriterGapWin32(path, true);
  if (gap) throw new Error(`${gap.path} ${gap.reason}, so another account could change it`);
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
