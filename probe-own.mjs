/** Puts the programs built from this checkout in place of the installed release's: its own `dist` and that of each Cotal package, and the native reader. */
import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const runtime = process.argv[2];
let put = 0;
for (const from of ["bin", ...["packages", "implementations", "extensions"].flatMap(group => readdirSync(group).map(name => join(group, name)))]) {
  if (!existsSync(join(from, "package.json")) || !existsSync(join(from, "dist"))) continue;
  const { name } = JSON.parse(readFileSync(join(from, "package.json"), "utf8")), to = name === "cotal-ai" ? runtime : join(runtime, "node_modules", name);
  if (!existsSync(join(to, "package.json"))) continue;
  rmSync(join(to, "dist"), { recursive: true });
  cpSync(join(from, "dist"), join(to, "dist"), { recursive: true, filter: path => !/\.(d\.ts|map|tsbuildinfo)$/.test(path) });
  put++;
}
// The service sets the connectors up from here, and checks them against the program's own list.
rmSync(join(runtime, "seeded-connectors"), { recursive: true });
cpSync(join("bin", "seeded-connectors"), join(runtime, "seeded-connectors"), { recursive: true });
const reader = join("build", "Release", "win32-x64", "creation.node"), to = join(runtime, "node_modules", "@cotal-ai", "workspace", reader);
if (!existsSync(to)) throw new Error("the installed release has its reader somewhere else");
cpSync(join("packages", "workspace", reader), to);
if (put < 5) throw new Error(`only ${put} packages`);
console.log(`${put} packages and the native reader come from this checkout`);
