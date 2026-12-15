/**
 * A damaged update recovery record (`update-recovery.json`) must not keep the daemon from starting, make `cotal update --check` throw, or
 * make the automatic update tick log its error every 30 s, and none of them may change the record or write beside it.
 *
 * Six conditions under a private home, private config and a private daemon home, with no service unit, one per arm:
 *   control        no record
 *   valid          a valid record with no owner (the safe case, which must keep working and stay as it is)
 *   invalid-json   a record that is not JSON
 *   invalid-field  valid JSON with one unsupported field value and no owner
 *   wide           a valid record whose mode is 0644
 *   symlink        a valid record reached through a symbolic link
 * Each arm runs a real `cotal update --check --json`, starts a real `cotal daemon serve` child (held by its handle) and reads its status,
 * then stops it through the handle. The control and the two damaged arms then run `cotal update --auto` and `cotal update --notify`. The two
 * damaged arms also run `cotal update` and `cotal update --self`; the other arms do not, because
 * the code under test reads a wide or linked record as a valid one and such an update would proceed. The sandbox's npm fails at once, so a
 * command that is not refused cannot install anything; that was not shown by a run. Two more runs start a healthy daemon and damage the record
 * under it: one waits across two ticks of the automatic updater, and one first starts a live update owner (a child that holds the real closure
 * lock and names itself in a valid record), so the daemon observes a live owner and its recovery timer reads the record while the owner is live.
 * Two runs put a damaged attempt file beside the record, at daemon start and under a running daemon across the ticks, each with a control whose
 * record is absent and whose attempt file the daemon sets aside (that is what shows the start or a tick ran its repair). One run puts a stale
 * Linux custody receipt beside a damaged record and runs `cotal update`. The last section reads the record in this process through the strict
 * and the tolerant reader, case by case.
 *
 * What a fixed `--check` shows on a damaged record: one envelope on stdout; the exit code and outcome of the control's; and one entry in
 * `warnings` whose message is the sentence below and nothing else. No error text from the parser and no line telling a person to run
 * `cotal update` appears in the output of the update command or the daemon.
 *
 * Graded, and printed per arm as closed labels only (never an error text, a path or a line a child printed):
 *   daemon-starts            the daemon reached "ready"
 *   check-envelope           stdout is one JSON envelope whose outcome is a known word, and it is not a refusal
 *   check-same-as-control    the same exit code and the same outcome as the control's
 *   record-warnings          how many warnings carry exactly the sentence (graded: one on a damaged arm)
 *   in-place-after-check     the record is at its own name, byte for byte, after the update command
 *   in-place-after-startup   the same, after the daemon's start (whether or not it reached "ready")
 *   raw-parser-text          the output of either child matches the parser's own error text
 *   command-lines            the number of lines that name `cotal update` (graded: none)
 *   tick-error-lines         how many updater error lines the daemon wrote across two ticks
 *   daemon-alive-after-5s    the daemon with a live owner is still running 5 s after the record was damaged (the cell does not assert why not)
 *   status-paused            the daemon's status has automatic updates off and the one sentence as its last result
 *   status-next-attempt      the daemon's status advertises a next attempt (graded: none, and only when the control's status advertises one)
 *   update-refuses           `cotal update` and `cotal update --self` exit 2 with LIFECYCLE_BLOCKED, print the one sentence once, and print nothing
 *                            that names the update command or the parser's text. Before the change the same commands ended with exit 3,
 *                            OPERATION_UNKNOWN and the parser's text; the move is the ruled one.
 *   preferences              `cotal update --auto` and `cotal update --notify` (no value) read the setting: exit 0 and the line the setting prints
 *                            ("Automatic updates: on", "Update notices: on"), no sentence and no parser text. The control's read must have
 *                            succeeded the same way first; if it did not, the cell is NOT REACHED, so two failures or two timeouts never pass.
 *   in-place-after-update    the record is where it was and the attempt file holds the bytes it held before, after both update commands
 *                            (the attempt file the daemon's own start wrote is printed as attempt-after-daemon and not graded here)
 *   attempt                  a damaged attempt file is left as it is, with no copy beside it, when the record is damaged
 *   custody                  a custody receipt of another boot (a valid version 4 identifier, not a nil one) beside a damaged record: the ruled
 *                            refusal, the record in place, the receipt still there and the attempt file unchanged. The disposition is that the
 *                            pause comes before the settlement, so neither is written first; the product change that moves the pause ahead of
 *                            the settlement is what makes the receipt and attempt cells pass, and they fail on a build without it.
 *   size                     the product's own writer, which bounds a stored reason: a child output of 1 MiB leaves a record under the
 *                            16 KiB that the strict reader reads with its head and its tail; a short reason is stored byte for byte; an
 *                            ordinary record is under a quarter of that, and its measured bytes are printed. This is the writer and the reader
 *                            in this process, not a real update run.
 *   size (cost)              a text of 32 MiB is cut by the writer's helper in under one second, within 8 KiB, with both ends kept
 *   size (continued)         a text of four-byte code points is cut on a code point boundary; a text of characters JSON escapes stays within the bound
 *                            once written; a legacy record over 256 KiB with an uncapped reason (as a released writer leaves it) reads as valid and the
 *                            product's writer rewrites it into a capped record that still reads
 *   restore                  a seed folder with 40,000 entries (empty files) and a recovery record: the real snapshot restore must refuse before the
 *                            first rename with the one sentence the writer's bound names, every entry in place and the earlier record readable; it
 *                            is NOT REACHED when the child cannot make the files or does not report.
 *   admission                the largest admission the pre-install receipt can carry under the parent's 1 MiB cap on that child's output, built here in
 *                            the receipt's own shape, passes the product's fit check inside a replacing record with at least half the limit to spare;
 *                            its measured sizes are printed. It guards the two caps from drifting apart. It is green by construction and was never red.
 *   restore (window)         the record as first written has every entry done false, which is one byte longer per entry than with every entry done
 *                            true. A child finds, with the product's own fit check, the largest seed whose journal fits with every entry done, and
 *                            the restore over it must still refuse before the folder for the failed seed is made. The child first restores a small
 *                            seed and compares the journal it predicts with the bytes the restore left; if they differ the cell is NOT REACHED.
 *   allocation               a small file read with a large limit returns the same bytes; a file at the limit is returned whole; a file of the limit
 *                            plus one byte is refused as over the limit
 *   read: <case>             the tolerant reader's class and the strict reader's answer for one record file: nothing, the record, or the one
 *                            sentence as an Error that is not the parser's own
 *
 * A cell whose question was not put to the code is NOT REACHED: counted in neither passed nor failed, with a fixed reason, and the suite exits
 * 1. If the control daemon does not start, the damaged arms' daemon cells and the tick cells are not reached; if the control has no typed
 * envelope, the damaged arms' envelope cells are not reached, because a refusal could not be told from a broken setup; if a control's attempt
 * file is not set aside, the cell that expects it left alone is not reached, because no start or tick was seen.
 *
 * The tick cell on error lines cannot see a tick happen. It grades that fewer than two error lines appear while the daemon runs for longer than
 * two tick periods. The attempt cell can: its control shows the tick's repair happening.
 *
 * Not covered: a record owned by another account (it cannot be made without privilege here), the Windows protection model, a record at the
 * size of the largest record an earlier release wrote (the 8 MiB reader ceiling is a compatibility ceiling, not a measured maximum), a status
 * read through the desktop app, a real staged update, and the custody cell's control: with the record absent the update command settles the
 * planted receipt and then goes on into the update itself, which begins with a registry lookup and ends in an install, and a suite does not start that, so that cell has no control.
 *
 * Run: pnpm exec tsx bin/smoke/daemon-damaged-update-recovery.smoke.ts   (Linux or macOS; the CLI is built first)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { emitSentinel, killAndAwaitExit, skipSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { readLocalRecordSource as readSource } from "@cotal-ai/workspace";

if (process.platform === "win32") skipSuite("the daemon and update command of this cell run on Linux and macOS");

const cliEntry = resolve(import.meta.dirname, "../dist/cotal.js");
const READY_MS = 30_000;
const UPDATE_MS = 60_000;
/** Two periods of the automatic updater's 30 s timer, and a margin. */
const TICK_WINDOW_MS = 75_000;
const EXPECTED_CELLS = 83;
/** The only sentence a person reads for a record Cotal cannot verify. */
const RECORD_LINE = "Cotal couldn't verify the last update. The update record is still saved.";
/** What the parser's own error looks like in a child's output: the file's name, the record's error text, or the text JSON.parse gives. */
const RAW_PARSER_TEXT = /update recovery record|update-recovery\.json|in JSON at position|Unexpected (?:token|end of JSON)|is not valid JSON|SyntaxError/;
/** A line that tells a person to run the update. */
const COMMAND_LINE = /cotal update/;
/** The prefix the daemon's automatic updater puts in front of an error its tick threw. */
const TICK_ERROR_PREFIX = "automatic update: ";
const OUTCOMES = ["ok", "no-op", "partial", "refused", "unknown", "failed"] as const;
type OutcomeWord = (typeof OUTCOMES)[number];
const DAMAGED_JSON = "{bad";
const ATTEMPT_DAMAGED = "{bad-attempt";
const VALID_RECORD = { v: 1, previous: "0.0.1", target: "0.0.2", installed: "0.0.1", phase: "verified-ready", reason: "x", recordedAt: "2026-01-01T00:00:00.000Z" };

