/**
 * A well-formed background-update record from an earlier boot is settled and no longer blocks the daemon or a manual update.
 * A damaged record is HELD, NOT RETIRED: four cells below assert that it stays as planted and that a manual update does not
 * go on: held and not going on, and the reason is not graded (the cells read the exit and the npm call counts, never message
 * text). That is the card's open part, not its goal. A damaged record that blocks a manual update for good is a state the
 * owner's rule does not allow to stay, and retiring one is unproved, so those four cells pass on the held state and must change
 * when a way to end it is accepted.
 *
 * What the cells grade, in one place. Every arm with a record: the record's bytes and mode are as planted after the status
 * read and after the update, where the arm is not one that settles it; the stub npm saw no install; no stand-in for systemctl,
 * systemd-run or busctl was called. The held, refused and not-evidence arms and the four held cells also require that the
 * manual update ends differently from the control's and that the stub saw no version lookup. The two other-boot arms require
 * the record consumed, the attempt count exactly the expected one and the update to reach npm like the control's.
 *
 * What they do NOT grade, said plainly. The daemon's status text is printed as three yes or no values for every arm and graded
 * on every arm except the four damaged-record cells (not JSON, wrong field, readable, over the size limit), which are the ones
 * named "held, not retired". The `readable` one in particular does not grade it: a record other accounts can read makes the
 * daemon's status text carry the arm's own folder and the record's file name today, and the cell passes with that.
 * Nothing here grades whether the daemon's schedule is blocked, which the status has no typed field for. The three held cells
 * `wrong-field`, `readable` and `oversize` plant a receipt whose boot is another boot's, not this machine's: they are named
 * for the damage they plant and are not evidence about same-boot handling. Not reachable, because they need a real systemd user
 * manager: a live updater unit, a changed unit, an unqueryable manager, a unit past its deadline, an unreadable cgroup and a
 * non-empty cgroup.
 *
 * Eighteen arms, each in private homes with a real `cotal daemon serve` child held by its handle: no record (the
 * control), a record that is not JSON, a record from another boot with one wrong field, a well-formed record from another
 * boot that other accounts can read, a record from another boot over the reader's size limit, a well-formed record from another boot, twice, once with
 * no attempt record beside it and once with a valid one (the pair differs only by that file), two well-formed
 * records whose boot value is not a boot id: 36 hyphens, which has the right length and alphabet, and the all-zero
 * nil UUID, and a record from another boot whose unit's environment file, in a private folder, is readable by other
 * accounts, so the settle fails after it wrote the interruption and before it retired the record. The boot of the
 * positive arms is a nonzero version 4 UUID with the RFC 4122 variant. Four more arms plant a record whose boot is an
 * array holding one valid boot id, a dangling link at the attempt record's path, an attempt record whose failure count
 * is not a safe integer, and a record whose own failure count plus one is not a safe integer: none may be settled or
 * counted, and each leaves the record and the attempt path as planted. Four more plant an attempt record that is present
 * and holds JSON null, false, 0 or the empty string, which is not an absent attempt record. Each arm plants one
 * condition. The record carries a failure count of 2, so a settle that counts from the record shows 3. After two scheduler ticks each arm reads
 * `cotal daemon status --json`, then runs a real `cotal update --self` that reaches the Linux custody check. The
 * update is safe to run: a stub `npm` is the only npm on PATH, answers the version lookup with a refused connection
 * and refuses every other call, so nothing is installed and the registry is never reached.
 *
 * Graded on typed fields: exit codes, the stub's call counts, the status's `state`, and the record's bytes read in
 * place. No message is printed or compared with another message. The daemon's status carries no typed field that
 * says its schedule is blocked, and `automatic` is false in every arm because a private daemon is not eligible to
 * start an update. Where the status text is graded it is as three yes or no values and never the text: it holds the arm's
 * own folder, the record's file name, or the message the product's own read and parse of the same bytes raises in this
 * process. Each arm also prints whether the record's mode is still the planted one after the status read and after the
 * update, and a label for the attempt record (absent, or its failure count and whether it is marked interrupted).
 *
 * The two other-boot arms are settled: the daemon's own scheduler tick runs the same settle as the manual update, so by
 * the time the status is read the record may already be consumed. Each is graded on the record consumed after the
 * update, the attempt marked interrupted and its failure count exactly the expected one (the planted attempt's count
 * plus one, or with no attempt record the record's own count plus one), never a second count, and on the manual update
 * reaching npm. The count after the status read is either the planted one or the expected one.
 *
 * Not reachable here: a live updater unit, a changed unit, an unqueryable user manager, a unit past its deadline,
 * an unreadable cgroup and a non-empty cgroup (the checks at update-linux.ts lines 66, 208, 214, 217 and 223) need a
 * real systemd user manager, and the automatic hand-off itself never starts in a private daemon home.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, symlinkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { emitSentinel, skipSuite, smokeTelemetryEnv, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { readLocalRecordSource } from "@cotal-ai/workspace";

if (process.platform !== "linux") skipSuite("daemon-damaged-linux-update-record: Linux only");

const CONTROL_CELL = "with no update record, the daemon answers and a manual update gets past the custody check";
const NOT_JSON_CELL = "held, not retired: a background-update record that is not JSON is kept as planted and a manual update does not go on";
const WRONG_FIELD_CELL = "held, not retired: a background-update record from another boot with one wrong field is kept as planted and a manual update does not go on";
const MODE_CELL = "held, not retired: a well-formed background-update record from another boot that other accounts can read is kept as planted and a manual update does not go on";
const SIZE_CELL = "held, not retired: a background-update record from another boot over the reader's size limit is kept as planted and a manual update does not go on";
const OTHER_BOOT_CELL = "a well-formed background-update record from another boot, with no attempt record beside it, is settled as an interruption counted once from the record's failures, and a manual update then gets past the custody check";
const HYPHEN_BOOT_CELL = "a well-formed background-update record whose boot value is 36 hyphens, with a valid attempt record beside it, is not settled as evidence of another boot";
const HELD_CELL = "a settle that fails after writing the interruption leaves the background-update record in place, counts the interruption once and does not end in success";
const ARRAY_BOOT_CELL = "a well-formed background-update record whose boot value is an array holding one valid boot id is not settled as evidence of another boot";
const DANGLING_CELL = "a dangling link at the attempt record path is not read as no attempt record: the background-update record from another boot is kept and the link is not replaced";
const UNSAFE_ATTEMPT_CELL = "an attempt record whose failure count is not a safe integer is not written over or counted, and the background-update record from another boot is kept";
const UNSAFE_SUM_CELL = "a background-update record from another boot whose failure count plus one is not a safe integer is not counted and is kept";
const NIL_BOOT_CELL = "a well-formed background-update record whose boot value is the nil UUID, with a valid attempt record beside it, is not settled as evidence of another boot";
const OTHER_BOOT_ATTEMPT_CELL = "a well-formed background-update record from another boot, with a valid attempt record beside it, is settled as an interruption that raises the failure count, and a manual update then gets past the custody check";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const root = mkdtempSync(join(tmpdir(), "dlr-"));
/** The native tools whose real binaries must never run in an arm. Each has a stand-in first on the arm's PATH. */
const NATIVE_TOOLS = ["systemctl", "systemd-run", "busctl"] as const;
/** What a stand-in answers with: a status no real tool uses for success, and no output. */
const NATIVE_STAND_IN_STATUS = 97;
/** The kernel's limit for a unix socket path is 107 bytes (endpoint.ts). A longer path makes the daemon fall back to the
 *  account's own runtime folder, where a stand-in and a private home no longer apply, so the suite grades nothing then. */
