import { join } from "node:path";
import { registry } from "@cotal-ai/core";
import "../src/index.js";
import { runCli } from "../src/command.js";
import * as update from "../src/commands/update.js";

// A staged update whose target check fails with one visible line, from two sources. `parent`: the parent
// observed the check's timeout itself (execution-update.ts verifySelected, its ETIMEDOUT branch), so it
// throws the typed timeout that the CLI's update module exports to it, when that type exists. `child`: the check's child exited non-zero and printed
// those words on stderr, which verifySelected puts after the same opening words (its non-zero branch).
const parent = process.env.SMOKE_STAGED_SOURCE === "parent";
const text = "selected execution did not confirm cotal-ai@99.0.0: entry verification timed out after 300 seconds";
type Timeout = new (message: string, reason: string) => Error;
const typed = (update as unknown as { UpdateStepTimeout?: Timeout }).UpdateStepTimeout;
Object.assign(update.updateRuntime, {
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
  prepareExecution: async () => {
    throw parent && typed ? new typed(text, "entry verification timed out") : new Error(text);
  },
});
// Exercise the shipped updater's dispatch and telemetry hook, without a real installation.
process.argv[1] = join(import.meta.dirname, "../../../bin/dist/cotal.js");
await runCli(registry, ["update", "--self"]);
