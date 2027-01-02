import { DEV_OWNER, assertLifecycleToken, peerLabel, type AgentStopped, type CompletionResult, type FlagSpec, type FlagValues, type ParsedArgs, type Presence } from "@cotal-ai/core";
import {
  authDir,
  brokerAddressForDisplay,
  brokerUrlKey,
  cachedPreferences,
  canonicalRoot,
  checkServer,
  codeSpan,
  CommandFailure,
  connectSpace,
  findCotalRoot,
  findMesh,
  instanceIdShaped,
  isCommandFailure,
  isConnectRefusal,
  isGenuineSpace,
  isMeshRegistryError,
  isWorkspaceTargetError,
  jsonFlag,
  legacyStackOtherHome,
  meshesForRoot,
  oneLine,
  renderReport,
  plainFlag,
  preparedNeverStarted,
  preparedSpaceAt,
  presentationOf,
  processStopped,
  projectRootProblem,
  readMeshRegistry,
  readPreparedSpaces,
  resolveSeatControlTarget,
  targetFlags,
  windowsShellWord,
  writeResult,
  type Block,
  type ConnectFlags,
  type Cell,
  type OutputWarning,
  type Report,
  type Section,
  type Styled,
  type Tone,
  recordOperationSpace,
  resolveControlTarget,
  resolveMeshTarget,
  resolvePreference,
  retainedLegacyBroker,
  soleSpaceOf,
  spaceRootTarget,
  stoppedStack,
  workspaceErrorParts,
  connectOrThrow,
} from "@cotal-ai/workspace";
import * as prompts from "../lib/prompts.js";
import { canPrompt } from "./meshes-wizard.js";
import { presenceFacts } from "../ui.js";
import { cliControl, onInstance, onFlag, onRerun, refuseControlCreds } from "../lib/control.js";
import { AgentManagerUnsettled, managerPin, managerRosterHint, noLiveManager } from "../lib/manager-choice.js";
import { openTransient } from "../lib/transient.js";
import { attachSeat as attachSeatWith, detachKey, openDirectTerminal, type AttachCaller, type AttachTarget, type AttachVerdict } from "@cotal-ai/workspace/attach";
import { completingFlagValue } from "../lib/completion.js";
import { crossFolderRemedy, displayCmd } from "../lib/self-exec.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { targetWords } from "../lib/confirmation-required.js";
import { legacyBrokerPidfileBlock, readStackJournal, runningStackManagerPid, stackManagerAbsent, stackManagerStarting, unusableStackJournal } from "../lib/stack-journal.js";
import { connectorHarnesses, defaultLaunchBlock } from "../lib/status.js";
import { defaultPersonaPin, directPersonaPath } from "../lib/spawn-defaults.js";
import { channelSeedRestartBlock } from "../lib/channel-seed.js";
import { preparedRootWriteProblem } from "../lib/paths.js";
import { legacyRestartAddressProblem } from "../lib/broker-service.js";
import { retainedOpenSpace } from "../lib/legacy-start.js";
import { rootStoreProblem } from "../lib/store-dir.js";
import { localDiagnostic, recordTelemetryError } from "../telemetry.js";
import { preparedCatalogDiagnostics } from "./sync.js";
import { askManager, scatterManager, handoverEnd, managerFailure, readFailure, refuseUnregisteredManager, startStackManagerRemedy, unansweredDescribeRefusal, type ScatterInstanceLiveness, type ScatterInstanceReply, type ScatterReply, type ManagerPin, managersByInstance, type ManagerCandidate, askYourManagers, locateSeat, managerReadFailure, refusedManagers, seatMissRefusal } from "@cotal-ai/workspace/control";

/**
 * The manager's operator clients — thin control-plane request/reply commands (`stop`/`ps`/
 * `attach`) that drive a RUNNING manager. Moved from `@cotal-ai/manager` in stage 2a of the CLI
 * rework: they are operator client commands, not daemon code; the manager keeps `supervise`.
 * Detached LAUNCH is `cotal spawn --detach` (spawn.ts) — one launch grammar for both modes.
 */

export const nameFlag = (what: string) =>
  ({ name: "name", type: "string", value: "<n>", description: what }) as const;

// #651: the same rows, two richer presentations. `--wide` stays human (one dim facts line per
// seat); `--json` is the machine form (one JSON object per line, exactly the row the manager
// sent). Mutually exclusive because they are two answers to "how should I read this".
const wideFlag = { name: "wide", type: "boolean", description: "also print the per-seat facts the manager already records: cwd, pid, spawner, lifecycle uid, host/instance" } as const;
const slotsFlag = { name: "slots", type: "boolean", description: "list the durable static slots instead of live seats; not with --wide" } as const;
export const stopFlags = [...targetFlags, nameFlag("agent name; you can name it positionally"),
  { name: "self", type: "boolean", description: "stop only the verified managed seat running this command" },
  { name: "force", type: "boolean", description: "request native hard despawn (graceful:false); does not bypass authority" },
  onFlag, jsonFlag, plainFlag] as const satisfies readonly FlagSpec[];
export const psFlags = [...targetFlags, onFlag, wideFlag, jsonFlag, plainFlag, slotsFlag] as const satisfies readonly FlagSpec[];
/** `--no-reconnect`: one session, exit when it ends, whatever ended it. The default reconnects,
 *  which is right for a person at a terminal and wrong for a script that wants a single run with a
 *  single exit code. */
const noReconnectFlag = { name: "no-reconnect", type: "boolean", description: "exit when the session ends instead of re-establishing it" } as const;
export const attachFlags = [...targetFlags, nameFlag("agent name; you can name it positionally"), onFlag, noReconnectFlag] as const satisfies readonly FlagSpec[];
/** `cotal input`: type into a seat without holding a terminal open. `--text` is a VALUE flag, so
 *  its argument is taken verbatim and may begin with `/` or `-` (`--text "/compact"`) - which is
 *  the point: a harness command is exactly the payload that would be eaten by a positional
 *  grammar. `--no-enter` is a declared boolean literally named `no-enter` rather than a negation
 *  of an `enter` flag: node's `parseArgs` does not negate under `strict`, and the CLI already
 *  spells this shape (`--no-open`, `--no-replay`). */
export const inputFlags = [
  ...targetFlags,
  nameFlag("managed agent to type into (required)"),
  { name: "text", type: "string", value: "<text>", description: "the text to type, verbatim (required); quote it when it starts with / or -" },
  { name: "no-enter", type: "boolean", description: "type the text without pressing Enter after it" },
  onFlag, jsonFlag, plainFlag,
] as const satisfies readonly FlagSpec[];

export function managedAgentComplete(argv: string[], flags: readonly FlagSpec[] = attachFlags): CompletionResult {
  const flag = completingFlagValue(argv, flags);
  if (flag?.name === "name") return { items: [], directive: "nofiles" };
  if (argv.length <= 1)
    return { items: flags.map((f) => ({ value: `--${f.name}`, description: f.description })), directive: "nofiles" };
  return { items: [], directive: "nofiles" };
}

type ManagedTargetCommand = "stop" | "attach" | "sleep" | "wake";

function checkAgentNameCount(args: ParsedArgs, operation: ManagedTargetCommand): void {
  if (args.positionals.length > 1 || (args.positionals.length && typeof args.values.name === "string"))
    throw new CommandFailure("refused", "USAGE_INVALID", `choose one agent to ${operation}`, { remedy: "in the original command, keep one positional name or one --name <name>, leaving the other options unchanged", selfContained: true });
}

/** The named target grammar, checked before any command preparation. */
export function managedTarget(args: ParsedArgs, operation: ManagedTargetCommand, allowPicker = false, retryWords?: string[]): string | undefined {
  checkAgentNameCount(args, operation);
  const v = args.values;
  const named = typeof v.name === "string" ? v.name : undefined;
  const name = args.positionals[0] ?? named;
  const { server, on } = v;
  if (typeof server === "string" && (typeof on === "string" || !name?.trim())) {
    const checked = checkServer(server, "--server");
    if (!checked.ok) throw new CommandFailure("refused", "USAGE_INVALID", `${checked.message.replace(/^✗ /, "")}; the command did not run`, { remedy: checked.remedy, selfContained: true });
  }
  const options = retryWords ?? (operation === "stop" ? stopRetryWords(v) : v["no-reconnect"] ? ["--no-reconnect"] : []);
  const verb = `cotal ${operation}`;
  if (typeof on === "string") onInstance(on, name === undefined ? onRerun(`${verb} <name>`, v, options) : onRemedyVerb(verb, { ...v, name }, options), managerRosterHint(v));
  const pin = typeof on === "string" ? ["--on", on] : [];
  const needsName = operation !== "attach" ? !name?.trim() : name === undefined && allowPicker && !canPrompt();
  if (needsName && typeof on === "string" && !instanceIdShaped(on)) {
    let mode: string | undefined;
    try { mode = resolveMeshTarget(process.cwd(), { space: typeof v.space === "string" ? v.space : undefined, server: typeof server === "string" ? server : undefined, readOnly: true }).mode; }
    catch { /* an unresolved target does not establish support for manager names or hosts */ }
    if (mode !== "user") {
      const roster = codeSpan(rosterCommand(v));
      const retry = codeSpan(onRerun(`${verb} <name> --on <instance>`, v, options));
      throw new CommandFailure("refused", "USAGE_INVALID", `--on ${JSON.stringify(on)} is not a valid manager instance id. A manager's name or host is taken only on a user-auth mesh`, { remedy: `run ${roster}, then ${retry}`, selfContained: true });
    }
  }
  if (name === undefined && operation === "attach" && allowPicker) {
    if (needsName) {
      const roster = codeSpan(onRerun("cotal ps", v, pin));
      const retry = codeSpan(onRerun("cotal attach <name>", v, [...pin, ...options]));
      throw new CommandFailure("refused", "USAGE_INVALID", "name the agent to attach without an interactive terminal", { remedy: `run ${roster}, then ${retry}`, selfContained: true });
    }
    return undefined;
  }
  if (name !== undefined && /[\u0000-\u001f\u007f]/u.test(name)) throw new CommandFailure("refused", "USAGE_INVALID", "the agent name contains terminal control characters");
  if (!name?.trim()) {
    const roster = codeSpan(rosterCommand(v, pin));
    const retry = codeSpan(onRerun(`${verb} <name>`, v, [...pin, ...options]));
    throw new CommandFailure("refused", "USAGE_INVALID", `name the agent to ${operation}`, { remedy: `run ${roster}, then ${retry}` });
  }
  return name;
}

export function validateStopArguments(args: ParsedArgs): void {
  presentationOf(args.values);
  if (args.values.self) {
    if (args.positionals.length || args.values.name !== undefined || args.values.creds !== undefined)
      throw new CommandFailure("refused", "USAGE_INVALID", "stop --self takes no other agent or caller credential");
    if (args.values.on !== undefined) {
      const pin = onInstance(String(args.values.on), "cotal stop --self");
      if (pin !== process.env.COTAL_MANAGER_INSTANCE) throw new CommandFailure("refused", "CONFLICT", "stop --self cannot select a different manager than the seat's launcher");
    }
    return;
  }
  managedTarget(args, "stop");
}

