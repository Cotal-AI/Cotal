import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { assertWorkerGraph } from "./assert-worker-graph.mjs";

const root = new URL("../", import.meta.url);
const outfile = "dist/engine/worker-entry.retained.js";

/** Bundle the worker for the package version declared by its destination. */
export async function buildRetainedWorker(version, destination = new URL(outfile, root)) {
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
    writeFileSync(destination, Buffer.concat([header, output.contents]));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  await buildRetainedWorker(version);
}
