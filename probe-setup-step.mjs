import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const [out, mode, round] = process.argv.slice(2);
const ps = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const script = join(dirname(fileURLToPath(import.meta.url)), "desktop", "src-tauri", "installers", "service-task.ps1");
const env = { ...process.env, COTAL_SETUP_ROOT: process.env.LOCALAPPDATA + "\\Cotal", COTAL_SETUP_VERSION: "0.164.9" };
for (const action of ["inspect", "census"]) {
  const from = Date.now(); let said;
  try { said = { ok: true, text: execFileSync(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Action", action], { env, windowsHide: true, encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 }).trim().slice(0, 60) }; }
  catch (error) { said = { ok: false, code: error.code, status: error.status, signal: error.signal, text: String(error.stderr).trim().slice(0, 300) }; }
  appendFileSync(out, `${JSON.stringify({ mode, round: +round, action, ms: Date.now() - from, ...said })}\n`);
}
