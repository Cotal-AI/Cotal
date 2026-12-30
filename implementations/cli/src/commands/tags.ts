import { assertValidChannel, dialerFor, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_READ_FAILED_DETAIL, DISPLAY_LABEL_UPGRADE, EpEnvelopeError, isAuthRejection, isConcreteChannel,
  resolveDisplayLabelCall, standaloneConnectOpts, unansweredRequest, validDisplayLabel, type Command, type EpAttributedReply,
  type DisplayLabelEditData, type DisplayLabelListData, type FlagValues, type ParsedArgs, type Subcommand } from "@cotal-ai/core";
import { CommandFailure, connectUserControlOrThrow, isConnectRefusal, jsonFlag, nativeEndpointRefusal, plainFlag, presentationOf,
  serverFlag, spaceFlag, writeResult, type Report } from "@cotal-ai/workspace";
import { completingFlagValue, positionalsForCompletion } from "../lib/completion.js";
import { targetWords } from "../lib/confirmation-required.js";
import { shellWord } from "../lib/endpoint-errors.js";

const flags = [spaceFlag, serverFlag, jsonFlag, plainFlag] as const;
const labelRefusal = "You are not authorized to use display labels on that channel.";
type Action = keyof typeof DISPLAY_LABEL_COMMANDS;
type TagResult = { action: Action } & (DisplayLabelListData | DisplayLabelEditData);

const subcommands = [
  { name: "list", summary: "list a channel's display labels", operands: "<channel>", example: "cotal tags list general", reads: true },
  { name: "add", summary: "add a display label", operands: "<channel> <tag>", example: "cotal tags add general triage" },
  { name: "remove", summary: "remove a display label", operands: "<channel> <tag>", example: "cotal tags remove general triage" },
  { name: "set", summary: "replace the values of one label category", operands: "<channel> <category:value>", example: "cotal tags set general status:ready" },
  { name: "claim", summary: "add a label only while its category is free", operands: "<channel> <category:value>", example: "cotal tags claim general owner:ana" },
].map(({ name, summary, operands, example, reads }): Subcommand => ({
  name, summary, ...(reads ? { reads } : {}), flagNames: flags.map(flag => flag.name), outputs: ["plain", "json"],
  usage: `cotal tags ${name} ${operands} [--space <s>] [--server <url>] [--json|--plain]`, examples: [{ command: example, note: summary }],
}));

