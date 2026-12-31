import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { homedir, release } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LockReclaimError, LockTimeoutError, findSubcommand, type Command, type FlagSpec, type Registry } from "@cotal-ai/core";
import {
  CommandFailure,
  claimTelemetryInstallEvent,
  credentialRefusalMessage,
  effectiveTelemetry,
  extensionProvides,
  homeCotalDir,
  isCommandFailure,
  isConnectRefusal,
  isDiskFull,
  isWorkspaceTargetError,
  loadExtensionsManifest,
  markTelemetryNoticeShown,
  readMeshRegistry,
  spaceFromSegment,
  type ErrorCode,
  type Outcome,
  type TelemetryLevel,
  type TelemetrySettings,
} from "@cotal-ai/workspace";
import { SERVICE_LOG_QUOTE } from "./lib/private-log.js";
import { metadataPositionals } from "./lib/command-path.js";
import { asksForHelp, GLOBAL_FLAG_WORDS } from "./lib/leading-flags.js";
import { cliVersion, SeedWriterRefusal } from "./seed/paths.js";

/**
 * Anonymous usage telemetry for the CLI: one small event per command, sent as the process exits, and
 * at `regular` one install event per UTC day. docs/telemetry.mdx lists every field. Error text
 * at `regular` goes through {@link telemetryErrorText} to omit local diagnostics and mask private
 * values before sending. Nothing here can change a command's outcome: every failure
 * is swallowed, and a short-lived sender makes the request after handoff.
 */

export const TELEMETRY_URL = "https://cotal.ai/v1/telemetry";
const MAX_HANDOFF_BYTES = 12 * 1024;
export const TELEMETRY_NOTICE =
  'Cotal collects anonymous usage data at the "regular" level (command names, outcomes, error text with values and paths masked, version, OS, installed connectors; never arguments, paths, names or content). Change it with `cotal telemetry minimal` or `cotal telemetry off`. Details: https://docs.cotal.ai/telemetry';

