#!/usr/bin/env node
/** The generation-local Node preflight and CLI entry. Reached through the built-ins bootstrap. */
import { homedir } from "node:os";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { useProgramCache } from "./compile-cache.js";
import { ensureSupportedNode, recordRunningVersion } from "./cotal.js";

// The updater probes this form. Leave usage and invalid-home diagnostics to the dispatcher.
async function runVersionFlag(): Promise<boolean> {
  if (process.argv.length !== 3 || (process.argv[2] !== "--version" && process.argv[2] !== "-V")) return false;
  const { cotalHomeProblem, homeCotalDir } = await import("@cotal-ai/workspace");
  const home = process.env.COTAL_HOME;
  if ((home && !isAbsolute(home)) || cotalHomeProblem()) return false;
  // Where nothing names Cotal's folder, this refuses. The answer would otherwise speak of an update record that it couldn't look for.
  homeCotalDir();
  const { completeFileWrites, stdoutError } = await import("@cotal-ai/cli/dispatch");
  const { cliVersion, printVersion } = await import("@cotal-ai/cli/version");
  (await import("./update-notice.js")).installUpdateNotice(process.argv.slice(2), cliVersion());
  process.stdout.on("error", stdoutError);
  completeFileWrites();
  await (await import("./startup-interrupt.js")).releaseStartupInterrupt();
  printVersion();
  return true;
}

/** Says it where this account has no home folder, such as a user id that a container was started with. */
function ensureHomeFolder(): void {
  try { homedir(); return; }
  catch { /* It is said below. */ }
  const variable = process.platform === "win32" ? "USERPROFILE" : "HOME", id = process.getuid?.();
  process.stderr.write(`Cotal can't find your home folder: ${variable} isn't set and this computer doesn't know one for the account that runs it${id === undefined ? "" : ` (user id ${id})`}.\n`
    + `Set ${variable} to a folder that this account can write to, then run the command again.\n`);
  process.exit(2);
}

async function start(): Promise<void> {
  // Before anything reads the path of this Node.js.
  if (process.platform === "darwin" && process.ppid === 1) (await import("./daemon/homebrew-node.js")).keepHomebrewNode();
  const commandWord = process.argv.slice(2).find((word) => !word.startsWith("-"));
  if (!commandWord?.startsWith("__")) (await import("./startup-interrupt.js")).holdStartupInterrupt();
  const { executionIdentity } = await import("@cotal-ai/workspace");
  const identity = executionIdentity();
  if (identity && identity.logicalEntry === identity.loadedEntry) {
    const { retireSupersededExecutionDescriptor } = await import("./execution-transaction.js");
    retireSupersededExecutionDescriptor(dirname(dirname(identity.logicalEntry)));
  }
  if (await runVersionFlag()) return;
  ensureHomeFolder();
  await import("./run.js");
}

ensureSupportedNode();
recordRunningVersion(fileURLToPath(new URL("..", import.meta.url)));
setFlagsFromString("--no-maglev");
setFlagsFromString("--no-concurrent-sparkplug");
// After the flags, because the compiled code belongs to them, and before everything that is loaded below.
useProgramCache();
const emitWarning = process.emitWarning.bind(process) as (...args: unknown[]) => void;
process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
  if (warning !== "The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.") emitWarning(warning, ...rest);
}) as typeof process.emitWarning;
const bearerDone = process.argv[2] === "agent-bearer" && await (await import("@cotal-ai/auth/agent-bearer")).runAgentBearerEntry(process.argv.slice(3));
if (process.argv[2] === "__update-check") {
  await (await import("./update-notice.js")).updateCheckWorker();
} else if (!bearerDone) {
  // Only the version check can do without a home folder, where the environment names both Cotal's folder and the one for settings. Every
  // command needs one.
  try { await start(); }
  catch (error) { ensureHomeFolder(); throw error; }
}
