// The release script's `cotal` plugin runs once installed: every hooks module it loads is in the
// tree, and a hooks module that loads a file the asset list omits fails the script.
//
// The script writes beside the repo root it lives in, so each case copies it into a scratch root
// whose other inputs link to this checkout's. It needs the claude connector built.
// Run: pnpm smoke:materialize-claude-plugin
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { emitSentinel } from "../bin/smoke/sentinel.mjs";
import { nativeDir, nativeFile, sha256, sourceHashes, sdk } from "../packages/workspace/scripts/native-contract.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const connector = join("extensions", "connector-claude-code");
let failed = 0;
let passed = 0;
const check = (label, ok, extra) => {
  console.log(`  ${ok ? "✓" : "FAIL"} ${label}${ok || extra === undefined ? "" : ` — ${extra}`}`);
  if (!ok) failed++;
  else passed++;
};

/** A scratch repo root holding a copy of the script, its claude connector placed by `linkConnector`. */
function scratchRoot(base, linkConnector, arches = ["x64", "arm64"]) {
  const root = mkdtempSync(join(base, "root-"));
  mkdirSync(join(root, "scripts"));
  for (const script of ["materialize-claude-plugin.mjs", "check-mcp-docs-stamp.mjs"]) copyFileSync(join(repo, "scripts", script), join(root, "scripts", script));
  const contract = "packages/workspace/scripts/native-contract.mjs";
  mkdirSync(join(root, dirname(contract)), { recursive: true });
  copyFileSync(join(repo, contract), join(root, contract));
  for (const path of ["node_modules", "LICENSE", "NOTICE", join("bin", "package.json"), join("implementations", "cli", "cotal-skills"),
    "packages/workspace/scripts/build-native.mjs", "packages/workspace/native"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(join(repo, path), join(root, path));
  }
  mkdirSync(dirname(join(root, connector)), { recursive: true });
  linkConnector(join(root, connector));
  for (const arch of arches) linkNative(root, arch);
  return root;
}

/** Ordinary CI need not have both native builds. Use a PE header fixture for file-copy/validation coverage there. */
function linkNative(root, arch) {
  const dir = join(root, "packages", "workspace", "build", "Release", `win32-${arch}`);
  mkdirSync(dirname(dir), { recursive: true });
  const real = nativeDir("win32", arch);
  if (existsSync(real)) {
    symlinkSync(real, dir, "junction");
    return;
  }
  mkdirSync(dir);
  const bytes = Buffer.alloc(96);
  bytes.write("MZ");
  bytes.writeUInt32LE(64, 60);
  bytes.write("PE\0\0", 64);
  bytes.writeUInt16LE(arch === "x64" ? 0x8664 : 0xaa64, 68);
  bytes.writeUInt16LE(0x2000, 86);
  writeFileSync(join(dir, nativeFile("win32")), bytes);
  writeFileSync(join(dir, "build.json"), JSON.stringify({
    version: 1, platform: "win32", arch, nodeApi: 8, source: "1".repeat(40), sourceHashes: sourceHashes(),
    nodeHeaders: sdk.version, headersSha256: sdk.headers, librarySha256: sdk.libraries[arch],
    compiler: "fixture", windowsSdk: "fixture", sha256: sha256(bytes),
  }));
}

const materialize = (root) => spawnSync(process.execPath, [join(root, "scripts", "materialize-claude-plugin.mjs")], { encoding: "utf8" });

const base = mkdtempSync(join(tmpdir(), "cotal-materialize-"));
try {
  console.log("the release tree");
  {
    const root = scratchRoot(base, (dest) => symlinkSync(join(repo, connector), dest));
    const run = materialize(root);
    check("the script writes the cotal plugin", run.status === 0, run.stderr);
    for (const arch of ["x64", "arm64"]) {
      const file = nativeFile("win32");
      const actual = join(root, "claude-plugin", "cotal", "native", `win32-${arch}`, file);
      const source = join(root, "packages", "workspace", "build", "Release", `win32-${arch}`, file);
      check(`the Git marketplace carries the verified Windows ${arch} binding`, run.status === 0 && readFileSync(actual).equals(readFileSync(source)));
    }
    let loaded;
    try {
      const hooks = await import(pathToFileURL(join(root, "claude-plugin", "cotal", "hooks", "index.js")).href);
      hooks.register(() => {});
      loaded = "ok";
    } catch (error) {
      loaded = error.message;
    }
    check("its hooks/index.js loads every module it imports, and registers", loaded === "ok", loaded);
  }
  {
    const root = scratchRoot(base, (dest) => symlinkSync(join(repo, connector), dest), ["x64"]);
    const run = materialize(root);
    check("a missing Windows binding refuses marketplace assembly", run.status !== 0 && run.stderr.includes("win32-arm64"), run.stderr);
  }
  {
    // The connector as links to this one's files, with a hooks/index.js that also imports a module
    // the script's asset list does not name.
    const root = scratchRoot(base, (dest) => {
      mkdirSync(join(dest, "hooks"), { recursive: true });
      for (const entry of readdirSync(join(repo, connector))) if (entry !== "hooks") symlinkSync(join(repo, connector, entry), join(dest, entry));
      for (const entry of readdirSync(join(repo, connector, "hooks"))) if (entry !== "index.js") symlinkSync(join(repo, connector, "hooks", entry), join(dest, "hooks", entry));
      writeFileSync(join(dest, "hooks", "index.js"), "import { more } from './more.js';\nexport function register() { more(); }\n");
      writeFileSync(join(dest, "hooks", "more.js"), "export function more() {}\n");
    });
    const run = materialize(root);
    check("a hooks module that imports a file the asset list omits fails the script, naming the file",
      run.status !== 0 && run.stderr.includes("hooks/more.js"), `exit ${run.status}: ${run.stderr.trim().split("\n").at(-1)}`);
  }
} finally {
  rmSync(base, { recursive: true, force: true });
}
console.log(failed === 0 ? "all passed" : `${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0) process.exit(1);
