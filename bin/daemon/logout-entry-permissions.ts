import { chmodSync, closeSync, constants as fsConstants, fchmodSync, fstatSync, lstatSync, openSync, readdirSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

function verifyAncestorsInsideHome(resolvedHome: string, resolvedTarget: string): boolean {
  const rel = relative(resolvedHome, resolvedTarget);
  if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) return false;
  const uid = process.geteuid?.();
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

export interface FileAccessTarget {
  readonly path: string;
  readonly kind: "file" | "folder";
  readonly from: string;
  readonly to: string;
}

/** The change of one item's access, for a terminal: which item, and its access before and after. */
export function fileAccessChangeCopy({ path, kind, from, to }: FileAccessTarget): string {
  return `First give your account access again to ${path === "." ? "the Cotal folder" : `the ${kind} ${path} in the Cotal folder`}: ${from} becomes ${to}.`;
}

export type AccessBlock = { path: string; folder: boolean; bits: number };
export const accessDenied = (error: unknown) => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException)?.code ?? "");

export function sessionAccessBlock(home: string, file: string): AccessBlock {
  try { readdirSync(home); }
  catch (error) { if (accessDenied(error)) return { path: home, folder: true, bits: 0o700 }; }
  return { path: file, folder: false, bits: 0o600 };
}

export type PlannedFileAccess = {
  readonly target: FileAccessTarget;
  readonly identity: Pick<Stats, "dev" | "ino" | "uid" | "mode">;
  readonly addBits: number;
};

export function validFileAccessPath(path: unknown): path is string {
  return typeof path === "string" && (path === "." || !/[\\:\p{Cc}]/u.test(path)
    && path.split("/").every(part => !!part && part !== "." && part !== ".."));
}

export function isFileAccessTargets(value: unknown): value is FileAccessTarget[] {
  if (!Array.isArray(value) || !value.length) return false;
  const paths = new Set<string>();
  return value.every(target => {
    if (!target || typeof target !== "object" || Object.keys(target).length !== 4
      || !validFileAccessPath(target.path) || paths.has(target.path) || (target.kind !== "file" && target.kind !== "folder")
      || typeof target.from !== "string" || !/^[0-7]{4}$/.test(target.from)
      || typeof target.to !== "string" || !/^[0-7]{4}$/.test(target.to)) return false;
    paths.add(target.path);
    return true;
  });
}

export function planOwnedFileAccess(home: string, targetPath: string, addBits: number, folder: boolean): PlannedFileAccess | undefined {
  if (!canFixOwnedEntryModeOnPlatform()) return;
  const resolvedHome = resolve(home), target = resolve(targetPath);
  const path = relative(resolvedHome, target) || ".";
  if (!validFileAccessPath(path) || !verifyAncestorsInsideHome(resolvedHome, target)) return;
  let st: Stats;
  try { st = lstatSync(target); } catch { return; }
  if ((folder ? !st.isDirectory() : !st.isFile()) || st.uid !== process.geteuid?.()) return;
  const mode = st.mode & 0o7777, next = mode | addBits;
  if (mode === next) return;
  const octal = (value: number) => value.toString(8).padStart(4, "0");
  const { dev, ino, uid } = st;
  return { target: { path, kind: folder ? "folder" : "file", from: octal(mode), to: octal(next) }, identity: { dev, ino, uid, mode: st.mode }, addBits };
}

export type FileAccessResult = { kind: "logout-repair"; targets: (FileAccessTarget & { outcome: "changed" | "changed-not-confirmed" | "not-changed" })[] };

export function applyLogoutAccessPlan(home: string, plan: PlannedFileAccess[]): FileAccessResult {
  let proceed = true;
  const targets = plan.map(row => {
    const outcome = proceed ? applyOwnedFileAccess(home, row) : "not-changed";
    proceed = outcome === "changed";
    return { ...row.target, outcome };
  });
  return { kind: "logout-repair", targets };
}

export function applyOwnedFileAccess(home: string, { target, identity, addBits }: PlannedFileAccess): FileAccessResult["targets"][number]["outcome"] {
  const path = resolve(home, target.path), folder = target.kind === "folder";
  if (!fixSingleOwnedEntryMode(home, path, addBits, folder, process.platform, identity)) return "not-changed";
  try {
    const st = lstatSync(path);
    if (st.dev !== identity.dev || st.ino !== identity.ino || st.uid !== identity.uid || (st.mode & 0o7777) !== parseInt(target.to, 8)) return "changed-not-confirmed";
    if (folder) readdirSync(path);
    else {
      const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd);
        if (opened.ino !== identity.ino || opened.dev !== identity.dev || opened.uid !== identity.uid) return "changed-not-confirmed";
      }
      finally { closeSync(fd); }
    }
    return "changed";
  } catch { return "changed-not-confirmed"; }
}

export function fixSingleOwnedEntryMode(
  home: string,
  targetPath: string,
  addBits: number,
  expectDir: boolean,
  platform: NodeJS.Platform = process.platform,
  expected?: PlannedFileAccess["identity"],
): boolean {
  if (!canFixOwnedEntryModeOnPlatform(platform)) return false;
  const resolvedHome = resolve(home);
  const resolvedTarget = resolve(targetPath);
  if (!verifyAncestorsInsideHome(resolvedHome, resolvedTarget)) return false;
  const uid = process.geteuid?.();
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(resolvedTarget);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) return false;
  if (expectDir ? !st.isDirectory() : !st.isFile()) return false;
  if (uid !== undefined && st.uid !== uid) return false;
  const planned = expected ?? st;
  const matches = (opened: Stats) => opened.dev === planned.dev && opened.ino === planned.ino && opened.uid === planned.uid && opened.mode === planned.mode;
  if (!matches(st)) return false;
  const newMode = (planned.mode & 0o7777) | (addBits & 0o700);
  if (platform === "linux") {
    let fd: number;
    try {
      fd = openSync(resolvedTarget, LINUX_O_PATH | (fsConstants.O_NOFOLLOW ?? 0));
    } catch {
      return false;
    }
    try {
      const fst = fstatSync(fd);
      if (fst.isSymbolicLink() || !matches(fst) || !verifyAncestorsInsideHome(resolvedHome, resolvedTarget) || !matches(lstatSync(resolvedTarget))) return false;
      if (expectDir ? !fst.isDirectory() : !fst.isFile()) return false;
      if (uid !== undefined && fst.uid !== uid) return false;
      chmodSync(`/proc/self/fd/${fd}`, newMode);
      return true;
    } catch {
      return false;
    } finally {
      try { closeSync(fd); } catch { /* Closing cannot change whether the write happened. */ }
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
        if (fst.isSymbolicLink() || !matches(fst) || !verifyAncestorsInsideHome(resolvedHome, resolvedTarget) || !matches(lstatSync(resolvedTarget))) return false;
        if (expectDir ? !fst.isDirectory() : !fst.isFile()) return false;
        if (uid !== undefined && fst.uid !== uid) return false;
        fchmodSync(fd, newMode);
        return true;
      } catch {
        return false;
      } finally {
        try { closeSync(fd); } catch { /* Closing cannot change whether the write happened. */ }
      }
    }
  }
  return false;
}
