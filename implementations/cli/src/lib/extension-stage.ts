import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { connectorConfigDir, bindExtensionPeers, canRecoverConnectorConfig, claimExtensionMutationLock, claimUpdateClosureAccess, cmdSpawnSpec, extensionPackageDir, inspectLock, installationWriter, previousUpdateConnectorConfig, processStartToken, protectedLocalDirectory, protectedResolvedDirectory, assertProtectedFileAccess, readLocalRecordSource } from "@cotal-ai/workspace";
import { claimExtensionMutation } from "./ext-mutation.js";
import { repairInstallModes, withInstallUmask } from "./install-umask.js";
import { npmInvocation, npmLifecycleEnvironment } from "./npm-invocation.js";

interface Promotion {
  readonly v: 1;
  readonly root: string;
  readonly stage: string;
  readonly old: string;
  readonly stageIdentity: { readonly dev: string; readonly ino: string; readonly birth: number };
  readonly oldIdentity?: { readonly dev: string; readonly ino: string; readonly birth: number };
}
const journalPath = (): string => join(connectorConfigDir(), ".extensions-promotion.json");
function save(record: Promotion): void {
  const path = journalPath(), temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
}

export function reclaimAbandonedExtensionStages(): void {
  reclaimExtensionStages(connectorConfigDir, () => canRecoverConnectorConfig());
}

export function reclaimPreviousExtensionStages(): void {
  reclaimExtensionStages(previousUpdateConnectorConfig);
}

/** Reclaim unpublished stages only when their prefix has no live writer or promotion journal. */
function reclaimExtensionStages(resolveConfig: () => string | undefined, canReclaim?: () => boolean): void {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  try {
    if (installationWriter()) return;
    const selected = resolveConfig();
    if (selected === undefined) return;
    const config = protectedResolvedDirectory(selected);
    const names = readdirSync(config).filter(name => /^\.extensions\.stage-[A-Za-z0-9]{6}(?:\.ready)?$/.test(name));
    if (!names.length || canReclaim?.() === false || resolveConfig() !== selected) return;
    const release = claimExtensionMutationLock({}, config);
    try {
      if (canReclaim?.() === false || resolveConfig() !== selected || protectedResolvedDirectory(selected) !== config ||
          lstatSync(join(config, ".extensions-promotion.json"), { throwIfNoEntry: false })) return;
      for (const name of names) {
        const path = join(config, name);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        // The renamed prefix keeps the verified install's mode. The mkdtemp wrapper is private.
        const mask = name.endsWith(".ready") ? 0o022 : 0o077;
        if (stat?.isDirectory() && stat.uid === uid && (stat.mode & mask) === 0) rmSync(path, { recursive: true, force: true });
      }
    } finally { release(); }
  } catch { /* Optional cleanup must not refuse an update. */ }
}

