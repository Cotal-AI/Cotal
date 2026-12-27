import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PackageManifest { readonly name?: unknown; readonly version?: unknown; readonly optionalDependencies?: Record<string, string> }

export function manifestIn(folder: string): PackageManifest | undefined {
  try { return JSON.parse(readFileSync(join(folder, "package.json"), "utf8")); } catch { return undefined; }
}

/** The packages that a built-in can do without and that aren't there for it, each as npm finds it in a registry. `folder` is where the built-in is
 *  installed. It asks for one version of each, and npm leaves such a package out without an error where it can't get it. */
export function missingOptional(manifest: PackageManifest | undefined, folder: string): string[] {
  return Object.entries(manifest?.optionalDependencies ?? {})
    .map(([name, wanted]) => ({ found: packageFrom(folder, name), spec: `${wanted}`.startsWith("npm:") ? wanted.slice("npm:".length) : `${name}@${wanted}` }))
    .filter(({ found, spec }) => `${found?.name}@${found?.version}` !== spec)
    .map(({ spec }) => spec);
}

/** What Node finds under this name from `folder`: the package in its own `node_modules`, or else in the nearest one above it. */
function packageFrom(folder: string, name: string): PackageManifest | undefined {
  for (let dir = folder; ; dir = dirname(dir)) {
    const found = manifestIn(join(dir, "node_modules", name));
    if (found || dir === dirname(dir)) return found;
  }
}