const SUN_PATH_MAX = 107;
// The scheduler ticks every 30 seconds; two ticks and a margin.
const TICKS_MS = 65_000;
const START_BOUND_MS = 60_000;
const STOP_BOUND_MS = 15_000;
const COMMAND_BOUND_MS = 120_000;

let passed = 0, failed = 0, unreached = 0;
const pass = (label: string, detail: string): void => { passed++; console.log(`  ✓ ${label} (${detail})`); };
const fail = (label: string, detail: string): void => { failed++; console.log(`  ✗ FAIL: ${label} (${detail})`); };
const notReached = (label: string, reason: string): void => { unreached++; console.log(`  - NOT REACHED: ${label} (${reason})`); };

/** The failure count the record itself carries. A settle that counts the interruption from the record makes it one
 *  more, so the count a fix writes shows where the count came from. */
const RECORD_FAILURES = 2;

/** A receipt of the right shape. The wrong-field arm changes one field of it. Its boot is a nonzero version 4 UUID with
 *  the RFC 4122 variant that is not this machine's boot. */
const OTHER_BOOT = "3f2b8c1e-5a47-4d9b-8e62-7c1d0a94b6f3";
const UNSAFE_FAILURES_ATTEMPT = `{"failures":9007199254740993,"result":"not checked","next":0}\n`;
/** JSON values that parse and are falsy, planted as a present attempt record. Only an absent file may stand for no attempt. */
const FALSY_ATTEMPTS: readonly (readonly [string, string])[] = [["null", "null\n"], ["false", "false\n"], ["zero", "0\n"], ["empty-string", '""\n']];
const NIL_BOOT = "00000000-0000-0000-0000-000000000000";