type ArmId = "control" | "valid" | "invalid-json" | "invalid-field" | "wide" | "symlink";
interface Arm { readonly id: ArmId; readonly record?: string }
const ARMS: readonly Arm[] = [
  { id: "control" },
  { id: "valid", record: JSON.stringify(VALID_RECORD) },
  { id: "invalid-json", record: DAMAGED_JSON },
  { id: "invalid-field", record: JSON.stringify({ ...VALID_RECORD, phase: "unknown" }) },
  { id: "wide", record: JSON.stringify(VALID_RECORD) },
  { id: "symlink", record: JSON.stringify(VALID_RECORD) },
];
/** The arms whose record is damaged on any reading, so an update command is refused on every reading and cannot proceed. */
const UPDATE_ARMS: ReadonlySet<ArmId> = new Set<ArmId>(["invalid-json", "invalid-field"]);

let passed = 0, failed = 0, unreached = 0, cells = 0;
const check = (name: string, ok: boolean): void => {
  cells++;
  if (ok) { passed++; console.log(`ok   ${name}`); } else { failed++; console.log(`FAIL ${name}`); }
};
/** A cell whose question was not put to the code is neither a pass nor a failure. The suite still ends red. */
const notReached = (name: string, why: string): void => { cells++; unreached++; console.log(`NOT REACHED ${name}: ${why}`); };
const yes = (value: boolean | undefined): "yes" | "no" | "none" => (value === undefined ? "none" : value ? "yes" : "no");
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
async function until(test: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; !test() && Date.now() < end;) await sleep(100);
  return test();
}
/** A folder that cannot be removed fails the suite with a fixed line; the error text is not printed. */
function removeFolder(path: string, name: string): void {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  catch { failed++; console.log(`FAIL folder not removed (${name})`); }
}

interface Sandbox { readonly root: string; readonly env: NodeJS.ProcessEnv; readonly cotalHome: string; readonly daemonHome: string; readonly recordPath: string }

/** A private root with its own HOME, Cotal home, config, data, state, runtime folder and daemon home, and an npm that fails at once. */
function sandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dur-")));
  chmodSync(root, 0o700);
  const [home, cotalHome, daemonHome, runtime, bin, config, data, state] = ["home", "cotal-home", "daemon-home", "r", "bin", "config", "data", "state"].map((name) => join(root, name)) as [string, string, string, string, string, string, string, string];
  for (const dir of [home, cotalHome, daemonHome, runtime, bin, config, data, state]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, HOME: home, TMPDIR: root, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: runtime, NO_COLOR: "1", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", ...smokeTelemetryOff,
  };
  return { root, env, cotalHome, daemonHome, recordPath: join(cotalHome, "update-recovery.json") };
}

interface Daemon { readonly child: ChildProcess; output(): string; ended(): boolean }