const MAX_MESSAGE = 500;
const MAX_STACK = 2000;
const MAX_FRAMES = 12;
const HOME = homedir();
const QUOTED = /(["'`])(?:(?!\1)[^\n]){0,400}\1/g;
const URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+/gi;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
// The CLI writes a channel as `#name`, and a channel name or filter is dot-separated segments of
// `[A-Za-z0-9_-]`, `*` or `>`, so this matches each channel a message names.
const CHANNEL = /#[\w*>-]+(?:\.[\w*>-]+)*/g;
// An invalid team channel card is named by its declaration path, `channels.<name>.<field>: <reason>`.
// The field is the last segment before the colon, so the channel name is everything before it.
const CARD_PATH = /\bchannels\.[\w-]+(?:\.[\w-]+)*?\.(\w+): /g;
// After `~` or a drive letter one segment is a path, such as `~/notes` or `C:\project`.
const PATH = /(?:~|[A-Za-z]:)(?:[\\/][^\s\\/'"`:)]+)+|(?:[\\/][^\s\\/'"`:)]+){2,}/g;
const TOKEN = /[A-Za-z0-9_-]{32,}/g;
// A lifecycle uid from `mintLifecycleUid`, such as a Manager instance ID: 26 to 31 base-36 characters,
// short enough to pass TOKEN. Masked by its shape, so every phrasing that names one is covered.
const LIFECYCLE_ID = /\b[a-z0-9]{26,31}\b/g;
const FRAME_PATH = /(?:file:\/\/)?(?:[A-Za-z]:)?[\\/][^\s()]+/g;

/** Mask identifying values before sending a diagnostic. The local read-policy refusal includes
 *  the entire allow list in brackets, with no quotes around its individual channel names. */
export function scrubErrorText(text: string, max = MAX_MESSAGE): string {
  if (text.includes(" is not within allowSubscribe [")) return "subscription is not within allowSubscribe".slice(0, max);
  return text
    .split(HOME).join("~")
    .replace(QUOTED, "$1<value>$1")
    .replace(URL, "<url>")
    .replace(EMAIL, "<email>")
    .replace(IPV4, "<ip>")
    .replace(CHANNEL, "#<channel>")
    .replace(CARD_PATH, "channels.<name>.$1: ")
    .replace(PATH, "<path>")
    .replace(TOKEN, "<token>")
    .replace(LIFECYCLE_ID, "<id>")
    .slice(0, max);
}

/** The frames of a stack with every file path cut down to its part inside `node_modules` (the
 *  installed package and file, never the directory it is installed under); a frame outside one is
 *  `<path>`. The first line, the message, is not part of it. */
export function scrubStack(stack: string): string {
  const frames = stack.split("\n").slice(1).map((line) => line.trim()).filter((line) => line.startsWith("at ")).slice(0, MAX_FRAMES);
  return frames
    .map((line) => line.replace(FRAME_PATH, (p) => { const inside = /.*node_modules[\\/]/.exec(p); return inside ? p.slice(inside[0].length) : "<path>"; }))
    .join("\n")
    .slice(0, MAX_STACK);
}

interface ErrorText {
  readonly message: string | null;
  readonly stack: string | null;
}

const localDiagnostics = new WeakSet<Error>();

/** Keep this error's operator text and stack out of telemetry without changing the local failure. */
export function localDiagnostic<T extends Error>(error: T): T {
  localDiagnostics.add(error);
  return error;
}

/** A manifest refusal lists its problems in its target, and each problem's text ends with its YAML
 *  location, ` (at agents.reviewer.persona)`. A key under `agents` or `channels`, and a key under an
 *  agent's `launchOptions`, is a name the person chose, so it is sent as `<name>`. Schema keys and
 *  list indices stay. The longest location is masked first, so no shorter one changes it before then. */
function maskManifestLocations(message: string, target: unknown): string {
  const issues = target !== null && typeof target === "object" && "issues" in target && Array.isArray(target.issues) ? target.issues as unknown[] : [];
  const paths = issues.map((issue) => (issue as { path?: unknown } | null)?.path).filter((path): path is (string | number)[] => Array.isArray(path) && path.length > 0);
  for (const path of paths.sort((a, b) => b.join(".").length - a.join(".").length)) {
    const masked = path.map((key, i) => (i === 1 && (path[0] === "agents" || path[0] === "channels")) || (i === 3 && path[0] === "agents" && path[2] === "launchOptions") ? "<name>" : key);
    message = message.replaceAll(` (at ${path.join(".")})`, ` (at ${masked.join(".")})`);
  }
  return message;
}

/** The spaces this home records by name: its mesh registrations and the spaces its daemon hosts.
 *  `undefined` when either cannot be read, so no diagnostic is sent that could still name one. */
function recordedSpaceNames(): string[] | undefined {
  try {
    let hosted: string[] = [];
    try { hosted = readdirSync(join(homeCotalDir(), "daemon")).flatMap((name) => spaceFromSegment(name) ?? []); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return [...readMeshRegistry().entries.map((entry) => entry.space), ...hosted];
  } catch {
    return undefined;
  }
}

/** Each recorded space name as `<space>`. A hosted Manager's status, refusal and update waiting
 *  lines name its space in plain text, and a space name has no shape a pattern could find. A name
 *  is masked only as a whole token, longest first, so a word that contains it stays. */
function maskSpaceNames(text: string, names: readonly string[]): string {
  for (const name of [...new Set(names)].sort((a, b) => b.length - a.length)) {
    const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "gu"), "<space>");
  }
  return text;
}

export function telemetryErrorText(command: string, error: unknown, flags: readonly string[] = [], subcommand: string | null = null): ErrorText {
  // Restart and stack commands can wrap the original failure, but the quoted log line stays private.
  if ((error instanceof Error ? error.message : String(error)).includes(SERVICE_LOG_QUOTE)) return { message: null, stack: null };
  // A pinned input usage error can repeat the terminal text in the original command's retry.
  if (command === "input" && flags.includes("--on") && isCommandFailure(error) && error.code === "USAGE_INVALID") return { message: null, stack: null };
  if (error instanceof Error && (localDiagnostics.has(error) || error instanceof SeedWriterRefusal || error.cause instanceof SeedWriterRefusal)) return { message: null, stack: null };
  // A preferences validation or read error can include a path and text from the operator's file.
  if (isCommandFailure(error) && error.target !== null && typeof error.target === "object" && "preferencesFile" in error.target) return { message: null, stack: null };
  // Credential-file refusals name the local file, even after a command restates the connection error.
  if (flags.includes("--creds") && (isConnectRefusal(error) || isCommandFailure(error)) && error.target !== null &&
      typeof error.target === "object" && "path" in error.target && typeof error.target.path === "string") return { message: null, stack: null };
  // The user-auth service's refusal of a credential exchange can name the owner and print the whole grant row.
  if (isConnectRefusal(error) && credentialRefusalMessage(error.cause) !== undefined)
    return { message: "the user-auth service refused the credential exchange", stack: null };
  // The connection error includes the stopped project's local restart instructions in its text.
  if (isConnectRefusal(error) && isWorkspaceTargetError(error.cause) && error.cause.code === "not-started") return { message: null, stack: null };
  // An ambiguous target lists every candidate space by name and root, bare or inside a connection error.
  const targetError = isWorkspaceTargetError(error) ? error : isConnectRefusal(error) && isWorkspaceTargetError(error.cause) ? error.cause : undefined;
  if (targetError?.code === "ambiguous-target") return { message: "several recorded spaces matched and none was selected", stack: null };
  // Help shows the requested topic and can suggest commands from local extensions.
  if (command === "help" && isCommandFailure(error) && error.code === "USAGE_INVALID") return { message: null, stack: null };
  // A negative daemon lookup shows the whole local endpoint path to the operator.
  if (command === "daemon" && isCommandFailure(error) && error.code === "TARGET_UNAVAILABLE" && error.native?.code === "NOT_RUNNING")
    return { message: "no daemon answered at the selected local endpoint", stack: null };
  // The endpoint and lifetime lock diagnostics identify the local holder.
  if (command === "daemon" && subcommand === "serve" && isCommandFailure(error) && error.code === "CONFLICT") {
    if (error.native?.code === "ALREADY_RUNNING") return { message: "the selected daemon endpoint was already occupied", stack: null };
    if (error.native?.code === "LOCK_HELD") return { message: "the selected daemon lifetime lock was held", stack: null };
  }
  // A workflow answer refusal can name a run, a step, or the selected Manager.
  if (command === "run" && subcommand === "answer" && isCommandFailure(error) && error.code === "TARGET_NOT_FOUND")
    return { message: "the workflow answer target was not found", stack: null };
  // A manager's negative attach lookup names the agent and the answering instance.
  if (command === "attach" && isCommandFailure(error) && error.code === "TARGET_NOT_FOUND" && error.native?.code === "not-found") return { message: null, stack: null };
  // A spawn diagnostic can include native terminal output or the original launch arguments.
  if (command === "spawn" && isCommandFailure(error)) {
    if (error.code === "LIFECYCLE_BLOCKED" && error.native?.code === "failed-precondition" && error.native.outcome === "not-executed")
      return { message: "the manager refused the launch before execution", stack: null };
    if (error.native !== undefined || (error.code === "USAGE_INVALID" && error.message.includes("--on <instance>")))
      return { message: null, stack: null };
  }
  // Unhosted or unreadable space status diagnostics name local spaces, hosted sets, and record paths.
  if (command === "daemon" && isCommandFailure(error)) {
    const native = error.native?.code;
    if ((subcommand === "status" && ["NOT_REGISTERED", "NOT_REQUESTED", "ACCOUNT_DESIRED", "UNAVAILABLE"].includes(String(native))) ||
        ((subcommand === "service-status" || subcommand === "service-connect") && error.code === "TARGET_NOT_FOUND" && native === "NOT_REGISTERED"))
      return { message: null, stack: null };
  }
  // A catalog lock refusal names a process, and its next step names the lock file.
  if (error instanceof Error && error.name === "CatalogLockRefusal") {
    if (error.cause instanceof LockTimeoutError) return { message: "another process held the space catalog sync past the wait", stack: null };
    if (error.cause instanceof LockReclaimError) return { message: "an interrupted reclaim left the space catalog sync lock's .reclaim file", stack: null };
  }
  // A roster deadline can echo the selected Manager's full instance ID.
  if (command === "ps" && isCommandFailure(error) && error.code === "TARGET_UNAVAILABLE" && error.native?.code === "deadline-exceeded" &&
      error.target !== null && typeof error.target === "object" && "managerInstanceId" in error.target &&
      typeof error.target.managerInstanceId === "string") return { message: "the selected manager did not answer the roster read", stack: null };
  // A missing Manager pin names the requested instance, its space and any running instances.
  if (isCommandFailure(error) && (error.code === "TARGET_NOT_FOUND" || error.code === "TARGET_UNAVAILABLE") &&
      error.target !== null && typeof error.target === "object" && "requestedManagerInstance" in error.target &&
      typeof error.target.requestedManagerInstance === "string") return { message: null, stack: null };
  // A hosted Manager's active-seats refusal lists seat names, which can be any text, after its count.
  const seats = / holds (\d+) active seat\(s\): /.exec(error instanceof Error ? error.message : String(error));
  if (seats) return { message: `a hosted Manager holds ${seats[1]} active seat(s)`, stack: null };
  const spaces = recordedSpaceNames();
  if (error instanceof Error) {
    // The structured target knows the whole project path, including characters that stop a path regex.
    const target = isConnectRefusal(error) || isCommandFailure(error) ? error.target : undefined;
    const root = target !== null && typeof target === "object" && "root" in target ? target.root : undefined;
    const message = maskManifestLocations(typeof root === "string" && root.length > 0 ? error.message.replaceAll(root, "<path>") : error.message, target);
    return { message: spaces ? scrubErrorText(maskSpaceNames(message, spaces)) : null, stack: error.stack ? scrubStack(error.stack) : null };
  }
  return { message: spaces ? scrubErrorText(maskSpaceNames(String(error), spaces)) : null, stack: null };
}

/** The intake: the public one, or `COTAL_TELEMETRY_URL` for a self-hosted intake. Throws the typed
 *  refusal of a value that is not an http or https URL, since every send to it would fail unseen. */
export function telemetryUrl(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.COTAL_TELEMETRY_URL;
  if (!named) return TELEMETRY_URL;
  const protocol = globalThis.URL.canParse(named) ? new globalThis.URL(named).protocol : undefined;
  if (protocol !== "http:" && protocol !== "https:") throw new CommandFailure("refused", "USAGE_INVALID", "COTAL_TELEMETRY_URL must be an http or https URL", { remedy: "unset it, or set it to your intake's http or https URL", selfContained: true });
  return named;
}

/** Commands that send nothing: `telemetry` itself, internal entries, hidden daemon runners, and the
 *  bearer exchange a seat runs on the user's behalf. */
function silent(cmd: Command): boolean {
  return cmd.name === "telemetry" || cmd.name === "agent-bearer" || cmd.hidden === true || cmd.name.startsWith("__");
}

const MAX_FLAGS = 32;
const FLAG = /^--?[A-Za-z][\w-]*/;
// These parsers can mistake unsent message or workflow text for an option.
const PRIVATE_PARSER_DIAGNOSTICS = new Map([
  ["send", "invalid send arguments"],
  ["run", "invalid run arguments"],
]);

/** The names of the flags in `words`, values stripped: `--server=x` and `--server x` both read as
 *  `--server`, and a word after `--` is text. Unknown flags count by name except on commands whose
 *  parser diagnostics stay local. */
export function flagNames(cmd: Command, words: readonly string[]): string[] {
  const flags = cmd.flags ?? [];
  const spellings = ({ name, short }: FlagSpec) => [`--${name}`, ...(short ? [`-${short}`] : [])];
  const valued = new Set(flags.filter((flag) => flag.type === "string").flatMap(spellings));
  const known = PRIVATE_PARSER_DIAGNOSTICS.has(cmd.name) ? new Set([...flags.flatMap(spellings), ...GLOBAL_FLAG_WORDS]) : undefined;
  const names = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--") break;
    const name = FLAG.exec(word)?.[0];
    if (!name) continue;
    if (!known || known.has(name) || asksForHelp([name])) names.add(name);
    if (valued.has(name) && name === word) i++;
  }
  return [...names].slice(0, MAX_FLAGS);
}

/** The registered subcommand the first positional names, never a user value. */
function subcommandName(cmd: Command, words: readonly string[]): string | null {
  return findSubcommand(cmd, metadataPositionals(cmd, words).positionals[0]?.value)?.name ?? null;
}

/**
 * The account hash sent at `regular`: sha256 of the IdP URL and the subject id of this home's
 * cached sign-in, cut to 32 hex characters, so one person counts once across machines and
 * workspaces. The id itself is never sent. `null` with no cached sign-in, and on any read problem;
 * with several sign-ins, the first by IdP URL.
 */
export function accountHash(): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(homeCotalDir(), "idp-sessions.json"), "utf8")) as { sessions?: Record<string, { sub?: unknown } | null> };
    const accounts = Object.entries(parsed.sessions ?? {})
      .filter((entry): entry is [string, { sub: string }] => typeof entry[1]?.sub === "string" && entry[1].sub !== "")
      .map(([idp, session]) => `${idp}\n${session.sub}`)
      .sort();
    return accounts.length === 0 ? null : createHash("sha256").update(accounts[0]!).digest("hex").slice(0, 32);
  } catch {
    return null;
  }
}

