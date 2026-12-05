import { lstatSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { acquireLock, mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir } from "./cotal-home.js";
import { readLocalRecordSource } from "./local-record-source.js";

const recordPath = () => join(homeCotalDir(), "codex-selection.json");
const read = (file: string) => readLocalRecordSource(file, 8192, true)?.toString("utf8");
const selectionLock = () => join(homeCotalDir(), "codex-selection.json.lock");

function currentSelection(folder: string) {
  if (!lstatSync(folder).isSymbolicLink()) return;
  const executable = join(folder, "codex.exe");
  const target = realpathSync.native(executable);
  const file = statSync(target, { bigint: true });
  if (file.isFile()) return { target: target.toLowerCase(), identity: `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}` };
}

function standaloneFolder(env: NodeJS.ProcessEnv) {
  const base = env.LOCALAPPDATA;
  return base && isAbsolute(base) ? join(base, "Programs", "OpenAI", "Codex", "bin") : undefined;
}

/** Record the exact executable after the Windows replacement bridge verifies it. */
export function saveCodexSelection(folder: string, version: string): void {
  if (process.platform !== "win32" || standaloneFolder(process.env)?.toLowerCase() !== folder.toLowerCase()) throw new Error("Unexpected standalone Codex folder");
  const selection = currentSelection(folder);
  if (!selection) throw new Error("The standalone Codex replacement could not be verified");
  const file = recordPath();
  mkSecretDir(dirname(file));
  const lock = acquireLock(selectionLock(), { label: "Codex selection", waitMs: 2000 });
  try { writeSecretFileAtomic(file, `${JSON.stringify({ ...selection, executable: join(folder, "codex.exe"), version, verifiedAt: new Date().toISOString() })}\n`); }
  finally { lock.release(); }
}

/** Resolve the Windows operator pin or verified replacement before the caller's ordinary PATH lookup. */
export function windowsCodexSelection(env: NodeJS.ProcessEnv = process.env, platform = process.platform): { executable: string; updated?: true } | undefined {
  if (platform !== "win32") return;
  const override = env.COTAL_CODEX_BIN?.trim();
  if (override) return { executable: override };
  const file = recordPath();
  const folder = standaloneFolder(env);
  if (!folder) return;
  const expected = join(folder, "codex.exe");
  const inspect = (saved: string | undefined) => {
    if (!saved) return;
    try {
      const { target, identity, executable, version, verifiedAt } = JSON.parse(saved);
      if (typeof executable === "string" && executable.toLowerCase() !== expected.toLowerCase()) return "other-folder" as const;
      const current = currentSelection(folder);
      if (current && current.target === target && current.identity === identity && typeof executable === "string" && executable.toLowerCase() === expected.toLowerCase()
          && typeof version === "string" && /^\d+\.\d+/.test(version) && typeof verifiedAt === "string" && Number.isFinite(Date.parse(verifiedAt))) {
        return { executable: expected, updated: true as const };
      }
    } catch { /* A missing executable or unreadable junction invalidates the selection. */ }
  };
  const saved = read(file);
  if (saved === undefined) return;
  const selected = inspect(saved);
  if (selected === "other-folder") return;
  if (selected) return selected;
  const lock = acquireLock(selectionLock(), { label: "Codex selection", waitMs: 2000 });
  try {
    const latest = read(file);
    const replacement = inspect(latest);
    if (replacement === "other-folder") return;
    if (replacement) return replacement;
    if (latest !== undefined) {
      unlinkSync(file);
      process.stderr.write("Cotal dropped its Codex selection because the verified executable is missing or changed. Using Path again.\n");
    }
  } finally { lock.release(); }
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
