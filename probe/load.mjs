// Which files one request of the desktop window loads, and what each entry costs. Usage: load.mjs <runtime folder>
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const root = process.argv[2], node = process.argv[3] ?? process.execPath, home = mkdtempSync(join(tmpdir(), "load-"));
const hook = join(home, "hook.mjs"), out = join(home, "files.json");
writeFileSync(hook, `import { registerHooks } from "node:module"; import { writeFileSync } from "node:fs";
const seen = new Map(); registerHooks({ load(url, context, next) { const from = performance.now(); const got = next(url, context); seen.set(url, { size: got.source?.length ?? 0, ms: performance.now() - from, format: got.format }); return got; },
  resolve(spec, context, next) { const got = next(spec, context); (edges[got.url] ??= new Set()).add(context.parentURL ?? "entry"); return got; } });
const edges = {}; process.on("exit", () => writeFileSync(process.env.LOAD_OUT, JSON.stringify({ files: [...seen], edges: Object.entries(edges).map(([to, from]) => [to, [...from]]) })));`);
const env = { ...process.env, HOME: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(home, "c"), DO_NOT_TRACK: "1", LOAD_OUT: out };
const daemon = readdirSync(join(root, "dist", "daemon")).filter(name => name.endsWith(".js"));
console.log(`info files in dist/daemon: ${daemon.length}`);
const median = values => values.sort((a, b) => a - b)[values.length >> 1];
function time(entry) {
  const all = [];
  for (let i = 0; i < 7; i++) { const from = performance.now(); const ran = spawnSync(node, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(entry).href)}); process.exit(0)`], { env, encoding: "utf8" }); all.push(performance.now() - from); if (ran.status !== 0) return `failed: ${ran.stderr.split("\n").find(line => /Error/.test(line)) ?? ran.status}`; }
  return `${Math.round(median(all))} ms`;
}
function files(entry) {
  const ran = spawnSync(node, ["--import", pathToFileURL(hook).href, "--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(entry).href)}); process.exit(0)`], { env, encoding: "utf8" });
  if (ran.status !== 0) { console.log(`info ${relative(root, entry)}: ${ran.stderr.slice(0, 400)}`); return; }
  const { files, edges } = JSON.parse(readFileSync(out, "utf8")), own = files.filter(([url]) => url.startsWith("file:"));
  const groups = new Map();
  for (const [url, { size }] of own) { const path = relative(root, fileURLToPath(url)).split(sep), at = path.lastIndexOf("node_modules"); const name = at < 0 ? path.slice(0, 2).join("/") : path[at + 1].startsWith("@") ? path.slice(at + 1, at + 3).join("/") : path[at + 1]; const row = groups.get(name) ?? { files: 0, bytes: 0 }; row.files++; row.bytes += size; groups.set(name, row); }
  console.log(`row ${relative(root, entry)}: ${own.length} files, ${Math.round(own.reduce((sum, [, { size }]) => sum + size, 0) / 1024)} KB, ${time(entry)}`);
  for (const [name, { files, bytes }] of [...groups].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 22)) console.log(`  part ${name}: ${files} files, ${Math.round(bytes / 1024)} KB`);
  return { own, edges: new Map(edges) };
}
console.log(`row node that does nothing: ${(() => { const all = []; for (let i = 0; i < 7; i++) { const from = performance.now(); spawnSync(node, ["-e", ""], { env }); all.push(performance.now() - from); } return Math.round(median(all)); })()} ms`);
const whole = files(join(root, "dist", "daemon", "command.js"));
for (const name of ["desktop.js", "desktop-agent-apps.js", "client.js", "setup.js", "repair.js", "install.js", "auto-update.js", "server.js", "manager.js", "account-state.js", "endpoint.js"]) if (existsSync(join(root, "dist", "daemon", name))) files(join(root, "dist", "daemon", name));
if (whole) {
  console.log("info the 25 largest files of command.js and who asks for them");
  for (const [url, { size, ms }] of whole.own.sort((a, b) => b[1].size - a[1].size).slice(0, 25)) console.log(`  file ${relative(root, fileURLToPath(url))}: ${Math.round(size / 1024)} KB, read ${ms.toFixed(1)} ms, asked for by ${(whole.edges.get(url) ?? []).slice(0, 4).map(from => from.startsWith("file:") ? relative(root, fileURLToPath(from)) : from).join(" ; ")}`);
}
console.log(`info packages: ${statSync(root).isDirectory() ? "read" : "no"}`);
