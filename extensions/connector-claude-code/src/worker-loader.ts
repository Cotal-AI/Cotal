import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createPrivateRecord, mkSecretDir } from "@cotal-ai/core";
import type { ClaudeWorkerModule } from "./seat-surface.js";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const CLAUDE_PKG = "@cotal-ai/connector-claude-code";
const COMPANION_ASSETS = ["docs-index.bin", "docs-bundle.bin"] as const;
const ALLOWED_UPGRADE_KEYS = new Set(["op", "targetVersion", "workerSha256"]);

export function compareSemver(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) throw new Error(`cannot compare non-semver versions: ${a} vs ${b}`);
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (pa === pb) return 0;
  if (pa === undefined) return 1;
  if (pb === undefined) return -1;
  return pa < pb ? -1 : 1;
}

function assertStrictSemver(version: string): void {
  if (!SEMVER_RE.test(version) || version.includes("/") || version.includes("\\") || version.includes("..")) {
    throw new Error(`invalid connector version: ${version}`);
  }
}

/** Closed parser for `{ op: "upgrade-connector", targetVersion, workerSha256 }` frames. */
export function parseUpgradeRequest(frame: Record<string, unknown>, currentVersion: string): { targetVersion: string; workerSha256: string } {
  const extra = Object.keys(frame).filter((k) => !ALLOWED_UPGRADE_KEYS.has(k));
  if (extra.length > 0) throw new Error(`upgrade-connector refuses unexpected fields: ${extra.join(", ")}`);
  const targetVersion = frame.targetVersion;
  const workerSha256 = frame.workerSha256;
  if (typeof targetVersion !== "string") throw new Error("upgrade-connector requires string targetVersion");
  assertStrictSemver(targetVersion);
  if (typeof workerSha256 !== "string" || !SHA256_RE.test(workerSha256)) {
    throw new Error("upgrade-connector requires 64-hex workerSha256");
  }
  if (compareSemver(targetVersion, currentVersion) <= 0) {
    throw new Error(`refusing connector downgrade or same-version target ${targetVersion} (running ${currentVersion})`);
  }
  return { targetVersion, workerSha256: workerSha256.toLowerCase() };
}

export interface OwnClaudeAnchor {
  readonly fromBuild: boolean;
  readonly hostDir: string;
  readonly pkgDir: string;
  readonly ownVersion: string;
  readonly ownSetsDir: string | undefined;
  readonly ownEntry: string | undefined;
}

export interface LoadedClaudeWorker {
  readonly mod: ClaudeWorkerModule;
  readonly stageDir: string | undefined;
  readonly sha256: string | undefined;
  cleanup(): void;
}

function checkOwnerAndMode(stat: { uid: number; mode: number }, filePath: string, opts: { allowRoot?: boolean; privateDir?: boolean } = {}): void {
  if (process.platform === "win32") return;
  if (typeof process.getuid === "function") {
    const uid = process.getuid();
    if (stat.uid !== uid && !(opts.allowRoot && stat.uid === 0)) {
      throw new Error(`owner mismatch at ${filePath}`);
    }
  }
  const forbidden = opts.privateDir ? 0o077 : 0o002;
  if ((stat.mode & forbidden) !== 0) {
    throw new Error(`permissive mode at ${filePath}`);
  }
}

export function readFileNoFollow(filePath: string, allowRoot = false): Buffer {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`expected regular file at ${filePath}`);
    checkOwnerAndMode(stat, filePath, { allowRoot });
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function assertPrivateOwnedAncestors(target: string, stopAt: string, opts: { allowRoot?: boolean; privateDir?: boolean } = {}): void {
  const stop = resolve(stopAt);
  let cur = resolve(target);
  for (;;) {
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) throw new Error(`symlink refused in worker path: ${cur}`);
    checkOwnerAndMode(st, cur, opts);
    if (cur === stop) return;
    const parent = dirname(cur);
    if (parent === cur) throw new Error(`worker path escapes trust anchor: ${target}`);
    cur = parent;
  }
}

