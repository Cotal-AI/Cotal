import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";

// How Cotal looks into the folder of a desktop app that has a program of its own for agents.

/** Something in the app's folder that could not be read. It ends the search. */
export class Unread extends Error {}

/** `read(path)`, or `otherwise` where nothing is there or the read fails with `also`. */
export function reading<T>(path: string, read: (path: string) => T, otherwise: T, also?: string): T {
  try { return read(path); }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR" || code !== undefined && code === also) return otherwise;
    throw new Unread(`${path} can't be read (${code ?? "unknown error"})`);
  }
}
export const names = (folder: string): string[] => reading<string[]>(folder, path => readdirSync(path), []);
export const isFile = (path: string): boolean => reading(path, file => statSync(file).isFile(), false);
/** EACCES on a file that could be looked at says that this account may not run it. */
export const runnable = (path: string): boolean => isFile(path) && reading(path, file => { accessSync(file, constants.X_OK); return true; }, false, "EACCES");

/** Whether `file` is in `folder`, whatever links lead to either of them. */
export function within(file: string, folder: string): boolean {
  const [program, store] = [file, folder].map(path => reading<string | undefined>(path, found => realpathSync.native(found), undefined))
    .map(path => process.platform === "win32" ? path?.toLowerCase() : path);
  return program !== undefined && store !== undefined && program.startsWith(store + sep);
}

/** The program that `find` gives, or what kept it from telling. */
export function searched(find: () => string | undefined): { executable?: string; unread?: string } {
  try {
    const executable = find();
    return executable ? { executable } : {};
  } catch (error) {
    if (!(error instanceof Unread)) throw error;
    return { unread: error.message };
  }
}

/** Whether a program is an app's own. `unread` is what kept Cotal from telling, so it may be. */
export type Owned = boolean | { readonly unread: string };

/** Whether `program` is in one of `folders`. */
export function inAny(program: string, folders: readonly string[]): Owned {
  let unread: string | undefined;
  for (const folder of folders) {
    try { if (within(program, folder)) return true; }
    catch (error) { if (!(error instanceof Unread)) throw error; unread ??= error.message; }
  }
  return unread === undefined ? false : { unread };
}
