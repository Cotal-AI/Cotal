import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";

if (process.platform !== "win32") {
  console.log("UNRUN hosted ordinary account: Windows required");
  process.exit(0);
}

const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const script = join(import.meta.dirname, "windows-ordinary-user-retention.ps1");
const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
  "-Repo", resolve(import.meta.dirname, "../.."), "-Node", process.execPath, "-NodeDir", dirname(process.execPath)], { stdio: "inherit", windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
