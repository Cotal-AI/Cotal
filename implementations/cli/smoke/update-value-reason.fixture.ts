import { join } from "node:path";
import { registry } from "@cotal-ai/core";
import "../src/index.js";
import { runCli } from "../src/command.js";
import { updateRuntime } from "../src/commands/update.js";

// An in-place update that installs and reconciles, then ends with exit 1 on the line the daemon's generation
// wait returned (update.ts, `rt.err(activationDeferred)`). That line is a value, not words the update wrote, and
// here it starts with another failure's opening words. It must not select that failure's reason.
Object.assign(updateRuntime, {
  checkout: () => true,
  version: () => "0.190.0",
  installPrefix: () => undefined,
  preflightReplacement: async () => {},
  reportRunningManager: async () => "none",
  extensions: () => [],
  npm: (args: string[]) => args[0] === "view" ? { status: 0, stdout: JSON.stringify("99.0.0"), stderr: "" } : { status: 0, stdout: "/fixture-global-root", stderr: "" },
  npmAsync: async (args: string[]) => args[0] === "view" ? {
    status: 0, stdout: JSON.stringify({ name: "cotal-ai", version: args[1]?.endsWith("@99.0.0") ? "99.0.0" : "0.190.0", dependencies: {}, dist: { tarball: "http://127.0.0.1:1/pkg.tgz", integrity: "sha512-AA==" } }), stderr: "",
  } : { status: 0, stdout: "", stderr: "" },
  claimGlobalUpdate: () => () => {},
  globalVersion: () => undefined,
  spawnGlobal: async () => ({ status: 0, stdout: "", stderr: "" }),
  verifyGlobalEntry: () => "/fixture-global-root/cotal-ai/dist/cotal.js",
  waitForInstalledGeneration: async () => "update snapshot refused: fixture daemon text that a value carried",
});
// Exercise the shipped updater's dispatch and telemetry hook, without a real installation.
process.argv[1] = join(import.meta.dirname, "../../../bin/dist/cotal.js");
await runCli(registry, ["update", "--self"]);
