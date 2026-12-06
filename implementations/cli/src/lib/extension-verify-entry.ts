import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RESERVED_CONNECTOR_NAMES, extensionPackageDir, extensionsDir, extensionProvides, installedExtensionPackage, parseExtensionsManifestBytes, providedWords, seededCommandsMismatch, verifiedExtensionServiceProcesses, type InstalledExtension } from "@cotal-ai/workspace";
import type { ExtensionInstallRequest } from "../commands/ext.js";

const ENTRY_KEYS = new Set(["pkg", "version", "spec", "source", "provides", "commands", "connectors", "localProcesses", "servicePresets", "serviceMetadata"]);

/** What a verifier child hands back: the entry it would record, and the staged package it verified it against. */
export interface StagedClaim {
  readonly v: 1;
  readonly name: string;
  readonly version: string;
  readonly packageJsonSha256: string;
  /** The integrity the stage's package-lock.json records for the package, when it records one. */
  readonly integrity?: string;
  readonly entry: InstalledExtension;
}

/** The integrity npm recorded for `pkg` in the stage's lock, if any. A local file copy has none. */
function lockedIntegrity(pkg: string): string | undefined {
  const path = join(extensionsDir(), "package-lock.json");
  if (!existsSync(path)) return undefined;
  const lock = JSON.parse(readFileSync(path, "utf8")) as { packages?: Record<string, { integrity?: unknown }> };
  const integrity = lock.packages?.[`node_modules/${pkg}`]?.integrity;
  return typeof integrity === "string" ? integrity : undefined;
}

/**
 * The installed package in the stage as this process reads it: the version npm unpacked, the digest of its package.json and the
 * integrity its lock records. It does not hash the package's files.
 */
export function stagedIdentity(pkg: string): { readonly version: string; readonly packageJsonSha256: string; readonly integrity?: string } {
  const meta = installedExtensionPackage(pkg);
  if (!meta) throw new Error(`${pkg} is not installed in the stage`);
  const integrity = lockedIntegrity(pkg);
  return { version: meta.version, packageJsonSha256: createHash("sha256").update(readFileSync(join(extensionPackageDir(pkg), "package.json"))).digest("hex"), ...(integrity === undefined ? {} : { integrity }) };
}

const refuse = (pkg: string, why: string): never => { throw new Error(`${pkg} ${why}`); };

/** `current` as the serial verifiers left it after this package: its old row gone, its new row last. */
const replaced = (current: readonly InstalledExtension[], entry: InstalledExtension): InstalledExtension[] => [...current.filter(row => row.pkg !== entry.pkg), entry];

/**
 * Accept one child's entry, or throw. The parent decides what is recorded: it compares the child's claim with the package it
 * staged itself, then runs the checks `recordExtension` runs, in its order, against `current`, the manifest as it would stand
 * after the requests before this one. A later request therefore collides with an earlier one exactly as the serial verifiers did.
 */
export function acceptStagedEntry(request: ExtensionInstallRequest, claim: unknown, current: readonly InstalledExtension[]): InstalledExtension[] {
  const pkg = request.pkg;
  const given = claim as Partial<StagedClaim> | null;
  if (given === null || typeof given !== "object" || given.v !== 1) return refuse(pkg, "returned an entry in a form this CLI does not read");
  const staged = stagedIdentity(pkg);
  if (given.name !== pkg) return refuse(pkg, `returned an entry for ${String(given.name)}, not for the package it was asked to verify`);
  if (given.version !== staged.version || given.packageJsonSha256 !== staged.packageJsonSha256 || given.integrity !== staged.integrity) return refuse(pkg, "verified a package that differs from the one staged for it");
  const entry = given.entry as InstalledExtension | undefined;
  if (entry === undefined || entry === null || typeof entry !== "object" || Array.isArray(entry)) return refuse(pkg, "returned no entry");
  const unknown = Object.keys(entry).find(key => !ENTRY_KEYS.has(key));
  if (unknown !== undefined) return refuse(pkg, `returned an entry with an unknown field ${JSON.stringify(unknown)}`);
  const seeding = request.source === "seeded";
  if (entry.pkg !== pkg || entry.version !== staged.version || entry.spec !== request.spec || entry.source !== (seeding ? "seeded" : undefined))
    return refuse(pkg, "returned an entry that does not describe the staged request");
  parseExtensionsManifestBytes(Buffer.from(JSON.stringify({ extensions: [entry] })), `the entry for ${pkg}`);
  const provides = extensionProvides(entry);
  if (!entry.provides?.length) return refuse(pkg, "imported cleanly but registered no extensions in THIS CLI's registry - if it bundles its own @cotal-ai/core, make core a peerDependency");
  const reserved = provides.find(ref => ref.kind === "connector" && RESERVED_CONNECTOR_NAMES.includes(ref.name));
  if (reserved) return refuse(pkg, `contributes connector "${reserved.name}", which is a reserved name - a connector cannot be named ${RESERVED_CONNECTOR_NAMES.join(", ")}`);
  for (const provided of provides) {
    for (const word of providedWords(provided)) {
      const other = current.find(row => row.pkg !== pkg && extensionProvides(row).some(ref => ref.kind === provided.kind && providedWords(ref).includes(word)));
      if (other) return refuse(pkg, `contributes ${provided.kind} "${word}", already provided by installed extension ${other.pkg}@${other.version} - two extensions cannot claim one registry name or alias; \`cotal ext remove ${other.pkg}\` first if you want this one`);
    }
  }
  const mismatch = seeding ? seededCommandsMismatch(pkg, entry.commands) : undefined;
  if (mismatch) return refuse(pkg, mismatch);
  if (entry.serviceMetadata !== undefined) verifiedExtensionServiceProcesses(entry);
  return replaced(current, entry);
}
