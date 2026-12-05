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
export function saveCodexSelection(folder: string): void {
  if (process.platform !== "win32" || standaloneFolder(process.env)?.toLowerCase() !== folder.toLowerCase()) throw new Error("Unexpected standalone Codex folder");
  const selection = currentSelection(folder);
  if (!selection) throw new Error("The standalone Codex replacement could not be verified");
  const file = recordPath();
  mkSecretDir(dirname(file));
  const lock = acquireLock(selectionLock(), { label: "Codex selection", waitMs: 2000 });
  try { writeSecretFileAtomic(file, `${JSON.stringify(selection)}\n`); }
  finally { lock.release(); }
}

/** Resolve the Windows operator pin or verified replacement before the caller's ordinary PATH lookup. */
export function preferredWindowsCodex(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | undefined {
  if (platform !== "win32") return;
  const override = env.COTAL_CODEX_BIN?.trim();
  if (override) return override;
  const file = recordPath();
  const folder = standaloneFolder(env);
  const select = (saved: string | undefined) => {
    if (!saved || !folder) return;
    try {
      const current = currentSelection(folder);
      if (current && saved === `${JSON.stringify(current)}\n`) return join(folder, "codex.exe");
    } catch { /* A missing executable or unreadable junction invalidates the selection. */ }
  };
  const saved = read(file);
  if (saved === undefined) return;
  const selected = select(saved);
  if (selected) return selected;
  const lock = acquireLock(selectionLock(), { label: "Codex selection", waitMs: 2000 });
  try {
    const latest = read(file);
    const replacement = select(latest);
    if (replacement) return replacement;
    if (latest !== undefined) {
      unlinkSync(file);
      process.stderr.write("Cotal dropped its Codex selection because the verified executable is missing or changed. Using Path again.\n");
    }
  } finally { lock.release(); }
  return;
}

/** Forward the Windows selection through an existing connector input, when one is present. */
export function resolvedWindowsCodex(): { resolvedBinaries?: Readonly<Record<string, string>> } {
  const codex = preferredWindowsCodex();
  return codex ? { resolvedBinaries: { codex } } : {};
}
