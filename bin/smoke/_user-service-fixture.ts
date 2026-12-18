import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The disposable Linux user-service stand-in the desktop bridge's app routing needs before it will manage an application: a runtime
 *  folder of its own under /tmp (so socket paths stay short), a `systemctl` first on PATH that answers the two reads routing makes
 *  and refuses everything else, and the systemd user folder. Returns the runtime folder so the caller can remove it. */
export function userServiceFixture(nativeDir: string, configHome: string): string {
  const runtime = mkdtempSync("/tmp/cotal-app-rt-");
  writeFileSync(join(nativeDir, "systemctl"), '#!/bin/sh\ncase "$*" in\n "--user show-environment") printf "HOME=%s\\nXDG_CONFIG_HOME=%s\\n" "$HOME" "$XDG_CONFIG_HOME";;\n "--user show --no-pager --property=LoadState --value cotal-daemon.service") printf "not-found\\n";;\n *) exit 99;;\nesac\n', { mode: 0o700 });
  mkdirSync(join(configHome, "systemd", "user"), { recursive: true, mode: 0o700 });
  return runtime;
}
