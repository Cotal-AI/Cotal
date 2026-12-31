import { CotalEndpoint, PLUGIN_CHANNEL_ROOT, channelInAllow, channelRoute, formatChatAge, isConcreteChannel, parseSubject, partsToText, spacePrefix, chatWildcard, type CompletionResult, type CotalMessage, type FlagSpec, type FlagValues, type ParsedArgs, type Subcommand, DEV_OWNER, chatHistDurable, chatStream, pluginChannelStream, credsClaims, idFromCreds, subjectMatches } from "@cotal-ai/core";
import { PermissionViolationError, TimeoutError } from "@nats-io/transport-node";
import {
  brokerAddressForDisplay,
  CommandFailure,
  connectOrThrow,
  endpointAuth,
  exitCode,
  isCommandFailure,
  isConnectRefusal,
  isMeshRegistryError,
  jsonFlag,
  oneLine,
  plainFlag,
  presentationOf,
  renderReport,
  streamRecord,
  targetFlags,
  writeResult,
  writeStreamRecord,
  type Cell,
  type Connection,
  type ConnectRefusal,
  type OutputWarning,
  type Report,
  recordOperationSpace,
  spaceStreamsExpected,
  shownTime,
  concreteChannelProblem,
  namedHistoryFilter,
} from "@cotal-ai/workspace";
import { credentialEnded } from "../lib/connect.js";
import { dialEnded } from "../lib/dial-ended.js";
import { spaceChoiceRemedy } from "../lib/choose-target.js";
import { c } from "../ui.js";
import { historyClear } from "./history-clear.js";
import { exitAfterStreamSetupFailure, historySetupFailureRecords } from "../lib/stream-setup-failure.js";
import { HISTORY_LIMIT_FLAGS, historyLimit, historyLimitRequest } from "./history-limit.js";
import { declaredFrom } from "./send.js";
import { completingFlagValue, positionalsForCompletion } from "../lib/completion.js";
import { listDeclaredChannels } from "../lib/personas.js";
import { streamsAbsent } from "../lib/space-streams.js";
import { missingStreams } from "../lib/transient.js";
import { brokerStoreWrite, storeDamageNotice } from "../lib/broker-store-health.js";
import { scriptLine } from "../watch-data.js";
import { registryFailure } from "../lib/registry-errors.js";
import { crossFolderRemedy, displayRemedy, hasMovedStackRemedy } from "../lib/self-exec.js";
import { recordTelemetryError, recordTelemetryFailure } from "../telemetry.js";
import { terminalText } from "../lib/terminal-text.js";

const dmsFlag = { name: "dms", type: "boolean", description: "read all accessible channels and DMs (needs a DM read grant). With clear, also clear DMs" } as const;
const forceFlag = { name: "force", type: "boolean", description: "removed flag. Omit it from reads and previews" } as const;
const yesFlag = { name: "yes", short: "y", type: "boolean", description: "clear and limit: confirm without prompting" } as const;
const dryRunFlag = { name: "dry-run", type: "boolean", description: "clear: show the selected target and streams without connecting; purge nothing. A space that is prepared but not started is refused" } as const;
const sinceFlag = { name: "since", type: "string", value: "<time|seq>", description: "only messages after a time (ISO 8601, or an age such as 30m, 2h, 1d) or a chat stream sequence" } as const;
const limitFlag = { name: "limit", type: "string", value: "<n>", description: "how many of the newest retained messages to read, a positive safe integer (default 50)" } as const;
const fromFlag = { name: "from", type: "string", value: "<name>", description: "keep messages from this sender name or id (filters the window)" } as const;
const grepFlag = { name: "grep", type: "string", value: "<text>", description: "keep messages whose text contains this, case-insensitive (filters the window)" } as const;
const followFlag = { name: "follow", type: "boolean", description: "keep listening and print each new message (NDJSON with --json)" } as const;
const maxAgeFlag = { name: "max-age", type: "string", value: "<age|none>", description: "limit: delete a channel post once it is older than this, such as 30d or 12h (at least 2m), or none" } as const;
const perSenderFlag = { name: "per-sender", type: "string", value: "<n|none>", description: "limit: keep this many of each sender's newest posts on each channel, or none" } as const;
const inboxMaxAgeFlag = { name: "inbox-max-age", type: "string", value: "<age|none>", description: "limit: delete an agent's stored copy of a channel post once it is older than this (at least 2h), or none" } as const;
const inboxPerAgentFlag = { name: "inbox-per-agent", type: "string", value: "<n|none>", description: "limit: keep this many of each agent's newest stored copies, or none" } as const;
const dmMaxAgeFlag = { name: "dm-max-age", type: "string", value: "<age|none>", description: "limit: delete a DM once it is older than this (at least 2m), or none" } as const;
const dmPerSenderFlag = { name: "dm-per-sender", type: "string", value: "<n|none>", description: "limit: keep this many of each sender's newest DMs to each agent, or none" } as const;
export const historyFlags = [...targetFlags, dmsFlag, forceFlag, yesFlag, dryRunFlag, sinceFlag, limitFlag, fromFlag, grepFlag, followFlag, maxAgeFlag, perSenderFlag, inboxMaxAgeFlag, inboxPerAgentFlag, dmMaxAgeFlag, dmPerSenderFlag, jsonFlag, plainFlag] as const satisfies readonly FlagSpec[];

export const historySubcommands = [
  { name: "clear", flagNames: ["space", "server", "creds", "dms", "yes", "dry-run", "json", "plain"], summary: "confirm and purge all retained channel history in the space it targets", examples: [{ command: "cotal history clear --dry-run", note: "show what clearing history would delete" }, { command: "cotal history clear --yes", note: "delete the retained channel history" }], usage: "cotal history clear [--dms] [-y|--yes|--dry-run] [--json|--plain]", outputs: ["json", "plain"], prepareMeshTarget: false },
  { name: "limit", flagNames: ["space", "max-age", "per-sender", "inbox-max-age", "inbox-per-agent", "dm-max-age", "dm-per-sender", "yes", "json", "plain"], summary: "show or set how long the space keeps channel posts, stored copies and DMs, by age and count; run it from the space root on the broker host", examples: [{ command: "cotal history limit --per-sender 500 --yes", note: "keep each sender's newest 500 posts without prompting" }, { command: "cotal history limit --inbox-per-agent 5000", note: "keep each agent's newest 5000 stored copies" }, { command: "cotal history limit --dm-max-age 90d", note: "delete DMs once they are 90 days old" }], usage: "cotal history limit [--max-age <age|none>] [--per-sender <n|none>] [--inbox-max-age <age|none>] [--inbox-per-agent <n|none>] [--dm-max-age <age|none>] [--dm-per-sender <n|none>] [-y|--yes] [--json|--plain]", outputs: ["json", "plain"], prepareMeshTarget: false },
] as const satisfies readonly Subcommand[];