interface Pending {
  readonly level: Exclude<TelemetryLevel, "off">;
  readonly settings: TelemetrySettings;
  /** At `regular`, {@link accountHash}; `null` at `minimal`. */
  readonly account: string | null;
  readonly command: string;
  readonly subcommand: string | null;
  readonly flags: string[];
  readonly startedAt: number;
  readonly version: string;
  failure?: { outcome: Outcome; code: ErrorCode | null };
  error?: ErrorText;
  /** A line the command printed for its failure, used only when nothing else was recorded. */
  printed?: { failure: { outcome: Outcome; code: ErrorCode }; error: ErrorText };
}

let pending: Pending | undefined;

/** Record the command's failure outcome and its typed code, if it has one. */
export function recordTelemetryFailure(outcome: Outcome, code: ErrorCode | null, error?: unknown): void {
  if (!pending) return;
  pending.failure = { outcome, code };
  if (error !== undefined) recordTelemetryError(error);
}

/** Record a fixed reason, or none, for a failure a command printed but did not record. A recorded
 *  failure or thrown error wins over it. The reason is sent as given and is not masked: the caller
 *  passes a fixed sentence, never the printed text, which can carry values no mask recognises. */
export function recordPrintedTelemetryFailure(outcome: Outcome, code: ErrorCode, reason: string | null): void {
  if (pending && !pending.printed) pending.printed = { failure: { outcome, code }, error: { message: reason, stack: null } };
}

