import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { mkSecretDir } from "@cotal-ai/core";
import { checkDir } from "./endpoint.js";

const store = (state: string) => join(state, "service-node");
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

export function linuxServiceNodePath(state: string): string {
  return join(store(state), `${digest("/proc/self/exe")}-node`);
}

export function isLinuxServiceNode(state: string, path: string): boolean {
  return dirname(path) === store(state) && /^[a-f0-9]{64}-node$/.test(basename(path));
}

/** Whether the service starts with a copy that Cotal made here. Its folder, name, owner, mode and content say so. The Node that runs this
 *  command doesn't: the person may have installed a newer one since. */
export function matchingLinuxServiceNode(state: string, path: string, checkHome = checkDir): boolean {
  if (!isLinuxServiceNode(state, path)) return false;
  verifyLinuxServiceNode(state, path, checkHome);
  return true;
}

export function verifyLinuxServiceNode(state: string, path: string, checkHome = checkDir): void {
  if (!isLinuxServiceNode(state, path) || realpathSync(state) !== state) throw new Error("the retained service Node is outside its owning daemon home");
  checkHome(state);
  checkDir(store(state));
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || (before.mode & 0o7777n) !== 0o700n || before.nlink !== 1n) {
    throw new Error("the retained service Node is not an owned private executable");
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const pinned = fstatSync(fd, { bigint: true });
    if (!pinned.isFile() || pinned.dev !== before.dev || pinned.ino !== before.ino)
      throw new Error("the retained service Node changed before verification");
    const hash = createHash("sha256").update(readFileSync(fd)).digest("hex");
    const after = lstatSync(path, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino
      || after.ctimeNs !== before.ctimeNs || hash !== basename(path).slice(0, 64))
      throw new Error("the retained service Node's identity or digest changed");
  } finally { closeSync(fd); }
}

/** Publish from the running inode. A previous unit or live child may still use any published copy. */
export function retainLinuxServiceNode(state: string, path: string): void {
  checkDir(state);
  if (realpathSync(state) !== state || !isLinuxServiceNode(state, path)) throw new Error("the retained service Node needs a canonical daemon directory");
  mkSecretDir(store(state));
  try { verifyLinuxServiceNode(state, path); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const staging = mkdtempSync(join(store(state), ".node-"));
  try {
    const candidate = join(staging, "node");
    copyFileSync("/proc/self/exe", candidate, constants.COPYFILE_EXCL);
    chmodSync(candidate, 0o700);
    if (digest(candidate) !== basename(path).slice(0, 64)) throw new Error("the copied service Node differs from the running executable");
    const fd = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    try { linkSync(candidate, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally { rmSync(staging, { recursive: true, force: true }); }
  verifyLinuxServiceNode(state, path);
  const dir = openSync(store(state), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(dir); } finally { closeSync(dir); }
}