/** Complete the subcommands and the channels the target space's personas declare, as `send -c` offers, then
 *  the flags. */
export function historyComplete(argv: string[]): CompletionResult {
  if (completingFlagValue(argv, historyFlags)) return { items: [], directive: "nofiles" };
  if (positionalsForCompletion(argv, historyFlags).length === 1)
    return { items: [...historySubcommands.map((sub) => ({ value: sub.name, description: sub.summary })), ...declaredFrom(argv, listDeclaredChannels).map((value) => ({ value }))], directive: "nofiles" };
  return { items: historyFlags.map((flag) => ({ value: `--${flag.name}`, description: flag.description })), directive: "nofiles" };
}

const DEFAULT_LIMIT = 50;
/** How many message ids a follow remembers to drop duplicates: a re-tap after a reconnect and the
 *  snapshot both overlap the live feed. */
const SEEN_IDS = 10_000;
/** How many code units of a message a text or plain row shows. */
const ROW_TEXT = 500;

/** A message's display row strips terminal controls from at most `ROW_TEXT` code units and marks
 *  a cut with the number not shown. `--json` carries the full, unfiltered rendered text. */
function rowText(text: string): string {
  if (text.length <= ROW_TEXT) return terminalText(text);
  let head = text.slice(0, ROW_TEXT);
  if (/[\uD800-\uDBFF]/u.test(head.at(-1)!)) head = head.slice(0, -1);
  return `${terminalText(head)}… (${text.length - head.length} text code units not shown; --json carries the whole text)`;
}
/** How long a `--dms` read waits for the roster that names DM recipients before it shows principals. */
const ROSTER_MS = 2_000;

/** One retained message as `history` reports it. `seq` is the chat stream sequence; DMs and reads
 *  mediated by the delivery daemon carry none. */
export interface HistoryItem {
  readonly seq: number | null;
  readonly id: string;
  readonly replyTo?: string;
  readonly ts: string;
  readonly channel: string | null;
  readonly to: string | null;
  readonly from: { readonly id: string; readonly name: string };
  readonly text: string;
}

/** What `cotal history` read: the newest `limit` retained messages of its selection, oldest first,
 *  then filtered by `--since`, `--from` and `--grep`. It never claims complete history: `olderRetained`
 *  says whether retained messages older than the window exist, `reachesSince` whether the window covers
 *  the `--since` range, and `retention` names the limits that remove messages and each sender whose
 *  older messages a channel has lost to them. */
export interface HistoryResult {
  readonly kind: "history";
  readonly channels: string[];
  readonly dms: boolean;
  readonly window: {
    readonly limit: number;
    readonly read: number;
    readonly olderRetained: boolean | null;
    readonly since: string | null;
    readonly reachesSince: boolean | null;
    readonly from: string | null;
    readonly grep: string | null;
  };
  readonly retention: {
    readonly perSender: number | null;
    readonly maxAgeMs: number | null;
    readonly oldestAt: string | null;
    readonly gaps: { readonly channel: string; readonly sender: string; readonly name: string | null; readonly retained: number }[];
  } | null;
  readonly replay: { readonly channel: string; readonly replay: boolean | null; readonly window: string | null }[];
  readonly denied: string[];
  readonly items: HistoryItem[];
}

/** `input` is the value as given; `text` is the sequence, or the time it resolved to as ISO. */
type Since = { kind: "seq"; seq: number; text: string; input: string } | { kind: "time"; ms: number; text: string; input: string };

const usage = (message: string): CommandFailure => new CommandFailure("refused", "USAGE_INVALID", message);

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) throw usage(`--limit takes a positive whole number this client can represent without rounding, not "${raw}"`);
  return n;
}

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function parseSince(raw: string | undefined, now: number): Since | undefined {
  if (raw === undefined) return undefined;
  if (/^\d+$/.test(raw)) {
    const seq = Number(raw);
    if (!Number.isSafeInteger(seq)) throw usage("--since sequence must be a whole number this client can represent without rounding");
    return { kind: "seq", seq, text: raw, input: raw };
  }
  const age = /^(\d+)([smhd])$/.exec(raw);
  if (age) {
    const at = new Date(now - Number(age[1]) * UNIT_MS[age[2]!]!);
    if (!Number.isFinite(at.getTime())) throw usage("--since age is outside the supported date range");
    return { kind: "time", ms: at.getTime(), text: at.toISOString(), input: raw };
  }
  // A bare date is local midnight, as a date-time without an offset is local time. ECMAScript reads a
  // bare date as UTC, so east of UTC it dropped the first hours of the day.
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (day) {
    const [year, month, date] = [Number(day[1]), Number(day[2]) - 1, Number(day[3])];
    const at = new Date(0);
    at.setFullYear(year, month, date);
    at.setHours(0, 0, 0, 0);
    if (at.getFullYear() !== year || at.getMonth() !== month || at.getDate() !== date) throw usage(`--since ${raw} is not a calendar date`);
    return { kind: "time", ms: at.getTime(), text: at.toISOString(), input: raw };
  }
  // An ISO 8601 date and time only: Date.parse also reads forms such as "-5" or "1/2/3", and V8 rolls
  // overflowed calendar dates such as 2026-02-30 forward into the next month instead of rejecting them.
  const dt = /^(\d{4})-(\d{2})-(\d{2})[T ]\d{2}:\d{2}/.exec(raw);
  if (dt) {
    const [year, month, date] = [Number(dt[1]), Number(dt[2]) - 1, Number(dt[3])];
    const cal = new Date(0);
    cal.setUTCFullYear(year, month, date);
    if (cal.getUTCFullYear() !== year || cal.getUTCMonth() !== month || cal.getUTCDate() !== date)
      throw usage(`--since ${raw.slice(0, 10)} is not a calendar date`);
    const at = Date.parse(raw);
    if (Number.isFinite(at)) return { kind: "time", ms: at, text: new Date(at).toISOString(), input: raw };
  }
  throw usage(`--since takes a time (ISO 8601, or an age such as 30m, 2h, 1d) or a chat stream sequence, not "${raw}"`);
}

/** The name a history row shows. A blank payload name is not a sender. */
export function historySender(name: string, id: string): string {
  return name.trim() ? name : id;
}

function itemOf(msg: CotalMessage, where: { seq?: number; channel?: string }): HistoryItem {
  return {
    seq: where.seq ?? null,
    id: msg.id,
    ...(typeof msg.replyTo === "string" ? { replyTo: msg.replyTo } : {}),
    ts: new Date(msg.ts).toISOString(),
    channel: where.channel ?? msg.channel ?? null,
    to: msg.to ?? null,
    from: { id: msg.from.id, name: msg.from.name },
    text: partsToText(msg.parts),
  };
}

function historyGrepText(text: string): string {
  // Greek capital sigma lowercases to final sigma at the end of a word.
  return text.toLowerCase().replaceAll("ς", "σ");
}

