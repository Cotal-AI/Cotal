import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { daemonUnitName } from "../../daemon/endpoint.js";
import { recordedSystemdArgv } from "../../daemon/install-identity.js";
import { filterDesktopApplicationPath } from "../../daemon/desktop-path.js";

export function lostHomeNativeFixture(root: string, home: string, accountHome: string, config = join(root, "lost-home-config")) {
  const tools = join(root, "lost-home-native");
  const context = join(root, "lost-home-native.json");
  const calls = join(root, "lost-home-native-calls.jsonl");
  const unit = `cotal-daemon-${createHash("sha256").update(home).digest("hex").slice(0, 16)}.service`;
  const defaultUnit = daemonUnitName(undefined);
  const unitPath = join(config, "systemd", "user", unit);
  for (const dir of [tools, join(config, "systemd", "user")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const recorder = readFileSync(new URL("daemon-systemd-tool.mjs", import.meta.url), "utf8");
  for (const tool of ["systemctl", "loginctl", "busctl"]) writeFileSync(join(tools, tool), `#!${process.execPath}\n${recorder}`, { mode: 0o700 });
  const native = { home: accountHome, config, calls, units: [unit], unitFileState: "enabled" };
  const write = (value: object) => writeFileSync(context, JSON.stringify(value), { mode: 0o600 });
  write(native);
  return {
    calls,
    env: { XDG_CONFIG_HOME: config, PATH: filterDesktopApplicationPath(`${tools}:${process.env.PATH ?? "/usr/bin:/bin"}`, dirname(process.execPath)).path, DAEMON_UNIT_FIXTURE: context },
    running(pid: number, workingDirectory = `!${userInfo().homedir}`, execPid = pid) {
      const argv = recordedSystemdArgv(readFileSync(unitPath, "utf8"));
      assert.equal(argv.at(-1), home);
      write({ ...native, mainPid: pid, execPid, execStart: argv, workingDirectory });
    },
    /** Let the stand-in also know the default daemon's unit, for a cell that drives the default home; `defaultUnit(false)`
     *  forgets it again. The running state written by `running` is kept. */
    defaultUnit(known: boolean) {
      const current = JSON.parse(readFileSync(context, "utf8")) as typeof native;
      write({ ...current, units: known ? [unit, defaultUnit] : [unit] });
    },
    defaultUnitName: defaultUnit,
  };
}
