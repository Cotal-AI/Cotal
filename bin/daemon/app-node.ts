/** The Node.js that the app's Linux package brings. The app is built and tested with it, and its window and its `cotal` command run on it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { protectedExecutionEntry } from "../cotal.js";
import { nodeVersion, systemNode } from "./service-node.js";

/** Where the .deb and the .rpm put the app. */
const PACKAGE = { runtime: "/usr/lib/Cotal/runtime", node: "/usr/bin/cotal-node" };

export const packagedApp = (root: string): boolean => process.platform === "linux" && root === PACKAGE.runtime;

export interface AppNode { readonly path: string; readonly version: string }

/** The Node that the package of this `version` of the app brought. Nothing for an app elsewhere, while another version of it is installed, when somebody
 *  else can change the file, and when it doesn't start by itself as the version that the app names. */
export function appNode(root: string, version: string, place = PACKAGE, trusted = systemNode): AppNode | undefined {
  if (process.platform !== "linux" || root !== place.runtime) return undefined;
  try {
    const app = JSON.parse(readFileSync(join(root, "desktop-runtime.json"), "utf8")) as { version?: unknown; node?: unknown };
    if (app.version !== version || typeof app.node !== "string" || !trusted(place.node)) return undefined;
    protectedExecutionEntry(place.node);
    return nodeVersion(place.node) === app.node ? { path: place.node, version: app.node } : undefined;
  } catch { return undefined; }
}

/** {@link appNode} for the service of this `version` of the app, or why it gets none. Another version that is installed by now has a worker of its own
 *  for that, so nothing is said then. */
export function broughtNode(root: string, version: string, place = PACKAGE, trusted = systemNode): { readonly node?: AppNode; readonly said?: string } {
  const node = appNode(root, version, place, trusted);
  if (node) return { node };
  try { if ((JSON.parse(readFileSync(join(root, "desktop-runtime.json"), "utf8")) as { version?: unknown }).version !== version) return {}; } catch { /* It is part of the package that can't be read. */ }
  return { said: "the background service keeps its copy of Node.js, because the Node.js that the Cotal app brings can't be checked right now. The service tries it again by itself." };
}