/** The window filters: `--since` against the sequence or time, `--from` against the sender's name or
 *  id, `--grep` against the text. */
function keep(item: HistoryItem, since: Since | undefined, from: string | undefined, grep: string | undefined): boolean {
  if (since?.kind === "seq" && (item.seq === null || item.seq <= since.seq)) return false;
  if (since?.kind === "time" && Date.parse(item.ts) <= since.ms) return false;
  if (from !== undefined && item.from.name !== from && item.from.id !== from) return false;
  if (grep !== undefined && !historyGrepText(item.text).includes(historyGrepText(grep))) return false;
  return true;
}

const denial = (e: unknown): boolean => /permission|not authori[sz]ed|read acl|may not read/i.test(e instanceof Error ? e.message : String(e));

type RoutingMode = ReturnType<CotalEndpoint["channelRoutingMode"]>;
const reserved = (channel: string) => channel === PLUGIN_CHANNEL_ROOT || channel.startsWith(`${PLUGIN_CHANNEL_ROOT}.`);

/** How a raw credential reads channel history, from the grants it carries. One that holds the bare
 *  multi-filter consumer create, as the observer and admin profiles do, reads across channels and
 *  gets `undefined`. An agent's reads one channel at a time through its own
 *  `chathist_<owner>-<actor>-<uid>` consumer: that lifecycle UID, and the channels the create grant
 *  names. One that may create no chat consumer at all reads no channel: no UID, and no channels. Any
 *  other shape, and a user bearer, gets `undefined`; a bearer's own lifecycle comes with the
 *  connection. */
function credentialReader(conn: Connection, mode?: RoutingMode): { lifecycleUid: string | undefined; channels: string[] } | undefined {
  if (conn.creds === undefined || conn.bearer !== undefined) return undefined;
  const allow = credsClaims(conn.creds).nats?.pub?.allow ?? [];
  const create = `$JS.API.CONSUMER.CREATE.${chatStream(conn.space)}`;
  const pluginCreate = `$JS.API.CONSUMER.CREATE.${pluginChannelStream(conn.space)}`;
  if (allow.some((row) => subjectMatches(row, create))) return undefined;
  const actor = idFromCreds(conn.creds);
  let lifecycleUid: string | undefined;
  const channels: string[] = [];
  for (const row of allow) {
    const prefix = row.startsWith(`${pluginCreate}.chathist_`) ? pluginCreate : create;
    if (!row.startsWith(`${prefix}.chathist_`)) continue;
    const [name = "", ...tail] = row.slice(prefix.length + 1).split(".");
    const uid = name.slice(name.lastIndexOf("-") + 1);
    try { if (name !== chatHistDurable(DEV_OWNER, actor, uid)) continue; } catch { continue; }
    if (lifecycleUid !== undefined && lifecycleUid !== uid) return { lifecycleUid: undefined, channels: [] };
    lifecycleUid = uid;
    const subject = tail.join(".");
    const parsed = parseSubject(subject);
    if (!parsed || (parsed.kind !== "chat" && parsed.kind !== PLUGIN_CHANNEL_ROOT)) continue;
    if (reserved(parsed.rest) && (mode === undefined || (mode === "isolated") !== (parsed.kind === PLUGIN_CHANNEL_ROOT))) continue;
    const route = channelRoute(conn.space, "*", "*", parsed.rest, mode ?? "legacy");
    if (route.subject === subject && prefix === `$JS.API.CONSUMER.CREATE.${route.stream}`) channels.push(parsed.rest);
  }
  if (lifecycleUid !== undefined) return { lifecycleUid, channels };
  return allow.some((row) => row.startsWith(`${create}.`) || subjectMatches(row, `${create}.reader`)) ? undefined : { lifecycleUid, channels };
}

/** The channels a credential's history grant names, as a refusal quotes them. */
const grantedText = (channels: readonly string[]): string =>
  channels.includes(">") ? "every channel" : channels.length ? channels.map((ch) => `#${ch}`).join(", ") : "no channel";
/** A bare number that reads as a year, which `--since` still takes as a sequence. */
const yearShaped = (input: string): boolean => /^(19|20)\d\d$/.test(input);

