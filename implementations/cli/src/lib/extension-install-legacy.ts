import { registry, type Command, type Connector, type Extension } from "@cotal-ai/core";
import {
  RESERVED_CONNECTOR_NAMES, cacheCommand, cacheConnector, cacheExtension, cacheExtensionServiceMetadata,
  cacheLocalProcess, cacheServicePreset, extensionProvides, importExtensionEntry, providedWords,
  seededCommandsMismatch, type InstalledExtension, type InstalledExtensionPackage, type LocalProcess, type ServicePreset,
} from "@cotal-ai/workspace";

/** A self-registering extension must resolve the host's registry before its entry can be probed. */
export function assertLegacyExtensionDependencies(pkg: string, metadata: InstalledExtensionPackage): void {
  const vendored = Object.keys(metadata.dependencies ?? {}).filter((name) => name.startsWith("@cotal-ai/"));
  if (vendored.length) {
    throw new Error(`${pkg} declares ${vendored.join(", ")} as a regular dependency - shared @cotal-ai/* packages must be peerDependencies, or the extension runs its own copy (core's would swallow its command registrations; any other's drifts from this CLI's)`);
  }
  if (!metadata.peerDependencies?.["@cotal-ai/core"]) {
    throw new Error(`${pkg} does not declare @cotal-ai/core as a peerDependency - a cotal CLI extension must (its extension objects register into core's registry)`);
  }
}

/** Probe the linked entry without publishing any of its registrations in the installer. */
export async function legacyExtensionEntry(pkg: string, spec: string, metadata: InstalledExtensionPackage, recorded: readonly InstalledExtension[], seeded: boolean): Promise<InstalledExtension> {
  const version = metadata.version;
  const { staged: contributed } = await registry.runStaged(() =>
    importExtensionEntry(pkg, version, "the add was rolled back; replace this build", metadata));
  return legacyExtensionRecord(pkg, spec, version, recorded, seeded, contributed);
}

/** Validate and cache providers obtained from a staged legacy import. */
export function legacyExtensionRecord(pkg: string, spec: string, version: string, recorded: readonly InstalledExtension[], seeded: boolean, contributed: readonly Extension[]): InstalledExtension {
  if (!contributed.length) {
    throw new Error(`${pkg} imported cleanly but registered no extensions in THIS CLI's registry - if it bundles its own @cotal-ai/core, make core a peerDependency`);
  }
  const reserved = contributed.find((ext) => ext.kind === "connector" && RESERVED_CONNECTOR_NAMES.includes(ext.name));
  if (reserved) throw new Error(`${pkg} contributes connector "${reserved.name}", which is a reserved name - a connector cannot be named ${RESERVED_CONNECTOR_NAMES.join(", ")}`);

  for (const provided of contributed) {
    for (const word of providedWords(cacheExtension(provided))) {
      const other = recorded.find((entry) =>
        entry.pkg !== pkg && extensionProvides(entry).some((ref) => ref.kind === provided.kind && providedWords(ref).includes(word)));
      if (other) {
        throw new Error(`${pkg} contributes ${provided.kind} "${word}", already provided by installed extension ${other.pkg}@${other.version} - two extensions cannot claim one registry name or alias; \`cotal ext remove ${other.pkg}\` first if you want this one`);
      }
    }
  }
  const commands = contributed.filter((ext): ext is Command => ext.kind === "command");
  const mismatch = seeded ? seededCommandsMismatch(pkg, commands) : undefined;
  if (mismatch) throw new Error(`${pkg} ${mismatch}`);
  const connectors = contributed.filter((ext): ext is Connector => ext.kind === "connector");
  const localProcesses = contributed.filter((ext): ext is LocalProcess => ext.kind === "local-process");
  const servicePresets = contributed.filter((ext): ext is ServicePreset => ext.kind === "service-preset").map(cacheServicePreset);
  return {
    pkg, version, spec, ...(seeded ? { source: "seeded" } : {}), provides: contributed.map(cacheExtension),
    commands: commands.map(cacheCommand), connectors: connectors.map(cacheConnector),
    localProcesses: localProcesses.map(cacheLocalProcess), servicePresets,
    serviceMetadata: cacheExtensionServiceMetadata(pkg, version, localProcesses, servicePresets),
  };
}
