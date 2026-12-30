import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

const guardScript = `
set -eu
assignment=$1
ctl() { /usr/bin/systemctl --user --no-ask-password --no-pager "$@"; }
environment=$(ctl show-environment)
if printf '%s\n' "$environment" | grep -q '^COTAL_HOME='; then
  echo 'Automatic wake rollback needs a dedicated user manager with COTAL_HOME unset.' >&2
  exit 1
fi
trap 'ctl unset-environment "$assignment" || exit 1' EXIT
ctl set-environment "$assignment"
printf 'ready\n'
IFS= read -r _ || :
`;

/** Hold the test home until cleanup, or until the smoke dies and the pipe closes. */
export async function holdInstalledWakeDaemonHome(home: string, env: NodeJS.ProcessEnv): Promise<() => Promise<void>> {
  // The runner can kill the suite's process group before its finally runs.
  const guard = spawn("/bin/sh", ["-c", guardScript, "wake-daemon-home", `COTAL_HOME=${home}`], {
    cwd: "/", env, detached: true, stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(guard, "close");
  try {
    const ready = await Promise.race([
      once(guard.stdout, "data").then(([chunk]) => String(chunk)),
      closed.then(() => ""),
    ]);
    assert.equal(ready, "ready\n", "could not set COTAL_HOME on the dedicated systemd user manager");
  } catch (error) {
    guard.stdin.destroy();
    await closed.catch(() => {});
    throw error;
  }
  return async () => {
    guard.stdin.destroy();
    const [code, signal] = await closed;
    assert.equal(code, 0, `could not release the fixture's systemd COTAL_HOME${signal ? ` (${signal})` : ""}`);
  };
}
