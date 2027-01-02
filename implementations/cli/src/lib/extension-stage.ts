import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";
import { CommandFailure, connectorConfigDir, copyConnectorTree, canRecoverConnectorConfig, claimExtensionMutationLock, claimUpdateClosureAccess, inspectLock, installationWriter, localWriterGapWin32, previousUpdateConnectorConfig, processStartToken, protectedLocalDirectory, protectedResolvedDirectory, assertProtectedFileAccess, readLocalRecordSource } from "@cotal-ai/workspace";
import { claimExtensionMutation } from "./ext-mutation.js";
import { repairInstallModes } from "./install-umask.js";

interface Promotion {
  readonly v: 1;
  readonly root: string;
  readonly stage: string;
  readonly old: string;
  readonly stageIdentity: { readonly dev: string; readonly ino: string; readonly birth: number };
  readonly oldIdentity?: { readonly dev: string; readonly ino: string; readonly birth: number };
}
const journalPath = (): string => join(connectorConfigDir(), ".extensions-promotion.json");

/** Whether a promotion journal is waiting for {@link recoverExtensionPromotion}. Reads nothing but the folder entry. */
export function extensionPromotionPending(): boolean {
  return existsSync(journalPath());
}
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
  if (process.platform === "win32") assertPrivateStage(path);
  const source = readLocalRecordSource(path, 64 * 1024);
  if (!source) throw new Error("extension promotion journal disappeared");
  const record = JSON.parse(Buffer.from(source).toString("utf8")) as Promotion;
  const config = resolve(connectorConfigDir());
  const adjacent = dirname(record.stage) === config && record.stage.startsWith(join(config, ".extensions.stage-"));
  const shortStage = process.platform === "win32" && dirname(record.stage) === resolve(globalConfigDir()) && /^\.s-[A-Za-z0-9]{6}\.ready$/.test(basename(record.stage));
  const adjacentOld = dirname(record.old) === config && record.old.startsWith(join(config, ".extensions.rollback-"));
  const shortOld = shortStage && record.old === `${record.stage.slice(0, -".ready".length)}.old`;
  if (record.v !== 1 || !record.stageIdentity || resolve(record.root) !== join(config, "extensions") ||
      (!adjacent && !shortStage) ||
      (!adjacentOld && !shortOld)) throw new Error("invalid extension promotion journal");
  if (shortStage && existsSync(record.stage)) assertPrivateStage(record.stage);
  if (shortOld && existsSync(record.old)) assertPrivateStage(record.old);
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

function assertPrivateStage(path: string): void {
  const gap = localWriterGapWin32(path);
  if (gap) throw new Error(`extension stage is not private: ${gap.path} ${gap.reason}${gap.wayOut ?? ""}`);
}

/** Use a short same-volume path for Windows npm copies and preserve POSIX placement. */
function createExtensionStage(config: string): string {
  if (process.platform !== "win32") return mkdtempSync(join(config, ".extensions.stage-"));
  const base = resolve(globalConfigDir());
  mkdirSync(base, { recursive: true, mode: 0o700 });
  assertPrivateStage(base);
  const scratch = mkdtempSync(join(base, ".s-"));
  assertPrivateStage(scratch);
  return scratch;
}
/** A write replaces the extensions folder by renaming, which would move a link and not the folder it names.
 *  `then` ends the next step with what to run once the folder is in place. */
export function refuseLinkedExtensions(then = ""): void {
  const root = join(connectorConfigDir(), "extensions");
  if (!lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  throw new CommandFailure("refused", "UNSUPPORTED", `the extensions folder ${root} is a symbolic link, and Cotal can only replace a real folder`, {
    target: { path: root }, remedy: `put the folder it links to at ${root} in place of the link${then}`,
  });
}
/** Copy the prefix once. The caller holds the writer throughout staging, verification and promotion. */
export function stageExtensions(): ExtensionStage {
  const config = connectorConfigDir(), root = join(config, "extensions");
  if (checkedRecord()) throw new Error("an unfinished extension promotion must be recovered before staging");
  refuseLinkedExtensions();
  mkdirSync(config, { recursive: true, mode: 0o700 });
  protectedLocalDirectory(realpathSync(config));
  const windows = process.platform === "win32";
  const stage = createExtensionStage(config);
  const stageConfig = windows ? stage : join(stage, "config"), prefix = join(stageConfig, "cotal", "extensions");
  mkdirSync(dirname(prefix), { recursive: true, mode: 0o700 });
  try {
    if (existsSync(root)) copyConnectorTree(root, prefix);
    else mkdirSync(prefix, { mode: 0o755 });
    // Also for a prefix that lost it: npm reads from it which programs to leave out.
    if (!existsSync(join(prefix, "package.json"))) writeFileSync(join(prefix, "package.json"), JSON.stringify({ name: "cotal-extensions", private: true }));
  } catch (error) {
    if (process.platform === "win32") try { rmSync(stage, { recursive: true, force: true }); }
    catch { /* Preserve the original staging failure. */ }
    throw error;
  }
  // The stage is this process's own: under a umask of 0002 the folder above, and on Node before
  // 24.22 every copied folder, would be group-writable and the protected-path rule would refuse it.
  repairInstallModes(prefix);
  let promoted = false;
  return {
    config: stageConfig, prefix,
    promote() {
      const old = windows ? `${stage}.old` : join(config, `.extensions.rollback-${randomBytes(8).toString("hex")}`);
      // Move the verified prefix out of the stage's config wrapper before the journal. This is
      // still invisible to readers. Only the final pair of whole-directory renames touches live.
      const ready = `${stage}.ready`;
      if (windows) assertPrivateStage(prefix);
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
    discard() {
      if (promoted) return;
      try { rmSync(stage, { recursive: true, force: true, ...(windows ? { maxRetries: 3 } : {}) }); }
      catch (error) {
        // Another program can hold a file there for a moment. Why the write failed counts for more than what it leaves behind.
        if (!windows) throw error;
        console.error(`! could not remove the unused extension stage ${stage} (${error instanceof Error ? error.message : String(error)}); remove it by hand`);
      }
    },
  };
}
/** Bind an isolated staged verifier to its live parent's original writer lock. */
export function assertStageVerifier(parent: number, config: string, nonce: string): void {
  const found = inspectLock(join(config, ".extensions.lock"));
  if (parent !== process.ppid || found.state !== "active" || found.owner.pid !== parent || found.owner.nonce !== nonce || found.owner.start !== processStartToken(parent)) throw new Error("staged extension verifier has no live prefix writer");
}
