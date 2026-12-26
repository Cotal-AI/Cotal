import { chatgptAppCopy, inChatgptApp } from "./chatgpt-app-copy.js";
import { claudeAppCopy, inClaudeApp } from "./claude-app-copy.js";

/** The desktop apps with a program for agents in them, by the command that an installed one has: the name a person knows the app by, and
 *  what the program is called. */
export const DESKTOP_APPS = {
  claude: { app: "Claude", brings: "Claude Code" },
  codex: { app: "ChatGPT", brings: "Codex" },
} as const;
export type DesktopApp = (typeof DESKTOP_APPS)[keyof typeof DESKTOP_APPS];

/** What Cotal finds of a desktop app's own program. Nothing in it: there is none. */
export interface DesktopAppCopy {
  /** The app, where one of the others is set. */
  readonly desktop?: DesktopApp;
  /** Its program. The app replaces it when it updates, so it is looked up for each start and never kept. */
  readonly executable?: string;
  /** What could not be read, so that Cotal can't tell whether there is one: `<path> can't be read (<code>)`. */
  readonly unread?: string;
}

/** The program that a desktop app brings for `command`, for a connector whose PATH finds none ({@link claudeAppCopy},
 *  {@link chatgptAppCopy}). */
export function desktopAppCopy(connector: { readonly name: string; readonly pkg?: string }, command: string, env: NodeJS.ProcessEnv = process.env): DesktopAppCopy {
  if (command !== "claude" && command !== "codex") return {};
  const copy = command === "claude" ? claudeAppCopy(connector, command, env) : chatgptAppCopy(connector, command, env);
  return copy.executable || copy.unread ? { desktop: DESKTOP_APPS[command], ...copy } : {};
}

/** What to say where a desktop app's folder can't be read, so that nobody knows whether it brings the program. */
export const unreadDesktopApp = ({ app, brings }: DesktopApp, why: string): string => `Cotal can't tell whether the ${app} app brings ${brings}: ${why}`;

/** The desktop apps' programs for the `commands` of a connector that no installed program is there for. */
export function desktopAppPrograms(connector: { readonly name: string; readonly pkg?: string }, commands: readonly string[], env: NodeJS.ProcessEnv = process.env):
{ readonly binaries: Readonly<Record<string, string>>; /** The commands that nothing is there for. */ readonly missing: string[]; /** What kept Cotal from telling, in whole sentences. */ readonly unread: string[] } {
  const looked = commands.map(command => ({ command, ...desktopAppCopy(connector, command, env) }));
  return {
    binaries: Object.fromEntries(looked.flatMap(({ command, executable }) => executable ? [[command, executable]] : [])),
    missing: looked.filter(({ executable }) => !executable).map(({ command }) => command),
    unread: looked.flatMap(({ desktop, unread }) => desktop && unread ? [unreadDesktopApp(desktop, unread)] : []),
  };
}

/** The desktop app that `program`, which PATH found for `command`, belongs to. Agents run it like any installed command. Only the app
 *  changes it. With `unread`, which is what kept Cotal from telling, the program may be the app's. That counts for the app that brings
 *  `command` only, so nothing else has to wait for its folder. */
export function desktopAppOf(command: string, program: string, env: NodeJS.ProcessEnv = process.env): { readonly desktop: DesktopApp; readonly unread?: string } | undefined {
  const claude = inClaudeApp(program, env), codex = inChatgptApp(program);
  if (claude === true) return { desktop: DESKTOP_APPS.claude };
  if (codex === true) return { desktop: DESKTOP_APPS.codex };
  if (command === "claude" && claude) return { desktop: DESKTOP_APPS.claude, ...claude };
  if (command === "codex" && codex) return { desktop: DESKTOP_APPS.codex, ...codex };
  return undefined;
}
