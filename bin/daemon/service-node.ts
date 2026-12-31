import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { mkSecretDir } from "@cotal-ai/core";
import { CommandFailure } from "@cotal-ai/workspace";
import { checkDir } from "./endpoint.js";

const SELF = "/proc/self/exe";
const store = (state: string) => join(state, "service-node");
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

export function linuxServiceNodePath(state: string, program = SELF): string {
  return join(store(state), `${digest(program)}-node`);
}

export function isLinuxServiceNode(state: string, path: string): boolean {
  return dirname(path) === store(state) && /^[a-f0-9]{64}-node$/.test(basename(path));
}

/** A Node that the system looks after: root's file below /usr, by a path below /usr. The distribution updates it there, and a copy wouldn't get that. */
export function systemNode(node: string): boolean {
  const file = realpathSync(node);
  return node.startsWith("/usr/") && file.startsWith("/usr/") && statSync(file).uid === 0;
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

/** The step that helps with a Node that can't run by itself. */
export const OTHER_SERVICE_NODE = "Put a Node.js from https://nodejs.org or from your system's packages first on PATH, not one from conda";

export interface ServiceNodeProblem {
  readonly said: string;
  /** False when the copy only didn't answer in time, as on a very busy computer. That keeps a new copy out, and says nothing against one that is in use. */
  readonly sure: boolean;
}

const askVersion = (path: string, timeout: number) => spawnSync(path, ["--version"], { cwd: "/", env: {}, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, killSignal: "SIGKILL", windowsHide: true });
const namedVersion = (run: ReturnType<typeof askVersion>) => run.status === 0 ? /^v(\d+\.\d+\.\d+)/.exec(run.stdout)?.[1] : undefined;

/** The version that a Node names, or nothing when it doesn't start or doesn't answer in time. */
export function nodeVersion(path: string): string | undefined {
  return namedVersion(askVersion(path, 5_000));
}

/** Why a copy of Node doesn't run by itself, or nothing when it does. conda's Node, for one, loads libraries that lie beside the original.
 *  It runs without an environment, so the person's shell can't make the copy look better than the service manager finds it. */
export function serviceNodeProblem(path: string, timeout = 20_000, supported = (_version: string) => true): ServiceNodeProblem | undefined {
  const run = askVersion(path, timeout), version = namedVersion(run);
  if (version) return supported(version) ? undefined : { said: `This Cotal needs a newer Node.js than ${version}.`, sure: true };
  const library = /error while loading shared libraries: ([^\s:]+):/.exec(run.stderr ?? "")?.[1], code = (run.error as NodeJS.ErrnoException | undefined)?.code;
  if (library) return { said: `It needs the file ${library}, which wasn't found.`, sure: true };
  if (code === "ETIMEDOUT") return { said: `A copy of it didn't answer in ${timeout / 1000} seconds.`, sure: false };
  return { said: run.status === 0 ? "A copy of it doesn't name its version." : `A copy of it doesn't start (${code ?? run.signal ?? `exit code ${run.status}`}).`, sure: true };
}

function refuseServiceNode(problem: ServiceNodeProblem | undefined): void {
  if (problem) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `This Node.js can't run the background service. ${problem.said} The background service was not changed.`, { remedy: `${OTHER_SERVICE_NODE}, then run the command again.` });
}

/** Publish from the running inode, or from another opened program. A previous unit or live child may still use any published copy. */
export function retainLinuxServiceNode(state: string, path: string, problemOf: (copy: string) => ServiceNodeProblem | undefined = serviceNodeProblem, program = SELF): void {
  checkDir(state);
  if (realpathSync(state) !== state || !isLinuxServiceNode(state, path)) throw new Error("the retained service Node needs a canonical daemon directory");
  const first = !existsSync(store(state));
  mkSecretDir(store(state));
  let kept = true;
  try { verifyLinuxServiceNode(state, path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; kept = false; }
  if (kept) {
    const problem = problemOf(path);
    return refuseServiceNode(problem?.sure ? problem : undefined);
  }
  const staging = mkdtempSync(join(store(state), ".node-"));
  try {
    const candidate = join(staging, "node");
    copyFileSync(program, candidate, constants.COPYFILE_EXCL);
    chmodSync(candidate, 0o700);
    if (digest(candidate) !== basename(path).slice(0, 64)) throw new Error("the copied service Node differs from the program it was made of");
    const fd = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    refuseServiceNode(problemOf(candidate));
    try { linkSync(candidate, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally {
    rmSync(staging, { recursive: true, force: true });
    // Only an empty folder goes, so one that has a copy by now stays.
    if (first) try { rmdirSync(store(state)); } catch {}
  }
  verifyLinuxServiceNode(state, path);
  const dir = openSync(store(state), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(dir); } finally { closeSync(dir); }
}
