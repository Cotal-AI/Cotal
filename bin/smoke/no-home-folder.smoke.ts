/**
 * An account without a home folder, such as a user id that a container was started with, gets one answer from every command: why it can't
 * run and what to set. It never ends in a program error. The version check still answers where the environment names both Cotal's folder and
 * the one for settings.
 *
 * Run: pnpm smoke:no-home-folder
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkSecretDir } from "@cotal-ai/core/secret-fs";
import { createSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url)), root = realpathSync.native(mkdtempSync(join(tmpdir(), "no-home-"))), home = join(root, "home");
const SYSTEM = /^(path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|tmpdir|os|lang)$/i;
/** What Node does where neither the environment nor the system names a home folder. */
const WITHOUT = `import os from "node:os"; import { syncBuiltinESMExports } from "node:module"; os.homedir = () => { throw new Error("uv_os_homedir returned ENOENT"); }; syncBuiltinESMExports();`;
const PERSON = { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "local"), APPDATA: join(home, "roaming") };
/** Cotal's own folders, named without a home folder. */
const NAMED = { COTAL_HOME: join(root, "cotal"), XDG_CONFIG_HOME: join(root, "settings") };
const run = (args: readonly string[], without: boolean, folders: Record<string, string>) => spawnSync(process.execPath, [...(without ? ["--import", `data:text/javascript,${encodeURIComponent(WITHOUT)}`] : []), cli, ...args], {
  cwd: root, encoding: "utf8", timeout: 120_000, windowsHide: true,
  env: smokeTelemetryEnv({ ...Object.fromEntries(Object.entries(process.env).filter(([name]) => SYSTEM.test(name))), ...folders, COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_CONNECTOR_SEED: "1" }),
});
const variable = process.platform === "win32" ? "USERPROFILE" : "HOME";
const answer = new RegExp(`^Cotal can't find your home folder: ${variable} isn't set and this computer doesn't know one for the account that runs it[^\\n]*\\.\\nSet ${variable} to a folder that this account can write to, then run the command again\\.\\n$`);

try {
  mkSecretDir(home);
  for (const args of [["--version"], ["--help"], ["help", "status"], ["status", "--json"], ["ps"], ["daemon", "status"]]) {
    const { status, stdout, stderr } = run(args, true, {});
    check(`cotal ${args.join(" ")} says what is missing`, status === 2 && stdout === "" && answer.test(stderr), { status, stdout, stderr });
  }
  const version = run(["--version"], false, PERSON);
  for (const flag of ["--version", "-V"]) {
    const { status, stdout, stderr } = run([flag], true, NAMED);
    check(`cotal ${flag} answers where Cotal's own folders are named`, status === 0 && stdout === version.stdout && stderr === "", { status, stdout, stderr, version: version.stdout });
  }
  for (const name of ["COTAL_HOME", "XDG_CONFIG_HOME"] as const) {
    const { status, stdout, stderr } = run(["--version"], true, { [name]: NAMED[name] });
    check(`cotal --version says what is missing where only ${name} is named`, status === 2 && stdout === "" && answer.test(stderr), { status, stdout, stderr });
  }
  for (const args of [["--version", "--json"], ["status", "--json"]]) {
    const { status, stdout, stderr } = run(args, true, NAMED);
    check(`cotal ${args.join(" ")} says what is missing although Cotal's own folders are named`, status === 2 && stdout === "" && answer.test(stderr), { status, stdout, stderr });
  }
  for (const args of [["--version"], ["help", "status"]]) {
    const { status, stdout, stderr } = run(args, false, PERSON);
    check(`control: cotal ${args.join(" ")} answers with a home folder`, status === 0 && stdout.length > 0 && !stderr.includes("home folder"), { status, stderr });
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
finish();
