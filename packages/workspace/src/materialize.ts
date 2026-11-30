import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { commitPlugin, registry, stagePlugin, type Extension, type ExtensionRef } from "@cotal-ai/core";
import {
  bindExtensionPeers,
  extensionPackageDir,
  extensionProvides,
  extensionReinstallAdvice,
  hostPackageDir,
  installedExtensionPackage,
  isReleaseExtension,
  loadExtensionsManifest,
  type InstalledExtension,
  type InstalledExtensionPackage,
} from "./extensions.js";
import { extensionCorePeerProblem } from "./extension-core-peer.js";
import { claimExtensionMutationLockAsync } from "./extension-mutation.js";
import { diagnosePeerSkew, upgradeRemedy } from "./import-diagnosis.js";
import { SEEDED_EXTENSIONS } from "./official-connectors.js";
import { connectorConfigDir } from "./connector-retention.js";
import { matchesInstalledPluginDeclaration, readPluginDeclaration, samePluginDeclaration } from "./plugin-declaration.js";
import { checkPluginCore } from "./plugin-core.js";
import { pluginDeclaration } from "./plugin-manifest.js";
import { BUILT_IN_PACKAGES } from "./built-in-packages.js";

/** A declared extension's package is missing or its entry failed to import. */
export class ExtensionLoadError extends Error {}