function startDaemon(box: Sandbox): Daemon {
  let output = "";
  const child = spawn(process.execPath, [cliEntry, "daemon", "serve", "--daemon-home", box.daemonHome], { cwd: box.root, env: box.env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  return { child, output: () => output, ended: () => child.exitCode !== null || child.signalCode !== null };
}

/** Stop the daemon through its own handle. True when it is shown ended. */
async function stopDaemon(daemon: Daemon): Promise<boolean> {
  if (!daemon.ended()) await killAndAwaitExit(daemon.child);
  return daemon.ended();
}

/** Stop the daemon, then remove the sandbox only when it is shown ended. */
async function finish(box: Sandbox, daemon: Daemon, name: string): Promise<void> {
  if (await stopDaemon(daemon)) removeFolder(box.root, name);
  else { failed++; console.log(`FAIL cleanup not proven (${name}): the daemon is not shown ended, so the folder is left in place`); }
}

/** Put the arm's record where the code reads it, in the arm's form. Returns the bytes the record holds. */
function plant(box: Sandbox, arm: Arm): Buffer | undefined {
  if (arm.record === undefined) return undefined;
  const bytes = Buffer.from(arm.record);
  if (arm.id === "symlink") {
    const target = join(box.root, "elsewhere-record.json");
    writeFileSync(target, bytes, { mode: 0o600 });
    symlinkSync(target, box.recordPath);
  } else {
    writeFileSync(box.recordPath, bytes, { mode: 0o600 });
    if (arm.id === "wide") chmodSync(box.recordPath, 0o644);
  }
  return bytes;
}

/** The record is at its own name with exactly these bytes (and, for the linked arm, still a link). Undefined when no record was planted. */
function inPlace(box: Sandbox, planted: Buffer | undefined, linked = false): boolean | undefined {
  if (planted === undefined) return undefined;
  if (linked && lstatSync(box.recordPath, { throwIfNoEntry: false })?.isSymbolicLink() !== true) return false;
  return existsSync(box.recordPath) && readFileSync(box.recordPath).equals(planted);
}

interface CheckRun {
  readonly exit: number | "timeout";
  /** The envelope's outcome, when stdout is one envelope; "other" for a word outside the known set. */
  readonly outcome: OutcomeWord | "other" | undefined;
  readonly warningLines: number;
  readonly rawText: boolean;
  readonly commandLines: number;
}

/** One JSON document on stdout with the fields of an envelope. Anything else is no envelope. */
function readEnvelope(stdout: string): { outcome: OutcomeWord | "other"; messages: string[] } | undefined {
  let value: unknown;
  try { value = JSON.parse(stdout.trim()); } catch { return undefined; }
  if (value === null || typeof value !== "object") return undefined;
  const envelope = value as { schemaVersion?: unknown; outcome?: unknown; warnings?: unknown };
  if (envelope.schemaVersion !== 1 || typeof envelope.outcome !== "string" || !Array.isArray(envelope.warnings)) return undefined;
  const messages = envelope.warnings.flatMap((warning: unknown) => (warning !== null && typeof warning === "object" && typeof (warning as { message?: unknown }).message === "string" ? [(warning as { message: string }).message] : []));
  return { outcome: (OUTCOMES as readonly string[]).includes(envelope.outcome) ? (envelope.outcome as OutcomeWord) : "other", messages };
}

const countCommandLines = (text: string): number => text.split("\n").filter((line) => COMMAND_LINE.test(line)).length;
/** An outcome in the class a read-only check ends in: it read what it could and did not refuse or fail. */
const readOnlyOutcome = (outcome: CheckRun["outcome"]): boolean => outcome === "ok" || outcome === "no-op" || outcome === "partial";

function runCheck(box: Sandbox): CheckRun {
  const update = spawnSync(process.execPath, [cliEntry, "update", "--check", "--json"], { cwd: box.root, env: box.env, encoding: "utf8", timeout: UPDATE_MS, killSignal: "SIGKILL" });
  const exit = update.error !== undefined || update.status === null ? "timeout" : update.status;
  const stdout = update.stdout ?? "";
  const text = `${stdout}${update.stderr ?? ""}`;
  const envelope = readEnvelope(stdout);
  return { exit, outcome: envelope?.outcome, warningLines: envelope?.messages.filter((message) => message === RECORD_LINE).length ?? 0, rawText: RAW_PARSER_TEXT.test(text), commandLines: countCommandLines(text) };
}

interface UpdateRun {
  readonly exit: number | "timeout";
  readonly sentences: number;
  readonly rawText: boolean;
  readonly commandLines: number;
  /** The code the failure report names: a refusal that blocks, the unclassified "unknown" a thrown error becomes, or neither. */
  readonly code: "LIFECYCLE_BLOCKED" | "OPERATION_UNKNOWN" | "none";
  /** The preference line a read of a setting prints, such as "Automatic updates: on": the label and the value, nothing after it. Empty when none was printed. */
  readonly printed: string;
}

/** How many times a read prints the sentence, over the text of both streams with white space collapsed (a report wraps a long line), and how many
 *  lines of `cotal version` speak of the record. */
function printedOnce(box: Sandbox, words: readonly string[]): { sentences: number; recordLines: number; exit: number | "timeout" } {
  const run = spawnSync(process.execPath, [cliEntry, ...words], { cwd: box.root, env: box.env, encoding: "utf8", timeout: UPDATE_MS, killSignal: "SIGKILL" });
  const text = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  const recordLines = text.split("\n").filter((line) => /update record|verify the last update|update state unreadable/.test(line)).length;
  return { sentences: text.replace(/\s+/g, " ").split(RECORD_LINE).length - 1, recordLines, exit: run.error !== undefined || run.status === null ? "timeout" : run.status };
}

/** An update command. The refusal is graded only where the record is damaged on every reading; the preference reads run everywhere. */
function runUpdate(box: Sandbox, flags: readonly string[]): UpdateRun {
  const update = spawnSync(process.execPath, [cliEntry, "update", ...flags], { cwd: box.root, env: box.env, encoding: "utf8", timeout: UPDATE_MS, killSignal: "SIGKILL" });
  const text = `${update.stdout ?? ""}${update.stderr ?? ""}`;
  const code = text.includes("OPERATION_UNKNOWN") ? "OPERATION_UNKNOWN" : text.includes("LIFECYCLE_BLOCKED") ? "LIFECYCLE_BLOCKED" : "none";
  const line = /^(Automatic updates|Update notices): (on|off)\b/m.exec(text);
  // A report wraps a long line, so the sentence is counted over the text with its white space collapsed.
  return { exit: update.error !== undefined || update.status === null ? "timeout" : update.status, sentences: text.replace(/\s+/g, " ").split(RECORD_LINE).length - 1, rawText: RAW_PARSER_TEXT.test(text), commandLines: countCommandLines(text), code, printed: line === null ? "" : `${line[1]}: ${line[2]}` };
}
/** A read of a setting that succeeded and printed the setting the sandbox holds: both preferences are on, as no one set them. */
const readSetting = (run: UpdateRun, expected: "Automatic updates: on" | "Update notices: on"): boolean => run.exit === 0 && run.printed === expected;
const refusedWithSentence = (run: UpdateRun): boolean => typeof run.exit === "number" && run.exit !== 0 && run.sentences === 1 && !run.rawText && run.commandLines === 0;
/** The refusal as ruled: exit 2, the blocked code, the one sentence once, no parser text and no line naming the update command. */
const refusedAsRuled = (run: UpdateRun): boolean => run.exit === 2 && run.code === "LIFECYCLE_BLOCKED" && refusedWithSentence(run);

interface StatusRead { readonly paused: boolean; readonly nextAttempt: boolean }

/** The daemon's own update status, through its own endpoint. Undefined when it could not be read. */
async function readStatus(box: Sandbox): Promise<StatusRead | undefined> {
  try {
    const { queryDaemon } = await import("../daemon/client.js");
    const { daemonPathsFor } = await import("../daemon/endpoint.js");
    const reply = await queryDaemon({ paths: daemonPathsFor(box.daemonHome, box.env), timeoutMs: 5_000 });
    if (!reply.ok) return undefined;
    const update = reply.result.update;
    return { paused: update?.automatic === false && update.lastResult === RECORD_LINE, nextAttempt: update?.nextAttempt !== undefined };
  } catch { return undefined; }
}

interface Outcome {
  readonly daemonStarts: boolean;
  readonly check: CheckRun;
  readonly status: StatusRead | undefined;
  readonly updates: { readonly plain: UpdateRun; readonly self: UpdateRun } | undefined;
  /** `update --auto` and `update --notify` with no value: they read a setting and never change the installation. Run on the control and the damaged arms. */
  readonly preferences: { readonly auto: UpdateRun; readonly notify: UpdateRun } | undefined;
  readonly afterCheck: boolean | undefined;
  readonly afterStartup: boolean | undefined;
  readonly afterUpdates: boolean | undefined;
  /** An attempt file exists once the daemon is stopped, before any update command ran: the daemon's own start wrote it. */
  readonly attemptAfterDaemon: boolean;
  /** What the text reads print, on the two arms whose record is damaged on every reading. */
  readonly printed: { readonly checkSentences: number; readonly versionRecordLines: number; readonly versionSentences: number } | undefined;
  readonly rawText: boolean;
  readonly commandLines: number;
}

async function runArm(arm: Arm): Promise<Outcome> {
  const box = sandbox();
  const planted = plant(box, arm);
  const linked = arm.id === "symlink";

  const checked = runCheck(box);
  const afterCheck = inPlace(box, planted, linked);

  const daemon = startDaemon(box);
  await until(() => daemon.output().includes("daemon ready at") || daemon.ended(), READY_MS);
  const daemonStarts = daemon.output().includes("daemon ready at") && !daemon.ended();
  const status = daemonStarts ? await readStatus(box) : undefined;
  const afterStartup = inPlace(box, planted, linked);
  const output = daemon.output();
  const stopped = await stopDaemon(daemon);
  const attemptFile = join(box.cotalHome, "update-attempt.json");
  const attemptBefore = existsSync(attemptFile) ? readFileSync(attemptFile) : undefined;
  const attemptAfterDaemon = attemptBefore !== undefined;

  const updates = stopped && UPDATE_ARMS.has(arm.id) ? { plain: runUpdate(box, []), self: runUpdate(box, ["--self"]) } : undefined;
  const textCheck = stopped && UPDATE_ARMS.has(arm.id) ? printedOnce(box, ["update", "--check", "--plain"]) : undefined;
  const textVersion = stopped && UPDATE_ARMS.has(arm.id) ? printedOnce(box, ["version"]) : undefined;
  const printed = textCheck === undefined || textVersion === undefined ? undefined : { checkSentences: textCheck.sentences, versionRecordLines: textVersion.recordLines, versionSentences: textVersion.sentences };
  const preferences = stopped && (UPDATE_ARMS.has(arm.id) || arm.id === "control") ? { auto: runUpdate(box, ["--auto"]), notify: runUpdate(box, ["--notify"]) } : undefined;
  const attemptAfter = existsSync(attemptFile) ? readFileSync(attemptFile) : undefined;
  const attemptSame = attemptBefore === undefined ? attemptAfter === undefined : attemptAfter !== undefined && attemptAfter.equals(attemptBefore);
  const afterUpdates = updates === undefined ? undefined : inPlace(box, planted, linked) === true && attemptSame;

  if (stopped) removeFolder(box.root, arm.id);
  else { failed++; console.log(`FAIL cleanup not proven (${arm.id}): the daemon is not shown ended, so the folder is left in place`); }
  return { daemonStarts, check: checked, status, updates, preferences, afterCheck, afterStartup, afterUpdates, attemptAfterDaemon, printed, rawText: checked.rawText || RAW_PARSER_TEXT.test(output), commandLines: checked.commandLines + countCommandLines(output) };
}

interface TickOutcome { readonly started: boolean; readonly aliveAfter: boolean; readonly lines: number; readonly attemptSetAside: boolean; readonly attemptUnchanged: boolean }

const attemptSetAside = (box: Sandbox): boolean => readdirSync(box.cotalHome).some((name) => name.startsWith("update-attempt.json.corrupt."));
const attemptUnchanged = (box: Sandbox): boolean => {
  try { return readFileSync(join(box.cotalHome, "update-attempt.json"), "utf8") === ATTEMPT_DAMAGED; } catch { return false; }
};

/** A healthy daemon, then a damaged attempt file (and a record, or none) under it, then two ticks of the automatic updater. */
async function runTick(record: string | undefined): Promise<TickOutcome> {
  const box = sandbox();
  const daemon = startDaemon(box);
  await until(() => daemon.output().includes("daemon ready at") || daemon.ended(), READY_MS);
  const started = daemon.output().includes("daemon ready at") && !daemon.ended();
  let aliveAfter = false, lines = 0, setAside = false, unchanged = false;
  if (started) {
    if (record !== undefined) writeFileSync(box.recordPath, record, { mode: 0o600 });
    writeFileSync(join(box.cotalHome, "update-attempt.json"), ATTEMPT_DAMAGED, { mode: 0o600 });
    await sleep(TICK_WINDOW_MS);
    aliveAfter = !daemon.ended();
    lines = daemon.output().split("\n").filter((line) => line.startsWith(TICK_ERROR_PREFIX)).length;
    setAside = attemptSetAside(box);
    unchanged = attemptUnchanged(box);
  }
  await finish(box, daemon, "tick");
  return { started, aliveAfter, lines, attemptSetAside: setAside, attemptUnchanged: unchanged };
}

interface StartOutcome { readonly started: boolean; readonly setAside: boolean; readonly unchanged: boolean }

/** A damaged attempt file (and a record, or none) in place before the daemon starts. */
async function runAttemptAtStart(record: string | undefined): Promise<StartOutcome> {
  const box = sandbox();
  if (record !== undefined) writeFileSync(box.recordPath, record, { mode: 0o600 });
  writeFileSync(join(box.cotalHome, "update-attempt.json"), ATTEMPT_DAMAGED, { mode: 0o600 });
  const daemon = startDaemon(box);
  await until(() => daemon.output().includes("daemon ready at") || daemon.ended(), READY_MS);
  const started = daemon.output().includes("daemon ready at") && !daemon.ended();
  const outcome = { started, setAside: attemptSetAside(box), unchanged: attemptUnchanged(box) };
  await finish(box, daemon, "attempt-start");
  return outcome;
}

/** `timerLines` counts the daemon's own line for a record it cannot verify, which only its recovery timer writes while a live owner was observed. */
interface OwnerOutcome { readonly held: boolean; readonly started: boolean; readonly aliveAfter: boolean; readonly rawText: boolean; readonly commandLines: number; readonly timerLines: number }

/** A live update owner, a healthy daemon that observed it, then the record damaged under both: the daemon's timer reads the record while the
 *  owner is live. After 5 s the owner is released and the daemon is given time to finish its guarded recovery or refuse it. */
async function runLiveOwner(): Promise<OwnerOutcome> {
  const box = sandbox();
  const folder = join(box.root, "holder");
  mkdirSync(folder, { mode: 0o700 });
  const holder = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "_damaged-recovery-holder.ts"), box.cotalHome, folder], { cwd: box.root, env: box.env, stdio: "ignore" });
  const holderEnded = (): boolean => holder.exitCode !== null || holder.signalCode !== null;
  const held = await until(() => existsSync(join(folder, "held")) || holderEnded(), READY_MS) && existsSync(join(folder, "held")) && !holderEnded();
  let started = false, aliveAfter = false, output = "";
  let daemon: Daemon | undefined;
  if (held) {
    daemon = startDaemon(box);
    await until(() => daemon!.output().includes("daemon ready at") || daemon!.ended(), READY_MS);
    started = daemon.output().includes("daemon ready at") && !daemon.ended();
    if (started) {
      writeFileSync(box.recordPath, DAMAGED_JSON, { mode: 0o600 });
      await sleep(5_000);
      aliveAfter = !daemon.ended();
      writeFileSync(join(folder, "done"), "1");
      await until(holderEnded, 10_000);
      if (aliveAfter) await sleep(8_000);
    }
    output = daemon.output();
  }
  writeFileSync(join(folder, "done"), "1");
  await until(holderEnded, 10_000);
  // The holder ends on `done` by itself; this ends it through its own handle if it did not, and the folder is removed only once it is shown ended.
  if (!holderEnded()) await killAndAwaitExit(holder);
  if (!holderEnded()) { failed++; console.log("FAIL cleanup not proven (live-owner): the holder is not shown ended, so the folder is left in place"); if (daemon !== undefined && !daemon.ended()) await killAndAwaitExit(daemon.child); }
  else if (daemon !== undefined) await finish(box, daemon, "live-owner");
  else removeFolder(box.root, "live-owner");
  return { held, started, aliveAfter, rawText: RAW_PARSER_TEXT.test(output), commandLines: countCommandLines(output), timerLines: output.split("\n").filter((line) => line === `daemon: ${RECORD_LINE}`).length };
}

