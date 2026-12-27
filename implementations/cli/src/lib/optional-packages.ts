import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface PackageManifest { readonly name?: unknown; readonly version?: unknown; readonly optionalDependencies?: Record<string, string> }

export function manifestIn(folder: string): PackageManifest | undefined {
  try { return JSON.parse(readFileSync(join(folder, "package.json"), "utf8")); } catch { return undefined; }
}

/** The packages that the built-in `pkg` can do without and that aren't there for it, each as npm finds it in a registry. `prefix` is the folder that npm
 *  installs into. It asks for one version of each, and npm leaves such a package out without an error where it can't get it. */
export function missingOptional(manifest: PackageManifest | undefined, prefix: string, pkg: string): string[] {
  return Object.entries(manifest?.optionalDependencies ?? {})
    .map(([name, wanted]) => ({ found: installedFor(prefix, pkg, name), spec: `${wanted}`.startsWith("npm:") ? wanted.slice("npm:".length) : `${name}@${wanted}` }))
    .filter(({ found, spec }) => `${found?.name}@${found?.version}` !== spec)
    .map(({ spec }) => spec);
}

/** npm puts what `pkg` needs into the `node_modules` of `pkg` itself or into the one of `prefix`, where Node finds it in this order. Node would go on
 *  to the folders above `prefix`, but what lies there wasn't installed by Cotal, so it doesn't count. */
const installedFor = (prefix: string, pkg: string, name: string): PackageManifest | undefined =>
  manifestIn(join(prefix, "node_modules", pkg, "node_modules", name)) ?? manifestIn(join(prefix, "node_modules", name));