export async function stop(args: ParsedArgs): Promise<void> {
  validateStopArguments(args);
  const v = args.values as FlagValues<typeof stopFlags>;
  let pin: ManagerPin = {};
  let on: string | undefined;
  let t: Awaited<ReturnType<typeof resolveControlTarget>>;
  let name: string | undefined;
  if (v.self) {
    const space = v.space ?? process.env.COTAL_SPACE;
    const manager = process.env.COTAL_MANAGER_INSTANCE;
    if (!space || !manager) throw new CommandFailure("refused", "UNSUPPORTED", "stop --self requires a managed seat's own shell, space and launcher attribution");
    on = onInstance(manager, "cotal stop --self");
    let seat: Awaited<ReturnType<typeof resolveSeatControlTarget>>;
    try { seat = await resolveSeatControlTarget({ space, server: v.server }, on); }
    catch { throw new CommandFailure("refused", "AUTH_REQUIRED", "the seat's own caller could not be verified; no operator identity was substituted"); }
    if (!seat) throw new CommandFailure("refused", "UNSUPPORTED", "this caller cannot stop itself through the CLI; missing or mismatched seat context and user-auth self impersonation never fall back to the operator");
    t = seat;
  } else {
    name = managedTarget(args, "stop");
    refuseControlCreds(v.creds, v.space);
    // An unreachable mesh refuses through the command's output in every mode, as ps does, so plain
    // and JSON callers get the same TARGET_UNAVAILABLE exit and telemetry keeps the code.
    const refusal = { onRefusal: "throw" as const };
    pin = await pinForTarget({ ...v, name } as never, "cotal stop", stopRetryWords(v), refusal);
    on = pin.instanceId;
    // A typed pin the registry does not list is refused at once, as spawn refuses it. Stop's admin
    // instrument holds no registry read, so the check uses the one ps reads the registry with.
    if (v.on !== undefined && on !== undefined) {
      const reader = await resolveControlTarget(v, "control-caller-privileged", on, refusal);
      if (!reader.auth.bearer) await refuseUnregisteredManager(reader.space, reader.server, reader.auth, on);
    }
    t = await resolveControlTarget(v, "control-caller-admin", on, refusal);
  }
  recordOperationSpace(t.space);
  const reply = await askManager(cliControl, t.space, t.server, v.self ? "stopSelf" : "stop", { ...(name ? { name } : {}), graceful: v.force !== true }, t.auth, t.auth.bearer ? "owner" : "any", undefined, { ...pin, instanceId: on });
  const target = { space: t.space, managerInstanceId: reply.managerInstanceId ?? on ?? null, selection: v.self ? "verified-self" : "named", ...(name ? { agent: name } : {}) };
  if (!reply.ok) {
    // The lookup diagnostic can repeat the supplied name and native store details.
    if (reply.preSubmitRefusal) recordTelemetryError("the stop target could not be resolved before submission");
    throw unansweredDescribeRefusal(reply, "agent stop", target, unansweredActionRemedy(v, target))
      ?? managerFailure(reply, "agent stop", target, rosterCommand({ ...v, space: t.space }, v.on !== undefined && on ? ["--on", on] : []));
  }
  const data = reply.data as { name?: unknown; stopped?: unknown; graceful?: unknown } | undefined;
  if (!data || typeof data.name !== "string" || typeof data.stopped !== "boolean" || typeof data.graceful !== "boolean")
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the manager answered, but the stop receipt could not be read; the request was not repeated", { target, ...(reply.request ? { native: { detail: { request: reply.request } } } : {}) });
  if (!data.stopped) throw new CommandFailure("failed", "OPERATION_FAILED", "the manager reported that it did not stop the selected agent", { target });
  const result = { kind: "agent-stop", name: data.name, stopped: data.stopped, graceful: data.graceful, request: reply.request ?? null, grantRevocation: t.auth.bearer ? "native user-mode stop policy" : "not asserted" };
  writeResult(presentationOf(v), { command: "stop", target, result }, (row): Report => ({ sections: [
    { title: "Agent stop acknowledged", blocks: [{ kind: "fields", rows: [["Agent", row.name], ["Space", t.space], ["Manager", reply.managerInstanceId ?? "not attributed"], ["Native mode", row.graceful ? "graceful" : "hard despawn"], ["Selection", v.self ? "this verified seat only" : "named agent's resolved incarnation"]] }, { kind: "lines", lines: [{ text: "This is the manager's stop result, not an independent process-exit measurement. No other agent was selected and no replacement was launched.", tone: "hint" }] }] },
  ] }));
}

type AgentRow = {
  name: string;
  role?: string;
  agent: string;
  mode: string;
  status: string;
  stopped?: AgentStopped;
  uptimeMs: number;
  mesh: string;
  joinHealth?: { state: "degraded"; reason: string };
  /** The harness-reported presence condition beside `mesh`; absent when none was reported. */
  condition?: { code: string; source?: string; message?: string; since?: number };
  /** The connector's clause when the seat's startup showed that mesh traffic does not wake it while
   *  idle; absent when it does, or when the manager could not tell. */
  startupNotice?: string;
  startupDiagnostics?: { connectorVersion: string; startupOutcome?: string; promptMatched?: boolean; commandReaderAttached: boolean; harnessVersion?: string; commandReaderReason?: string };
  /** Epoch ms of the seat's last reported work progress; absent when none was reported. */
  activeAt?: number;
  /** The manager's own presence-view state when it built the row; absent from older managers. */
  meshView?: "current" | "stale" | "unpopulated";
  /** Manager's exact principal + UID comparison for the name-matched presence row. */
  presenceIdentityVerified?: boolean;
  /** Manager snapshot time, only on a current exact-identity presence row. */
  presenceObservedAt?: number;
  /** Epoch ms of the seat's last heartbeat, only beside an `offline` verdict; absent from older managers. */
  offlineSince?: number;
  authHealth?: string;
  authReason?: string;
  // #651 enrichment: present only when the manager recorded the fact (absent is real state:
  // no model pin; a runtime that owns no real process has no pid).
  model?: string;
  variant?: string;
  provider?: string;
  cwd?: string;
  pid?: number;
  spawner?: string;
  instanceId?: string;
  host?: string;
  /** A `--resume` seat's fork provenance (#1500); title and hash once the seat has recorded them. */
  resume?: { source: string; title?: string; transcriptSha256?: string; host?: string; transferredAt?: string };
  lifecycleUid: string;
  id: string;
};

/** The harness's own ID of the conversation this agent holds now, for a caller who may stop the agent. A refusal, an
 *  older Manager and an agent that confirms none all leave it out. */
async function agentSessionId(values: ConnectFlags, row: AgentRow, instanceId: string): Promise<string | undefined> {
  try {
    const t = await resolveControlTarget(values, "control-caller-admin", instanceId, { onRefusal: "throw" });
    const expectedSeat = { name: row.name, id: row.id, lifecycleUid: row.lifecycleUid };
    const reply = await askManager(cliControl, t.space, t.server, "agentSession", { name: row.name }, t.auth, t.auth.bearer ? "owner" : "any", 5_000, { instanceId, expectedSeat });
    const id = reply.ok ? (reply.data as { sessionId?: unknown } | undefined)?.sessionId : undefined;
    return typeof id === "string" ? id : undefined;
  } catch { return undefined; }
}

/** The named status contract separates process, presence and work observations. A missing
 * manager field is null, never inferred from a process handle or an old heartbeat. */
function agentStatusProjection(row: AgentRow, managerInstanceId: string | null, sessionId?: string) {
  const principal = row.id.split(".");
  const owner = principal.length === 1 ? DEV_OWNER : principal.length === 2 && principal[0] ? principal[0] : null;
  const actor = principal.length === 1 ? principal[0] || null : principal.length === 2 && principal[1] ? principal[1] : null;
  const viewCurrent = row.meshView === undefined || row.meshView === "current";
  const exactPresence = viewCurrent && row.presenceIdentityVerified === true;
  const reportedAt = typeof row.activeAt === "number" && Number.isFinite(row.activeAt) && Math.abs(row.activeAt) <= 8.64e15
    ? new Date(row.activeAt).toISOString() : null;
  const observedAt = exactPresence && typeof row.presenceObservedAt === "number" && Number.isSafeInteger(row.presenceObservedAt) && row.presenceObservedAt >= 0 && row.presenceObservedAt <= 8.64e15
    ? new Date(row.presenceObservedAt).toISOString() : null;
  const since = row.condition?.since;
  const conditionSince = typeof since === "number" && Number.isSafeInteger(since) && since >= 0 && since <= 8.64e15
    ? new Date(since).toISOString() : null;
  return {
    identity: { name: row.name, owner, actor, lifecycleUid: row.lifecycleUid || null, source: "manager-ps" },
    execution: { managerInstanceId, host: row.host ?? null, harness: row.agent, ...(sessionId === undefined ? {} : { sessionId }), model: row.model ?? null,
      runtime: row.mode, pid: typeof row.pid === "number" && Number.isSafeInteger(row.pid) && row.pid > 0 ? row.pid : null, processState: row.status, stopped: row.stopped ?? null, source: "manager-ps" },
    mesh: { presenceState: exactPresence ? row.mesh : null, observedAt, nameMatchedState: !exactPresence && viewCurrent && row.mesh !== "absent" ? row.mesh : null,
      source: exactPresence ? "manager-ps-exact-principal-lifecycle-current-view" : "manager-ps-name-match-not-incarnation-verified" },
    activity: { state: exactPresence && ["idle", "working", "waiting"].includes(row.mesh) ? row.mesh : null,
      text: null, reportedAt: exactPresence ? reportedAt : null, nameMatchedWorkEventAt: exactPresence ? null : reportedAt,
      condition: exactPresence ? row.condition ?? null : null, conditionSince: exactPresence ? conditionSince : null,
      nameMatchedCondition: exactPresence ? null : row.condition ?? null,
      source: exactPresence ? "manager-ps-exact-principal-lifecycle-current-view" : "manager-ps-name-match-not-incarnation-verified" },
    details: { role: row.role ?? null, variant: row.variant ?? null, provider: row.provider ?? null,
      providerSource: row.provider ? exactPresence ? "exact-principal-lifecycle" : "name-match-unverified" : null, cwd: row.cwd ?? null,
      uptimeMs: row.uptimeMs, spawner: row.spawner ?? null, presenceView: row.meshView ?? null, presenceIdentityVerified: row.presenceIdentityVerified ?? null,
      presenceObservedAt: row.presenceObservedAt ?? null, offlineSince: row.offlineSince ?? null,
      authHealth: row.authHealth ?? null, authReason: row.authReason ?? null, joinHealth: row.joinHealth ?? null,
      startupDiagnostics: row.startupDiagnostics ?? null, resume: row.resume ?? null },
  };
}

/** A seat's compact runtime identity. Model is provenance, not a debugging detail, so it belongs
 *  beside the connector in the default row. `variant` is the requested override the manager
 *  recorded: when no override was requested it stays absent rather than inventing an effective
 *  provider default Cotal cannot observe. */
export function agentIdentity(r: Pick<AgentRow, "agent" | "model" | "variant" | "mode">): string {
  const parts = [r.agent];
  if (r.model) parts.push(`${r.model}${r.variant ? ` (${r.variant})` : ""}`);
  else if (r.variant) parts.push(`variant ${r.variant}`);
  parts.push(r.mode);
  return parts.join(" · ");
}

/** Compact process age for a row: `12s`, `47m`, `3.5h`, `2d 7h`. */
function fmtUptime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = s / 3600;
  if (h < 24) return `${h.toFixed(1)}h`;
  const d = Math.floor(h / 24);
  return `${d}d ${Math.floor(h - d * 24)}h`;
}

/** {@link onRerun} for a verb that names an agent: the agent, then the other words as given (#7322). */
function onRemedyVerb(verb: string, v: { name?: unknown; space?: unknown; server?: unknown }, rest: readonly string[] = []): string {
  const name = String(v.name);
  const named = name.startsWith("-") && /^(?:cotal )?(?:attach|stop|input|sleep|wake)$/.test(verb) ? `--name=${name}` : name;
  return onRerun(verb, v, [named, ...rest]);
}

const stopRetryWords = (v: { force?: unknown; json?: unknown; plain?: unknown }): string[] => [
  ...(v.force === true ? ["--force"] : []),
  ...(v.json === true ? ["--json"] : v.plain === true ? ["--plain"] : []),
];

/** Keep the original text, Enter behavior and receipt format on a terminal input retry. */
const inputRetryWords = (name: string, text: string, v: Pick<FlagValues<typeof inputFlags>, "no-enter" | "json" | "plain">): string[] => [
  // With --name, a positional text would parse as a second name.
  name.startsWith("-") || text.startsWith("-") ? `--text=${text}` : text,
  ...(v["no-enter"] === true ? ["--no-enter"] : []),
  ...(v.json === true ? ["--json"] : v.plain === true ? ["--plain"] : []),
];

/** Resolve a targeted verb's manager and retain the presence-selected seat for its fresh caller.
 *  `rest` is the command words after the agent name that a remedy has to repeat. */
export async function pinForTarget(v: FlagValues<typeof stopFlags>, verb: string, rest: readonly string[] = [], options: { openMesh?: boolean; onRefusal?: "throw"; includeAsleep?: boolean; pastHandover?: number } = {}): Promise<ManagerPin> {
  const named = onRemedyVerb(verb, v, rest);
  const on = await managerPin(v, named);
  if (on !== undefined) return { instanceId: on };
  const loc = await locateSeat(cliControl, v, String(v.name), { onRefusal: options.onRefusal, freshRelay: verb === "cotal input", includeAsleep: options.includeAsleep, pastHandover: options.pastHandover });
  if (loc.kind === "pin") return { instanceId: loc.instanceId, expectedSeat: loc.expectedSeat };
  if (loc.kind === "unpinned") return {};
  // Refused before anything is sent, as `ps` refuses, rather than after a describe no manager can answer.
  if (loc.kind === "no-manager") {
    recordOperationSpace(loc.space);
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "no live manager is registered for this space, so no agent request was sent. A manager may still be starting or unable to register", { target: { space: loc.space, managerInstanceId: null, agent: String(v.name) }, native: loc.native, remedy: startStackManagerRemedy(loc.space, loc.server) });
  }
  // Refused before anything is sent, as the same miss with `--on` refuses: a whole space that answered
  // proves the name absent; one that did not cannot say where it is. A name held on several managers,
  // or found on none that answered, is a choice among those managers only, which a terminal is asked.
  if (loc.space !== undefined) recordOperationSpace(loc.space);
  const agent = String(v.name), message = seatMissRefusal(agent, named, loc);
  if (loc.kind === "absent" && verb === "cotal status" && loc.instances.includes(agent))
    throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the answering managers report no agent with that name or identity", { target: { space: loc.space ?? null, name: agent }, remedy: managerItselfRemedy(agent, options.openMesh === true, v, loc.space) });
  if (loc.kind === "absent")
    throw localDiagnostic(new CommandFailure("refused", "TARGET_NOT_FOUND", message, { target: { space: loc.space ?? null, agent, managerInstanceIds: loc.instances }, remedy: `run ${codeSpan(rosterCommand({ ...v, space: loc.space ?? v.space }, [], displayCmd({ fromAnyFolder: true })))} to see the agents each manager runs` }));
  const shown = oneLine(agent);
  if (loc.kind === "several")
    throw new AgentManagerUnsettled(`"${shown}" is held on each of these ${loc.instances.length} managers. Which one should run this?`, managersByInstance(loc.instances, loc.managers), "TARGET_AMBIGUOUS", message, { space: loc.space ?? null, agent, managerInstanceIds: loc.instances });
  const unanswered = [...loc.silent, ...loc.refused.map((r) => r.instanceId)];
  const question = loc.answered ? `"${shown}" was not found on the ${loc.answered === 1 ? "manager" : `${loc.answered} managers`} that answered. Which manager that did not answer should run this?` : `None of your managers answered for "${shown}". Which one should run this?`;
  throw new AgentManagerUnsettled(question, managersByInstance(unanswered, loc.managers), "TARGET_UNAVAILABLE", message, { space: loc.space ?? null, agent, answered: loc.answered, silent: loc.silent, refused: loc.refused });
}

