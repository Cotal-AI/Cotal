import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";

const root = mkdtempSync(join(tmpdir(), "cotal-fresh-guidance-"));
const home = join(root, "home");
const cwd = join(root, "project");
const cotalHome = join(cwd, ".cotal");
// The private machine home stops project discovery without making cwd a mesh project.
// The parent marker exercises this boundary even when TMPDIR has no project above it.
for (const dir of [home, cwd, cotalHome, join(root, ".cotal")]) mkdirSync(dir, { mode: 0o700 });
const bin = join(import.meta.dirname, "..", "dist", "cotal.js");
// A next step printed for another folder names the `cotal` found on PATH, else this process's own node
// and entry. The children run with a launcher first on PATH, in the suite's own folder and for them only.
const launcher = join(root, "launcher");
mkdirSync(launcher, { mode: 0o700 });
const quoted = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
writeFileSync(join(launcher, "cotal"), `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(bin)} "$@"\n`, { mode: 0o700 });
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["FORCE_COLOR", "NO_COLOR"].includes(key))),
  HOME: home, USERPROFILE: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: join(home, "config"),
  COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1",
  PATH: `${launcher}${delimiter}${process.env.PATH ?? ""}`,
};
const { check, finish } = createSuite();
function cli(args: string[], status = 0): string {
  const result = spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result.stdout + result.stderr;
}
const help = cli(["login", "--help"]);
check("login help names direct Cloud sign-in instead of a chooser", help.includes("sign in to Cotal Cloud and approve sign-in") && !help.includes("choose a provider"), help);
const spaces = cli(["space"]);
check("an empty space listing points at Cloud login", spaces.includes("cotal login"), spaces);
const use = cli(["use"]);
check("an empty fresh selection points at login", use.includes("`cotal login`"), use);
const preview = cli(["spawn", "--dry-run"], 2);
check("a fresh spawn preview refusal points at login and retains local alternatives", preview.includes("`cotal login`") && preview.includes("`cotal up`") && preview.includes("`--server`"), preview);
const status = cli(["status"]);
check("fresh status Next points at login", status.split("\nNext\n")[1]?.includes("cotal login") === true, status);
finish();