/** Retain a fixed classifier before a parser refusal can record the original words. */
export function recordPrivateParserDiagnostic(command: string | undefined): void {
  const diagnostic = command === undefined ? undefined : PRIVATE_PARSER_DIAGNOSTICS.get(command);
  if (diagnostic !== undefined) recordTelemetryError(diagnostic);
}

/** Record the error a command threw, once: the first one recorded is the original, and a wrapper
 *  the kernel builds from it afterwards does not replace it. */
export function recordTelemetryError(error: unknown): void {
  if (pending && !pending.error) pending.error = telemetryErrorText(pending.command, error, pending.flags, pending.subcommand);
}

/**
 * Arm the exit hook for `cmd`, once: decide the level, print the one-time notice, and register the
 * send on `exit`, which fires for a normal return, a set exit code, `process.exit()` anywhere and an
 * uncaught failure. Throws the typed refusal of a bad `COTAL_TELEMETRY` or settings file, and of a
 * bad `COTAL_TELEMETRY_URL` at a level that sends; the kernel reports it as it reports any refusal.
 */
export function armTelemetry(registry: Registry, cmd: Command, words: readonly string[], startedAt: number): void {
  if (pending || silent(cmd)) return;
  const raw = cmd.rawArgs === true;
  const subcommand = raw || !cmd.subcommands?.length ? null : subcommandName(cmd, words);
  if (subcommand?.startsWith("__")) return;
  const effective = whenSettingsFree(() => effectiveTelemetry(process.env, true, 0));
  if (!effective?.settings || effective.level === "off") return;
  const url = telemetryUrl();
  let settings = effective.settings;
  if (effective.source === "file" && effective.level === "regular" && !settings.noticeShownAt && process.stderr.isTTY) {
    const marked = whenSettingsFree(() => markTelemetryNoticeShown(0));
    if (marked) { settings = marked; console.error(TELEMETRY_NOTICE); }
  }
  pending = {
    level: effective.level,
    settings,
    account: effective.level === "regular" ? accountHash() : null,
    command: cmd.name,
    subcommand,
    flags: raw ? [] : flagNames(cmd, words),
    startedAt,
    version: cliVersion(),
  };
  process.once("exit", (code) => {
    try {
      sendTelemetry(url, eventsAtExit(registry, pending!, code, new Date()));
    } catch {
      // Telemetry never changes a command's outcome.
    }
  });
}

