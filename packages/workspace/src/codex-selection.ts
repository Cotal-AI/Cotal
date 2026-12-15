import { lstatSync, mkdtempSync, readlinkSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { acquireLock, mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir } from "./cotal-home.js";
import { readLocalRecordSource } from "./local-record-source.js";

const recordPath = () => join(homeCotalDir(), "codex-selection.json");
const read = (file: string) => readLocalRecordSource(file, 8192, true)?.toString("utf8");
const selectionLock = () => join(homeCotalDir(), "codex-selection.json.lock");
const replacementJournal = () => join(homeCotalDir(), "codex-replacement.json");

function readSelection(file: string): string | undefined {
  const deadline = performance.now() + 100;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { return read(file); }
    catch (error) {
      const fault = (error as Error).cause ?? error;
      if (!["EBUSY", "EPERM", "EACCES", "EAGAIN"].includes((fault as NodeJS.ErrnoException).code ?? "")) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return;
      Atomics.wait(pause, 0, 0, Math.min(20, remaining));
    }
  }
}

const replacementWindowMs = 30_000;

export function readCodexReplacementJournal(folder: string): string | undefined {
  try {
    const text = read(replacementJournal());
    if (text === undefined) return;
    let entry;
    try { entry = JSON.parse(text); } catch { /* Invalid JSON is discarded below. */ }
    if (typeof entry?.folder !== "string" || typeof entry.time !== "string" || !Number.isFinite(Date.parse(entry.time))
        || typeof entry.runId !== "string" || !/^[0-9a-f-]{36}$/.test(entry.runId)
        || typeof entry.root !== "string" || !isAbsolute(entry.root)) {
      const lock = acquireLock(selectionLock(), { waitMs: 0 });
      try { if (read(replacementJournal()) === text) unlinkSync(replacementJournal()); }
      finally { lock.release(); }
      return;
    }
    if (entry.folder.toLowerCase() !== folder.toLowerCase()) return;
    const journaledAt = Date.parse(entry.time);
    const deadline = journaledAt + replacementWindowMs;
    const visible = lstatSync(folder, { throwIfNoEntry: false });
    if (visible?.isSymbolicLink() && visible.birthtimeMs >= journaledAt && visible.birthtimeMs <= deadline) return entry.root;
    if (!visible?.isSymbolicLink() && Date.now() <= deadline) return;
    try { discardCodexReplacementJournal(entry.runId); }
    catch { /* An expired journal cannot authorize a retry even if it cannot be removed. */ }
  } catch {
    process.stderr.write("Cotal couldn’t read its Codex replacement journal.\n");
  }
}

export function writeCodexReplacementJournal(folder: string, runId: string, env: NodeJS.ProcessEnv): string {
  const root = resolvedCodexInstallRoot(env);
  if (!root) throw new Error("The standalone Codex install root could not be resolved");
  const file = replacementJournal();
  mkSecretDir(dirname(file));
  const lock = acquireLock(selectionLock(), { label: "Codex selection", waitMs: 2000 });
  try { writeSecretFileAtomic(file, `${JSON.stringify({ folder, root, time: new Date().toISOString(), runId })}\n`); }
  finally { lock.release(); }
  return root;
}

export function discardCodexReplacementJournal(runId: string): void {
  const lock = acquireLock(selectionLock(), { label: "Codex selection", waitMs: 2000 });
  try {
    const file = replacementJournal();
    const saved = read(file);
    if (saved && JSON.parse(saved)?.runId === runId) unlinkSync(file);
  } finally { lock.release(); }
}

function currentSelection(folder: string) {
  if (!lstatSync(folder).isSymbolicLink()) return;
  const executable = join(folder, "codex.exe");
  const target = realpathSync.native(executable);
  const file = lstatSync(executable, { bigint: true });
  if (file.isFile()) return { target: target.toLowerCase(), identity: `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}` };
}

function standaloneFolder(env: NodeJS.ProcessEnv) {
  const base = env.LOCALAPPDATA;
  return base && isAbsolute(base) ? join(base, "Programs", "OpenAI", "Codex", "bin") : undefined;
}

function alternateWindowsCodexParent(env = process.env): string | undefined {
  const base = env.LOCALAPPDATA;
  return base && isAbsolute(base) ? join(base, "Programs", "OpenAI", "Codex") : undefined;
}

function allowedCodexFolder(folder: string, env: NodeJS.ProcessEnv): boolean {
  return standaloneFolder(env)?.toLowerCase() === folder.toLowerCase() || ownedAlternateWindowsCodexFolder(env)?.toLowerCase() === folder.toLowerCase();
}

