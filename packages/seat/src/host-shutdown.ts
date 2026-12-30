import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

let shutdownObserved = false;

/** A system bus reports the host's shutdown, not the state of a user service manager. Once seen,
 * shutdown stays known. A failed or negative read says nothing about the next seat exit. */
export function hostShutdownObserved(): boolean {
  if (process.platform !== "linux") return false;
  shutdownObserved ||= readHostShutdown();
  return shutdownObserved;
}

function readHostShutdown(): boolean {
  const tool = ["/usr/bin/systemctl", "/bin/systemctl"].find((path) => existsSync(path));
  if (!tool) return false;
  const result = spawnSync(tool, ["--system", "is-system-running"], {
    windowsHide: true, encoding: "utf8", timeout: 500, killSignal: "SIGKILL", maxBuffer: 4096,
    stdio: ["ignore", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  return !result.error && result.stdout?.trim() === "stopping";
}
