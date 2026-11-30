import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ["src/engine/worker-entry.ts"],
  outfile: "dist/engine/worker-entry.retained.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  define: { COTAL_WORKER_PACKAGE_VERSION: JSON.stringify(version) },
});
