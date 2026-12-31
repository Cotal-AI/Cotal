import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hardenPrivate } from "@cotal-ai/core/secret-fs";

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** Copy the installed Windows binding into a new folder that only this account can use, so a process can
 *  map the copy and leave the installed tree free for npm to replace. The installed bytes must match the
 *  `sha256` of the build receipt beside them, and the copy must read back the same. The receipt shows the
 *  file is not corrupted. It sits in the same tree, so it adds no trust that loading the file in place did
 *  not already have. Any failure throws and the caller must not load the installed file instead. */
export function copyVerifiedBinding(installed: string, parent: string): string {
  const stop = (why: string): never => { throw new Error(`The Windows update stopped: ${why}. Reinstall cotal-ai, then run \`cotal update --self\` again.`); };
  let bytes: Buffer, expected: unknown;
  try {
    bytes = readFileSync(installed);
    expected = (JSON.parse(readFileSync(join(dirname(installed), "build.json"), "utf8")) as { sha256?: unknown }).sha256;
  } catch (cause) { return stop(`could not read the installed identity helper or its build receipt (${(cause as Error).message})`); }
  if (typeof expected !== "string" || sha256(bytes) !== expected) return stop("the installed identity helper does not match its build receipt");
  let folder: string;
  try {
    folder = mkdtempSync(join(parent, ".binding-"));
    hardenPrivate(folder, "dir");
  } catch (cause) { return stop(`could not make a private folder for the identity helper (${(cause as Error).message})`); }
  const copy = join(folder, basename(installed));
  try {
    writeFileSync(copy, bytes, { flag: "wx", mode: 0o600 });
    if (sha256(readFileSync(copy)) !== expected) return stop("the private copy of the identity helper differs from the installed file");
  } catch (cause) { return stop(`could not write the private copy of the identity helper (${(cause as Error).message})`); }
  return copy;
}
