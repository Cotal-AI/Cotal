/**
 * Connector source reaches the mesh through the agent's event plane and its tools, never through
 * the agent's endpoint. This suite reads every TypeScript source file under `extensions/<name>/src`
 * and fails on any `.ep` read off another object, such as `agent.ep`, `mesh.ep` or `deps.agent.ep`,
 * or any `["ep"]` index. A class reading its own `this.ep` is its own field and is allowed: the
 * agent and the emitter hold their endpoint there. A function named `ep` (`ep()`) is not a read.
 *
 * Run: pnpm smoke:connector-endpoint-boundary
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();

const extensions = fileURLToPath(new URL("../../", import.meta.url));
const READ = /(?<!\bthis)\.ep\b(?!\s*[:(=])|\[\s*["']ep["']\s*\]/;

/** Source with comments removed, so a sentence that mentions `agent.ep` is not a use of it. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

try {
  const files: string[] = [];
  for (const pkg of readdirSync(extensions, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const src = join(extensions, pkg.name, "src");
    let entries: string[];
    try {
      entries = readdirSync(src, { recursive: true, encoding: "utf8" });
    } catch {
      continue;
    }
    for (const entry of entries)
      if (/\.(ts|mts|cts)$/.test(entry) && !entry.endsWith(".d.ts") && !entry.split(/[\\/]/).includes("node_modules"))
        files.push(join(pkg.name, "src", entry));
  }
  check("control: the walk found connector sources, connector-core's agent.ts among them",
    files.length > 100 && files.some((f) => f.endsWith(join("connector-core", "src", "agent.ts"))), files.length);
  const reads: string[] = [];
  for (const file of files) {
    const lines = code(readFileSync(join(extensions, file), "utf8")).split("\n");
    lines.forEach((line, i) => { if (READ.test(line)) reads.push(`${file}:${i + 1}: ${line.trim()}`); });
  }
  check("no connector source reads another object's endpoint", reads.length === 0, reads);
  check("control: the rule catches an adapter's read", READ.test("principalKey(agent.ep.principal.owner") && READ.test("endpoint: this.mesh.ep,"));
  check("control: the rule passes a class's own field and a function named ep", !READ.test("this.ep.retryNow();") && !READ.test("const ep = () => this.endpoint();") && !READ.test("ep().multicast(text)"));
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  finish();
}
