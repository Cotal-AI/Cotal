// Build step for `cotal-ai`: write the checked POSIX per-user installer folders declared by each
// built-in connector into `bin/dist/daemon/seeded-installers.json`, so both source-checkout gates
// (`pnpm build`) and the packed `cotal-ai` / desktop runtime read one connector-derived table
// without regex-parsing TypeScript sources or reading seed authority internals.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registry } from "@cotal-ai/core";
import { checkedHarnessInstall, SEEDED_EXTENSIONS } from "@cotal-ai/workspace";

const binRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(binRoot, "..");

const modules = {};
for (const [name, { pkg, srcDir }] of Object.entries(SEEDED_EXTENSIONS)) {
  if (name === "web") continue;
  const entry = join(repoRoot, srcDir, "dist", "index.js");
  if (!existsSync(entry)) {
    throw new Error(`first-party extension ${pkg} is not built (no dist at ${srcDir}) - run \`pnpm --filter cotal-ai... build\` first`);
  }
  modules[name] = await import(pathToFileURL(entry).href);
}

const byName = new Map(registry.all("connector").map((connector) => [connector.name, connector]));
const installers = {};
const apps = [];
for (const name of Object.keys(SEEDED_EXTENSIONS)) {
  const connector = byName.get(name);
  if (!connector?.install) continue;
  const checked = checkedHarnessInstall(connector.name, connector.requires ?? [], connector.install);
  apps.push({ name, pkg: SEEDED_EXTENSIONS[name].pkg, requires: connector.requires, install: checked, ...(connector.unmanagedOn ? { unmanagedOn: connector.unmanagedOn } : {}) });
  const dirs = Object.fromEntries(
    ["darwin", "linux"].flatMap((os) => (checked.installers[os] ? [[os, checked.installers[os].binDir]] : [])),
  );
  if (Object.keys(dirs).length) installers[name] = dirs;
}

// The provider names a status command must not inherit are the Claude Code connector's own export, never a copy. Anything but a plain list fails the build.
const claude = SEEDED_EXTENSIONS.claude;
const keys = modules.claude?.CLAUDE_PROVIDER_KEYS;
if (!Array.isArray(keys) || keys.length === 0 || keys.some((key) => typeof key !== "string" || key === "") || new Set(keys).size !== keys.length) {
  throw new Error(`${claude.pkg} does not export a non-empty list of unique provider names as CLAUDE_PROVIDER_KEYS - rebuild it with \`pnpm --filter cotal-ai... build\``);
}
const umbrellaVersion = JSON.parse(readFileSync(join(binRoot, "package.json"), "utf8")).version;
const connectorVersion = JSON.parse(readFileSync(join(repoRoot, claude.srcDir, "package.json"), "utf8")).version;
if (connectorVersion !== umbrellaVersion) {
  throw new Error(`seeded extension ${claude.pkg} is version "${connectorVersion}" but cotal-ai is "${umbrellaVersion}" - the fixed changeset group must version every bundled extension in lockstep with the umbrella`);
}

const outDir = join(binRoot, "dist", "daemon");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "seeded-installers.json"), `${JSON.stringify({ v: 1, installers, apps }, null, 2)}\n`);
writeFileSync(join(outDir, "provider-keys.json"), `${JSON.stringify({ v: 1, connectors: { [claude.pkg]: { version: connectorVersion, keys } } }, null, 2)}\n`);