interface CustodyOutcome { readonly run: UpdateRun; readonly receiptRemoved: boolean; readonly attemptChanged: boolean; readonly recordInPlace: boolean }

/** A canonical version 4 identifier with the RFC variant, which no machine boots with by chance. The receipt reader accepts any 36 characters of
 *  hex and dashes, and another change refuses a nil or non-canonical boot id, so the arm uses a valid one. */
const OTHER_BOOT = "3f2b8c1e-5a7d-4e69-9b04-6c1d2e8f7a35";

/** A damaged record beside a custody receipt of another boot and a valid attempt file. Before the pause was moved ahead of it, the update command's
 *  first step settled that receipt (an exited unit: the attempt file is rewritten and the receipt removed). The intended disposition is that
 *  neither changes while the record is damaged: the refusal comes first. Nothing here talks to systemd. */
function runCustody(): CustodyOutcome {
  const box = sandbox();
  writeFileSync(box.recordPath, DAMAGED_JSON, { mode: 0o600 });
  const attemptPath = join(box.cotalHome, "update-attempt.json");
  const attempt = `${JSON.stringify({ version: "0.0.2", failures: 0, result: "x", next: 0 })}\n`;
  writeFileSync(attemptPath, attempt, { mode: 0o600 });
  const receiptPath = join(box.cotalHome, "update-linux.json");
  const receipt = { id: "a".repeat(32), boot: OTHER_BOOT, slice: "/user.slice/user-1000.slice/user@1000.service/app.slice", version: "0.0.2", failures: 0, limitMs: 1_800_000, restoreOnly: false, deadline: Date.now() + 1_000_000 };
  writeFileSync(receiptPath, JSON.stringify(receipt), { mode: 0o600 });
  const run = runUpdate(box, []);
  const outcome = { run, receiptRemoved: !existsSync(receiptPath), attemptChanged: readFileSync(attemptPath, "utf8") !== attempt, recordInPlace: inPlace(box, Buffer.from(DAMAGED_JSON)) === true };
  removeFolder(box.root, "custody");
  return outcome;
}

/** What the strict reader does: nothing to return, a record, the refusal as ruled (an Error whose message is exactly the one sentence and which
 *  is not the parser's own error), or any other throw. */
type StrictAnswer = "none" | "record" | "sentence" | "other";
interface ReadCase { readonly id: string; readonly plant: (file: string, dir: string) => void; readonly klass: string; readonly strict: StrictAnswer }

