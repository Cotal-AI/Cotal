import { join } from "node:path";
import { registry } from "@cotal-ai/core";
import "../src/index.js";
import { runCli } from "../src/command.js";
import { updateRuntime } from "../src/commands/update.js";

// A local update whose extension pass prints a failure carrying values the masker cannot recognise:
// a private-scope package and a registry host without a scheme. `mapped` fails the extension read,
// whose line has a known reason and carries other failures' opening words after it; `unmatched` fails
// one extension's check, whose line starts with its package name and has none.
const unmatched = process.env.SMOKE_PRINTED_REASON === "unmatched";
const detail = "@private-scope/agent-tools from registry.internal:4873";
Object.assign(updateRuntime, {
  checkout: () => true,
  version: () => "0.190.0",
  installPrefix: () => undefined,
  preflightReplacement: async () => {},
  reportRunningManager: async () => "none",
  reconcile: async () => {},
  refreshConnectors: async () => {},
  extensions: () => {
    if (unmatched) return [{ pkg: "@cotal-ai/fixture-extension", version: "0.190.0" }];
    // The value after the fixed words imitates another failure's opening words; the leading words decide.
    throw new Error(`connector installs: staged pre-install check refused: could not read ${detail}`);
  },
  verifyExtension: () => { throw new Error(`could not verify ${detail}`); },
  npm: () => ({ status: 0, stdout: JSON.stringify("0.190.0"), stderr: "" }),
});
// Exercise the shipped update command and its telemetry, without a real installation.
process.argv[1] = join(import.meta.dirname, "../../../bin/dist/cotal.js");
await runCli(registry, ["update"]);
