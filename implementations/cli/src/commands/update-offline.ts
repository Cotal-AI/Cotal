import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SEEDED_EXTENSIONS, claimExtensionMutationLock, extensionPackageDir, installedExtensionPackage, isExtensionPathSpec, isReleaseExtension, loadExtensionsManifest, resolveExtensionEntry, saveExtensionsManifest, type InstalledExtension, type InstalledExtensionPackage } from "@cotal-ai/workspace";
import { stageExtensionReplacement } from "../lib/extension-stage.js";
import { displayCmd } from "../lib/self-exec.js";
import { shippedSourceDir } from "../seed/paths.js";
import { c } from "../ui.js";
import { message } from "./update-process.js";
import type { UpdateRuntime } from "./update.js";

interface Repair {
  readonly pkg: string;
  readonly version: string;
  /** Seeded name when the package is a bundled built-in. Absent for a cached release. */
  readonly seeded?: string;
}

function sameBytes(left: string, right: string): boolean {
  try { return readFileSync(left).equals(readFileSync(right)); }
  catch { return false; }
}

function shippedMeta(dir: string): InstalledExtensionPackage {
  const meta = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
  if (typeof meta.name !== "string" || typeof meta.version !== "string" || !meta.version) throw new Error(`bundled package.json at ${dir} has no name and version`);
  return {
    version: meta.version,
    main: typeof meta.main === "string" && meta.main ? meta.main : undefined,
    ...(meta.exports === undefined ? {} : { exports: meta.exports }),
  };
}

/** Why the installed built-in is not the payload this command ships, or undefined when the entry matches.
 *  A peer link is not damage: the mover binds peers after the one package is in place. */
function bundledReason(name: string, pkg: string, version: string): string | undefined {
  let shipped: string;
  try { shipped = shippedSourceDir(name); }
  catch (error) { return message(error); }
  let meta: InstalledExtensionPackage & { name?: string };
  try {
    const parsed = JSON.parse(readFileSync(join(shipped, "package.json"), "utf8")) as { name?: unknown; version?: unknown; main?: unknown; exports?: unknown };
    if (parsed.name !== pkg || parsed.version !== version) return `bundled ${name} is ${String(parsed.name)}@${String(parsed.version)}`;
    meta = shippedMeta(shipped);
  } catch (error) { return message(error); }
  const shippedEntry = resolveExtensionEntry(shipped, meta);
  if (!statSync(shippedEntry, { throwIfNoEntry: false })?.isFile()) return `bundled ${name} entry is missing`;
  const installed = extensionPackageDir(pkg);
  const kind = lstatSync(installed, { throwIfNoEntry: false });
  if (!kind) return "not installed on disk";
  if (kind.isSymbolicLink()) {
    if (!statSync(installed, { throwIfNoEntry: false })?.isDirectory()) return "installed path is not a directory";
  } else if (!kind.isDirectory()) return "installed path is not a directory";
  let installedMeta: InstalledExtensionPackage | undefined;
  try { installedMeta = installedExtensionPackage(pkg); }
  catch (error) { return message(error); }
  if (!installedMeta || installedMeta.version !== version) return "installed version differs";
  return sameBytes(shippedEntry, resolveExtensionEntry(installed, installedMeta)) ? undefined : "entry file differs";
}

/** The shipped directory, after its name, version, and entry file check out. */
function bundledDirectory(name: string, pkg: string, version: string): string {
  const dir = shippedSourceDir(name);
  const meta = shippedMeta(dir);
  const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string };
  if (parsed.name !== pkg || meta.version !== version) throw new Error(`bundled ${name} is ${String(parsed.name)}@${meta.version}, not ${pkg}@${version}`);
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`bundled ${name} is a link`);
  const entry = resolveExtensionEntry(dir, meta);
  const file = statSync(entry, { throwIfNoEntry: false });
  if (!file?.isFile() || file.size === 0) throw new Error(`bundled ${name} entry is missing`);
  return dir;
}

