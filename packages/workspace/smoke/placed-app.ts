// A desktop app that is installed for everyone lies in a folder of the system's, where a test can't make one.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

type Call = (...args: unknown[]) => unknown;

/** The folder of the ChatGPT app on this system, and the Codex in it. */
export const CHATGPT = process.platform === "darwin"
  ? { folder: "/Applications/ChatGPT.app", codex: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex" }
  : { folder: "/usr/lib/chatgpt", codex: "/usr/lib/chatgpt/resources/codex" };

/** While `run` runs, every look at `folder` finds what is at `standIn`, and a program in it is started from there. So nothing of a real app
 *  is read or run, also on a computer that has it. `standIn` need not exist, and then the app isn't installed. */
export async function placed<T>(folder: string, standIn: string, run: () => T | Promise<T>): Promise<T> {
  const led = (path: unknown, from: string, to: string) => typeof path === "string" && (path === from || path.startsWith(`${from}/`)) ? to + path.slice(from.length) : path;
  const look = (call: Call): Call => (path, ...rest) => {
    try { return led(call(led(path, folder, standIn), ...rest), standIn, folder); }
    catch (error) { throw Object.assign(error as Error, { path }); }
  };
  const start = (call: Call): Call => (program, ...rest) => call(led(program, folder, standIn), ...rest);
  const swapped = [
    ...["statSync", "lstatSync", "accessSync", "realpathSync"].map(name => ({ module: fs as object, name, lead: look })),
    ...["spawn", "spawnSync", "execFile", "execFileSync"].map(name => ({ module: childProcess as object, name, lead: start })),
  ].map(item => ({ ...item, before: Reflect.get(item.module, item.name) as Call }));
  /** With the other forms that a function carries, such as `realpathSync.native` and the one of `execFile` that gives a promise. */
  const leading = (call: Call, lead: (call: Call) => Call): Call => {
    const made = lead(call);
    for (const key of Reflect.ownKeys(call)) {
      const form: unknown = Reflect.get(call, key);
      if (typeof form === "function") Object.defineProperty(made, key, { value: lead(form as Call) });
    }
    return made;
  };
  const put = (module: object, name: string, value: unknown) => Object.defineProperty(module, name, { value, configurable: true, writable: true, enumerable: true });
  for (const { module, name, lead, before } of swapped) put(module, name, leading(before, lead));
  syncBuiltinESMExports();
  try { return await run(); }
  finally {
    for (const { module, name, before } of swapped) put(module, name, before);
    syncBuiltinESMExports();
  }
}