/**
 * What one SILENT manager instance's row says. The wording lives here, in the CLI, and not in the
 * scatter that produced the fact: core reports a frozen slot that did not answer, and turning that
 * into a sentence for an operator is a rendering decision.
 *
 * "unreachable" was the old word for all four of these, and it was a network verdict this client
 * never held. What it actually knows is narrower and more useful — whether it ASKED the broker
 * about the instance, and what the broker said:
 *
 *  - `gone`: the broker itself reports nothing subscribed on that instance's rail. The registration
 *    outlived its host, which never happens on its own and never heals on its own, so the row names
 *    the verb that removes it.
 *  - `unknown`: asked, nothing came back. "Alive but slow" and "wedged" are the same observation,
 *    and neither is death — so this row still says only what happened.
 *  - `not-probed` / `probe-refused`: this command could not ask. That is a fact about the command,
 *    not the instance, and saying so is what keeps a local gap from reading as a remote fault.
 */
function silentManager(liveness: ScatterInstanceLiveness | undefined, instanceId: string, mode?: string): { state: Styled; remedy?: string } {
  // Static roots remove locally. User-auth removal is decided by the governing auth service.
  if (liveness === "gone")
    return {
      state: { text: "registration is stale (the broker reports nothing subscribed on its rail; its host is gone and never deregistered)", tone: "failed" },
      remedy: mode === "auth"
        ? `remove the record from this space's own root: \`cotal endpoint deregister manager ${instanceId} --yes\``
        : mode === "user" ? `ask this space's governing auth service to remove your registration: \`cotal endpoint deregister manager ${instanceId} --yes\`; the service requires ownership and broker-confirmed absence`
        : "if its host is still available, start that manager there again and stop it cleanly, as with `cotal service start <name>` then `cotal service stop <name> --yes`; if the host is gone, no supported command removes this record",
    };
  const why =
    liveness === "probe-refused"
      ? " (its liveness could not be probed: the broker refused this command's probe, named above)"
      : liveness === "not-probed"
        ? " (its liveness was not probed: this command holds no probe grant for it)"
        : " (either the host is alive and slow, or it died and its registration was never removed)";
  return { state: { text: `registered, no answer within the deadline${why}`, tone: "failed" } };
}

/** The mesh column of one `ps` row. A verdict needs a fresh observer: when the manager reports its
 *  own presence view as `stale` (its watch went silent past TTL) or `unpopulated` (its watch has not
 *  replayed the bucket yet), `offline` and `absent` describe the manager's watch, not the seat. Print
 *  "mesh unknown" with the reason instead of a liveness word an operator, or a watchdog, would act
 *  on. A row from a manager that predates `meshView` carries no field and renders as before.
 *  An offline verdict says how long it has stood when the row carries `offlineSince` (#1208), so a
 *  seat that dropped a minute ago reads differently from one that dropped two days ago. */
export function meshCell(r: Pick<AgentRow, "mesh" | "meshView" | "condition" | "activeAt" | "offlineSince" | "joinHealth" | "startupNotice">, now = Date.now()): Styled {
  if (r.meshView === "stale") return { text: "mesh unknown (manager's presence view is stale)", tone: "waiting" };
  if (r.meshView === "unpopulated") return { text: "mesh unknown (manager's presence view not yet populated)", tone: "waiting" };
  if (r.joinHealth?.state === "degraded")
    return { text: "join degraded (readiness deadline elapsed)", tone: "failed" };
  // The harness-reported condition and the last work progress ride beside the status, as the roster
  // renders them (#618): a turn that died upstream 40m ago reads `waiting (rate_limit for 40m) ·
  // active 40m ago`, not a bare `waiting`, and a turn that stopped advancing shows the age of its
  // last event.
  const { condition, ages } = presenceFacts(r, now);
  // The full notice is on `--wide` and `--json`.
  const notice = r.startupNotice ? " · startup notice" : "";
  const detail = condition + ages + notice;
  if (r.mesh === "absent") return { text: `not in roster${detail}`, tone: "waiting" };
  if (r.mesh === "offline")
    return { text: `${r.offlineSince === undefined ? "mesh offline" : `mesh offline for ${fmtUptime(now - r.offlineSince)}`}${detail}`, tone: "hint" };
  if (r.mesh === "working") return { text: `working · progress unknown${detail}`, tone: "ok" };
  if (r.mesh === "waiting") return { text: `waiting${detail}`, tone: "waiting" };
  return { text: `${r.mesh}${detail}` };
}

/** Why a kept agent stopped, in words. A reason from a newer manager prints as it came. */
const STOPPED_BECAUSE: Readonly<Record<string, string>> = {
  exited: "its program ended", killed: "its program was killed", "out-of-memory": "the computer ran out of memory",
  "host-restarted": "the computer restarted", requested: "on request",
};

/** The process column of one `ps` row, beside the mesh column and never folded into it.
 *
 *  Two facts, shown as two facts. The manager reports the PROCESS (`status` from the runtime handle,
 *  `uptimeMs` from its start) and the MESH presence separately, and they disagree in the common
 *  failure: a seat that is `running` for two days but `offline` on the mesh. Folding them into one
 *  word rendered ten live processes as "offline" and a 57h-old process with no roster entry as
 *  "starting…", both false. `mesh: absent` means exactly "not in the presence roster", so it prints
 *  as that; the process age next to it tells the reader whether it is a fresh start or a seat that
 *  never joined. */
export function processCell(r: Pick<AgentRow, "status" | "uptimeMs" | "stopped">, now = Date.now()): Styled {
  if (r.stopped) {
    const { at, reason, signal, exitCode } = r.stopped;
    const detail = signal ?? (exitCode === undefined ? undefined : `exit code ${exitCode}`);
    return { text: `stopped ${fmtUptime(now - at)} ago · ${STOPPED_BECAUSE[reason] ?? reason}${detail ? ` (${detail})` : ""}`, tone: reason === "requested" ? "waiting" : "failed" };
  }
  if (r.status === "running") return { text: `running ${fmtUptime(r.uptimeMs)}`, tone: "ok" };
  if (r.status === "exited") return { text: `exited after ${fmtUptime(r.uptimeMs)}`, tone: "failed" };
  return { text: `${r.status} ${fmtUptime(r.uptimeMs)}`, tone: "waiting" };
}

/** Confirmed failure is red; ambiguity/warning states (unknown/stale) are amber, so the operator
 *  triages "definitely broken" before "might be". */
const authTone = (r: AgentRow): Tone => (r.authHealth === "auth-renewal-failed" ? "failed" : "waiting");

/** Extra operational facts for `--wide`, as label and value. Model and requested variant are already
 *  in the compact identity, so repeating them here would make wide output noisier without adding
 *  provenance. Only fields the manager actually recorded appear; lifecycle uid is required on every
 *  row. */
function wideFields(r: Pick<AgentRow, "provider" | "cwd" | "pid" | "spawner" | "lifecycleUid" | "instanceId" | "host" | "resume" | "startupNotice" | "startupDiagnostics">): [string, string][] {
  const fields: [string, string][] = [];
  if (r.startupNotice) fields.push(["startup notice", r.startupNotice]);
  if (r.startupDiagnostics) {
    const d = r.startupDiagnostics;
    fields.push(["startup", [d.startupOutcome ? `outcome ${d.startupOutcome}` : undefined, `connector ${d.connectorVersion}`, d.harnessVersion ? `Claude ${d.harnessVersion}` : undefined,
      d.promptMatched === undefined ? undefined : `prompt ${d.promptMatched ? "matched" : "not matched"}`,
      `command reader ${d.commandReaderAttached ? "attached" : "not attached"}`].filter(Boolean).join(" · ")]);
  }
  if (r.provider) fields.push(["provider", r.provider]);
  if (r.cwd) fields.push(["cwd", r.cwd]);
  if (r.pid !== undefined) fields.push(["pid", String(r.pid)]);
  if (r.spawner) fields.push(["spawner", r.spawner]);
  fields.push(["uid", r.lifecycleUid]);
  if (r.instanceId) fields.push(["instance", r.instanceId]);
  if (r.host) fields.push(["host", r.host]);
  if (r.resume) {
    const { source, title, transcriptSha256, host, transferredAt } = r.resume;
    fields.push(["forked from", `${host ? `${host}:` : ""}${source}${title ? ` ${JSON.stringify(title)}` : ""}${transcriptSha256 ? ` sha256:${transcriptSha256}` : ""}${transferredAt ? ` carried ${transferredAt}` : ""}`]);
  }
  return fields;
}

/** {@link wideFields} as one line of facts. */
export function agentWideFacts(r: Parameters<typeof wideFields>[0]): string[] {
  return wideFields(r).map(([label, value]) => `${label} ${value}`);
}

/** The name a ps row shows. A blank seat or presence name is not a label, so the row uses the id. */
export function psSeatLabel(row: { name: string; id: string; role?: string }): string {
  return peerLabel({ name: row.name.trim() ? row.name : row.id, ...(row.role ? { role: row.role } : {}) });
}

/** The label an attach picker shows for one seat. A blank name is the id, as `ps` shows it. */
export function attachChoiceLabel(item: { name: string; id: string; status: string }): string {
  return oneLine(`${psSeatLabel({ name: item.name, id: item.id })} · ${item.status}`);
}

/** The Agent, Identity and Manager rows a join receipt shows. A blank name is the id, as `ps` shows it. */
export function joinedAgentRows(agent: { name: string; id: string; managerInstanceId: string }): [string, string][] {
  return [["Agent", psSeatLabel({ name: agent.name, id: agent.id })], ["Identity", agent.id], ["Manager", agent.managerInstanceId]];
}

type AuthRemedyTarget = { space?: string; server?: string };
type ResolvedAuthRemedyTarget = AuthRemedyTarget & { resolvedSpace: string };

/** Keep the bearer reason as data. Only the reader knows the launcher and how it reached the manager. */
function authRemedy(row: AgentRow, target: ResolvedAuthRemedyTarget | undefined, manager: string | undefined): Block[] {
  if (row.authHealth !== "auth-renewal-failed" || !target || !manager) return [];
  const diagnosis = /^agent-bearer: exchange refused: agent "([A-Za-z0-9_]+)": spawner "[A-Za-z0-9_]+\.[A-Za-z0-9_]+"(?: \(an ancestor\))? is no longer granted\. Renewal requires that spawner's grant in space /.exec(row.authReason ?? "");
  const principal = /^[A-Za-z0-9_]+\.([A-Za-z0-9_]+)$/.exec(row.id);
  if (!diagnosis || row.authReason !== `${diagnosis[0]}${JSON.stringify(target.resolvedSpace)}.` ||
      principal?.[1] !== diagnosis[1] || !/^[A-Za-z0-9_]+$/.test(row.name)) return [];
  try { assertLifecycleToken(manager, "instanceId"); } catch { return []; }
  const targetArgs = recoveryTargetWords(target);
  if (targetArgs === undefined) return [];
  const persona = diagnosis[1]!;
  const launcher = displayCmd();
  const at = ` --on ${manager}${targetArgs}`;
  return [
    { kind: "lines", lines: ["While this refusal persists, the seat retries every two to four minutes and can reconnect if the grant returns.",
      `If the saved persona is named ${persona}, use an unused name in place of NEW_NAME to start a replacement.`] },
    { kind: "commands", items: [{ command: `${launcher} spawn ${persona} --name NEW_NAME --detach${at}`, description: "" }] },
    { kind: "lines", lines: ["Once the replacement is up, stop the old seat so it stops retrying."] },
    { kind: "commands", items: [{ command: `${launcher} stop ${row.name}${at}`, description: "" }] },
  ];
}