function releaseDamaged(pkg: string, version: string): boolean {
  let meta: InstalledExtensionPackage | undefined;
  try { meta = installedExtensionPackage(pkg); }
  catch { return true; }
  if (!meta || meta.version !== version) return true;
  const path = resolveExtensionEntry(extensionPackageDir(pkg), meta);
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.size === 0) return true;
  const probe = spawnSync(process.execPath, ["--input-type=module", "-e", "await import(process.argv[1]); process.exit(0)", pathToFileURL(path).href], {
    stdio: "ignore", timeout: 15_000, killSignal: "SIGKILL", windowsHide: true,
  });
  return probe.status !== 0;
}

function cachedRequest(entry: InstalledExtension, current: string): Repair | undefined {
  if (!isReleaseExtension(entry) || entry.version !== current) return;
  const exact = `${entry.pkg}@${current}`;
  const spec = entry.spec;
  const tagged = spec === undefined || spec === entry.pkg ||
    (typeof spec === "string" && spec.startsWith(`${entry.pkg}@`) && spec !== exact && !isExtensionPathSpec(spec));
  if (spec !== exact && !tagged) return;
  if (!releaseDamaged(entry.pkg, current)) return;
  return { pkg: entry.pkg, version: current };
}

function planned(current: string, entries: readonly InstalledExtension[]): Repair[] {
  const names = new Map(Object.entries(SEEDED_EXTENSIONS).map(([name, item]) => [item.pkg, name]));
  const repairs: Repair[] = [];
  for (const entry of entries) {
    const seeded = entry.source === "seeded" ? names.get(entry.pkg) : undefined;
    if (seeded) {
      if (bundledReason(seeded, entry.pkg, current)) repairs.push({ pkg: entry.pkg, version: current, seeded });
      continue;
    }
    const cached = cachedRequest(entry, current);
    if (cached) repairs.push(cached);
  }
  return repairs;
}

function alignManifest(pkg: string, version: string, seeded: boolean): void {
  const manifest = loadExtensionsManifest();
  let changed = false;
  const extensions = manifest.extensions.map((entry) => {
    if (entry.pkg !== pkg) return entry;
    const spec = seeded ? entry.spec : `${pkg}@${version}`;
    if (entry.version === version && entry.spec === spec) return entry;
    changed = true;
    return { ...entry, version, ...(spec === undefined ? {} : { spec }) };
  });
  if (changed) saveExtensionsManifest({ extensions });
}

/** Repair a missing or damaged bundled connector, or a cached first-party package at this release.
 *  npm runs only inside an empty stage. A failure is one line and the command still exits 0. */
export async function repairOfflineExtensions(current: string, rt: UpdateRuntime, admit: () => Promise<boolean>): Promise<void> {
  const report = (spec: string, detail: string) => rt.err(c.yellow(`Offline extension repair for ${spec} did not finish: ${detail}`));
  try {
    let requests = planned(current, rt.extensions());
    if (!requests.length) return;
    if (!await admit()) return report(requests.map((entry) => `${entry.pkg}@${entry.version}`).join(", "), "continuity or installation checks did not permit changes.");
    const release = claimExtensionMutationLock();
    try {
      requests = planned(current, rt.extensions());
      for (const request of requests) {
        const label = `${request.pkg}@${request.version}`;
        try {
          const spec = request.seeded ? bundledDirectory(request.seeded, request.pkg, request.version) : label;
          stageExtensionReplacement(request.pkg, spec, request.version);
          alignManifest(request.pkg, request.version, request.seeded !== undefined);
        } catch (error) {
          const command = request.seeded ? "ext seed --repair" : `ext add ${request.pkg}`;
          report(label, `${message(error)} When the registry is reachable, run \`${displayCmd()} ${command}\`.`);
        }
      }
    } finally { release(); }
  } catch (error) { report("extensions", message(error)); }
}
