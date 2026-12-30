import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Pi's own tools end with their turn. What another extension's tool or command goes on with, Pi does not say.
 *  `own` is a tool of Cotal's, which names the file Pi loaded Cotal from. */
export function piBackgroundWork(pi: Pick<ExtensionAPI, "getAllTools" | "getCommands"> | undefined, own: string): "none" | "unknown" {
  try {
    const tools = pi!.getAllTools(), cotal = tools.find((tool) => tool.name === own)?.sourceInfo.path;
    const others = [...tools.filter((tool) => tool.sourceInfo.source !== "builtin"), ...pi!.getCommands().filter((command) => command.source === "extension")];
    return cotal !== undefined && others.every(({ sourceInfo }) => sourceInfo.path === cotal) ? "none" : "unknown";
  } catch { return "unknown"; }
}