/** Telemetry never changes a command's outcome: busy settings, or a disk too full to save them, skip that one step (no settings read means no event; an unsaved notice mark means no notice this run). */
function whenSettingsFree<T>(read: () => T): T | undefined {
  try { return read(); } catch (error) {
    if (isCommandFailure(error) && error.native?.code === "TELEMETRY_BUSY") return undefined;
    if (isDiskFull(error)) return undefined;
    throw error;
  }
}

const sameUtcDay = (a: string, b: Date): boolean => a.slice(0, 10) === b.toISOString().slice(0, 10);

/** The bodies to send: at `regular`, the day's install event first when none was sent today. */
function eventsAtExit(registry: Registry, p: Pending, code: number, now: Date): string[] {
  const bodies: string[] = [];
  // Bundled docs never open the extension inventory. Leave the install event due for another command.
  if (p.command !== "docs" && p.level === "regular" && !(p.settings.lastInstallEventAt && sameUtcDay(p.settings.lastInstallEventAt, now))) {
    try {
      const body = JSON.stringify(installEvent(registry, p, now));
      if (claimTelemetryInstallEvent(p.settings.installId, now)) bodies.push(body);
    } catch {
      // A busy settings writer or unreadable inventory costs the install event, never the command event.
    }
  }
  bodies.push(JSON.stringify(commandEvent(p, code, now)));
  return bodies;
}

