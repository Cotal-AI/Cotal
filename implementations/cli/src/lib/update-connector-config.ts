import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";
import { CommandFailure, connectorConfigDir, ownerRefusalOf, homeCotalDir, isCommandFailure, loadExtensionsManifest, prepareConnectorConfigForUpdate, protectedLocalDirectory, repairConnectorSelection, restoreConnectorManifestAccessForUpdate, type UnreadableConnectorSelection } from "@cotal-ai/workspace";
import { reclaimAbandonedExtensionStages, recoverExtensionPromotion } from "./extension-stage.js";
import { wordOwnerRefusal } from "./update-owner-repair.js";

/** First-use setup is pending only when there is no sign of earlier connector setup. */
export function connectorBootstrapPending(): boolean {
  try {
    const absent = (root: string, names: string[]): boolean => names.every(name => !lstatSync(join(root, name), { throwIfNoEntry: false }));
    const global = globalConfigDir();
    for (const config of new Set([connectorConfigDir(), global])) {
      if (!absent(config, ["seed", "extensions", ".extensions.lock", ".extensions-promotion.json"])) return false;
    }
    if (!absent(homeCotalDir(), ["claude-plugin", "codex-plugin"])) return false;
    const installs = join(global, "installs");
    const directory = lstatSync(installs, { throwIfNoEntry: false });
    if (directory && (!directory.isDirectory() || readdirSync(installs).some(name => /^[a-f0-9]{64}$/.test(name) || process.platform === "win32" && /^[a-f0-9]{24}$/.test(name)))) return false;
    return !hasNativeConnectorRegistration();
  } catch { return false; }
}

/** Read only the app-owned records that can outlive the Cotal configuration and marketplace. */
function hasNativeConnectorRegistration(): boolean {
  const home = homedir();
  const env = process.env;
  const claude = env.CLAUDE_CONFIG_DIR?.trim();
  const cache = env.CLAUDE_CODE_PLUGIN_CACHE_DIR?.trim() || join(claude || join(home, ".claude"), "plugins");
  const plugins = nativeRecord(join(cache, "installed_plugins.json"), "plugins");
  if (["cotal@cotal-mesh", "cotal-skills@cotal-mesh"].some(key => {
    const entries = plugins[key];
    return entries !== undefined && (!Array.isArray(entries) || entries.length > 0);
  })) return true;
  if (Object.hasOwn(nativeRecord(join(claude || home, ".claude.json"), "mcpServers"), "cotal")) return true;

  // Match the locations and legacy entry recognized by the Claude Desktop setup provider.
  const desktop = process.platform === "darwin" ? join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
    : process.platform === "win32" && env.APPDATA ? join(env.APPDATA, "Claude", "claude_desktop_config.json") : undefined;
  if (desktop) {
    const servers = nativeRecord(desktop, "mcpServers");
    const args = (servers.cotal as { args?: unknown } | undefined)?.args;
    if (Object.hasOwn(servers, "cotal-desktop") || (Array.isArray(args) && args.includes("--desktop"))) return true;
  }

  const codex = env.CODEX_HOME?.trim() || join(home, ".codex");
  return !!lstatSync(join(codex, "plugins", "cache", "cotal-mesh"), { throwIfNoEntry: false });
}

function nativeRecord(path: string, key: string): Record<string, unknown> {
  // An unreadable or malformed record cannot prove the absence of a registration.
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return {};
  if (!(file.isSymbolicLink() ? statSync(path) : file).isFile()) throw new Error("invalid harness config file");
  const text = readFileSync(path, "utf8");
  const config: unknown = text.trim() ? JSON.parse(text) : {};
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("invalid harness config");
  const record = (config as Record<string, unknown>)[key];
  if (record === undefined) return {};
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("invalid harness registration records");
  return record as Record<string, unknown>;
}

