/**
 * A systemd user environment larger than 16 KiB must not stop hosted Managers from starting, and the
 * check that the user manager answers must say what is true. The first part runs against the real user
 * manager: it adds variables until `show-environment` is well past 16 KiB, asks the Linux Manager host
 * whether hosted Managers are available, and removes exactly the variables it added. The second part
 * puts stand-in `systemctl` tools on PATH to reach each refusal, and checks that the service unit directory
 * read accepts an environment larger than 64 KiB.
 *
 * Run: pnpm exec tsx bin/smoke/daemon-user-environment-size.smoke.ts
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { systemdUserUnitDirectory } from "@cotal-ai/cli/service-systemd";
import { linuxManagerHost } from "../daemon/manager-host-linux.js";

if (process.platform !== "linux") skipSuite("the systemd user environment exists on Linux only");

const { check, finish } = createSuite();
const systemctl = (...args: string[]) => execFileSync("systemctl", ["--user", "--no-ask-password", ...args], { encoding: "utf8", timeout: 20_000 });
const names = Array.from({ length: 20 }, (_, index) => `COTAL_ENV_SIZE_SMOKE_${String(index).padStart(2, "0")}`);
const present = new Set(systemctl("show-environment").split("\n").map(line => line.slice(0, line.indexOf("="))));
const taken = names.filter(name => present.has(name));
if (taken.length) throw new Error(`the user environment already holds ${taken.join(", ")}; remove them and run again`);

let lastCode: string | undefined;
const refusal = async (): Promise<string | undefined> => {
  lastCode = undefined;
  try { await linuxManagerHost.assertAvailable(); return undefined; }
  catch (error) { lastCode = (error as { code?: string }).code; return error instanceof Error ? error.message : String(error); }
};

const added: string[] = [];
try {
  for (const name of names) {
    systemctl("set-environment", `${name}=${"x".repeat(1000)}`);
    added.push(name);
  }
  const bytes = Buffer.byteLength(systemctl("show-environment"));
  check(`the user environment is past 16 KiB (${bytes} bytes)`, bytes > 16_384);
  const answer = await refusal();
  check("hosted Managers are available with an oversized user environment", answer === undefined, answer);
} finally {
  for (const name of added) systemctl("unset-environment", name);
}
const left = systemctl("show-environment").split("\n").filter(line => line.startsWith("COTAL_ENV_SIZE_SMOKE_"));
check("the variables the check added are removed", left.length === 0, left);

const tools = mkdtempSync(join(tmpdir(), "env-size-tools-"));
const pathEnv = process.env.PATH;
const standIn = (body: string) => { writeFileSync(join(tools, "systemctl"), `#!/bin/sh\n${body}\n`); chmodSync(join(tools, "systemctl"), 0o755); };
try {
  process.env.PATH = [tools, pathEnv].join(delimiter);
  standIn("echo 'Failed to connect to user scope bus via local transport: No such file or directory' >&2\nexit 1");
  const noBus = await refusal();
  check("an unreachable user bus says systemd is not running", noBus === "Linux hosted Managers require systemd-run and a running systemd user manager" && lastCode === undefined, noBus);
  standIn("echo 'Some other failure' >&2\nexit 1");
  const other = await refusal();
  check("any other failure says the user service manager did not answer", other === "The user service manager did not answer the check that hosted Managers need before they start", other);
  check("that sentence does not claim systemd is missing", other !== undefined && !/require systemd-run/.test(other));
  check("that failure carries the reason code the app maps to its own sentence", lastCode === "service-manager-silent", lastCode);
  standIn("sleep 30");
  const started = Date.now();
  const hung = await refusal();
  check("a systemctl that never answers is the same silent-manager refusal after its deadline", lastCode === "service-manager-silent" && Date.now() - started < 15_000, { lastCode, hung });

  // The unit directory read needs HOME and XDG_CONFIG_HOME from the output, so it reads the whole environment.
  const config = join(tools, "cfg");
  const unitDirectory = (): { dir?: string; code?: string; silent?: boolean } => {
    try { return { dir: systemdUserUnitDirectory() }; }
    catch (error) {
      const { code, message } = error as { code?: string; message?: string };
      return { code, silent: typeof message === "string" && message.startsWith("the systemd user manager did not answer") };
    }
  };
  const environment = (padding: number) => standIn(`printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\n' '${tools}' '${config}'${padding ? `\nprintf 'LARGE_ENV='; printf '%${padding}s' '' | tr ' ' A; printf '\\n'` : ""}\nexit 0`);
  const outputBytes = () => Buffer.byteLength(execFileSync(join(tools, "systemctl"), ["--user", "show-environment"], { encoding: "utf8", maxBuffer: 1024 * 1024 }));
  environment(0);
  const small = unitDirectory();
  check("a small user environment names the manager's unit directory", small.dir === join(config, "systemd", "user"), { code: small.code });
  environment(70_000);
  if (outputBytes() <= 64 * 1024) console.log("  NOT REACHED: the stand-in environment is not larger than 64 KiB");
  else {
    const large = unitDirectory();
    check("a user environment larger than 64 KiB names the manager's unit directory", large.dir === join(config, "systemd", "user"), { code: large.code, silent: large.silent });
  }
  standIn("exit 1");
  const failed = unitDirectory();
  check("a user manager that fails still says it did not answer", failed.code === "DEPENDENCY_UNAVAILABLE" && failed.silent === true, { code: failed.code });
} finally {
  process.env.PATH = pathEnv;
  rmSync(tools, { recursive: true, force: true });
}
finish();
