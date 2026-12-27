import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface PackageManifest { readonly version?: unknown; readonly optionalDependencies?: Record<string, string> }

export function manifestIn(folder: string): PackageManifest | undefined {
  try { return JSON.parse(readFileSync(join(folder, "package.json"), "utf8")); } catch { return undefined; }
}

/** The packages that this one can do without and that `modules` doesn't hold in the version it asks for, each as npm finds it in a registry.
 *  npm leaves such a package out without an error where it can't get it. */
export function missingOptional(manifest: PackageManifest | undefined, modules: string): string[] {
  return Object.entries(manifest?.optionalDependencies ?? {})
    .map(([name, wanted]) => ({ name, spec: wanted.startsWith("npm:") ? wanted.slice("npm:".length) : `${name}@${wanted}` }))
    .filter(({ name, spec }) => !spec.endsWith(`@${manifestIn(join(modules, name))?.version}`))
    .map(({ spec }) => spec);
}