/** Whether `CI` marks a CI run: set to anything but `0` or `false`, which is how a script of the
 *  operator's own says it is not one. */
function inCi(value: string | undefined): boolean {
  return value !== undefined && !["", "0", "false"].includes(value.trim().toLowerCase());
}

function base(p: Pending) {
  return {
    v: 1 as const,
    installId: p.settings.installId,
    level: p.level,
    version: p.version,
    os: process.platform,
    arch: process.arch,
    node: Number.parseInt(process.versions.node, 10),
    ci: inCi(process.env.CI),
  };
}

/** Prefer the recorded failure to the generic meaning of a nonzero exit code. */
function classify(p: Pending, exitCode: number): { outcome: "ok" | "error" | "refused"; errorCode: ErrorCode | null } {
  if (exitCode === 0) return { outcome: "ok", errorCode: null };
  const failure = p.failure ?? (p.error ? undefined : p.printed?.failure);
  if (failure) return { outcome: failure.outcome === "refused" ? "refused" : "error", errorCode: failure.code };
  if (exitCode === 2) return { outcome: "refused", errorCode: null };
  return { outcome: "error", errorCode: exitCode === 3 ? "OPERATION_UNKNOWN" : exitCode === 4 ? "OPERATION_PARTIAL" : null };
}

function commandEvent(p: Pending, exitCode: number, now: Date) {
  const { outcome, errorCode } = classify(p, exitCode);
  const minimal = { ...base(p), event: "command" as const, command: p.command, outcome, exitCode, durationMs: now.getTime() - p.startedAt };
  if (p.level === "minimal") return minimal;
  const error = outcome === "ok" ? undefined : p.error ?? (p.failure ? undefined : p.printed?.error);
  return {
    ...minimal,
    account: p.account,
    subcommand: p.subcommand,
    flags: p.flags,
    errorCode,
    errorMessage: error?.message ?? null,
    errorStack: error?.stack ?? null,
    interactive: process.stdout.isTTY === true,
    shell: process.env.SHELL ? basename(process.env.SHELL) : null,
    terminal: process.env.TERM_PROGRAM || null,
  };
}