function parsePackageVersion(pkgJsonPath: string, allowRoot = false): string {
  const raw = JSON.parse(readFileNoFollow(pkgJsonPath, allowRoot).toString("utf8")) as { name?: unknown; version?: unknown };
  if (raw.name !== CLAUDE_PKG || typeof raw.version !== "string") {
    throw new Error(`unexpected package manifest at ${pkgJsonPath}`);
  }
  assertStrictSemver(raw.version);
  return raw.version;
}

function deriveSeededAnchor(pkgDir: string, ownVersion: string): { ownSetsDir: string; ownEntry: string } | undefined {
  if (basename(pkgDir) !== "connector-claude-code") return undefined;
  const scopeDir = dirname(pkgDir);
  if (basename(scopeDir) !== "@cotal-ai") return undefined;
  const nmDir = dirname(scopeDir);
  if (basename(nmDir) !== "node_modules") return undefined;
  const extDir = dirname(nmDir);
  if (basename(extDir) !== "extensions") return undefined;
  const cotalDir = dirname(extDir);
  if (basename(cotalDir) !== "cotal") return undefined;
  const verDir = dirname(cotalDir);
  if (basename(verDir) !== ownVersion) return undefined;
  const setsDir = dirname(verDir);
  if (basename(setsDir) !== "sets") return undefined;
  const selPath = join(verDir, "selection.json");
  if (!existsSync(selPath)) return undefined;
  const selection = JSON.parse(readFileNoFollow(selPath).toString("utf8")) as { entry?: unknown; version?: unknown };
  if (typeof selection.entry !== "string" || selection.version !== ownVersion) return undefined;
  return { ownSetsDir: setsDir, ownEntry: selection.entry };
}

export function deriveOwnClaudeAnchor(hostDirRaw: string): OwnClaudeAnchor {
  const hostDir = realpathSync(hostDirRaw);
  const fromBuild = basename(hostDir) === "dist";
  const pkgDir = resolve(hostDir, "..");
  const ownVersion = parsePackageVersion(join(pkgDir, "package.json"), true);
  const seeded = fromBuild ? deriveSeededAnchor(pkgDir, ownVersion) : undefined;
  return {
    fromBuild,
    hostDir,
    pkgDir,
    ownVersion,
    ownSetsDir: seeded?.ownSetsDir,
    ownEntry: seeded?.ownEntry,
  };
}

