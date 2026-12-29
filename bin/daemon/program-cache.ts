/** The folder of Node's compile cache for this version of `cotal`. Only the background service makes it; every other start looks at it first
 *  and uses it or not (../compile-cache.ts). */
import { lstat, mkdir, readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { hardenPrivateAsync } from "@cotal-ai/core";
import { onlyThisAccount, programCache } from "../compile-cache.js";

/** This version and the two before it. Another copy of Cotal, or the one that an update goes back to, can be one of them. */
const KEPT = 3;

/** Make the folder of this version ready, and remove those of versions that are gone. The service runs on without it. */
export async function keepProgramCache(log: (line: string) => void): Promise<void> {
  const cache = programCache();
  if (!cache) return;
  try {
    for (const folder of [cache.shared, cache.own]) {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      // On Windows the Claude Code connector may have made the shared one, and a mode says nothing there.
      if (process.platform === "win32" && (await lstat(folder)).isDirectory()) await hardenPrivateAsync(folder, "dir", 10_000);
    }
    if (!onlyThisAccount(cache)) throw new Error(`others may be able to write to ${cache.own}`);
    await dropOlder(cache.shared, cache.own);
  } catch (error) {
    log(`daemon: the compile cache of cotal isn't ready, so commands may start slower: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function dropOlder(shared: string, own: string): Promise<void> {
  const older: { path: string; at: number }[] = [];
  for (const name of await readdir(shared)) {
    const path = join(shared, name);
    // Everything else in there belongs to somebody else.
    if (!/^cotal-\d/.test(name) || path === own) continue;
    const info = await lstat(path);
    if (info.isDirectory()) older.push({ path, at: info.mtimeMs });
  }
  older.sort((a, b) => b.at - a.at);
  // What doesn't look as Node leaves it stays, and its folder with it.
  for (const { path } of older.slice(KEPT - 1)) await dropCache(path).catch(() => undefined);
}

/** Node keeps a folder of plain files for each runtime. No link is followed. */
async function dropCache(cache: string): Promise<void> {
  for (const runtime of await readdir(cache)) {
    const folder = join(cache, runtime);
    if (!(await lstat(folder)).isDirectory()) continue;
    for (const name of await readdir(folder)) {
      const file = join(folder, name);
      if ((await lstat(file)).isFile()) await unlink(file);
    }
    await rmdir(folder);
  }
  await rmdir(cache);
}
