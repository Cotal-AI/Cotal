import { randomUUID } from "node:crypto";
import {
  BASELINE_LIFECYCLE_ENDPOINT, DescribeNoResponders, EpEnvelopeError, assertCommandToken, assertLifecycleToken, MANAGER_SKILL_COMMANDS,
  epCast, invokeCommand, invokeRepairingSplit, parsePrincipalKey, resolveService, unansweredRequest,
  type CompletionResult, type EpAttributedReply, type EpVerbTarget, type FlagSpec,
  type FlagValues, type ParsedArgs, type ResolvedService,
} from "@cotal-ai/core";
import { type NatsConnection } from "@nats-io/transport-node";
import {
  CommandFailure, brokerAddressForDisplay, codeSpan, commandFailureReport, exitCode, failureEnvelope, jsonFlag, plainFlag, presentationOf, renderReport, streamRecord, writeEnvelope, writeResult, writeStreamRecord,
  loadMeshes, targetFlags, type Report,
  recordOperationSpace, resolveMeshTarget,
} from "@cotal-ai/workspace";
import { presenceSeat, type ManagerPin } from "@cotal-ai/workspace/control";
import { followEndpointAction, type AcceptedEndpointGoal } from "../lib/endpoint-goal.js";
import { endpointResolution, resolveEndpointSelection, validateEndpointSelector } from "../lib/endpoint-selection.js";
import { endpointFailure, NativeReplyError, serviceInventory, shellWord, verifyPinnedEndpoint, withPairedCallerRemedy } from "../lib/endpoint-errors.js";
import { refuseUnmappedHandle } from "../lib/endpoint-capability-gates.js";
import { invokeEndpointScatter, writeEndpointScatter } from "../lib/endpoint-scatter.js";
import { onFlag } from "../lib/control.js";
import { targetWords } from "../lib/confirmation-required.js";
import { managerRosterHint, rosterOf } from "../lib/manager-choice.js";
import { openEndpointConnection as epConnection, pairedCallerCommand } from "../lib/endpoint-client.js";

const endpointTargetFlags = targetFlags.map((flag) => flag.name === "creds" ? { ...flag, description: "explicit credential file; native calls require its paired standalone context and registered static root" } : flag);
export const describeFlags = [...endpointTargetFlags, onFlag, jsonFlag, plainFlag] as const satisfies readonly FlagSpec[];
export const invokeFlags = [
  ...endpointTargetFlags, onFlag, jsonFlag, plainFlag,
  { name: "args", type: "string", value: "<json>", description: "command arguments as a JSON object" },
  { name: "handle", type: "string", value: "<private-file>", description: "present a capability handle; unavailable until the verified native auth-slot adapter is connected" },
  { name: "name", type: "string", value: "<agent>", description: "targeted manager commands: resolve this managed name to its current incarnation" },
  { name: "self", type: "boolean", description: "targeted commands: address the authenticated caller itself" },
  { name: "admin", type: "boolean", description: "explicitly use the existing admin instrument for cross-agent reach" },
  { name: "timeout", type: "string", value: "<ms>", description: "deadline in milliseconds for the contract read and the reply together (default 10000)" },
  { name: "wait", type: "boolean", description: "follow a declared action through native goal-result observation; --json emits goal NDJSON" },
  { name: "cast", type: "boolean", description: "submit an ephemeral command without a reply; report broker flush, not execution" },
  { name: "all", type: "boolean", description: "scatter an untargeted command once to the frozen live class; report every native result bucket" },
] as const satisfies readonly FlagSpec[];

export function describeComplete(argv: string[]): CompletionResult {
  if (argv.some((a) => a === "--space")) return { items: loadMeshes().map((m) => ({ value: m.space })), directive: "nofiles" };
  return { items: [{ value: BASELINE_LIFECYCLE_ENDPOINT }], directive: "nofiles" };
}

