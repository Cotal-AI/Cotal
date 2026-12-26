/**
 * Where a background service starts on Linux. Under the systemd user manager, as an app's agent or
 * a desktop terminal is, it gets a user scope of its own. From a login's own scope, as over SSH, it
 * stays there unless lingering keeps the user manager running after the last logout: systemd ends
 * every user scope with the user manager, and leaves a login's scope while a process runs in it.
 * The systemd programs are stand-ins on PATH, so no user manager is needed.
 *
 * Run: pnpm smoke:service-scope
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { inOwnScope } from "../src/lib/service-scope.js";

const { check, finish } = createSuite();
const launch = { program: "/bin/sleep", args: ["600"], cwd: "/" };
const unit = { space: "scope", instanceId: "instance", launchRequestId: "request" };
const LOGIN = "0::/user.slice/user-1000.slice/session-7.scope\n";
const APP = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code-42.scope\n";

if (process.platform !== "linux") {
  check("off Linux the launch is unchanged", inOwnScope(launch, process.env, unit) === launch);
} else {
  const bin = mkdtempSync(join(tmpdir(), "cotal-service-scope-"));
  const program = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  try {
    program("systemd-run", "exit 0");
    program("systemctl", "echo 257");
    const env = { PATH: bin, XDG_RUNTIME_DIR: bin, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nowhere" };
    const scoped = (cgroup: string) => inOwnScope(launch, env, unit, cgroup).args.includes("--scope");
    const same = (cgroup: string) => inOwnScope(launch, env, unit, cgroup) === launch;
    check("from a login's scope with no answer about lingering it stays in that scope", same(LOGIN));
    program("loginctl", 'test "$1 $2 $3 $4" = "show-user $(/usr/bin/id -u) --property=Linger --value" && echo no');
    check("from a login's scope without lingering it stays in that scope", same(LOGIN));
    check("  and so it does from the named hierarchy of cgroup v1", same("2:cpu:/\n1:name=systemd:/user.slice/user-1000.slice/session-c3.scope\n"));
    check("from an app's scope without lingering it gets a scope of its own", scoped(APP));
    check("  and so it does outside every login, as from a system service", scoped("0::/system.slice/build.service\n"));
    check("  and from an app's scope that is named like a login's", scoped("0::/user.slice/user-1000.slice/user@1000.service/app.slice/session-7.scope\n"));
    program("loginctl", 'test "$1 $2 $3 $4" = "show-user $(/usr/bin/id -u) --property=Linger --value" && echo yes');
    check("from a login's scope with lingering it gets a scope of its own", scoped(LOGIN));
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}
finish();