function recoveryTargetWords(target: AuthRemedyTarget): string | undefined {
  if (process.platform !== "win32") return targetWords(target);
  let args = "";
  for (const flag of ["space", "server"] as const) {
    const value = target[flag];
    if (value === undefined) continue;
    const word = windowsShellWord(value);
    if (word === undefined) return undefined;
    args += ` --${flag}${value.startsWith("-") ? "=" : " "}${word}`;
  }
  return args;
}

/** The seats one manager answered with: a table, or with `--wide` one labeled record per seat. */
function seatBlocks(rows: readonly AgentRow[], wide: boolean, target?: ResolvedAuthRemedyTarget, manager?: string): Block[] {
  const auth = rows.some((r) => r.authHealth);
  const cells = (r: AgentRow): [string, Cell][] => [
    ["NAME", psSeatLabel(r)],
    ["AGENT", { text: agentIdentity(r), tone: "hint" }],
    ["PROCESS", processCell(r)],
    ["MESH", meshCell(r)],
    ...(auth ? [["AUTH", r.authHealth ? { text: r.authHealth, tone: authTone(r) } : ""] as [string, Cell]] : []),
  ];
  const blocks: Block[] = wide
    ? rows.flatMap((r, i): Block[] => [...(i ? [{ kind: "lines", lines: [""] } as const] : []), { kind: "fields", rows: [...cells(r).filter(([, value]) => value !== "").map(([label, value]): [string, Cell] => [label.toLowerCase(), value]), ...wideFields(r)] }])
    : [{
        kind: "table",
        columns: cells(rows[0]!).map(([label]) => ({ key: label, label })),
        rows: rows.map((r) => Object.fromEntries(cells(r))),
      }];
  for (const row of rows) if (row.authHealth && row.authReason) {
    blocks.push({ kind: "lines", lines: [{ text: `${psSeatLabel(row)}: ${row.authReason}`, tone: authTone(row) }] });
    blocks.push(...authRemedy(row, target, manager ?? row.instanceId));
  }
  const joins = rows.filter((r) => r.joinHealth).map((r): Cell => ({ text: `${psSeatLabel(r)}: ${r.joinHealth!.reason}`, tone: "failed" }));
  if (joins.length) blocks.push({ kind: "lines", lines: joins });
  return blocks;
}

/** One durable static slot row, the `slots` command's answer (#1274). Unlike `AgentRow` there is
 *  no live/wide split: the row is already the full closed projection. */
type SlotRow = {
  name: string;
  owner: string;
  actor: string;
  slotLifecycleUid: string;
  slotPhase: "provisioning" | "active" | "terminalizing" | "retired";
  cleanupComplete?: boolean;
  slotRevision: number;
  headState?: "active" | "retiring" | "retired";
  headOp?: { opId: string; kind: "retirement" };
  headLifecycleUid?: string;
  headRevision?: number;
  readOrder: ["slot", "head"];
  consistency: "ordered-not-atomic";
  live: boolean;
  managerInstanceId: string;
};

/** `--slots`: one row per slot naming phase, slot uid, cleanup, head and liveness. The read order
 *  and its consistency are the same on every row, so they are stated once. */
function slotBlocks(rows: readonly SlotRow[]): Block[] {
  return [
    {
      kind: "table",
      columns: [
        { key: "name", label: "NAME" },
        { key: "phase", label: "PHASE" },
        { key: "slot", label: "SLOT" },
        { key: "cleanup", label: "CLEANUP COMPLETE" },
        { key: "head", label: "HEAD" },
        { key: "live", label: "LIVE" },
      ],
      rows: rows.map((r) => ({
        name: r.name,
        phase: r.slotPhase,
        slot: r.slotLifecycleUid,
        cleanup: r.cleanupComplete === undefined ? "unknown" : String(r.cleanupComplete),
        head: r.headState === undefined ? "absent" : `${r.headState}${r.headOp ? ` op ${r.headOp.kind}:${r.headOp.opId}` : ""}`,
        live: String(r.live),
      })),
    },
    { kind: "lines", lines: [{ text: `read order slot,head; consistency ${rows[0]!.consistency}`, tone: "hint" }] },
  ];
}

/** What one manager instance answered a `ps` census with. */
export interface ManagerAnswer {
  readonly instanceId: string;
  /** `answered`; `silent` (registered, no answer within the deadline); `refused` (it answered with an
   *  error); `contract-mismatch` (it serves a different `ps` contract, so its rows were not read). */
  readonly state: "answered" | "silent" | "refused" | "contract-mismatch";
  /** What this command established about a silent instance's liveness. */
  readonly liveness?: ScatterInstanceLiveness;
  /** A refusal's own sentence, with the endpoint's code when it carried one. */
  readonly error?: string;
  readonly code?: string;
  /** The host name an answered instance gave in its own status reply, asked within a short shared
   *  bound. What the manager says about itself, shown for reading only: never a route for `--on`. */
  readonly reportedHost?: string;
}

/** What `cotal ps` read: each seat (or, with `--slots`, each static slot) exactly as its manager
 *  returned it, and what each manager instance asked answered. A manager that did not answer is
 *  listed, never dropped, so a short list is not mistaken for a complete one. */
export interface PsResult {
  readonly kind: "seats" | "slots";
  readonly items: readonly unknown[];
  readonly managers: readonly ManagerAnswer[];
}

/** `rowsOf` is each answered instance's rows as the census received them, so a row that names no
 *  instance of its own is still listed under the manager that returned it. `noApplication` is
 *  `status`'s reading that no agent application is set up here, so an empty list's Next agrees with
 *  the one `status` gives. `interactive` is whether a terminal is there to answer `setup`'s
 *  questions, as `status` reads it: without one, the Next points at `setup --help` instead. */
export function psView(result: PsResult, wide: boolean, rowsOf: ReadonlyMap<string, readonly unknown[]> = new Map(), noApplication = false, mode?: string, interactive = true, spawnCommand?: string, seatCommand?: (verb: "attach" | "stop") => string, launchBlock?: string, authTarget?: ResolvedAuthRemedyTarget): Report {
  const empty = result.kind === "slots" ? "No active static slots." : "No managed agents.";
  const blocksFor = (rows: readonly unknown[], manager?: string): Block[] =>
    !rows.length ? [{ kind: "lines", lines: [{ text: empty, tone: "hint" }] }]
    : result.kind === "slots" ? slotBlocks(rows as SlotRow[])
    : seatBlocks(rows as AgentRow[], wide, authTarget, manager);
  // A single manager that answered is the common case: a flat list, no per-manager grouping noise.
  // Its instance id is still shown, with or without agents, because it is what `--on` takes.
  if (result.managers.length <= 1 && result.managers.every((m) => m.state === "answered")) {
    const next = result.items.length ? seatCommand === undefined ? [] : [
      { command: seatCommand("attach"), description: "Return to an agent's terminal" },
      { command: seatCommand("stop"), description: "Stop one agent" },
    ] : noApplication ? [interactive ? { command: `${displayCmd()} setup`, description: "Set up an agent application" } : { command: `${displayCmd()} setup --help`, description: "See setup flags for scripts. Bare setup needs a terminal." }]
    : spawnCommand === undefined ? [] : [{ command: spawnCommand, description: "Launch your default agent" }];
    const sections: Section[] = [
      { title: result.kind === "slots" ? "Static slots" : "Agents", blocks: blocksFor(result.items, result.managers[0]?.instanceId) },
      ...result.managers.map((m): Section => ({ title: "Manager", blocks: [{ kind: "fields", rows: [["instance", m.instanceId], ...(m.reportedHost ? [["reported host", m.reportedHost] as [string, string]] : [])] }] })),
    ];
    if (next.length || launchBlock) sections.push({ title: "Next", blocks: [
      ...(next.length ? [{ kind: "commands" as const, items: next }] : []),
      ...(launchBlock ? [{ kind: "lines" as const, lines: [{ text: launchBlock, tone: "hint" as const }] }] : []),
    ] });
    return { sections };
  }
  // Several managers: one section each, named by the FULL instance id, since `--on` takes nothing
  // shorter and this is precisely where it becomes the one way to address a manager. Silent and
  // refused instances are shown, never dropped.
  return {
    sections: result.managers.map((m): Section => {
      const title = `manager ${m.instanceId}${m.reportedHost ? ` · reports host ${m.reportedHost}` : ""}`;
      if (m.state === "silent") {
        const silent = silentManager(m.liveness, m.instanceId, mode);
        return { title, blocks: [{ kind: "lines", lines: [silent.state, ...(silent.remedy ? [{ text: `↳ ${silent.remedy}`, tone: "hint" } as const] : [])] }] };
      }
      if (m.state === "contract-mismatch") return { title, blocks: [{ kind: "lines", lines: [{ text: "contract mismatch; seats not listed", tone: "failed" }] }] };
      if (m.state === "refused") return { title, blocks: [{ kind: "lines", lines: [{ text: `list refused: ${m.error}`, tone: "failed" }] }] };
      const rows = rowsOf.get(m.instanceId) ?? [];
      const count = rows.length ? `${rows.length} ${result.kind === "slots" ? "slot" : "agent"}${rows.length === 1 ? "" : "s"}` : `no ${result.kind === "slots" ? "slots" : "agents"}`;
      return { title, blocks: [{ kind: "lines", lines: [{ text: count, tone: "hint" }] }, ...(rows.length ? blocksFor(rows, m.instanceId) : [])] };
    }),
  };
}

/** Resolve the target of the suggested foreground launch, independently of the manager's defaults. */
function psLaunchNext(scope: { space?: string; server?: string }, command?: string): { noApplication?: boolean; spawn?: string; block?: string } {
  let noApplication = false;
  try {
    const connectors = connectorHarnesses();
    noApplication = connectors.every((harness) => harness.missing.length > 0);
    if (!command || !connectors.length) return { noApplication };
    const { space, root } = resolveMeshTarget(process.cwd(), { ...scope, readOnly: true });
    const context = { space, preferences: cachedPreferences() };
    const persona = resolvePreference("persona", context).winner!;
    const pin = defaultPersonaPin(directPersonaPath(root, persona.value), persona.source === "default");
    const harness = resolvePreference("harness", { ...context, pin }).value!;
    const block = defaultLaunchBlock(harness, connectors);
    return block ? { noApplication, block } : { spawn: command };
  } catch {
    // This is optional advice. An unreadable inventory or persona cannot confirm a launch.
    return { noApplication };
  }
}

function rosterCommand(v: FlagValues<typeof psFlags>, words: readonly string[] = [], launcher = "cotal"): string {
  const server = v.server !== undefined && brokerAddressForDisplay(v.server) !== v.server ? "<original-server>" : v.server;
  return onRerun(`${launcher} ps`, { space: v.space, server }, [...words, ...(v.json ? ["--json"] : v.plain ? ["--plain"] : [])]);
}

function psCommand(v: FlagValues<typeof psFlags>, slots = false): string | undefined {
  if (v.server !== undefined && brokerAddressForDisplay(v.server) !== v.server) return undefined;
  return rosterCommand(v, [...(slots ? ["--slots"] : []), ...(v.on === undefined ? [] : ["--on", v.on]), ...(v.wide ? ["--wide"] : [])]);
}

function unansweredActionRemedy(v: Pick<FlagValues<typeof psFlags>, "server" | "json" | "plain">,
  target: { space: string; managerInstanceId: string | null }): string {
  const roster = psCommand({ ...v, space: target.space, on: target.managerInstanceId ?? undefined });
  const inspect = roster === undefined
    ? "check the selected manager with a roster read using the original space, broker and Manager options"
    : `check whether the selected manager answers with ${codeSpan(roster)}`;
  return `${inspect}, then retry the original command only once the manager answers`;
}

function psRerun(v: FlagValues<typeof psFlags>, slots = false): string {
  const command = psCommand(v, slots);
  return command ? codeSpan(command) : "the same command";
}

function liveSeatsRemedy(v: FlagValues<typeof psFlags>, resolvedSpace: string | undefined): string {
  const target = v.space === undefined && v.server === undefined ? { ...v, space: resolvedSpace } : v;
  return `run ${psRerun(target)} without --slots to list live agents`;
}