function checkedRecord(): Promotion | undefined {
  const path = journalPath();
  if (!existsSync(path)) return undefined;
  if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) throw new Error("extension promotion journal is not a regular file");
  assertProtectedFileAccess();
  const source = readLocalRecordSource(path, 64 * 1024);
  if (!source) throw new Error("extension promotion journal disappeared");
  const record = JSON.parse(Buffer.from(source).toString("utf8")) as Promotion;
  const config = resolve(connectorConfigDir());
  if (record.v !== 1 || !record.stageIdentity || resolve(record.root) !== join(config, "extensions") ||
      dirname(record.stage) !== config || !record.stage.startsWith(join(config, ".extensions.stage-")) ||
      dirname(record.old) !== config || !record.old.startsWith(join(config, ".extensions.rollback-"))) throw new Error("invalid extension promotion journal");
  return record;
}
/** Complete a journaled directory promotion while holding the ordinary closure and prefix barriers. */
export function recoverExtensionPromotion(prepareForUpdate = false, onChange?: () => void): boolean {
  if (!canRecoverConnectorConfig(onChange) || !checkedRecord()) return false;
  const releaseClosure = claimUpdateClosureAccess(true);
  try {
    if (!canRecoverConnectorConfig(onChange)) return false;
    const release = claimExtensionMutation();
    try {
      const record = checkedRecord();
      if (!record) return false;
      finish(record, prepareForUpdate);
      onChange?.();
      return true;
    }
    finally { release(); }
  } finally { releaseClosure(); }
}
function identity(path: string): Promotion["stageIdentity"] {
  const stat = lstatSync(path);
  return { dev: String(stat.dev), ino: String(stat.ino), birth: stat.birthtimeMs };
}
function finish(record: Promotion, prepareForUpdate = false): void {
  const root = existsSync(record.root), stage = existsSync(record.stage), old = existsSync(record.old);
  for (const path of [record.root, record.stage, record.old]) if (existsSync(path) && (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink())) throw new Error("extension promotion directory is not a real directory");
  const verified = stage ? record.stage : root ? record.root : undefined;
  if (!verified || JSON.stringify(identity(verified)) !== JSON.stringify(record.stageIdentity)) throw new Error("extension promotion no longer names its verified prefix");
  const previous = old ? record.old : stage && root ? record.root : undefined;
  if (previous && (!record.oldIdentity || JSON.stringify(identity(previous)) !== JSON.stringify(record.oldIdentity))) throw new Error("extension promotion no longer names its previous prefix");
  if (stage && root && !old) renameSync(record.root, record.old);
  else if (stage && root) throw new Error("ambiguous extension promotion directories");
  else if (!root && !stage) throw new Error("extension promotion has no complete prefix");
  if (stage) renameSync(record.stage, record.root);
  // After promotion the journal can only name a complete verified new prefix. Old bytes remain
  // available until that rename is observable, including if the process exits between these calls.
  if (existsSync(record.old)) {
    try {
      if (prepareForUpdate && process.getuid) {
        const writable = (path: string): void => {
          const stat = lstatSync(path);
          if (!stat.isDirectory() || stat.uid !== process.getuid!()) throw new Error(`cannot repair unowned rollback directory: ${path}`);
          if ((stat.mode & 0o700) !== 0o700) chmodSync(path, (stat.mode & 0o7777) | 0o700);
          for (const entry of readdirSync(path, { withFileTypes: true })) if (entry.isDirectory()) writable(join(path, entry.name));
        };
        writable(record.old);
      }
      rmSync(record.old, { recursive: true, force: true });
    } catch (error) {
      if (prepareForUpdate) throw error;
      console.error(`! could not remove the previous copy of the extensions at ${record.old} (${error instanceof Error ? error.message : String(error)}); remove it by hand`);
    }
  }
  rmSync(journalPath());
}
export interface ExtensionStage {
  readonly config: string;
  readonly prefix: string;
  promote(): void;
  discard(): void;
  retain(): void;
}
/** Copy the prefix once. The caller holds the writer throughout staging, verification and promotion. */
export function stageExtensions(): ExtensionStage {
  const config = connectorConfigDir(), root = join(config, "extensions");
  if (checkedRecord()) throw new Error("an unfinished extension promotion must be recovered before staging");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  protectedLocalDirectory(realpathSync(config));
  const stage = mkdtempSync(join(config, ".extensions.stage-"));
  const stageConfig = join(stage, "config"), prefix = join(stageConfig, "cotal", "extensions");
  mkdirSync(dirname(prefix), { recursive: true, mode: 0o700 });
  if (existsSync(root)) cpSync(root, prefix, { recursive: true, verbatimSymlinks: true });
  else { mkdirSync(prefix, { mode: 0o755 }); writeFileSync(join(prefix, "package.json"), JSON.stringify({ name: "cotal-extensions", private: true })); }
  // The stage is this process's own: under a umask of 0002 the folder above, and on Node before
  // 24.22 every copied folder, would be group-writable and the protected-path rule would refuse it.
  repairInstallModes(prefix);
  let promoted = false;
  return {
    config: stageConfig, prefix,
    promote() {
      const old = join(config, `.extensions.rollback-${randomBytes(8).toString("hex")}`);
      // Move the verified prefix out of the stage's config wrapper before the journal. This is
      // still invisible to readers. Only the final pair of whole-directory renames touches live.
      const ready = `${stage}.ready`;
      renameSync(prefix, ready);
      if (existsSync(old)) throw new Error("extension rollback destination already exists");
      const record: Promotion = { v: 1, root, stage: ready, old, stageIdentity: identity(ready), ...(existsSync(root) ? { oldIdentity: identity(root) } : {}) };
      save(record);
      promoted = true;
      finish(record);
      try { rmSync(stage, { recursive: true, force: true }); }
      catch (error) { console.error(`! could not remove completed extension stage ${stage} (${error instanceof Error ? error.message : String(error)}); remove it by hand`); }
    },
    retain() { promoted = true; },
    discard() { if (!promoted) rmSync(stage, { recursive: true, force: true }); },
  };
}