/** Check the closest existing ancestor outside the Cotal folder, whose modes update does not repair. */
export function assertConfigAncestorProtected(): void {
  let path = globalConfigDir();
  if (existsSync(path)) path = dirname(path);
  while (!existsSync(path)) {
    const parent = dirname(path);
    if (parent === path) return;
    path = parent;
  }
  // Owned private configuration reached through a symlink is supported.
  try { path = realpathSync(path); } catch { /* Check the existing path below. */ }
  if (!statSync(path).isDirectory()) return;
  protectedLocalDirectory(path, "the Cotal config folder");
}

export function manifestAccessReporter(report: (line: string) => void): () => void {
  let reported = false;
  return () => {
    if (reported) return;
    reported = true;
    report("Restored owner access to the extensions manifest.");
  };
}

export function prepareUpdateConnectorConfig(staged: boolean, onChange?: () => void, onModeChange?: () => void, reportManifestAccess?: () => void): boolean {
  const prepare = (): void => {
    if (reportManifestAccess && restoreConnectorManifestAccessForUpdate(true)) reportManifestAccess();
    prepareConnectorConfigForUpdate(onChange, onModeChange);
  };
  if (staged) prepare();
  const recovered = recoverExtensionPromotion(staged, onChange);
  if (recovered && staged) prepare();
  if (!recovered) reclaimAbandonedExtensionStages();
  return recovered;
}

export function connectorConfigPreflightFailure(error: unknown, changed: boolean): CommandFailure {
  if (isCommandFailure(error)) {
    if (!changed || error.native?.outcome !== "not-executed") return error;
    const { outcome: _, ...rest } = error.native;
    return new CommandFailure(error.outcome, error.code, error.message, {
      remedy: error.remedy, native: Object.keys(rest).length ? rest : undefined,
      target: error.target, changed: error.changed, cause: error.cause,
      selfContained: error.selfContained, given: error.given, remedyIsCommand: error.remedyIsCommand,
    });
  }
  const detail = error instanceof Error ? error.message : String(error);
  const sentence = wordOwnerRefusal(error);
  if (sentence !== undefined) return new CommandFailure("refused", "PERMISSION_DENIED", sentence, { target: { path: ownerRefusalOf(error)!.folder }, ...(changed ? {} : { native: { outcome: "not-executed" } }) });
  return new CommandFailure("refused", "PERMISSION_DENIED", `Cannot prepare the Cotal connector configuration: ${detail}. No CLI update was staged.`, {
    ...(changed ? {} : { native: { outcome: "not-executed" } }),
    remedy: "Correct the reported connector configuration problem, then run `cotal update --self` again.",
  });
}

/** Validate the inventory after recovery because built-in self-update skips the extension overlay. */
export function restoreUpdateManifestAccess(staged: boolean, report: () => void): void {
  try { loadExtensionsManifest(); }
  catch (error) {
    const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
    if (!staged || !isCommandFailure(error) || error.code !== "PERMISSION_DENIED" ||
        cause?.syscall !== "open" || !restoreConnectorManifestAccessForUpdate(false)) throw error;
    report();
    loadExtensionsManifest();
  }
}

/** Repair the selection before the updater checks installed extension dependencies. */
export function repairUpdateConnectorSelection(staged: boolean, report: (line: string) => void, onModeChange?: () => void): boolean {
  const setAside = repairConnectorSelection();
  if (!setAside.length) return false;
  report(`Set aside unreadable connector selection: ${setAside.map(path => JSON.stringify(path)).join(", ")}`);
  prepareUpdateConnectorConfig(staged, undefined, onModeChange);
  return true;
}

export function repairCurrentUpdateConnectorSelection(staged: boolean, refusal: UnreadableConnectorSelection, report: (line: string) => void, onModeChange?: () => void): boolean {
  try {
    repairUpdateConnectorSelection(staged, report, onModeChange);
    loadExtensionsManifest();
    return true;
  } catch (error) {
    report(refusal.message);
    const detail = error instanceof Error ? error.message : String(error);
    if (detail !== refusal.message) report(detail);
    return false;
  }
}
