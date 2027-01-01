import { spawnSync } from "node:child_process";
import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, win32 } from "node:path";

/** The program that runs as this process, or undefined when that can't be told. */
function programOf(pid: number): string | undefined {
  if (process.platform === "linux") return readlinkSync(`/proc/${pid}/exe`);
  if (process.platform !== "win32") {
    const read = spawnSync("/bin/ps", ["-ww", "-o", "comm=", "-p", String(pid)], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
    return read.status === 0 ? read.stdout.trim() || undefined : undefined;
  }
  const root = process.env.SystemRoot ?? "";
  if (!win32.isAbsolute(root)) return undefined;
  // As base64, because a path can hold letters that the console's own code page doesn't have.
  const script = `[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Diagnostics.Process]::GetProcessById(${pid}).MainModule.FileName)))`;
  const read = spawnSync(win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  return read.status === 0 && read.stdout ? Buffer.from(read.stdout.trim(), "base64").toString("utf8") : undefined;
}

/** Whether the app of this installation started this process: its program stands beside the Node that the app brings. */
export function startedByTheApp(): boolean {
  try {
    const app = programOf(process.ppid);
    return app !== undefined && /^cotal-desktop(\.exe)?$/i.test(basename(app)) && realpathSync.native(dirname(app)) === realpathSync.native(dirname(process.execPath));
  } catch { return false; }
}