/** Whether this process is running from the desktop app's bundled runtime (`desktop-runtime.json`). */
export function isBundledDesktopRuntime(): boolean {
  try {
    let dir = hostPackageDir("@cotal-ai/workspace");
    for (let i = 0; i < 4; i++) {
      if (existsSync(join(dir, "desktop-runtime.json"))) return true;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch { /* Non-installed host or unresolvable peer root is not a bundled desktop runtime. */ }
  return false;
}

/** Select the first entry matching the Node ESM conditions in declaration order. */
function conditionalEntry(target: unknown): string | undefined {
  if (typeof target === "string") return target;
  if (!target || typeof target !== "object" || Array.isArray(target)) return undefined;
  for (const [condition, value] of Object.entries(target)) {
    if (condition !== "node" && condition !== "import" && condition !== "default") continue;
    const entry = conditionalEntry(value);
    if (entry !== undefined) return entry;
  }
  return undefined;
}

/** Select the package's explicit export, if it has one. */
function exportedEntry(meta: InstalledExtensionPackage): string | undefined {
  const exports = meta.exports;
  if (exports && typeof exports === "object" && Object.keys(exports).some((key) => key.startsWith("."))) {
    return conditionalEntry((exports as Record<string, unknown>)["."]);
  }
  return conditionalEntry(exports);
}

/**
 * Resolve the entry for both on-disk checks and import. A declared package can select a private
 * factory without changing its ordinary public import. Otherwise the root export or main applies.
 * Keep a missing path so the caller can report it as missing or unimportable.
 */
export function resolveExtensionEntry(dir: string, meta: InstalledExtensionPackage, mode: "public" | "factory" = "public"): string {
  if (mode === "factory" && meta.imports && typeof meta.imports === "object" && Object.hasOwn(meta.imports, "#cotal-plugin")) {
    const target = (meta.imports as Record<string, unknown>)["#cotal-plugin"];
    // The private entry must be a plain package-relative file, never another package or an escape.
    if (typeof target !== "string" || !/^\.\/(?:[\w.-]+\/)*[\w.-]+\.m?js$/.test(target) || target.slice(2).split("/").some(part => part === "." || part === ".." || part.toLowerCase() === "node_modules"))
      throw new Error("package imports #cotal-plugin must name a local JavaScript file");
    return join(dir, target);
  }
  const exported = exportedEntry(meta);
  const path = join(dir, exported ?? meta.main ?? "index.js");
  const entry = statSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) return path;
  if (!entry && (exported !== undefined || meta.main === undefined)) return path;
  try {
    return createRequire(join(dir, "package.json")).resolve(path);
  } catch {
    return path;
  }
}

/** Diagnose a missing export against the same metadata snapshot used to link and import a legacy extension. */
function importFailure(pkg: string, version: string, e: unknown, remedy: string, meta: InstalledExtensionPackage): Error {
  const message = e instanceof Error ? e.message : String(e);
  const missing = /The requested module '([^']+)' does not provide an export named '([^']+)'/.exec(message);
  if (!missing) return new ExtensionLoadError(`extension ${pkg}@${version} failed to import: ${message} - ${remedy}`);

  const [, peer, symbol] = missing;
  const head = `extension ${pkg}@${version} failed to import: it needs \`${symbol}\` from ${peer}`;
  const skew = diagnosePeerSkew(pkg, version, peer, meta.peerDependencies?.[peer]);
  if (!skew) {
    return new ExtensionLoadError(
      `${head}, which the linked ${peer} does not export. This cotal cannot locate its own ${peer} to compare against, ` +
        `so neither side can be named as behind - compare the two installs before reinstalling either.`,
    );
  }
  const at = `the linked ${peer} ${skew.peerVersion} at ${skew.peerPath} does not export it`;
  switch (skew.side) {
    case "peer-behind":
      return new ExtensionLoadError(
        `${head}, and ${at}. The installed ${peer} is BEHIND: ${skew.because} - ` +
          `${upgradeRemedy(skew.peerPath, skew.needsAtLeast)}. Reinstalling the extension cannot add an export to an ` +
          `older ${peer}.`,
      );
    case "same-version":
      return new ExtensionLoadError(
        `${head}, and ${at}. Both packages report ${skew.peerVersion}. ` +
          `Check the extension's import and the exports of the linked peer before replacing either build.`,
      );
    case "extension-behind":
      return new ExtensionLoadError(`${head}, and ${at}. The extension is the older side: ${skew.because} - ${remedy}`);
    case "unrankable":
      return new ExtensionLoadError(
        `${head}, and ${at}. Neither side can be named as behind: ${skew.because} - compare the two installs before ` +
          `reinstalling either.`,
      );
  }
}

/** Import a legacy package's entry, reusing the caller's validated metadata when supplied. */
export async function importExtensionEntry(pkg: string, version: string, remedy: string | (() => string), metadata?: InstalledExtensionPackage): Promise<void> {
  const advice = () => typeof remedy === "string" ? remedy : remedy();
  const dir = extensionPackageDir(pkg);
  const meta = metadata ?? installedExtensionPackage(pkg);
  if (!meta) throw new ExtensionLoadError(`extension ${pkg} is not installed at ${dir} - ${advice()}`);
  try {
    await import(pathToFileURL(resolveExtensionEntry(dir, meta)).href);
  } catch (e) {
    throw importFailure(pkg, version, e, advice(), meta);
  }
}

/** Serialize staging and validation so concurrent loads do not interleave registry writes. */
let loadChain: Promise<void> = Promise.resolve();

function enqueueLoad(load: () => Promise<void>): Promise<void> {
  const run = loadChain.then(load);
  loadChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** How long a load queues behind another process's live extension locks before refusing, in total for
 *  the pass and writer locks together. Another CLI process mid-install/load holds them for seconds, not
 *  minutes; a bounded wait lets this load follow it instead of failing a command that would have
 *  succeeded a moment later. The wait is asynchronous so the caller's event loop keeps running. */
const EXTENSION_LOCK_WAIT_MS = 5_000;

async function withExtensionLock(load: () => Promise<void>): Promise<void> {
  const release = await claimExtensionMutationLockAsync({
    label: "extension materialization",
    waitMs: EXTENSION_LOCK_WAIT_MS,
    timeoutMessage: (pid) => `extension install/remove is in progress (pid ${pid}) - retry after the active \`cotal ext\` command finishes`,
  });
  try {
    await load();
  } finally {
    release();
  }
}

/**
 * Verify the pin, resolve the entry, and import the package TRANSACTIONALLY and INVISIBLY. The
 * registrations stay private until the package satisfies its legacy or declared factory contract.
 */
export async function importInstalledExtension(ext: InstalledExtension, advertised: ExtensionRef, opts?: { requireCurrent?: boolean }): Promise<void> {
  return enqueueLoad(() => withExtensionLock(async () => {
    if (!opts?.requireCurrent && !ext.installId) {
      await loadOne(ext, advertised);
      return;
    }
    const entries = loadExtensionsManifest().extensions;
    reconcileExtensionScopes(entries);
    const current = entries.find((entry) => entry.pkg === ext.pkg);
    if (!current || !sameInstall(current, ext)) {
      const restart = current && extensionRestartReason(current);
      throw new Error(restart || `extension ${ext.pkg} changed while the command was selected; retry the command`);
    }
    await loadOne(current, advertised);
  }));
}

const loadedPlugins = new Map<string, { entry: InstalledExtension; scope?: { dispose(): void }; invalidImport?: Error }>();

function sameInstall(a: InstalledExtension, b: InstalledExtension): boolean {
  return a.version === b.version && a.installId === b.installId;
}

/** Dispose scopes whose published manifest entry has changed, without taking the writer lock. */
export function reconcileExtensionScopes(entries?: readonly InstalledExtension[]): boolean {
  if (!loadedPlugins.size) return false;
  const snapshot = entries ?? loadExtensionsManifest().extensions;
  const journal = join(connectorConfigDir(), ".extensions-promotion.json");
  if (!snapshot.length && existsSync(journal)) return false;
  const installed = new Map(snapshot.map((item) => [item.pkg, item]));
  let changed = false;
  for (const [pkg, loaded] of loadedPlugins) {
    const current = installed.get(pkg);
    if (!loaded.scope || (current && sameInstall(current, loaded.entry))) continue;
    loaded.scope.dispose();
    loaded.scope = undefined;
    changed = true;
  }
  return changed;
}

/** Why an already imported package cannot be activated at the manifest's current install ID. */
export function extensionRestartReason(entry: InstalledExtension, manager = false): string | undefined {
  const loaded = loadedPlugins.get(entry.pkg);
  if (!loaded || sameInstall(loaded.entry, entry)) return undefined;
  return manager
    ? `installed ${entry.pkg}@${entry.version}, this Manager loaded ${loaded.entry.version}; stop its seats and restart the Manager to use that plugin`
    : `installed ${entry.pkg}@${entry.version}, this process loaded ${loaded.entry.version}; restart the process to use that plugin`;
}

async function loadFactory(ext: InstalledExtension, onDisk: InstalledExtensionPackage, advertised: ExtensionRef): Promise<void> {
  const { pkg } = ext;
  const entry = resolveExtensionEntry(extensionPackageDir(pkg), onDisk, "factory");
  const declared = readPluginDeclaration(onDisk.cotal);
  if (!matchesInstalledPluginDeclaration(declared, ext))
    throw new Error(`the plugin declaration does not match the installed manifest. ${extensionReinstallAdvice(ext)}`);
  checkPluginCore(pkg, onDisk, declared, entry);
  // Record any attempted import. Node can retain evaluated dependencies even when an entry throws.
  const loaded = loadedPlugins.get(pkg) ?? { entry: ext };
  loadedPlugins.set(pkg, loaded);
  if (loaded.invalidImport) throw loaded.invalidImport;
  const imported = await registry.runStaged(() => import(pathToFileURL(entry).href)).catch((error: unknown) => {
    throw new Error(`failed to import: ${error instanceof Error ? error.message : String(error)} - ${extensionReinstallAdvice(ext)}`, { cause: error });
  });
  const { value: { default: factory }, staged: importWrites } = imported;
  if (importWrites.length) {
    loaded.invalidImport = new Error("the plugin entry registered outside its factory");
    throw loaded.invalidImport;
  }
  if (typeof factory !== "function") throw new Error("the plugin entry must export a default factory");
  const staged = await stagePlugin(registry, factory);
  const actual = pluginDeclaration(staged, declared.core);
  if (!samePluginDeclaration(actual, declared) || !declared.provides.some((item) => item.kind === advertised.kind && item.name === advertised.name))
    throw new Error(`the plugin factory does not match its cotal declaration. ${extensionReinstallAdvice(ext)}`);
  loaded.scope = commitPlugin(registry, staged);
}

async function loadOne(ext: InstalledExtension, advertised: ExtensionRef, manager = false): Promise<void> {
  const pkg = ext.pkg;
  const restart = extensionRestartReason(ext, manager);
  if (restart) throw new Error(restart);
  const checkLegacyPeer = pkg.startsWith("@cotal-ai/") && !isReleaseExtension(ext);
  // The Manager rechecks non-release legacy core ranges even for an already-loaded provider.
  const cached = registry.has(advertised.kind, advertised.name);
  if (cached && !(manager && checkLegacyPeer)) return;
  const onDisk = installedExtensionPackage(pkg);
  if (cached) {
    if (onDisk && onDisk.cotal === undefined && !ext.installId) assertLegacyCorePeer(ext, onDisk);
    return;
  }
  if (!onDisk) {
    throw new ExtensionLoadError(`extension ${pkg} is in the manifest but not installed at ${extensionPackageDir(pkg)} - ${extensionReinstallAdvice(ext)}`);
  }
  if (onDisk.version !== ext.version) {
    throw new Error(
      `extension ${pkg} is ${onDisk.version} on disk but the manifest pinned ${ext.version} (its cached command surface may be stale). ${extensionReinstallAdvice(ext)}`,
    );
  }
  if (onDisk.cotal === undefined) {
    if (ext.installId) throw new Error(`extension ${pkg}@${ext.version}: the installed plugin declaration is missing. ${extensionReinstallAdvice(ext)}`);
    await loadLegacy(ext, onDisk, advertised);
    return;
  }
  try { await loadFactory(ext, onDisk, advertised); }
  catch (error) { throw new Error(`extension ${pkg}@${ext.version}: ${(error as Error).message}`, { cause: error }); }
}

function assertLegacyCorePeer(ext: InstalledExtension, onDisk: InstalledExtensionPackage): void {
  if (ext.pkg.startsWith("@cotal-ai/") && !isReleaseExtension(ext)) {
    const coreProblem = extensionCorePeerProblem(ext.pkg, onDisk.peerDependencies?.["@cotal-ai/core"]);
    if (coreProblem) throw new Error(`${coreProblem} ${extensionReinstallAdvice(ext)}`);
  }
}

async function loadLegacy(ext: InstalledExtension, onDisk: InstalledExtensionPackage, advertised: ExtensionRef): Promise<void> {
  const { pkg } = ext;
  assertLegacyCorePeer(ext, onDisk);
  // The prefix is machine-global, but global installs, npx, and source worktrees are distinct hosts.
  // Rebind before the first import in this process so registration lands in this host's core registry.
  bindExtensionPeers([pkg], pkg, { operationMetadata: onDisk });
  // The import self-registers into OUR registry (core is linked); runStaged keeps those
  // registrations invisible until we've validated them, so a throw discards the stage untouched.
  const { staged } = await registry.runStaged(() =>
    importExtensionEntry(pkg, ext.version, () => extensionReinstallAdvice(ext), onDisk),
  );
  // Publish ONLY if the package advertised the requested provider. Otherwise commit NONE of its
  // registrations (never leave a package's other keys live when its advertised one is absent).
  if (!staged.some((r) => r.kind === advertised.kind && r.name === advertised.name)) {
    throw new Error(
      `extension ${pkg}@${ext.version} imported but did not register ${advertised.kind} "${advertised.name}" - ${extensionReinstallAdvice(ext)}`,
    );
  }
  registry.commitStaged(staged);
}

/**
 * Names an extension of `kind` is available under from the installed MANIFEST alone — no import, no
 * CLI process state. The manager and the seeding engine read this directly (the CLI's own
 * `extensionNames` additionally folds in registered names behind its `installedEnabled` gate). A
 * spawn/models path gating on this honors a live `cotal ext remove`, since a removed connector
 * leaves the manifest even while an earlier import keeps it in the registry.
 */
export function manifestExtensionNames(kind: string): string[] {
  const names = new Set<string>();
  for (const ext of loadExtensionsManifest().extensions.filter((entry) => !Object.hasOwn(BUILT_IN_PACKAGES, entry.pkg)))
    for (const ref of extensionProvides(ext)) if (ref.kind === kind) names.add(ref.name);
  return [...names].sort();
}

/**
 * Resolve a provider from the installed manifest, importing the package that advertised it. The
 * "already registered" short-circuit and any composition-root gating stay with the caller — this
 * ALWAYS consults the machine manifest. `hint(ref)` phrases the not-found error (the CLI names the
 * exact `cotal ext add <pkg>` for an official name; a bare caller gets the generic form).
 * `expectedGeneration` checks first-party manifest pins under the extension lock, even on a cache hit.
 */
export async function materializeFromManifest<T extends Extension = Extension>(
  ref: ExtensionRef,
  opts: { hint?: (ref: ExtensionRef) => string; expectedGeneration?: string } = {},
): Promise<T> {
  await enqueueLoad(() =>
    withExtensionLock(async () => {
      const extensions = loadExtensionsManifest().extensions;
      reconcileExtensionScopes(extensions);
      const ext = extensions.find((candidate) =>
        !Object.hasOwn(BUILT_IN_PACKAGES, candidate.pkg) && extensionProvides(candidate).some((provided) => provided.kind === ref.kind && provided.name === ref.name),
      );
      if (!ext) {
        throw new Error(
          opts.hint?.(ref) ?? `no installed extension provides ${ref.kind} "${ref.name}" - install it with \`cotal ext add <npm-package>\``,
        );
      }
      if (opts.expectedGeneration !== undefined && isReleaseExtension(ext) && ext.version !== opts.expectedGeneration) {
        const seeded = Object.values(SEEDED_EXTENSIONS).some((item) => item.pkg === ext.pkg);
        throw new Error(
          seeded
            ? `connector ${ext.pkg}@${ext.version} differs from this Manager's loaded generation ${opts.expectedGeneration}; stop its seats and restart the Manager from the installed CLI before launching new agents`
            : isBundledDesktopRuntime()
              ? `this Cotal app runs ${opts.expectedGeneration}, and another Cotal install on this account moved the shared extension ${ext.pkg} to ${ext.version}`
              : `extension ${ext.pkg}@${ext.version} differs from this Manager's loaded generation ${opts.expectedGeneration}; run \`cotal update --self\` to reconcile this installation, then stop its seats and restart the Manager from the installed CLI`,
        );
      }
      await loadOne(ext, ref, opts.expectedGeneration !== undefined);
    }),
  );
  return registry.resolve<T>(ref.kind, ref.name);
}
