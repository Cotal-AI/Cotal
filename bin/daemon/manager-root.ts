import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { spaceSegment } from "@cotal-ai/workspace";

const rootOf = (segment: string, home: string) => join(home, "daemon", segment, "manager");

/** The private folder a hosted Manager runs in for `space`, under the machine daemon's home. */
export const daemonManagerRoot = (space: string, home: string) => rootOf(spaceSegment(space), home);

/** The same folder of every space that has or had a Manager there, also of one that isn't listed on this computer any more. */
export async function daemonManagerRoots(home: string): Promise<string[]> {
  const items = await readdir(join(home, "daemon"), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return items.filter(item => item.isDirectory() || item.isSymbolicLink()).map(item => rootOf(item.name, home));
}
