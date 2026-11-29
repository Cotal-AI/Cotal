/** Exercise the real daemon on a private, exhausted Linux tmpfs. */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { skipSuite } from "@cotal-ai/smoke-kit";

const namespace = ["-Urmpf", "--kill-child", "--mount-proc"];
const env = { PATH: process.env.PATH, DO_NOT_TRACK: "1" };
if (process.platform !== "linux") skipSuite("daemon-disk-full real filesystem cells: Linux only (0 passed, 0 failed, suite skipped)");
const probe = spawnSync("unshare", [...namespace, "true"], { env, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
if ((probe.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
  skipSuite("daemon-disk-full real filesystem cells: unshare is unavailable (0 passed, 0 failed, suite skipped)");
}
if (probe.error) throw probe.error;
if (probe.status !== 0) {
  if (!/Operation not permitted|Permission denied|Invalid argument|unrecognized option/i.test(probe.stderr)) throw new Error(`could not probe mount namespace: ${probe.stderr}`);
  skipSuite("daemon-disk-full real filesystem cells: unprivileged Linux mount/PID namespaces unavailable (0 passed, 0 failed, suite skipped)");
}

const disk = mkdtempSync(join(realpathSync(tmpdir()), "ddf-"));
const scenario = fileURLToPath(new URL("./_fixture-daemon-disk-full.mjs", import.meta.url));
try {
  const runner = spawn("unshare", [...namespace, "sh", "-ec", `
    mount -t tmpfs -o size=8m,mode=0700 tmpfs "$1"
    mkdir -m 0700 "$1/home" "$1/home/daemon"
    mount -t tmpfs -o size=8m,nr_inodes=128,mode=0700 tmpfs "$1/home/daemon"
    exec "$2" "$3" "$1"
  `, "daemon-disk-full", disk, process.execPath, scenario], { env, stdio: "inherit", detached: true });
  const kill = () => { runner.kill("SIGKILL"); };
  const timer = setTimeout(() => { console.error("daemon-disk-full: scenario timed out"); kill(); }, 120_000);
  const signal = () => { process.exitCode = 1; kill(); };
  process.once("SIGINT", signal);
  process.once("SIGTERM", signal);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      runner.once("error", reject);
      runner.once("close", resolve);
    });
    if (code !== 0) process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", signal);
    process.off("SIGTERM", signal);
  }
} finally {
  rmSync(disk, { recursive: true, force: true });
}
