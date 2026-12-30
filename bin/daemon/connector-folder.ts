import { existsSync } from "node:fs";
import { globalConfigDir } from "@cotal-ai/core";
import { localWriterGapWin32 } from "@cotal-ai/workspace";

/** On Windows the connections to the agent apps are prepared in Cotal's settings folder, and only while no other account can change that folder
 *  or put another one in its place. This names the folder that is open, who can change it and what closes it, or nothing where all is well. */
export function openConnectorFolder(): string | undefined {
  const folder = globalConfigDir();
  if (process.platform !== "win32" || !existsSync(folder)) return undefined;
  const gap = localWriterGapWin32(folder);
  return gap && `${gap.path} ${gap.reason}${gap.wayOut ?? ""}.`;
}