function parse(args: ParsedArgs) {
  const [action, raw, tag, ...extra] = args.positionals;
  const usage = (message: string): never => { throw new CommandFailure("refused", "USAGE_INVALID", message, { remedy: "run `cotal help tags`" }); };
  if (!action || !Object.hasOwn(DISPLAY_LABEL_COMMANDS, action) || !raw || extra.length || (action === "list" ? tag !== undefined : tag === undefined))
    return usage("Use `cotal tags list|add|remove|set|claim <channel> [tag]`.");
  const channel = raw.replace(/^#/, "");
  try { assertValidChannel(channel); } catch { return usage("Display labels require one concrete channel name."); }
  if (!isConcreteChannel(channel)) return usage("Display labels require one concrete channel name.");
  const valued = action === "set" || action === "claim";
  if (tag !== undefined && (!validDisplayLabel(tag) || (valued && !tag.includes(":"))))
    return usage(valued ? `Display labels ${action} requires category:value.` : "A display label must be name or name:value in lowercase ASCII.");
  return { action: action as Action, channel, ...(tag !== undefined ? { tag } : {}) };
}

function view(result: TagResult): Report {
  const { channel, labelVersion } = result;
  if ("status" in result) return { sections: [{
    title: `Display labels ${result.status === "unchanged" ? "unchanged" : "saved"} for #${channel} (label version ${labelVersion}).`, blocks: [],
  }] };
  const lines = result.labels.length ? [...result.labels] : ["No display labels."];
  const { restore } = result;
  if (restore) lines.push(restore.history === "empty"
    ? "Display labels are read-only. Labels started empty when this space was restored."
    : restore.cut === null ? "Display labels are read-only. The backup did not record an as-of time for these labels."
    : `Display labels are read-only. This restore includes labels as of ${restore.cut}.`);
  return { sections: [{ title: `#${channel} (label version ${labelVersion})`, blocks: [{ kind: "lines", lines }] }] };
}

function failure(error: unknown, target: { space: string; channel: string }, action: Action, invoked: boolean, server?: string, reply?: EpAttributedReply): CommandFailure {
  const native = reply?.reply.error ?? (error instanceof EpEnvelopeError ? error.toEpError() : undefined);
  const detail = native && { code: native.code, outcome: native.outcome, detail: native.details };
  if (!invoked && unansweredRequest(error))
    return new CommandFailure("refused", "TARGET_UNAVAILABLE", "The auth service for display labels did not answer discovery.", { target, native: detail });
  if (!invoked && (native?.code === "unavailable" || native?.code === "deadline-exceeded"))
    return new CommandFailure("failed", "OPERATION_FAILED", native.message, { target, native: detail });
  if (invoked && native?.code === "permission-denied" && (native.outcome === "not-executed" || native.outcome === "executed"))
    return new CommandFailure("refused", "PERMISSION_DENIED", labelRefusal, { target, native: { code: native.code, outcome: native.outcome } });
  if (invoked && action === "list" && native?.details?.some(item => item.kind === DISPLAY_LABEL_READ_FAILED_DETAIL))
    return new CommandFailure("failed", "OPERATION_FAILED", "The display label request did not complete.", { target, native: detail });
  if (native?.code === "unavailable" && native.outcome === "not-executed")
    return new CommandFailure("failed", "OPERATION_FAILED", native.message, { target, native: detail });
  if (!invoked || native?.outcome === "not-executed") {
    const code = nativeEndpointRefusal(native?.code);
    if (code) return new CommandFailure("refused", code, native!.message, { target, native: detail,
      ...(code === "PERMISSION_DENIED" && !reply ? { remedy: DISPLAY_LABEL_UPGRADE } : {}) });
  }
  if (invoked && action !== "list" && native?.outcome !== "not-executed" && native?.outcome !== "executed") {
    const channel = shellWord(target.channel.startsWith("-") ? `#${target.channel}` : target.channel);
    return new CommandFailure("unknown", "OPERATION_UNKNOWN", "The display label change could not be confirmed.", {
      target, native: detail, remedy: `cotal tags list ${channel}${targetWords({ space: target.space, server })}`, remedyIsCommand: true,
    });
  }
  return new CommandFailure("failed", "OPERATION_FAILED", "The display label request did not complete.", { target, native: detail });
}

async function run(args: ParsedArgs) {
  const { action, ...input } = parse(args);
  const presentation = presentationOf(args.values);
  const { space, server } = args.values as FlagValues<typeof flags>;
  const connection = await connectUserControlOrThrow({ space, server, readOnly: true }).catch((error: unknown) => {
    if (isConnectRefusal(error) && error.failure().code === "UNSUPPORTED")
      throw new CommandFailure("refused", "UNSUPPORTED", "Display labels require a supported user-auth space.");
    throw error;
  });
  const target = { space: connection.space, channel: input.channel };
  if (!connection.bearer || !connection.epCaller) throw new CommandFailure("refused", "AUTH_REQUIRED", DISPLAY_LABEL_UPGRADE, { target });
  if (!connection.sentinelCreds)
    throw new CommandFailure("refused", "AUTH_REQUIRED", "The space's sentinel credential is missing.", { target });
  const connectOpts = standaloneConnectOpts({ bearer: connection.bearer, sentinelCreds: connection.sentinelCreds, tls: connection.tls === true });
  const nc = await dialerFor(connection.server)({ servers: connection.server, ...connectOpts, reconnect: false })
    .catch((error: unknown) => {
      if (isAuthRejection(error))
        throw new CommandFailure("refused", "AUTH_REQUIRED", "The broker rejected the credential for display labels.", { target });
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "The broker for display labels could not be reached.", { target });
    });
  let invoked = false, reply: EpAttributedReply | undefined;
  try {
    const call = await resolveDisplayLabelCall(nc, connection.space,
      { bearer: connection.bearer, caller: connection.epCaller, connId: String(connectOpts.name) }, action);
    invoked = true;
    const response = await call(input);
    reply = response;
    if (!response.reply.ok) throw failure(undefined, target, action, invoked, server, response);
    const data = response.reply.data;
    if (!data || data.channel !== target.channel || (action === "list" ? !("labels" in data) : !("status" in data)))
      throw new Error("display label reply shape mismatch");
    if ("status" in data && data.status === "taken")
      throw new CommandFailure("refused", "CONFLICT", `#${target.channel} already has ${data.held.join(", ")}. Nothing was changed.`,
        { target, native: { outcome: "not-executed", detail: { held: data.held, labelVersion: data.labelVersion } } });
    writeResult(presentation, { command: "tags", target, result: { action, ...data }, noOp: "status" in data && data.status === "unchanged" }, view);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw failure(error, target, action, invoked, server, reply);
  } finally { await nc.close(); }
}

export const tagsCommand: Command = {
  kind: "command", name: "tags", group: "Messaging", summary: "list and edit channel display labels as a signed-in person",
  usage: "cotal tags list|add|remove|set|claim <channel> [tag] [options]", positionals: "list|add|remove|set|claim <channel> [tag]",
  flags, outputs: ["json", "plain"], subcommands, prepareMeshTarget: false,
  examples: [
    { command: "cotal tags list general", note: "list a channel's display labels" },
    { command: "cotal tags add general triage", note: "add a display label to a channel" },
    { command: "cotal tags set general status:ready", note: "replace the values of one label category" },
    { command: "cotal tags claim general owner:ana", note: "take a channel's work while nobody has it" },
  ],
  validate: (args) => { parse(args); }, run,
  complete: (argv) => ({ directive: "nofiles", items: !completingFlagValue(argv, flags) && positionalsForCompletion(argv, flags).length <= 1
    ? subcommands.map(({ name, summary }) => ({ value: name, description: summary })) : [] }),
};
