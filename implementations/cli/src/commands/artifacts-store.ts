/**
 * `cotal artifacts store`: show a space's artifact store binding and its last bind proof, bind it to an
 * `s3` bucket, or unbind it back to the default store. It writes the entries the delivery daemon reads,
 * beside the space's artifacts endpoint material, and restarts nothing: it prints the command that
 * applies the change.
 *
 * `bind` proves the bucket before it writes anything, and refuses while the store being left still
 * holds live artifacts. No key is ever printed, including a key id or the name of a key in the file.
 */
import type { FlagSpec, FlagValues, ParsedArgs } from "@cotal-ai/core";
import { ConfirmationRequired, CommandFailure, jsonFlag, plainFlag, presentationOf, readLocalRecordSource, writeResult, type Report } from "@cotal-ai/workspace";
import * as prompts from "../lib/prompts.js";
import { canPrompt } from "./meshes-wizard.js";
import { yesRequired } from "../lib/confirmation-required.js";
import { showStore } from "./artifacts-store-show.js";
import { bindS3, unbind } from "./artifacts-store-bind.js";

export const artifactsFlags = [
  { name: "space", short: "s", type: "string", value: "<name>", description: "the space to act on (default: this folder's space, or the selected one)" },
  { name: "bucket", type: "string", value: "<name>", description: "bind s3: the bucket" },
  { name: "region", type: "string", value: "<region>", description: "bind s3: the bucket's region" },
  { name: "endpoint", type: "string", value: "<origin>", description: "bind s3: the service's origin, such as https://host:9000; leave it out for AWS" },
  { name: "path-style", type: "boolean", description: "bind s3: address the bucket in the path, as most self-run services need" },
  { name: "link-ttl", type: "string", value: "<seconds>", description: "bind s3: how long an upload or download link works, 1 to 300 (default 300)" },
  { name: "credentials", type: "string", value: "<file|->", description: "bind s3: a private JSON file with one key pair per role, or - for stdin", completion: "files" },
  { name: "yes", short: "y", type: "boolean", description: "confirm without the terminal question" },
  jsonFlag,
  plainFlag,
] as const satisfies readonly FlagSpec[];

export type ArtifactsValues = FlagValues<typeof artifactsFlags>;

export const artifactsSubcommands = [
  {
    name: "store",
    summary: "show, bind or unbind the space's artifact store; run it from the space's root on the broker host",
    usage: "cotal artifacts store [show] | store bind s3 --bucket <name> --region <region> [--endpoint <origin>] [--path-style] [--link-ttl <s>] --credentials <file|-> [-y] | store unbind [-y]",
    outputs: ["json", "plain"],
    prepareMeshTarget: false,
    subcommands: [
      { name: "show", flagNames: ["space", "json", "plain"], summary: "the binding, the stored settings, which roles have a key, the last bind proof, and what the delivery daemon reports", usage: "cotal artifacts store show [--space <name>] [--json|--plain]", outputs: ["json", "plain"], reads: true, prepareMeshTarget: false },
      { name: "bind", flagNames: ["space", "bucket", "region", "endpoint", "path-style", "link-ttl", "credentials", "yes", "json", "plain"], summary: "prove an S3-compatible bucket, then bind the space to it", usage: "cotal artifacts store bind s3 --bucket <name> --region <region> [--endpoint <origin>] [--path-style] [--link-ttl <seconds>] --credentials <file|-> [--space <name>] [-y|--yes] [--json|--plain]", outputs: ["json", "plain"], prepareMeshTarget: false },
      { name: "unbind", flagNames: ["space", "yes", "json", "plain"], summary: "bind the space back to the default store, jetstream", usage: "cotal artifacts store unbind [--space <name>] [-y|--yes] [--json|--plain]", outputs: ["json", "plain"], prepareMeshTarget: false },
    ],
    examples: [
      { command: "cotal artifacts store", note: "show the binding and its last bind proof" },
      { command: "cotal artifacts store bind s3 --bucket <name> --region <region> --credentials <file>", note: "bind the space to a bucket" },
      { command: "cotal artifacts store unbind", note: "go back to the default store" },
    ],
  },
] as const;

const usage = (message: string): CommandFailure => new CommandFailure("refused", "USAGE_INVALID", message, { remedy: "run `cotal artifacts store --help`" });

