import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { c, cachedUpdateSummary, connectorInventoryOrigin, CorruptExtensionsManifestError, exitCode, globalConfigDirProblem, isCommandFailure, logicalExecutionEntry, extensionProvides, loadExtensionsManifest, recordOperationContext, stderrLine, UnreadableConnectorSelection } from "@cotal-ai/workspace";
import { cliPackageRoot, cliVersion, extensionsInventoryMissing, installedCliVersion } from "../seed/paths.js";
import { isNpx } from "./self-exec.js";
import { manifestRepair, readUpdatePending } from "./update-pending.js";

/** This binary's own published version. Re-exported here so the version surfaces (`cotal version` and
 *  `cotal status`) have a single import for all version reporting. */
export { cliVersion, installedCliVersion };

export interface CliProvenance {
  kind: "source" | "installed" | "npx";
  root: string;
  npmVersion?: string;
  note?: string;
}

/** The running CLI artifact, resolved through the same package root used for its version. */
export function cliProvenance(): CliProvenance {
  const packageRoot = cliPackageRoot();
  if (isNpx()) return { kind: "npx", root: packageRoot };
  const source = basename(packageRoot) === "bin" && existsSync(join(packageRoot, "..", "implementations"));
  if (source) return { kind: "source", root: dirname(packageRoot) };
  const npmVersion = npmRecordedVersion();
  const inUse = cliVersion();
  return npmVersion && npmVersion !== inUse
    ? { kind: "installed", root: packageRoot, npmVersion, note: `npm lists ${npmVersion}; in use ${inUse}` }
    : { kind: "installed", root: packageRoot };
}

export function npmRecordedVersion(): string | undefined {
  const entry = logicalExecutionEntry();
  if (!entry) return undefined;
  const meta = JSON.parse(readFileSync(join(dirname(dirname(entry)), "package.json"), "utf8")) as { name?: unknown; version?: unknown };
  if (meta.name !== "cotal-ai" || typeof meta.version !== "string") throw new Error("npm installation record is unreadable");
  return meta.version;
}

export function extensionInventoryNote(origin: ReturnType<typeof connectorInventoryOrigin>, version: string): string | undefined {
  if (!origin) return;
  return `from ${origin.version ?? `${version} (legacy shared inventory)`}; reconciliation to ${origin.target} pending`;
}

export interface ExtensionVersion {
  /** Short label — the extension's provided names (`claude`, `web`), deduped; the package name if
   *  it provides nothing named. */
  label: string;
  /** Exact installed version, pinned at add time. */
  version: string;
  /** The npm package name (what `cotal ext list` keys on). */
  pkg: string;
  note?: string;
}

/** Installed extensions (seeded built-in connectors + operator `ext add`s) with their pinned
 *  versions, for `cotal version` and `cotal status`. Reads the on-disk manifest directly — no import, no
 *  seeding side effect. Returns `[]` on an absent or corrupt manifest: the version view stays
 *  resilient, and a corrupt manifest is surfaced loudly by the real commands (the overlay is fatal). */
export function extensionVersions(): ExtensionVersion[] {
  return readExtensionVersions().versions;
}

/** {@link extensionVersions}, with the reason when the manifest could not be read, so a version
 *  report can say its list is incomplete rather than empty. */
export function readExtensionVersions(): { versions: ExtensionVersion[]; unreadable?: string; unreadableSelection?: true; remedy?: string } {
  try {
    if (extensionsInventoryMissing()) return { versions: [], unreadable: "the extensions inventory is missing", remedy: manifestRepair };
    const origin = connectorInventoryOrigin();
    const versions = loadExtensionsManifest().extensions.map((entry) => {
      const refs = extensionProvides(entry);
      const note = extensionInventoryNote(origin, entry.version);
      return { label: [...new Set(refs.map((ref) => ref.name))].join(", ") || entry.pkg, version: entry.version, pkg: entry.pkg, ...(note ? { note } : {}) };
    });
    return { versions };
  } catch (e) {
    return { versions: [], unreadable: e instanceof CorruptExtensionsManifestError ? e.diagnosis : e instanceof Error ? e.message : String(e), remedy: e instanceof CorruptExtensionsManifestError ? e.remedy : isCommandFailure(e) ? e.remedy : undefined, ...(e instanceof UnreadableConnectorSelection ? { unreadableSelection: true } : {}) };
  }
}

