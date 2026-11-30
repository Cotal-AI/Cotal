/** Read a path and every folder above it through the shipped Windows binding, and say whether
 *  another local account could write or replace it. Windows only; elsewhere use localWriterGap. */
import { dirname, resolve } from "node:path";
import { win32ProcessBinding } from "./win32-process.js";
import { windowsWriterGap, type WindowsSecurity } from "./windows-writer-gap.js";

/** Why another local account could write or replace `path` on Windows, or undefined when none can.
 *  The entry is read without following a link, then each folder above it up to the drive root. Any
 *  entry that cannot be read is a gap: the caller refuses on doubt. */
export function localWriterGapWin32(path: string, read: (path: string) => WindowsSecurity = (p) => win32ProcessBinding().securityInfo(p), self?: string): { path: string; reason: string } | undefined {
  const chain: { path: string; security: WindowsSecurity }[] = [];
  let at = resolve(path);
  for (;;) {
    try { chain.push({ path: at, security: read(at) }); }
    catch { return { path: at, reason: "could not be read" }; }
    const up = dirname(at);
    if (up === at) break;
    at = up;
  }
  let sid: string;
  try { sid = self ?? win32ProcessBinding().userSid(); } catch { return { path: chain[0]!.path, reason: "could not read this account" }; }
  return windowsWriterGap(chain, sid);
}
