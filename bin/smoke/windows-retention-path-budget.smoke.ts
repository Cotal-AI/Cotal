import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, win32 } from "node:path";

if (process.platform !== "win32") {
  console.log("UNRUN Windows connector path budget requires Windows");
  process.exit(0);
}

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cb-")));
try {
  const entry = join(root, "node_modules", "cotal-ai", "dist", "cotal.js");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, "");
  writeFileSync(join(dirname(dirname(entry)), "package.json"), '{"name":"cotal-ai","version":"0.192.0","bin":{"cotal":"./dist/cotal.js"}}');
  Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });
  delete process.env.XDG_CONFIG_HOME;
  process.env.APPDATA = join(root, "AppData", "Roaming");
  process.env.COTAL_HOME = join(root, "home");
  const workspace = await import("@cotal-ai/workspace");
  const { stageExtensions } = await import("../../implementations/cli/src/lib/extension-stage.js");
  workspace.retainConnectorConfig();
  const stage = stageExtensions();
  try {
    const config = join(process.env.APPDATA, "Cotal");
    const profile = win32.join("C:\\Users", "abcdefghijabcdefghij", "AppData", "Roaming", "Cotal");
    const prefix = win32.join(profile, relative(config, stage.prefix));
    const seeded = join(import.meta.dirname, "..", "seeded-connectors");
    const repo = join(import.meta.dirname, "../..");
    let longest = "";
    function inspect(directory: string, destination: string): void {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(destination, entry.name);
        if (path.length > longest.length) longest = path;
        if (entry.isDirectory()) inspect(join(directory, entry.name), path);
      }
    }
    for (const { srcDir } of Object.values(workspace.SEEDED_EXTENSIONS)) {
      const source = join(repo, srcDir);
      const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
      const payload = readdirSync(seeded).find(name => {
        try { return JSON.parse(readFileSync(join(seeded, name, "package.json"), "utf8")).name === manifest.name; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
      });
      assert.ok(payload, `missing seeded connector payload for ${manifest.name}`);
      const installed = join(prefix, "node_modules", manifest.name);
      inspect(join(seeded, payload), installed);
      const require = createRequire(join(source, "package.json"));
      for (const dep of Object.keys(manifest.dependencies ?? {})) {
        const dependency = realpathSync.native(join(source, "node_modules", dep));
        assert.ok(require.resolve.paths(dep)?.length, `dependency is not resolvable: ${dep}`);
        // A conflicting direct dependency can be nested under the connector rather than hoisted.
        inspect(dependency, join(installed, "node_modules", dep));
      }
    }
    assert.ok(longest, "no real seeded files measured");
    console.log(`Windows stage prefix (${prefix.length} chars): ${prefix}`);
    console.log(`Deepest measured seeded connector path (${longest.length} chars): ${longest}`);
    assert.ok(longest.length <= 240, "seeded connector stage must leave at least eight characters of margin below 248");
    console.log("COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0");
  } finally { stage.discard(); }
} finally { rmSync(root, { force: true, recursive: true, maxRetries: 5 }); }
