/**
 * The entry OpenCode loads from the folder `cotal setup` writes for chats the person opens. It holds
 * no plugin code and imports nothing from Cotal, so its bytes stay the same across releases; the
 * plugin itself lives in `current/`.
 *
 * OpenCode v2 watches a configured plugin folder and reloads the plugin when a file its entry
 * imports changes (its core's `config/plugin/source.ts` and `plugin.ts`). So an update never
 * rewrites `current/` while a server holds it: `cotal update` stages the new plugin in `next/`,
 * which nothing imports, and this entry promotes it to `current/` the first time a server process
 * loads the plugin, before anything from `current/` is imported. A later load in the same process,
 * such as another location's or a reload, finds the plugin already held and promotes nothing.
 *
 * While the server runs, `loaded.json` names its pid, so `cotal update` leaves `current/` alone.
 */
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const guard = globalThis as { __cotalOpencodeLoader?: Promise<unknown> };

/** Promote a staged `next/` to `current/`, keeping the old one until the new one is in place. */
export function promote(dir: string): void {
  const next = join(dir, "next");
  if (!existsSync(join(next, "release"))) return;
  const current = join(dir, "current");
  const old = join(dir, `current.old.${process.pid}`);
  rmSync(old, { recursive: true, force: true });
  if (existsSync(current)) renameSync(current, old);
  renameSync(next, current);
  rmSync(old, { recursive: true, force: true });
}

/** Load the plugin from `dir` once per process, promoting a staged update first. */
export function loadPlugin(dir: string): Promise<unknown> {
  return guard.__cotalOpencodeLoader ??= (async () => {
    promote(dir);
    writeFileSync(join(dir, "loaded.json"), `${JSON.stringify({ pid: process.pid })}\n`);
    return import(pathToFileURL(join(dir, "current", "plugin.js")).href);
  })();
}

type Definition = { default: { setup: (ctx: unknown) => unknown } };

/** The plugin definition OpenCode loads from `dir`: its setup loads the real plugin and runs it. */
export function loaderDefinition(dir: string) {
  return {
    id: "cotal",
    setup: async (ctx: unknown) => ((await loadPlugin(dir)) as Definition).default.setup(ctx),
  };
}
