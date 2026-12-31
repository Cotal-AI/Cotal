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
/** A call as it is written down: the program and each of its arguments, in brackets. */
const call = (...words: string[]) => words.map((word) => `<${word}>`).join("");
const program = (name: string, body: string) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n{ printf '<%s>' ${name} "$@"; echo; } >> '${asked.replaceAll("'", `'\\''`)}'\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
};
/** The lines logind answers with to the question about the user, and to the one about its own settings. */
const logind = (user: string[], own: string[]) => program("loginctl", `case "$*" in
*Linger*) ${user.map((line) => `echo '${line}'`).join("; ") || ":"};;
*) ${own.map((line) => `echo '${line}'`).join("; ") || ":"};;
esac`);
const SPARES = ["KillOnlyUsers=", "KillUserProcesses=no"];
const env = { PATH: bin, XDG_RUNTIME_DIR: bin, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nowhere" };
const plan = (cgroup: string) => {
  rmSync(asked, { force: true });
  const made = inOwnScope(launch, env, unit, cgroup), calls = existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n") : [];
  const [user, scope, quiet, collect, name, end, ...rest] = made.args;
  return {
    made, calls, stays: made === launch,
    scoped: made.program === join(bin, "systemd-run") && made.cwd === "/"
      && call(...[user, scope, quiet, collect, end, ...rest].map(String)) === call("--user", "--scope", "--quiet", "--collect", "--", "/bin/sleep", "600")
      && /^--unit=cotal-[0-9a-f]{12}-instance-request-[0-9a-f]{8}\.scope$/.test(name ?? ""),
  };
};
const PRECHECK = call("systemctl", "--user", "show", "--property=Version", "--value");
const LINGER = call("loginctl", "show-user", String(process.getuid?.()), "--property=Linger"), KILL = call("loginctl", "show-user", "--property=KillUserProcesses", "--property=KillOnlyUsers");
/** The plan is the one named, and exactly these questions led to it. */
const expect = (what: string, cgroup: string, as: "stays" | "scoped", ...questions: string[]) => {
  const seen = plan(cgroup);
  check(what, seen[as] && seen.calls.join("|") === [PRECHECK, ...questions].join("|"), seen);
};

try {
  program("systemd-run", "exit 0");
  program("systemctl", "echo 257");
  logind(["Linger=no"], SPARES);
  if (process.platform !== "linux") {
    const seen = plan(`0::${APP}\n`);
    check("off Linux the launch is unchanged", seen.stays, seen);
  } else {
    expect("a login's scope that outlives the user manager keeps the launch", LOGIN, "stays", LINGER, KILL);
    expect("  also on cgroup v1, by its systemd hierarchy", "7:memory:/\n1:name=systemd:/user.slice/user-1000.slice/session-c3.scope\n", "stays", LINGER, KILL);
    expect("an app's scope gives the launch a scope of its own, and logind is not asked", `0::${APP}\n`, "scoped");
    expect("  also when another cgroup v1 hierarchy names a login", `7:memory:/user.slice/user-1000.slice/session-7.scope\n1:name=systemd:${APP}\n`, "scoped");
    expect("  also when the app's scope is named like a login's", "0::/user.slice/user-1000.slice/user@1000.service/app.slice/session-7.scope\n", "scoped");
    expect("  also when the user manager holds a slice and scope named like a login's", "0::/user.slice/user-1000.slice/user@1000.service/user.slice/user-1000.slice/session-7.scope\n", "scoped");
    expect("  also when a group inside the app's scope is named like a login's path", `0::${APP}/work:/user.slice/user-1000.slice/session-7.scope\n`, "scoped");
    expect("  also when only one of systemd's two lines names a login", `1:name=systemd:${APP}\n${LOGIN}`, "scoped");
    expect("  whichever of the two comes first", `${LOGIN}1:name=systemd:${APP}\n`, "scoped");
    expect("so does a system service", "0::/system.slice/build.service\n", "scoped");
    expect("so does a place that proc does not tell", "", "scoped");
    expect("  or tells only from inside a cgroup namespace", "0::/\n", "scoped");
    logind(["Linger=yes"], SPARES);
    expect("a login of a user who lingers gives a scope of its own", LOGIN, "scoped", LINGER);
    logind(["Linger=no"], ["KillUserProcesses=yes", "KillOnlyUsers="]);
    expect("so does a login whose processes logind kills", LOGIN, "scoped", LINGER, KILL);
    logind(["Linger=no"], ["KillUserProcesses=no", "KillOnlyUsers=someone"]);
    expect("  or kills for the users it lists", LOGIN, "scoped", LINGER, KILL);
    logind([], SPARES);
    expect("so does a login when logind does not say whether the user lingers", LOGIN, "scoped", LINGER);
    logind(["Linger=no"], []);
    expect("  or whether it kills a login's processes", LOGIN, "scoped", LINGER, KILL);
    for (const own of [...SPARES, SPARES.join()]) {
      logind(["Linger=no"], [own]);
      expect(`  or answers only ${own}`, LOGIN, "scoped", LINGER, KILL);
    }
    program("loginctl", "echo Linger=no; exit 1");
    expect("  or when the question fails", LOGIN, "scoped", LINGER);
    rmSync(join(bin, "loginctl"));
    expect("  or when there is no loginctl", LOGIN, "scoped");
  }
} finally {
  rmSync(bin, { recursive: true, force: true });
}
finish();