function validateEndpointPin(args: ParsedArgs, operation: "describe" | "invoke"): void {
  const { on, server } = args.values;
  if (on === undefined) return;
  try { assertLifecycleToken(String(on), "instanceId"); } catch {
    const manager = args.positionals[0] === BASELINE_LIFECYCLE_ENDPOINT || args.positionals[0] === `ep:${BASELINE_LIFECYCLE_ENDPOINT}`;
    const lookup = manager && args.values.creds === undefined ? ` For the native Manager, use ${managerRosterHint(args.values)}.` : "";
    const simple = Object.keys(args.values).every((key) => ["on", "space", "server", "json", "plain"].includes(key))
      && (server === undefined || typeof server === "string" && brokerAddressForDisplay(server) === server);
    const retry = simple ? `Retry with ${codeSpan(`cotal endpoint ${operation} ${args.positionals.map(shellWord).join(" ")}${targetWords(args.values)} --on <instance>${args.values.json ? " --json" : args.values.plain ? " --plain" : ""}`)}.`
      : "Replace only the --on value in the original command.";
    throw new CommandFailure("refused", "USAGE_INVALID", `--on needs the full instance ID of the selected endpoint.${lookup} ${retry}`, { selfContained: true });
  }
}

export function validateEndpointArguments(args: ParsedArgs, operation: "describe" | "invoke"): void {
  presentationOf(args.values);
  if (args.positionals.length !== (operation === "describe" ? 1 : 2)) throw new CommandFailure("refused", "USAGE_INVALID", operation === "describe" ? "describe needs one native endpoint class" : "invoke needs one native endpoint class and one command");
  try {
    validateEndpointSelector(args.positionals[0]!);
    if (operation === "invoke") assertCommandToken(args.positionals[1]!);
  } catch { throw new CommandFailure("refused", "USAGE_INVALID", "use a valid native endpoint class and command token"); }
  if (args.values.creds !== undefined && (typeof args.values.creds !== "string" || !args.values.creds || args.values.creds.length > 4096 || /[\u0000-\u001f\u007f]/u.test(args.values.creds))) throw new CommandFailure("refused", "USAGE_INVALID", "--creds needs one bounded protected file reference without terminal controls");
  validateEndpointPin(args, operation);
  if (operation === "describe") return;
  const values = args.values as FlagValues<typeof invokeFlags>;
  if (values.all && (values.cast || values.wait || values.on !== undefined || values.self || values.name !== undefined)) throw new CommandFailure("refused", "USAGE_INVALID", "--all is an untargeted class scatter and cannot combine with --on, --self, --name, --cast or --wait");
  if (values.cast && values.wait) throw new CommandFailure("refused", "USAGE_INVALID", "--cast expects no reply and cannot follow a goal with --wait");
  if (values.self && values.name !== undefined) throw new CommandFailure("refused", "USAGE_INVALID", "choose --self or --name, not both");
  if (values.name !== undefined && (!values.name.trim() || /[\u0000-\u001f\u007f]/u.test(values.name))) throw new CommandFailure("refused", "USAGE_INVALID", "--name needs one concrete managed name without terminal controls");
  if (values.timeout !== undefined && (!/^[1-9][0-9]*$/.test(values.timeout) || !Number.isSafeInteger(Number(values.timeout)) || Number(values.timeout) > 2_147_483_647)) throw new CommandFailure("refused", "USAGE_INVALID", "--timeout must be a positive integer no greater than 2147483647 milliseconds");
  parsedInput(values.args);
}

function parsedInput(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch { throw new CommandFailure("refused", "USAGE_INVALID", "--args must contain one JSON object; the input body is not echoed"); }
}