/** Input checks only: no connection, no file read. */
export function validateArtifactsArguments(args: ParsedArgs): void {
  const [noun, verb, kind, ...rest] = args.positionals;
  const v = args.values as ArtifactsValues;
  presentationOf(v);
  if (noun !== "store") throw usage(noun === undefined ? "cotal artifacts needs a subcommand: store" : `cotal artifacts has no subcommand "${noun}"; it has store`);
  const s3Flags = ["bucket", "region", "endpoint", "path-style", "link-ttl", "credentials"] as const;
  if (verb === undefined || verb === "show" || verb === "unbind") {
    if (kind !== undefined) throw usage(`cotal artifacts store ${verb ?? "show"} takes no further words`);
    const stray = s3Flags.filter((f) => v[f] !== undefined);
    if (stray.length) throw usage(`--${stray[0]} is for \`cotal artifacts store bind s3\``);
    if ((verb ?? "show") === "show" && v.yes) throw usage("cotal artifacts store show changes nothing, so it takes no --yes");
    return;
  }
  if (verb !== "bind") throw usage(`cotal artifacts store has no subcommand "${verb}"; it has show, bind and unbind`);
  if (kind === "jetstream") throw usage("jetstream is the default store; run `cotal artifacts store unbind` to go back to it");
  if (kind !== "s3") throw usage(kind === undefined ? "cotal artifacts store bind needs a store: s3" : `cotal artifacts store bind takes s3, not "${kind}"`);
  if (rest.length) throw usage("cotal artifacts store bind s3 takes no further words");
  for (const f of ["bucket", "region", "credentials"] as const) if (v[f] === undefined) throw usage(`cotal artifacts store bind s3 needs --${f}`);
  if (v.credentials === "-" && process.stdin.isTTY) throw usage("--credentials - reads stdin, and stdin is a terminal; pipe the file in or name it");
  if (v["link-ttl"] !== undefined && !/^[1-9][0-9]{0,2}$/.test(v["link-ttl"])) throw usage("--link-ttl takes whole seconds from 1 to 300");
}

/** The confirmation, after the proof and before any write. False when the operator declines. */
export async function confirmed(values: ArtifactsValues, message: string): Promise<boolean> {
  if (values.yes) return true;
  const answer = await prompts.confirm({ message, initialValue: false });
  return !prompts.isCancel(answer) && answer === true;
}

/** R9, checked first: a command that cannot ask needs --yes before anything reaches the bucket. */
export function assertCanConfirm(values: ArtifactsValues, action: string, stdinTaken: boolean): void {
  const json = presentationOf(values) === "json";
  if (values.yes || (canPrompt() && !json && !stdinTaken)) return;
  const message = stdinTaken && !json ? `${action} requires --yes because --credentials - takes stdin, so there is no terminal to ask in` : yesRequired(action, json);
  throw new ConfirmationRequired(message, { remedy: `add --yes to ${action} without a prompt` });
}

/** The credentials file's bytes, or stdin's, bounded, never echoed. */
export async function readCredentials(source: string): Promise<string> {
  if (source === "-") {
    if (process.stdin.isTTY) throw usage("--credentials - reads stdin, and stdin is a terminal; pipe the file in or name it");
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const chunk of process.stdin) {
      n += (chunk as Buffer).length;
      if (n > CREDENTIALS_LIMIT) throw new CommandFailure("refused", "SCHEMA_INVALID", "the credentials on stdin exceed their byte limit");
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const bytes = readLocalRecordSource(source, CREDENTIALS_LIMIT, true);
  if (bytes === undefined) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `${source} does not exist; nothing was changed`, { target: { path: source } });
  return bytes.toString("utf8");
}

export const CREDENTIALS_LIMIT = 16 * 1024;

/** `cotal artifacts store …`. */
export async function artifacts(args: ParsedArgs): Promise<void> {
  validateArtifactsArguments(args);
  const v = args.values as ArtifactsValues;
  const verb = args.positionals[1] ?? "show";
  if (verb === "show") return showStore(v);
  if (verb === "unbind") return unbind(v);
  return bindS3(v);
}

/** A result with nothing written. */
export function writeUnchanged(values: ArtifactsValues, target: unknown, result: Record<string, unknown>, title: string, lines: string[]): void {
  writeResult(presentationOf(values), { command: "artifacts", target, result, noOp: true }, (): Report => ({ sections: [{ title, blocks: [{ kind: "lines", lines }] }] }));
}