export function ownedAlternateWindowsCodexFolder(env = process.env): string | undefined {
  const base = alternateWindowsCodexParent(env);
  if (!base) return;
  try {
    const receipt = JSON.parse(read(join(homeCotalDir(), "codex-alternate.json")) ?? "null");
    if (typeof receipt?.name !== "string" || !/^cotal-standalone-[A-Za-z0-9]{6}$/.test(receipt.name)) return;
    const parent = join(base, receipt.name);
    const stat = lstatSync(parent, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    if (receipt.dev !== String(stat.dev) || receipt.ino !== String(stat.ino)) return;
    return join(parent, "bin");
  } catch { return; }
}

export function reserveAlternateWindowsCodexFolder(env = process.env): string {
  const base = alternateWindowsCodexParent(env);
  if (!base) throw new Error("Missing alternate Codex folder");
  mkSecretDir(homeCotalDir());
  const lock = acquireLock(selectionLock(), { label: "Codex selection", waitMs: 2000 });
  try {
    const existing = ownedAlternateWindowsCodexFolder(env);
    if (existing && !lstatSync(existing, { throwIfNoEntry: false })) return existing;
    const parent = mkdtempSync(join(base, "cotal-standalone-"));
    const stat = lstatSync(parent, { bigint: true });
    writeSecretFileAtomic(join(homeCotalDir(), "codex-alternate.json"), JSON.stringify({ name: basename(parent), dev: String(stat.dev), ino: String(stat.ino) }));
    return join(parent, "bin");
  } finally { lock.release(); }
}

export function alternateCodexIdentity(env = process.env) {
  const folder = ownedAlternateWindowsCodexFolder(env);
  if (!folder) return;
  try {
    const root = resolvedCodexInstallRoot(env);
    const identity = root && codexReplacementIdentity(folder, root, env);
    if (identity) return { folder, identity };
  } catch { /* The installer has not published its release yet. */ }
}

function resolvedCodexInstallRoot(env: NodeJS.ProcessEnv) {
  const profile = env.USERPROFILE;
  const configured = env.CODEX_HOME?.trim();
  const codexHome = configured && isAbsolute(configured) ? configured : profile && join(profile, ".codex");
  if (codexHome && isAbsolute(codexHome)) return realpathSync.native(join(codexHome, "packages", "standalone"));
}

/** Identify OpenAI's current standalone release through the installer-owned visible link. */
export function codexReplacementIdentity(folder: string, root: string, env = process.env, platform = process.platform) {
  if (platform !== "win32" || !allowedCodexFolder(folder, env)) return;
  try {
    const identity = managedCodexIdentity(folder, root);
    return identity === "unrelated" ? undefined : identity;
  } catch { /* Missing or unreadable installer links cannot be resumed. */ }
}

function managedCodexIdentity(folder: string, root: string) {
  if (!lstatSync(folder).isSymbolicLink()) return "unrelated" as const;
  const current = join(root, "current");
  const link = resolve(dirname(folder), readlinkSync(folder));
  const linkParent = dirname(link);
  const normalized = basename(link).toLowerCase() === "bin"
    ? join(realpathSync.native(dirname(linkParent)).toLowerCase(), basename(linkParent).toLowerCase(), "bin")
    : join(realpathSync.native(linkParent).toLowerCase(), basename(link).toLowerCase());
  const bin = join(current, "bin");
  if (normalized !== current.toLowerCase() && normalized !== bin.toLowerCase()) return "unrelated" as const;
  if (!lstatSync(current).isSymbolicLink()) return;
  const resolvedCurrent = realpathSync.native(current).toLowerCase();
  const fromRoot = relative(root.toLowerCase(), resolvedCurrent);
  if (isAbsolute(fromRoot) || fromRoot.split(sep)[0] === "..") return "unrelated" as const;
  const selection = currentSelection(folder);
  if (!selection) return;
  const releasePath = relative(join(root, "releases").toLowerCase(), resolvedCurrent);
  const [release, ...parts] = releasePath.split(sep);
  const version = /^(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?)-(?:x86_64|aarch64)-pc-windows-msvc$/.exec(release ?? "")?.[1];
  const expected = normalized === bin.toLowerCase() ? join(resolvedCurrent, "bin", "codex.exe") : join(resolvedCurrent, "codex.exe");
  if (version && parts.length === 0 && selection.target === expected) return { ...selection, version, root };
}

function verifyNewCodexRelease(folder: string, executable: string, saved: string) {
  const { root, target, identity, version, verifiedAt, executable: previous } = JSON.parse(saved);
  if (typeof target !== "string" || typeof identity !== "string" || typeof version !== "string" || typeof verifiedAt !== "string" || !Number.isFinite(Date.parse(verifiedAt))
      || typeof previous !== "string" || previous.toLowerCase() !== executable.toLowerCase()) return;
  if (typeof root !== "string" || !isAbsolute(root)) return;
  const next = managedCodexIdentity(folder, root);
  if (!next || next === "unrelated") return next;
  return { ...next, executable, verifiedAt };
}

/** Record the same executable the Windows replacement bridge just verified. */
export function saveCodexSelection(folder: string, version: string, verified: NonNullable<ReturnType<typeof codexReplacementIdentity>>): void {
  const file = recordPath();
  mkSecretDir(dirname(file));
  const lock = acquireLock(selectionLock(), { label: "Codex selection", waitMs: 2000 });
  try {
    const selection = managedCodexIdentity(folder, verified.root);
    if (!selection || selection === "unrelated" || selection.target !== verified.target || selection.identity !== verified.identity) throw new Error("The standalone Codex executable changed during verification");
    writeSecretFileAtomic(file, `${JSON.stringify({ ...selection, executable: join(folder, "codex.exe"), version, verifiedAt: new Date().toISOString() })}\n`);
    try { unlinkSync(replacementJournal()); }
    catch { /* The verified record already takes precedence over the journal. */ }
  }
  finally { lock.release(); }
}

/** Recover a completed desktop update only while its recorded executable still matches. */
export function verifiedCodexReplacementVersion(folder: string): string | undefined {
  try {
    const saved = readSelection(recordPath());
    if (!saved) return;
    const current = verifyNewCodexRelease(folder, join(folder, "codex.exe"), saved);
    if (!current || current === "unrelated") return;
    const record = JSON.parse(saved);
    if (record.identity === current.identity && record.target === current.target && record.version === current.version) return record.version;
  } catch { /* An unreadable selection cannot confirm the update. */ }
}

/** Resolve the Windows operator pin or verified replacement before the caller's ordinary PATH lookup. */
export function windowsCodexSelection(env: NodeJS.ProcessEnv = process.env, platform = process.platform): { executable: string; updated?: true } | undefined {
  if (platform !== "win32") return;
  const override = env.COTAL_CODEX_BIN?.trim();
  if (override) return { executable: override };
  const file = recordPath();
  const saved = readSelection(file);
  if (saved === undefined) return;
  let folder = standaloneFolder(env);
  try {
    const alternate = ownedAlternateWindowsCodexFolder(env);
    if (alternate && JSON.parse(saved).executable?.toLowerCase() === join(alternate, "codex.exe").toLowerCase()) folder = alternate;
  } catch { return; }
  if (!folder) return;
  const expected = join(folder, "codex.exe");
  const inspect = (saved: string | undefined) => {
    if (!saved) return;
    try {
      const { root, target, identity, executable, version, verifiedAt } = JSON.parse(saved);
      if (typeof executable === "string" && executable.toLowerCase() !== expected.toLowerCase()) return "other-folder" as const;
      if (typeof root !== "string" || !isAbsolute(root)) return;
      const current = managedCodexIdentity(folder, root);
      if (current && current !== "unrelated" && current.target === target && current.identity === identity && typeof executable === "string" && executable.toLowerCase() === expected.toLowerCase()
          && typeof version === "string" && /^\d+\.\d+/.test(version) && typeof verifiedAt === "string" && Number.isFinite(Date.parse(verifiedAt))) {
        return { executable: expected, updated: true as const };
      }
    } catch { /* A missing executable or unreadable junction invalidates the selection. */ }
  };
  const selected = inspect(saved);
  if (selected === "other-folder") return;
  if (selected) return selected;
  let lock;
  try { lock = acquireLock(selectionLock(), { waitMs: 0 }); }
  catch {
    try {
      const current = verifyNewCodexRelease(folder, expected, saved);
      if (current && current !== "unrelated") return { executable: expected, updated: true };
    }
    catch { /* An unreadable record cannot authorize a new selection. */ }
    return;
  }
  try {
    const latest = readSelection(file);
    const replacement = inspect(latest);
    if (replacement === "other-folder") return;
    if (replacement) return replacement;
    if (latest !== undefined) {
      let refreshed;
      try { refreshed = verifyNewCodexRelease(folder, expected, latest); }
      catch { /* An unreadable record or executable cannot authorize a new selection. */ }
      if (refreshed && refreshed !== "unrelated") {
        try { writeSecretFileAtomic(file, `${JSON.stringify(refreshed)}\n`); }
        catch { /* The executable is verified even when its record cannot be refreshed. */ }
        return { executable: expected, updated: true };
      }
      if (refreshed === "unrelated") {
        unlinkSync(file);
        process.stderr.write("Cotal dropped its Codex selection because the verified executable is missing or changed. Using Path again.\n");
      }
    }
  } catch { /* Leave the selection for a later read when the state directory is writable. */ }
  finally {
    try { lock.release(); }
    catch { /* Lock cleanup must not interrupt a reader. */ }
  }
  return;
}

/** Return the selected executable without its display provenance. */
export function preferredWindowsCodex(env = process.env, platform = process.platform): string | undefined {
  return windowsCodexSelection(env, platform)?.executable;
}

/** Forward the Windows selection through an existing connector input, when one is present. */
export function resolvedWindowsCodex(): { resolvedBinaries?: Readonly<Record<string, string>> } {
  const codex = preferredWindowsCodex();
  return codex ? { resolvedBinaries: { codex } } : {};
}
