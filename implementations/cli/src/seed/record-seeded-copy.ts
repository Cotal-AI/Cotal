import { registry } from "@cotal-ai/core";
import {
  ExtensionLoadError, extensionsManifestPath, importExtensionEntry, installedExtensionPackage,
  loadExtensionsManifest, provenance, saveExtensionsManifest, type InstalledExtension, type InstalledExtensionPackage,
} from "@cotal-ai/workspace";
import { declaredExtensionEntry, readExtensionDeclaration } from "../lib/extension-install-declaration.js";
import { legacyExtensionRecord } from "../lib/extension-install-legacy.js";

/** Restore a missing inventory row after the caller proves the copied payload and holds both seed locks. */
export async function recordSeededCopy(pkg: string, spec: string, generation: string): Promise<boolean> {
  const metadata = installedExtensionPackage(pkg);
  if (!metadata || metadata.version !== generation) return false;
  const recorded = loadExtensionsManifest().extensions;
  if (recorded.some(entry => entry.pkg === pkg)) return false;
  const entry = metadata.cotal === undefined
    ? await recoverLegacyRecord(pkg, spec, metadata, recorded)
    : readExtensionDeclaration(pkg, metadata.cotal).core === generation ? declaredExtensionEntry(pkg, spec, metadata, recorded, true) : undefined;
  if (!entry) return false;
  saveExtensionsManifest({ extensions: [...recorded, entry] });
  provenance.wrote(`extensions manifest (+${pkg}@${generation})`, extensionsManifestPath());
  return true;
}

async function recoverLegacyRecord(pkg: string, spec: string, metadata: InstalledExtensionPackage, recorded: readonly InstalledExtension[]): Promise<InstalledExtension | undefined> {
  try {
    const { staged } = await registry.runStaged(() => importExtensionEntry(pkg, metadata.version, "run `cotal ext seed --repair` to reinstall it", metadata));
    if (staged.length) return legacyExtensionRecord(pkg, spec, metadata.version, recorded, true, staged);
  } catch (error) {
    if (!(error instanceof ExtensionLoadError)) throw error;
  }
}
