import { statSync } from "node:fs";
import { acquireLock, claimExtensionMutationLock, extensionPackageDir, inheritConnectorConfig, installedExtensionPackage, isReleaseExtension, oneLine, resolveExtensionEntry, SEEDED_EXTENSIONS, withConnectorWrite, type InstalledExtension } from "@cotal-ai/workspace";
import { displayCmd, displayRemedy } from "../lib/self-exec.js";
import { readStamp } from "../seed/authority.js";
import { assertSharedSeedManagers } from "../seed/manager-guard.js";
import { reconcileLockPath } from "../seed/paths.js";
import { seedDowngradeRefusal } from "../seed/reconcile.js";
import { stageSeedPayload } from "../seed/store.js";
import { operatorInstallDiffers, seededInstallDiffers } from "../seed/verify.js";
import { c } from "../ui.js";
import { exitOnInterruptedAdd, ExtensionAddInterrupted, installExtensionSet } from "./ext.js";
import { message } from "./update-process.js";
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

function repairable(entry: InstalledExtension, name = builtIns.get(entry.pkg)): boolean {
  return name === undefined ? isReleaseExtension(entry) : entry.source === "seeded";
}

function needsSkewRepair(entry: InstalledExtension, current: string, name: string | undefined): boolean {
  if (!repairable(entry, name)) return false;
  if (entry.version !== current) return true;
  if (name !== undefined || entry.spec !== `${entry.pkg}@${current}`) return damaged(entry, current, name);
  try { return operatorInstallDiffers(entry, current) !== undefined; }
  catch { return true; }
}

async function repairBundledAndUnpinned(current: string, rt: UpdateRuntime, admit: () => Promise<boolean>, remaining?: Set<string>): Promise<void> {
  const skewed = remaining !== undefined;
  const repairs = () => rt.extensions().flatMap(entry => {
    const name = builtIns.get(entry.pkg);
    const needed = skewed
      ? needsSkewRepair(entry, current, name)
      : entry.version === current && damaged(entry, current, name);
    return needed ? [{ pkg: entry.pkg, name }] : [];
  });
  const report = (pkg: string, name: string | undefined, detail: string): void => {
    remaining?.add(pkg);
    const retry = skewed ? "" : ` When the registry is reachable, run \`${displayCmd()} ${name === undefined ? `ext add ${pkg}` : "ext seed --repair"}\`.`;
    rt.err(c.yellow(`Offline extension repair for ${pkg}@${current} did not finish: ${oneLine(detail)}${retry}`));
  };
  const planned = repairs();
  if (!planned.length) return;
  let releaseSeed: (() => void) | undefined, release: (() => void) | undefined;
  try {
    if (!await admit()) {
      for (const { pkg, name } of planned) report(pkg, name, "continuity or installation checks did not permit changes.");
      return;
    }
    if (skewed) {
      inheritConnectorConfig();
      await assertSharedSeedManagers(current, "offline extension reconciliation", displayRemedy("Restart that Manager after its agents finish their work, then run `cotal update --self` again."));
      // Take the ordinary seed lock before its extension writer to exclude a concurrent seed.
      const lock = acquireLock(reconcileLockPath(), { label: "a connector reconcile", waitMs: 0 });
      releaseSeed = () => lock.release();
    }
    // Open the connector write first, so the writer lock below is the working copy's, which is where
    // installExtensionSet writes. Taken on the selected copy instead, the set finds its own copy unlocked.
    await withConnectorWrite(async () => {
      release = claimExtensionMutationLock();
      try {
        for (const { pkg, name } of repairs()) {
          try {
            const spec = name === undefined ? `${pkg}@${current}` : stageSeedPayload(current, name, { force: true, quiet: true, bundledOnly: skewed });
            await installExtensionSet([{ pkg, version: current, spec, ...(name === undefined ? {} : { source: "seeded" as const }) }], line => rt.err(line), { offline: true });
          } catch (error) {
            if (error instanceof ExtensionAddInterrupted) throw error;
            report(pkg, name, message(error));
          }
        }
      } finally {
        // Release before the write publishes or is abandoned: the lock lives in the working copy.
        const held = release;
        release = undefined;
        held?.();
      }
    });
  } catch (error) {
    if (error instanceof ExtensionAddInterrupted) throw error;
    for (const { pkg, name } of planned) report(pkg, name, message(error));
  } finally { release?.(); releaseSeed?.(); }
}

/** Restore version-skewed extensions from the installed payloads or cache, leaving running processes on their generation. */
export async function reconcileOfflineSkew(current: string, rt: UpdateRuntime, admit: () => Promise<boolean>): Promise<void> {
  const remaining = new Set<string>();
  try {
    const downgrade = seedDowngradeRefusal(current);
    if (downgrade) throw downgrade;
    await repairBundledAndUnpinned(current, rt, admit, remaining);
  } catch (error) {
    if (error instanceof ExtensionAddInterrupted) return exitOnInterruptedAdd(error);
    rt.err(c.yellow(`Offline extension repair did not finish: ${oneLine(message(error))}`));
  }
  const manual: string[] = [];
  try {
    for (const entry of rt.extensions()) {
      if (!entry.pkg.startsWith("@cotal-ai/") || entry.version === current) continue;
      if (repairable(entry)) remaining.add(entry.pkg);
      else manual.push(entry.pkg);
    }
  } catch (error) {
    rt.err(c.yellow(`Could not read which extensions still need reconciliation: ${oneLine(message(error))}`));
  }
  if (remaining.size) rt.out(displayRemedy(`Extension reconciliation remains for ${[...remaining].map(oneLine).join(", ")}. When npm can reach the configured registry and offline mode is off, run \`cotal update --self\` again.`));
  if (manual.length) rt.out(`Update left ${manual.map(oneLine).join(", ")} unchanged. Reinstall them from their original sources at Cotal ${current}.`);
  let generation: string | undefined;
  try { generation = readStamp()?.generation; }
  catch { /* An unreadable stamp cannot establish a completed seed. */ }
  if (generation !== current) rt.out(displayRemedy("Connector integrations in their harnesses and the local seed generation still need reconciliation. Run `cotal update` with registry access to finish."));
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
    await withConnectorWrite(async () => {
      const release = claimExtensionMutationLock();
      try {
        requests = repairs();
        if (!requests.length) return;
        packages = requests.map(entry => entry.spec).join(", ");
        await installExtensionSet(requests, line => rt.err(line), { offline: true });
      } finally { release(); }
    });
  } catch (error) { report(message(error)); }
}