export async function describeCmd(args: ParsedArgs, commandName = "describe"): Promise<void> {
  validateEndpointArguments(args, "describe");
  const presentation = presentationOf(args.values);
  const requestedInstance = (args.values as FlagValues<typeof describeFlags>).on;
  const selection = resolveEndpointSelection(args.positionals[0]!, args.values as { space?: string; server?: string; creds?: string }, requestedInstance);
  const { endpoint, instanceId: on } = selection;
  recordOperationSpace(selection.space);
  let connection: Awaited<ReturnType<typeof epConnection>> | undefined;
  const target = { space: selection.space, endpoint, requestedInstanceId: on ?? null, ...(selection.reference ? { reference: selection.reference } : {}) };
  let result;
  try {
    selection.check();
    connection = await epConnection({ ...args.values, space: selection.space, ...(selection.credentialRef ? { creds: selection.credentialRef.path } : {}) }, "control-caller-privileged", endpoint, on);
    const { nc, space, auth, callerCredential } = connection;
    if (on !== undefined && auth.managerInstanceId !== undefined && on !== auth.managerInstanceId) throw new CommandFailure("refused", "CONFLICT", "the explicit pin differs from this credential's instance authority", { target });
    const instanceId = on ?? auth.managerInstanceId;
    const service = await resolveService(nc, space, endpoint, auth.epCaller!, { deadlineMs: 10_000, ...(instanceId === undefined ? {} : { instanceId }) }).catch((error: unknown) => {
      if (instanceId === undefined || !unansweredRequest(error) || !(error instanceof EpEnvelopeError)) throw error;
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `pinned instance ${instanceId} of ${endpoint} did not answer its contract read`, {
        native: { code: error.code, outcome: error.outcome }, cause: error,
        remedy: verifyPinnedEndpoint(space, typeof args.values.server === "string" ? args.values.server : undefined, presentation),
      });
    });
    result = { kind: "endpoint-contract", contractSource: "fresh-native-resolution", endpoint: service.endpoint, owner: service.owner, responder: service.responder,
      resolution: endpointResolution(selection, service.responder),
      ...(callerCredential ? { callerCredential: callerCredential } : {}),
      commands: [...service.commands.values()].sort((a, b) => a.command.localeCompare(b.command)).map((command) => ({ command: command.command, capability: command.capability, class: command.class, action: command.action === true, targeted: command.targeted, modes: command.modes,
        ...(callerCredential ? { callerFileScope: !callerCredential.commands.includes(command.command) ? "not-in-file-scope" : command.class !== "ephemeral" || command.targeted || command.action === true ? "unsupported-current-command-shape" : "native-synchronous-scope" } : {}),
        inputDigest: command.contract.input.closureDigest, outputDigest: command.contract.output.closureDigest,
        input: command.contract.input.validate.schema, output: command.contract.output.validate.schema,
      })),
    };
  } catch (error) { throw endpointFailure(error, target, false, presentation); }
  finally { try { if (connection) await connection.nc.close(); } finally { selection.release(); } }
  writeResult(presentation, { command: commandName, target, result }, (data): Report => ({ sections: [
    { title: "Verified endpoint contract", blocks: [{ kind: "fields", rows: [["Endpoint", data.endpoint], ["Owner", data.owner], ["Answering instance", data.responder.instanceId], ["Epoch", String(data.responder.epoch)]] }, data.commands.length ? { kind: "table", columns: [{ key: "command", label: "Command" }, { key: "capability", label: "Capability" }, { key: "class", label: "Class" }, { key: "target", label: "Target modes" }, ...(data.callerCredential ? [{ key: "scope", label: "File scope" }] : [])], rows: data.commands.map((command) => ({ command: { text: command.command, tone: "command" }, capability: command.capability, class: `${command.class}${command.action ? " · action" : ""}`, target: command.targeted ? command.modes.join(", ") : "untargeted", ...(command.callerFileScope ? { scope: command.callerFileScope === "native-synchronous-scope" ? "in file scope" : command.callerFileScope === "not-in-file-scope" ? "not in file" : "shape changed; unsupported" } : {}) })) } : { kind: "lines", lines: ["No commands in this caller's described surface."] }, { kind: "lines", lines: [{ text: "Contracts were fetched and digest-verified by the native resolver. Discovery grants no additional command authority and does not prove task completion.", tone: "hint" }] }] },
    ...(data.callerCredential ? [{ title: "Explicit caller", blocks: [{ kind: "fields" as const, rows: [["Private file", data.callerCredential.path], ["Caller", data.callerCredential.identity], ["Lifecycle", data.callerCredential.lifecycleUid], ["Broker admission", "connection established"], ["Local request", data.callerCredential.localRequestId], ["Scope", "native static out-of-band; class-one synchronous commands"]] as const }, { kind: "lines" as const, lines: ["The paired local intent supplies selection coordinates, not authority. Signed native permission rows and principal tags matched the native builder before connection. No generation, live lifecycle currency, operator identity or instance authority was inferred. Described methods can exceed this file's invocation scope."] }] }] : []),
    { title: "Next", blocks: [{ kind: "commands", items: [{ command: data.callerCredential ? "cotal ep describe <target> --creds <same-private-file> --json" : "cotal ep describe <target> --json", description: "Read the returned contracts and their closure digests" }, { command: data.callerCredential ? "cotal ep invoke <target> <command> --creds <same-private-file> --args '<json>'" : "cotal ep invoke <target> <command> --args '<json>'", description: "Retain the same caller and native capability rules" }] }] },
  ] }));
}