export function verifySeededClaudeWorker(setsDir: string, ownEntry: string, targetVersion: string): string {
  assertStrictSemver(targetVersion);
  const verDir = join(setsDir, targetVersion);
  assertPrivateOwnedAncestors(verDir, setsDir, { privateDir: true });
  const selection = JSON.parse(readFileNoFollow(join(verDir, "selection.json")).toString("utf8")) as { entry?: unknown; version?: unknown };
  if (selection.entry !== ownEntry || selection.version !== targetVersion) {
    throw new Error(`selection record mismatch for ${targetVersion}`);
  }
  const targetRoot = join(verDir, "cotal");
  assertPrivateOwnedAncestors(targetRoot, verDir, { privateDir: true });
  const rootStat = lstatSync(targetRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error(`invalid set root for ${targetVersion}`);
  const manifestPath = join(targetRoot, "extensions", "extensions.json");
  const manifest = JSON.parse(readFileNoFollow(manifestPath).toString("utf8")) as { extensions?: Array<{ pkg?: unknown; version?: unknown; source?: unknown }> };
  const entry = manifest.extensions?.find((item) => item.pkg === CLAUDE_PKG);
  if (!entry || entry.source !== "seeded" || entry.version !== targetVersion) {
    throw new Error(`seeded manifest check failed for ${CLAUDE_PKG}@${targetVersion}`);
  }
  const pkgDir = join(targetRoot, "extensions", "node_modules", "@cotal-ai", "connector-claude-code");
  const onDiskVersion = parsePackageVersion(join(pkgDir, "package.json"));
  if (onDiskVersion !== targetVersion) throw new Error(`package version mismatch: got ${onDiskVersion}, want ${targetVersion}`);
  const workerPath = join(pkgDir, "dist", "mcp-worker.cjs");
  assertPrivateOwnedAncestors(workerPath, setsDir);
  const realRoot = realpathSync(targetRoot);
  const realWorker = realpathSync(workerPath);
  if (!realWorker.startsWith(realRoot + sep)) throw new Error("worker resolves outside target set root");
  return workerPath;
}

function verifyExpectedHash(actualHex: string, expectedHex: string): void {
  if (!SHA256_RE.test(expectedHex)) throw new Error("invalid expected worker sha256");
  const a = Buffer.from(actualHex.toLowerCase(), "hex");
  const b = Buffer.from(expectedHex.toLowerCase(), "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error("worker sha256 mismatch");
}

/** Read `workerPath` through one O_NOFOLLOW fd, verify SHA-256, stage private `0600` copy in `0700` dir, and load it. */
export function stageAndLoadClaudeWorker(
  workerPath: string,
  stageRoot: string,
  opts: { expectedSha256?: string; expectedVersion?: string; allowRoot?: boolean } = {},
): LoadedClaudeWorker {
  const allowRoot = opts.allowRoot === true;
  const bytes = readFileNoFollow(workerPath, allowRoot);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (opts.expectedSha256 !== undefined) verifyExpectedHash(sha256, opts.expectedSha256);

  mkSecretDir(stageRoot);
  const stageDir = join(stageRoot, randomBytes(16).toString("hex"));
  mkSecretDir(stageDir);
  const cleanup = (): void => { rmSync(stageDir, { recursive: true, force: true }); };

  try {
    const privateCopy = join(stageDir, "mcp-worker.cjs");
    createPrivateRecord(privateCopy, bytes);
    const srcDir = dirname(workerPath);
    for (const asset of COMPANION_ASSETS) {
      const srcAsset = join(srcDir, asset);
      if (existsSync(srcAsset)) createPrivateRecord(join(stageDir, asset), readFileNoFollow(srcAsset, allowRoot));
    }
    const req = createRequire(privateCopy);
    const mod = req(privateCopy) as Partial<ClaudeWorkerModule>;
    if (mod.WORKER_API_VERSION !== 1 || typeof mod.createClaudeWorker !== "function" || typeof mod.connectorVersion !== "function") {
      throw new Error("worker module missing required exports");
    }
    if (opts.expectedVersion !== undefined && mod.connectorVersion() !== opts.expectedVersion) {
      throw new Error(`worker reported version ${mod.connectorVersion()}, expected ${opts.expectedVersion}`);
    }
    return { mod: mod as ClaudeWorkerModule, stageDir, sha256, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function loadCandidateClaudeWorker(
  anchor: OwnClaudeAnchor,
  stageRoot: string,
  req: { currentVersion: string; targetVersion: string; workerSha256: string },
): LoadedClaudeWorker {
  assertStrictSemver(req.targetVersion);
  if (compareSemver(req.targetVersion, req.currentVersion) <= 0) {
    throw new Error(`refusing connector downgrade or same-version target ${req.targetVersion} (running ${req.currentVersion})`);
  }
  if (!anchor.ownSetsDir || !anchor.ownEntry) {
    throw new Error("live connector upgrade requires a seeded generation set anchor");
  }
  const workerPath = verifySeededClaudeWorker(anchor.ownSetsDir, anchor.ownEntry, req.targetVersion);
  return stageAndLoadClaudeWorker(workerPath, stageRoot, {
    expectedSha256: req.workerSha256,
    expectedVersion: req.targetVersion,
  });
}
