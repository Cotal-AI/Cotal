/**
 * A systemd user environment larger than 16 KiB must not stop hosted Managers from starting. The
 * check runs against the real user manager: it adds variables until `show-environment` is well past
 * 16 KiB, asks the Linux Manager host whether hosted Managers are available, and removes exactly the
 * variables it added.
 *
 * Run: pnpm exec tsx bin/smoke/daemon-user-environment-size.smoke.ts
 */
import { execFileSync } from "node:child_process";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { linuxManagerHost } from "../daemon/manager-host-linux.js";

if (process.platform !== "linux") skipSuite("the systemd user environment exists on Linux only");

const { check, finish } = createSuite();
const systemctl = (...args: string[]) => execFileSync("systemctl", ["--user", "--no-ask-password", ...args], { encoding: "utf8", timeout: 20_000 });
const names = Array.from({ length: 20 }, (_, index) => `COTAL_ENV_SIZE_SMOKE_${String(index).padStart(2, "0")}`);
const present = new Set(systemctl("show-environment").split("\n").map(line => line.slice(0, line.indexOf("="))));
const taken = names.filter(name => present.has(name));
if (taken.length) throw new Error(`the user environment already holds ${taken.join(", ")}; remove them and run again`);

const added: string[] = [];
try {
  for (const name of names) {
    systemctl("set-environment", `${name}=${"x".repeat(1000)}`);
    added.push(name);
  }
  const bytes = Buffer.byteLength(systemctl("show-environment"));
  check(`the user environment is past 16 KiB (${bytes} bytes)`, bytes > 16_384);
  let refusal: string | undefined;
  try { await linuxManagerHost.assertAvailable(); }
  catch (error) { refusal = error instanceof Error ? error.message : String(error); }
  check("hosted Managers are available with an oversized user environment", refusal === undefined, refusal);
} finally {
  for (const name of added) systemctl("unset-environment", name);
}
const left = systemctl("show-environment").split("\n").filter(line => line.startsWith("COTAL_ENV_SIZE_SMOKE_"));
check("the variables the check added are removed", left.length === 0, left);
finish();
