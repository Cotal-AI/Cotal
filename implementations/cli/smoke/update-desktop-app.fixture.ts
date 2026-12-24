// Runs the real update handler on a runtime that carries desktop-runtime.json, with the app's host settings from the environment.
import { Registry, type Command } from "@cotal-ai/core";
import { runCli } from "../src/command.js";
import { update, updateFlags, updateRuntime, validateUpdateArguments } from "../src/commands/update.js";

const env = process.env;
const registry = new Registry();
const runtime = {
  ...updateRuntime,
  desktopServiceVersion: async () => env.FAKE_SERVICE === "none" ? null : env.FAKE_SERVICE || undefined,
  desktopApp: {
    platform: env.FAKE_PLATFORM as NodeJS.Platform,
    configDir: env.FAKE_APP_CONFIG,
    setupResult: env.FAKE_SETUP_RESULT,
    ownerStart: (pid: number) => { try { process.kill(pid, 0); return "tok"; } catch { return undefined; } },
    limits: { start: 5_000, run: 20_000, service: 600, poll: 20 },
  },
};
const command: Command = {
  kind: "command", name: "update", summary: "desktop app update fixture", flags: updateFlags,
  outputs: ["json", "plain"], positionals: "[off|on]", prepareMeshTarget: false, validate: validateUpdateArguments,
  run: args => update(args, runtime),
};
registry.register(command);
await runCli(registry, process.argv.slice(2));