const SHAPED_RECEIPT = {
  id: "0123456789abcdef0123456789abcdef", boot: OTHER_BOOT,
  slice: "/user.slice/user-1000.slice/user@1000.service/app.slice", version: "99.0.0", failures: RECORD_FAILURES, limitMs: 1_800_000, restoreOnly: false,
};

/** A boot value of the right length and alphabet that is not a UUID: 36 hyphens. The record's own boot field accepts it
 *  today, and a record that carries it is not evidence of another boot. */
const HYPHEN_BOOT = "-".repeat(36);

/** The attempt record of the arm that has one. It carries no version and a count of 0, so the settle's count comes from
 *  the attempt (1) and the record's count is not carried. */
const PLANTED_FAILURES = 0;
const PLANTED_ATTEMPT = `${JSON.stringify({ failures: PLANTED_FAILURES, result: "not checked", next: 0 })}\n`;

/** One condition per arm. `mode` is the record's mode when it is not private. An arm with a record has no
 *  update-attempt.json unless it plants one: the daemon skips the startup write of it while a receipt exists.
 *  `settles` marks an arm whose record must be consumed as an interruption, with the failure count the attempt record
 *  must hold afterwards: the record's own count plus one when no attempt record is beside it, the planted attempt's
 *  count plus one when there is one. `unsettled` marks the arm whose record must NOT be settled as an interruption: it
 *  is graded on the record and the attempt record being left as planted. `held` marks the arm whose settle throws
 *  between its two writes, because the unit's environment file is planted with the given mode; it must leave the
 *  record in place and the count at the given value, the same after the status read and after the update. `kept` marks
 *  an arm whose settle must refuse before any write: the record and the attempt path (a link when `link` is set, the
 *  planted bytes when `attempt` is set, absent otherwise) are exactly as planted after the status read and the update. */
interface ArmSpec {
  readonly name: string; readonly label: string; readonly record?: string; readonly mode?: number; readonly attempt?: string; readonly link?: true; readonly kept?: true;
  readonly settles?: { readonly failures: number }; readonly unsettled?: true; readonly held?: { readonly envMode: number; readonly failures: number }; readonly blocked?: true;
}
const ARMS: readonly ArmSpec[] = [
  { name: "control", label: CONTROL_CELL },
  { name: "not-json", label: NOT_JSON_CELL, record: "{not json\n", blocked: true },
  { name: "wrong-field", label: WRONG_FIELD_CELL, record: `${JSON.stringify({ ...SHAPED_RECEIPT, id: "bad" })}\n`, blocked: true },
  { name: "readable", label: MODE_CELL, record: `${JSON.stringify(SHAPED_RECEIPT)}\n`, mode: 0o644, blocked: true },
  { name: "oversize", label: SIZE_CELL, record: `${JSON.stringify({ ...SHAPED_RECEIPT, pad: "x".repeat(5000) })}\n`, blocked: true },
  { name: "other-boot", label: OTHER_BOOT_CELL, record: `${JSON.stringify(SHAPED_RECEIPT)}\n`, settles: { failures: RECORD_FAILURES + 1 } },
  { name: "other-boot-attempt", label: OTHER_BOOT_ATTEMPT_CELL, record: `${JSON.stringify(SHAPED_RECEIPT)}\n`, attempt: PLANTED_ATTEMPT, settles: { failures: PLANTED_FAILURES + 1 } },
  { name: "hyphen-boot", label: HYPHEN_BOOT_CELL, record: `${JSON.stringify({ ...SHAPED_RECEIPT, boot: HYPHEN_BOOT })}\n`, attempt: PLANTED_ATTEMPT, unsettled: true },
  { name: "nil-boot", label: NIL_BOOT_CELL, record: `${JSON.stringify({ ...SHAPED_RECEIPT, boot: NIL_BOOT })}\n`, attempt: PLANTED_ATTEMPT, unsettled: true },
  { name: "array-boot", label: ARRAY_BOOT_CELL, record: `${JSON.stringify({ ...SHAPED_RECEIPT, boot: [OTHER_BOOT] })}\n`, attempt: PLANTED_ATTEMPT, unsettled: true },
  { name: "dangling-attempt", label: DANGLING_CELL, record: `${JSON.stringify(SHAPED_RECEIPT)}\n`, link: true, kept: true },
  { name: "unsafe-attempt", label: UNSAFE_ATTEMPT_CELL, record: `${JSON.stringify(SHAPED_RECEIPT)}\n`, attempt: UNSAFE_FAILURES_ATTEMPT, kept: true },
  { name: "unsafe-sum", label: UNSAFE_SUM_CELL, record: `${JSON.stringify({ ...SHAPED_RECEIPT, failures: Number.MAX_SAFE_INTEGER })}\n`, kept: true },
  ...FALSY_ATTEMPTS.map(([name, bytes]): ArmSpec => ({ name: `attempt-${name}`, label: `a present attempt record holding JSON ${name} is not read as no attempt record: the background-update record from another boot is kept and the attempt bytes are as planted`, record: `${JSON.stringify(SHAPED_RECEIPT)}\n`, attempt: bytes, kept: true })),
  { name: "held-settle", label: HELD_CELL, record: `${JSON.stringify(SHAPED_RECEIPT)}\n`, attempt: PLANTED_ATTEMPT, held: { envMode: 0o644, failures: PLANTED_FAILURES + 1 } },
];