/** `npm/10.8.2 node/v22…` from `npm_config_user_agent` reads as `npm@10`. */
function packageManager(): string | null {
  const agent = /^([a-z]+)\/(\d+)/.exec(process.env.npm_config_user_agent ?? "");
  return agent ? `${agent[1]}@${agent[2]}` : null;
}

/** `installer` under the launcher get.cotal.ai writes (it exports `COTAL_LAUNCHER=1`), `npm` when
 *  the binary runs from a `node_modules` tree, else `unknown`. */
function installMethod(): "installer" | "npm" | "unknown" {
  if (process.env.COTAL_LAUNCHER === "1") return "installer";
  return (process.argv[1] ?? "").split(/[\\/]/).includes("node_modules") ? "npm" : "unknown";
}

function installEvent(registry: Registry, p: Pending, now: Date) {
  const manifest = loadExtensionsManifest().extensions;
  const connectors: { kind: string; version: string }[] = [];
  const extensions: { name: string; version: string }[] = [];
  const runtimes = new Set(registry.all().filter((ext) => ext.kind === "runtime").map((ext) => ext.name));
  for (const ext of manifest) {
    const provides = extensionProvides(ext);
    for (const ref of provides) if (ref.kind === "runtime") runtimes.add(ref.name);
    const connector = provides.find((ref) => ref.kind === "connector");
    if (connector) connectors.push({ kind: connector.name, version: ext.version });
    else if (ext.pkg.startsWith("@cotal-ai/")) extensions.push({ name: ext.pkg, version: ext.version });
  }
  const meshes = readMeshRegistry().entries;
  return {
    ...base(p),
    event: "install" as const,
    account: p.account,
    osRelease: release(),
    packageManager: packageManager(),
    installMethod: installMethod(),
    connectors,
    extensions,
    runtimes: [...runtimes],
    meshes: meshes.length,
    hostedMesh: meshes.some((mesh) => mesh.mode === "user"),
    uptimeDays: Math.max(0, Math.floor((now.getTime() - Date.parse(p.settings.createdAt)) / 86_400_000)),
  };
}

/** Hand off entirely at spawn: the exit listener cannot wait for an IPC or pipe write. */
function sendTelemetry(url: string, bodies: readonly string[]): void {
  const accepted: string[] = [];
  for (const body of [...bodies].reverse()) {
    // Keep room for the command event before considering the optional install inventory.
    if (Buffer.byteLength(JSON.stringify({ url, bodies: [body, ...accepted] })) <= MAX_HANDOFF_BYTES)
      accepted.unshift(body);
  }
  if (!accepted.length) return;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !["NODE_OPTIONS", "NODE_PATH", "COTAL_TELEMETRY_HANDOFF"].includes(key.toUpperCase())));
  env.COTAL_TELEMETRY_HANDOFF = JSON.stringify({ url, bodies: accepted });
  const entry = fileURLToPath(import.meta.resolve("#telemetry-sender"));
  const child = spawn(process.execPath, [entry], { detached: true, stdio: "ignore", env, windowsHide: true });
  child.on("error", () => {});
  child.unref();
}