export async function invokeCmd(args: ParsedArgs, commandName = "invoke"): Promise<void> {
  validateEndpointArguments(args, "invoke");
  refuseUnmappedHandle(args);
  const values = args.values as FlagValues<typeof invokeFlags>;
  const presentation = presentationOf(values);
  const [selector, command] = args.positionals as [string, string];
  const input = parsedInput(values.args);
  const requestedInstance = values.on;
  const selection = resolveEndpointSelection(selector, values, requestedInstance);
  const { endpoint } = selection;
  let on = selection.instanceId;
  recordOperationSpace(selection.space);
  let connection: Awaited<ReturnType<typeof epConnection>> | undefined;
  const requestId = randomUUID();
  const target = { space: selection.space, endpoint, command, requestedInstanceId: on ?? null, requestId, ...(selection.reference ? { reference: selection.reference } : {}) };
  let mayHaveInvoked = false;
  let accepted: AcceptedEndpointGoal | undefined;
  let streamStarted = false;
  let pairedCaller = false;
  let selectedSeat: ManagerPin["expectedSeat"];
  let interrupted: "SIGINT" | "SIGTERM" | undefined;
  const follow = new AbortController();
  const onInterrupt = () => { interrupted = "SIGINT"; follow.abort(); };
  const onTerminate = () => { interrupted = "SIGTERM"; follow.abort(); };
  let result;
  try {
    selection.check();
    const seatName = command === "inspect" && typeof input?.name === "string" ? input.name
      : command === "attach" ? values.name : undefined;
    if (endpoint === BASELINE_LIFECYCLE_ENDPOINT && seatName !== undefined && (values.creds !== undefined || selection.credentialRef !== undefined))
      throw new CommandFailure("refused", "PERMISSION_DENIED", "a named seat read requires its holding manager's instance rail; this paired caller mode carries only class-one calls, so no request was sent", { target });
    if (endpoint === BASELINE_LIFECYCLE_ENDPOINT && seatName !== undefined && values.creds === undefined &&
        resolveMeshTarget(process.cwd(), { space: selection.space, readOnly: true }).mode !== "user") {
      const roster = await rosterOf({ space: selection.space, ...(values.server === undefined ? {} : { server: String(values.server) }) });
      const seat = presenceSeat(roster, seatName, { instanceId: on });
      on ??= seat.instanceId;
      selectedSeat = seat.expectedSeat;
      if (command === "inspect") input!.name = selectedSeat.name;
      else values.name = selectedSeat.name;
      target.requestedInstanceId = on;
    }
    connection = await epConnection({ ...args.values, space: selection.space, ...(selection.credentialRef ? { creds: selection.credentialRef.path } : {}) }, values.admin ? "control-caller-admin" : "control-caller-privileged", endpoint, on);
    const { nc, space, auth, callerCredential } = connection;
    if (on !== undefined && auth.managerInstanceId !== undefined && on !== auth.managerInstanceId) throw new CommandFailure("refused", "CONFLICT", "the explicit pin differs from this credential's instance authority", { target });
    const instanceId = on ?? auth.managerInstanceId;
    if (values.all && instanceId !== undefined) throw new CommandFailure("refused", "CONFLICT", "--all cannot widen a saved or credential-bound instance pin into class authority", { target });
    // `--timeout` is one deadline for the call: the contract read, a `--name` lookup and the reply spend from it.
    const budgetMs = values.timeout === undefined ? 10_000 : Number(values.timeout);
    const deadlineAt = performance.now() + budgetMs;
    const longer = budgetMs < 10_000 ? 10_000 : Math.min(budgetMs * 2, 2_147_483_647);
    const longerTimeout = `rerun the original command with ${codeSpan(`--timeout ${longer}`)}, keeping all other arguments and flags unchanged`;
    const remainingMs = (): number => {
      const left = Math.floor(deadlineAt - performance.now());
      if (left <= 0) throw new CommandFailure("failed", "OPERATION_FAILED", `the ${budgetMs}ms --timeout ran out before the command was published`, { target, remedy: longerTimeout });
      return left;
    };
    const service = await resolveInvocationService(connection, {
      target, instanceId, selectedSeat, on, values, budgetMs, longerTimeout, presentation,
    });
    const declaration = service.commands.get(command);
    if (!declaration) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "this command is not in the endpoint's authorized described surface", { target });
    if (callerCredential && (!callerCredential.commands.includes(command) || !pairedCallerCommand(declaration))) throw new CommandFailure("refused", "UNSUPPORTED", "this command is outside the file's native synchronous untargeted scope; no command was published and no operator, generation or broader authority was substituted", { target });
    if (values.cast && declaration.class !== "ephemeral") throw new CommandFailure("refused", "USAGE_INVALID", "journaled commands cannot be cast; no command was published", { target });
    if (values.wait && declaration.action !== true) throw new CommandFailure("refused", "USAGE_INVALID", "--wait belongs to a command declared as a native action; no command was submitted", { target });
    const nativeTarget = await resolveTarget(nc, space, service, values, remainingMs, selection.reference !== undefined);
    if (selectedSeat && nativeTarget && nativeTarget.mode !== "self" &&
        (`${nativeTarget.owner}.${nativeTarget.actor}` !== selectedSeat.id || nativeTarget.lifecycleUid !== selectedSeat.lifecycleUid))
      throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the seat changed lifecycle after owner resolution, so nothing was sent", { target });
    if (declaration.targeted !== (nativeTarget !== undefined) || nativeTarget && !declaration.modes.includes(nativeTarget.mode)) throw new CommandFailure("refused", "USAGE_INVALID", "the selected targeting mode does not match the endpoint's declared command", { target });
    const canonicalInput = input === undefined && !declaration.contract.input.validate(null) && declaration.contract.input.validate({}) ? {} : input ?? null;
    // The fetched contract refused the body before publication, so the command did not run. An
    // absent native outcome would read as unknown, which is the wrong answer for a check that
    // happens before anything is sent.
    if (!declaration.contract.input.validate(canonicalInput)) throw new CommandFailure("refused", "SCHEMA_INVALID", "arguments do not match the fetched native input contract; no command was published", { target, native: { code: "bad-request", outcome: "not-executed" }, remedy: "read describe --json for the declared schema; the argument body is not echoed" });
    // A static-root operator instrument can request only the manager. A paired caller file makes
    // this call to another endpoint when the selected command fits that file's mode.
    pairedCaller = connection.mode === "auth" && !callerCredential && !selection.reference && on === undefined && nativeTarget === undefined
      && !values.admin && !values.all && !values.cast && !values.wait && [...service.commands.values()].every(pairedCallerCommand);
    selection.check();
    const beforeSubmit = () => {
      selection.check();
      if (values.wait && values.json && !streamStarted) {
        streamStarted = true;
        writeStreamRecord(streamRecord("goal", "snapshot", target, { phase: "submitting", requestId, resolution: endpointResolution(selection, service.responder), progressDisplay: "acceptance and native terminal only" }));
      }
      mayHaveInvoked = true;
    };
    if (values.wait) { process.on("SIGINT", onInterrupt); process.on("SIGTERM", onTerminate); }
    const invoke = selection.reference || callerCredential ? invokeCommand : invokeRepairingSplit;
    const deadlineMs = remainingMs();
    if (values.all) {
      if (declaration.class !== "ephemeral") throw new CommandFailure("refused", "UNSUPPORTED", "the installed native scatter helper supports ephemeral commands only; no journaled command was published", { target });
      beforeSubmit();
      result = await invokeEndpointScatter(nc, space, service, command, input, requestId, deadlineMs, auth.creds);
    } else if (values.cast) {
      beforeSubmit();
      try {
        await epCast(nc, space, service.pinnedInstanceId === undefined ? { mode: "one" } : { mode: "inst", instanceId: service.pinnedInstanceId }, {
          endpoint, command, contract: declaration.contract, caller: service.caller, id: requestId,
          bind: { instanceId: service.responder.instanceId, epoch: service.responder.epoch },
          ...(nativeTarget ? { target: nativeTarget } : {}),
          ...(canonicalInput === null ? {} : { args: canonicalInput }),
        }, { deadlineMs });
      } catch (error) {
        if (error instanceof EpEnvelopeError && ["permission-denied", "bad-request"].includes(error.code)) throw new CommandFailure("refused", error.code === "permission-denied" ? "PERMISSION_DENIED" : "SCHEMA_INVALID", "the native cast was refused before execution; no cast retry was made", { target, native: { code: error.code, outcome: "not-executed" } });
        throw error;
      }
      result = { kind: "endpoint-cast" as const, endpoint, command, requestId, resolution: endpointResolution(selection, service.responder), ...(callerCredential ? { callerCredential: callerCredential } : {}), binding: service.responder, route: service.pinnedInstanceId === undefined ? "class" : "instance", brokerFlushed: true, replyExpected: false, execution: "not-confirmed" };
    } else {
      let response: EpAttributedReply;
      if (values.wait) response = await followEndpointAction(nc, space, service, command, input, { requestId, deadlineMs, ...(nativeTarget ? { target: nativeTarget } : {}), retainBinding: selection.reference !== undefined, signal: follow.signal, beforeSubmit, accepted: (value) => {
        accepted = value;
        if (streamStarted) {
          writeStreamRecord(streamRecord("goal", "event", target, { phase: "accepted", accepted: value }));
          writeStreamRecord(streamRecord("goal", "gap", target, { reason: "intermediate-progress-not-exported", omittedCount: null, message: "The native helper follows progress and canonical goal reads; this CLI stream exports acceptance and terminal outcome only." }));
        }
      } });
      else { beforeSubmit(); response = await invoke(nc, space, service, command, input, { ...(nativeTarget ? { target: nativeTarget } : {}), deadlineMs, id: requestId }); }
      if (!response.reply.ok) throw new NativeReplyError(response, "invocation");
      if (selectedSeat && command === "inspect") {
        const row = response.reply.data as { id?: string; lifecycleUid?: string };
        if ((row.id !== selectedSeat.id && `${service.caller.owner}.${row.id}` !== selectedSeat.id) || row.lifecycleUid !== selectedSeat.lifecycleUid)
          throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the seat changed lifecycle after owner resolution; no current row was accepted", { target });
      }
      result = { kind: "endpoint-reply" as const, command, requestId: response.reply.id, responder: response.responder,
        resolution: endpointResolution(selection, response.responder),
        ...(callerCredential ? { callerCredential: callerCredential } : {}),
        dataPresent: response.reply.data !== undefined, data: response.reply.data ?? null, waited: values.wait === true, accepted: accepted ?? null,
      };
    }
  } catch (error) {
    const refused = endpointFailure(error, { ...target, accepted: accepted ?? null }, mayHaveInvoked, presentation);
    const failure = pairedCaller && mayHaveInvoked ? withPairedCallerRemedy(refused, endpoint, { space: selection.space, ...(values.server === undefined ? {} : { server: values.server }) }) : refused;
    if (streamStarted) {
      writeStreamRecord(streamRecord("goal", "error", target, { outcome: failure.outcome, error: failure.detail(), accepted: accepted ?? null }));
      writeStreamRecord(streamRecord("goal", "end", target, { reason: interrupted ?? "observation-ended", outcome: failure.outcome, accepted: accepted ?? null, actionUnaffectedByViewClose: true }));
      process.exitCode = interrupted === "SIGINT" ? 130 : interrupted === "SIGTERM" ? 143 : exitCode(failure.outcome, failure.code);
      return;
    }
    if (interrupted) {
      if (values.json) writeEnvelope(failureEnvelope(commandName, failure));
      process.stderr.write(`${renderReport(commandFailureReport(failure), values.plain ? "plain" : "rich", process.stderr)}
`);
      process.exitCode = interrupted === "SIGINT" ? 130 : 143;
      return;
    }
    throw failure;
  }
  finally { process.off("SIGINT", onInterrupt); process.off("SIGTERM", onTerminate); try { if (connection) await connection.nc.close(); } finally { selection.release(); } }
  if (result.kind === "endpoint-scatter") { writeEndpointScatter(presentation, commandName, target, result); return; }
  if (result.kind === "endpoint-cast") {
    writeResult(presentation, { command: commandName, target, result }, (data): Report => ({ sections: [
      { title: "Cast flushed to broker", blocks: [{ kind: "fields", rows: [["Endpoint", data.endpoint], ["Command", data.command], ["Request", data.requestId], ["Route", data.route], ["Describe binding", data.binding.instanceId], ["Binding epoch", String(data.binding.epoch)], ["Execution", { text: "not confirmed", tone: "waiting" }], ...(data.callerCredential ? ([["Caller file", data.callerCredential.path], ["Caller lifecycle", data.callerCredential.lifecycleUid]] as const) : [])] }, { kind: "lines", lines: [{ text: "The native publisher observed the broker flush without a publish denial. No endpoint reply was requested. This proves neither handler execution nor task completion, and a class cast is not repaired or retried after a binding mismatch.", tone: "hint" }] }] },
    ] }));
    return;
  }
  if (streamStarted) {
    const dataBytes = Buffer.byteLength(JSON.stringify(result.data), "utf8");
    const streamed = dataBytes > 16_384 ? { ...result, data: null, dataOmitted: true, dataBytes } : result;
    if (dataBytes > 16_384) writeStreamRecord(streamRecord("goal", "gap", target, { reason: "result-byte-limit", omittedBytes: dataBytes, accepted: accepted ?? null, message: "The native terminal value exceeds this stream's 16384-byte result limit. Read the original goal result; do not resubmit the action." }));
    writeStreamRecord(streamRecord("goal", "event", target, { phase: "succeeded", result: streamed }));
    writeStreamRecord(streamRecord("goal", "end", target, { reason: "native-goal-succeeded", outcome: "ok", accepted: accepted ?? null }));
    return;
  }
  const output = result.dataPresent ? JSON.stringify(result.data, null, 2).split("\n") : ["No return value."];
  const shown = output.slice(0, 60);
  writeResult(presentation, { command: commandName, target, result }, (data): Report => ({ sections: [
    { title: data.waited ? "Native goal succeeded" : "Endpoint answered", blocks: [{ kind: "fields", rows: [["Endpoint", data.responder.endpoint], ["Command", data.command], ["Request", data.requestId], ["Answering instance", data.responder.instanceId], ["Epoch", String(data.responder.epoch)], ...(data.callerCredential ? ([["Caller file", data.callerCredential.path], ["Caller lifecycle", data.callerCredential.lifecycleUid]] as const) : [])] }, { kind: "lines", lines: [{ text: data.waited ? "The native helper observed the accepted goal succeed. Result content is endpoint-provided, not a secret-redacted log." : "The native command returned success. An action acceptance is not proof that its external work completed. Result content is endpoint-provided, not a secret-redacted log.", tone: "hint" }] }] },
    { title: "Native result", blocks: [{ kind: "lines", lines: shown }, ...(output.length > shown.length ? [{ kind: "lines" as const, lines: [`${output.length - shown.length} result lines are not shown in this report. Choose --json before invoking to retain the full value; do not resubmit a mutation just to view it.`] }] : [])] },
  ] }));
}

