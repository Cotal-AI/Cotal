import { statSync } from "node:fs";
import { claimExtensionMutationLock, extensionPackageDir, installedExtensionPackage, isReleaseExtension, oneLine, resolveExtensionEntry, SEEDED_EXTENSIONS, type InstalledExtension } from "@cotal-ai/workspace";
import { displayCmd } from "../lib/self-exec.js";
import { stageSeedPayload } from "../seed/store.js";
import { operatorInstallDiffers, seededInstallDiffers } from "../seed/verify.js";
import { c } from "../ui.js";
import { exitOnInterruptedAdd, ExtensionAddInterrupted, installExtensionSet } from "./ext.js";
import { message } from "./update-process.js";
import { UpdateReconciliationDeferred } from "./update-continuity.js";
import type { UpdateRuntime } from "./update.js";

const builtIns = new Map(Object.entries(SEEDED_EXTENSIONS).map(([name, entry]) => [entry.pkg, name]));

function damaged(entry: InstalledExtension, current: string, name: string | undefined): boolean {
  try {
    if (name !== undefined) return entry.source === "seeded" && seededInstallDiffers(name, current, entry) !== undefined;
    if (!isReleaseExtension(entry) || entry.spec === `${entry.pkg}@${current}`) return false;
    const meta = installedExtensionPackage(entry.pkg);
    if (!meta || meta.version !== current) return true;
    const file = statSync(resolveExtensionEntry(extensionPackageDir(entry.pkg), meta), { throwIfNoEntry: false });
    return !file?.isFile() || file.size === 0;
  } catch { return true; }
}

async function repairBundledAndUnpinned(current: string, rt: UpdateRuntime, admit: () => Promise<boolean>): Promise<void> {
  const repairs = () => rt.extensions().flatMap(entry => {
    const name = builtIns.get(entry.pkg);
    return entry.version === current && damaged(entry, current, name) ? [{ pkg: entry.pkg, name }] : [];
  });
  const report = (pkg: string, name: string | undefined, detail: string): void => {
    const retry = name === undefined ? `ext add ${pkg}` : "ext seed --repair";
    rt.err(c.yellow(`Offline extension repair for ${pkg}@${current} did not finish: ${oneLine(detail)} When the registry is reachable, run \`${displayCmd()} ${retry}\`.`));
  };
  const planned = repairs();
  if (!planned.length) return;
  let release: () => void;
  try {
    if (!await admit()) {
      for (const { pkg, name } of planned) report(pkg, name, "continuity or installation checks did not permit changes.");
      return;
    }
    release = claimExtensionMutationLock();
  } catch (error) {
    for (const { pkg, name } of planned) report(pkg, name, message(error));
    return;
  }
  try {
    for (const { pkg, name } of repairs()) {
      try {
        const spec = name === undefined ? `${pkg}@${current}` : stageSeedPayload(current, name, { force: true, quiet: true });
        await installExtensionSet([{ pkg, version: current, spec, ...(name === undefined ? {} : { source: "seeded" as const }) }], line => rt.err(line), { offline: true });
      } catch (error) {
        if (error instanceof ExtensionAddInterrupted) throw error;
        report(pkg, name, message(error));
      }
    }
  } finally { release(); }
}

/** Repair damaged bundled connectors and first-party npm packages without activating a new generation. */
export async function repairOfflineExtensions(current: string, rt: UpdateRuntime, admit: () => Promise<boolean>): Promise<void> {
  let admission: Promise<boolean> | undefined;
  const admitOnce = () => admission ??= admit();
  const repairs = () => rt.extensions().flatMap(entry => {
    const spec = `${entry.pkg}@${current}`;
    return isReleaseExtension(entry) && !builtIns.has(entry.pkg) && entry.version === current && entry.spec === spec
      && operatorInstallDiffers(entry, current) !== undefined ? [{ pkg: entry.pkg, version: current, spec }] : [];
  });
  let packages: string | undefined;
  const report = (detail: string) => rt.err(c.yellow(`Offline extension repair${packages ? ` for ${packages}` : ""} did not finish: ${detail}`));
  try {
    await repairBundledAndUnpinned(current, rt, admitOnce);
  } catch (error) {
    if (error instanceof ExtensionAddInterrupted) return exitOnInterruptedAdd(error);
    report(message(error));
  }
  try {
    let requests = repairs();
    if (!requests.length) return;
    packages = requests.map(entry => entry.spec).join(", ");
    if (!await admitOnce()) return report("continuity or installation checks did not permit changes.");
    const release = claimExtensionMutationLock();
    try {
      requests = repairs();
      if (!requests.length) return;
      packages = requests.map(entry => entry.spec).join(", ");
      await installExtensionSet(requests, line => rt.err(line), { offline: true });
    } finally { release(); }
  } catch (error) {
    if (error instanceof UpdateReconciliationDeferred) throw error;
    report(message(error));
  }
}
