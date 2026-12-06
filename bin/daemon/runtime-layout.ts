import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { executionIdentity } from "@cotal-ai/workspace";
import { pnpmRuntimeRoot } from "./pnpm-runtime.js";

export const linkedRuntimeNotice = "This installation keeps its dependencies outside the Cotal package. The background service runs without the rolling worker, so an update restarts the service and its hosted Managers.";

export function linkedLinuxRuntime(): "pnpm" | "unsupported" | undefined {
  if (process.platform !== "linux") return;
  const identity = executionIdentity();
  if (identity?.retainedPnpmRoot) return;
  const entry = identity?.loadedEntry;
  if (!entry) return;
  const root = dirname(dirname(entry));
  if (pnpmRuntimeRoot(root)) return "pnpm";
  const dependency = realpathSync(fileURLToPath(import.meta.resolve("@cotal-ai/workspace")));
  const path = relative(root, dependency);
  if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return "unsupported";
}
