/**
 * Where `inOwnScope` puts a background launch on Linux. Under the systemd user manager, as an app's
 * agent is, it gets a user scope of its own. In a login's own scope, as over SSH, it stays there when
 * logind confirms that the user does not linger and that a login's processes are left alone. Each
 * other answer gives the scope of its own. The systemd programs are stand-ins on PATH that write down
 * what they are asked; no logout happens here.
 *
 * Run: pnpm smoke:service-scope
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { inOwnScope } from "../src/lib/service-scope.js";

const { check, finish } = createSuite();
const launch = { program: "/bin/sleep", args: ["600"], cwd: "/" };
const unit = { space: "scope", instanceId: "instance", launchRequestId: "request" };
const LOGIN = "0::/user.slice/user-1000.slice/session-7.scope\n";
const APP = "/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code-42.scope";
const bin = mkdtempSync(join(tmpdir(), "cotal-service-scope-")), asked = join(bin, "asked");
const program = (name: string, body: string) => {
  writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${asked}"\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
};
/** What logind answers to the question about the user and to the one about its own settings; an empty
 *  answer is a question that fails. */
const logind = (linger: string, kill: string, only = "") => program("loginctl", `case "$*" in
*Linger*) [ -n "${linger}" ] && echo "Linger=${linger}";;
*) [ -n "${kill}" ] && echo "KillOnlyUsers=${only}" && echo "KillUserProcesses=${kill}";;
esac`);
const env = { PATH: bin, XDG_RUNTIME_DIR: bin, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nowhere" };
const plan = (cgroup: string) => {
  rmSync(asked, { force: true });
  const made = inOwnScope(launch, env, unit, cgroup), calls = existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n") : [];
  const [user, scope, quiet, collect, name, end, ...rest] = made.args;
  return {
    made, calls, stays: made === launch,
    scoped: made.program === join(bin, "systemd-run") && made.cwd === "/" && [user, scope, quiet, collect, end, ...rest].join(" ") === "--user --scope --quiet --collect -- /bin/sleep 600"
      && /^--unit=cotal-[0-9a-f]{12}-instance-request-[0-9a-f]{8}\.scope$/.test(name ?? ""),
  };
};
const PRECHECK = "systemctl --user show --property=Version --value";
const LINGER = `loginctl show-user ${process.getuid?.()} --property=Linger`, KILL = "loginctl show-user --property=KillUserProcesses --property=KillOnlyUsers";
/** The plan is the one named, and exactly these questions led to it. */
const expect = (what: string, cgroup: string, as: "stays" | "scoped", ...questions: string[]) => {
  const seen = plan(cgroup);
  check(what, seen[as] && seen.calls.join("|") === [PRECHECK, ...questions].join("|"), seen);
};

try {
  program("systemd-run", "exit 0");
  program("systemctl", "echo 257");
  logind("no", "no");
  if (process.platform !== "linux") {
    const seen = plan(LOGIN.concat(APP));
    check("off Linux the launch is unchanged and no systemd program is asked", seen.stays && seen.calls.length === 0, seen);
  } else {
    expect("a login's scope that outlives the user manager keeps the launch", LOGIN, "stays", LINGER, KILL);
    expect("  also on cgroup v1, by its systemd hierarchy", "7:memory:/\n1:name=systemd:/user.slice/user-1000.slice/session-c3.scope\n", "stays", LINGER, KILL);
    expect("an app's scope gives the launch a scope of its own, and logind is not asked", `0::${APP}\n`, "scoped");
    expect("  also when another cgroup v1 hierarchy names a login", `7:memory:/user.slice/user-1000.slice/session-7.scope\n1:name=systemd:${APP}\n`, "scoped");
    expect("  also when the app's scope is named like a login's", "0::/user.slice/user-1000.slice/user@1000.service/app.slice/session-7.scope\n", "scoped");
    expect("  also when the user manager holds a slice and scope named like a login's", "0::/user.slice/user-1000.slice/user@1000.service/user.slice/user-1000.slice/session-7.scope\n", "scoped");
    expect("  also when only one of systemd's two lines names a login", `1:name=systemd:${APP}\n${LOGIN}`, "scoped");
    expect("so does a system service", "0::/system.slice/build.service\n", "scoped");
    expect("so does a place that proc does not tell", "", "scoped");
    expect("  or tells only from inside a cgroup namespace", "0::/\n", "scoped");
    logind("yes", "no");
    expect("a login of a user who lingers gives a scope of its own", LOGIN, "scoped", LINGER);
    logind("no", "yes");
    expect("so does a login whose processes logind kills", LOGIN, "scoped", LINGER, KILL);
    logind("no", "no", "someone");
    expect("  or kills them for the users it lists", LOGIN, "scoped", LINGER, KILL);
    logind("", "no");
    expect("so does a login when logind does not say whether the user lingers", LOGIN, "scoped", LINGER);
    logind("no", "");
    expect("  or whether it kills a login's processes", LOGIN, "scoped", LINGER, KILL);
    rmSync(join(bin, "loginctl"));
    expect("  or when there is no loginctl", LOGIN, "scoped");
  }
} finally {
  rmSync(bin, { recursive: true, force: true });
}
finish();
