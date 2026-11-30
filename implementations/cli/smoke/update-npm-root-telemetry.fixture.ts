import assert from "node:assert/strict";
import { join } from "node:path";
import { registry } from "@cotal-ai/core";
import "../src/index.js";
import { runCli } from "../src/command.js";
import { updateRuntime } from "../src/commands/update.js";

const invalid = process.env.SMOKE_INVALID_NPM_ROOT === "1";
const marker = "private fixture npm root";
Object.assign(updateRuntime, {
  checkout: () => true,
  version: () => "0.190.0",
  installPrefix: () => undefined,
  preflightReplacement: async () => {},
  reportRunningManager: async () => "none",
  extensions: () => [],
  npm: (args: string[]) => {
    if (args[0] === "view") return { status: 0, stdout: JSON.stringify("99.0.0"), stderr: "" };
    assert.deepEqual(args, ["root", "-g"]);
    return invalid ? { status: 0, stdout: marker, stderr: "" } : { status: 17, stdout: "", stderr: marker };
  },
  npmAsync: async (args: string[]) => args[0] === "view" ? {
    status: 0, stdout: JSON.stringify({ name: "cotal-ai", version: args[1]?.endsWith("@99.0.0") ? "99.0.0" : "0.190.0", dependencies: {}, dist: { tarball: "http://127.0.0.1:1/pkg.tgz", integrity: "sha512-AA==" } }), stderr: "",
  } : { status: 0, stdout: "", stderr: "" },
  claimGlobalUpdate() { assert.fail("the refused root must not reach the installation lock"); },
  async spawnGlobal() { assert.fail("the refused root must not start an installation"); },
});
// Exercise the shipped updater's dispatch and telemetry hook, without a real installation.
process.argv[1] = join(import.meta.dirname, "../../../bin/dist/cotal.js");
await runCli(registry, ["update", "--self"]);