/** Reports write a channel as `#general`, so the name may carry the `#`. */
const channelOf = (name: string): string => name.replace(/^#/, "");

/** Pure input checks run before shared target preparation or credential issuance. */
export function validateHistoryArguments(args: ParsedArgs): void {
  const values = args.values as FlagValues<typeof historyFlags>;
  presentationOf(values);
  const omitForce = "--force is not supported. Omit --force and keep the other arguments.";
  const replaceForce = "--force is not supported. Replace --force with --yes and keep the other arguments.";
  if (args.positionals[0] === "clear") {
    if (args.positionals.length !== 1) throw usage("history clear takes no channel; it clears all retained channel history in the space it targets");
    if ((["since", "limit", "from", "grep", "follow"] as const).some((flag) => values[flag] !== undefined)) throw usage("history clear accepts no read-window or follow flags; use a separate history read");
    if (HISTORY_LIMIT_FLAGS.some((flag) => values[flag] !== undefined)) throw usage("the limit flags such as --max-age belong to history limit");
    if (values.force !== undefined) throw usage(values["dry-run"] || values.yes !== undefined ? omitForce : replaceForce);
    return;
  }
  if (args.positionals[0] === "limit") {
    if (args.positionals.length !== 1) throw usage("history limit takes no channel; one limit holds for every channel in the space");
    if ((["server", "creds", "dms", "dry-run", "since", "limit", "from", "grep", "follow"] as const).some((flag) => values[flag] !== undefined)) throw usage("history limit takes only its limit flags, --yes, --space and an output flag; it reaches the broker from the space root");
    const request = historyLimitRequest(values);
    if (values.force !== undefined) throw usage(request.size > 0 && values.yes === undefined ? replaceForce : omitForce);
    return;
  }
  if (values.force !== undefined) throw usage(omitForce);
  if (HISTORY_LIMIT_FLAGS.some((flag) => values[flag] !== undefined)) throw usage("the limit flags such as --max-age belong to history limit");
  if (values.yes !== undefined || values["dry-run"] !== undefined) throw usage("--yes belongs to history clear and history limit, and --dry-run to history clear");
  if (args.positionals.length > 1) throw usage("history reads one channel at a time");
  if (args.positionals[0] !== undefined && values.dms) throw usage("name a channel or request --dms, not both");
  const problem = args.positionals[0] === undefined ? undefined : concreteChannelProblem(channelOf(args.positionals[0]));
  if (problem) throw usage(problem);
  for (const flag of ["from", "grep"] as const) {
    if (values[flag] !== undefined && !values[flag]!.trim()) throw usage(`--${flag} takes a nonempty filter`);
  }
  parseLimit(values.limit);
  const since = parseSince(values.since, Date.now());
  if (since?.kind === "seq" && values.dms) throw usage("DM history has no chat-stream sequence; use --since with a time");
}

/** `cotal history [channel]`: the newest retained messages in the selected space within the caller's
 *  read grant, or `history clear` or `history limit`. */
export async function history(args: ParsedArgs): Promise<void> {
  const v = args.values as FlagValues<typeof historyFlags>;
  const [first, ...rest] = args.positionals;
  validateHistoryArguments(args);
  if (first === "clear") return historyClear(v);
  if (first === "limit") return historyLimit(v);
  const presentation = presentationOf(v);
  if (rest.length) throw usage(`history reads one channel at a time; got ${args.positionals.length} names`);
  const channel = first === undefined ? undefined : channelOf(first);
  if (channel !== undefined && v.dms) throw usage("name a channel or pass --dms, not both: --dms adds DMs to the history of every channel");
  const now = Date.now();
  const limit = parseLimit(v.limit);
  const since = parseSince(v.since, now);
  if (since?.kind === "seq" && v.dms) throw usage("a sequence is a position in the chat stream, and DMs are another stream; give --since a time");

  let snapshotWritten = false;
  try {
    await readHistory(v, channel, limit, since, presentation, () => { snapshotWritten = true; });
  } catch (error) {
    if (!v.follow || presentation !== "json" || snapshotWritten) throw error;
    // A refusal before the snapshot still belongs to the follow protocol, not a finite read.
    const spaceRemedy = isConnectRefusal(error) ? spaceChoiceRemedy(error.cause, "history", args, args.raw) : undefined;
    const failure = isCommandFailure(error) ? error
      : isConnectRefusal(error) ? error.failure(spaceRemedy !== undefined ? () => spaceRemedy
        : error.parts?.restartRoot !== undefined ? crossFolderRemedy : hasMovedStackRemedy(error.cause) ? displayRemedy : undefined)
      : isMeshRegistryError(error) ? registryFailure(error)
      : new CommandFailure("unknown", "OPERATION_UNKNOWN", error instanceof Error ? error.message : String(error));
    recordTelemetryFailure(failure.outcome, failure.code, error);
    exitAfterStreamSetupFailure(historySetupFailureRecords(args, failure), exitCode(failure.outcome, failure.code));
  }
}

/** A named channel's refusal names the space, the channel and the credential's grant. Telemetry gets
 *  fixed text instead; the local refusal keeps every word. */
function channelRefusal(telemetryText: string, failure: CommandFailure): CommandFailure {
  recordTelemetryError(telemetryText);
  return failure;
}

async function readHistory(v: FlagValues<typeof historyFlags>, channel: string | undefined, limit: number, since: Since | undefined, presentation: ReturnType<typeof presentationOf>, markSnapshot: () => void): Promise<void> {
  const conn = await connectOrThrow(v, v.dms ? "admin" : "observer");
  const target = { space: conn.space, channel: channel ?? null, dms: Boolean(v.dms) };
  recordOperationSpace(conn.space);
  const errors: string[] = [];
  const reader = credentialReader(conn);
  let connected = false;
  const ep = new CotalEndpoint({
    space: conn.space,
    servers: conn.server,
    ...endpointAuth(conn),
    ...(conn.mode === "user" ? { lifecycleUid: conn.epCaller?.uid } : reader?.lifecycleUid ? { lifecycleUid: reader.lifecycleUid } : {}),
    channels: [],
    consume: false,
    readChannelRoutingProjection: true,
    registerPresence: false,
    omitFromLiveMembership: true,
    onConnection: () => { connected = true; },
    // A DM carries only its recipient's principal, so the roster names a recipient that sent nothing.
    watchPresence: Boolean(v.dms),
    card: { name: "history", kind: "endpoint" },
  });
  ep.on("error", (e: Error) => errors.push(e.message));
  try {
    await ep.start();
  } catch (e) {
    await ep.stop().catch(() => {});
    const missing = await missingStreams(conn, e);
    if (missing) throw missing;
    const ended = connected ? undefined : dialEnded(e);
    if (ended)
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `the history reader's broker connection ${ended}`, {
        target, cause: e, remedy: "Check the broker connection, then retry.",
      });
    throw e;
  }
  let stopping = false;
  try {
    // A follow taps before it reads, so nothing sent between the read and the tap is lost; the
    // snapshot and the live feed are reconciled by message id.
    const mode = ep.channelRoutingMode();
    if (channel !== undefined && reserved(channel)) {
      if (mode === undefined) throw new CommandFailure("refused", "PERMISSION_DENIED", "the channel route is unknown", { target });
      if (mode === "isolated" && since?.kind === "seq") throw usage("a chat stream sequence cannot select plugin history; give --since a time");
    }
    const live = v.follow ? openLive(ep, conn, channel, Boolean(v.dms), credentialReader(conn, mode)?.channels, target, mode) : undefined;
    const { result, warnings } = await readWindow(ep, conn, { channel, dms: Boolean(v.dms), limit, since, from: v.from, grep: v.grep, target }, mode).catch((e: unknown) => {
      if (e instanceof CommandFailure) throw e;
      if (e instanceof TimeoutError)
        throw new CommandFailure("failed", "OPERATION_FAILED", "the history read timed out after connecting to the broker", {
          target, cause: e, remedy: "Check the broker connection, then retry.",
        });
      throw new CommandFailure("failed", "OPERATION_FAILED", `history could not be read: ${e instanceof Error ? e.message : String(e)}`, { target });
    });
    // Damage the space's broker on this machine logged since it started is named. A broker whose log
    // is not on this machine is not checked.
    const damage = conn.root ? brokerStoreWrite(conn.root, conn.space, conn.server) : undefined;
    if (damage?.state === "damaged") warnings.push({ code: "STORE_DAMAGE_LOGGED", target, message: storeDamageNotice(damage) });
    // A channel the space lacks was read in full, and the stream was read as the broker serves it;
    // only the other warnings name a part not read.
    const unread = warnings.filter((w) => w.code !== "CHANNEL_NOT_FOUND" && w.code !== "STORE_DAMAGE_LOGGED").length;
    const partial = unread
      ? { message: `history could not read ${unread === 1 ? "one part" : `${unread} parts`} of what it reports; the warnings name ${unread === 1 ? "it" : "each"}` }
      : undefined;
    const completeness = partial ? "partial" : "complete";
    if (v.dms) await ep.waitForPresenceSnapshot(ROSTER_MS);
    live?.checkTap();
    const names = new Map(ep.getRoster().filter((p) => p.card.name.trim()).map((p) => [p.card.id, p.card.name] as const));
    for (const item of result.items) if (item.from.name.trim()) names.set(item.from.id, item.from.name);
    if (live && presentation === "json") {
      // A follow's snapshot is its first record, and the exit says what `writeResult` would have.
      writeStreamRecord(streamRecord("history", "snapshot", target, { ...result, completeness, warnings }));
      markSnapshot();
      process.exitCode = partial ? exitCode("partial", "OPERATION_PARTIAL") : exitCode("ok");
    } else {
      writeResult(presentation, { command: "history", target, result, completeness, warnings, ...(partial ? { partial } : {}) }, (r) => historyView(r, conn.space, names, since, live !== undefined));
    }
    if (!live) return;
    await live.follow(result.items, (item) => keep(item, since?.kind === "time" ? since : undefined, v.from, v.grep), presentation, target, names, () => stopping);
  } finally {
    stopping = true;
    await ep.stop().catch(() => {});
  }
}

