import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { daemonManagerFolder } from "@cotal-ai/workspace";

export { daemonManagerRoot } from "@cotal-ai/workspace";

/** A hosted Manager's private folder, for every space that has or had a Manager there, also of one that isn't listed on this computer any more. */
export async function daemonManagerRoots(home: string): Promise<string[]> {
  const items = await readdir(join(home, "daemon"), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return items.filter(item => item.isDirectory() || item.isSymbolicLink()).map(item => daemonManagerFolder(item.name, home));
}
