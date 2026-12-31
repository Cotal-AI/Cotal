import { spawnSync } from "node:child_process";

export const workerStartupSilenceMs = 90_000;

export function notifySystemd(...args: string[]): boolean {
  if (process.platform !== "linux" || process.env.COTAL_DAEMON_NATIVE_SERVICE !== "1" || !process.env.NOTIFY_SOCKET) return true;
  const result = spawnSync("/usr/bin/systemd-notify", args, { timeout: 5000, stdio: "pipe" });
  return !result.error && result.status === 0;
}

export function notifySystemdStartup(evidence: string): void {
  notifySystemd(`--status=${evidence}`, `EXTEND_TIMEOUT_USEC=${(workerStartupSilenceMs + 5000) * 1000}`);
}
