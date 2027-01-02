import { readFileSync, statSync } from "node:fs";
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

/** A folder that can't be looked at, or goes away meanwhile, isn't there. */
function isFolder(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** npm puts what `pkg` needs into the `node_modules` of `pkg` itself or into the one of `prefix`. An `import` takes the first of the two folders that is
 *  there, also a broken one. It would go on to the folders above `prefix`, but what lies there wasn't installed by Cotal, so it doesn't count. */
function installedFor(prefix: string, pkg: string, name: string): PackageManifest | undefined {
  const own = join(prefix, "node_modules", pkg, "node_modules", name);
  return manifestIn(isFolder(own) ? own : join(prefix, "node_modules", name));
}
