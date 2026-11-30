import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { assertWorkerGraph } from "./assert-worker-graph.mjs";

const root = new URL("../", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

const bundle = await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ["src/engine/worker-entry.ts"],
  outfile: "dist/engine/worker-entry.retained.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  metafile: true,
  write: false,
  define: { COTAL_WORKER_PACKAGE_VERSION: JSON.stringify(version) },
});
const output = bundle.outputFiles[0];
const scratch = mkdtempSync(join(tmpdir(), "lang-worker-graph-"));
try {
  assertWorkerGraph(root, scratch, Object.keys(bundle.metafile.inputs));
  writeFileSync(output.path, output.contents);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
