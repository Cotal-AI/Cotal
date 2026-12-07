import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Node visits these forwarding entry points and type-only files, but esbuild emits no code for
// them. Keep the exception exact so another file dropping out of the bundle fails the build.
const zeroPayload = [
  "@endo/cache-map/index.js",
  "@endo/env-options/index.js",
  "@endo/immutable-arraybuffer/shim.js",
  "ses/index.js",
  "ses/src/error/internal-types.js",
  "ses/src/error/types.js",
];

function dependencyPath(path) {
  return path.replaceAll(sep, "/").split("/node_modules/").at(-1);
}

const traceLoader = `
import { appendFileSync } from "node:fs";
let log;
export function initialize(path) { log = path; }
export async function resolve(specifier, context, next) {
  const result = await next(specifier, context);
  if (result.url.startsWith("file:")) appendFileSync(log, JSON.stringify(result.url) + "\\n");
  return result;
}
`;

const traceParent = `
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { pathToFileURL } from "node:url";
const [entry, loader, log] = process.argv.slice(1);
register(loader, { data: log });
// Importing in the parent traces the static modules without starting a program or applying lockdown.
await assert.rejects(import(entry), { message: "cotal-lang engine worker: no parent port; this module is a worker entry, not a library" });
for (const path of Object.keys(createRequire(entry).cache)) appendFileSync(log, JSON.stringify(pathToFileURL(path).href) + "\\n");
`;

export function assertWorkerGraph(root, scratch, outputInputs) {
  const entry = new URL("dist/engine/worker-entry.js", root).href;
  const log = join(scratch, "worker-modules.jsonl");
  const loader = `data:text/javascript,${encodeURIComponent(traceLoader)}`;
  const { NODE_OPTIONS: _nodeOptions, ...env } = process.env;
  execFileSync(process.execPath, ["--input-type=module", "-e", traceParent, entry, loader, log], { env, timeout: 15_000, windowsHide: true });
  const directory = fileURLToPath(root);
  const manifest = realpathSync(new URL("package.json", root));
  const canonical = path => realpathSync(path);
  // Compare file modules in the stock graph. Node built-ins and caller-selected handlers are not bundled.
  const nodePaths = readFileSync(log, "utf8").trim().split("\n")
    .map(line => canonical(fileURLToPath(JSON.parse(line))))
    // The build embeds the manifest version in the bundled artifact instead of loading the file.
    .filter(path => path !== manifest);
  const bundledPaths = Object.entries(outputInputs).filter(([, input]) => input.bytesInOutput > 0).map(([path]) => {
    if (path.startsWith("src/") || path.startsWith("src\\")) {
      path = join("dist", path.slice(4).replace(/\.ts$/, ".js"));
    }
    return canonical(resolve(directory, path));
  });
  const keys = paths => [...new Set(paths.map(path => relative(directory, path).split(sep).join("/")))].sort();
  const stockKeys = keys(nodePaths), bundledKeys = keys(bundledPaths);
  const missing = stockKeys.filter(path => !bundledKeys.includes(path));
  assert.deepEqual(missing.map(dependencyPath).sort(), zeroPayload, "unexpected stock modules have no bytes in the bundle");
  assert.deepEqual(bundledKeys, stockKeys.filter(path => !missing.includes(path)), "bundled output contains unexpected file modules");
  const sesRoots = paths => [...new Set(paths.flatMap(path => {
    const parts = path.split(sep), index = parts.lastIndexOf("ses");
    return parts[index - 1] === "node_modules" ? [parts.slice(0, index + 1).join(sep)] : [];
  }))].sort();
  const ses = sesRoots(nodePaths);
  assert.equal(ses.length, 1, "unbundled worker must load exactly one SES package");
  assert.deepEqual(sesRoots(bundledPaths), ses, "bundled worker must use the same SES package");
  const { version } = JSON.parse(readFileSync(join(ses[0], "package.json"), "utf8"));
  console.log(`workflow worker graph: ${bundledKeys.length} emitted modules match, ${missing.length} zero-payload modules, SES ${version}`);
}