/** Resolve the same inventory diagnosis and recovery instructions for text and JSON reports. */
export function readVersionState(exts?: ExtensionVersion[]) {
  const inventory: ReturnType<typeof readExtensionVersions> = exts === undefined ? readExtensionVersions() : { versions: exts };
  const config = inventory.unreadable === undefined ? undefined : globalConfigDirProblem();
  const current = cliVersion();
  const pending = readUpdatePending(current);
  const reconciliation = config && pending.kind === "unreadable" && pending.source === "manifest"
    ? { ...pending, error: config.message, instruction: config.remedy } : pending;
  const repair = inventory.unreadable === undefined ? undefined : config?.remedy ?? inventory.remedy ?? manifestRepair;
  const receipt = pending.kind === "receipt" || (pending.kind === "unreadable" && pending.source === "receipt") ? pending : undefined;
  const followUp = receipt && repair ? `If the inventory is still unreadable after update recovery: ${repair}` : undefined;
  return { ...inventory, current, reconciliation, unreadable: config?.message ?? inventory.unreadable, followUp, remedy: receipt && followUp ? `${receipt.instruction} ${followUp}` : repair };
}

export const partialVersionInventory = {
  outcome: "partial", code: "OPERATION_PARTIAL", diagnostic: "the installed extensions could not be listed",
} as const;

const LINUX_APP = "/usr/lib/Cotal";

/** Which copy answered, on a Linux computer that has the Cotal app: the app itself, or the npm copy beside it. It is said on the error stream and only to a
 *  terminal, so what a script reads from `cotal --version` is the same as before. */
export function answeringCopy(root = cliPackageRoot(), appRoot = LINUX_APP, platform: string = process.platform): string | undefined {
  if (platform !== "linux") return undefined;
  if (existsSync(join(root, "desktop-runtime.json"))) return "Runs from the Cotal app.";
  return existsSync(join(appRoot, "runtime", "desktop-runtime.json")) ? "Runs from another copy of Cotal, not the Cotal app." : undefined;
}

/** Print the same metadata for the version command and the standalone flags. */
export function printVersion(exts?: ExtensionVersion[]): void {
  const { current, versions, unreadable, unreadableSelection, followUp, reconciliation: pending } = readVersionState(exts);
  const update = cachedUpdateSummary(current);
  // A record that cannot be verified is said once, by its sentence: the summary would say the same thing in other words.
  const recordSaid = pending.kind === "unreadable" && pending.source === "receipt";
  const lines = [`cotal-ai ${current}`, ...(pending.kind === "none" ? [] : [`  ${pending.instruction}`]), ...(recordSaid || update === "update status unknown" || update === "up to date" || (pending.kind !== "none" && update === pending.instruction) ? [] : [`  ${update}`])];
  if (versions.length) {
    const pad = Math.max(...versions.map((e) => e.label.length));
    for (const e of versions) lines.push(`  ${e.label.padEnd(pad)}  ${e.version}`);
  }
  console.log(lines.join("\n"));
  const copy = process.stderr.isTTY === true ? answeringCopy() : undefined;
  if (copy !== undefined) stderrLine("  ", copy, c.dim);
  if (unreadable !== undefined && !unreadableSelection) {
    stderrLine("✗ ", unreadable, c.red);
    if (followUp) stderrLine("  ", followUp, c.dim);
    recordOperationContext({ reportedFailure: partialVersionInventory });
    process.exitCode = exitCode(partialVersionInventory.outcome, partialVersionInventory.code);
  }
}
