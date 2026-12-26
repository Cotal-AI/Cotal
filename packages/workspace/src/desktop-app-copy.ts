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

/** The desktop app that `program`, which PATH found, belongs to. Agents run it like any installed command. Only the app changes it. */
export function desktopAppOf(program: string, env: NodeJS.ProcessEnv = process.env): DesktopApp | undefined {
  return inClaudeApp(program, env) ? DESKTOP_APPS.claude : inChatgptApp(program) ? DESKTOP_APPS.codex : undefined;
}
