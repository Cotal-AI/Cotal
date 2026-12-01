import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { assertWorkerGraph } from "./assert-worker-graph.mjs";

const root = new URL("../", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const outfile = "dist/engine/worker-entry.retained.js";

const bundle = await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ["src/engine/worker-entry.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  metafile: true,
  write: false,
  define: { retainedWorkerBuildVersion: JSON.stringify(version) },
});
const output = bundle.outputFiles[0];
const scratch = mkdtempSync(join(tmpdir(), "lang-worker-graph-"));
try {
  assertWorkerGraph(root, scratch, bundle.metafile.outputs[outfile].inputs);
  const digest = createHash("sha256").update(output.contents).digest("hex");
  const header = Buffer.from(`// retained worker ${JSON.stringify(version)} ${digest}\n`);
  writeFileSync(output.path, Buffer.concat([header, output.contents]));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