/** Surface an unusable local stack journal when `ps` fails against the local stack or its saved broker address. */
function psUnusableJournalRefusal(e: unknown, v: FlagValues<typeof psFlags>): CommandFailure | undefined {
  if (isWorkspaceTargetError(e) && e.code === "not-started" && e.details.root !== undefined && !e.details.rootMissing) {
    const saved = v.server === undefined ? undefined : e.details.server ?? retainedLegacyBroker(e.details.root)?.server;
    if (v.server === undefined || (saved !== undefined && brokerUrlKey(v.server) === brokerUrlKey(saved))) {
      const journal = unusableStackJournal(e.details.root);
      if (journal) return new CommandFailure("refused", journal.code, journal.message, { target: spaceRootTarget(e.details), remedy: journal.remedy });
    }
  }
  if (v.server === undefined || v.creds !== undefined || !isConnectRefusal(e) || e.code !== "TARGET_UNAVAILABLE") return undefined;
  if (typeof e.target?.root === "string") {
    const { root, space } = e.target;
    if (projectRootProblem(root) !== undefined) return undefined;
    const entry = typeof space === "string" ? findMesh(space) : undefined;
    const sameServer = entry
      ? entry.origin === "up" && canonicalRoot(entry.root) === canonicalRoot(root) && brokerUrlKey(entry.server) === brokerUrlKey(v.server)
      : isGenuineSpace(root) && (() => {
          const saved = retainedLegacyBroker(root)?.server;
          return saved !== undefined && brokerUrlKey(v.server) === brokerUrlKey(saved);
        })();
    if (!sameServer) return undefined;
    const journal = unusableStackJournal(root);
    if (!journal) return undefined;
    const targetSpace = entry ? entry.space : v.space ?? preparedSpaceAt(root)?.space;
    return new CommandFailure("refused", journal.code, journal.message, { target: spaceRootTarget({ space: targetSpace, root }), remedy: journal.remedy });
  }
  if (e.target?.root === undefined && v.space !== undefined) {
    const root = findCotalRoot(process.cwd());
    if (!isGenuineSpace(root) || projectRootProblem(root) !== undefined || meshesForRoot(root).length > 0 || preparedSpaceAt(root) !== undefined) return undefined;
    try { if (legacyStackOtherHome(root) !== undefined) return undefined; } catch { return undefined; }
    const retained = retainedLegacyBroker(root);
    if (!retained || brokerUrlKey(v.server) !== brokerUrlKey(retained.server)) return undefined;
    let space: string | undefined;
    try { space = retained.open ? retainedOpenSpace(root) : soleSpaceOf(authDir(root)); } catch { space = undefined; }
    if (space !== v.space) return undefined;
    const journal = unusableStackJournal(root);
    if (journal) return new CommandFailure("refused", journal.code, journal.message, { target: spaceRootTarget({ space: v.space, root }), remedy: journal.remedy });
  }
  return undefined;
}

/** An unreadable inventory does not establish that this is a first run. */
function noRecordedLocalSpace(): boolean {
  try {
    const prepared = readPreparedSpaces();
    const registered = readMeshRegistry();
    return prepared.spaces.length === 0 && prepared.unusable.length === 0 &&
      registered.unusable.length === 0 && !registered.entries.some((entry) => entry.origin !== "catalog");
  } catch (error) {
    if (!isMeshRegistryError(error)) throw error;
    return false;
  }
}

export async function ps(args: ParsedArgs): Promise<void> {
  const v = args.values as FlagValues<typeof psFlags>;
  // #651 presentations: --wide is a human layout and --json the document that already carries every
  // field, so the pair asks one question two ways; inventing a precedence would be a silent
  // fallback, so refuse instead.
  const presentation = presentationOf(v);
  const wide = v.wide === true;
  const slots = v.slots === true;
  if (wide && presentation === "json")
    throw new CommandFailure("refused", "USAGE_INVALID", "--wide and --json are mutually exclusive: --wide is the human layout, --json the document with every field", { remedy: "drop --wide; --json already carries every field the manager recorded" });
  if (slots && wide)
    throw new CommandFailure("refused", "USAGE_INVALID", "--slots and --wide are mutually exclusive: --slots lists durable static slot rows, --wide the live seat facts", { remedy: "pass one of them" });
  const command = slots ? "slots" : "ps";
  const kind = slots ? "slots" : "seats";
  refuseControlCreds(v.creds, v.space);
  let on: string | undefined;
  let census: SeatCensus;
  try {
    if (v.on !== undefined) {
      const space = v.server === undefined && v.space === undefined && !instanceIdShaped(v.on) ? connectSpace(v) : v.space;
      const unpinned = { ...v, space, on: undefined };
      const retry = psCommand(unpinned, slots) ?? { remedy: "replace the --on value in the original command with the full manager instance id" };
      on = await managerPin(v, retry, psCommand(unpinned));
    }
    census = await readSeats(v, command, on);
  } catch (e) {
    const journalRefusal = psUnusableJournalRefusal(e, v);
    if (journalRefusal) throw journalRefusal;
    const cause = isConnectRefusal(e) ? e.cause : e;
    if (v.space === undefined && v.server === undefined && isWorkspaceTargetError(cause) && cause.code === "no-meshes" &&
        cause.details.root === undefined && preparedCatalogDiagnostics().length === 0 && noRecordedLocalSpace()) {
      const cli = presentation === "json" ? "cotal" : displayCmd();
      throw new CommandFailure("refused", "TARGET_NOT_FOUND", "You are not signed in, and no local space is available.", {
        remedy: `${cli} login`, remedyIsCommand: true,
      });
    }
    const parts = isConnectRefusal(e) ? e.parts : isWorkspaceTargetError(e) && e.code === "not-started" ? workspaceErrorParts({ kind: "target", error: e }) : undefined;
    if (parts?.restartRoot !== undefined) {
      const writeProblem = isWorkspaceTargetError(cause) && cause.code === "not-started" && (cause.details.stopped || preparedNeverStarted(cause.details)) ? preparedRootWriteProblem(parts.restartRoot) : undefined;
      const block = writeProblem ?? channelSeedRestartBlock(parts.restartRoot) ?? (isWorkspaceTargetError(cause) && cause.details.lastRun
        ? await legacyRestartAddressProblem(cause.details.server, `${displayCmd()} up`)
        : isWorkspaceTargetError(e) && e.details.stopped && e.details.space !== undefined
          ? legacyBrokerPidfileBlock(parts.restartRoot) ?? await (await import("./stack-up.js")).stackStartAddressProblem(parts.restartRoot, e.details.space, v.server)
          : undefined);
      const first = isWorkspaceTargetError(cause) && cause.details.space !== undefined && cause.details.stopped === undefined;
      if (block) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `${parts.message}. ${first ? "First start" : "Restart"} blocked: ${block.message}`, {
        target: isConnectRefusal(e) ? e.target : isWorkspaceTargetError(e) ? spaceRootTarget(e.details) : undefined,
        native: isConnectRefusal(e) ? e.native : undefined,
        remedy: block.remedy,
      });
    }
    // On a user-auth mesh where no manager of yours answers, or none is live, your agents are read
    // from presence instead. Static slots are a manager's own records, so `--slots` keeps the refusal.
    const failure = isCommandFailure(e) ? e : isConnectRefusal(e) ? e.failure() : undefined;
    if (slots || on !== undefined || !failure || !(failure instanceof NoManagerAnswered || noLiveManager(failure))) throw e;
    return psFromPresence(v, presentation);
  }
  const scope = authRemedyTarget(v, census.target.space);
  const spawnCommand = scope && onRerun(`${displayCmd()} spawn`, scope);
  const manager = census.target.managerInstanceId;
  const seatCommand = scope && ((verb: "attach" | "stop") => onRerun(`${displayCmd()} ${verb} <name>`, scope, manager ? ["--on", manager] : []));
  const view = (result: PsResult): Report => {
    const next = result.items.length || result.managers.length > 1 ? {} : psLaunchNext(scope ?? {}, spawnCommand);
    return psView(result, wide, census.rowsOf, next.noApplication, census.mode, presentation === "rich" && canPrompt(), next.spawn, seatCommand, next.block, scope);
  };
  writeResult(
    presentation,
    {
      command: "ps",
      target: census.target,
      result: { kind, items: census.items, managers: census.managers },
      completeness: census.partial ? "partial" : "complete",
      warnings: census.warnings,
      ...(census.partial ? { partial: census.partial } : {}),
    },
    view,
  );
  recordPartialRoster(census);
}

function recordPartialRoster(census: SeatCensus): void {
  if (census.partial) recordTelemetryError("the Manager roster read was incomplete");
}

/** `ps` on a user-auth mesh where no manager of yours answers: your agents as presence shows them,
 *  read-only. A manager stops, attaches and types into them, so the Next starts one. */
