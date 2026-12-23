/**
 * `cotal artifacts store`: show a space's artifact store binding and its last bind proof, or unbind it
 * back to the default store, or have the daemon adopt index rows from before rows were tagged. A direct
 * store is bound by whatever provisions the space; this command writes no store material. It restarts nothing: it prints the command that applies the change.
 *
 * `unbind` refuses while the store being left still holds live artifacts. No key is ever printed.
 */
import type { FlagSpec, FlagValues, ParsedArgs } from "@cotal-ai/core";
import { ConfirmationRequired, CommandFailure, jsonFlag, plainFlag, presentationOf, writeResult, type Report } from "@cotal-ai/workspace";
import * as prompts from "../lib/prompts.js";
import { canPrompt } from "./meshes-wizard.js";
import { yesRequired } from "../lib/confirmation-required.js";
import { showStore } from "./artifacts-store-show.js";
import { adopt } from "./artifacts-store-adopt.js";
import { unbind } from "./artifacts-store-unbind.js";

export const artifactsFlags = [
  { name: "space", short: "s", type: "string", value: "<name>", description: "the space to act on (default: this folder's space, or the selected one)" },
  { name: "yes", short: "y", type: "boolean", description: "confirm without the terminal question" },
  jsonFlag,
  plainFlag,
] as const satisfies readonly FlagSpec[];

export type ArtifactsValues = FlagValues<typeof artifactsFlags>;

export const artifactsSubcommands = [
  {
    name: "store",
    flagNames: ["space", "yes", "json", "plain"],
    summary: "show or unbind the space's artifact store, or adopt its older files; run it from the space's root on the broker host",
    usage: "cotal artifacts store [show] | store unbind [-y] | store adopt [-y]",
    outputs: ["json", "plain"],
    prepareMeshTarget: false,
    subcommands: [
      { name: "show", flagNames: ["space", "json", "plain"], summary: "the binding, the stored settings, the last bind proof, and what the delivery daemon reports", usage: "cotal artifacts store show [--space <name>] [--json|--plain]", examples: [{ command: "cotal artifacts store show", note: "show where the space's artifacts are stored" }, { command: "cotal artifacts store show --space <name>", note: "show the binding of one space" }, { command: "cotal artifacts store show --json", note: "print the binding as one JSON document" }], outputs: ["json", "plain"], reads: true, prepareMeshTarget: false },
      { name: "unbind", flagNames: ["space", "yes", "json", "plain"], summary: "bind the space back to the default store, jetstream", usage: "cotal artifacts store unbind [--space <name>] [-y|--yes] [--json|--plain]", examples: [{ command: "cotal artifacts store unbind", note: "go back to the default store" }, { command: "cotal artifacts store unbind --yes", note: "go back without the confirmation question" }, { command: "cotal artifacts store unbind --space <name>", note: "go back to the default store for one space" }], outputs: ["json", "plain"], prepareMeshTarget: false },
      { name: "adopt", flagNames: ["space", "yes", "json", "plain"], summary: "accept index rows written before index rows were tagged, once, after an upgrade", usage: "cotal artifacts store adopt [--space <name>] [-y|--yes] [--json|--plain]", examples: [{ command: "cotal artifacts store adopt", note: "bring back files sent before the upgrade" }, { command: "cotal artifacts store adopt --yes", note: "adopt them without the confirmation question" }, { command: "cotal artifacts store adopt --space <name>", note: "adopt them for one space" }], outputs: ["json", "plain"], prepareMeshTarget: false },
    ],
    examples: [
      { command: "cotal artifacts store", note: "show the binding and its last bind proof" },
      { command: "cotal artifacts store unbind", note: "go back to the default store" },
      { command: "cotal artifacts store adopt", note: "bring back files sent before an upgrade" },
    ],
  },
] as const;

const usage = (message: string): CommandFailure => new CommandFailure("refused", "USAGE_INVALID", message, { remedy: "run `cotal artifacts store --help`" });

/** Input checks only: no connection, no file read. */
export function validateArtifactsArguments(args: ParsedArgs): void {
  const [noun, verb, kind] = args.positionals;
  const v = args.values as ArtifactsValues;
  presentationOf(v);
  if (noun !== "store") throw usage(noun === undefined ? "cotal artifacts needs a subcommand: store" : `cotal artifacts has no subcommand "${noun}"; it has store`);
  if (verb !== undefined && verb !== "show" && verb !== "unbind" && verb !== "adopt") throw usage(`cotal artifacts store has no subcommand "${verb}"; it has show, unbind and adopt`);
  if (kind !== undefined) throw usage(`cotal artifacts store ${verb ?? "show"} takes no further words`);
  if ((verb ?? "show") === "show" && v.yes) throw usage("cotal artifacts store show changes nothing, so it takes no --yes");
}

/** The confirmation, before any write. False when the operator declines. */
export async function confirmed(values: ArtifactsValues, message: string): Promise<boolean> {
  if (values.yes) return true;
  const answer = await prompts.confirm({ message, initialValue: false });
  return !prompts.isCancel(answer) && answer === true;
}

/** R9, checked first: a command that cannot ask needs --yes before anything is asked of the daemon. */
export function assertCanConfirm(values: ArtifactsValues, action: string): void {
  const json = presentationOf(values) === "json";
  if (values.yes || (canPrompt() && !json)) return;
  throw new ConfirmationRequired(yesRequired(action, json), { remedy: `add --yes to ${action} without a prompt` });
}

/** `cotal artifacts store …`. */
export async function artifacts(args: ParsedArgs): Promise<void> {
  validateArtifactsArguments(args);
  const v = args.values as ArtifactsValues;
  const verb = args.positionals[1] ?? "show";
  if (verb === "show") return showStore(v);
  return verb === "adopt" ? adopt(v) : unbind(v);
}

/** A result with nothing written. */
export function writeUnchanged(values: ArtifactsValues, target: unknown, result: Record<string, unknown>, title: string, lines: string[]): void {
  writeResult(presentationOf(values), { command: "artifacts", target, result, noOp: true }, (): Report => ({ sections: [{ title, blocks: [{ kind: "lines", lines }] }] }));
}
