import type { RunCliOptions, runCli as dispatch } from "./command.js";
import { asksForHelp, leadingInvocation } from "./lib/leading-flags.js";

/** The dispatcher without the command surface. `@cotal-ai/cli` registers every base command when it
 *  is imported; a composition root that has loaded only the commands one process runs reads the
 *  command word with `commandWord` and dispatches with `runCli` from here instead, so none of the
 *  others load. Importing this module loads no command and not the dispatcher itself. */
export { commandWord } from "./lib/leading-flags.js";
export { completeFileWrites, ownStdoutErrors, stdoutError } from "./lib/stdout-owner.js";

/** Whether an installed extension has a command no built-in extension ships. Every start warns about one
 *  that has the name of a built-in command, and only the whole surface knows all of those names. An
 *  unfinished install, which the dispatcher completes later, and an unreadable inventory count as yes. */
export async function extensionAddsCommand(): Promise<boolean> {
  const { isSeededCommand, loadExtensionsManifest } = await import("@cotal-ai/workspace");
  const { extensionPromotionPending } = await import("./lib/extension-stage.js");
  try {
    return extensionPromotionPending() || loadExtensionsManifest().extensions.some((entry) =>
      entry.commands.some((command) => [command.name, ...(command.aliases ?? [])].some((word) => !isSeededCommand(word))));
  } catch { return true; }
}

interface DispatchOptions extends RunCliOptions {
  /** @internal Lets the binary install its notice and load only the selected command surfaces. */
  prepare?: (command: string | undefined, help: boolean) => Promise<void>;
}

export async function runCli(registry: Parameters<typeof dispatch>[0], argv: string[], opts?: DispatchOptions): ReturnType<typeof dispatch> {
  if (opts?.prepare) {
    const { original, word, args } = leadingInvocation(argv);
    await opts.prepare(original, word === "help" || asksForHelp(args));
  }
  return (await import("./command.js")).runCli(registry, argv, opts);
}
