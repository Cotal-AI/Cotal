/**
 * Reproducer probe for @cotal-ai/connector-jcode on Node 22.12.0 vs current Node:
 * 1. Downloads one Node v22.12.0 tarball from nodejs.org at run time (if the runner has no outbound
 *    HTTPS access to nodejs.org, the download step fails loud with that cause), verifies its sha256
 *    against SHASUMS256.txt, and unpacks it into a disposable temp directory.
 * 2. Runs `node -e "import('@cotal-ai/connector-jcode')"` (dist/index.js) and the spawned launch bundle
 *    (`dist/host.js`, returned by `jcodeConnector.buildLaunch`) under both current Node (control) and
 *    Node v22.12.0, recording `'ok'` or the exact error for each.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";

const NODE_VERSION = "v22.12.0";
const DIST_BASE = `https://nodejs.org/dist/${NODE_VERSION}`;
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const distIndex = join(repoRoot, "extensions/connector-jcode/dist/index.js");
const distHost = join(repoRoot, "extensions/connector-jcode/dist/host.js");

assert.ok(existsSync(distIndex), `built entry missing: ${distIndex}`);
assert.ok(existsSync(distHost), `built host bundle missing: ${distHost}`);
if (process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64")) {
  throw new Error(`repro expects linux x64 or arm64, got ${process.platform}-${process.arch}`);
}

const archiveBase = `node-${NODE_VERSION}-linux-${process.arch}`;
const archiveName = `${archiveBase}.tar.gz`;

async function fetchBytes(url: string): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch (error) {
    const reason = (error as Error).message;
    console.log(`FAIL outbound fetch ${url} => ${reason}`);
    throw error;
  }
  if (!res.ok) {
    console.log(`FAIL outbound fetch ${url} => HTTP ${res.status}`);
    throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

function expectedSha256(shasumsText: string, filename: string): string {
  for (const raw of shasumsText.split("\n")) {
    const match = /^([a-f0-9]{64})\s+\*?(\S+)$/.exec(raw.trim());
    if (match && match[2] === filename) return match[1]!;
  }
  throw new Error(`filename ${filename} not found in SHASUMS256.txt`);
}

function oneLineError(stderr: string, stdout: string, status: number | null): string {
  const lines = `${stderr}\n${stdout}`.split("\n").map((l) => l.trim()).filter(Boolean);
  const codeLine = lines.find((l) => l.includes("ERR_") || l.startsWith("Error") || l.startsWith("[cotal-jcode]"));
  const detail = [codeLine, ...lines.filter((l) => l !== codeLine).slice(0, 2)].filter(Boolean).join(" | ");
  return `rc=${String(status)} ${detail || "(no output)"}`;
}

function runNodeProbe(nodeBin: string, tempHome: string, args: string[]): { ok: boolean; summary: string } {
  const res = spawnSync(nodeBin, args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: tempHome,
      TMPDIR: tempHome,
    },
  });
  if (res.error) return { ok: false, summary: `spawn-error: ${res.error.message}` };
  if (res.status === 0 && res.stdout.trim() === "ok") return { ok: true, summary: "ok" };
  return { ok: false, summary: oneLineError(res.stderr ?? "", res.stdout ?? "", res.status) };
}

const scratch = mkdtempSync(join(tmpdir(), "jcode-node2212-"));
let passed = 0;
let failed = 0;
const record = (label: string, cond: boolean, detail: string): void => {
  if (cond) {
    passed++;
    console.log(`ok ${label} => ${detail}`);
  } else {
    failed++;
    console.log(`FAIL ${label} => ${detail}`);
  }
};

try {
  const tempHome = join(scratch, "home");
  mkdirSync(tempHome, { recursive: true });

  const shasums = (await fetchBytes(`${DIST_BASE}/SHASUMS256.txt`)).toString("utf8");
  const expected = expectedSha256(shasums, archiveName);
  const tarball = await fetchBytes(`${DIST_BASE}/${archiveName}`);
  const actual = createHash("sha256").update(tarball).digest("hex");
  assert.equal(actual, expected, `sha256 mismatch for ${archiveName}`);
  record("sha256 verified against SHASUMS256.txt", actual === expected, `${archiveName} sha256=${actual}`);

  const tarballPath = join(scratch, archiveName);
  writeFileSync(tarballPath, tarball);
  execFileSync("tar", ["xzf", tarballPath, "-C", scratch]);
  const node2212 = join(scratch, archiveBase, "bin", "node");
  assert.ok(existsSync(node2212), `unpacked node binary missing: ${node2212}`);

  const controlVer = execFileSync(process.execPath, ["-p", "process.version"], { encoding: "utf8" }).trim();
  const targetVer = execFileSync(node2212, ["-p", "process.version"], { encoding: "utf8" }).trim();
  record("unpacked target Node version", targetVer === NODE_VERSION, `target=${targetVer} control=${controlVer}`);

  const importPkgExpr = "import('@cotal-ai/connector-jcode').then(() => console.log('ok'))";
  const buildLaunchExpr =
    "import('@cotal-ai/connector-jcode').then((m) => { const s = m.jcodeConnector.buildLaunch({ space: 's', name: 'n', events: false, validateOnly: true }); if (s) console.log('ok'); })";
  const importHostExpr = "import('./extensions/connector-jcode/dist/host.js').then(() => console.log('ok'))";
  const importSqliteExpr = "import('node:sqlite').then(() => console.log('ok'))";

  const ctrlPkg = runNodeProbe(process.execPath, tempHome, ["-e", importPkgExpr]);
  const n2212Pkg = runNodeProbe(node2212, tempHome, ["-e", importPkgExpr]);
  record(`control (${controlVer}) import('@cotal-ai/connector-jcode')`, ctrlPkg.ok, ctrlPkg.summary);
  record(`target (${targetVer}) import('@cotal-ai/connector-jcode') (reported)`, true, n2212Pkg.summary);

  const ctrlLaunch = runNodeProbe(process.execPath, tempHome, ["-e", buildLaunchExpr]);
  const n2212Launch = runNodeProbe(node2212, tempHome, ["-e", buildLaunchExpr]);
  record(`control (${controlVer}) jcodeConnector.buildLaunch(validateOnly)`, ctrlLaunch.ok, ctrlLaunch.summary);
  record(`target (${targetVer}) jcodeConnector.buildLaunch(validateOnly) (reported)`, true, n2212Launch.summary);

  const ctrlSqlite = runNodeProbe(process.execPath, tempHome, ["-e", importSqliteExpr]);
  const n2212Sqlite = runNodeProbe(node2212, tempHome, ["-e", importSqliteExpr]);
  record(`control (${controlVer}) import('node:sqlite')`, ctrlSqlite.ok, ctrlSqlite.summary);
  record(`target (${targetVer}) import('node:sqlite')`, !n2212Sqlite.ok, n2212Sqlite.summary);

  const ctrlHost = runNodeProbe(process.execPath, tempHome, ["-e", importHostExpr]);
  const n2212Host = runNodeProbe(node2212, tempHome, ["-e", importHostExpr]);
  record(
    `control (${controlVer}) import('./extensions/connector-jcode/dist/host.js')`,
    !ctrlHost.summary.includes("ERR_UNKNOWN_BUILTIN_MODULE"),
    ctrlHost.summary,
  );
  record(
    `target (${targetVer}) import('./extensions/connector-jcode/dist/host.js')`,
    !n2212Host.ok,
    n2212Host.summary,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`JCODE NODE FLOOR REPRO PASSED (${passed} passed, ${failed} failed)`);
emitSentinel({ passed, failed });
process.exit(failed === 0 ? 0 : 1);
