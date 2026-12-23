/**
 * The Claude connector uses the Agent SDK to read saved sessions. The SDK brings a whole Claude Code
 * program for each platform, which the connector never starts, so Cotal has npm put an empty package
 * in its place. These cells run real npm against a small registry on this computer: the connector
 * gets the SDK without the program, npm does not ask the registry for the program, and another
 * package that needs the same SDK still gets it, whichever of the two is installed last.
 * Broker-free, no public registry. Run: pnpm smoke:unused-programs
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { leaveOutUnusedPrograms, withoutUnusedPrograms } from "../src/lib/unused-programs.js";

const CONNECTOR = "@cotal-ai/connector-claude-code";
const SDK = "@anthropic-ai/claude-agent-sdk";
const connectorSource = resolve(dirname(fileURLToPath(import.meta.url)), "../../../extensions/connector-claude-code");
const run = promisify(execFile);
const windows = process.platform === "win32";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:COTAL_|npm_config_)/i.test(key)));

interface Manifest { name: string; version: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>; os?: string[]; cpu?: string[] }
const readManifest = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Manifest;

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}`, detail ?? ""); }
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-unused-programs-")));
const packages = new Map<string, { manifest: Manifest; bytes: Buffer }>();
const asked: string[] = [];
const registry = createServer((request, response) => {
  const path = decodeURIComponent(request.url!.slice(1));
  asked.push(path);
  const found = packages.get(path.replace(/\.tgz$/, ""));
  if (!found) { response.writeHead(404).end("{}"); return; }
  if (path.endsWith(".tgz")) { response.end(found.bytes); return; }
  const { manifest, bytes } = found;
  const dist = { tarball: `http://${request.headers.host}/${encodeURIComponent(manifest.name)}.tgz`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
  response.end(JSON.stringify({ name: manifest.name, "dist-tags": { latest: manifest.version }, versions: { [manifest.version]: { ...manifest, dist } } }));
});

try {
  await new Promise<void>((done) => registry.listen(0, "127.0.0.1", done));
  const npm = (cwd: string, ...args: string[]) => run("npm", [...args, `--registry=http://127.0.0.1:${(registry.address() as AddressInfo).port}/`,
    `--cache=${join(root, "cache")}`, `--userconfig=${join(root, "none")}`, "--no-audit", "--no-fund", "--update-notifier=false"], { cwd, env, shell: windows });
  const source = (manifest: Manifest) => {
    const dir = join(root, "src", manifest.name.replace("/", "_"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
    return dir;
  };
  const publish = async (manifest: Manifest) => {
    const dir = source(manifest);
    const { stdout } = await npm(dir, "pack", "--silent");
    packages.set(manifest.name, { manifest, bytes: readFileSync(join(dir, stdout.trim())) });
  };

  const connector = readManifest(join(connectorSource, "package.json"));
  const [sdkFolder, sdkSpec] = Object.entries(connector.dependencies ?? {}).find(([, spec]) => spec.startsWith(`npm:${SDK}@`)) ?? [];
  if (!sdkFolder || !sdkSpec) throw new Error(`${CONNECTOR} does not depend on ${SDK} under a name of its own`);
  const sdk = readManifest(join(connectorSource, "node_modules", sdkFolder, "package.json"));
  const programs = Object.keys(sdk.optionalDependencies ?? {});
  const leftOut = Object.keys(withoutUnusedPrograms({}, "empty.tgz")[CONNECTOR] as object);
  check("every program the SDK brings is left out", programs.length > 0 && JSON.stringify([...programs].sort()) === JSON.stringify([...leftOut].sort()), { programs, leftOut });

  const chosen = withoutUnusedPrograms({ [CONNECTOR]: "1.2.3", other: "4.5.6" }, "empty.tgz");
  check("a version already chosen for the connector and other overrides stay",
    (chosen[CONNECTOR] as Record<string, string>)["."] === "1.2.3" && chosen.other === "4.5.6", chosen);

  const target = `${process.platform}-${process.arch}`;
  const program = `${SDK}-${target}`;
  if (!programs.includes(program)) throw new Error(`the SDK has no program for ${target}`);
  await publish({ name: SDK, version: sdk.version, optionalDependencies: { [program]: sdk.version } });
  await publish({ name: program, version: sdk.version, os: [process.platform], cpu: [process.arch] });
  const connectorDir = source({ name: CONNECTOR, version: "1.0.0", dependencies: { [sdkFolder]: sdkSpec } });
  const otherDir = source({ name: "other-extension", version: "1.0.0", dependencies: { [SDK]: sdk.version } });

  const prefix = join(root, "extensions");
  const modules = (...path: string[]) => join(prefix, "node_modules", ...path);
  const manifestPath = join(prefix, "package.json");
  mkdirSync(prefix);
  const install = (dir: string) => npm(prefix, "install", "--save", "--install-links", "--include=optional", "--package-lock=true", "--legacy-peer-deps", dir);
  const sdkOfConnector = () => existsSync(modules(sdkFolder, "package.json")) || existsSync(modules(CONNECTOR, "node_modules", sdkFolder, "package.json"));
  // Where the lock and the disk both have the real program, not the empty package in its place.
  const installedPrograms = () => Object.entries((JSON.parse(readFileSync(join(prefix, "package-lock.json"), "utf8")) as { packages: Record<string, { resolved?: string }> }).packages)
    .filter(([key, entry]) => key.endsWith(program) && !entry.resolved?.startsWith("file:") && readManifest(join(prefix, key, "package.json")).name === program).map(([key]) => key);
  const askedForPrograms = () => asked.filter((path) => programs.some((name) => path.startsWith(name)));

  leaveOutUnusedPrograms(prefix);
  check("a folder with no package.json is left alone", !existsSync(manifestPath));
  writeFileSync(manifestPath, JSON.stringify({ name: "cotal-extensions", private: true }));
  await install(connectorDir);
  check("without the overrides npm installs the program", sdkOfConnector() && installedPrograms().length === 1, installedPrograms());

  leaveOutUnusedPrograms(prefix);
  rmSync(modules(CONNECTOR), { recursive: true });
  asked.length = 0;
  await install(connectorDir);
  check("the next install of the connector keeps the SDK and removes the program", sdkOfConnector() && installedPrograms().length === 0 && !existsSync(modules(program)), installedPrograms());
  await install(source({ name: "local-extension", version: "1.0.0" }));
  check("neither that install nor the next one asks the registry for a program", askedForPrograms().length === 0, askedForPrograms());

  await install(otherDir);
  check("another package that needs the SDK gets the program", existsSync(modules(SDK, "package.json")) && installedPrograms().length === 1 && sdkOfConnector(), installedPrograms());

  const before = readFileSync(manifestPath, "utf8");
  leaveOutUnusedPrograms(prefix);
  check("a second write changes nothing", readFileSync(manifestPath, "utf8") === before);
  rmSync(modules(CONNECTOR), { recursive: true });
  await install(connectorDir);
  check("installing the connector again leaves the other package's program in place", installedPrograms().length === 1 && sdkOfConnector(), installedPrograms());
} finally {
  registry.close();
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