const recordText = (patch: Record<string, unknown> = {}): string => JSON.stringify({ ...VALID_RECORD, ...patch });
function writeRecord(file: string, data: string | Buffer, mode = 0o600): void {
  writeFileSync(file, data, { mode });
  chmodSync(file, mode);
}
/** The ceiling every reader of the recovery record shares: 8 MiB, a compatibility ceiling for files an older writer left, not a proven maximum. */
const RECOVERY_LIMIT = 8 * 1024 * 1024;
/** A valid record of exactly `bytes` bytes on disk, made of one long reason. */
function exactSize(bytes: number): Buffer {
  const base = Buffer.byteLength(recordText({ reason: "" }));
  return Buffer.from(recordText({ reason: "x".repeat(bytes - base) }));
}
/** A valid record whose reason holds one byte that is not UTF-8. */
function invalidUtf8(): Buffer {
  const text = recordText({ reason: "AAAA" });
  const at = text.indexOf("AAAA");
  return Buffer.concat([Buffer.from(text.slice(0, at)), Buffer.from([0xff]), Buffer.from(text.slice(at + 4))]);
}
/** The same name twice, the second one valid: a parser that keeps the last reads a record that was not written by Cotal. */
const DUPLICATE_NAME = '{"v":1,"previous":"0.0.1","target":"0.0.2","installed":"0.0.1","phase":"replacing","phase":"verified-ready","reason":"x","recordedAt":"2026-01-01T00:00:00.000Z"}';

/** The class names are the ones the reviewer's four classes and the unsupported split give: none, valid, malformed, unreadable, unsupported. */
const READ_CASES: readonly ReadCase[] = [
  { id: "absent", plant: () => {}, klass: "none", strict: "none" },
  { id: "null tombstone", plant: (file) => writeRecord(file, "null\n"), klass: "none", strict: "none" },
  { id: "valid", plant: (file) => writeRecord(file, recordText()), klass: "valid", strict: "record" },
  { id: "mode 0644", plant: (file) => writeRecord(file, recordText(), 0o644), klass: "unreadable", strict: "sentence" },
  { id: "symbolic link", plant: (file, dir) => { const target = join(dir, "elsewhere.json"); writeRecord(target, recordText()); symlinkSync(target, file); }, klass: "unreadable", strict: "sentence" },
  { id: "not json", plant: (file) => writeRecord(file, DAMAGED_JSON), klass: "malformed", strict: "sentence" },
  { id: "invalid field", plant: (file) => writeRecord(file, recordText({ previous: 5 })), klass: "malformed", strict: "sentence" },
  { id: "unknown version", plant: (file) => writeRecord(file, recordText({ v: 2 })), klass: "unsupported", strict: "sentence" },
  { id: "unknown phase", plant: (file) => writeRecord(file, recordText({ phase: "unknown" })), klass: "unsupported", strict: "sentence" },
  // A released writer stored a child's whole output in the reason with no cap, so a record of this size reads today and must read after the upgrade.
  { id: "legacy record over 256 KiB", plant: (file) => writeRecord(file, recordText({ reason: "x".repeat(300 * 1024) })), klass: "valid", strict: "record" },
  { id: "exactly at the shared limit", plant: (file) => writeRecord(file, exactSize(RECOVERY_LIMIT)), klass: "valid", strict: "record" },
  { id: "one byte over the shared limit", plant: (file) => writeRecord(file, exactSize(RECOVERY_LIMIT + 1)), klass: "unreadable", strict: "sentence" },
  { id: "not utf-8", plant: (file) => writeRecord(file, invalidUtf8()), klass: "malformed", strict: "sentence" },
  { id: "duplicate name", plant: (file) => writeRecord(file, DUPLICATE_NAME), klass: "malformed", strict: "sentence" },
];

/** Both readers, in this process, over one file in a private home. Closed words only. */
async function readCase(workspace: typeof import("@cotal-ai/workspace"), testCase: ReadCase): Promise<{ klass: string; strict: StrictAnswer }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dur-read-")));
  chmodSync(dir, 0o700);
  const before = process.env.COTAL_HOME;
  process.env.COTAL_HOME = dir;
  try {
    testCase.plant(join(dir, "update-recovery.json"), dir);
    const klass = String(workspace.readUpdateRecoveryState().kind);
    let strict: StrictAnswer;
    try { strict = workspace.readUpdateRecovery() === undefined ? "none" : "record"; }
    catch (error) { strict = error instanceof Error && !(error instanceof SyntaxError) && error.message === RECORD_LINE ? "sentence" : "other"; }
    return { klass, strict };
  } finally {
    if (before === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = before;
    removeFolder(dir, `read ${testCase.id}`);
  }
}

/** The record the product's own writer leaves for a paused update whose failure text is `reason`, read back by the strict reader. This is the writer
 *  and the reader, not a real update run: a real one needs npm, a global install and a service. `legacy` plants the file as a released writer left it
 *  (the whole text in the reason, no cap) before the product's writer rewrites it from what it read. */
async function writtenRecord(workspace: typeof import("@cotal-ai/workspace"), reason: string, legacy = false): Promise<{ bytes: number; reason: string | undefined; before: number }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dur-write-")));
  chmodSync(dir, 0o700);
  const before = process.env.COTAL_HOME;
  process.env.COTAL_HOME = dir;
  try {
    const file = join(dir, "update-recovery.json");
    let before = 0;
    if (legacy) {
      writeRecord(file, recordText({ phase: "paused", reason }));
      before = readFileSync(file).length;
      // The updater reads the record it finds and writes it back with a new phase: the writer must cap what the reader returned.
      const found = workspace.readUpdateRecovery();
      if (found === undefined) return { bytes: 0, reason: undefined, before };
      const { v: _v, recordedAt: _at, ...rest } = found;
      workspace.writeUpdateRecovery({ ...rest, phase: "verified-ready" });
    } else {
      // The raw text goes to the writer: the bound is the writer's, so a writer that did not bound would leave a record the reader refuses.
      workspace.writeUpdateRecovery({ previous: "0.0.1", target: "0.0.2", installed: "0.0.1", phase: "paused", reason });
    }
    let read: string | undefined;
    try { read = workspace.readUpdateRecovery()?.reason; } catch { read = undefined; }
    return { bytes: readFileSync(file).length, reason: read, before };
  } finally {
    if (before === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = before;
    removeFolder(dir, "write");
  }
}

/** Seed entries the restore child makes. The snapshot is taken before they exist, so the previous seed holds one entry and each made entry is
 *  journalled once, as a move to the failed seed. An entry serialises at about 275 bytes with a short config path (measured on a sample of the
 *  line, not on a run), so 40,000 entries are about 10.5 MiB, over the 8 MiB limit with room. Empty files in one directory. */
const RESTORE_ENTRIES = 40_000;
const LAYOUT_ENTRIES = 50;
const RESTORE_MS = 240_000;

interface RestoreReport { readonly made: string; readonly refused: string; readonly typed: string; readonly moved: number; readonly readable: string; readonly created: string; readonly layout: string; readonly window: string }

/** The real restore of an update snapshot over a seed folder of `entries` entries, in a child under a private home and config. It reports closed
 *  words; a child that did not report, or whose files could not be made, is no result. The `layout` mode restores a small seed and checks the
 *  journal's row layout; the `window` mode restores over the largest count whose journal fits with every entry done. */
