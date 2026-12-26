// A desktop app that is installed for everyone lies in a folder of the system's, where a test can't make one.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

type Call = (...args: unknown[]) => unknown;

/** The folder of the ChatGPT app on this system, and the Codex in it. */
export const CHATGPT = process.platform === "darwin"
  ? { folder: "/Applications/ChatGPT.app", codex: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex" }
  : { folder: "/usr/lib/chatgpt", codex: "/usr/lib/chatgpt/resources/codex" };

/** While `run` runs, every look at `folder` finds what is at `standIn`. Only looks: nothing can be started from there. `standIn` need not
 *  exist, and then the app isn't installed. */
export async function placed<T>(folder: string, standIn: string, run: () => T | Promise<T>): Promise<T> {
  const looks = ["statSync", "accessSync", "realpathSync"] as const, before = looks.map(name => fs[name] as unknown as Call & { native?: Call });
  const led = (path: unknown, from: string, to: string) => typeof path === "string" && (path === from || path.startsWith(`${from}/`)) ? to + path.slice(from.length) : path;
  const leading = (call: Call): Call => (path, ...rest) => {
    try { return led(call(led(path, folder, standIn), ...rest), standIn, folder); }
    catch (error) { throw Object.assign(error as Error, { path }); }
  };
  const put = (name: string, value: unknown) => Object.defineProperty(fs, name, { value, configurable: true, writable: true, enumerable: true });
  looks.forEach((name, i) => put(name, Object.assign(leading(before[i]!), before[i]!.native ? { native: leading(before[i]!.native!) } : {})));
  syncBuiltinESMExports();
  try { return await run(); }
  finally {
    looks.forEach((name, i) => put(name, before[i]));
    syncBuiltinESMExports();
  }
}