interface WindowRequest {
  readonly channel: string | undefined;
  readonly dms: boolean;
  readonly limit: number;
  readonly since: Since | undefined;
  readonly from: string | undefined;
  readonly grep: string | undefined;
  readonly target: unknown;
}

/** The refusals a window takes from who is asking and what cursor it carries, before anything is
 *  read. Each names the grant the identity does not hold, rather than the read that would fail. */
function refuseUnreadableWindow(req: WindowRequest, who: { user: boolean; reader: boolean; namedPlugin: boolean }): void {
  if (who.namedPlugin && !who.user && !who.reader)
    throw new CommandFailure("refused", "PERMISSION_DENIED", "this credential has no scoped plugin history reader", { target: req.target });
  if (who.user && req.dms)
    throw new CommandFailure("refused", "PERMISSION_DENIED", "DM history is readable only with the space signer's audit credential; a user-auth identity holds no DM read grant", { target: req.target });
  if (who.reader && req.dms)
    throw new CommandFailure("refused", "PERMISSION_DENIED", "DM history is readable only with the space signer's audit credential; this credential holds no DM read grant", { target: req.target });
  if (who.user && req.since?.kind === "seq")
    throw new CommandFailure("refused", "UNSUPPORTED", "stream-sequence cursors are not supported for user-auth history; give --since a time", { target: req.target });
  if (who.reader && req.since?.kind === "seq")
    throw new CommandFailure("refused", "UNSUPPORTED", "stream-sequence cursors are not supported for a credential that reads one channel at a time; give --since a time", { target: req.target });
}

/** The channel list with its retained counts. A named channel needs it only for the count, so a
 *  failure there is a part not read; reading every channel needs it to know what to read. */
async function listRetainedChannels(
  ep: CotalEndpoint, conn: Connection, req: WindowRequest,
  who: { mode?: RoutingMode; isolated: boolean; user: boolean; reader: boolean; namedPlugin: boolean },
  warnings: OutputWarning[],
): Promise<{ channel: string; messages: number }[] | undefined> {
  if (who.namedPlugin) return undefined;
  try {
    return (await ep.listChannels()).filter(({ channel }) => {
      if (!reserved(channel)) return true;
      if (who.mode === "legacy") return true;
      return who.isolated && (who.user || who.reader) && isConcreteChannel(channel);
    });
  } catch (e) {
    if (req.channel === undefined) {
      if (denial(e)) throw new CommandFailure("refused", "PERMISSION_DENIED", `this identity may not list the channels of ${conn.space}: ${(e as Error).message}`, { target: req.target });
      throw e;
    }
    warnings.push({ code: "CHANNELS_UNREAD", target: req.target, message: `the channel list could not be read, so its retained count is unknown: ${(e as Error).message}` });
    return undefined;
  }
}