async function resolveInvocationService(connection: Awaited<ReturnType<typeof epConnection>>, request: {
  target: { endpoint: string; command: string; space: string } & Record<string, unknown>;
  instanceId?: string;
  selectedSeat?: ManagerPin["expectedSeat"];
  on?: string;
  values: FlagValues<typeof invokeFlags>;
  budgetMs: number;
  longerTimeout: string;
  presentation: ReturnType<typeof presentationOf>;
}): Promise<ResolvedService> {
  const { nc, space, auth } = connection;
  const { target, instanceId, selectedSeat, on, values, budgetMs, longerTimeout, presentation } = request;
  const { endpoint, command } = target;
  // `--name` on the manager resolves its target through `inspect` on this same handle.
  const commands = values.name !== undefined && endpoint === BASELINE_LIFECYCLE_ENDPOINT ? [...new Set([command, "inspect"])] : [command];
  try {
    return await resolveService(nc, space, endpoint, auth.epCaller!, {
      deadlineMs: budgetMs, commands, reportNoResponders: !values.all && !values.cast && "at-deadline",
      ...(instanceId === undefined ? {} : { instanceId }),
    });
  } catch (error) {
    if (endpoint === BASELINE_LIFECYCLE_ENDPOINT && (MANAGER_SKILL_COMMANDS as readonly string[]).includes(command) && error instanceof EpEnvelopeError && error.code === "unimplemented")
      throw new CommandFailure("refused", "UNSUPPORTED", "Use `cotal library` or `cotal agent selection` on that computer.", { target, native: { code: "unimplemented", outcome: "not-executed" } });
    if (error instanceof DescribeNoResponders) {
      if (instanceId === undefined) throw error;
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `no describe responder for ${endpoint} on instance ${instanceId}; no invocation was sent`, {
        target, native: { code: error.code, outcome: error.outcome }, cause: error,
        remedy: verifyPinnedEndpoint(space, values.server, presentation),
      });
    }
    if (selectedSeat && unansweredRequest(error))
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `manager instance ${on} did not answer the named seat's contract read`, { target, cause: error });
    if (instanceId !== undefined && unansweredRequest(error) && error instanceof EpEnvelopeError) {
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `pinned instance ${instanceId} of ${endpoint} did not answer its contract read within the ${budgetMs}ms ${values.timeout === undefined ? "deadline" : "--timeout"}; no invocation was sent`, {
        native: { code: error.code, outcome: error.outcome }, cause: error,
        remedy: `${verifyPinnedEndpoint(space, values.server, presentation)}, or ${longerTimeout} if you expect that instance to answer`,
      });
    }
    if (!(error instanceof EpEnvelopeError) || error.code !== "deadline-exceeded" || unansweredRequest(error) && values.timeout === undefined) throw error;
    if (unansweredRequest(error)) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `no instance of ${endpoint} answered its contract read within the ${budgetMs}ms --timeout, so nothing is serving it, none could be reached, or the deadline was too short`, {
      native: { code: error.code, outcome: error.outcome }, cause: error,
      remedy: `start the service that serves ${endpoint}, then run the command again, or ${longerTimeout}. ${serviceInventory(target.space, presentation)} lists this space's services`,
    });
    throw new CommandFailure("failed", "OPERATION_FAILED", `the ${budgetMs}ms ${values.timeout === undefined ? "deadline" : "--timeout"} ran out during the endpoint contract read; no command was published`, {
      native: { code: error.code, outcome: error.outcome }, cause: error, remedy: longerTimeout,
    });
  }
}