async function psFromPresence(v: FlagValues<typeof psFlags>, presentation: ReturnType<typeof presentationOf>): Promise<void> {
  const { ep, space, connection } = await openTransient(v, "ps", { throwOnRefusal: true, presenceOnly: true, report: () => {} });
  let roster: Presence[];
  try { roster = ep.getRoster(); } finally { await ep.stop().catch(() => {}); }
  recordOperationSpace(space);
  const owner = connection.epCaller?.owner;
  const meta = (p: Presence, key: string): string | null => typeof p.card.meta?.[key] === "string" && p.card.meta[key] ? p.card.meta[key] as string : null;
  const items = roster
    .filter((p) => p.card.kind !== "endpoint" && (owner === undefined || p.card.id.startsWith(`${owner}.`)))
    .map((p) => ({ name: p.card.name, id: p.card.id, status: p.status, activity: p.activity ?? null, harness: meta(p, "connector"), host: meta(p, "host") }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const next = startManagerNext(connection.root, space, v.space !== undefined);
  writeResult(presentation, { command: "ps", target: { space, scope: "presence" }, result: { kind: "presence", items, managers: [] } }, (result): Report => ({ sections: [
    { title: "Agents on the mesh", blocks: [
      { kind: "lines", lines: [{ text: "No manager answered, so these are your agents as presence shows them. Stopping or attaching one needs a manager.", tone: "waiting" }] },
      result.items.length
        ? { kind: "table", columns: [{ key: "name", label: "Agent" }, { key: "status", label: "State" }, { key: "harness", label: "Application" }, { key: "host", label: "Host" }],
            rows: result.items.map((row) => ({ name: psSeatLabel(row), status: row.status, harness: row.harness ?? "-", host: row.host ?? "-" })) }
        : { kind: "lines", lines: [{ text: "No agents of yours are on the mesh.", tone: "hint" }] },
    ] },
    { title: "Next", blocks: [{ kind: "commands", items: [next] }] },
  ] }));
}

/** What gets `space` a manager that answers. On the root whose `cotal up` started the space, as `ps`
 *  refuses for a static stack: waiting for the `up` that is starting its manager, checking the stack
 *  manager that runs, or bare `cotal up`. Anywhere else, `cotal manager start`. */
function startManagerNext(root: string | undefined, space: string, named: boolean): { command: string; description: string } {
  const at = named ? ` --space ${space}` : "";
  if (root !== undefined && stackManagerStarting(root, space)) return { command: `cotal ps${at}`, description: "List again once `cotal up` reports the manager started" };
  if (root !== undefined && runningStackManagerPid(root, space) !== undefined) return { command: `cotal status${at}`, description: "Check whether the stack's own manager answers" };
  const entry = findMesh(space);
  if (root !== undefined && (stackManagerAbsent(root, space, { unanswered: true }) || (entry?.origin === "up" && entry.root === root))) return { command: "cotal up", description: "Start the stack's manager" };
  return { command: `cotal manager start${at}`, description: "Start a manager for this space" };
}

/** Read one named seat from its presence-selected owner. User-auth keeps its authorized census. */
async function readNamedSeat(values: FlagValues<typeof psFlags>, name: string): Promise<SeatCensus> {
  refuseControlCreds(values.creds, values.space);
  const output = values.json === true ? ["--json"] : values.plain === true ? ["--plain"] : [];
  const on = await managerPin(values, onRemedyVerb("cotal status", { ...values, name }, output));
  if (name === "manager") return readSeats(values, "ps", on);
  const { mode } = await connectOrThrow(values, "observer", { readOnly: true });
  if (mode === "user") return readSeats(values, "ps", on);
  const end = handoverEnd();
  const pin = on === undefined ? await pinForTarget({ ...values, name } as never, "cotal status", [], { openMesh: mode === "open", pastHandover: end }) : { instanceId: on };
  const t = await resolveControlTarget(values, "control-caller-privileged", pin.instanceId, { onRefusal: "throw" });
  recordOperationSpace(t.space);
  if (on !== undefined && !t.auth.bearer) await refuseUnregisteredManager(t.space, t.server, t.auth, on);
  const target = { space: t.space, scope: "agent", managerInstanceId: pin.instanceId ?? null };
  const reply = await askManager(cliControl, t.space, t.server, "status", { name }, t.auth, "any", undefined, { ...pin, pastHandover: end });
  if (!reply.ok) throw readFailure(reply, target);
  const instanceId = reply.managerInstanceId ?? pin.instanceId;
  if (!instanceId) throw new CommandFailure("failed", "OPERATION_FAILED", "the manager did not attribute its named agent read", { target });
  return { target: { ...target, managerInstanceId: instanceId }, items: [reply.data], managers: [{ instanceId, state: "answered" }], warnings: [], rowsOf: new Map([[instanceId, [reply.data]]]) };
}

/** Where the state of an answering manager, rather than one of its agents, is read. */
function managerItselfRemedy(name: string, openMesh: boolean, v: FlagValues<typeof psFlags>, resolvedSpace: string | undefined): string {
  const target = { space: v.space ?? (v.server === undefined ? resolvedSpace : undefined), server: v.server };
  const format = v.json ? ["--json"] : v.plain ? ["--plain"] : [];
  const read = (verb: string) => v.server !== undefined && brokerAddressForDisplay(v.server) !== v.server
    ? `${[verb, ...format].join(" ")} with your original space and broker options`
    : codeSpan(onRerun(verb, target, format));
  const status = `${name} is this space's manager, which is answering, not an agent it runs. ${read("cotal status")} shows the manager's state.`;
  return openMesh ? status : `${status} ${read("cotal endpoint describe manager")} reads its commands.`;
}

/** Read the reported model and variant for a seat without a recorded model request. */
async function observedSeatModel(values: ConnectFlags, row: AgentRow) {
  const { ep } = await openTransient(values, "status", { throwOnRefusal: true, presenceOnly: true, report: () => {} });
  try {
    if (ep.presenceView().state !== "current") return;
    const id = row.id.includes(".") ? row.id : `${DEV_OWNER}.${row.id}`;
    const meta = ep.getRoster().find((p) => p.card.id === id && p.lifecycleUid === row.lifecycleUid)?.card.meta;
    if (typeof meta?.model === "string" && meta.model)
      return { model: meta.model, variant: typeof meta.variant === "string" && meta.variant ? meta.variant : undefined };
  } finally {
    await ep.stop().catch(() => {});
  }
}

function authRemedyTarget(values: AuthRemedyTarget, resolvedSpace: string): ResolvedAuthRemedyTarget | undefined {
  if (values.server !== undefined && brokerAddressForDisplay(values.server) !== values.server) return undefined;
  return { space: values.server === undefined ? resolvedSpace : values.space, server: values.server, resolvedSpace };
}

/** A named-agent detail uses its holding manager's inspect read and checks the selected lifecycle. */
export async function agentStatus(args: ParsedArgs): Promise<void> {
  const name = args.positionals[0]!;
  const values = args.values as FlagValues<typeof psFlags>;
  const presentation = presentationOf(values);
  const census = await readNamedSeat(values, name);
  const rows = census.items.map((value): AgentRow => {
    if (!value || typeof value !== "object") throw new CommandFailure("failed", "OPERATION_FAILED", "a manager returned an invalid agent record", { target: census.target });
    const row = value as Partial<AgentRow>;
    if (typeof row.name !== "string" || typeof row.id !== "string" || typeof row.agent !== "string" || typeof row.mode !== "string" || typeof row.status !== "string" || typeof row.mesh !== "string" || typeof row.uptimeMs !== "number" || !Number.isFinite(row.uptimeMs))
      throw new CommandFailure("failed", "OPERATION_FAILED", "a manager returned an incomplete agent record", { target: census.target });
    return value as AgentRow;
  });
  const matches = census.target.scope === "agent" ? rows : rows.filter((row) => row.name === name || row.id === name);
  if (matches.length > 1) throw new CommandFailure("refused", "TARGET_AMBIGUOUS", "more than one manager reports this agent; select a manager with --on", { target: { ...census.target, name, candidates: matches.map((row) => ({ name: row.name, id: row.id, instanceId: row.instanceId ?? null })) } });
  // `manager` and an answering manager's instance id name the manager itself, which runs no row of
  // its own, so the refusal says where its state is read.
  const managerItself = name === "manager" || census.managers.some((manager) => manager.state === "answered" && manager.instanceId === name);
  if (!matches.length && !census.partial) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "the answering managers report no agent with that name or identity", { target: { ...census.target, name }, ...(managerItself ? { remedy: managerItselfRemedy(name, census.mode === "open", values, census.target.space) } : {}) });
  const item = matches[0] ?? null;
  const managerInstanceId = item ? [...census.rowsOf].find(([, rows]) => rows.includes(item))?.[0] ?? census.target.managerInstanceId ?? item.instanceId ?? null : null;
  let managerHint = "";
  if (managerInstanceId) {
    try { managerHint = ` --on ${assertLifecycleToken(managerInstanceId, "instanceId")}`; }
    catch { managerHint = " --on <manager-instance>"; }
  }
  const sessionId = item?.lifecycleUid && managerInstanceId ? await agentSessionId(values, item, managerInstanceId) : undefined;
  const projected = item ? agentStatusProjection(item, managerInstanceId, sessionId) : { identity: null, execution: null, mesh: null, activity: null, details: null };
  const observed = presentation !== "json" && (item?.agent === "opencode" || item?.agent === "codex") && !item.model && projected.mesh?.presenceState !== null && item.lifecycleUid
    ? await observedSeatModel(values, item).catch(() => undefined) : undefined;
  writeResult(presentation, {
    command: "status",
    target: { ...census.target, name },
    result: { kind: "agent", ...projected, managers: census.managers },
    completeness: census.partial ? "partial" : "complete",
    warnings: census.warnings,
    ...(census.partial ? { partial: census.partial } : {}),
  }, (result) => {
    const row = item;
    if (!row || !result.identity || !result.execution || !result.mesh || !result.activity || !result.details) return { sections: [
      { title: "Agent could not be located", blocks: [{ kind: "lines", lines: [{ text: "Some managers did not answer. This does not establish that the agent is gone.", tone: "waiting" }] }] },
      { title: "Next", blocks: [{ kind: "commands", items: [{ command: "cotal ps", description: "See the responding and unavailable managers" }, { command: "cotal status <agent> --on <manager-instance>", description: "Address a known manager directly" }] }] },
    ] };
    const identity = result.identity, execution = result.execution, mesh = result.mesh, activity = result.activity;
    const credential: [string, Cell][] = row.authHealth ? [["Credential", { text: row.authHealth, tone: authTone(row) }]] : [];
    const model = execution.model ? `${execution.model} · requested, not provider-confirmed`
      : observed ? `${observed.model} · reported by ${row.agent === "codex" ? "Codex" : "OpenCode"}` : "not reported";
    return { sections: [
      { title: "Identity", blocks: [
        ...(census.partial ? [{ kind: "lines" as const, lines: [{ text: "Other managers did not answer. This is one known match, not a complete uniqueness check.", tone: "waiting" as const }] }] : []),
        { kind: "fields", rows: [["Agent", psSeatLabel({ name: identity.name, id: row.id })], ["Space", census.target.space], ["Principal", row.id], ["Owner", identity.owner ?? "not established"], ["Actor", identity.actor ?? "not established"], ["Lifecycle", identity.lifecycleUid ?? "not reported"], ["Role", result.details.role ?? "not reported"]] },
      ] },
      { title: "Execution", blocks: [
        { kind: "fields", rows: [["Process", processCell(row)], ["Application", execution.harness], ...(execution.sessionId ? [["Session ID", execution.sessionId] as [string, Cell]] : []), ["Model", model], ["Variant", result.details.variant ?? observed?.variant ?? "not reported"], ["Reported provider", result.details.providerSource === "exact-principal-lifecycle" ? result.details.provider ?? "not reported" : "not established"], ["Name-matched provider", result.details.providerSource === "name-match-unverified" ? result.details.provider ?? "not reported" : "none"], ["Runtime", execution.runtime], ["PID", execution.pid === null ? "not reported" : String(execution.pid)], ["Host", execution.host ?? "not reported"], ["Folder", result.details.cwd ?? "not reported"], ["Manager", execution.managerInstanceId ?? "not reported"], ...credential] },
        ...(row.authReason ? [{ kind: "lines" as const, lines: [{ text: row.authReason, tone: authTone(row) }] }] : []),
        ...authRemedy(row, authRemedyTarget(values, census.target.space), managerInstanceId ?? undefined),
      ] },
      { title: "Mesh", blocks: [
        { kind: "fields", rows: [["Exact presence", mesh.presenceState ?? "not established"], ["Connection", mesh.presenceState === null ? "not attributable to this lifecycle" : meshCell(row)], ["Name-matched roster", mesh.nameMatchedState === null ? "none separate" : meshCell(row)], ["Observed at", mesh.observedAt ?? "not reported"], ["Presence view", result.details.presenceView ?? "not reported"]] },
        ...(mesh.presenceState === null ? [{ kind: "lines" as const, lines: [{ text: "This manager has not established a current roster record for the agent's exact principal and lifecycle UID. A matching name alone is not proof.", tone: "waiting" as const }] }] : []),
      ] },
      { title: "Last reported activity", blocks: [
        { kind: "fields", rows: [["State", activity.state ?? "not established"], ["Text", "not reported"], ["Condition", activity.condition?.code ?? "not established"], ["Condition since", activity.conditionSince ?? "not reported"], ["Work event", activity.reportedAt ?? "not reported"], ["Unverified name-match condition", activity.nameMatchedCondition?.code ?? "none"], ["Unverified name-match event", activity.nameMatchedWorkEventAt ?? "none"]] },
        { kind: "lines", lines: [{ text: "A work event is not task completion or a measured blocked duration. A name-match without the manager's exact-identity proof is not this agent's activity.", tone: "hint" }] },
      ] },
      // The agent this status found, with the --space or --server it was read with, so each line runs as printed (#7640).
      { title: "Next", blocks: [{ kind: "commands", items: [{ command: `cotal ${onRemedyVerb("attach", { ...values, name: row.name.trim() ? row.name : name })}${managerHint}`, description: managerHint ? "Return to its terminal through this manager" : "Return to its terminal" }, { command: `cotal ${onRemedyVerb("stop", { ...values, name: row.name.trim() ? row.name : name })}${managerHint}`, description: managerHint ? "Stop the named agent through this manager" : "Stop the named agent" }] }] },
    ] };
  });
  recordPartialRoster(census);
}

/** One census of the managed seats (or, for `slots`, the static slots): each answered manager
 *  instance's rows as it returned them, every instance's answer, a warning for each one that did not
 *  return its rows, and the partial notice when any did not. */
export interface SeatCensus {
  readonly target: { space: string; scope: string; managerInstanceId?: string | null };
  readonly items: unknown[];
  readonly managers: ManagerAnswer[];
  readonly warnings: OutputWarning[];
  readonly rowsOf: Map<string, unknown[]>;
  readonly partial?: { message: string; remedy: string };
  /** The space's mode, which decides how a stale registration is removed. */
  readonly mode?: string;
}

/** Read the managed seats the way `ps` lists them: from one manager when `on` pins it or the caller
 *  holds a user bearer, from each of your live managers when a user-auth mesh has several and none
 *  is named, otherwise from every registered instance. Throws the classified failure when the target
 *  cannot be resolved or no manager can be asked, and {@link NoManagerAnswered} when none of your
 *  managers answered on a user-auth mesh. */
export async function readSeats(v: ConnectFlags & FlagValues<typeof psFlags>, command: "ps" | "slots", on: string | undefined): Promise<SeatCensus> {
  refuseControlCreds(v.creds, v.space);
  // `--on` must reach the MINT, not just the invoke: the one-shot instrument is issued during
  // this resolve, and a credential cannot gain an instance rail after it is minted.
  let t: Awaited<ReturnType<typeof resolveControlTarget>>;
  try {
    t = await resolveControlTarget(v, "control-caller-privileged", on, { onRefusal: "throw" });
  } catch (e) {
    // A stopped local stack cannot restart until its store is writable. Diagnose its store
    // for an explicit server only when it matches the broker recorded for this space and root.
    if (isWorkspaceTargetError(e) && e.code === "not-started" && e.details.root !== undefined && !e.details.rootMissing) {
      const { root, space } = e.details;
      const sameServer = v.server === undefined || (typeof space === "string" && stoppedStack(root, space, v.server) !== undefined);
      const store = sameServer ? rootStoreProblem(root) : undefined;
      if (store) throw localDiagnostic(new CommandFailure("refused", "PERMISSION_DENIED", store.message, { target: { space: space ?? null, root }, remedy: store.remedy }));
    }
    if (isConnectRefusal(e) && e.code === "TARGET_UNAVAILABLE" && typeof e.target?.root === "string") {
      const { root, space } = e.target;
      const entry = typeof space === "string" ? findMesh(space) : undefined;
      const stopped = isWorkspaceTargetError(e.cause) && e.cause.code === "not-started";
      const sameServer = v.server === undefined || (entry
        ? entry.root === root && brokerUrlKey(entry.server) === brokerUrlKey(v.server)
        : stopped && typeof space === "string" && stoppedStack(root, space, v.server) !== undefined);
      const store = sameServer && (stopped || entry?.origin === "up") ? rootStoreProblem(root) : undefined;
      if (store) throw localDiagnostic(new CommandFailure("refused", "PERMISSION_DENIED", store.message, { target: e.target, remedy: store.remedy }));
    }
    if (isConnectRefusal(e) && e.code === "TARGET_UNAVAILABLE" && e.target?.root === undefined && v.space !== undefined && v.server !== undefined) {
      // The explicit broker did not answer. Check the named local stack's retained address without dialing again.
      let local: unknown;
      try { resolveMeshTarget(process.cwd(), { space: v.space, readOnly: true }); } catch (error) { local = error; }
      if (isWorkspaceTargetError(local) && local.code === "not-started" && local.details.lastRun && local.details.root !== undefined
        && local.details.server !== undefined && brokerUrlKey(local.details.server) === brokerUrlKey(v.server)) {
        const store = rootStoreProblem(local.details.root);
        if (store) throw localDiagnostic(new CommandFailure("refused", "PERMISSION_DENIED", store.message, { target: e.target, remedy: store.remedy }));
      }
    }
    // The exchange refused to pick one of your several live managers and named them, so each is
    // read. That is the whole set it counts, not a fallback after a failed read.
    const managers = on === undefined ? await refusedManagers(cliControl, e, v) : undefined;
    if (!managers) throw e;
    return readYourManagers(v, command, managers);
  }
  recordOperationSpace(t.space);
  if (command === "slots" && (t.mode === "open" || t.mode === "user"))
    throw new CommandFailure("refused", "UNSUPPORTED", "--slots applies only to static-auth spaces; open and user-auth managers own no durable static slot rows", {
      target: on !== undefined ? { space: t.space, scope: "manager", managerInstanceId: on } : { space: t.space, scope: t.auth.bearer ? "manager" : "all-managers" },
      remedy: liveSeatsRemedy(v, t.space),
    });
  // A pin the registry does not list is refused at once, as spawn refuses it; only a registered manager is waited on.
  if (on !== undefined && !t.auth.bearer) await refuseUnregisteredManager(t.space, t.server, t.auth, on);

  // One manager instance: `--on <instance>` pins ps to its `inst` route on a multi-manager mesh,
  // and in USER MODE (bearer present) the borrowed manager view pins one authorized instance and
  // keeps the actor's existing command scopes. That view has no registry freeze rows and never
  // scatters; the manager answers from its in-memory roster with an owner filter, which is not a
  // complete multi-manager inventory (see docs/cli.mdx), and the target says so.
  //
  // Mode chosen UP FRONT from the connection shape. Never try-scatter-catch-degrade: a silent
  // downgrade is the bug this branch fixes, and reintroducing it in the fix would be the whole
  // night in miniature.
  if (on !== undefined || t.auth.bearer) {
    const instanceId = on ?? t.auth.managerInstanceId;
    const target = { space: t.space, scope: "manager", managerInstanceId: instanceId ?? null };
    const reply = await askManager(cliControl, t.space, t.server, command, undefined, t.auth, "owner", undefined, { ...(on !== undefined ? { instanceId: on } : {}), pastHandover: handoverEnd() });
    if (!reply.ok) {
      // The one manager the exchange picked for you did not answer, so none of yours did.
      if (t.auth.bearer && on === undefined && reply.unanswered) throw new NoManagerAnswered(readFailure(reply, target));
      throw managerReadFailure(reply, target, command, t.auth.bearer !== undefined);
    }
    const items = (reply.data as unknown[]) ?? [];
    return { target, items, managers: instanceId ? [{ instanceId, state: "answered" }] : [], warnings: [], rowsOf: new Map(), mode: t.mode };
  }

  // STATIC/OPEN (no bearer): class scatter. The operator instrument (or bare open connect) holds the
  // freeze rows; every registered instance is attributed, and a non-answering one is labeled with
  // what this command established about it (pin 3).
  const target = { space: t.space, scope: "all-managers" };
  const scatter = await scatterManager(cliControl, t.space, t.server, command, t.auth, t.spaceAuth, undefined, { reportHosts: true, pastHandover: handoverEnd() });
  if (!scatter.ok) throwScatterFailure(scatter, target, t, command, v);
  return seatCensus(target, scatter.instances, command, t.mode, v);
}

/** Local Manager state can explain a failed roster read only at that stack's broker. */
function stackAtRosterBroker(root: string, space: string, server: string): boolean {
  try {
    const stack = readStackJournal(root)?.journal;
    if (stack) return stack.space === space && brokerUrlKey(stack.server) === brokerUrlKey(server);
    const entry = findMesh(space);
    return !!entry && entry.origin !== "manual" && entry.origin !== "catalog" && canonicalRoot(entry.root) === canonicalRoot(root) && brokerUrlKey(entry.server) === brokerUrlKey(server);
  } catch { return false; }
}

/** Classify a failed `ps` / `slots` scatter against this root's local stack state without
 *  mistaking an unanswered registered standalone manager for an absent stack manager. */
export function throwScatterFailure(
  scatter: Extract<ScatterReply, { ok: false }>,
  target: { space: string; scope: string },
  t: { root?: string; space: string; server: string },
  command: "ps" | "slots",
  v: FlagValues<typeof psFlags>,
): never {
  if (scatter.preSubmitRefusal) {
    const failure = readFailure(scatter, target);
    if (scatter.code === "failed-precondition" && scatter.targetRefusal === "TARGET_UNAVAILABLE") {
      recordTelemetryError("the Manager registry read timed out");
      const retry = psRerun({ ...v, space: v.server === undefined ? target.space : v.space }, command === "slots");
      throw new CommandFailure(failure.outcome, failure.code, failure.message, {
        target, native: failure.native, remedy: `retry ${crossFolderRemedy(retry)} once the broker's registry responds`,
      });
    }
    throw failure;
  }
  // An empty manager registry on this root's own controller stack, whose manager does not run, is
  // a known boundary with a remedy; the registry's own failure stays the cause. So is a registry
  // that still lists that manager after its process died: no manager answered the read. While an
  // `up` is still starting that manager, the answer is to wait for it, not to start another.
  if ((scatter.code === "failed-precondition" || scatter.unanswered === true) && t.root !== undefined && stackAtRosterBroker(t.root, t.space, t.server)) {
    const native = { code: scatter.code, ...(scatter.error ? { detail: scatter.error } : {}) };
    if (stackManagerStarting(t.root, t.space))
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the stack's manager is starting, so it has no managed agents to list yet", { target, native, remedy: `run ${psRerun(v, command === "slots")} again once \`cotal up\` reports the manager started` });
    if (stackManagerAbsent(t.root, t.space, { unanswered: scatter.unanswered === true }))
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "no manager is running for this space, so it has no managed agents to list", { target, native, remedy: psManagerStartRemedy(t) });
    const localPid = scatter.unanswered === true ? runningStackManagerPid(t.root, t.space) : undefined;
    if (localPid !== undefined) {
      const suspended = processStopped(localPid);
      recordTelemetryError(suspended ? "the stack Manager did not answer the roster read" : "no Manager answered the roster read");
      // The read waits on the queue every manager of the space shares, so silence alone names no process.
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", suspended ? `this space's stack manager (pid ${localPid}) is suspended but did not answer, so no agents were listed` : "no manager answered, so no agents were listed", {
        target, native,
        remedy: suspended ? `when ready to resume it, use kill -CONT ${localPid} and retry the read` : `run ${psRerun(v, command === "slots")} again; \`${displayCmd()} status --space ${shellWord(t.space)}\` checks whether the stack's own manager answers`,
      });
    }
  }
  // The registry was read and lists no live manager, so no roster request was sent.
  // This says nothing about whether a manager process is running but still unregistered.
  if (scatter.noLiveManager)
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "no manager is registered for this space, so no roster request was sent. A manager that is still starting or cannot register has no registration either, so this does not show that no manager process runs", { target, native: { code: scatter.code, ...(scatter.error ? { detail: scatter.error } : {}) }, remedy: psManagerStartRemedy(t) });
  throw readFailure(scatter, target);
}

