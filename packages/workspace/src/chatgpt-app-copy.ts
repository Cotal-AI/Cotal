import { join } from "node:path";
import { inAny, runnable, searched, within, type Owned } from "./app-files.js";
import { OFFICIAL_CONNECTORS } from "./official-connectors.js";

/** Where the ChatGPT desktop app is when it is installed for everyone, and the Codex in it. Its installer puts a whole app there, so a
 *  Codex that can run is a complete one, and an update of the app puts the next one at the same path. `cotal setup` looks at the same place
 *  for the plugin (`desktopLocations` in extensions/connector-codex/src/setup-binary.ts). On Windows it is not looked for: Windows refuses to start a
 *  packaged app's program for another program (error 5), and the copy that the app may keep outside its package can be an old one. */
const INSTALLED: Partial<Record<NodeJS.Platform, { readonly folder: string; readonly codex: string }>> = {
  darwin: { folder: "/Applications/ChatGPT.app", codex: "Contents/Resources/codex-cli/bin/codex" },
  linux: { folder: "/usr/lib/chatgpt", codex: "resources/codex" },
};

/** Whether `program`, which PATH found, is the ChatGPT app's own Codex, as where a person linked to it. Only the app changes it. */
export function inChatgptApp(program: string, platform: NodeJS.Platform = process.platform): Owned {
  const app = INSTALLED[platform];
  return app !== undefined && inAny(program, [app.folder]);
}

/** The Codex inside the ChatGPT desktop app, for `command` of a connector whose PATH finds none: an installed command always comes first,
 *  and the caller looks for that. Only Cotal's own Codex connector may run the copy. With COTAL_CODEX_BIN a start runs the Codex
 *  that it names, so the app's doesn't count then. The Manager's look for `codex` on PATH stays as it is. */
export function chatgptAppCopy(connector: { readonly name: string; readonly pkg?: string }, command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { executable?: string; unread?: string } {
  const app = INSTALLED[platform];
  if (!app || command !== "codex" || connector.name !== "codex" || connector.pkg !== OFFICIAL_CONNECTORS.codex || env.COTAL_CODEX_BIN?.trim()) return {};
  const codex = join(app.folder, app.codex);
  return searched(() => runnable(codex) && within(codex, app.folder) ? codex : undefined);
}
