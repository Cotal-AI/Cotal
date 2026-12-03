/** Read a path and every folder above it through the shipped Windows binding, and say whether
 *  another local account could write or replace it. Windows only; elsewhere use localWriterGap. */
import { dirname, resolve } from "node:path";
import { readWindowsBinding, type Win32ProcessBinding } from "./win32-process.js";
import { windowsWriterGap, type WindowsSecurity } from "./windows-writer-gap.js";

/** Why another local account could write or replace `path` on Windows, or undefined when none can.
 *  The entry is read without following a link, then each folder above it up to the drive or share
 *  root, and the chain is judged by {@link windowsWriterGap}, whose doc lists what it does not
 *  cover. An entry that cannot be read is a gap: the caller refuses on doubt. A binding that cannot
 *  be loaded throws its own error, which tells the person to reinstall. */
export function localWriterGapWin32(path: string): { path: string; reason: string } | undefined {
  const paths = parentChain(path);
  const { chain, self } = readWindowsBinding((binding, paths) => {
    const chain = [];
    for (const path of paths) {
      try { chain.push({ path, security: binding.securityInfo(path) }); }
      catch { break; }
    }
    let self;
    try { self = binding.userSid(); } catch { /* Account ownership cannot be checked. */ }
    return { chain, self };
  }, paths);
  if (chain.length !== paths.length) return { path: paths[chain.length]!, reason: "could not be read" };
  if (!self) return { path: paths[0]!, reason: "could not read this account" };
  return windowsWriterGap(chain, self);
}

/** The walk behind {@link localWriterGapWin32}, with the reader and this account's SID passed in.
 *  Not exported from the package; the smoke drives it with recorded descriptors. */
export function writerGapThrough(path: string, read: (path: string) => WindowsSecurity, self: Win32ProcessBinding["userSid"]): { path: string; reason: string } | undefined {
  const chain: { path: string; security: WindowsSecurity }[] = [];
  for (const at of parentChain(path)) {
    try { chain.push({ path: at, security: read(at) }); }
    catch { return { path: at, reason: "could not be read" }; }
  }
  let sid: string;
  try { sid = self(); } catch { return { path: chain[0]!.path, reason: "could not read this account" }; }
  return windowsWriterGap(chain, sid);
}

function parentChain(path: string): string[] {
  const paths = [resolve(path)];
  for (let at = paths[0]!; dirname(at) !== at; at = dirname(at)) paths.push(dirname(at));
  return paths;
}
