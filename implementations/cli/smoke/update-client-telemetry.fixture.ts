import assert from "node:assert/strict";
import { join } from "node:path";
import { Registry, registry, type ClientSetupProvider, type Command } from "@cotal-ai/core";
import { CommandFailure } from "@cotal-ai/workspace";
import { runCli } from "../src/command.js";
import { update, updateFlags, updateRuntime, validateUpdateArguments } from "../src/commands/update.js";

const typed = process.env.SMOKE_TYPED_CLIENT_FAILURE === "1";
for (const name of ["fixture-a", "fixture-b"]) {
  const provider: ClientSetupProvider = { kind: "client-setup", name, refresh: {
    name: "refresh", title: name, explain: "Refresh fixture client settings", run: () => {
      if (name === "fixture-b") return "fixture client refreshed";
      const message = "private fixture client diagnostic";
      if (typed) throw new CommandFailure("refused", "SCHEMA_INVALID", message);
      throw new Error(message);
    },
  } };
  registry.register(provider);
}
const commands = new Registry();
const command: Command = {
  kind: "command", name: "update", summary: "update client refresh fixture", flags: updateFlags,
  outputs: ["json", "plain"], prepareMeshTarget: false, validate: validateUpdateArguments,
  run: args => update(args, {
    ...updateRuntime,
    reportRunningManager: async () => "none",
    preflightReplacement: async () => {},
    reconcile: async () => {},
    refreshConnectors: async () => {},
    extensions: () => [],
    npm: args => {
      assert.equal(args[0], "view");
      return { status: 0, stdout: JSON.stringify(updateRuntime.version()), stderr: "" };
    },
  }),
};
commands.register(command);
// Providers receive the shipped CLI entry as their command, not this test's script.
process.argv[1] = join(import.meta.dirname, "../../../bin/dist/cotal.js");
await runCli(commands, ["update"]);
