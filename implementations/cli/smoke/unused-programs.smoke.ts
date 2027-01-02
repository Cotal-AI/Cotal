/**
 * The Claude connector uses the Agent SDK to read saved sessions. The SDK brings a whole Claude Code
 * program for each platform, which the connector never starts, so Cotal has npm put an empty package
 * in its place. These cells run real npm against a small registry on this computer: the connector
 * gets the SDK without the program, npm does not ask the registry for the program, and another
 * package that needs the same SDK still gets it, whichever of the two is installed last. The empty
 * package itself has to be on disk where the lock says, in a new folder, on a repeat, over a program
 * that was there before, after its archive was damaged and in a folder named by a relative path.
 * Broker-free, no public registry. Run: pnpm smoke:unused-programs
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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
  let cache = join(root, "cache");
  const npm = (cwd: string, ...args: string[]) => run("npm", [...args, `--registry=http://127.0.0.1:${(registry.address() as AddressInfo).port}/`,
    `--cache=${cache}`, `--userconfig=${join(root, "none")}`, "--no-audit", "--no-fund", "--update-notifier=false"], { cwd, env, shell: windows });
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
  const [sdkFolder, sdkSpec] = Object.entries(connector.optionalDependencies ?? {}).find(([, spec]) => spec.startsWith(`npm:${SDK}@`)) ?? [];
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
  const connectorDir = source({ name: CONNECTOR, version: "1.0.0", optionalDependencies: { [sdkFolder]: sdkSpec } });
  const otherDir = source({ name: "other-extension", version: "1.0.0", dependencies: { [SDK]: sdk.version } });

  let prefix = join(root, "extensions");
  const modules = (...path: string[]) => join(prefix, "node_modules", ...path);
  const manifestPath = join(prefix, "package.json");
  mkdirSync(prefix);
  const newFolder = () => writeFileSync(join(prefix, "package.json"), JSON.stringify({ name: "cotal-extensions", private: true }));
  const install = (dir: string) => npm(prefix, "install", "--save", "--install-links", "--include=optional", "--package-lock=true", "--legacy-peer-deps", dir);
  const sdkOfConnector = () => existsSync(modules(sdkFolder, "package.json")) || existsSync(modules(CONNECTOR, "node_modules", sdkFolder, "package.json"));
  // This platform's program in the lock, and the package that is on disk at each place the lock gives.
  const locked = () => Object.entries((JSON.parse(readFileSync(join(prefix, "package-lock.json"), "utf8")) as { packages: Record<string, { resolved?: string }> }).packages)
    .filter(([key]) => key.endsWith(program)).map(([key, { resolved }]) => ({ key, resolved, onDisk: existsSync(join(prefix, key, "package.json")) ? readManifest(join(prefix, key, "package.json")).name : undefined }));
  const installedPrograms = () => locked().filter(({ resolved, onDisk }) => !resolved?.startsWith("file:") && onDisk === program).map(({ key }) => key);
  const emptyPackages = () => locked().filter(({ resolved, onDisk }) => resolved?.startsWith("file:") && resolved.endsWith("unused-program.tgz") && onDisk === "cotal-unused-program").map(({ key }) => key);
  const askedForPrograms = () => asked.filter((path) => programs.some((name) => path.startsWith(name)));

  leaveOutUnusedPrograms(prefix);
  check("a folder with no package.json is left alone", !existsSync(manifestPath));
  newFolder();
  await install(connectorDir);
  check("without the overrides npm installs the program", sdkOfConnector() && installedPrograms().length === 1, installedPrograms());

  leaveOutUnusedPrograms(prefix);
  rmSync(modules(CONNECTOR), { recursive: true });
  asked.length = 0;
  await install(connectorDir);
  check("the next install of the connector keeps the SDK and has the empty package in the program's place", sdkOfConnector() && installedPrograms().length === 0 && emptyPackages().length === 1 && locked().length === 1, locked());
  await install(source({ name: "local-extension", version: "1.0.0" }));
  check("neither that install nor the next one asks the registry for a program", askedForPrograms().length === 0, askedForPrograms());

  await install(otherDir);
  check("another package that needs the SDK gets the program, and the connector keeps the empty one", existsSync(modules(SDK, "package.json")) && installedPrograms().length === 1 && emptyPackages().length === 1 && sdkOfConnector(), locked());

  const before = readFileSync(manifestPath, "utf8");
  leaveOutUnusedPrograms(prefix);
  check("a second write changes nothing", readFileSync(manifestPath, "utf8") === before);
  rmSync(modules(CONNECTOR), { recursive: true });
  await install(connectorDir);
  check("installing the connector again leaves the other package's program in place", installedPrograms().length === 1 && emptyPackages().length === 1 && sdkOfConnector(), locked());

  prefix = join(root, "clean");
  mkdirSync(prefix);
  newFolder();
  leaveOutUnusedPrograms(prefix);
  asked.length = 0;
  for (const what of ["a first install in a new folder", "the same install again", "an install after the connector's folder was removed"]) {
    if (what.startsWith("an install")) rmSync(modules(CONNECTOR), { recursive: true });
    await install(connectorDir);
    check(`${what} has the SDK and the empty package, and asks for no program`,
      sdkOfConnector() && locked().length === 1 && emptyPackages().length === 1 && askedForPrograms().length === 0, { locked: locked(), asked: askedForPrograms() });
  }

  const archive = join(prefix, "unused-program.tgz"), whole = readFileSync(archive);
  for (const [what, bytes] of [["cut short", whole.subarray(0, 40)], ["empty", Buffer.alloc(0)]] as const) {
    writeFileSync(archive, bytes);
    rmSync(join(prefix, "node_modules"), { recursive: true });
    cache = join(root, `cache ${what}`); // npm keeps a copy of an archive it installed before
    leaveOutUnusedPrograms(prefix);
    const failure = await install(connectorDir).then(() => undefined, (error: Error) => error.message.slice(-600));
    check(`an archive that was left ${what} is written again, and the install has the empty package`,
      failure === undefined && readFileSync(archive).equals(whole) && emptyPackages().length === 1, failure ?? locked());
  }

  const cwd = process.cwd();
  process.chdir(root);
  try { leaveOutUnusedPrograms(relative(root, prefix)); } finally { process.chdir(cwd); }
  const named = Object.values((JSON.parse(readFileSync(join(prefix, "package.json"), "utf8")) as { overrides: Record<string, Record<string, string>> }).overrides[CONNECTOR]!);
  await install(source({ name: "local-extension", version: "1.0.0" }));
  const relativeFailure = await npm(prefix, "remove", "--install-links", "--include=optional", "--legacy-peer-deps", "local-extension").then(() => undefined, (error: Error) => error.message.slice(-600));
  check("a prefix given by a relative path still names the archive by its full path, and npm finds it",
    named.length > 0 && named.every((spec) => spec === `file:${archive}`) && relativeFailure === undefined && emptyPackages().length === 1, { named: named.slice(0, 1), failure: relativeFailure });
} finally {
  registry.close();
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