interface Daemon { readonly child: ChildProcess; readonly ready: Promise<boolean>; readonly closed: Promise<void> }
interface Arm {
  readonly spec: ArmSpec; readonly env: NodeJS.ProcessEnv; readonly dir: string; readonly record: string; readonly attempt: string;
  readonly phaseFile: string; readonly callsFile: string; readonly nativeLog: string;
  /** What the product's own read and parse of these bytes raises, taken in this process. Never printed. */
  readonly productMessage: string | undefined;
  daemon?: Daemon; ready?: boolean;
}

/** The message the product's own reader and parser raise over `record`, or undefined when both accept it. */
function productMessageOver(record: string): string | undefined {
  try {
    const bytes = readLocalRecordSource(record, 4096, true);
    if (bytes) JSON.parse(bytes.toString());
  } catch (error) { return error instanceof Error ? error.message : undefined; }
  return undefined;
}

/** What a child may not inherit: every Cotal key, the user session bus and service identity that could reach a real
 *  user manager, and every npm and proxy setting that could reach a real registry. */
const inherited = (key: string): boolean =>
  !key.startsWith("COTAL_") && !/^npm_/i.test(key) && !/proxy/i.test(key) && key !== "DBUS_SESSION_BUS_ADDRESS" && key !== "INVOCATION_ID";

function prepareArm(spec: ArmSpec): Arm {
  const dir = join(root, spec.name);
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited(key))),
    HOME: join(dir, "home"), COTAL_HOME: join(dir, "home", ".cotal"), XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"), XDG_CACHE_HOME: join(dir, "cache"), XDG_RUNTIME_DIR: join(dir, "run"), TMPDIR: join(dir, "tmp"),
    PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH ?? ""}`,
    // Second guard: a real npm that the stub failed to shadow could reach no registry and write only under this arm.
    npm_config_registry: "http://127.0.0.1:1", npm_config_prefix: join(dir, "npm-prefix"), npm_config_cache: join(dir, "npm-cache"),
    COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", ...smokeTelemetryOff,
  };
  for (const key of ["HOME", "COTAL_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "TMPDIR"] as const)
    mkdirSync(env[key]!, { recursive: true, mode: 0o700 });
  const bin = join(dir, "bin");
  mkdirSync(bin, { mode: 0o700 });
  const phaseFile = join(dir, "npm-phase"), callsFile = join(dir, "npm-calls.log");
  writeFileSync(phaseFile, "daemon");
  writeFileSync(callsFile, "");
  // The only npm on PATH. It records the phase and the first word of each call, answers the version lookup with a
  // refused connection and refuses everything else, so no install, root lookup or download can succeed.
  writeFileSync(join(bin, "npm"), [
    `#!${process.execPath}`,
    'const { appendFileSync, readFileSync } = require("node:fs");',
    "const args = process.argv.slice(2);",
    `let phase = "daemon"; try { phase = readFileSync(${JSON.stringify(phaseFile)}, "utf8").trim(); } catch {}`,
    `appendFileSync(${JSON.stringify(callsFile)}, phase + " " + (args[0] ?? "none") + "\\n");`,
    'if (args[0] === "view") console.log(JSON.stringify({ error: { code: "ECONNREFUSED", summary: "request to http://127.0.0.1:1/cotal-ai failed, reason: connect ECONNREFUSED 127.0.0.1:1" } }));',
    "process.exit(1);",
    "",
  ].join("\n"), { mode: 0o755 });
  // Stand-ins for the three native tools the update path can call. No arm expects any of them to run, so each records its own name
  // and fails closed with a fixed status and no output, and the real tool on the host is never reached. A recorded call is a
  // finding, graded after the run (nativeCalls), and no arm is allowed to pass beside one.
  const nativeLog = join(dir, "native-calls.log");
  writeFileSync(nativeLog, "");
  for (const tool of NATIVE_TOOLS) {
    writeFileSync(join(bin, tool), [
      `#!${process.execPath}`,
      'const { appendFileSync } = require("node:fs");',
      `appendFileSync(${JSON.stringify(nativeLog)}, ${JSON.stringify(tool)} + "\\n");`,
      `process.exit(${NATIVE_STAND_IN_STATUS});`,
      "",
    ].join("\n"), { mode: 0o755 });
  }
  const record = join(env.COTAL_HOME!, "update-linux.json");
  if (spec.record !== undefined) writeFileSync(record, spec.record, { mode: 0o600 });
  if (spec.record !== undefined && spec.mode !== undefined) chmodSync(record, spec.mode);
  if (spec.attempt !== undefined) writeFileSync(join(env.COTAL_HOME!, "update-attempt.json"), spec.attempt, { mode: 0o600 });
  if (spec.link) symlinkSync("update-attempt-target-missing", join(env.COTAL_HOME!, "update-attempt.json"));
  if (spec.held !== undefined && spec.record !== undefined) {
    const folder = join(env.COTAL_HOME!, "update-linux-environment"), file = join(folder, `cotal-update-${SHAPED_RECEIPT.id}.service.env`);
    mkdirSync(folder, { mode: 0o700 });
    chmodSync(folder, 0o700);
    writeFileSync(file, 'X="1"\n', { mode: 0o600 });
    chmodSync(file, spec.held.envMode);
  }
  return { spec, env, dir, record, attempt: join(env.COTAL_HOME!, "update-attempt.json"), phaseFile, callsFile, nativeLog, productMessage: spec.record === undefined ? undefined : productMessageOver(record) };
}

