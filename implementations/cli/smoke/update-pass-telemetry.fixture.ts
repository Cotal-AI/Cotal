import assert from "node:assert/strict";
import { mkdirSync, statSync } from "node:fs";
import { registry, type Command } from "@cotal-ai/core";
import { extensionMutationLockPath } from "@cotal-ai/workspace";
import "../src/index.js";
import { executeUpdate, updateRuntime } from "../src/commands/update.js";
import { armTelemetry } from "../src/telemetry.js";

// Earlier setup is covered by the live CLI. Leave a non-file entry only after refresh so the
// command reaches its own native extension pass lock and cannot begin extension updates.
const lock = `${extensionMutationLockPath()}.update`;
armTelemetry(registry, registry.resolve<Command>("command", "update"), [], Date.now());
process.exitCode = await executeUpdate(false, {
  ...updateRuntime,
  reportRunningManager: async () => "none",
  preflightReplacement: async () => {},
  reconcile: async () => {},
  refreshConnectors: async () => { mkdirSync(lock, { recursive: true, mode: 0o700 }); },
  extensions: () => assert.fail("the update attempted to enumerate extensions after a refused pass"),
  npm: args => {
    assert.equal(args[0], "view");
    return { status: 0, stdout: JSON.stringify(updateRuntime.version()), stderr: "" };
  },
});
assert(statSync(lock).isDirectory());