/** Name resolution is a native manager read; the wire target is the current principal triple. */
async function resolveTarget(nc: NatsConnection, space: string, service: ResolvedService, values: FlagValues<typeof invokeFlags>, remainingMs: () => number, pinResolvedInstance = false): Promise<EpVerbTarget | undefined> {
  if (values.self) return { mode: "self" };
  if (values.name === undefined) return undefined;
  if (service.endpoint !== BASELINE_LIFECYCLE_ENDPOINT) throw new CommandFailure("refused", "UNSUPPORTED", "--name uses the manager's native alias resolver; this endpoint does not declare one");
  const invoke = pinResolvedInstance ? invokeCommand : invokeRepairingSplit;
  const inspected = await invoke(nc, space, service, "inspect", { name: values.name }, { deadlineMs: remainingMs() });
  if (!inspected.reply.ok) throw new NativeReplyError(inspected, "target-inspection");
  const row = inspected.reply.data as { id?: unknown; lifecycleUid?: unknown } | undefined;
  if (!row || typeof row.id !== "string" || !row.id || typeof row.lifecycleUid !== "string" || !row.lifecycleUid) throw new CommandFailure("refused", "SCHEMA_INVALID", "the inspected target has no usable native incarnation");
  const principal = parsePrincipalKey(row.id);
  if (!principal && row.id.includes(".")) throw new CommandFailure("refused", "SCHEMA_INVALID", "the inspected target principal is malformed; no caller was substituted");
  return { mode: values.admin ? "any" : "owner", owner: principal?.owner ?? service.caller.owner, actor: principal?.actor ?? row.id, lifecycleUid: row.lifecycleUid };
}
