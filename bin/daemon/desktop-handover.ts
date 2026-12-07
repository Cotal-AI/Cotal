import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { readLocalRecordSource } from "@cotal-ai/workspace";
import type { RepairHandover } from "./repair.js";

// Match Tauri's app_config_dir and update_receipt.rs's bounded receipt lifetime.
function appConfig(): string | undefined {
  const base = process.platform === "win32" ? process.env.APPDATA
    : process.platform === "darwin" ? join(homedir(), "Library", "Application Support")
    : isAbsolute(process.env.XDG_CONFIG_HOME ?? "") ? process.env.XDG_CONFIG_HOME : join(homedir(), ".config");
  return base && isAbsolute(base) ? join(base, "ai.cotal.desktop") : undefined;
}

/** Read the updater's own receipt, including after the app has consumed its session copy. */
export function readDesktopHandover(now: number): RepairHandover | undefined {
  const config = appConfig();
  if (!config) return;
  for (const name of ["desktop-apply.json", "desktop-handover.json"]) {
    const path = join(config, name);
    try {
      const before = lstatSync(path);
      if (!before.isFile()) return;
      const bytes = readLocalRecordSource(path, 8192, true);
      const after = lstatSync(path);
      if (!bytes || before.ino !== after.ino || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return;
      const receipt = JSON.parse(bytes.toString("utf8"));
      // A newer receipt supersedes the consumed one, even when it reports failure.
      if (receipt?.schema !== 1 || receipt.phase !== "installed" || typeof receipt.from !== "string" || typeof receipt.reopen !== "boolean" || typeof receipt.target !== "string" || !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]{1,40})?$/.test(receipt.target)) return;
      if (!Number.isFinite(before.mtimeMs) || before.mtimeMs > now + 5_000) return;
      const until = Math.floor(Math.min(before.mtimeMs, now)) + 60_000;
      return until > now ? { target: receipt.target, until } : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
  }
}