export async function readWindow(ep: CotalEndpoint, conn: Connection, req: WindowRequest, mode?: RoutingMode): Promise<{ result: HistoryResult; warnings: OutputWarning[] }> {
  const warnings: OutputWarning[] = [];
  const user = conn.mode === "user";
  const isolated = mode === "isolated";
  const namedPlugin = isolated && req.channel !== undefined && reserved(req.channel);
  // A credential that reads one channel at a time reads as a user-auth identity does.
  const reader = user ? undefined : credentialReader(conn, mode);
  refuseUnreadableWindow(req, { user, reader: !!reader, namedPlugin });

  const listed = await listRetainedChannels(ep, conn, req, { mode, isolated, user, reader: !!reader, namedPlugin }, warnings);
  let channels = req.channel !== undefined ? [req.channel] : (listed ?? []).map((row) => row.channel);

  let read: HistoryItem[] = [];
  let olderRetained: boolean | null = null;
  let previousSeq: number | undefined;
  const denied: string[] = [];
  if (!user && !reader) {
    let rows: { channel: string; seq: number; msg: CotalMessage }[];
    try {
      // One extra matching post locates the boundary even when other channels interleave.
      const limit = req.since?.kind === "seq" ? Math.min(req.limit + 1, Number.MAX_SAFE_INTEGER) : req.limit;
      const filter = req.channel === undefined && conn.creds && !conn.bearer ? namedHistoryFilter(conn.space, credsClaims(conn.creds)) : undefined;
      if (filter) {
        const named = channels.filter(filter);
        if (channels.length && !named.length) throw new CommandFailure("refused", "PERMISSION_DENIED", "this credential has no usable named history grant for the listed channels", { target: req.target });
        if (named.length < channels.length) warnings.push({ code: "CHANNELS_DENIED", target: req.target, message: "channel history is limited to the channels this credential's reader grants cover" });
        channels = named;
      }
      rows = await ep.multiChannelHistory(channels, filter ? { limit, batch: 1 } : { limit });
    } catch (e) {
      if (denial(e)) throw new CommandFailure("refused", "PERMISSION_DENIED", `this identity may not read ${req.channel ? `#${req.channel}` : "channel history"} in ${conn.space}: ${(e as Error).message}`, { target: req.target });
      if (/wildcard|not a valid channel|channel name/i.test((e as Error).message)) throw usage((e as Error).message);
      throw e;
    }
    if (rows.length > req.limit) previousSeq = rows.shift()?.seq;
    read = rows.map((row) => itemOf(row.msg, { seq: row.seq, channel: row.channel }));
    const retained = listed ? listed.filter((row) => channels.includes(row.channel)).reduce((sum, row) => sum + row.messages, 0) : undefined;
    olderRetained = previousSeq !== undefined ? true : retained === undefined ? null : retained > read.length;
    if (req.dms) {
      const dmLimit = Math.min(req.limit + 1, Number.MAX_SAFE_INTEGER);
      const dms = await ep.dmHistory({ limit: dmLimit, throwOnDenied: true }).catch((e: unknown) => {
        if (!denial(e)) throw e;
        warnings.push({ code: "DM_STREAM_UNREAD", target: req.target, message: `direct-message history could not be read: ${(e as Error).message}` });
        return undefined;
      });
      if (dms !== undefined) {
        const direct = dms.slice(-req.limit).map((msg) => itemOf(msg, {})).sort((a, b) => a.ts.localeCompare(b.ts));
        if (dms.length > req.limit || read.length + direct.length > req.limit) olderRetained = true;
        // Channel rows arrive in broker sequence order. Compare timestamps only between streams.
        const merged: HistoryItem[] = [];
        while (merged.length < req.limit && (read.length || direct.length)) {
          const chat = read.at(-1);
          const dm = direct.at(-1);
          merged.push(!dm || (chat && chat.ts.localeCompare(dm.ts) > 0) ? read.pop()! : direct.pop()!);
        }
        read = merged.reverse();
        // An absent stream reads as no messages. That is a missing read, not an empty history.
        try {
          if (!(await ep.dmStreamPresent()))
            warnings.push({ code: "DM_STREAM_ABSENT", target: req.target, message: `the direct-message stream of ${conn.space} is not on its broker, so direct messages are not shown` });
        } catch (e) {
          warnings.push({ code: "DM_STREAM_UNREAD", target: req.target, message: `the direct-message stream could not be read, so whether it is present is unknown: ${(e as Error).message}` });
        }
      }
    }
  } else {
    // Use this connection's broker-confined channel grant, not the delivery ACL mirror that human
    // CLI actors do not enroll in. One budget covers the whole serial channel walk.
    const signal = AbortSignal.timeout(30_000);
    const checkRoute = (ch: string) => {
      if (reserved(ch) && (mode === undefined || mode !== ep.channelRoutingMode()))
        throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the channel route changed while reading history", { target: req.target });
    };
    let incomplete = false;
    for (const ch of channels) {
      // A credential whose own grant leaves the channel out is told what it does grant, unread.
      if (reader && !channelInAllow(reader.channels, ch, isolated)) {
        if (namedPlugin)
          throw channelRefusal("the credential may not read the requested channel", new CommandFailure("refused", "PERMISSION_DENIED", `this credential may not read #${ch} in ${conn.space}`, { target: req.target }));
        if (req.channel !== undefined)
          throw channelRefusal("the credential may not read the requested channel", new CommandFailure("refused", "PERMISSION_DENIED", `this credential may not read #${ch} in ${conn.space}: its history grant is ${grantedText(reader.channels)}`, { target: req.target, remedy: `read a channel it grants, or mint one that reads #${ch} with \`cotal auth mint <label> --space ${conn.space} --allow-subscribe ${ch} --out <file>\`` }));
        denied.push(ch);
        continue;
      }
      try {
        checkRoute(ch);
        const page = await ep.channelHistoryPage(ch, { limit: req.limit, signal });
        checkRoute(ch);
        read.push(...page.items.map((msg) => itemOf(msg, { channel: ch })));
        if (!page.complete) incomplete = true;
      } catch (e) {
        if (req.channel !== undefined) {
          if (denial(e)) throw channelRefusal("the identity may not read the requested channel", new CommandFailure("refused", "PERMISSION_DENIED", `this identity may not read #${ch} in ${conn.space}: ${(e as Error).message}`, { target: req.target }));
          throw e;
        }
        if (denial(e)) denied.push(ch);
        else warnings.push({ code: "CHANNEL_UNREAD", target: { space: conn.space, channel: ch }, message: `#${ch} could not be read: ${(e as Error).message}` });
      }
    }
    if (denied.length)
      warnings.push({ code: "CHANNELS_DENIED", target: req.target, message: `this identity may not read ${denied.length === 1 ? "one channel" : `${denied.length} channels`} (${denied.map((ch) => `#${ch}`).join(", ")}), so their messages are not shown${reader ? `; its history grant is ${grantedText(reader.channels)}` : ""}` });
    read.sort((a, b) => a.ts.localeCompare(b.ts));
    olderRetained = incomplete || read.length > req.limit;
    read = read.slice(-req.limit);
  }

  let retention: HistoryResult["retention"] = null;
  let chat: boolean | undefined;
  let lastSeq: number | undefined;
  if (!namedPlugin) try {
    const held = await ep.chatRetention();
    chat = held.stream;
    lastSeq = held.lastSeq;
    const names = new Map(read.filter((item) => item.from.name.trim()).map((item) => [item.from.id, item.from.name]));
    retention = {
      perSender: held.perSender,
      maxAgeMs: held.maxAgeMs,
      oldestAt: held.oldestAt,
      gaps: held.perSender === null
        ? []
        : held.senders
            .filter((s) => channels.includes(s.channel) && s.messages >= held.perSender!)
            .map((s) => ({ channel: s.channel, sender: s.sender, name: names.get(s.sender) ?? null, retained: s.messages })),
    };
  } catch (e) {
    warnings.push({ code: "RETENTION_UNREAD", target: req.target, message: `the chat stream's retention could not be read, so gaps it left are unknown: ${(e as Error).message}` });
  }

  // A missing chat stream means channel history is gone. Direct messages are on their own stream.
  // A --dms read that already holds one must keep it: refusing here discards that message and tells
  // the operator to create every stream again, empty, which deletes the direct messages still stored.
  if (chat === false && spaceStreamsExpected(conn.space, conn.mode)) {
    const keptDirect = req.dms && read.some((item) => item.channel === null);
    if (!keptDirect) throw streamsAbsent(conn);
    warnings.push({
      code: "CHAT_STREAM_ABSENT",
      target: req.target,
      message: `the chat stream of ${conn.space} is not on its broker, so channel history is not shown. Direct messages that are still stored are included`,
    });
  }
  // A sequence need not exist to be a cutoff. A likely mistyped calendar year still gets its hint.
  if (req.since?.kind === "seq" && lastSeq !== undefined && req.since.seq > lastSeq && yearShaped(req.since.input))
    throw new CommandFailure("refused", "USAGE_INVALID", `--since ${req.since.input} is past the chat stream's newest sequence, ${lastSeq}, so it names no message`, { target: req.target, remedy: `give a sequence up to ${lastSeq}, or write a date in full, such as ${req.since.input}-01-01` });

  // Each channel's replay policy, read from the registry: the endpoint's watch cache may not have
  // caught up this soon after start.
  const policies = await Promise.all(
    channels.map(async (ch) => {
      try {
        return { channel: ch, ...(await ep.channelReplayPolicy(ch)) };
      } catch (e) {
        warnings.push({ code: "REPLAY_UNREAD", target: { space: conn.space, channel: ch }, message: `#${ch}'s replay policy could not be read: ${(e as Error).message}` });
        return { channel: ch, replay: null, window: null, registered: null };
      }
    }),
  );
  // A named channel with nothing read and no registry entry is one the space does not have. Its
  // replay row would show the space default as if it existed, so it says so and shows no policy.
  const absent = !namedPlugin && req.channel !== undefined && read.length === 0 && policies[0]?.registered === false;
  if (absent) {
    const held = (listed ?? []).filter((row) => row.messages > 0).map((row) => `#${row.channel}`);
    warnings.push({ code: "CHANNEL_NOT_FOUND", target: req.target, message: `#${req.channel} has no retained messages and no saved entry in ${conn.space}${held.length ? `; channels with retained messages: ${held.join(", ")}` : ""}` });
  }
  const replay: HistoryResult["replay"] = absent ? [] : policies.map(({ channel, replay, window }) => ({ channel, replay, window }));

  const oldest = read[0];
  const since = req.since;
  const atOrPastEnd = since?.kind === "seq" && lastSeq !== undefined && since.seq >= lastSeq;
  // Only sequence order bounds unread rows. Sender timestamps can disagree with broker order.
  const reached = since?.kind === "seq"
    && ((previousSeq !== undefined && previousSeq <= since.seq) || (oldest?.seq != null && oldest.seq <= since.seq + 1));
  const reachesSince = since === undefined ? null : atOrPastEnd || olderRetained === false || reached ? true : olderRetained === null ? null : false;
  return {
    warnings,
    result: {
      kind: "history",
      channels,
      dms: req.dms,
      window: { limit: req.limit, read: read.length, olderRetained, since: req.since?.text ?? null, reachesSince, from: req.from ?? null, grep: req.grep ?? null },
      retention,
      replay,
      denied,
      items: read.filter((item) => keep(item, req.since, req.from, req.grep)),
    },
  };
}

/** The live half of `--follow`: taps the selection's subjects and records connection gaps.
 *  A dropped connection whose credential can no longer connect ends it with that credential's refusal. */
function openLive(ep: CotalEndpoint, conn: Connection, channel: string | undefined, dms: boolean, granted: readonly string[] | undefined, target: unknown, mode: RoutingMode) {
  const queue: { item?: HistoryItem; gap?: string; error?: string; lost?: true }[] = [];
  let wake: (() => void) | undefined;
  const push = (entry: { item?: HistoryItem; gap?: string; error?: string; lost?: true }) => {
    queue.push(entry);
    wake?.();
  };
  const prefix = spacePrefix(conn.space);
  const selected = channel === undefined ? granted : [channel];
  const chatSubjects = new Set(selected === undefined ? [chatWildcard(conn.space)] :
    selected.map((ch) => channelRoute(conn.space, "*", "*", ch, mode ?? "legacy").subject));
  if (chatSubjects.size === 0)
    throw new CommandFailure("refused", "PERMISSION_DENIED", `this credential may not follow channel history in ${conn.space}: its history grant is no channel`, { target, remedy: "use a credential that grants read access to the channel you want to follow" });
  let down = false;
  const edge = (connected: boolean) => {
    if (!connected) {
      if (down) return;
      down = true;
      push({ lost: true });
      return;
    }
    if (!down) return;
    down = false;
    push({ gap: "the connection was re-established; messages sent while it was down are not shown" });
  };
  // NATS restores taps on a transport reconnect. A replacement socket reports transport up before
  // the endpoint rebinds its taps, so wait for the endpoint's bind in that case.
  let rebinding = false;
  ep.on("transport", ({ connected }: { connected: boolean }) => {
    if (!connected || !rebinding) edge(connected);
  });
  ep.on("connection", ({ connected }: { connected: boolean }) => {
    rebinding = !connected;
    edge(connected);
  });
  let tapRefusal: CommandFailure | undefined;
  ep.on("error", (e: Error) => {
    const permission = e instanceof PermissionViolationError ? e : e.cause;
    if (channel === undefined && permission instanceof PermissionViolationError && permission.operation === "subscription" && chatSubjects.has(permission.subject)) {
      tapRefusal ??= new CommandFailure("refused", "PERMISSION_DENIED", `this credential could not open the live channel feed in ${conn.space}: ${permission.message}`, { target, remedy: "name a channel this credential can read when following history" });
      wake?.();
    } else push({ error: e.message });
  });
  const receive = (subject: string, msg: CotalMessage | undefined) => {
    if (!msg) return;
    const p = parseSubject(subject);
    if (p?.kind === "chat" || p?.kind === PLUGIN_CHANNEL_ROOT) {
      if (reserved(p.rest) && ep.channelRoutingMode() !== (p.kind === "chat" ? "legacy" : "isolated")) return;
      push({ item: itemOf(msg, { channel: p.rest }) });
    } else if (p?.kind === "inst") push({ item: itemOf(msg, {}) });
  };
  for (const subject of chatSubjects) ep.tap(receive, { subject });
  if (dms) ep.tap((subject, msg) => { if (msg && parseSubject(subject)?.kind === "inst") push({ item: itemOf(msg, {}) }); }, { subject: `${prefix}.inst.>` });

  return {
    checkTap() { if (tapRefusal) throw tapRefusal; },
    async follow(snapshot: HistoryItem[], match: (item: HistoryItem) => boolean, presentation: "json" | "rich" | "plain", target: unknown, names: Map<string, string>, stopped: () => boolean): Promise<void> {
      const seen = new Set(snapshot.map((item) => item.id).filter((id) => id !== ""));
      const remember = (id: string) => {
        if (!id) return;
        seen.add(id);
        if (seen.size > SEEN_IDS) seen.delete(seen.values().next().value!);
      };
      const end = new Promise<string>((resolve) => {
        process.once("SIGINT", () => resolve("interrupted"));
        process.once("SIGTERM", () => resolve("terminated"));
      });
      let ended: string | undefined;
      void end.then((reason) => {
        ended = reason;
        wake?.();
      });
      const line = (cell: Cell) => {
        const scoped = typeof cell === "string" ? `[${conn.space}] ${cell}` : { ...cell, text: `[${conn.space}] ${cell.text}` };
        process.stdout.write(`${renderReport({ sections: [{ blocks: [{ kind: "lines", lines: [scoped] }] }] }, presentation === "rich" ? "rich" : "plain", process.stdout)}\n`);
      };
      let refusal: ConnectRefusal | undefined;
      // While the connection is down, one line says so and the raw failures that follow are not shown.
      let outage = false;
      for (;;) {
        while (queue.length) {
          const entry = queue.shift()!;
          // A failure on the feed or a dropped connection ends the follow once its credential can no
          // longer connect, before that failure is shown.
          if (entry.lost || entry.error) refusal = await credentialEnded(conn);
          if (refusal) break;
          if (entry.lost) {
            if (outage) continue;
            outage = true;
            const lost = `the connection to ${brokerAddressForDisplay(conn.server) ?? "the broker"} was lost; re-establishing it`;
            if (presentation === "json") writeStreamRecord(streamRecord("history", "error", target, { code: "TARGET_UNAVAILABLE", message: lost }));
            else line({ text: lost, tone: "waiting" });
          } else if (entry.item) {
            if (seen.has(entry.item.id) || !match(entry.item)) continue;
            remember(entry.item.id);
            if (entry.item.from.name.trim()) names.set(entry.item.from.id, entry.item.from.name);
            // The live feed is the broker's delivery, which carries no stream sequence, so an event has
            // no `seq`. The snapshot's items carry theirs.
            const { seq: _seq, ...event } = entry.item;
            if (presentation === "json") writeStreamRecord(streamRecord("history", "event", target, event));
            else line(followLine(entry.item));
          } else if (entry.gap) {
            outage = false;
            if (presentation === "json") writeStreamRecord(streamRecord("history", "gap", target, { reason: entry.gap }));
            else line({ text: `gap: ${entry.gap}`, tone: "waiting" });
          } else if (entry.error && !outage) {
            if (presentation === "json") writeStreamRecord(streamRecord("history", "error", target, { code: "OPERATION_FAILED", message: entry.error }));
            else process.stderr.write(`${c.red(oneLine(`[${conn.space}] ! ${entry.error}`))}\n`);
          }
        }
        if (refusal || tapRefusal || ended || stopped()) break;
        await new Promise<void>((resolve) => (wake = resolve));
        wake = undefined;
      }
      const failure = refusal?.failure() ?? tapRefusal;
      if (failure && presentation !== "json") throw failure;
      if (failure) {
        writeStreamRecord(streamRecord("history", "error", target, { code: failure.code, message: failure.message, ...(failure.remedy === undefined ? {} : { remedy: failure.remedy }) }));
        process.exitCode = exitCode(failure.outcome, failure.code);
      }
      if (presentation === "json") writeStreamRecord(streamRecord("history", "end", target, { reason: failure ? "refused" : ended ?? "stopped" }));
      if (!failure && ended) {
        process.exitCode = ended === "interrupted" ? 130 : 143;
        recordTelemetryError(ended === "interrupted" ? "history follow ended after SIGINT" : "history follow ended after SIGTERM");
      }
    },
  };
}

/** A DM row shows its recipient's name when the roster or a message read so far from that principal
 *  carries one that is not only whitespace, else the principal. */
export function where(item: HistoryItem, names: ReadonlyMap<string, string>): string {
  if (item.channel !== null) return `#${item.channel}`;
  const named = item.to === null ? undefined : names.get(item.to);
  return `DM to ${named && named.trim() ? named : item.to ?? "?"}`;
}

/** A followed message, in the line `watch --plain` writes after its `[space]` prefix. */
export function followLine(item: HistoryItem): string {
  return scriptLine(item.ts, historySender(item.from.name, item.from.id), item.channel !== null ? `#${item.channel}` : `DM to ${item.to ?? "not attributed"}`, item.text);
}

function historyView(r: HistoryResult, space: string, names: ReadonlyMap<string, string>, since: Since | undefined, follow = false): Report {
  const scope = r.channels.length === 1 && !r.dms ? `#${r.channels[0]}` : r.dms ? "every channel and DMs" : "every channel";
  const notes: Cell[] = [];
  const filtered = r.window.since !== null || r.window.from !== null || r.window.grep !== null;
  notes.push({ text: `${r.items.length} ${r.items.length === 1 ? "message" : "messages"}${filtered ? ` of the ${r.window.read} read` : ""}: the newest retained in ${scope} of ${space}, up to --limit ${r.window.limit}`, tone: "hint" });
  if (since?.kind === "time") {
    const at = new Date(since.ms);
    notes.push({ text: `--since ${since.input} is ${at.toLocaleDateString()} ${at.toLocaleTimeString()} local time (${since.text}); only messages after it are shown`, tone: "hint" });
  }
  // A bare number is a sequence, so a year such as 2026 reads as one; the note says how it was read.
  if (since?.kind === "seq")
    notes.push({ text: `--since ${since.input} is chat stream sequence ${since.seq}; only messages after it are shown${yearShaped(since.input) ? `. For a date, write it in full, such as ${since.input}-01-01` : ""}`, tone: "hint" });
  if (r.window.olderRetained === true) notes.push({ text: "older retained messages are not shown; raise --limit to read further back", tone: "hint" });
  // The filters run on the messages read, so a sender or text found only further back is not found.
  const filters = [r.window.from !== null ? `--from ${r.window.from}` : null, r.window.grep !== null ? `--grep ${r.window.grep}` : null].filter((flag) => flag !== null);
  if (filters.length && r.window.olderRetained !== false) notes.push({ text: `${filters.join(" and ")} searched only the ${r.window.read} read; older retained messages were not searched`, tone: "hint" });
  if (r.window.olderRetained === null) notes.push({ text: "whether older retained messages exist is unknown", tone: "waiting" });
  if (r.window.reachesSince === false) notes.push({ text: since?.kind === "time"
    ? `the window may omit retained messages after --since ${r.window.since}; sender timestamps can differ from storage order`
    : `the window does not reach back to --since ${r.window.since}; messages between them are not shown`, tone: "waiting" });
  if (r.retention) {
    const limits = [r.retention.perSender !== null ? `${r.retention.perSender} per sender on each channel` : null, r.retention.maxAgeMs !== null ? `posts older than ${formatChatAge(r.retention.maxAgeMs)} expire` : null].filter(Boolean);
    notes.push({ text: `retention: ${limits.length ? limits.join(", ") : "no limit set"}; history is what remains, not every message sent`, tone: "hint" });
    if (r.retention.oldestAt !== null) notes.push({ text: `the oldest post the chat stream still holds is from ${shownTime(r.retention.oldestAt)}; posts sent before it are gone`, tone: "hint" });
    // A sender at the limit may have posted exactly that many, so the gap is possible, not proven.
    for (const gap of r.retention.gaps)
      notes.push({ text: `gap: #${gap.channel} holds ${gap.retained} from ${gap.name ?? gap.sender}, the per-sender limit, so their older messages there may be gone`, tone: "waiting" });
  }
  if (r.dms) notes.push({ text: "DM retention gaps are not reported", tone: "hint" });
  for (const row of r.replay) notes.push({ text: `#${row.channel} replay to new members: ${row.replay === null ? "unknown" : row.replay ? `on${row.window ? ` (${row.window})` : ""}` : "off"}`, tone: "hint" });
  for (const ch of r.denied) notes.push({ text: `#${ch}: not readable by this identity`, tone: "failed" });
  return {
    sections: [
      {
        blocks: [
          // A follow prints the window as the lines its live messages use.
          ...(follow && r.items.length ? [{ kind: "lines" as const, lines: r.items.map((item) => `[${space}] ${followLine(item)}`) }] : []),
          ...(!follow && r.items.length
            ? [{
                kind: "table" as const,
                columns: [{ key: "ts", label: "TIME" }, { key: "where", label: "WHERE" }, { key: "from", label: "FROM" }, { key: "text", label: "MESSAGE" }],
                rows: r.items.map((item) => ({ ts: shownTime(item.ts), where: where(item, names), from: historySender(item.from.name, item.from.id), text: rowText(item.text) })),
              }]
            : []),
          { kind: "lines" as const, lines: notes },
        ],
      },
    ],
  };
}
