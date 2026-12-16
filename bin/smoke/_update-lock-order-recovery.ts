/**
 * The child of `update-lock-order.smoke.ts` that runs the real interrupted update recovery, with the update runtime's own lock claims, over a
 * scratch Cotal home and npm root. Only what would reach the network or start a package manager is replaced, as the recovery fixtures do.
 * It says `started` just before the recovery and `recovered` or `failed` after it, and prints nothing else of its own.
 */
import { join } from "node:path";
import { recoverInterruptedUpdate, updateRuntime } from "../../implementations/cli/src/commands/update.js";

Object.assign(updateRuntime, {
  env: process.env,
  version: () => "0.164.6",
  isCurrent: () => false,
  preflightReplacement: async () => {},
  reconcile: async () => {},
  refreshConnectors: async () => {}, refreshClients: async () => [],
  reportRunningManager: async () => "none",
  extensions: () => [],
  installPrefix: () => undefined,
  executionGlobalRoot: () => process.env.LOCK_ORDER_ROOT!,
  npm: (args: string[]) => ({ status: 0, stderr: "", stdout: args[0] === "root" ? join(process.env.HOME!, "prefix/lib/node_modules") : args[0] === "view" && args[2] === "--json" ? JSON.stringify({ name: "cotal-ai", version: "0.13.1", dist: { tarball: "https://registry.example/cotal.tgz", integrity: "sha512-fixture" } }) : '"0.164.6"' }),
  npmAsync: async (args: string[]) => updateRuntime.npm(args),
  spawnGlobal: async () => ({ status: 0, stdout: "", stderr: "" }),
  spawn: () => ({ status: 0, stdout: "", stderr: "" }),
  verifyGlobalEntry: () => join(process.env.HOME!, "prefix/lib/node_modules/cotal-ai/dist/cotal.js"),
});

process.stdout.write("started\n");
try {
  await recoverInterruptedUpdate(updateRuntime, false);
  process.stdout.write("recovered\n");
} catch {
  process.stdout.write("failed\n");
}
setInterval(() => {}, 1000);
