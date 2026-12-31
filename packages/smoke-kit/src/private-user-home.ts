/**
 * A private OS user home for a smoke suite.
 *
 * `COTAL_HOME` moves the Cotal home and nothing else. The OS user's own Cotal folder
 * (`userCotalDir()` in `@cotal-ai/workspace`: POSIX `~/.cotal`, Windows `%LOCALAPPDATA%\Cotal`)
 * follows `HOME`, `USERPROFILE` and `LOCALAPPDATA`, so a suite that signs in under `COTAL_HOME`
 * alone can write into the real user folder of the machine running it. This points all three at one
 * fresh temp folder.
 *
 * `smoke:user-home-census` requires a suite that names a sign-in writer to import this, and the
 * shard runner fails a suite that changes the real user folder whatever path made the write.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export interface PrivateUserHome {
  /** The folder `HOME`, `USERPROFILE` and `LOCALAPPDATA` now name. */
  dir: string;
  /** Put back the values this replaced and remove the folder. */
  restore: () => void;
}

/** Names the private home this helper made, so a process that inherits it keeps it. */
const MARK = "SMOKE_PRIVATE_USER_HOME";
const KEYS = ["HOME", "USERPROFILE", "LOCALAPPDATA", "COREPACK_HOME", MARK] as const;

/**
 * Point `HOME`, `USERPROFILE` and `LOCALAPPDATA` at a new temp folder.
 *
 * With no argument this sets them on this process, so in-process code and every child that inherits
 * `process.env` see the private home. Given an environment object, it sets them on that object only,
 * for a child built from its own env. The folder is removed by `restore()` or when the process exits.
 *
 * An environment that already holds a private home from this helper keeps it, and `restore()` is
 * then a no-op: a suite that runs itself again as a child shares its user folder with the parent,
 * and the parent removes it.
 *
 * `COREPACK_HOME` is pinned to the cache the original home implies when it is unset, as the shard
 * pool does, so a child `pnpm` keeps its cache instead of fetching itself again under the new home.
 */
export function privateUserHome(env: NodeJS.ProcessEnv = process.env): PrivateUserHome {
  const inherited = env[MARK];
  if (inherited !== undefined && inherited === env.HOME) return { dir: inherited, restore: () => {} };
  const dir = mkdtempSync(join(tmpdir(), "cotal-user-home-"));
  const previous = KEYS.map((key) => [key, env[key]] as const);
  env.COREPACK_HOME ??= join(env.XDG_CACHE_HOME ?? env.LOCALAPPDATA ?? join(env.HOME ?? homedir(), ".cache"), "node", "corepack");
  env.HOME = env.USERPROFILE = env.LOCALAPPDATA = env[MARK] = dir;
  const remove = (): void => rmSync(dir, { recursive: true, force: true });
  process.once("exit", remove);
  let restored = false;
  return {
    dir,
    restore: () => {
      if (restored) return;
      restored = true;
      process.off("exit", remove);
      for (const [key, value] of previous) {
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
      remove();
    },
  };
}
