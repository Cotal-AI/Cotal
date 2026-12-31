import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPrivateRecord, mkSecretDir } from "@cotal-ai/core";
import type { CodexWorkerModule } from "./host-surface.js";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const CODEX_PKG = "@cotal-ai/connector-codex";
const COMPANION_ASSETS = ["docs-index.bin", "docs-bundle.bin"] as const;
const ALLOWED_UPGRADE_KEYS = new Set(["op", "targetVersion", "workerSha256"]);

/** Compare two strict semver strings (`> 0` when `a` is newer than `b`). */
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

/** Strict validation for internal `{ op: "upgrade-connector", targetVersion, workerSha256 }` frames. */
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

/** Immutable startup trust anchor captured before `scrubLaunchMaterial()`. */
export interface OwnWorkerAnchor {
  readonly fromBuild: boolean;
  readonly hostUrl: string;
  readonly hostDir: string;
  readonly pkgDir: string;
  readonly ownVersion: string;
  readonly ownSetsDir: string | undefined;
  readonly ownEntry: string | undefined;
}

/** A dynamically imported worker together with its private staging directory cleanup. */
export interface LoadedCodexWorker {
  readonly mod: CodexWorkerModule;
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

/** Read a regular non-symlink file through one `O_RDONLY | O_NOFOLLOW` descriptor. */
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

/** Assert every path component from `target` up to `stopAt` is real (not a symlink) and safely owned. */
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

function assertStrictSemver(version: string): void {
  if (!SEMVER_RE.test(version) || version.includes("/") || version.includes("\\") || version.includes("..")) {
    throw new Error(`invalid connector version: ${version}`);
  }
}

function parsePackageVersion(pkgJsonPath: string, allowRoot = false): string {
  const raw = JSON.parse(readFileNoFollow(pkgJsonPath, allowRoot).toString("utf8")) as { name?: unknown; version?: unknown };
  if (raw.name !== CODEX_PKG || typeof raw.version !== "string") {
    throw new Error(`unexpected package manifest at ${pkgJsonPath}`);
  }
  assertStrictSemver(raw.version);
  return raw.version;
}

function deriveSeededAnchor(pkgDir: string, ownVersion: string): { ownSetsDir: string; ownEntry: string } | undefined {
  if (basename(pkgDir) !== "connector-codex") return undefined;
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

/** Capture the supervisor's own immutable package/set trust anchor once at startup. */
export function deriveOwnAnchor(hostUrl: string): OwnWorkerAnchor {
  const hostFile = fileURLToPath(hostUrl);
  const fromBuild = hostFile.endsWith(".js") || hostFile.endsWith(".mjs");
  const hostDir = realpathSync(dirname(hostFile));
  const pkgDir = resolve(hostDir, "..");
  const ownVersion = parsePackageVersion(join(pkgDir, "package.json"), true);
  const seeded = fromBuild ? deriveSeededAnchor(pkgDir, ownVersion) : undefined;
  return {
    fromBuild,
    hostUrl,
    hostDir,
    pkgDir,
    ownVersion,
    ownSetsDir: seeded?.ownSetsDir,
    ownEntry: seeded?.ownEntry,
  };
}

/** Verify a generation set inside `setsDir` and return its `dist/host-worker.js` path. */
export function verifySeededSetWorker(setsDir: string, ownEntry: string, targetVersion: string): string {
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
  const entry = manifest.extensions?.find((item) => item.pkg === CODEX_PKG);
  if (!entry || entry.source !== "seeded" || entry.version !== targetVersion) {
    throw new Error(`seeded manifest check failed for ${CODEX_PKG}@${targetVersion}`);
  }
  const pkgDir = join(targetRoot, "extensions", "node_modules", "@cotal-ai", "connector-codex");
  const onDiskVersion = parsePackageVersion(join(pkgDir, "package.json"));
  if (onDiskVersion !== targetVersion) throw new Error(`package version mismatch: got ${onDiskVersion}, want ${targetVersion}`);
  const workerPath = join(pkgDir, "dist", "host-worker.js");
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

/** Read `workerPath` once, hash it, copy exact bytes to a supervisor-owned `0600` file, and `import()` it. */
export async function stageAndImportWorker(
  workerPath: string,
  codexHome: string,
  opts: { expectedSha256?: string; expectedVersion?: string; allowRoot?: boolean } = {},
): Promise<LoadedCodexWorker> {
  const allowRoot = opts.allowRoot === true;
  const bytes = readFileNoFollow(workerPath, allowRoot);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (opts.expectedSha256 !== undefined) verifyExpectedHash(sha256, opts.expectedSha256);

  const workersBase = join(codexHome, "workers");
  mkSecretDir(workersBase);
  const stageDir = join(workersBase, randomBytes(16).toString("hex"));
  mkSecretDir(stageDir);
  const cleanup = (): void => { rmSync(stageDir, { recursive: true, force: true }); };

  try {
    const privateCopy = join(stageDir, "host-worker.mjs");
    createPrivateRecord(privateCopy, bytes);
    const srcDir = dirname(workerPath);
    for (const asset of COMPANION_ASSETS) {
      const srcAsset = join(srcDir, asset);
      if (existsSync(srcAsset)) createPrivateRecord(join(stageDir, asset), readFileNoFollow(srcAsset, allowRoot));
    }
    const mod = (await import(pathToFileURL(privateCopy).href)) as Partial<CodexWorkerModule>;
    if (mod.WORKER_API_VERSION !== 1 || typeof mod.createCodexWorker !== "function" || typeof mod.connectorVersion !== "function") {
      throw new Error("worker module missing required exports");
    }
    if (opts.expectedVersion !== undefined && mod.connectorVersion() !== opts.expectedVersion) {
      throw new Error(`worker reported version ${mod.connectorVersion()}, expected ${opts.expectedVersion}`);
    }
    return { mod: mod as CodexWorkerModule, stageDir, sha256, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Load the initial worker from the seat's own verified package or seeded generation set. */
export async function loadInitialWorker(anchor: OwnWorkerAnchor, codexHome: string): Promise<LoadedCodexWorker> {
  if (!anchor.fromBuild) {
    const devUrl = new URL("./host-worker.ts", anchor.hostUrl).href;
    const mod = (await import(devUrl)) as CodexWorkerModule;
    return { mod, stageDir: undefined, sha256: undefined, cleanup: () => {} };
  }
  const workerPath = anchor.ownSetsDir && anchor.ownEntry
    ? verifySeededSetWorker(anchor.ownSetsDir, anchor.ownEntry, anchor.ownVersion)
    : join(anchor.hostDir, "host-worker.js");
  if (!anchor.ownSetsDir) {
    assertPrivateOwnedAncestors(workerPath, anchor.pkgDir, { allowRoot: true });
    const realPkg = realpathSync(anchor.pkgDir);
    if (!realpathSync(workerPath).startsWith(realPkg + sep)) throw new Error("worker resolves outside package root");
  }
  return stageAndImportWorker(workerPath, codexHome, { expectedVersion: anchor.ownVersion, allowRoot: !anchor.ownSetsDir });
}

/** Verify and stage a candidate generation strictly inside the supervisor's own immutable sets directory. */
export async function loadCandidateWorker(
  anchor: OwnWorkerAnchor,
  codexHome: string,
  req: { currentVersion: string; targetVersion: string; workerSha256: string },
): Promise<LoadedCodexWorker> {
  assertStrictSemver(req.targetVersion);
  if (compareSemver(req.targetVersion, req.currentVersion) <= 0) {
    throw new Error(`refusing connector downgrade or same-version target ${req.targetVersion} (running ${req.currentVersion})`);
  }
  if (!anchor.ownSetsDir || !anchor.ownEntry) {
    throw new Error("live connector upgrade requires a seeded generation set anchor");
  }
  const workerPath = verifySeededSetWorker(anchor.ownSetsDir, anchor.ownEntry, req.targetVersion);
  return stageAndImportWorker(workerPath, codexHome, {
    expectedSha256: req.workerSha256,
    expectedVersion: req.targetVersion,
  });
}