function runRestore(entries: number, mode: "restore" | "layout" | "window" = "restore"): RestoreReport | undefined {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dur-restore-")));
  chmodSync(root, 0o700);
  const [home, cotalHome, config] = ["home", "cotal-home", "config"].map((name) => join(root, name)) as [string, string, string];
  for (const dir of [home, cotalHome, config]) mkdirSync(dir, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, TMPDIR: root, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: config, NO_COLOR: "1", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", ...smokeTelemetryOff };
  try {
    const startedAt = Date.now();
    const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "_damaged-recovery-restore.ts"), String(entries), RECORD_LINE_FOR_RESTORE, mode], { cwd: root, env, encoding: "utf8", timeout: RESTORE_MS, killSignal: "SIGKILL" });
    console.log(`  INFO restore-child: mode=${mode} elapsed-ms=${Date.now() - startedAt}`);
    const line = /^made=(yes|no) refused=(yes|no) typed=(yes|no) moved=(-?\d+) readable=(yes|no) created=(yes|no) layout=(yes|no|na) window=(yes|no|na)$/m.exec(child.stdout ?? "");
    return line === null ? undefined : { made: line[1]!, refused: line[2]!, typed: line[3]!, moved: Number(line[4]), readable: line[5]!, created: line[6]!, layout: line[7]!, window: line[8]! };
  } finally { removeFolder(root, "restore"); }
}
/** The sentence the update writer refuses a record too large to save with. */
const RECORD_LINE_FOR_RESTORE = "The recovery record for this step would be too large to save, so Cotal left everything as it was.";

/** `readLocalRecordSource` over a private file of `size` bytes with `limit`: what it returned, or that it refused as over the limit. */
function readThrough(size: number, limit: number): { equal: boolean; outcome: "returned" | "over-limit" | "other" } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dur-alloc-")));
  chmodSync(dir, 0o700);
  const file = join(dir, "record");
  const bytes = Buffer.alloc(size, 0x61);
  writeFileSync(file, bytes, { mode: 0o600 });
  try {
    const got = readSource(file, limit);
    return { equal: got !== undefined && got.equals(bytes), outcome: "returned" };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return { equal: false, outcome: message === "local record input exceeds its byte limit" ? "over-limit" : "other" };
  } finally { removeFolder(dir, "alloc"); }
}

const exitWord = (exit: number | "timeout"): string => (exit === "timeout" ? "timeout" : String(exit));

function print(arm: Arm, outcome: Outcome): void {
  console.log(`  ${arm.id}: daemon-starts=${yes(outcome.daemonStarts)} check-exit=${exitWord(outcome.check.exit)} check-outcome=${outcome.check.outcome ?? "none"} `
    + `record-warnings=${outcome.check.warningLines} in-place-after-check=${yes(outcome.afterCheck)} in-place-after-startup=${yes(outcome.afterStartup)} `
    + `raw-parser-text=${yes(outcome.rawText)} command-lines=${outcome.commandLines} status-paused=${yes(outcome.status?.paused)} status-next-attempt=${yes(outcome.status?.nextAttempt)} `
    + `update-exit=${outcome.updates === undefined ? "none" : exitWord(outcome.updates.plain.exit)} update-code=${outcome.updates?.plain.code ?? "none"} `
    + `update-self-exit=${outcome.updates === undefined ? "none" : exitWord(outcome.updates.self.exit)} update-self-code=${outcome.updates?.self.code ?? "none"} `
    + `auto-exit=${outcome.preferences === undefined ? "none" : exitWord(outcome.preferences.auto.exit)} notify-exit=${outcome.preferences === undefined ? "none" : exitWord(outcome.preferences.notify.exit)} `
    + `in-place-after-update=${yes(outcome.afterUpdates)} attempt-after-daemon=${yes(outcome.attemptAfterDaemon)}`);
}

/** The cells every arm with a planted record answers: the record is where it was after each step. */
function gradeInPlace(arm: Arm, outcome: Outcome): void {
  check(`${arm.id}: the record is unchanged in place after the update command`, outcome.afterCheck === true);
  check(`${arm.id}: the record is unchanged in place after the daemon's start`, outcome.afterStartup === true);
}

/** The two status cells of an arm whose record the daemon must pause on. */
function gradeStatus(arm: Arm, outcome: Outcome, controlAdvertises: boolean): void {
  const pausedCell = `${arm.id}: the daemon's status is paused with the one sentence`;
  const nextCell = `${arm.id}: the daemon's status advertises no next attempt`;
  if (outcome.status === undefined) { notReached(pausedCell, "the daemon status was not read"); notReached(nextCell, "the daemon status was not read"); return; }
  check(pausedCell, outcome.status.paused);
  if (!controlAdvertises) notReached(nextCell, "the control's status does not advertise a next attempt");
  else check(nextCell, !outcome.status.nextAttempt);
}