function runStageNpm(args: string[], cwd: string): { status: number | null; stdout: string; output: string } {
  const command = npmInvocation({ ...process.env }, args, cwd);
  const spawned = cmdSpawnSpec(command.file, command.args, command.env);
  const lifecycle = npmLifecycleEnvironment(command, cwd);
  try {
    const result = withInstallUmask(() => spawnSync(spawned.file, spawned.args, {
      cwd, env: lifecycle?.env ?? command.env, encoding: "utf8",
      windowsVerbatimArguments: spawned.windowsVerbatimArguments, windowsHide: true,
    }));
    const stdout = result.stdout ?? "";
    const raw = `${stdout}${result.stderr ?? ""}${result.error?.message ?? ""}`.trim();
    return { status: result.status, stdout, output: command.config?.scrub(raw) ?? raw };
  } finally {
    try { lifecycle?.dispose(); }
    finally { command.config?.dispose(); }
  }
}

/** Pack a bundled directory into `stage`. The archive is what the empty-stage install receives. */
function packBundled(dir: string, stage: string): string {
  const packed = runStageNpm(["pack", "--ignore-scripts", "--json", "--pack-destination", stage, dir], stage);
  if (packed.status !== 0) throw new Error(`extension set npm install failed: ${packed.output || packed.status}`);
  const start = packed.stdout.indexOf("[");
  const end = packed.stdout.lastIndexOf("]");
  const parsed = start >= 0 && end > start ? JSON.parse(packed.stdout.slice(start, end + 1)) as { filename?: string }[] : [];
  const filename = parsed[0]?.filename;
  if (!filename) throw new Error("extension set npm install failed: npm pack returned no archive");
  return isAbsolute(filename) ? filename : join(stage, filename);
}

/** Install `spec` in an empty `.extensions.stage-` directory and rename only `pkg` into the live
 *  prefix. npm runs only inside that directory. The live prefix `package.json`, its lockfile, and
 *  every sibling are not opened. The hidden lockfile is not opened either.
 *  The previous folder, when one is there, is renamed into the stage first. A crash before the new
 *  folder is renamed into place leaves the package missing. The next repair installs it again and
 *  does not read the stage. Reclaim deletes the stage.
 *  Exported so the offline repair can call it. */
export function stageExtensionReplacement(pkg: string, spec: string, version: string): void {
  const config = connectorConfigDir();
  mkdirSync(config, { recursive: true, mode: 0o700 });
  protectedLocalDirectory(realpathSync(config));
  const held = inspectLock(join(config, ".extensions.lock"));
  if (held.state !== "active" || held.owner.pid !== process.pid) throw new Error("extension set requires its caller's prefix writer lock");
  const stage = mkdtempSync(join(config, ".extensions.stage-"));
  let displaced = false;
  try {
    writeFileSync(join(stage, "package.json"), `${JSON.stringify({ name: "cotal-extensions", private: true })}\n`);
    const operand = isAbsolute(spec) ? packBundled(spec, stage) : spec;
    const install = runStageNpm([
      "install", "--save", "--no-audit", "--no-fund", "--install-links", "--offline", "--update-notifier=false",
      operand, "--prefix", stage, "--include=optional", "--package-lock=true", "--legacy-peer-deps",
    ], stage);
    if (install.status !== 0) throw new Error(`extension set npm install failed: ${install.output || install.status}`);
    const installed = join(stage, "node_modules", pkg);
    const installedStat = lstatSync(installed, { throwIfNoEntry: false });
    if (!installedStat?.isDirectory() || installedStat.isSymbolicLink()) throw new Error(`extension set npm install failed: ${pkg} is not a directory in the stage`);
    const meta = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as { name?: string; version?: string };
    if (meta.name !== pkg || meta.version !== version) throw new Error(`staged ${String(meta.name)}@${String(meta.version)}, expected ${pkg}@${version}`);
    repairInstallModes(installed);
    const dest = extensionPackageDir(pkg);
    const parent = dirname(dest);
    if (!lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { recursive: true, mode: 0o755 });
    if (lstatSync(stage).dev !== lstatSync(parent).dev) throw new Error("extension stage is not on the extensions filesystem");
    if (lstatSync(dest, { throwIfNoEntry: false })) {
      renameSync(dest, join(stage, "previous"));
      displaced = true;
    }
    renameSync(installed, dest);
    displaced = false;
    bindExtensionPeers([pkg], pkg);
  } catch (error) {
    if (!displaced) rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  try { rmSync(stage, { recursive: true, force: true }); }
  catch (error) { console.error(`! could not remove completed extension stage ${stage} (${error instanceof Error ? error.message : String(error)}); remove it by hand`); }
}

/** Bind an isolated staged verifier to its live parent's original writer lock. */
export function assertStageVerifier(parent: number, config: string, nonce: string): void {
  const found = inspectLock(join(config, ".extensions.lock"));
  if (parent !== process.ppid || found.state !== "active" || found.owner.pid !== parent || found.owner.nonce !== nonce || found.owner.start !== processStartToken(parent)) throw new Error("staged extension verifier has no live prefix writer");
}
