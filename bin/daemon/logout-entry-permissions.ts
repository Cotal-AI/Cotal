import { chmodSync, closeSync, constants as fsConstants, fchmodSync, fstatSync, lstatSync, openSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

function verifyAncestorsInsideHome(resolvedHome: string, resolvedTarget: string): boolean {
  const rel = relative(resolvedHome, resolvedTarget);
  if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) return false;
  const uid = process.platform !== "win32" && typeof process.getuid === "function" ? process.getuid() : undefined;
  const chain: string[] = [resolvedHome];
  if (rel) {
    let cur = resolvedHome;
    for (const part of rel.split(/[\\/]+/).filter(Boolean)) {
      cur = join(cur, part);
      chain.push(cur);
    }
  }
  for (let i = 0; i < chain.length - 1; i++) {
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(chain[i]!); } catch { return false; }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (uid !== undefined && st.uid !== uid) return false;
  }
  return true;
}

const LINUX_O_PATH = 0x200000;
const DARWIN_O_SYMLINK = 0x200000;
const DARWIN_O_EVTONLY = 0x8000;

export function canFixOwnedEntryModeOnPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux" || platform === "darwin";
}

export function fixSingleOwnedEntryMode(
  home: string,
  targetPath: string,
  addBits: number,
  expectDir: boolean,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!canFixOwnedEntryModeOnPlatform(platform)) return false;
  const resolvedHome = resolve(home);
  const resolvedTarget = resolve(targetPath);
  if (!verifyAncestorsInsideHome(resolvedHome, resolvedTarget)) return false;
  const uid = platform !== "win32" && typeof process.getuid === "function" ? process.getuid() : undefined;
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(resolvedTarget);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) return false;
  if (expectDir ? !st.isDirectory() : !st.isFile()) return false;
  if (uid !== undefined && st.uid !== uid) return false;
  const newMode = (st.mode & 0o777) | (addBits & 0o700);
  if (platform === "linux") {
    let fd: number;
    try {
      fd = openSync(resolvedTarget, LINUX_O_PATH | (fsConstants.O_NOFOLLOW ?? 0));
    } catch {
      return false;
    }
    try {
      const fst = fstatSync(fd);
      if (fst.isSymbolicLink() || fst.dev !== st.dev || fst.ino !== st.ino) return false;
      if (expectDir ? !fst.isDirectory() : !fst.isFile()) return false;
      if (uid !== undefined && fst.uid !== uid) return false;
      chmodSync(`/proc/self/fd/${fd}`, newMode);
      return true;
    } catch {
      return false;
    } finally {
      closeSync(fd);
    }
  }
  if (platform === "darwin") {
    let fd: number | undefined;
    try {
      fd = openSync(resolvedTarget, DARWIN_O_SYMLINK | DARWIN_O_EVTONLY);
    } catch {
      try {
        fd = openSync(resolvedTarget, DARWIN_O_SYMLINK | (fsConstants.O_RDONLY ?? 0));
      } catch {}
    }
    if (fd !== undefined) {
      try {
        const fst = fstatSync(fd);
        if (fst.isSymbolicLink() || fst.dev !== st.dev || fst.ino !== st.ino) return false;
        if (expectDir ? !fst.isDirectory() : !fst.isFile()) return false;
        if (uid !== undefined && fst.uid !== uid) return false;
        fchmodSync(fd, newMode);
        return true;
      } catch {
        return false;
      } finally {
        closeSync(fd);
      }
    }
  }
  return false;
}