/** Diagnose the channel seed only for the recorded local stack at the broker we asked. */
function psManagerStartRemedy(t: { root?: string; space: string; server: string }): string {
  let entry: ReturnType<typeof findMesh>;
  try { entry = findMesh(t.space); } catch { entry = undefined; }
  if (entry?.origin === "up" && entry.root === t.root && brokerUrlKey(entry.server) === brokerUrlKey(t.server)) {
    const block = channelSeedRestartBlock(entry.root);
    if (block) return `${block.message}. ${block.remedy}`;
  }
  return startStackManagerRemedy(t.space, t.server);
}

/** A census from the slots of a scatter: each answered instance's rows as it returned them, every
 *  instance's answer, a warning for each one that did not return its rows, and the partial notice
 *  when any did not. */
function seatCensus(target: SeatCensus["target"], slots: readonly ScatterInstanceReply[], command: "ps" | "slots", mode: string | undefined, flags: FlagValues<typeof psFlags>): SeatCensus {
  // Stable ordering: reachable instances first, then by instance id.
  const instances = [...slots].sort(
    (a, b) => Number(b.reachable) - Number(a.reachable) || a.instanceId.localeCompare(b.instanceId),
  );
  const items: unknown[] = [];
  const managers: ManagerAnswer[] = [];
  const warnings: OutputWarning[] = [];
  const mismatches: string[] = [];
  const rowsOf = new Map<string, unknown[]>();
  for (const inst of instances) {
    const at = { space: target.space, managerInstanceId: inst.instanceId };
    if (!inst.reachable) {
      // Not "unreachable": the client holds no network verdict. What it knows is which question it
      // asked about this instance and what came back, which is narrower and more useful. The four
      // cases and their wording are `silentManager`.
      managers.push({ instanceId: inst.instanceId, state: "silent", ...(inst.liveness ? { liveness: inst.liveness } : {}) });
      warnings.push({ code: "MANAGER_SILENT", target: at, message: `manager ${inst.instanceId}: ${silentManager(inst.liveness, inst.instanceId).state.text}` });
      continue;
    }
    if (inst.error) {
      const mismatch = /^pinned digests (sha256:[a-f0-9]{64})\/(sha256:[a-f0-9]{64}) do not match the served contract (sha256:[a-f0-9]{64})\/(sha256:[a-f0-9]{64});/.exec(inst.error);
      const code = inst.code === undefined ? {} : { code: inst.code };
      if (mismatch) {
        managers.push({ instanceId: inst.instanceId, state: "contract-mismatch", error: inst.error, ...code });
        mismatches.push(`manager ${inst.instanceId}: requested input/output ${mismatch[1]} / ${mismatch[2]}; served input/output ${mismatch[3]} / ${mismatch[4]}`);
        warnings.push({ code: "MANAGER_CONTRACT_MISMATCH", target: at, message: `manager ${inst.instanceId} serves a different ps contract; its seats were not listed` });
      } else {
        managers.push({ instanceId: inst.instanceId, state: "refused", error: inst.error, ...code });
        warnings.push({ code: "MANAGER_REFUSED", target: at, message: `manager ${inst.instanceId} refused the list: ${inst.error}` });
      }
      continue;
    }
    const rows = (inst.data as unknown[]) ?? [];
    managers.push({ instanceId: inst.instanceId, state: "answered", ...(inst.reportedHost ? { reportedHost: inst.reportedHost } : {}) });
    rowsOf.set(inst.instanceId, rows);
    items.push(...rows);
  }
  const unread = managers.filter((m) => m.state !== "answered").length;
  const silent = managers.filter((m) => m.state === "silent").map((m) => m.instanceId);
  const kind = command === "slots" ? "slots" : "seats";
  const pinnedRead = unread ? psCommand({ ...flags, on: "<instance>" }, command === "slots") : undefined;
  const partial = unread
    ? {
        message: `Incomplete manager census: ${unread} of ${managers.length} instances did not return ${kind}. Rows above are partial, not a complete list.`,
        remedy: mismatches.length
          ? `Managers in this space serve different ps contracts. ${mismatches.join("; ")}. Align the manager versions and retry.`
          : target.scope === "your-managers" && silent.length
            ? silentManagersNext(silent, target.space)
            : pinnedRead ? `retry, or read one manager with ${crossFolderRemedy(codeSpan(pinnedRead))}` : "retry, or add --on <instance> to the original read to ask one manager",
      }
    : undefined;
  return { target, items, managers, warnings, rowsOf, mode, ...(partial ? { partial } : {}) };
}

