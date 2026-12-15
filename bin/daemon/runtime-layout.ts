import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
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

/** A macOS CLI run from a source checkout: its package is the checkout's `bin`, whose dependencies are
 *  workspace links out of it, so its hosted Managers run from the checkout and nothing is copied. An
 *  installed package is not a checkout, and its copy still refuses a link that leaves it. */
export function linkedCheckout(): boolean {
  return linkedCheckoutEntry() !== undefined;
}

/** The verified entry of a macOS checkout CLI, as {@link linkedCheckout} recognises it. */
export function linkedCheckoutEntry(): string | undefined {
  if (process.platform !== "darwin") return;
  const entry = executionIdentity()?.loadedEntry;
  if (!entry) return;
  const root = dirname(dirname(entry));
  if (basename(root) === "bin" && (existsSync(join(dirname(root), "pnpm-workspace.yaml")) || existsSync(join(dirname(root), "implementations")))) return entry;
}
