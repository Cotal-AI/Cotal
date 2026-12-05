import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { executionIdentity } from "@cotal-ai/workspace";

export const linkedRuntimeNotice = "This installation keeps its dependencies outside the Cotal package. The background service runs without the rolling worker, so an update restarts the service and its hosted Managers.";

export function usesLinkedLinuxRuntime(): boolean {
  if (process.platform !== "linux") return false;
  const entry = executionIdentity()?.loadedEntry;
  if (!entry) return false;
  const root = dirname(dirname(entry));
  const dependency = realpathSync(fileURLToPath(import.meta.resolve("@cotal-ai/workspace")));
  const path = relative(root, dependency);
  return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}