/** The Next for your managers that did not answer on a user-auth mesh, each by instance id. */
function silentManagersNext(instanceIds: readonly string[], space: string): string {
  const one = instanceIds.length === 1;
  return `${one ? "manager" : "managers"} ${instanceIds.join(", ")} did not answer. If ${one ? "it is" : "one is"} still running, retry. For a computer that is gone, ask the governing auth service to remove your registration: ${instanceIds.map(id => `\`cotal endpoint deregister manager ${id} --space ${space} --yes\``).join("; ")}. The service must support guarded removal and affirm the instance rail empty; an older hosted authority must add that operation`;
}

/** None of your managers answered a read on a user-auth mesh: the one the exchange picked, or each of
 *  the several it counts live. `ps` then lists your agents as presence shows them. */
export class NoManagerAnswered extends CommandFailure {
  constructor(cause: CommandFailure) {
    super("refused", "TARGET_UNAVAILABLE", "none of your managers in this space answered", {
      target: cause.target,
      remedy: "start a manager for this space with `cotal manager start`",
      ...(cause.native ? { native: cause.native } : {}),
      cause,
    });
  }
}

/** {@link readSeats} on a user-auth mesh with several of your managers live and none named. */
async function readYourManagers(v: ConnectFlags & FlagValues<typeof psFlags>, command: "ps" | "slots", managers: readonly ManagerCandidate[]): Promise<SeatCensus> {
  if (command === "slots") {
    let space: string | undefined;
    try { space = resolveMeshTarget(process.cwd(), { server: v.server, space: v.space, readOnly: true }).space; } catch { /* unresolved stays null */ }
    if (space !== undefined) recordOperationSpace(space);
    throw new CommandFailure("refused", "UNSUPPORTED", "--slots applies only to static-auth spaces; open and user-auth managers own no durable static slot rows", {
      target: { space: space ?? null, scope: "your-managers" },
      remedy: liveSeatsRemedy(v, space),
    });
  }
  const { space, mode, instances } = await askYourManagers(cliControl, v, command, managers, handoverEnd());
  if (space !== undefined) recordOperationSpace(space);
  if (space === undefined || !instances.some((i) => i.reachable))
    throw new NoManagerAnswered(new CommandFailure("refused", "TARGET_UNAVAILABLE", `none of the ${managers.length} managers the exchange counts live answered`, { target: { space: space ?? null, scope: "your-managers" } }));
  return seatCensus({ space, scope: "your-managers" }, instances, command, mode, v);
}

/** Mesh commands for a seat whose runtime streams no terminal. Keep a private broker address out of the receipt. */
export function noTerminalCommands(name: string, space: string, server?: string): { send: string; watch: string } {
  const target = targetWords({ space, server: server !== undefined && brokerAddressForDisplay(server) !== server ? "<original-server>" : server });
  return { send: `${displayCmd()} send -t ${shellWord(name)} "<message>"${target}`, watch: `${displayCmd()} watch${target}` };
}

/**
 * The attach `cotal attach`, the console and spawn-then-attach run: the shared attach from
 * `@cotal-ai/workspace/attach`, with this CLI's control client, verb and remedy. On the command path
 * (`exit`) with no pin given, the seat is located here first, before the detach key is read and the
 * terminal is held, because that step prints and exits in the CLI's words.
 */
export async function attachSeat(
  v: AttachTarget,
  opts: { reconnect: boolean; onRefusal: "exit" | "throw"; on?: string; direct?: AttachCaller["direct"] },
): Promise<AttachVerdict> {
  if (opts.onRefusal === "exit") refuseControlCreds(v.creds, v.space);
  const pin = opts.on === undefined && opts.onRefusal === "exit" ? await pinForTarget(v as never, "cotal attach") : { instanceId: opts.on };
  const expectedSeat = pin.expectedSeat ?? v.expectedSeat;
  return attachSeatWith({ ...v, expectedSeat }, { ...opts, direct: opts.direct ?? directSeat(v, pin.instanceId), on: pin.instanceId, control: cliControl, verb: "cotal attach", noTerminalRemedy: ({ name, space }) => {
    const { send, watch } = noTerminalCommands(name, space, v.server);
    return `nothing was attached and the agent was not touched; follow the runtime's own guidance above, or reach the seat over the mesh with ${codeSpan(send)} and ${codeSpan(watch)}`;
  } });
}

/** The terminal of a seat on this computer, asked of its own Manager instead of the mesh. Another broker or a seat's own caller names no such Manager. */
function directSeat(v: AttachTarget, instance: string | undefined): AttachCaller["direct"] {
  if (instance === undefined || v.server !== undefined || v.creds !== undefined || v.asSeat) return undefined;
  let space = v.space;
  try { space ??= resolveMeshTarget(process.cwd(), { readOnly: true }).space; } catch { return undefined; }
  const request = { space, instance, agent: v.name };
  return (lifecycle) => openDirectTerminal({ ...request, lifecycle });
}

async function pickAttach(values: FlagValues<typeof attachFlags>): Promise<{ name: string; on: string; expectedTarget: NonNullable<ManagerPin["expectedTarget"]> } | undefined> {
  const census = await readSeats(values, "ps", await managerPin(values, onRerun("cotal attach", values)));
  const choices = census.items.map((value) => {
    const row = value as Partial<AgentRow> | null;
    if (!row || typeof row.name !== "string" || typeof row.id !== "string" || typeof row.lifecycleUid !== "string")
      throw new CommandFailure("refused", "UNSUPPORTED", "a manager did not report the identity needed for a safe attach selection", { remedy: "align the manager versions before using the picker", target: census.target });
    const on = [...census.rowsOf].find(([, rows]) => rows.includes(value))?.[0] ?? census.target.managerInstanceId;
    if (!on) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the agent's manager instance was not established", { target: census.target });
    return { name: row.name, on, expectedTarget: { id: row.id, lifecycleUid: row.lifecycleUid }, status: typeof row.status === "string" ? row.status : "not reported" };
  });
  if (census.partial) console.error(renderReport({ space: census.target.space, sections: [{ title: "Agent list is partial", blocks: [{ kind: "lines", lines: [{ text: census.partial.message, tone: "waiting" }] }] }] }, "rich", process.stderr));
  if (!choices.length) {
    const remedy = values.server !== undefined && brokerAddressForDisplay(values.server) !== values.server
      ? "list or launch agents on the same broker"
      : `run ${psRerun(values)}, or launch an agent with ${codeSpan(onRerun("cotal spawn", values, values.on === undefined ? [] : ["--on", values.on]))}`;
    throw new CommandFailure("refused", census.partial ? "TARGET_UNAVAILABLE" : "TARGET_NOT_FOUND", census.partial ? "no attachable agent was returned; some managers did not answer" : "the answering managers report no agents to attach", { target: census.target, remedy });
  }
  const choice = await prompts.select({
    message: `Return to an agent in ${oneLine(census.target.space)}`,
    options: choices.map((item, index) => ({ value: index, label: attachChoiceLabel({ name: item.name, id: item.expectedTarget.id, status: item.status }), hint: oneLine(`${item.expectedTarget.id} · manager ${item.on}`) })),
  });
  if (prompts.isCancel(choice)) return undefined;
  const selected = choices[choice]!;
  console.error(renderReport({ space: census.target.space, sections: [{ title: "Attaching", blocks: [{ kind: "fields", rows: [["Agent", psSeatLabel({ name: selected.name, id: selected.expectedTarget.id })], ["Identity", selected.expectedTarget.id], ["Manager", selected.on], ["Detach", `${detachKey().label} leaves the agent running`]] }] }] }, "rich", process.stderr));
  return selected;
}

export async function attach(args: ParsedArgs): Promise<void> {
  if (args.values.creds !== undefined) {
    checkAgentNameCount(args, "attach");
    refuseControlCreds(args.values.creds, args.values.space);
  }
  const name = managedTarget(args, "attach", true);
  const selection = name === undefined ? await pickAttach(args.values as FlagValues<typeof attachFlags>) : undefined;
  if (name === undefined && selection === undefined) {
    console.error("Attach cancelled. No agent was stopped.");
    return;
  }
  const v = { ...args.values, name: name ?? selection!.name, ...(selection ? { on: selection.on } : {}) } as FlagValues<typeof attachFlags> & { name: string };
  const reconnecting = v["no-reconnect"] !== true;
  let verdict: AttachVerdict;
  try {
    const target: AttachTarget = { space: v.space, server: v.server, creds: v.creds, name: v.name, ...(selection ? { expectedTarget: selection.expectedTarget } : {}) };
    // An agent on this computer opens without the mesh, so this comes before everything that asks the mesh.
    const direct = directSeat(target, v.on);
    let near = await direct?.(target.expectedTarget?.lifecycleUid);
    const on = near ? v.on : v.on !== undefined ? (await pinForTarget(v as never, "cotal attach", reconnecting ? [] : ["--no-reconnect"])).instanceId : undefined;
    // A typed pin the registry does not list is refused at once, as stop refuses it.
    if (!near && selection === undefined && on !== undefined) {
      const reader = await resolveControlTarget(v, "control-caller-privileged", on);
      if (!reader.auth.bearer) await refuseUnregisteredManager(reader.space, reader.server, reader.auth, on);
    }
    verdict = await attachSeat(target, { reconnect: reconnecting, onRefusal: "exit", on, ...(near && direct ? { direct: async (run) => { const opened = near ?? await direct(run); near = undefined; return opened; } } : {}) });
  } catch (error) {
    if (isConnectRefusal(error) && error.code === "PERMISSION_DENIED") throw error.failure();
    throw error;
  }
  if (verdict.kind === "failed") throw new CommandFailure("failed", "OPERATION_FAILED", verdict.message);
  const detached = verdict.kind === "ended" && verdict.reason === "detached";
  const census = v.server !== undefined && brokerAddressForDisplay(v.server) !== v.server
    ? `${codeSpan(`${displayCmd()} ps`)} with your original space and broker options`
    : codeSpan(onRerun(`${displayCmd()} ps`, v));
  console.error(renderReport({ sections: [{ title: verdict.kind === "gone" ? "Attach target no longer available" : detached ? "Detached" : "Attach session ended", blocks: [
    { kind: "fields", rows: [["Agent", v.name]] },
    { kind: "lines", lines: [{ text: verdict.kind === "gone" ? "The selected agent or incarnation was not available to this attach request." : detached ? "Detaching did not send a stop request." : `The terminal session ended. This view sent no agent stop request. Run ${census} to check the agent's current state.`, tone: "hint" }] },
  ] }] }, "rich", process.stderr));
}

/**
 * `cotal input --name <seat> --text <text> [--no-enter]`: deliver one line of text into a running
 * seat's terminal, as if a human had typed it. The command an external control surface needs that
 * `attach` cannot be: `attach` is a stream that holds a session and wants a pty on this side, and a
 * web request has neither.
 *
 * Routing is `attach`'s, unchanged: the seat-locality pin first (only the manager HOSTING the seat
 * can type into it), then the reach that mesh mode implies. Nothing is echoed back - the caller
 * reads the resulting turns from the event plane or the transcript, so this prints only what was
 * delivered.
 */
export function inputArguments(args: ParsedArgs): { name: string; text: string } {
  presentationOf(args.values);
  const [positionalName, positionalText, ...extra] = args.positionals;
  const values = args.values as FlagValues<typeof inputFlags>;
  if (extra.length || (positionalName !== undefined && values.name !== undefined) || (positionalText !== undefined && values.text !== undefined))
    throw new CommandFailure("refused", "USAGE_INVALID", "choose one agent and one text source: `cotal input <agent> <text>`, or --name and --text");
  const name = positionalName ?? values.name;
  const text = positionalText ?? values.text;
  if (!name?.trim() || /[\u0000-\u001f\u007f]/u.test(name)) throw new CommandFailure("refused", "USAGE_INVALID", "input needs one concrete agent name without terminal control characters");
  if (!text) throw new CommandFailure("refused", "USAGE_INVALID", "input needs nonempty text; use --text=<value> for a value beginning with a dash");
  if (values.on !== undefined) onInstance(values.on, onRemedyVerb("cotal input", { ...values, name }, inputRetryWords(name, text, values)), managerRosterHint(values));
  return { name, text };
}

export async function input(args: ParsedArgs): Promise<void> {
  const parsed = inputArguments(args);
  const v = { ...args.values, ...parsed } as FlagValues<typeof inputFlags> & { name: string; text: string };
  refuseControlCreds(v.creds, v.space);
  const pin = await pinForTarget(v as never, "cotal input", inputRetryWords(v.name, v.text, v), { onRefusal: "throw" });
  const on = pin.instanceId;
  // A typed pin the registry does not list is refused at once, as stop refuses it.
  if (v.on !== undefined && on !== undefined) {
    const reader = await resolveControlTarget(v, "control-caller-privileged", on, { onRefusal: "throw" });
    if (!reader.auth.bearer) await refuseUnregisteredManager(reader.space, reader.server, reader.auth, on);
  }
  const t = await resolveControlTarget(v, "control-caller-admin", on, { onRefusal: "throw" });
  recordOperationSpace(t.space);
  const reach = t.auth.bearer ? "owner" : "any";
  const reply = await askManager(cliControl, t.space, t.server, "input", { name: v.name, text: v.text, enter: v["no-enter"] !== true }, t.auth, reach, undefined, pin);
  const target = { space: t.space, managerInstanceId: reply.managerInstanceId ?? on ?? null, agent: v.name };
  if (!reply.ok) throw unansweredDescribeRefusal(reply, "terminal input", target, unansweredActionRemedy(v, target))
    ?? managerFailure(reply, "terminal input", target, rosterCommand({ ...v, space: t.space }, v.on !== undefined && on ? ["--on", on] : []));
  const data = reply.data as { name?: unknown; bytes?: unknown } | undefined;
  if (!data || typeof data.name !== "string" || typeof data.bytes !== "number" || !Number.isSafeInteger(data.bytes) || data.bytes < 0)
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the manager answered, but the terminal-input receipt was unreadable; the text was not sent again", { target, ...(reply.request ? { native: { detail: { request: reply.request } } } : {}) });
  const result = { kind: "terminal-input", name: data.name, bytes: Number(data.bytes), enterRequested: v["no-enter"] !== true, request: reply.request ?? null };
  writeResult(presentationOf(v), { command: "input", target, result }, (row): Report => ({ sections: [
    { title: "Terminal input written", blocks: [{ kind: "fields", rows: [["Agent", row.name], ["Space", t.space], ["Manager", reply.managerInstanceId ?? "not attributed"], ["Bytes reported", String(row.bytes)], ["Enter requested", row.enterRequested ? "yes" : "no"]] }, { kind: "lines", lines: [{ text: "The native manager acknowledged writing to the terminal. This does not prove the application read it or completed a task. The input text is not echoed.", tone: "hint" }] }] },
  ] }));
}
