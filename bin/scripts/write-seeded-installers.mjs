// Build step for `cotal-ai`: write the checked POSIX per-user installer folders declared by each
// built-in connector into `bin/dist/daemon/seeded-installers.json`, so both source-checkout gates
// (`pnpm build`) and the packed `cotal-ai` / desktop runtime read one connector-derived table
// without regex-parsing TypeScript sources or reading seed authority internals.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readPluginDeclaration, SEEDED_EXTENSIONS } from "@cotal-ai/workspace";

const binRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(binRoot, "..");

const installers = {};
const apps = [];
for (const [name, { pkg, srcDir }] of Object.entries(SEEDED_EXTENSIONS)) {
  const metadata = JSON.parse(readFileSync(join(repoRoot, srcDir, "package.json"), "utf8"));
  if (metadata.name !== pkg) throw new Error(`${srcDir}: expected package ${pkg}`);
  const connector = readPluginDeclaration(metadata.cotal).connectors.find(row => row.name === name);
  if (!connector) throw new Error(`${pkg}: missing declaration for connector ${name}`);
  const { install, requires } = connector;
  if (!install) continue;
  apps.push({ name, pkg, requires, install });
  const dirs = Object.fromEntries(
    ["darwin", "linux"].flatMap((os) => (install.installers[os] ? [[os, install.installers[os].binDir]] : [])),
  );
  if (Object.keys(dirs).length) installers[name] = dirs;
}

const outDir = join(binRoot, "dist", "daemon");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "seeded-installers.json"), `${JSON.stringify({ v: 1, installers, apps }, null, 2)}\n`);
