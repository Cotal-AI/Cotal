// Write the committed Claude Code plugin tree, claude-plugin/cotal and claude-plugin/cotal-skills,
// that the repo's .claude-plugin/marketplace.json lists. Run: `node scripts/materialize-claude-plugin.mjs`.
//
// Claude Code installs a plugin from a git source by copying that one directory at a pinned commit
// into its cache, so the directory must hold every file its MCP config and hooks reference. It also
// keeps an installed plugin until the manifest version changes. The source directories hold
// neither: the connector's dist/ is gitignored and the skills are copied in by `cotal setup`. This
// copies the same assets `cotal setup` copies (the claude connector's src/setup.ts), includes
// both Windows architectures, and stamps both manifests with the release version (bin/package.json).
//
// `pnpm ci:version` runs it with the verified Windows builds after versioning and rebuilding the
// connector, so the bundles carry the version they are stamped with. Each plugin directory is
// rebuilt and swapped in whole. Missing assets or a stale bundle abort the assembly.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkMcpDocsStamp } from "./check-mcp-docs-stamp.mjs";
import { nativeDir, nativeFile, verifyNative } from "../packages/workspace/scripts/native-contract.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const connector = join(repoRoot, "extensions", "connector-claude-code");
const out = join(repoRoot, "claude-plugin");
const version = JSON.parse(readFileSync(join(repoRoot, "bin", "package.json"), "utf8")).version;
if (!version) throw new Error("materialize-claude-plugin: no version in bin/package.json");

const windowsAssets = ["x64", "arm64"].map((arch) => {
  const dir = nativeDir("win32", arch);
  verifyNative("win32", arch, dir, process.env.NATIVE_SOURCE);
  const file = nativeFile("win32");
  return [join(dir, file), `native/win32-${arch}/${file}`];
});
const legal = [
  [join(repoRoot, "LICENSE"), "LICENSE"],
  [join(repoRoot, "NOTICE"), "NOTICE"],
];
// [source, destination inside the plugin directory]
const plugins = {
  cotal: [
    ...[".claude-plugin/plugin.json", ".mcp.json", "hooks/hooks.json", "hooks/index.js", "hooks/native-wake.js", "hooks/commands.js", "hooks/server-back.js", "hooks/stream.js", "hooks/hold.js", "types/index.d.ts", "monitors/monitors.json", "dist/seat.cjs", "dist/mcp.cjs", "dist/docs-bundle.bin", "dist/docs-index.bin", "dist/hook.cjs", "dist/monitor.cjs", "dist/command-reader.cjs"].map((asset) => [join(connector, asset), asset]),
    ...windowsAssets,
    [join(connector, "PLUGIN.md"), "README.md"],
    ...legal,
  ],
  "cotal-skills": [
    [join(connector, "skills-plugin", ".claude-plugin", "plugin.json"), ".claude-plugin/plugin.json"],
    [join(connector, "skills-plugin", "README.md"), "README.md"],
    [join(repoRoot, "implementations", "cli", "cotal-skills", "skills"), "skills"],
    ...legal,
  ],
};

/** Every `${CLAUDE_PLUGIN_ROOT}/<path>` an installed plugin will run, read from its own configs. */
function referencedPaths(dir) {
  const refs = [];
  for (const config of [".mcp.json", "hooks/hooks.json", "monitors/monitors.json"]) {
    if (!existsSync(join(dir, config))) continue;
    for (const match of readFileSync(join(dir, config), "utf8").matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"\\\s]+)/g)) refs.push(match[1]);
  }
  return refs;
}

// A relative module specifier in an import, a dynamic import or a require.
const RELATIVE_SPECIFIER = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;

/** Every file the hooks modules load by a relative specifier, from the modules hooks.json names. */
function hookModulePaths(dir) {
  const config = join(dir, "hooks", "hooks.json");
  if (!existsSync(config)) return [];
  const found = new Set((JSON.parse(readFileSync(config, "utf8")).modules ?? []).map((module) => join("hooks", module)));
  // A Set visits what is added while it is iterated, so this walks the whole import graph.
  for (const path of found) {
    if (!existsSync(join(dir, path))) continue;
    for (const match of readFileSync(join(dir, path), "utf8").matchAll(RELATIVE_SPECIFIER)) found.add(join(dirname(path), match[1]));
  }
  return [...found];
}

/** The types contract the manifest names, which Claude Code reads before it loads the hooks module. */
function manifestPaths(dir) {
  const manifest = join(dir, ".claude-plugin", "plugin.json");
  if (!existsSync(manifest)) return [];
  const { types } = JSON.parse(readFileSync(manifest, "utf8"));
  return typeof types === "string" ? [types.replace(/^\.\//, "")] : [];
}

function verify(name, dir) {
  for (const ref of [...referencedPaths(dir), ...hookModulePaths(dir), ...manifestPaths(dir)])
    if (!existsSync(join(dir, ref))) throw new Error(`materialize-claude-plugin: ${name} references ${ref}, which is not in the plugin directory`);
  if (name === "cotal") {
    // The standalone constant also stamps the MCP server. The payload itself may be compressed.
    const mcp = readFileSync(join(dir, "dist", "mcp.cjs"), "utf8");
    checkMcpDocsStamp(mcp, version);
    // Each data file must be the one this mcp.cjs was built with: its digest is in the loader.
    for (const file of ["docs-bundle.bin", "docs-index.bin"]) {
      const digest = createHash("sha256").update(readFileSync(join(dir, "dist", file))).digest("hex");
      if (!mcp.includes(`"${digest}"`)) throw new Error(`materialize-claude-plugin: dist/${file} is not the one dist/mcp.cjs was built with; rebuild @cotal-ai/connector-claude-code first`);
    }
  }
  if (name === "cotal-skills") {
    const skills = readdirSync(join(dir, "skills"), { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(dir, "skills", e.name, "SKILL.md")));
    if (skills.length === 0) throw new Error("materialize-claude-plugin: cotal-skills has no skills/<name>/SKILL.md");
  }
}

for (const [name, assets] of Object.entries(plugins)) {
  const dest = join(out, name);
  const staging = `${dest}.staging`;
  rmSync(staging, { recursive: true, force: true });
  try {
    for (const [source, asset] of assets) {
      if (!existsSync(source)) throw new Error(`materialize-claude-plugin: ${name} source missing: ${source}`);
      mkdirSync(dirname(join(staging, asset)), { recursive: true });
      cpSync(source, join(staging, asset), { recursive: true, dereference: true });
    }
    const manifestPath = join(staging, ".claude-plugin", "plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.version = version;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    verify(name, staging);
    rmSync(dest, { recursive: true, force: true });
    renameSync(staging, dest);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  console.log(`claude-plugin/${name} ${version}`);
}
