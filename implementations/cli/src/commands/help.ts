import { findCommand, type FlagValues, type ParsedArgs } from "@cotal-ai/core";
import { cachedUpdateSummary, CommandFailure, jsonFlag, paintFor, recordOperationContext, writeResult } from "@cotal-ai/workspace";
import { commandSurface } from "../ext-loader.js";
import { printCommandList, printHelpPath } from "../help.js";
import { metadataPositionals } from "../lib/command-path.js";
import { unknownCommandMessage } from "../lib/nearest-word.js";
import { displayCmd } from "../lib/self-exec.js";
import { findServicePreset, servicePresetCommand } from "../lib/service-presets.js";
import { partialVersionInventory, printVersion, readVersionState } from "../lib/version.js";
import { managerServiceCommand } from "./manager-service.js";
import { manifestRepair } from "../lib/update-pending.js";

/** `--all`, the older way to ask for every command, which help now always lists. It is accepted and
 *  changes nothing, and neither help nor completion offers it. */
export const helpFlags = [{ name: "all", type: "boolean", description: "accepted for scripts written before help listed every command; it changes nothing" }] as const;

/** `cotal help [command…]`: every command, or the help of the command the words name. The words
 *  select a command or alias, then its subcommands before any operands. A manager lifecycle
 *  verb is read as the dispatcher reads it, so its help is the one `--help` prints. */
export async function help(args: ParsedArgs): Promise<void> {
  const [word, ...words] = args.positionals;
  const commands = commandSurface();
  if (word === undefined) return paintFor(process.stdout, () => printCommandList(commands));
  const cmd = findCommand(commands, word);
  if (!cmd || cmd.name.startsWith("__")) throw new CommandFailure("refused", "USAGE_INVALID", unknownCommandMessage(commands, word, displayCmd({ fromAnyFolder: true })), { selfContained: true });
  const lifecycle = managerServiceCommand(cmd, words);
  let scoped = lifecycle?.cmd ?? cmd;
  if (cmd.name === "service") {
    // A directly named start preset selects help independently of any trailing startup arguments.
    const [verb, name] = words;
    const namedStart = verb === "start" && name !== undefined && findServicePreset(name) !== undefined;
    try { scoped = servicePresetCommand(cmd, namedStart ? words.slice(0, 2) : words); }
    catch (error) { if (namedStart && words.length === 2) throw error; }
  }
  const path = metadataPositionals(scoped, lifecycle?.argv ?? words).positionals.map(({ value }) => value);
  paintFor(process.stdout, () => printHelpPath(scoped, path, undefined, undefined, undefined, words));
}

export const versionFlags = [jsonFlag] as const;

/** `cotal version [--json]` (also `--version`, `-V`): this binary's version, then each installed
 *  extension's, read from disk. Plain text, since a version line is routinely machine-read, or one
 *  envelope with no target, since it reads only local metadata. */
export async function version(args: ParsedArgs): Promise<void> {
  if ((args.values as FlagValues<typeof versionFlags>).json) {
    const { current, versions, unreadable, remedy, reconciliation } = readVersionState();
    const receipt = reconciliation.kind === "unreadable" && reconciliation.source === "receipt" ? reconciliation : undefined;
    const receiptMessage = "the local update recovery record could not be read";
    const partial = unreadable !== undefined ? { message: partialVersionInventory.diagnostic, remedy: remedy ?? manifestRepair }
      : receipt && { message: receiptMessage, remedy: receipt.instruction };
    if (partial) recordOperationContext({ reportedFailure: { outcome: "partial", code: "OPERATION_PARTIAL", diagnostic: partial.message } });
    writeResult(
      "json",
      {
        command: "version",
        target: null,
        result: { version: current, update: cachedUpdateSummary(current), reconciliation, extensions: versions.map((e) => ({ package: e.pkg, version: e.version })) },
        ...(partial && { completeness: "partial", partial, warnings: [
          ...(unreadable === undefined ? [] : [{ code: "EXTENSIONS_UNREADABLE", target: null, message: `the extensions manifest could not be read: ${unreadable}` }]),
          ...(receipt ? [{ code: "RECONCILIATION_UNREADABLE", target: null, message: receiptMessage }] : []),
        ] }),
      },
      () => ({ sections: [] }),
    );
    return;
  }
  printVersion();
}
