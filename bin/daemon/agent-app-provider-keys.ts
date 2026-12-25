/** The provider names a status command must not inherit, per connector. The list is the connector's own export, written into a data file at
 *  build time and read here as JSON, never run. Any doubt is a refusal that says nothing about the data: no name, path or version. */
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installedExtensionVersion, isReleaseExtension, loadExtensionsManifest } from "@cotal-ai/workspace";

const FILTERED: ReadonlyMap<string, string> = new Map([["claude auth status", "@cotal-ai/connector-claude-code"]]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The names for `pkg` from the data text, or a refusal. `installed` is the version a person added by themselves: another one than the data's
 *  is refused; none is not. */
export function keysFrom(text: string | undefined, pkg: string, installed: string | undefined): readonly string[] {
  const refuse = () => new Error("provider keys unavailable");
  if (text === undefined) throw refuse();
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw refuse(); }
  const entry = isRecord(data) && data.v === 1 && isRecord(data.connectors) && Object.hasOwn(data.connectors, pkg) ? data.connectors[pkg] : undefined;
  if (!isRecord(entry) || typeof entry.version !== "string") throw refuse();
  const keys = entry.keys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.some(name => typeof name !== "string" || name === "")) throw refuse();
  if (installed !== undefined && installed !== entry.version) throw refuse();
  return keys as readonly string[];
}

/** The built data file, found as shippedInstallers finds seeded-installers.json (desktop-agent-apps.ts). That module cannot be imported here:
 *  it imports this one through agent-app-status.ts. */
function builtData(): string | undefined {
  const parent = dirname(dirname(fileURLToPath(import.meta.url)));
  const binRoot = basename(parent) === "dist" ? dirname(parent) : parent;
  try { return readFileSync(join(binRoot, "dist", "daemon", "provider-keys.json"), "utf8"); } catch { return undefined; }
}

/** The version of a connector the person added in a version of their own. One that Cotal ships itself is brought to the running version before
 *  an agent starts (generation.ts), so an older copy that is still on the computer says nothing about how Claude Code is started. */
function addedVersion(pkg: string): string | undefined {
  const entry = loadExtensionsManifest().extensions.find(item => item.pkg === pkg);
  return entry === undefined || isReleaseExtension(entry) ? undefined : installedExtensionVersion(pkg);
}

/** The names to remove from the environment of the declared status command: none for a connector with no entry, otherwise its list, or a refusal. */
export function providerKeysFor(declared: readonly string[]): readonly string[] {
  const pkg = FILTERED.get(declared.join(" "));
  return pkg === undefined ? [] : keysFrom(builtData(), pkg, addedVersion(pkg));
}
