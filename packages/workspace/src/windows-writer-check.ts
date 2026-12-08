/** Read a path and every folder above it through the shipped Windows binding, and say whether
 *  another local account could write or replace it. Windows only; elsewhere use localWriterGap. */
import { dirname, resolve, toNamespacedPath } from "node:path";
import { readWindowsBinding, type Win32ProcessBinding } from "./win32-process.js";
import { windowsWriterGap, type WindowsSecurity } from "./windows-writer-gap.js";

/** Why another local account could write or replace `path` on Windows, or undefined when none can.
 *  The entry is read without following a link, then each folder above it up to the drive or share
 *  root, and the chain is judged by {@link windowsWriterGap}, whose doc lists what it does not
 *  cover. An entry that cannot be read is a gap: the caller refuses on doubt. A binding that cannot
 *  be loaded throws its own error, which tells the person to reinstall. */
export function localWriterGapWin32(path: string, requireEntryOwner = false): { path: string; reason: string } | undefined {
  return localWriterGapBatchWin32([{ path, link: false }], requireEntryOwner);
}

/** Use one native query for a batch of entries, sharing descriptor reads of their common ancestors. */
export function localWriterGapBatchWin32(entries: readonly { path: string; link: boolean }[], requireEntryOwner = false): { path: string; reason: string } | undefined {
  const chains = entries.map(({ path }) => parentChain(path));
  const paths = [...new Set(chains.flat())];
  const { security, self } = readWindowsBinding((binding, paths) => {
    const security = [];
    for (const path of paths) {
      try { security.push(binding.securityInfo(path)); }
      catch { security.push(null); }
    }
    let self;
    try { self = binding.userSid(); } catch { /* Account ownership cannot be checked. */ }
    return { security, self };
  }, paths.map(path => toNamespacedPath(path)));
  const descriptors = new Map(paths.map((path, i) => [path, security[i]]));
  for (const [i, paths] of chains.entries()) {
    const chain = [];
    for (const [depth, path] of paths.entries()) {
      const descriptor = descriptors.get(path);
      if (!descriptor) return { path, reason: "could not be read" };
      // Copy the link entry without traversing it, but still check its owner and ACL.
      chain.push({ path, security: depth === 0 && entries[i]!.link ? { ...descriptor, reparse: false } : descriptor });
    }
    if (!self) return { path: paths[0]!, reason: "could not read this account" };
    const gap = windowsWriterGap(chain, self, requireEntryOwner);
    if (gap) return gap;
  }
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