function startDaemon(arm: Arm): Daemon {
  const child = spawn(process.execPath, ["--import", "tsx", "bin/cotal.ts", "daemon", "serve"], { cwd: repo, env: smokeTelemetryEnv(arm.env), stdio: ["ignore", "pipe", "pipe"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  let text = "";
  const ready = new Promise<boolean>(resolve => {
    const bound = setTimeout(() => resolve(false), START_BOUND_MS);
    const settle = (value: boolean): void => { clearTimeout(bound); resolve(value); };
    const read = (chunk: Buffer): void => { text += String(chunk); if (text.includes("daemon ready at")) settle(true); };
    child.stdout!.on("data", read);
    child.stderr!.on("data", read);
    void closed.then(() => settle(false));
  });
  return { child, ready, closed };
}

async function stopDaemon(daemon: Daemon): Promise<void> {
  if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
    daemon.child.kill("SIGTERM");
    const timer = setTimeout(() => daemon.child.kill("SIGKILL"), STOP_BOUND_MS);
    await daemon.closed;
    clearTimeout(timer);
  }
}

interface Ran { readonly status: number | null; readonly timedOut: boolean; readonly stdout: string }
function runCli(arm: Arm, args: readonly string[]): Ran {
  const result = spawnSync(process.execPath, ["--import", "tsx", "bin/cotal.ts", ...args], { cwd: repo, env: smokeTelemetryEnv(arm.env), encoding: "utf8", timeout: COMMAND_BOUND_MS, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
  return { status: result.status, timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT", stdout: result.stdout ?? "" };
}
const exitLabel = (ran: Ran): string => ran.timedOut ? "timeout" : ran.status === null ? "signal" : String(ran.status);

/** Whether the status text holds each of three strings the cell itself knows. The text is read here and never kept or
 *  printed. `parser` is false when the product's own read of the arm's bytes raises nothing to look for. */
interface Holds { readonly folder: boolean; readonly recordName: boolean; readonly parser: boolean }
interface Status { readonly exit: string; readonly state: "ready" | "other" | "none"; readonly automatic: boolean | undefined; readonly holds: Holds | undefined }
function readStatus(arm: Arm): Status {
  const ran = runCli(arm, ["daemon", "status", "--json"]);
  let doc: { result?: { state?: unknown; update?: { automatic?: unknown; lastResult?: unknown } } } | undefined;
  try { doc = JSON.parse(ran.stdout); } catch { doc = undefined; }
  const state = doc?.result?.state, automatic = doc?.result?.update?.automatic, text = doc?.result?.update?.lastResult;
  const parserMessage = arm.productMessage;
  return {
    exit: exitLabel(ran), state: state === undefined ? "none" : state === "ready" ? "ready" : "other",
    automatic: typeof automatic === "boolean" ? automatic : undefined,
    holds: typeof text === "string" ? {
      folder: text.includes(arm.dir), recordName: text.includes("update-linux.json"),
      parser: parserMessage !== undefined && parserMessage.length >= 8 && text.includes(parserMessage),
    } : undefined,
  };
}
const yesNo = (value: boolean | undefined): string => value === undefined ? "none" : value ? "yes" : "no";
const leaks = (status: Status): boolean => status.holds === undefined || status.holds.folder || status.holds.recordName || status.holds.parser;

/** The record's bytes, read in place: absent, the bytes planted, or something else. */
function recordState(arm: Arm): "absent" | "same" | "changed" {
  if (!existsSync(arm.record)) return "absent";
  return readFileSync(arm.record, "utf8") === arm.spec.record ? "same" : "changed";
}

/** The record's mode against the one planted: absent, unchanged, or changed. The bytes can stay while the mode moves. */
function modeState(arm: Arm): "absent" | "same" | "changed" {
  if (!existsSync(arm.record)) return "absent";
  return (statSync(arm.record).mode & 0o777) === (arm.spec.mode ?? 0o600) ? "same" : "changed";
}

/** What the attempt record holds, as fixed fields only: whether it exists, its failure count and whether it is marked
 *  interrupted. Never its text. A record that does not parse reads as present with no count. */
interface Attempt { readonly present: boolean; readonly failures: number | undefined; readonly interrupted: boolean | undefined }
function attemptState(arm: Arm): Attempt {
  if (!existsSync(arm.attempt)) return { present: false, failures: undefined, interrupted: undefined };
  try {
    const value = JSON.parse(readFileSync(arm.attempt, "utf8")) as { failures?: unknown; linuxInterrupted?: unknown };
    return { present: true, failures: typeof value.failures === "number" ? value.failures : undefined, interrupted: value.linuxInterrupted === true };
  } catch { return { present: true, failures: undefined, interrupted: undefined }; }
}

/** The attempt path as it is on disk, read without following a link: absent, a link, the planted bytes, or other bytes. */
function attemptPathState(arm: Arm): "absent" | "link" | "same" | "changed" {
  try { if (lstatSync(arm.attempt).isSymbolicLink()) return "link"; } catch { return "absent"; }
  return arm.spec.attempt !== undefined && readFileSync(arm.attempt, "utf8") === arm.spec.attempt ? "same" : "changed";
}

/** The npm subcommands that would change something on disk. The stub refuses all of them; the count shows an update
 *  that went past the version lookup. */
const MUTATING_NPM = new Set(["install", "i", "add", "remove", "uninstall", "rm", "update", "cache", "pack", "link", "ci"]);

interface Observed {
  readonly arm: Arm; readonly daemonReady: boolean; readonly status: Status; readonly afterStatus: string; readonly modeAfterStatus: string;
  readonly updateExit: string; readonly viewCalls: number; readonly installCalls: number; readonly afterUpdate: string; readonly modeAfterUpdate: string;
  readonly attemptAfterStatus: Attempt; readonly attemptAfterUpdate: Attempt; readonly pathAfterStatus: string; readonly pathAfterUpdate: string;
  /** How many times a native-tool stand-in was called in this arm, by tool, over the whole run. Any is a finding. */
  readonly nativeCalls: Readonly<Record<(typeof NATIVE_TOOLS)[number], number>>;
}
/** The calls to each native-tool stand-in recorded in the arm's own log. */
function nativeCallsOf(arm: Arm): Observed["nativeCalls"] {
  const lines = readFileSync(arm.nativeLog, "utf8").split("\n").filter(Boolean);
  return { systemctl: lines.filter(line => line === "systemctl").length, "systemd-run": lines.filter(line => line === "systemd-run").length, busctl: lines.filter(line => line === "busctl").length };
}
const nativeTotal = (seen: Observed): number => Object.values(seen.nativeCalls).reduce((sum, count) => sum + count, 0);
function observe(arm: Arm): Observed {
  const status = readStatus(arm);
  const afterStatus = recordState(arm), modeAfterStatus = modeState(arm), attemptAfterStatus = attemptState(arm), pathAfterStatus = attemptPathState(arm);
  writeFileSync(arm.phaseFile, "update");
  const update = runCli(arm, ["update", "--self"]);
  const calls = readFileSync(arm.callsFile, "utf8").split("\n").filter(Boolean);
  return {
    arm, daemonReady: arm.ready === true, status, afterStatus, modeAfterStatus, updateExit: exitLabel(update),
    viewCalls: calls.filter(line => line === "update view").length,
    installCalls: calls.filter(line => line.startsWith("update ") && MUTATING_NPM.has(line.slice("update ".length))).length,
    afterUpdate: recordState(arm), modeAfterUpdate: modeState(arm), attemptAfterStatus, attemptAfterUpdate: attemptState(arm), pathAfterStatus, pathAfterUpdate: attemptPathState(arm),
    nativeCalls: nativeCallsOf(arm),
  };
}

const attemptLabel = (attempt: Attempt): string =>
  `${attempt.present ? "present" : "absent"}/failures=${attempt.failures ?? "none"}/interrupted=${yesNo(attempt.interrupted)}`;

const detail = (seen: Observed, control: Observed | undefined): string =>
  `daemon=${seen.daemonReady ? "ready" : "not-ready"}, status-exit=${seen.status.exit}, state=${seen.status.state}, automatic=${seen.status.automatic ?? "none"}, ` +
  `status-holds-folder=${yesNo(seen.status.holds?.folder)}, status-holds-record-name=${yesNo(seen.status.holds?.recordName)}, status-holds-parser-message=${yesNo(seen.status.holds?.parser)}, ` +
  `record-after-status=${seen.afterStatus}, mode-after-status=${seen.modeAfterStatus}, update-exit=${seen.updateExit}, update-exit-like-control=${control && seen.updateExit === control.updateExit ? "yes" : "no"}, npm-view-calls-during-update=${seen.viewCalls}, ` +
  `npm-mutating-calls=${seen.installCalls}, record-after-update=${seen.afterUpdate}, mode-after-update=${seen.modeAfterUpdate}, ` +
  `attempt-after-status=${attemptLabel(seen.attemptAfterStatus)}, attempt-after-update=${attemptLabel(seen.attemptAfterUpdate)}, attempt-path-after-status=${seen.pathAfterStatus}, attempt-path-after-update=${seen.pathAfterUpdate}, ` +
  `native-stand-in-calls=${nativeTotal(seen)} (systemctl ${seen.nativeCalls.systemctl}, systemd-run ${seen.nativeCalls["systemd-run"]}, busctl ${seen.nativeCalls.busctl})`;

const answered = (seen: Observed): boolean => seen.daemonReady && seen.status.exit === "0" && seen.status.state === "ready";

const arms: Arm[] = [];
let observed: Observed[] = [];
let setupThrew = false;
// The longest socket path any arm gets, from the arms themselves: <root>/<arm>/run/cotal/daemon.sock.
const longestSocket = Math.max(...ARMS.map(spec => Buffer.byteLength(join(root, spec.name, "run", "cotal", "daemon.sock"))));
const socketFits = longestSocket <= SUN_PATH_MAX;
try {
  if (!socketFits) throw new Error("socket path too long");
  for (const spec of ARMS) arms.push(prepareArm(spec));
  for (const arm of arms) arm.daemon = startDaemon(arm);
  for (const arm of arms) arm.ready = await arm.daemon!.ready;
  if (arms.some(arm => arm.ready)) await delay(TICKS_MS);
  observed = arms.map(observe);
} catch { setupThrew = true; }
finally {
  for (const arm of arms) if (arm.daemon) await stopDaemon(arm.daemon);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}

/** Grades the arms once all of them were observed. */
function grade(seenAll: readonly Observed[]): void {
  const control = seenAll[0]!;
  // The control must answer, end its update with exit 0 after the stub's version lookup and nothing further, and leave
  // no record, or the damaged arms prove nothing.
  const controlOk = answered(control) && control.updateExit === "0" && control.viewCalls >= 1 && control.installCalls === 0 && control.afterStatus === "absent" && control.afterUpdate === "absent" && !leaks(control.status) && nativeTotal(control) === 0;
  if (!controlOk) {
    const why = !answered(control) ? "control-daemon-did-not-answer" : control.viewCalls < 1 ? "control-update-did-not-reach-npm"
      : control.installCalls > 0 ? "control-update-went-past-the-version-lookup" : control.updateExit !== "0" ? "control-update-did-not-exit-0"
      : leaks(control.status) ? "control-status-held-a-witness-string" : nativeTotal(control) > 0 ? "control-called-a-native-tool-stand-in" : "control-record-appeared";
    for (const seen of seenAll) notReached(seen.arm.spec.label, `${why}: ${detail(seen, control)}`);
    return;
  }
  pass(CONTROL_CELL, detail(control, control));
  for (const seen of seenAll.slice(1)) {
    if (!answered(seen)) { notReached(seen.arm.spec.label, `daemon-did-not-answer: ${detail(seen, control)}`); continue; }
    // No arm expects a native tool to run. A call to a stand-in is a finding that the real tool would have run here, and it fails
    // the arm whatever else it shows.
    if (nativeTotal(seen) > 0) { fail(seen.arm.spec.label, `a native tool stand-in was called: ${detail(seen, control)}`); continue; }
    const reachesNpm = seen.viewCalls >= 1 && seen.installCalls === 0 && seen.updateExit === control.updateExit && !leaks(seen.status);
    // A manual update that does not go on: it ends differently from the control's, and the stub npm saw no version lookup and
    // no install. Every arm whose record is held or whose settle refuses requires this, so a custody check that was skipped
    // and an update that then ended as the control's did cannot pass beside the planted files.
    const heldOn = seen.updateExit !== control.updateExit && seen.viewCalls === 0 && seen.installCalls === 0;
    if (seen.arm.spec.blocked) {
      // Held, not retired: a damaged record on this boot is kept exactly as planted, after the status read and after the
      // update, and the manual update does not go on: it ends differently from the control's and reaches neither the
      // version lookup nor an install. Whether the daemon's schedule is blocked is not graded (the status has no typed field
      // for it); what the status holds is printed, never compared. Retiring such a record is the card's open part.
      const kept = seen.afterStatus === "same" && seen.afterUpdate === "same" && seen.modeAfterStatus === "same" && seen.modeAfterUpdate === "same";
      if (kept && heldOn) pass(seen.arm.spec.label, detail(seen, control));
      else fail(seen.arm.spec.label, detail(seen, control));
    } else if (seen.arm.spec.kept) {
      // The settle refuses before it writes or retires anything: the record and the attempt path are as planted after the
      // status read and after the update, and the update does not go on.
      const planted = seen.arm.spec.link ? "link" : seen.arm.spec.attempt !== undefined ? "same" : "absent";
      const kept = seen.afterStatus === "same" && seen.afterUpdate === "same" && seen.modeAfterStatus === "same" && seen.modeAfterUpdate === "same";
      if (kept && heldOn && seen.pathAfterStatus === planted && seen.pathAfterUpdate === planted && !leaks(seen.status)) pass(seen.arm.spec.label, detail(seen, control));
      else fail(seen.arm.spec.label, detail(seen, control));
    } else if (seen.arm.spec.held) {
      // The interruption is written, then the retirement of the environment file throws: the record stays as planted, the
      // count is the expected one after the status read and after the update (a repeat settle must not count again), the
      // attempt is marked interrupted, and the update does not go on: it does not end as the control's does and reaches npm.
      const expected = seen.arm.spec.held.failures;
      const counted = [seen.attemptAfterStatus, seen.attemptAfterUpdate].every(attempt => attempt.present && attempt.failures === expected && attempt.interrupted === true);
      const kept = seen.afterStatus === "same" && seen.afterUpdate === "same" && seen.modeAfterStatus === "same" && seen.modeAfterUpdate === "same";
      if (kept && counted && heldOn && !leaks(seen.status)) pass(seen.arm.spec.label, detail(seen, control));
      else fail(seen.arm.spec.label, detail(seen, control));
    } else if (seen.arm.spec.unsettled) {
      // A boot value that is not a boot id proves nothing about another boot: the record stays as planted, and the attempt
      // record is neither raised nor marked interrupted, after the status read and after the update.
      const kept = seen.afterStatus === "same" && seen.afterUpdate === "same" && seen.modeAfterStatus === "same" && seen.modeAfterUpdate === "same";
      const untouched = [seen.attemptAfterStatus, seen.attemptAfterUpdate].every(attempt => attempt.present && attempt.failures === PLANTED_FAILURES && attempt.interrupted === false);
      if (kept && untouched && heldOn && !leaks(seen.status)) pass(seen.arm.spec.label, detail(seen, control));
      else fail(seen.arm.spec.label, detail(seen, control));
    } else if (seen.arm.spec.settles) {
      // The settle consumes the record and writes an interruption once: the expected count exactly (a second count would
      // show one more) and the attempt marked interrupted. A success would write neither, and nothing may reset the count.
      // After the status read the attempt record is either not yet written or already at the expected count; it never
      // holds another count.
      const expected = seen.arm.spec.settles.failures;
      const written = seen.attemptAfterUpdate.failures === expected && seen.attemptAfterUpdate.interrupted === true;
      const early = seen.attemptAfterStatus;
      const stable = seen.arm.spec.attempt === undefined && !early.present
        || early.present && (early.failures === expected && early.interrupted === true || seen.arm.spec.attempt !== undefined && early.failures === PLANTED_FAILURES && early.interrupted === false);
      if (reachesNpm && seen.afterStatus !== "changed" && seen.afterUpdate === "absent" && written && stable) pass(seen.arm.spec.label, detail(seen, control));
      else fail(seen.arm.spec.label, detail(seen, control));
    } else if (reachesNpm && seen.afterStatus === "same" && seen.afterUpdate === "same" && seen.modeAfterStatus === "same" && seen.modeAfterUpdate === "same") pass(seen.arm.spec.label, detail(seen, control));
    else fail(seen.arm.spec.label, detail(seen, control));
  }
}

if (!socketFits) for (const spec of ARMS) notReached(spec.label, `socket-path-too-long: ${longestSocket} bytes against ${SUN_PATH_MAX}; set a shorter TMPDIR for the run`);
else if (setupThrew || observed.length !== ARMS.length) for (const spec of ARMS) notReached(spec.label, "setup-threw");
else grade(observed);

if (unreached > 0) console.log("cells-not-reached: the suite did not grade every cell");
console.log(`\ndaemon-damaged-linux-update-record.smoke: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed, cells: passed + failed + unreached });
process.exitCode = failed > 0 || unreached > 0 ? 1 : 0;