if (!existsSync(cliEntry)) {
  for (let cell = 0; cell < EXPECTED_CELLS; cell++) notReached(`cell ${cell + 1}`, "the CLI is not built");
} else {
  let daemonPremise = true;
  let control: CheckRun | undefined;
  let controlAdvertises = false;
  let controlPreferences: Outcome["preferences"];
  for (const arm of ARMS) {
    const outcome = await runArm(arm);
    print(arm, outcome);
    const daemonCell = `${arm.id}: the daemon starts`;
    if (arm.id === "control") {
      daemonPremise = outcome.daemonStarts;
      control = outcome.check;
      controlPreferences = outcome.preferences;
      controlAdvertises = outcome.status?.nextAttempt === true;
      check(daemonCell, outcome.daemonStarts);
      check("control: the update command ends in one typed envelope that read what it could", readOnlyOutcome(control.outcome));
      continue;
    }
    if (arm.id !== "valid" && !daemonPremise) notReached(daemonCell, "the control daemon did not start");
    else check(daemonCell, outcome.daemonStarts);
    if (arm.id === "valid") { gradeInPlace(arm, outcome); continue; }
    const typed = control !== undefined && readOnlyOutcome(control.outcome);
    const envelopeCell = `${arm.id}: the update command ends in one typed envelope that read what it could`;
    const sameCell = `${arm.id}: the update command ends with the control's exit code and outcome`;
    const warningCell = `${arm.id}: the update command warns once, in the one sentence, and says nothing else about the record`;
    if (arm.id === "wide" || arm.id === "symlink") {
      gradeStatus(arm, outcome, controlAdvertises);
      if (!typed) notReached(warningCell, "the control has no typed envelope");
      else check(warningCell, outcome.check.warningLines === 1);
      check(`${arm.id}: the record is unchanged in place after the daemon's start`, outcome.afterStartup === true);
      continue;
    }
    if (!typed) {
      for (const name of [envelopeCell, sameCell, warningCell]) notReached(name, "the control has no typed envelope");
    } else {
      check(envelopeCell, readOnlyOutcome(outcome.check.outcome));
      check(sameCell, outcome.check.exit === control!.exit && outcome.check.outcome === control!.outcome);
      check(warningCell, outcome.check.warningLines === 1);
    }
    gradeInPlace(arm, outcome);
    check(`${arm.id}: no parser error text and no line naming the update command reaches the output`, !outcome.rawText && outcome.commandLines === 0);
    gradeStatus(arm, outcome, controlAdvertises);
    const onceCell = `${arm.id}: cotal update --check in text prints the sentence once`;
    const versionCell = `${arm.id}: cotal version prints one line for the record`;
    if (outcome.printed === undefined) for (const name of [onceCell, versionCell]) notReached(name, "the damaged arm's text reads were not made");
    else {
      check(onceCell, outcome.printed.checkSentences === 1);
      check(versionCell, outcome.printed.versionRecordLines === 1 && outcome.printed.versionSentences === 1);
    }
    const plainCell = `${arm.id}: cotal update exits 2 with LIFECYCLE_BLOCKED, the one sentence and no parser text`;
    const selfCell = `${arm.id}: cotal update --self exits 2 with LIFECYCLE_BLOCKED, the one sentence and no parser text`;
    const afterCell = `${arm.id}: the record and the attempt file are unchanged after both update commands`;
    const autoCell = `${arm.id}: cotal update --auto reads the setting the control reads`;
    const notifyCell = `${arm.id}: cotal update --notify reads the setting the control reads`;
    if (outcome.updates === undefined) for (const name of [plainCell, selfCell, afterCell]) notReached(name, "the daemon of this run is not shown ended");
    else {
      check(plainCell, refusedAsRuled(outcome.updates.plain));
      check(selfCell, refusedAsRuled(outcome.updates.self));
      check(afterCell, outcome.afterUpdates === true);
    }
    if (outcome.preferences === undefined || controlPreferences === undefined) for (const name of [autoCell, notifyCell]) notReached(name, "the control's preference commands or the daemon of this run were not read");
    else {
      // Two failed reads, or two timeouts, are never a pass: the control must have read the setting before the damaged arm is compared with it.
      if (!readSetting(controlPreferences.auto, "Automatic updates: on")) notReached(autoCell, "the control's read did not succeed with the expected setting");
      else check(autoCell, readSetting(outcome.preferences.auto, "Automatic updates: on") && outcome.preferences.auto.sentences === 0 && !outcome.preferences.auto.rawText);
      if (!readSetting(controlPreferences.notify, "Update notices: on")) notReached(notifyCell, "the control's read did not succeed with the expected setting");
      else check(notifyCell, readSetting(outcome.preferences.notify, "Update notices: on") && outcome.preferences.notify.sentences === 0 && !outcome.preferences.notify.rawText);
    }
  }

  const tickCell = "tick: a record damaged under a running daemon is not logged as an error on every tick";
  const tickAttemptCell = "tick: a damaged attempt file is left as it is while the record is damaged";
  const startAttemptCell = "start: a damaged attempt file is left as it is while the record is damaged";
  if (!daemonPremise) for (const name of [tickCell, tickAttemptCell, startAttemptCell]) notReached(name, "the control daemon did not start");
  else {
    const controlTick = await runTick(undefined);
    const tick = await runTick(DAMAGED_JSON);
    console.log(`  tick: daemon-starts=${yes(tick.started)} daemon-alive-after=${yes(tick.aliveAfter)} tick-error-lines=${tick.lines} attempt-set-aside=${yes(tick.attemptSetAside)} attempt-unchanged=${yes(tick.attemptUnchanged)}`);
    console.log(`  tick-control: daemon-starts=${yes(controlTick.started)} attempt-set-aside=${yes(controlTick.attemptSetAside)}`);
    if (!tick.started) notReached(tickCell, "the daemon of this run did not start");
    else check(tickCell, tick.aliveAfter && tick.lines < 2);
    if (!tick.started) notReached(tickAttemptCell, "the daemon of this run did not start");
    else if (!controlTick.started || !controlTick.attemptSetAside) notReached(tickAttemptCell, "the control's tick did not set the damaged attempt file aside, so no tick was seen");
    else check(tickAttemptCell, tick.attemptUnchanged && !tick.attemptSetAside);

    const controlStart = await runAttemptAtStart(undefined);
    const start = await runAttemptAtStart(DAMAGED_JSON);
    console.log(`  start: daemon-starts=${yes(start.started)} attempt-set-aside=${yes(start.setAside)} attempt-unchanged=${yes(start.unchanged)}`);
    console.log(`  start-control: daemon-starts=${yes(controlStart.started)} attempt-set-aside=${yes(controlStart.setAside)}`);
    if (!start.started) notReached(startAttemptCell, "the daemon of this run did not start");
    else if (!controlStart.started || !controlStart.setAside) notReached(startAttemptCell, "the control's start did not set the damaged attempt file aside, so no repair at start was seen");
    else check(startAttemptCell, start.unchanged && !start.setAside);
  }
  const ownerAliveCell = "live owner: a record damaged under a daemon that observed a live update owner leaves the daemon running";
  const ownerOutputCell = "live owner: no parser error text and no line naming the update command reaches the daemon's output";
  const ownerTimerCell = "live owner: the daemon's recovery timer read the damaged record and wrote its one line, so the two cells above met the guarded path";
  if (!daemonPremise) for (const name of [ownerAliveCell, ownerOutputCell, ownerTimerCell]) notReached(name, "the control daemon did not start");
  else {
    const owner = await runLiveOwner();
    console.log(`  live-owner: owner-held=${yes(owner.held)} daemon-starts=${yes(owner.started)} daemon-alive-after-5s=${yes(owner.aliveAfter)} raw-parser-text=${yes(owner.rawText)} command-lines=${owner.commandLines} timer-lines=${owner.timerLines}`);
    if (!owner.held || !owner.started) for (const name of [ownerAliveCell, ownerOutputCell, ownerTimerCell]) notReached(name, owner.held ? "the daemon of this run did not start" : "the update owner did not take the lock");
    else {
      check(ownerAliveCell, owner.aliveAfter);
      check(ownerOutputCell, !owner.rawText && owner.commandLines === 0);
      // The control for the two cells above: the timer exists only when the daemon observed a live owner, and it writes this one line, once, when it
      // reads the damaged record. Without it the two cells would pass over a daemon whose timer never ran.
      check(ownerTimerCell, owner.timerLines === 1);
    }
  }

  const custodyCell = "custody: a custody receipt of another boot beside a damaged record ends in the ruled refusal and leaves the record in place";
  const receiptCell = "custody: the refusal leaves the custody receipt where it is";
  const attemptCell = "custody: the refusal leaves the attempt file unchanged";
  if (process.platform !== "linux") for (const name of [custodyCell, receiptCell, attemptCell]) notReached(name, "the custody receipt is read on Linux only");
  else {
    const custody = runCustody();
    console.log(`  custody: update-exit=${exitWord(custody.run.exit)} update-code=${custody.run.code} receipt-removed=${yes(custody.receiptRemoved)} attempt-changed=${yes(custody.attemptChanged)} record-in-place=${yes(custody.recordInPlace)}`);
    check(custodyCell, refusedAsRuled(custody.run) && custody.recordInPlace);
    // The settlement of an exited unit is not a bypass of the fence: with the record damaged it waits for a capable updater, so neither write happens first.
    check(receiptCell, !custody.receiptRemoved);
    check(attemptCell, !custody.attemptChanged);
  }

  const workspace = await import("@cotal-ai/workspace");
  const bound = 16 * 1024;
  const head = "HEAD-OF-THE-CHILD-OUTPUT ", tail = " TAIL-OF-THE-CHILD-OUTPUT";
  const long = `${head}${"x".repeat(1024 * 1024)}${tail}`;
  const stored = await writtenRecord(workspace, long);
  console.log(`  size: long-reason-bytes=${stored.bytes} long-reason-read=${yes(stored.reason !== undefined)}`);
  check("size: a child output of 1 MiB leaves a record under 16 KiB that the strict reader reads, with its head and its tail", stored.bytes < bound && stored.reason !== undefined && stored.reason.startsWith(head) && stored.reason.endsWith(tail));
  const short = "global install failed: a short reason";
  const keptShort = await writtenRecord(workspace, short);
  check("size: a short reason is stored byte for byte", keptShort.reason === short);
  const ordinary = await writtenRecord(workspace, "interrupted update restore failed: one line");
  console.log(`  size: ordinary-record-bytes=${ordinary.bytes}`);
  check("size: a record the product's own writer leaves in an ordinary case is under a quarter of 16 KiB", ordinary.bytes > 0 && ordinary.bytes < bound / 4);

  // A text whose every code point takes four bytes in UTF-8: a cut that split one would leave a replacement character in the stored copy.
  const emoji = "\u{1F600}";
  const astral = await writtenRecord(workspace, `${emoji}${"\u{1F4A5}".repeat(20_000)}${emoji}`);
  console.log(`  size: astral-record-bytes=${astral.bytes}`);
  check("size: a text of four-byte code points is cut on a code point boundary, keeps both ends and leaves a record under the stored bound", astral.reason !== undefined && !astral.reason.includes("\uFFFD") && astral.reason.startsWith(emoji) && astral.reason.endsWith(emoji) && astral.bytes < 16 * 1024);
  // Characters JSON writes as several bytes each: the bound is on the serialized record, so a text that is under 8 KiB raw can still pass it once escaped.
  const escaped = await writtenRecord(workspace, `"\\\n\t\u0001`.repeat(2000));
  console.log(`  size: escaped-record-bytes=${escaped.bytes}`);
  check("size: a text of characters JSON escapes leaves a record whose reason, as written, is at most 8 KiB", escaped.reason !== undefined && escaped.bytes < 8 * 1024 + 1024);
  // A failure path must not spend time in proportion to the text: 32 MiB is cut in the time a few kilobytes take, and the ends are still there.
  const huge = `${head}${"z".repeat(32 * 1024 * 1024)}${tail}`;
  const startedAt = Date.now();
  const cut = workspace.boundedUpdateReason(huge);
  const spent = Date.now() - startedAt;
  console.log(`  size: cut-of-32-MiB-ms=${spent} cut-bytes=${Buffer.byteLength(cut)}`);
  check("size: a text of 32 MiB is cut in under one second, within 8 KiB, keeping both ends", spent < 1000 && Buffer.byteLength(cut) <= 8192 && cut.startsWith(head) && cut.endsWith(tail));
  // A reason that is a long text and a legacy record that holds one: the stored copy is the same size whichever way it arrived.
  const legacyLong = await writtenRecord(workspace, `${head}${"y".repeat(300 * 1024)}${tail}`, true);
  console.log(`  size: legacy-bytes-before=${legacyLong.before} legacy-bytes-after=${legacyLong.bytes}`);
  check("size: a legacy record over 256 KiB with an uncapped reason reads as valid and is rewritten by the product's writer into a capped record that still reads", legacyLong.before > 256 * 1024 && legacyLong.reason !== undefined && legacyLong.bytes < 16 * 1024 && legacyLong.reason.startsWith(head) && legacyLong.reason.endsWith(tail));

  const restored = runRestore(RESTORE_ENTRIES);
  console.log(`  restore: entries=${RESTORE_ENTRIES} ${restored === undefined ? "child-did-not-report" : `made=${restored.made} refused=${restored.refused} typed=${restored.typed} moved=${restored.moved} readable=${restored.readable} created=${restored.created}`}`);
  const restoreCell = "restore: a seed with enough entries to pass the limit refuses before the first rename, every entry stays in place and the earlier record reads";
  if (restored === undefined || restored.made !== "yes") notReached(restoreCell, "the seed entries could not be made or the restore child did not report");
  else check(restoreCell, restored.refused === "yes" && restored.typed === "yes" && restored.moved === 0 && restored.readable === "yes");
  // The record as first written has every entry done false, one byte longer per entry than with every entry done true. A seed whose journal fits with
  // every entry done and not as first written is the narrow case: the refusal must still come before the folder the entries move into is made.
  const layout = runRestore(LAYOUT_ENTRIES, "layout");
  const narrow = layout?.layout === "yes" ? runRestore(1, "window") : undefined;
  console.log(`  restore-window: layout-check=${layout?.layout ?? "child-did-not-report"} ${narrow === undefined ? "window-run=none" : `window=${narrow.window} made=${narrow.made} refused=${narrow.refused} typed=${narrow.typed} moved=${narrow.moved} readable=${narrow.readable} created=${narrow.created}`}`);
  const windowCell = "restore: a seed whose journal fits with every entry done and not as first written refuses before the folder for the failed seed is made";
  if (layout === undefined || layout.layout !== "yes") notReached(windowCell, "the journal this cell predicts did not match the one a small restore left, so the count that sits between the two sizes is not known");
  else if (narrow === undefined || narrow.window !== "yes" || narrow.made !== "yes") notReached(windowCell, "no entry count between the two sizes was found, or the seed entries could not be made, or the restore child did not report");
  else check(windowCell, narrow.refused === "yes" && narrow.typed === "yes" && narrow.moved === 0 && narrow.readable === "yes" && narrow.created === "no");
  // The admission a staged update writes into the record comes only from the target's pre-install receipt, and the parent stops reading that child's
  // output at 1 MiB. This cell builds the largest admission that cap can carry (one space with as many one-character agents as fit, the shape that costs
  // the most once the record is written with its indent) and grades that it fits the record with room to spare. It was green when it was written and has
  // never been red: it guards the receipt cap and the record limit from drifting apart, and it says nothing about a route to an admission that passes
  // the limit, because none is known.
  const receiptCap = 1024 * 1024;
  const receiptFor = (agents: number) => {
    const admission = { disposition: "consent-stop" as const, occupied: agents, hostedSpaces: ["s"], inventory: [{ space: "s", instanceId: "i", agents: Array.from({ length: agents }, () => ({ name: "a", id: "a", lifecycleUid: "a" })) }] };
    const line = `COTAL_PREINSTALL_RESULT ${JSON.stringify({ v: 1, nonce: "0".repeat(32), installedEntry: "/e", daemon: { pid: 1, start: "1" }, hostedSpaces: ["s"], occupied: agents, admission })}\n`;
    return { admission, bytes: Buffer.byteLength(line) };
  };
  let fewest = 1, most = Math.floor(receiptCap / 30);
  while (fewest < most) {
    const middle = (fewest + most + 1) >> 1;
    if (receiptFor(middle).bytes <= receiptCap) fewest = middle; else most = middle - 1;
  }
  const carried = receiptFor(fewest);
  const wouldPass = receiptFor(fewest + 1).bytes > receiptCap;
  const replacing = { previous: "1.0.0", target: "2.0.0", installed: "1.0.0", phase: "replacing" as const, reason: "global replacement in progress", owner: { pid: 1, start: "1", nonce: "n".repeat(64) }, preparedRestart: false, snapshot: `/${"s".repeat(4095)}`, execution: `/${"x".repeat(4095)}`, admission: carried.admission };
  const recordBytes = Buffer.byteLength(`${JSON.stringify({ ...replacing, v: 1, recordedAt: new Date(0).toISOString() }, null, 2)}\n`);
  let productFits = true;
  try { workspace.assertUpdateRecoveryFits(replacing); } catch { productFits = false; }
  console.log(`  INFO admission: agents-at-receipt-cap=${fewest} receipt-bytes=${carried.bytes} record-bytes=${recordBytes} record-limit=${workspace.UPDATE_RECOVERY_LIMIT}`);
  check("admission: the largest admission the pre-install receipt can carry fits the recovery record with room to spare", wouldPass && workspace.validUpdateAdmission(carried.admission) && productFits && recordBytes * 2 <= workspace.UPDATE_RECOVERY_LIMIT);

  const small = readThrough(1024, 8 * 1024 * 1024);
  const atLimit = readThrough(4096, 4096);
  const overLimit = readThrough(4097, 4096);
  console.log(`  allocation: small-equal=${yes(small.equal)} at-limit=${atLimit.outcome} over-limit=${overLimit.outcome}`);
  check("allocation: a small file read with a large limit returns the same bytes", small.equal);
  check("allocation: a file of exactly the limit is returned whole", atLimit.outcome === "returned");
  check("allocation: a file of the limit plus one byte is refused as over the limit", overLimit.outcome === "over-limit");

  for (const testCase of READ_CASES) {
    const answer = await readCase(workspace, testCase);
    console.log(`  read: ${testCase.id}: class=${answer.klass} strict=${answer.strict}`);
    check(`read: ${testCase.id}: the tolerant reader says ${testCase.klass} and the strict reader ${testCase.strict === "sentence" ? "refuses with the one sentence" : testCase.strict === "record" ? "returns it" : "returns nothing"}`, answer.klass === testCase.klass && answer.strict === testCase.strict);
  }
}

if (cells !== EXPECTED_CELLS) { failed++; console.log(`SUITE INCOMPLETE: ran ${cells} of ${EXPECTED_CELLS} cells`); }
if (unreached > 0) console.log(`NOT REACHED: ${unreached} cell(s) were not put to the code, so this run proves nothing for them`);
console.log(`daemon-damaged-update-recovery.smoke: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed, cells: passed + failed });
process.exit(failed === 0 && unreached === 0 ? 0 : 1);
