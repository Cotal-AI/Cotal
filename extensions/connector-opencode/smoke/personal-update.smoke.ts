/** An update never rewrites what a running OpenCode may have loaded: it stages the plugin in `next/`,
 *  and the entry promotes it on the next start. Loaded detection treats anything it cannot read as
 *  loaded. Run: tsx extensions/connector-opencode/smoke/personal-update.smoke.ts */
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promote } from "../src/personal-loader.js";
import { pluginLoaded, RESTART_WARNING } from "../src/setup.js";

let pass = 0;
const check = (name: string, ok: unknown) => { assert.ok(ok, name); pass++; console.log(`  ✓ ${name}`); };
const dir = mkdtempSync(join(tmpdir(), "cotal-opencode-update-"));
const folder = (name: string, release: string) => {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "plugin.js"), `export default ${JSON.stringify(release)};\n`);
  writeFileSync(join(dir, name, "release"), `${release}\n`);
};

try {
  check("no lease reads as not loaded", pluginLoaded(dir, () => true) === false);
  writeFileSync(join(dir, "loaded.json"), JSON.stringify({ pid: 4242 }));
  check("a live pid reads as loaded", pluginLoaded(dir, () => true) === true);
  check("a pid that is gone reads as not loaded", pluginLoaded(dir, () => false) === false);
  check("a pid whose liveness cannot be checked reads as loaded", pluginLoaded(dir, () => undefined) === true);
  writeFileSync(join(dir, "loaded.json"), "{not json");
  check("an unreadable lease reads as loaded", pluginLoaded(dir, () => false) === true);
  writeFileSync(join(dir, "loaded.json"), JSON.stringify({ pid: "x" }));
  check("a lease without a pid reads as loaded", pluginLoaded(dir, () => false) === true);

  folder("current", "1.0.0");
  promote(dir);
  check("with nothing staged the running plugin is untouched", readFileSync(join(dir, "current", "release"), "utf8").trim() === "1.0.0");
  folder("next", "1.1.0");
  check("a staged update leaves current/ as the running server loaded it", readFileSync(join(dir, "current", "release"), "utf8").trim() === "1.0.0");
  promote(dir);
  check("the next start promotes the staged plugin and clears next/",
    readFileSync(join(dir, "current", "release"), "utf8").trim() === "1.1.0" && !existsSync(join(dir, "next")) &&
    readFileSync(join(dir, "current", "plugin.js"), "utf8").includes("1.1.0"));
  mkdirSync(join(dir, "next"));
  promote(dir);
  check("a partial next/ without its release is never promoted", readFileSync(join(dir, "current", "release"), "utf8").trim() === "1.1.0");
  check("the restart warning says it restarts every chat", RESTART_WARNING.includes("restarts every OpenCode chat you have open"));
  console.log(`personal-update: ${pass} checks passed`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
